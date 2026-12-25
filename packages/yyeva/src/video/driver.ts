import {EvaError} from '../error'
import type {EvaPlayerErrorCode} from '../types'

type RVFCVideo = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, meta: {mediaTime?: number}) => void) => number
  cancelVideoFrameCallback?: (id: number) => void
}

const stops = new WeakMap<HTMLVideoElement, () => void>()
let hevc: boolean | null = null

export const mkErr = (code: EvaPlayerErrorCode, src?: string, cause?: unknown) =>
  new EvaError(
    code,
    (cause as Error)?.message || code,
    src !== undefined || cause !== undefined ? {src, cause} : undefined,
  )

function onEv(t: EventTarget, ev: string, fn: EventListener): () => void {
  t.addEventListener?.(ev, fn)
  return () => t.removeEventListener?.(ev, fn)
}

export function isHevcSupported(): boolean {
  if (hevc !== null) return hevc
  if (typeof document === 'undefined' || !document.createElement) return false
  try {
    const v = document.createElement('video')
    hevc = Boolean(
      v?.canPlayType &&
        ['hvc1.1.6.L93.B0', 'hev1.1.6.L93.B0', 'hvc1'].some(c => v.canPlayType(`video/mp4; codecs="${c}"`)),
    )
  } catch {
    hevc = false
  }
  return hevc
}

export function stopVideoLoop(v: HTMLVideoElement | null): void {
  if (!v) return
  stops.get(v)?.()
  stops.delete(v)
}

export function releaseManagedVideo(v: HTMLVideoElement | null): void {
  if (!v) return
  stopVideoLoop(v)
  try {
    v.pause()
  } catch {}
  try {
    v.removeAttribute('src')
  } catch {}
  try {
    v.load()
  } catch {}
  try {
    v.remove?.()
  } catch {}
}

const mediaErr = (v: HTMLVideoElement, src: string, fb: 'LOAD_FAILED' | 'DECODE_FAILED') =>
  mkErr(v.error?.code === 3 || v.error?.code === 4 ? 'DECODE_FAILED' : fb, src, v.error)

function waitVideo(
  v: HTMLVideoElement,
  src: string,
  ok: () => boolean,
  evs: readonly string[],
  sig: AbortSignal | undefined,
  ms: number,
  trigger: () => void,
): Promise<void> {
  if (sig?.aborted) return Promise.reject(mkErr('ABORTED', src))
  return new Promise((res, rej) => {
    const offs: Array<() => void> = []
    let t: ReturnType<typeof setTimeout> | undefined
    let done = false
    const end = (e?: EvaError) => {
      if (done) return
      done = true
      clearTimeout(t)
      for (const f of offs) f()
      e ? rej(e) : res()
    }
    const onOk = () => {
      if (ok()) end()
    }
    for (const ev of evs) offs.push(onEv(v, ev, onOk))
    offs.push(onEv(v, 'error', () => end(mediaErr(v, src, 'LOAD_FAILED'))))
    if (sig) offs.push(onEv(sig, 'abort', () => end(mkErr('ABORTED', src))))
    if (ms > 0) t = setTimeout(() => end(mkErr('LOAD_FAILED', src)), ms)
    try {
      trigger()
    } catch (e) {
      end(mkErr('DECODE_FAILED', src, e))
    }
  })
}

