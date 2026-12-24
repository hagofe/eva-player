import {EvaError} from '../error'
import type {EvaBinaryMeta, EvaFrameRenderer, EvaOverlayQuad, EvaRect, EvaRendererOptions} from '../types'

export function createCanvas2DRenderer(canvas: HTMLCanvasElement, options: EvaRendererOptions = {}): EvaFrameRenderer {
  const doc = canvas.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  const scratch = doc?.createElement?.('canvas') ?? null
  const c2dOpts: CanvasRenderingContext2DSettings = {willReadFrequently: true}
  const displayCtx = canvas.getContext('2d', c2dOpts),
    scratchCtx = scratch?.getContext('2d', c2dOpts) ?? null
  if (!displayCtx || !scratch || !scratchCtx) throw new EvaError('RENDERER_UNAVAILABLE', 'Canvas 2D unavailable')

  let alphaDir = options.alphaDirection ?? 'right',
    alphaMode = options.alphaMode ?? 'premultiplied'
  let syncSize = options.syncIntrinsicSize ?? true
  let video: HTMLVideoElement | null = null,
    meta: EvaBinaryMeta | null = null
  let hasFrame = false,
    destroyed = false,
    lastW = 0,
    lastH = 0
  let lastImg: ImageData | null = null,
    lastBase: ImageData | null = null

  const resolveLayout = () => {
    const vW = meta?.videoSize.width || video?.videoWidth || 0
    const vH = meta?.videoSize.height || video?.videoHeight || 0
    if (vW <= 0 || vH <= 0) return null
    if (meta) {
      return {
        dW: meta.displaySize.width || meta.rgbFrame[2],
        dH: meta.displaySize.height || meta.rgbFrame[3],
        rgb: meta.rgbFrame,
        alpha: meta.alphaFrame,
      }
    }
    const hW = vW >> 1
    if (hW <= 0) return null
    const L = alphaDir === 'left'
    return {
      dW: hW,
      dH: vH,
      rgb: (L ? [hW, 0, hW, vH] : [0, 0, hW, vH]) as EvaRect,
      alpha: (L ? [0, 0, hW, vH] : [hW, 0, hW, vH]) as EvaRect,
    }
  }
  const fitScratch = (w: number, h: number) => {
    if (scratch.width < w) scratch.width = w
    if (scratch.height < h) scratch.height = h
  }
  const blit = (data: ImageData, sW: number, sH: number) => {
    const dW = canvas.width || sW,
      dH = canvas.height || sH
    if (dW === sW && dH === sH) {
      displayCtx.putImageData(data, 0, 0)
      return
    }
    fitScratch(sW, sH)
    scratchCtx.clearRect(0, 0, sW, sH)
    scratchCtx.putImageData(data, 0, 0)
    displayCtx.clearRect(0, 0, dW, dH)
    displayCtx.drawImage(scratch, 0, 0, sW, sH, 0, 0, dW, dH)
  }
  const presentWithOverlays = (base: ImageData, dW: number, dH: number, overlays?: readonly EvaOverlayQuad[]) => {
    blit(base, dW, dH)
    if (!overlays?.length || !video || video.readyState < 2) {
      lastImg = base
      lastW = dW
      lastH = dH
      return
    }
    const sx = (canvas.width || dW) / dW,
      sy = (canvas.height || dH) / dH
    for (let i = 0; i < overlays.length; i++) {
      const q = overlays[i],
        [ox, oy, ow, oh] = q.renderFrame,
        [mx, my, mw, mh] = q.outputFrame
      if (ow <= 0 || oh <= 0 || mw <= 0 || mh <= 0) continue
      const iw = Math.max(1, Math.round(ow)),
        ih = Math.max(1, Math.round(oh))
      fitScratch(iw, ih)
      scratchCtx.clearRect(0, 0, iw, ih)
      scratchCtx.drawImage(q.drawable, 0, 0, iw, ih)
      const slot = scratchCtx.getImageData(0, 0, iw, ih)
      scratchCtx.clearRect(0, 0, iw, ih)
      scratchCtx.drawImage(video, mx, my, mw, mh, 0, 0, iw, ih)
      const mask = scratchCtx.getImageData(0, 0, iw, ih).data,
        s = slot.data
      for (let p = 0; p < s.length; p += 4) s[p + 3] = Math.round((s[p + 3] * mask[p]) / 255)
      scratchCtx.clearRect(0, 0, iw, ih)
      scratchCtx.putImageData(slot, 0, 0)
      displayCtx.drawImage(scratch, 0, 0, iw, ih, ox * sx, oy * sy, ow * sx, oh * sy)
    }
    lastW = canvas.width || dW
    lastH = canvas.height || dH
    lastImg = displayCtx.getImageData(0, 0, lastW, lastH)
  }

  return {
    backend: 'canvas2d',
    isContextLost: false,
    configure(p) {
      alphaDir = p.alphaDirection ?? alphaDir
      alphaMode = p.alphaMode ?? alphaMode
      syncSize = p.syncIntrinsicSize ?? syncSize
    },
    bind(v, m) {
      if (destroyed) return
      if (video !== v) {
        hasFrame = false
        lastImg = lastBase = null
      }
      video = v
      meta = m ?? null
      const l = resolveLayout()
      if (l && syncSize && (canvas.width !== l.dW || canvas.height !== l.dH)) {
        canvas.width = l.dW
        canvas.height = l.dH
      }
    },
    render(o) {
      if (destroyed || !video) return false
      if (o?.forceUpload === false) {
        if (!hasFrame || !lastBase) return false
        presentWithOverlays(lastBase, lastBase.width, lastBase.height, o.overlays)
        return true
      }
      if (video.readyState < 2 || video.seeking || video.videoWidth <= 0 || video.videoHeight <= 0) {
        if (!hasFrame || !lastImg) return false
        blit(lastImg, lastW, lastH)
        return true
      }
      const l = resolveLayout()
      if (!l) return false
      const {
        dW,
        dH,
        rgb: [rx, ry, rw, rh],
        alpha: [ax, ay, aw, ah],
      } = l
      if (syncSize && (canvas.width !== dW || canvas.height !== dH)) {
        canvas.width = dW
        canvas.height = dH
      }
      fitScratch(dW, dH)
      scratchCtx.clearRect(0, 0, dW, dH)
      scratchCtx.drawImage(video, rx, ry, rw, rh, 0, 0, dW, dH)
      const rgb = scratchCtx.getImageData(0, 0, dW, dH)
      scratchCtx.clearRect(0, 0, dW, dH)
      scratchCtx.drawImage(video, ax, ay, aw, ah, 0, 0, dW, dH)
      const alpha = scratchCtx.getImageData(0, 0, dW, dH).data,
        dst = rgb.data,
        premul = alphaMode === 'premultiplied'
      for (let i = 0; i < dst.length; i += 4) {
        const a = alpha[i]
        dst[i + 3] = a
        if (premul) {
          if (a === 0) dst[i] = dst[i + 1] = dst[i + 2] = 0
          else if (a < 255) {
            const inv = 255 / a
            dst[i] = Math.min(255, Math.round(dst[i] * inv))
            dst[i + 1] = Math.min(255, Math.round(dst[i + 1] * inv))
            dst[i + 2] = Math.min(255, Math.round(dst[i + 2] * inv))
          }
        }
      }
      lastBase = rgb
      presentWithOverlays(rgb, dW, dH, o?.overlays)
      return (hasFrame = true)
    },
    presentLastFrame() {
      if (destroyed || !hasFrame || !lastImg) return false
      blit(lastImg, lastW, lastH)
      return true
    },
    clear() {
      if (!destroyed) {
        displayCtx.clearRect(0, 0, canvas.width, canvas.height)
        hasFrame = false
        lastImg = lastBase = null
      }
    },
    destroy() {
      if (destroyed) return Promise.resolve()
      destroyed = true
      displayCtx.clearRect(0, 0, canvas.width, canvas.height)
      canvas.width = canvas.height = scratch.width = scratch.height = 0
      video = meta = lastImg = lastBase = null
      hasFrame = false
      return Promise.resolve()
    },
  }
}
