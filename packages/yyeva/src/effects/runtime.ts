import {buildAssetMeta, defaultEvaCache} from '../cache'
import {EvaError, toEvaError} from '../error'
import {normalizeVapMeta, parseEvaMeta} from '../meta/index'
import {attachOverlayPass} from '../renderers/webgl'
import type {
  EvaAlphaDirection,
  EvaAssetMeta,
  EvaBinaryMeta,
  EvaDrawable,
  EvaEffectInput,
  EvaEffectsMap,
  EvaEffectSlot,
  EvaFrameRenderer,
  EvaImageEffect,
  EvaLoadOptions,
  EvaOverlayQuad,
  EvaPreloadOptions,
  EvaPreloadResult,
  EvaScaleMode,
  EvaSlotDrawables,
  EvaSourceInput,
  EvaStorageAdapter,
  EvaTextEffect,
} from '../types'
import {isHevcSupported} from '../video/driver'
import {createOverlayPass, type EvaOverlayPass} from './overlayPass'

export {buildAssetMeta, defaultEvaCache, normalizeVapMeta, parseEvaMeta}

interface ResolvedSlot {
  readonly drawable: EvaDrawable
  readonly version: number
}
export interface EffectsSession {
  mount(renderer: EvaFrameRenderer): void
  setSlots(slots: EvaSlotDrawables | null, meta: EvaBinaryMeta | null): void
  updateEffects(effects: EvaEffectsMap | null, meta: EvaBinaryMeta | null, signal?: AbortSignal): Promise<void>
  getOverlays(meta: EvaBinaryMeta | null, frame: number): readonly EvaOverlayQuad[] | undefined
  reset(): void
}
export interface ResolvedSourcePayload {
  readonly videoUrl: string
  readonly hevcUrl: string | null
  readonly binaryMeta: EvaBinaryMeta | null
  readonly clean: () => void
}

function createCanvas2D(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] | null {
  if (typeof document === 'undefined' || !document.createElement) return null
  const c = document.createElement('canvas')
  c.width = Math.max(1, Math.ceil(w))
  c.height = Math.max(1, Math.ceil(h))
  const ctx = c.getContext('2d')
  return ctx ? [c, ctx] : null
}

function lookupTag<T>(map: Record<string, T>, tag: string): T | undefined {
  if (Object.prototype.hasOwnProperty.call(map, tag)) return map[tag]
  const u = tag.indexOf('_')
  if (u > 0) {
    const p = tag.slice(0, u + 1)
    if (Object.prototype.hasOwnProperty.call(map, p)) return map[p]
  }
  return undefined
}

const dims = (d: EvaDrawable): readonly [number, number] =>
  'naturalWidth' in d
    ? [d.naturalWidth || d.width || 0, d.naturalHeight || d.height || 0]
    : [d.width || 0, d.height || 0]

function fitDrawable(src: EvaDrawable, slot: EvaEffectSlot, mode: EvaScaleMode): EvaDrawable {
  if (mode === 'fill' || slot.width <= 0 || slot.height <= 0) return src
  const [sw, sh] = dims(src)
  const pair = sw > 0 && sh > 0 ? createCanvas2D(slot.width, slot.height) : null
  if (!pair) return src
  const [c, ctx] = pair,
    w = c.width,
    h = c.height
  const s = mode === 'cover' ? Math.max(w / sw, h / sh) : Math.min(w / sw, h / sh)
  const dw = sw * s,
    dh = sh * s
  ctx.clearRect(0, 0, w, h)
  ctx.drawImage(src, 0, 0, sw, sh, (w - dw) / 2, (h - dh) / 2, dw, dh)
  return c
}

function renderTextSlot(slot: EvaEffectSlot, input: EvaTextEffect): EvaDrawable | null {
  const w = Math.max(1, Math.ceil(slot.width || 100)),
    h = Math.max(1, Math.ceil(slot.height || 32))
  const pair = createCanvas2D(w, h)
  if (!pair) return null
  const [c, ctx] = pair,
    fam = input.fontFamily || 'sans-serif',
    wt = input.fontWeight ?? 'normal'
  const px = input.fontSize ?? slot.fontSize ?? Math.max(12, Math.floor(h * 0.6))
  let text = input.text
  const setFont = (n: number) => {
    ctx.font = `${wt} ${n}px ${fam}`
  }
  setFont(px)
  if (ctx.measureText(text).width > w) {
    if (input.overflow === 'zoom') {
      let lo = 6,
        hi = px
      while (hi - lo > 0.5) {
        const mid = (lo + hi) / 2
        setFont(mid)
        ctx.measureText(text).width <= w ? (lo = mid) : (hi = mid)
      }
      setFont(Math.floor(lo))
    } else {
      const ell = '...',
        ellW = ctx.measureText(ell).width
      let lo = 0,
        hi = text.length
      while (lo < hi) {
        const mid = (lo + hi + 1) >> 1
        ctx.measureText(ellW <= w ? text.slice(0, mid) + ell : text.slice(0, mid)).width <= w
          ? (lo = mid)
          : (hi = mid - 1)
      }
      text = ellW <= w ? text.slice(0, lo) + ell : text.slice(0, lo)
    }
  }
  const align = input.align ?? 'center'
  ctx.clearRect(0, 0, w, h)
  ctx.fillStyle = input.color ?? slot.fontColor ?? '#ffffff'
  ctx.textAlign = align
  ctx.textBaseline = 'middle'
  ctx.fillText(
    text,
    align === 'left' || align === 'start' ? 0 : align === 'right' || align === 'end' ? w : w / 2,
    h / 2,
  )
  return c
}