export async function loadManagedVideo(
  canvas: HTMLCanvasElement,
  url: string,
  hevcUrl: string | null,
  muted: boolean,
  loop: boolean,
  sig: AbortSignal | undefined,
  ms: number,
  requireFirstFrame = true,
): Promise<{readonly video: HTMLVideoElement; readonly usedHevc: boolean; readonly src: string}> {
  const doc = canvas.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  if (!doc?.createElement) throw mkErr('RENDERER_UNAVAILABLE')
  const v = doc.createElement('video')
  Object.assign(v, {crossOrigin: 'anonymous', playsInline: true, preload: 'auto', muted, loop: false})
  v.setAttribute?.('playsinline', '')
  v.setAttribute?.('webkit-playsinline', '')
  let src = hevcUrl && isHevcSupported() ? hevcUrl : url
  let usedHevc = src !== url
  const loadOne = (u: string) =>
    waitVideo(
      v,
      u,
      () => v.readyState >= 2 || (!requireFirstFrame && !usedHevc && v.readyState >= 1 && v.videoWidth > 0),
      ['loadeddata', 'canplay', 'loadedmetadata'],
      sig,
      ms,
      () => {
        v.src = u
        try {
          v.load()
        } catch {}
      },
    )
  try {
    try {
      await loadOne(src)
    } catch (e) {
      if (!usedHevc || (e instanceof EvaError && e.code === 'ABORTED') || sig?.aborted) throw e
      usedHevc = false
      src = url
      await loadOne(src)
    }
  } catch (e) {
    releaseManagedVideo(v)
    throw e
  }
  v.loop = loop
  return {video: v, usedHevc, src}
}

export async function playVideo(v: HTMLVideoElement, muted: boolean, src: string): Promise<void> {
  v.muted = muted
  try {
    await v.play()
  } catch (e) {
    const n = (e as Error)?.name
    throw mkErr(n === 'NotAllowedError' ? 'AUTOPLAY_BLOCKED' : n === 'AbortError' ? 'ABORTED' : 'DECODE_FAILED', src, e)
  }
}

export async function seekVideo(v: HTMLVideoElement, sec: number, src: string, sig?: AbortSignal): Promise<void> {
  const maxDur = Number.isFinite(v.duration) && v.duration > 0 ? v.duration : Number.POSITIVE_INFINITY
  const target = Math.max(0, Math.min(maxDur, sec))
  if (Math.abs((v.currentTime || 0) - target) < 5e-4 && v.readyState >= 2 && !v.seeking) return
  await waitVideo(
    v,
    src,
    () => !v.seeking && v.readyState >= 2,
    ['seeked', 'loadeddata', 'canplay'],
    sig,
    5000,
    () => {
      v.currentTime = target
    },
  )
}

export function startVideoLoop(
  v: HTMLVideoElement,
  src: string,
  onTick: (t: number) => boolean,
  onEnded: () => void,
  onError: (e: EvaError) => void,
  getMaxFps: () => number | null,
  immediate = true,
): void {
  stopVideoLoop(v)
  let run = true,
    drawn = false,
    lastTs = Number.NEGATIVE_INFINITY,
    lastT = -1,
    vfc: number | null = null,
    raf: number | null = null
  const rvfc = v as RVFCVideo,
    canVfc = typeof rvfc.requestVideoFrameCallback === 'function'
  const offs = [
    onEv(v, 'ended', () => {
      if (run) onEnded()
    }),
    onEv(v, 'error', () => {
      if (run) onError(mediaErr(v, src, 'DECODE_FAILED'))
    }),
  ]
  stops.set(v, () => {
    run = false
    if (vfc !== null) {
      try {
        rvfc.cancelVideoFrameCallback?.(vfc)
      } catch {}
      vfc = null
    }
    if (raf !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(raf)
      raf = null
    }
    for (const o of offs) o()
  })
  const paint = (now: number, t: number) => {
    if (onTick(t) === false) return
    drawn = true
    lastTs = now
    lastT = t
  }
  const next = () => {
    if (!run) return
    if (canVfc)
      vfc = rvfc.requestVideoFrameCallback!((n, m) => {
        vfc = null
        step(n, m?.mediaTime)
      })
    else if (typeof requestAnimationFrame === 'function')
      raf = requestAnimationFrame(n => {
        raf = null
        step(n)
      })
  }
  const step = (now: number, mt?: number) => {
    if (!run) return
    const mf = getMaxFps(),
      md = mf && mf > 0 ? 1000 / mf : 0,
      t = mt ?? v.currentTime ?? 0
    if ((!drawn || canVfc || Math.abs(t - lastT) > 1e-6) && (!drawn || md <= 0 || now - lastTs >= md)) paint(now, t)
    next()
  }
  if (immediate && v.readyState >= 2 && !v.seeking)
    paint(typeof performance !== 'undefined' ? performance.now() : Date.now(), v.currentTime || 0)
  next()
}
