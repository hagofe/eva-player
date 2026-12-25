import type {EvaMemoryCache} from './cache'
import {EvaError, toEvaError} from './error'
import {awaitCanvasBarrier} from './gpuBarrier'
import {createWebGLRenderer, disposeWebGLForFallback} from './renderers/webgl'
import type {
  EvaAfterEnd,
  EvaAlphaDirection,
  EvaAlphaMode,
  EvaAssetMeta,
  EvaBinaryMeta,
  EvaFrameRenderer,
  EvaPlayer,
  EvaPlayerConfig,
  EvaPlayerErrorCode,
  EvaPlayerEventMap,
  EvaPlayerOptions,
  EvaPlayerStatus,
  EvaPlayOnceOptions,
  EvaPlayOutcome,
  EvaPreloadOptions,
  EvaPreloadResult,
  EvaSourceInput,
} from './types'
import {
  loadManagedVideo,
  mkErr,
  playVideo,
  releaseManagedVideo,
  seekVideo,
  startVideoLoop,
  stopVideoLoop,
} from './video/driver'

type FxRuntime = typeof import('./effects/runtime')
type FxSession = ReturnType<FxRuntime['createEffectsSession']>
interface PoRec {
  resolve: (o: EvaPlayOutcome) => void
  loop: number
  endFrame: number | null
  afterEnd: EvaAfterEnd
  off: () => void
}

let fxMod: FxRuntime | null = null,
  fxPend: Promise<FxRuntime> | null = null,
  cacheRef: EvaMemoryCache | null = null
function loadFx(): Promise<FxRuntime> {
  if (fxMod) return Promise.resolve(fxMod)
  if (!fxPend) {
    fxPend = import('./effects/runtime').then(
      m => {
        fxMod = m
        cacheRef = m.defaultEvaCache
        fxPend = null
        return m
      },
      e => {
        fxPend = null
        throw e
      },
    )
  }
  return fxPend
}

export async function preloadEva(src: string, opts?: EvaPreloadOptions): Promise<EvaPreloadResult> {
  if (!src) return {ok: false, error: mkErr('INVALID_SOURCE', src)}
  const sig = opts?.signal
  try {
    if (sig?.aborted) return {ok: false, error: mkErr('ABORTED', src)}
    if (opts?.mode === 'memory') return await (await loadFx()).preloadMemory(src, opts)
    const res = await fetch(src, sig ? {signal: sig} : undefined)
    if (!res.ok) return {ok: false, error: mkErr('LOAD_FAILED', src)}
    await res.arrayBuffer()
    return {ok: true, meta: null}
  } catch (e) {
    return {
      ok: false,
      error: toEvaError(e, sig?.aborted || (e as Error)?.name === 'AbortError' ? 'ABORTED' : 'LOAD_FAILED', src),
    }
  }
}

export const evictEvaCache = (src?: string): void => {
  cacheRef?.evict(src)
}
const normLoops = (l: boolean | number) =>
  l === true || l === 0 ? 0 : l === false ? 1 : Number.isFinite(l) && l >= 1 ? Math.floor(l) : 1
const isBlob = (v: unknown): v is Blob => typeof Blob !== 'undefined' && v instanceof Blob

