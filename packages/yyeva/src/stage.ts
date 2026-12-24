import {EvaError} from './error'
import {runDestroyWithBarrier} from './gpuBarrier'
import {
  createGlKernel,
  createSeededTexture,
  destroyGlKernel,
  uploadVideoTexture,
  type GlKernel,
  type VideoTextureState,
} from './renderers/glKernel'
import type {
  EvaAlphaDirection,
  EvaAlphaMode,
  EvaStage,
  EvaStageFit,
  EvaStageHandle,
  EvaStageOptions,
  EvaStageSlotSnapshot,
  EvaStageSlotStatus,
  EvaStageStats,
  EvaStageTargetRegistration,
} from './types'
export type {
  EvaAlphaDirection,
  EvaAlphaMode,
  EvaStage,
  EvaStageFit,
  EvaStageHandle,
  EvaStageOffscreenPolicy,
  EvaStageOptions,
  EvaStagePositioning,
  EvaStageSlotSnapshot,
  EvaStageSlotStatus,
  EvaStageStats,
  EvaStageTargetRegistration,
} from './types'

type Fallback = {image: HTMLImageElement; target: HTMLElement; texture: WebGLTexture | null; unavailable: boolean}
type Entry = {
  target: HTMLElement
  zOrder: number
  alphaDirection: EvaAlphaDirection
  alphaMode: EvaAlphaMode
  fit: EvaStageFit
  fallback?: Fallback
  onStateChange?: (s: EvaStageSlotSnapshot) => void
  last: EvaStageSlotSnapshot | null
  unregistered: boolean
}
type Resource = {
  video: HTMLVideoElement
  texState: VideoTextureState
  state: EvaStageSlotStatus
  time: number
  dirty: boolean
  playAttempt: number
  playbackTime: number
  retryOnResume: boolean
  offscreenPaused: boolean
  released: boolean
  frameHandle?: number
  timer?: ReturnType<typeof setTimeout>
  targets: Set<Entry>
}
type DrawCmd = {
  rect: DOMRectReadOnly
  r: Resource
  e: Entry
  z: number
  tex: WebGLTexture
  cw: number
  ch: number
  isStatic: boolean
}

const nowMs = () => (typeof performance !== 'undefined' ? performance.now() : Date.now())
const inView = (r: DOMRectReadOnly, vw: number, vh: number) =>
  r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw
const delTex = (k: GlKernel | null, t: WebGLTexture | null) => {
  if (k && t)
    try {
      k.gl.deleteTexture(t)
    } catch {}
}
const initKernel = (canvas: HTMLCanvasElement): GlKernel => {
  const k = createGlKernel(canvas)
  if (!k) throw new EvaError('RENDERER_UNAVAILABLE', 'WebGL1 unavailable')
  k.gl.enable(k.gl.BLEND)
  k.gl.blendFunc(k.gl.ONE, k.gl.ONE_MINUS_SRC_ALPHA)
  k.gl.enable(k.gl.SCISSOR_TEST)
  return k
}