function loadImage(src: string, crossOrigin?: string, signal?: AbortSignal): Promise<HTMLImageElement> {
  if (signal?.aborted) return Promise.reject(new EvaError('ABORTED', 'Aborted', {src}))
  if (typeof Image === 'undefined') return Promise.reject(new EvaError('EFFECT_LOAD_FAILED', 'No Image', {src}))
  return new Promise((res, rej) => {
    const img = new Image()
    let done = false
    const fin = (e?: EvaError) => {
      if (done) return
      done = true
      img.onload = img.onerror = null
      signal?.removeEventListener?.('abort', onAb)
      e ? rej(e) : res(img)
    }
    const onAb = () => fin(new EvaError('ABORTED', 'Aborted', {src}))
    signal?.addEventListener?.('abort', onAb, {once: true})
    img.crossOrigin = crossOrigin ?? 'anonymous'
    img.onload = () =>
      typeof img.decode === 'function'
        ? img.decode().then(
            () => fin(),
            () => fin(),
          )
        : fin()
    img.onerror = cause => fin(new EvaError('EFFECT_LOAD_FAILED', `Image load failed: ${src}`, {src, cause}))
    img.src = src
  })
}

const isDrawable = (v: unknown): v is EvaDrawable =>
  typeof v === 'object' && v !== null && ('width' in v || 'naturalWidth' in v)
const isTextFx = (v: EvaEffectInput): v is EvaTextEffect =>
  typeof v === 'object' && v !== null && typeof (v as EvaTextEffect).text === 'string'
const isImgFx = (v: EvaEffectInput): v is EvaImageEffect => typeof v === 'object' && v !== null && 'src' in v

export async function fetchVapMeta(dataUrl: string, signal?: AbortSignal): Promise<EvaBinaryMeta> {
  try {
    const res = await fetch(dataUrl, signal ? {signal} : undefined)
    if (!res.ok) throw new EvaError('LOAD_FAILED', `HTTP ${res.status}`, {src: dataUrl})
    try {
      return normalizeVapMeta(await res.json())
    } catch (e) {
      throw toEvaError(e, 'META_PARSE_FAILED', dataUrl)
    }
  } catch (e) {
    throw toEvaError(
      e,
      signal?.aborted || (e as {name?: string} | null)?.name === 'AbortError' ? 'ABORTED' : 'LOAD_FAILED',
      dataUrl,
    )
  }
}

export async function preloadMemory(src: string, options?: EvaPreloadOptions): Promise<EvaPreloadResult> {
  try {
    const {binaryMeta} = await defaultEvaCache.loadEntry(src, {
      parseMeta: true,
      signal: options?.signal,
      storage: options?.storage,
    })
    return {ok: true, meta: binaryMeta ? buildAssetMeta(binaryMeta, null, 'right', binaryMeta.isHevc) : null}
  } catch (e) {
    return {
      ok: false,
      error: toEvaError(
        e,
        options?.signal?.aborted || (e as {name?: string} | null)?.name === 'AbortError' ? 'ABORTED' : 'LOAD_FAILED',
        src,
      ),
    }
  }
}

export async function resolveRuntimeSource(
  input: EvaSourceInput,
  lo: EvaLoadOptions | undefined,
  opts: {readonly signal?: AbortSignal; readonly storage?: EvaStorageAdapter | false},
): Promise<ResolvedSourcePayload> {
  const cleanups: Array<() => void> = []
  const mkObj = (b: Blob) => {
    const u = URL.createObjectURL(b)
    cleanups.push(() => {
      try {
        URL.revokeObjectURL(u)
      } catch {}
    })
    return u
  }
  const clean = () => {
    for (const f of cleanups) f()
  }
  const isB = typeof Blob !== 'undefined' && input.src instanceof Blob
  const parseMeta = Boolean(
    lo?.effects || lo?.slots || input.dataUrl || input.parseMeta === true || (isB && input.parseMeta !== false),
  )
  const toUrl = (s: string | Blob) => (typeof s === 'string' ? s : mkObj(s))
  try {
    if (input.dataUrl) {
      const binaryMeta = await fetchVapMeta(input.dataUrl, opts.signal)
      return {videoUrl: toUrl(input.src), hevcUrl: input.hevcSrc ? toUrl(input.hevcSrc) : null, binaryMeta, clean}
    }
    if (input.hevcSrc && isHevcSupported()) {
      if (typeof input.hevcSrc === 'string') {
        const lease = await defaultEvaCache.acquire(input.hevcSrc, {
          parseMeta,
          signal: opts.signal,
          storage: opts.storage,
        })
        cleanups.push(() => lease.release())
        return {videoUrl: toUrl(input.src), hevcUrl: lease.objectUrl, binaryMeta: lease.binaryMeta, clean}
      }
      return {
        videoUrl: toUrl(input.src),
        hevcUrl: mkObj(input.hevcSrc),
        binaryMeta: parseMeta ? await parseEvaMeta(input.hevcSrc) : null,
        clean,
      }
    }
    const hevcUrl = input.hevcSrc ? toUrl(input.hevcSrc) : null
    if (isB)
      return {
        videoUrl: mkObj(input.src as Blob),
        hevcUrl,
        binaryMeta: parseMeta ? await parseEvaMeta(input.src as Blob) : null,
        clean,
      }
    const lease = await defaultEvaCache.acquire(input.src as string, {
      parseMeta,
      signal: opts.signal,
      storage: opts.storage,
    })
    cleanups.push(() => lease.release())
    return {videoUrl: lease.objectUrl, hevcUrl, binaryMeta: lease.binaryMeta, clean}
  } catch (e) {
    clean()
    throw e
  }
}