export function createEvaPlayer(canvas: HTMLCanvasElement, options: EvaPlayerOptions = {}): EvaPlayer {
  const cfg: {-readonly [K in keyof EvaPlayerConfig]: EvaPlayerConfig[K]} = {
    loop: true,
    afterEnd: 'last-frame',
    initialFrame: 'none',
    endFrame: null,
    muted: true,
    alphaDirection: 'right',
    alphaMode: 'premultiplied',
    renderer: 'auto',
    maxFps: null,
    syncIntrinsicSize: true,
    loadTimeoutMs: 30_000,
  }
  const patch = (p: Partial<EvaPlayerConfig>) => {
    for (const k in p)
      if (p[k as keyof EvaPlayerConfig] !== undefined && k in cfg)
        (cfg as Record<string, unknown>)[k] = p[k as keyof EvaPlayerConfig]
  }
  patch(options)

  const fb = options.fallbackPolicy,
    maxLoss = Math.max(1, fb?.maxContextLosses ?? 2),
    lossWin = Math.max(0, fb?.contextLossWindowMs ?? 10_000)
  const allowFb = cfg.renderer !== 'webgl' && (fb?.fallbackToCanvas2D ?? true),
    storage = options.storage
  const ls: Partial<Record<keyof EvaPlayerEventMap, Set<(p: never) => void>>> = {}

  let status: EvaPlayerStatus = 'idle',
    renderer: EvaFrameRenderer | null = null,
    rendererInit: Promise<EvaFrameRenderer> | null = null
  let video: HTMLVideoElement | null = null,
    videoSrc = '',
    freeMedia: (() => void) | undefined
  let bMeta: EvaBinaryMeta | null = null,
    meta: EvaAssetMeta | null = null,
    srcDir: EvaAlphaDirection | undefined,
    srcMode: EvaAlphaMode | undefined
  let fx: FxSession | null = null,
    gen = 0,
    playEpoch = 0,
    endEpoch = -1,
    fxSeq = 0,
    loopsDone = 0,
    prevT = 0
  let acCur: AbortController | null = null,
    destroyP: Promise<void> | null = null
  let started = false,
    frozen = false,
    suspended = false,
    fbBusy = false
  let lastAe: EvaAfterEnd = cfg.afterEnd,
    po: PoRec | null = null,
    lossTs: number[] = []

  const dead = () => status === 'disposed'
  const emit = <K extends keyof EvaPlayerEventMap>(ev: K, p: EvaPlayerEventMap[K]) => {
    const s = ls[ev]
    if (s) for (const fn of [...s]) (fn as (x: EvaPlayerEventMap[K]) => void)(p)
  }
  const loops = () => (po ? po.loop : normLoops(cfg.loop))
  const endF = () => (po ? po.endFrame : cfg.endFrame)
  const natLoop = () => loops() === 0 && endF() === null
  const rOpts = () => ({
    alphaDirection: srcDir ?? cfg.alphaDirection,
    alphaMode: srcMode ?? cfg.alphaMode,
    syncIntrinsicSize: cfg.syncIntrinsicSize,
  })
  const isFrozen = () => status === 'ready' || status === 'paused' || (status === 'ended' && lastAe !== 'clear')

  const settlePO = (o: EvaPlayOutcome) => {
    const c = po
    if (c) {
      po = null
      c.off()
      if (video) video.loop = natLoop()
      c.resolve(o)
    }
  }
  const fail = (err: unknown, code: EvaPlayerErrorCode = 'DECODE_FAILED', src = videoSrc || undefined) => {
    const e = toEvaError(err, code, src)
    status = 'error'
    emit('error', e)
    settlePO({status: 'error', error: e})
    return e
  }
  const pauseVid = () => {
    stopVideoLoop(video)
    try {
      video?.pause()
    } catch {}
  }
  const releaseMedia = () => {
    releaseManagedVideo(video)
    video = null
    videoSrc = ''
    freeMedia?.()
    freeMedia = undefined
  }
  const ensureFx = () =>
    loadFx().then(
      m => {
        if (!fx) fx = m.createEffectsSession()
        return m
      },
      e => {
        throw toEvaError(e, 'EFFECT_LOAD_FAILED')
      },
    )
  const frameIdx = (t?: number) => {
    const r = Math.max(0, Math.round((t ?? video?.currentTime ?? 0) * (meta?.fps || 30)))
    return meta && meta.lastFrame > 0 ? Math.min(meta.lastFrame, r) : r
  }
  const renderNow = (forceUpload: boolean, t?: number) => {
    if (!renderer || !video || renderer.isContextLost) return false
    const overlays = fx?.getOverlays(bMeta, frameIdx(t))
    if (overlays && renderer.backend === 'webgl') fx?.mount(renderer)
    return renderer.render({forceUpload, overlays})
  }
  const presentFrozen = () => {
    if (renderer && !renderer.isContextLost && frozen && isFrozen()) renderer.presentLastFrame()
  }
  const syncFrozen = () => {
    if (video && renderer && !renderer.isContextLost && isFrozen() && (status !== 'ready' || frozen)) renderNow(false)
  }

  const swapC2d = (reason?: 'init-failed' | 'context-lost'): Promise<EvaFrameRenderer> =>
    import('./renderers/canvas2d').then(
      ({createCanvas2DRenderer}) => {
        if (dead()) throw mkErr('ABORTED')
        if (reason === 'context-lost' && renderer?.backend !== 'webgl') return renderer!
        const prev = renderer,
          next = createCanvas2DRenderer(canvas, rOpts())
        if (reason === 'context-lost' && prev) disposeWebGLForFallback(prev)
        renderer = next
        if (reason === 'context-lost' && video) {
          next.bind(video, bMeta)
          renderNow(true)
        }
        if (reason) emit('rendererFallback', {from: 'webgl', to: 'canvas2d', reason})
        return next
      },
      e => {
        throw toEvaError(e, 'RENDERER_UNAVAILABLE')
      },
    )

  async function ensureRenderer(): Promise<EvaFrameRenderer> {
    if (renderer) {
      renderer.configure(rOpts())
      return renderer
    }
    if (!rendererInit) {
      rendererInit = (async () => {
        await awaitCanvasBarrier(canvas)
        if (dead()) throw mkErr('ABORTED')
        if (cfg.renderer === 'canvas2d') return swapC2d()
        try {
          renderer = createWebGLRenderer(canvas, {
            ...rOpts(),
            onContextLost: () => {
              emit('contextLost', undefined)
              if (dead() || renderer?.backend !== 'webgl' || !allowFb) return
              const now = Date.now()
              lossTs = lossTs.filter(x => now - x <= lossWin)
              lossTs.push(now)
              if (lossTs.length >= maxLoss && !fbBusy) {
                fbBusy = true
                void swapC2d('context-lost')
                  .catch(e => {
                    if (!dead()) {
                      pauseVid()
                      fail(e, 'RENDERER_UNAVAILABLE')
                    }
                  })
                  .finally(() => {
                    fbBusy = false
                  })
              }
            },
            onContextRestored: () => {
              emit('contextRestored', undefined)
              if (!dead() && video && (frozen || status === 'playing')) renderNow(true)
            },
          })
          return renderer
        } catch (e) {
          if (!allowFb) throw toEvaError(e, 'RENDERER_UNAVAILABLE')
          return swapC2d('init-failed')
        }
      })().finally(() => {
        rendererInit = null
      })
    }
    const r = await rendererInit
    if (dead()) throw mkErr('ABORTED')
    r.configure(rOpts())
    return r
  }

  async function finishEnd(): Promise<void> {
    if (endEpoch === playEpoch || dead()) return
    const g = gen,
      pe = playEpoch,
      ae = po ? po.afterEnd : cfg.afterEnd
    endEpoch = pe
    lastAe = ae
    pauseVid()
    try {
      if (ae === 'clear') {
        renderer?.clear()
        frozen = false
      } else if (ae === 'first-frame' && video) {
        await seekVideo(video, 0, videoSrc)
        if (g !== gen || pe !== playEpoch || dead()) return
        renderNow(true, 0)
        frozen = true
      } else {
        if (!renderer?.presentLastFrame()) renderNow(true)
        frozen = true
      }
      if (g !== gen || pe !== playEpoch || dead()) return
      status = 'ended'
      emit('end', undefined)
      settlePO({status: 'ended'})
    } catch (err) {
      if (g === gen && pe === playEpoch && !dead()) fail(err, 'DECODE_FAILED')
    }
  }

  const onCycle = () => {
    loopsDone += 1
    const ml = loops()
    if (ml === 0 || loopsDone < ml) {
      emit('loop', {count: loopsDone})
      if (video) {
        const g = gen,
          pe = playEpoch
        prevT = 0
        video.currentTime = 0
        void playVideo(video, cfg.muted, videoSrc).catch(e => {
          if (g === gen && pe === playEpoch && !dead()) fail(e)
        })
      }
    } else void finishEnd()
  }

  const startPump = () => {
    if (!video) return
    prevT = video.currentTime || 0
    video.loop = natLoop()
    startVideoLoop(
      video,
      videoSrc,
      t => {
        if (status !== 'playing' || suspended || !video) return false
        if (natLoop() && prevT > 0.1 && t + 0.05 < prevT) emit('loop', {count: ++loopsDone})
        prevT = t
        if (!renderNow(true, t)) return false
        if (!started) {
          started = true
          emit('start', undefined)
        }
        const dur = meta?.durationMs || 0,
          ms = Math.round(t * 1000),
          f = frameIdx(t)
        emit('frame', {
          frame: f,
          totalFrames: meta?.frameCount || 0,
          progress: dur > 0 ? Math.min(1, Math.max(0, ms / dur)) : 0,
          currentTimeMs: ms,
          durationMs: dur,
        })
        const ef = endF()
        if (ef !== null && status === 'playing' && !suspended && video && !video.seeking && f >= ef) onCycle()
        return true
      },
      () => {
        if (status === 'playing' && !suspended) onCycle()
      },
      e => {
        stopVideoLoop(video)
        fail(e)
      },
      () => cfg.maxFps,
      !started,
    )
  }

  async function runPlay(mode: 0 | 1 | 2): Promise<void> {
    if (!video) throw mkErr('INVALID_SOURCE')
    const g = gen,
      pe = ++playEpoch
    suspended = false
    try {
      await playVideo(video, cfg.muted, videoSrc)
    } catch (err) {
      if (g !== gen || pe !== playEpoch || dead()) throw mkErr('ABORTED', videoSrc || undefined, err)
      const e = toEvaError(err, 'DECODE_FAILED', videoSrc)
      if (e.code === 'AUTOPLAY_BLOCKED') {
        status = 'ready'
        emit('autoplayBlocked', e)
        throw e
      }
      throw fail(e)
    }
    if (g !== gen || pe !== playEpoch || dead()) return
    status = 'playing'
    frozen = false
    if (mode === 1) emit('resume', undefined)
    startPump()
  }

  let ro: ResizeObserver | null = null
  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(presentFrozen)
    ro.observe(canvas)
  }
  const onVis = () => {
    if (typeof document !== 'undefined' && !document.hidden) presentFrozen()
  }
  const doc = canvas.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  doc?.addEventListener?.('visibilitychange', onVis)

  const player: EvaPlayer = {
    get status() {
      return status
    },
    get backend() {
      return renderer?.backend ?? null
    },
    get meta() {
      return meta
    },
    configure(p) {
      patch(p)
      renderer?.configure(rOpts())
      if (video) {
        video.muted = cfg.muted
        video.loop = natLoop()
      }
    },
    async load(source, lo) {
      if (dead()) throw mkErr('ABORTED')
      const input: EvaSourceInput = typeof source === 'string' ? {src: source} : source
      if (!input?.src) throw fail(mkErr('INVALID_SOURCE'), 'INVALID_SOURCE')
      const g = ++gen
      playEpoch += 1
      fxSeq += 1
      acCur?.abort()
      settlePO({status: 'cancelled', reason: 'superseded'})
      const ac = new AbortController()
      acCur = ac
      const extSig = lo?.signal,
        onExt = () => ac.abort()
      extSig?.aborted ? ac.abort() : extSig?.addEventListener?.('abort', onExt, {once: true})
      const guard = () => {
        if (g !== gen || dead() || ac.signal.aborted) throw mkErr('ABORTED')
      }
      status = 'loading'
      loopsDone = 0
      started = frozen = suspended = false
      srcDir = input.alphaDirection
      srcMode = input.alphaMode
      releaseMedia()
      fx?.reset()
      bMeta = meta = null
      let clean: (() => void) | undefined,
        nVid: HTMLVideoElement | null = null
      try {
        guard()
        const needRt = Boolean(
          lo?.effects ||
            lo?.slots ||
            input.dataUrl ||
            input.parseMeta === true ||
            isBlob(input.src) ||
            isBlob(input.hevcSrc) ||
            storage ||
            cacheRef?.peek(input.src as string),
        )
        const rP = ensureRenderer()
        let url = input.src as string,
          hUrl = (input.hevcSrc as string | null) ?? null,
          pMeta: EvaBinaryMeta | null = null,
          rt: FxRuntime | null = null
        if (needRt) {
          const [, mod] = await Promise.all([rP, ensureFx()])
          rt = mod
          guard()
          const r = await mod.resolveRuntimeSource(input, lo, {signal: ac.signal, storage})
          clean = r.clean
          pMeta = r.binaryMeta
          url = r.videoUrl
          hUrl = r.hevcUrl
        } else await rP
        guard()
        const lv = await loadManagedVideo(
          canvas,
          url,
          hUrl,
          cfg.muted,
          natLoop(),
          ac.signal,
          cfg.loadTimeoutMs,
          cfg.initialFrame === 'first',
        )
        nVid = lv.video
        guard()
        const ad = srcDir ?? cfg.alphaDirection
        let nextMeta: EvaAssetMeta
        if (rt) {
          nextMeta = await rt.applyLoadEffects(fx!, renderer!, lo, pMeta, nVid, ad, lv.usedHevc, ac.signal)
          guard()
        } else {
          const vW = nVid.videoWidth || 0,
            vH = nVid.videoHeight || 0,
            dur = Number.isFinite(nVid.duration) && nVid.duration > 0 ? nVid.duration : 0,
            fc = dur > 0 ? Math.max(1, Math.round(dur * 30)) : 0
          nextMeta = {
            size: {width: vW >> 1, height: vH},
            videoSize: {width: vW, height: vH},
            fps: 30,
            frameCount: fc,
            lastFrame: Math.max(0, fc - 1),
            durationMs: Math.round(dur * 1000),
            alphaDirection: ad,
            hasAudio: false,
            hasEffects: false,
            isHevc: lv.usedHevc,
            effectKeys: [],
            slots: {},
          }
        }
        video = nVid
        nVid = null
        videoSrc = lv.src
        freeMedia = clean
        bMeta = pMeta
        renderer!.bind(video, bMeta)
        meta = nextMeta
        status = 'ready'
        if (cfg.initialFrame === 'first') {
          if (video.currentTime > 1e-3) await seekVideo(video, 0, videoSrc, ac.signal)
          guard()
          renderNow(true, 0)
          frozen = true
        }
        return meta
      } catch (err) {
        releaseManagedVideo(nVid)
        clean?.()
        const sl = typeof input.src === 'string' ? input.src : undefined
        if (g !== gen || dead() || ac.signal.aborted || (err instanceof EvaError && err.code === 'ABORTED')) {
          if (g === gen && status === 'loading') status = 'idle'
          throw toEvaError(err, 'ABORTED', sl)
        }
        throw fail(err, 'LOAD_FAILED', sl)
      } finally {
        extSig?.removeEventListener?.('abort', onExt)
        if (acCur === ac) acCur = null
      }
    },
    setSlots(slots) {
      if (dead()) return
      const seq = ++fxSeq,
        g = gen
      const run = () => {
        if (slots && renderer?.backend === 'webgl') fx!.mount(renderer)
        fx!.setSlots(slots, bMeta)
        syncFrozen()
      }
      if (fx) return run()
      if (!slots) return
      void ensureFx().then(
        () => {
          if (g === gen && seq === fxSeq && !dead()) run()
        },
        e => emit('error', e),
      )
    },
    async updateEffects(effects) {
      if (dead()) return
      const seq = ++fxSeq,
        g = gen
      await ensureFx()
      if (g !== gen || seq !== fxSeq || dead()) return
      if (effects && renderer?.backend === 'webgl') fx!.mount(renderer)
      await fx!.updateEffects(effects, bMeta)
      if (g === gen && seq === fxSeq && !dead()) syncFrozen()
    },
    async play() {
      if (dead() || !video) throw mkErr('INVALID_SOURCE')
      if (status === 'ended' || status === 'stopped') {
        loopsDone = 0
        started = false
        video.currentTime = 0
      }
      await runPlay(0)
    },
    async playOnce(opts?: EvaPlayOnceOptions): Promise<EvaPlayOutcome> {
      if (dead()) return {status: 'cancelled', reason: 'disposed'}
      if (opts?.signal?.aborted) return {status: 'cancelled', reason: 'aborted'}
      if (!video) return {status: 'error', error: mkErr('INVALID_SOURCE')}
      playEpoch += 1
      settlePO({status: 'cancelled', reason: 'superseded'})
      return new Promise(resolve => {
        let t: ReturnType<typeof setTimeout> | undefined
        const halt = (o: EvaPlayOutcome) => {
          if (po !== rec) return
          playEpoch += 1
          pauseVid()
          if (status === 'playing') status = 'paused'
          settlePO(o)
        }
        const sig = opts?.signal,
          onAb = () => halt({status: 'cancelled', reason: 'aborted'})
        sig?.addEventListener?.('abort', onAb, {once: true})
        if (opts?.timeoutMs && opts.timeoutMs > 0) t = setTimeout(() => halt({status: 'timeout'}), opts.timeoutMs)
        const rec: PoRec = {
          resolve,
          loop: Math.max(1, Math.floor(opts?.loop ?? normLoops(cfg.loop))),
          endFrame: opts?.endFrame === undefined ? cfg.endFrame : opts.endFrame,
          afterEnd: opts?.afterEnd ?? cfg.afterEnd,
          off: () => {
            clearTimeout(t)
            sig?.removeEventListener?.('abort', onAb)
          },
        }
        po = rec
        loopsDone = 0
        started = false
        video!.loop = false
        video!.currentTime = 0
        void player.play().catch(e => {
          if (po === rec) settlePO({status: 'error', error: toEvaError(e, 'DECODE_FAILED', videoSrc || undefined)})
        })
      })
    },
    pause() {
      if (status === 'playing') {
        playEpoch += 1
        suspended = false
        pauseVid()
        status = 'paused'
        frozen = true
        emit('pause', undefined)
      }
    },
    async resume() {
      if (status === 'paused' && video) await runPlay(1)
    },
    stop() {
      if (!dead()) {
        playEpoch += 1
        settlePO({status: 'cancelled', reason: 'stop'})
        pauseVid()
        if (video) video.currentTime = 0
        loopsDone = 0
        started = frozen = suspended = false
        renderer?.clear()
        if (status !== 'idle') {
          status = 'stopped'
          emit('stop', undefined)
        }
      }
    },
    suspend() {
      if (status === 'playing' && !suspended) {
        playEpoch += 1
        suspended = true
        pauseVid()
      }
    },
    async unsuspend() {
      if (suspended) {
        suspended = false
        if (status === 'playing' && video) await runPlay(2)
      }
    },
    async seek(ms) {
      if (!dead() && video) {
        const g = gen
        await seekVideo(video, Math.max(0, ms) / 1000, videoSrc)
        if (g === gen && !dead()) {
          renderNow(true)
          if (status !== 'playing') frozen = true
        }
      }
    },
    seekFrame: f => player.seek((Math.max(0, f) / (meta?.fps || 30)) * 1000),
    renderFrame() {
      const ok = renderNow(true)
      if (ok && status !== 'playing') frozen = true
      return ok
    },
    clear() {
      renderer?.clear()
      frozen = false
    },
    unload() {
      if (!dead()) {
        gen += 1
        playEpoch += 1
        fxSeq += 1
        acCur?.abort()
        settlePO({status: 'cancelled', reason: 'superseded'})
        releaseMedia()
        fx?.reset()
        renderer?.clear()
        bMeta = meta = null
        loopsDone = 0
        started = frozen = suspended = false
        status = 'idle'
      }
    },
    on(ev, fn) {
      const s = (ls[ev] ??= new Set()),
        h = fn as (p: never) => void
      s.add(h)
      return () => {
        s.delete(h)
      }
    },
    destroy() {
      if (destroyP) return destroyP
      gen += 1
      playEpoch += 1
      fxSeq += 1
      acCur?.abort()
      settlePO({status: 'cancelled', reason: 'disposed'})
      status = 'disposed'
      ro?.disconnect()
      ro = null
      doc?.removeEventListener?.('visibilitychange', onVis)
      // ADR-0001 L40: pause synchronously, destroy GL under gpuBarrier FIRST, then release <video> + Blob URLs
      pauseVid()
      const v = video,
        free = freeMedia,
        r = renderer
      video = null
      videoSrc = ''
      freeMedia = undefined
      renderer = null
      fx?.reset()
      fx = null
      bMeta = meta = null
      for (const k in ls) delete ls[k as keyof EvaPlayerEventMap]
      return (destroyP = (r ? r.destroy() : Promise.resolve()).finally(() => {
        releaseManagedVideo(v)
        free?.()
      }))
    },
  }
  return player
}