export function createEvaStage(canvas: HTMLCanvasElement, options?: EvaStageOptions): EvaStage {
  const positioning = options?.positioning ?? 'local',
    stageDir = options?.alphaDirection ?? 'right',
    stageMode = options?.alphaMode ?? 'premultiplied'
  const offscreenPolicy = options?.offscreenPolicy ?? 'skip-upload',
    setupTimeoutMs = options?.setupTimeoutMs ?? 30_000
  const minInterval = options?.maxFps && options.maxFps > 0 ? 1000 / options.maxFps : 0
  const transformUrl = options?.transformUrl,
    gpuFlushStrategy = options?.gpuFlushStrategy ?? 'auto'
  const resources = new Map<string, Resource>(),
    visibility = new Map<HTMLElement, boolean>(),
    observedCounts = new Map<HTMLElement, number>()
  let kernel: GlKernel | null = initKernel(canvas),
    rafId: number | undefined,
    destroyPromise: Promise<void> | null = null
  let disposed = false,
    lost = false,
    pageHidden = false,
    background = typeof document !== 'undefined' && document.hidden === true
  const origVis = canvas.style.visibility || '',
    origTransform = canvas.style.transform || '',
    origHeight = canvas.style.height || ''
  let frames = 0,
    sampledAt = nowMs(),
    lastDrawAt = Number.NEGATIVE_INFINITY,
    fps = 0,
    lastRendering = 0,
    lastSX: number | undefined,
    lastSY: number | undefined,
    lastVH = 0

  const emit = (e: Entry, status: EvaStageSlotStatus, composited: boolean) => {
    const canvasOwnsFallback = !lost && !background && !!e.fallback && !e.fallback.unavailable
    if (
      !e.last ||
      e.last.status !== status ||
      e.last.composited !== composited ||
      e.last.canvasOwnsFallback !== canvasOwnsFallback
    )
      e.onStateChange?.((e.last = {status, composited, canvasOwnsFallback}))
  }
  const clearTimer = (r: Resource) => {
    if (r.timer !== undefined) {
      clearTimeout(r.timer)
      r.timer = undefined
    }
  }
  const haltVideo = (r: Resource) => {
    r.released = true
    r.playAttempt += 1
    clearTimer(r)
    if (r.frameHandle !== undefined) {
      r.video.cancelVideoFrameCallback?.(r.frameHandle)
      r.frameHandle = undefined
    }
    r.video.onerror = r.video.onplaying = r.video.ontimeupdate = null
    r.video.pause()
  }
  const setState = (r: Resource, s: EvaStageSlotStatus) => {
    if (r.state !== s) {
      r.state = s
      for (const e of r.targets) emit(e, s, false)
    }
  }
  const fail = (r: Resource, retry = false) => {
    if (!disposed && !r.released) {
      r.playAttempt += 1
      clearTimer(r)
      r.retryOnResume = retry
      r.video.pause()
      setState(r, 'error')
    }
  }
  const startPlay = (r: Resource) => {
    if (disposed || r.released || background || lost) return
    const attempt = ++r.playAttempt
    r.retryOnResume = false
    r.playbackTime = r.video.currentTime
    r.dirty = true
    clearTimer(r)
    if (r.state === 'error') setState(r, 'loading')
    const onFail = () => {
      if (!disposed && !r.released && !background && attempt === r.playAttempt) fail(r, true)
    }
    r.timer = setTimeout(onFail, setupTimeoutMs)
    try {
      const p = r.video.play()
      if (p && typeof p.then === 'function') void p.then(undefined, onFail)
    } catch {
      onFail()
    }
  }
  const buildStats = (f = fps, rendering = lastRendering): EvaStageStats => {
    let playing = 0,
      errors = 0,
      targets = 0
    for (const r of resources.values()) {
      if (!r.video.paused && !r.video.error) playing += 1
      if (r.state === 'error') errors += 1
      targets += r.targets.size
    }
    return {fps: f, videos: resources.size, playing, rendering, errors, targets, lost}
  }
  const publish = (f: number, rendering: number) => {
    fps = f
    lastRendering = rendering
    options?.onStats?.(buildStats(f, rendering))
  }
  const hasVisible = (r: Resource) => {
    for (const e of r.targets) if (visibility.get(e.target) !== false) return true
    return false
  }
  const syncOffscreen = (r: Resource) => {
    if (offscreenPolicy !== 'pause-decode' || disposed || r.released || background || lost) return
    if (!hasVisible(r)) {
      if (!r.offscreenPaused) {
        r.offscreenPaused = true
        r.playAttempt += 1
        clearTimer(r)
        r.video.pause()
      }
    } else if (r.offscreenPaused) {
      r.offscreenPaused = false
      if (r.state !== 'error' || r.retryOnResume) startPlay(r)
    }
  }
  const trackEl = (el: HTMLElement, d: 1 | -1) => {
    const n = (observedCounts.get(el) ?? 0) + d
    if (n <= 0) {
      observedCounts.delete(el)
      visibility.delete(el)
      observer?.unobserve(el)
    } else {
      observedCounts.set(el, n)
      if (d > 0 && n === 1) {
        visibility.set(el, true)
        observer?.observe(el)
      }
    }
  }
  const releaseFallback = (e: Entry) => {
    if (e.fallback) {
      delTex(kernel, e.fallback.texture)
      e.fallback.texture = null
      e.fallback.image.onerror = null
      e.fallback.image.removeAttribute?.('src')
      e.fallback = undefined
    }
  }
  const releaseResource = (r: Resource) => {
    if (r.released) return
    haltVideo(r)
    r.video.removeAttribute('src')
    r.video.load()
    r.video.remove()
    delTex(kernel, r.texState.texture)
    r.texState.texture = null
    r.texState.width = r.texState.height = 0
    r.texState.hasFrame = false
    for (const e of r.targets) {
      trackEl(e.target, -1)
      releaseFallback(e)
    }
    r.targets.clear()
  }
  const queueFrame = () => {
    if (!disposed && !background && rafId === undefined && typeof requestAnimationFrame === 'function')
      rafId = requestAnimationFrame(render)
  }

  function render(now: number) {
    rafId = undefined
    if (disposed || background) return
    queueFrame()
    if (minInterval > 0 && now - lastDrawAt < minInterval) return
    lastDrawAt = now
    let rendering = 0
    if (!lost && kernel) {
      const {gl} = kernel,
        hasWin = typeof window !== 'undefined',
        dpr = (hasWin && window.devicePixelRatio) || 1
      const vw = hasWin ? window.innerWidth : canvas.clientWidth || 2,
        vh = hasWin ? window.innerHeight : canvas.clientHeight || 2
      if (positioning === 'viewport') {
        const sx = (hasWin && window.scrollX) || 0,
          sy = (hasWin && window.scrollY) || 0
        if (sx !== lastSX || sy !== lastSY) {
          canvas.style.transform = `translate(${sx}px, ${sy}px)`
          lastSX = sx
          lastSY = sy
        }
        if (vh !== lastVH) {
          canvas.style.height = `${vh}px`
          lastVH = vh
        }
      }
      const cRect = positioning === 'local' ? canvas.getBoundingClientRect() : undefined,
        ox = cRect?.left ?? 0,
        oy = cRect?.top ?? 0
      const cw = Math.max(2, Math.round((cRect?.width ?? (canvas.clientWidth || vw)) * dpr)),
        ch = Math.max(2, Math.round((cRect?.height ?? vh) * dpr))
      if (canvas.width !== cw || canvas.height !== ch) {
        canvas.width = cw
        canvas.height = ch
      }
      gl.scissor(0, 0, cw, ch)
      kernel.clear()
      const cmds: DrawCmd[] = []
      for (const r of resources.values()) {
        const videoDrawn = new Set<Entry>(),
          v = r.video
        if (r.state !== 'error') {
          try {
            const vis: Array<{e: Entry; rect: DOMRectReadOnly}> = []
            for (const e of r.targets)
              if (visibility.get(e.target) !== false) {
                const rect = e.target.getBoundingClientRect()
                if (inView(rect, vw, vh)) vis.push({e, rect})
              }
            if (!vis.length) {
              if (!observer && offscreenPolicy === 'pause-decode' && !r.offscreenPaused) {
                r.offscreenPaused = true
                r.playAttempt += 1
                clearTimer(r)
                v.pause()
              }
            } else {
              if (!observer && offscreenPolicy === 'pause-decode' && r.offscreenPaused) {
                r.offscreenPaused = false
                startPlay(r)
              }
              if (
                (r.dirty || (r.frameHandle === undefined && r.time !== v.currentTime)) &&
                uploadVideoTexture(gl, r.texState, v)
              ) {
                r.dirty = false
                r.time = v.currentTime
              }
              if (r.texState.hasFrame && r.texState.texture && !gl.isContextLost()) {
                if (!v.paused && v.currentTime !== r.playbackTime) clearTimer(r)
                setState(r, 'playing')
                rendering += 1
                const mw = v.videoWidth / 2,
                  mh = v.videoHeight
                if (mw > 0 && mh > 0)
                  for (const {e, rect} of vis) {
                    videoDrawn.add(e)
                    cmds.push({rect, r, e, z: e.zOrder, tex: r.texState.texture, cw: mw, ch: mh, isStatic: false})
                  }
              }
            }
          } catch {
            fail(r)
          }
        }
        for (const e of r.targets) {
          const fb = e.fallback
          if (
            !fb ||
            videoDrawn.has(e) ||
            visibility.get(e.target) === false ||
            fb.unavailable ||
            !fb.image.complete ||
            fb.image.naturalWidth <= 0 ||
            fb.image.naturalHeight <= 0
          )
            continue
          const rect = fb.target.getBoundingClientRect()
          if (!inView(rect, vw, vh)) continue
          try {
            if (!fb.texture) {
              fb.texture = createSeededTexture(gl, false)
              if (!fb.texture) {
                fb.unavailable = true
                continue
              }
              gl.bindTexture(gl.TEXTURE_2D, fb.texture)
              gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, fb.image)
            }
            cmds.push({
              rect,
              r,
              e,
              z: e.zOrder,
              tex: fb.texture,
              cw: fb.image.naturalWidth,
              ch: fb.image.naturalHeight,
              isStatic: true,
            })
          } catch {
            delTex(kernel, fb.texture)
            fb.texture = null
            fb.unavailable = true
          }
        }
      }
      const painted = new Set<Entry>()
      for (const c of cmds.sort((a, b) => a.z - b.z)) {
        try {
          const bx = (c.rect.left - ox) * dpr,
            bw = c.rect.width * dpr,
            bh = c.rect.height * dpr,
            by = ch - (c.rect.top - oy + c.rect.height) * dpr
          const sc = c.e.fit === 'cover' ? Math.max(bw / c.cw, bh / c.ch) : Math.min(bw / c.cw, bh / c.ch)
          const dw = c.e.fit === 'fill' ? bw : c.cw * sc,
            dh = c.e.fit === 'fill' ? bh : c.ch * sc,
            dx = bx + (bw - dw) / 2,
            dy = by + (bh - dh) / 2
          const sx0 = Math.max(0, Math.round(Math.max(bx, dx))),
            sy0 = Math.max(0, Math.round(Math.max(by, dy)))
          const sx1 = Math.min(cw, Math.round(Math.min(bx + bw, dx + dw))),
            sy1 = Math.min(ch, Math.round(Math.min(by + bh, dy + dh)))
          if (sx1 <= sx0 || sy1 <= sy0) continue
          gl.viewport(Math.round(dx), Math.round(dy), Math.round(dw), Math.round(dh))
          gl.scissor(sx0, sy0, sx1 - sx0, sy1 - sy0)
          if (c.isStatic) kernel.drawStatic(c.tex)
          else {
            const rt = c.e.alphaDirection === 'right'
            kernel.drawVideo(
              rt ? 0 : 0.5,
              0,
              rt ? 0.5 : 1,
              1,
              rt ? 0.5 : 0,
              0,
              rt ? 1 : 0.5,
              1,
              c.e.alphaMode === 'premultiplied',
              c.tex,
            )
          }
          painted.add(c.e)
        } catch {
          fail(c.r)
        }
      }
      canvas.style.visibility = origVis
      lastRendering = rendering
      for (const r of resources.values()) for (const e of r.targets) emit(e, r.state, painted.has(e))
      frames += 1
    }
    if (now - sampledAt >= 1000) {
      publish(Math.round((frames * 1000) / (now - sampledAt)), rendering)
      sampledAt = now
      frames = 0
    }
  }

  function register(item: EvaStageTargetRegistration): EvaStageHandle {
    if (disposed) return {update() {}, replay() {}, unregister() {}}
    const src = transformUrl ? transformUrl(item.src) : item.src
    let r = resources.get(src)
    if (!r) {
      const video = document.createElement('video')
      video.crossOrigin = 'anonymous'
      video.muted = video.loop = video.playsInline = true
      video.preload = 'auto'
      video.setAttribute('playsinline', '')
      video.setAttribute('webkit-playsinline', '')
      video.style.cssText = 'position:fixed;width:2px;height:2px;top:0;left:0;opacity:0;pointer-events:none;'
      const cur: Resource = {
        video,
        texState: {
          texture: !lost && kernel ? createSeededTexture(kernel.gl, true) : null,
          width: 0,
          height: 0,
          hasFrame: false,
        },
        state: 'loading',
        time: -1,
        dirty: true,
        playAttempt: 0,
        playbackTime: 0,
        retryOnResume: false,
        offscreenPaused: false,
        released: false,
        targets: new Set(),
      }
      r = cur
      resources.set(src, cur)
      if (typeof video.requestVideoFrameCallback === 'function') {
        const onVfc = () => {
          if (!disposed && !cur.released) {
            cur.dirty = true
            cur.frameHandle = video.requestVideoFrameCallback(onVfc)
          }
        }
        cur.frameHandle = video.requestVideoFrameCallback(onVfc)
      }
      video.onplaying = () => {
        if (!disposed && !cur.released) {
          if (background || cur.offscreenPaused) video.pause()
          else clearTimer(cur)
        }
      }
      video.ontimeupdate = () => {
        if (
          !background &&
          !cur.offscreenPaused &&
          !video.paused &&
          !video.seeking &&
          video.currentTime !== cur.playbackTime
        )
          clearTimer(cur)
      }
      video.onerror = () => fail(cur, background)
      video.src = src
      document.body?.appendChild(video)
      startPlay(cur)
    }
    let fallback: Fallback | undefined
    if (item.fallback && typeof Image !== 'undefined') {
      const image = new Image()
      image.crossOrigin = 'anonymous'
      image.src = transformUrl ? transformUrl(item.fallback.src) : item.fallback.src
      fallback = {image, target: item.fallback.target ?? item.target, texture: null, unavailable: false}
    }
    const entry: Entry = {
      target: item.target,
      zOrder: item.zOrder ?? 0,
      alphaDirection: item.alphaDirection ?? stageDir,
      alphaMode: item.alphaMode ?? stageMode,
      fit: item.fit ?? 'contain',
      fallback,
      onStateChange: item.onStateChange,
      last: null,
      unregistered: false,
    }
    const cur = r
    if (fallback)
      fallback.image.onerror = () => {
        if (!entry.unregistered && !disposed && fallback) {
          fallback.unavailable = true
          emit(entry, cur.state, false)
        }
      }
    r.targets.add(entry)
    trackEl(item.target, 1)
    syncOffscreen(r)
    emit(entry, r.state, false)
    return {
      update(p) {
        if (!entry.unregistered && !disposed) {
          if (p.zOrder !== undefined) entry.zOrder = p.zOrder
          if (p.alphaDirection !== undefined) entry.alphaDirection = p.alphaDirection
          if (p.alphaMode !== undefined) entry.alphaMode = p.alphaMode
          if (p.fit !== undefined) entry.fit = p.fit
        }
      },
      replay() {
        if (entry.unregistered || disposed || cur.released) return
        cur.playAttempt += 1
        clearTimer(cur)
        setState(cur, 'loading')
        cur.texState.hasFrame = false
        cur.time = -1
        cur.dirty = true
        cur.retryOnResume = true
        cur.offscreenPaused = false
        if (cur.video.error) cur.video.load()
        try {
          cur.video.currentTime = 0
        } catch {}
        startPlay(cur)
      },
      unregister() {
        if (entry.unregistered) return
        entry.unregistered = true
        trackEl(entry.target, -1)
        releaseFallback(entry)
        cur.targets.delete(entry)
        if (cur.targets.size === 0) {
          releaseResource(cur)
          resources.delete(src)
        } else syncOffscreen(cur)
      },
    }
  }
  function pauseAll() {
    if (disposed) return
    background = true
    if (rafId !== undefined && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
      rafId = undefined
    }
    canvas.style.visibility = 'hidden'
    for (const r of resources.values()) {
      r.playAttempt += 1
      clearTimer(r)
      r.video.pause()
      if (r.state !== 'error') setState(r, 'loading')
      for (const e of r.targets) emit(e, r.state, false)
    }
    frames = 0
    sampledAt = nowMs()
    publish(0, 0)
  }
  function resumeResources(manual = false) {
    if (disposed) return
    if ((typeof document !== 'undefined' && document.hidden) || pageHidden) return pauseAll()
    const wasBg = background
    background = false
    canvas.style.visibility = lost ? 'hidden' : origVis
    if (wasBg) {
      frames = 0
      sampledAt = nowMs()
    }
    for (const r of resources.values()) {
      if (lost || (r.state === 'error' && !r.retryOnResume && !manual)) continue
      if (offscreenPolicy === 'pause-decode' && !hasVisible(r)) {
        r.offscreenPaused = true
        continue
      }
      r.offscreenPaused = false
      if (r.video.error) {
        r.playAttempt += 1
        r.video.load()
        r.time = -1
        r.texState.hasFrame = false
      }
      if (wasBg || r.video.paused || r.state === 'error' || r.video.readyState < 2) startPlay(r)
      else {
        r.dirty = true
        clearTimer(r)
      }
    }
    queueFrame()
    publish(0, 0)
  }
  const onVis = () =>
    (typeof document !== 'undefined' && document.hidden) || pageHidden ? pauseAll() : resumeResources()
  const onHide = () => {
      pageHidden = true
      pauseAll()
    },
    onShow = () => {
      pageHidden = false
      onVis()
    }
  const onFocus = () => {
    if (typeof document === 'undefined' || !document.hidden) {
      pageHidden = false
      resumeResources()
    }
  }
  const onLost = (e: Event) => {
    e.preventDefault?.()
    if (disposed) return
    lost = true
    canvas.style.visibility = 'hidden'
    for (const r of resources.values()) {
      if (r.state !== 'error' || r.retryOnResume) fail(r, true)
      for (const t of r.targets) emit(t, r.state, false)
    }
    publish(0, 0)
    options?.onContextLost?.()
  }
  const onRestored = () => {
    if (disposed) return
    try {
      kernel = initKernel(canvas)
      for (const r of resources.values()) {
        for (const e of r.targets)
          if (e.fallback) {
            e.fallback.texture = null
            e.fallback.unavailable = false
          }
        r.texState.texture = createSeededTexture(kernel.gl, true)
        r.texState.width = r.texState.height = 0
        r.texState.hasFrame = false
        r.time = -1
        r.dirty = true
        if (r.state !== 'error' || r.retryOnResume) setState(r, 'loading')
      }
      lost = false
      options?.onContextRestored?.()
      resumeResources()
    } catch {
      for (const r of resources.values()) fail(r, true)
    }
  }
  const bind = (m: 'addEventListener' | 'removeEventListener') => {
    canvas[m]?.('webglcontextlost', onLost)
    canvas[m]?.('webglcontextrestored', onRestored)
    if (typeof document !== 'undefined') document[m]('visibilitychange', onVis)
    if (typeof window !== 'undefined') {
      window[m]('pagehide', onHide)
      window[m]('pageshow', onShow)
      window[m]('focus', onFocus)
    }
  }
  const observer =
    typeof IntersectionObserver === 'undefined'
      ? undefined
      : new IntersectionObserver(entries => {
          for (const io of entries) {
            if (io.rootBounds && (io.rootBounds.width === 0 || io.rootBounds.height === 0)) continue
            const t = io.target as HTMLElement
            if (visibility.has(t)) visibility.set(t, io.isIntersecting)
          }
          if (offscreenPolicy === 'pause-decode') for (const r of resources.values()) syncOffscreen(r)
        })
  bind('addEventListener')
  canvas.style.visibility = background ? 'hidden' : origVis
  queueFrame()
  return {
    get isContextLost() {
      return lost
    },
    register,
    pauseAll,
    getStats: () => buildStats(),
    resumeAll() {
      if (typeof document === 'undefined' || !document.hidden) pageHidden = false
      resumeResources(true)
    },
    destroy() {
      if (destroyPromise) return destroyPromise
      disposed = true
      if (rafId !== undefined && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(rafId)
        rafId = undefined
      }
      bind('removeEventListener')
      observer?.disconnect()
      visibility.clear()
      observedCounts.clear()
      canvas.style.visibility = 'hidden'
      const pending = [...resources.values()],
        extraTextures: WebGLTexture[] = [],
        fallbackImages: HTMLImageElement[] = []
      resources.clear()
      for (const r of pending) {
        haltVideo(r)
        if (r.texState.texture) {
          extraTextures.push(r.texState.texture)
          r.texState.texture = null
        }
        r.texState.width = r.texState.height = 0
        r.texState.hasFrame = false
        for (const e of r.targets) {
          if (e.fallback?.texture) {
            extraTextures.push(e.fallback.texture)
            e.fallback.texture = null
          }
          if (e.fallback) {
            fallbackImages.push(e.fallback.image)
            e.fallback = undefined
          }
        }
        r.targets.clear()
      }
      return (destroyPromise = runDestroyWithBarrier(
        canvas,
        async () => {
          try {
            if (kernel) {
              const k = kernel
              kernel = null
              await destroyGlKernel(k, {extraTextures, alreadyLost: lost})
            }
          } finally {
            for (const r of pending)
              try {
                r.video.removeAttribute('src')
                r.video.load()
                r.video.remove()
              } catch {}
            for (const img of fallbackImages) {
              img.onerror = null
              img.removeAttribute?.('src')
            }
            canvas.style.visibility = origVis
            if (positioning === 'viewport') {
              canvas.style.transform = origTransform
              canvas.style.height = origHeight
            }
          }
        },
        gpuFlushStrategy,
      ))
    },
  }
}