export async function applyLoadEffects(
  session: EffectsSession,
  renderer: EvaFrameRenderer,
  lo: EvaLoadOptions | undefined,
  bm: EvaBinaryMeta | null,
  video: HTMLVideoElement,
  alphaDir: EvaAlphaDirection,
  usedHevc: boolean,
  sig?: AbortSignal,
): Promise<EvaAssetMeta> {
  if (lo?.slots || lo?.effects) {
    if (renderer.backend === 'webgl') session.mount(renderer)
    if (lo.slots) session.setSlots(lo.slots, bm)
    if (lo.effects) await session.updateEffects(lo.effects, bm, sig)
  }
  return buildAssetMeta(bm, video, alphaDir, usedHevc)
}

export function createEffectsSession(): EffectsSession {
  let ver = 0,
    opSeq = 0,
    mounted: EvaFrameRenderer | null = null,
    pass: EvaOverlayPass | null = null
  const state: Record<string, EvaEffectInput> = {},
    resolved = new Map<number | string, ResolvedSlot>()
  const prune = () => {
    if (pass) pass.pruneTextures(new Set([...resolved.values()].map(x => x.drawable)))
  }

  return {
    mount(r) {
      if (r.backend !== 'webgl' || mounted === r) return
      mounted = r
      pass = null
      attachOverlayPass(r, gl => {
        pass = createOverlayPass(gl)
        return pass
      })
    },
    setSlots(slots, meta) {
      opSeq += 1
      resolved.clear()
      if (slots && meta) {
        for (const s of meta.effects) {
          const e = lookupTag(slots, s.tag)
          if (e) resolved.set(s.id, {drawable: fitDrawable(e.source, s, e.scaleMode ?? s.scaleMode), version: ++ver})
        }
      }
      prune()
    },
    async updateEffects(effects, meta, sig) {
      const myOp = ++opSeq
      if (effects === null) {
        for (const k of Object.keys(state)) delete state[k]
        resolved.clear()
        prune()
        return
      }
      for (const [k, v] of Object.entries(effects)) {
        if (v === null) delete state[k]
        else if (v !== undefined) state[k] = v
      }
      if (!meta) return
      const snap = {...state}
      const res = await Promise.all(
        meta.effects.map(async s => {
          const inp = lookupTag(snap, s.tag)
          if (inp === undefined || inp === null) return null
          if (isTextFx(inp) || (s.type === 'txt' && typeof inp === 'string'))
            return [s.id, renderTextSlot(s, typeof inp === 'string' ? {text: inp} : inp)] as const
          if (isDrawable(inp)) return [s.id, fitDrawable(inp, s, s.scaleMode)] as const
          if (typeof inp === 'string')
            return [s.id, fitDrawable(await loadImage(inp, undefined, sig), s, s.scaleMode)] as const
          if (isImgFx(inp)) {
            const src = typeof inp.src === 'string' ? await loadImage(inp.src, inp.crossOrigin, sig) : inp.src
            return [s.id, fitDrawable(src, s, inp.scaleMode ?? s.scaleMode)] as const
          }
          return null
        }),
      )
      if (sig?.aborted) throw new EvaError('ABORTED', 'Aborted')
      if (myOp !== opSeq) return
      resolved.clear()
      for (const item of res) if (item?.[1]) resolved.set(item[0], {drawable: item[1], version: ++ver})
      prune()
    },
    getOverlays(meta, frame) {
      const list = meta && resolved.size ? meta.frames.get(frame) : undefined
      if (!list?.length) return undefined
      const out: EvaOverlayQuad[] = []
      for (const p of list) {
        const r = resolved.get(p.effectId)
        if (r)
          out.push({drawable: r.drawable, renderFrame: p.renderFrame, outputFrame: p.outputFrame, version: r.version})
      }
      return out.length ? out : undefined
    },
    reset() {
      opSeq += 1
      for (const k of Object.keys(state)) delete state[k]
      resolved.clear()
      pass?.clearTextures()
    },
  }
}
