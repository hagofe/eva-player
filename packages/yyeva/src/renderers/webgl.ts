import type {EvaOverlayPass} from '../effects/overlayPass'
import {EvaError} from '../error'
import {runDestroyWithBarrier} from '../gpuBarrier'
import type {
  EvaAlphaDirection,
  EvaAlphaMode,
  EvaBinaryMeta,
  EvaFrameRenderer,
  EvaOverlayQuad,
  EvaRendererOptions,
} from '../types'
import {CONTEXT_LOST_EVENT, createGlKernel, destroyGlKernel, uploadVideoTexture, type GlKernel} from './glKernel'

export type OverlayPassFactory = (gl: WebGLRenderingContext) => EvaOverlayPass | null
type Hook = {a: (p: EvaOverlayPass | OverlayPassFactory | null) => boolean; f?: () => void}
const hooks = new WeakMap<EvaFrameRenderer, Hook>()

export const attachOverlayPass = (r: EvaFrameRenderer, p: EvaOverlayPass | OverlayPassFactory | null): boolean =>
  hooks.get(r)?.a(p) ?? false
export const disposeWebGLForFallback = (r: EvaFrameRenderer): void => {
  hooks.get(r)?.f?.()
}
export const registerOverlayPassDelegate = (o: EvaFrameRenderer, get: () => EvaFrameRenderer): void => {
  hooks.set(o, {a: p => attachOverlayPass(get(), p)})
}

export function createWebGLRenderer(canvas: HTMLCanvasElement, options: EvaRendererOptions = {}): EvaFrameRenderer {
  let k: GlKernel | null = createGlKernel(canvas)
  if (!k) throw new EvaError('RENDERER_UNAVAILABLE', 'WebGL1 unavailable')
  let vt = k.videoTex,
    alphaDir: EvaAlphaDirection = 'right',
    alphaMode: EvaAlphaMode = 'premultiplied',
    syncSize = true
  let video: HTMLVideoElement | null = null,
    meta: EvaBinaryMeta | null = null
  let pass: EvaOverlayPass | null = null,
    factory: OverlayPassFactory | null = null
  let lastOverlays: readonly EvaOverlayQuad[] | undefined
  let lost = false,
    alive = true,
    destroyTask: Promise<void> | null = null
  let vW = 0,
    vH = 0,
    dW = 0,
    dH = 0

  const dropPass = () => {
    pass?.destroy()
    pass = null
  }
  const resetFrame = () => {
    vt.hasFrame = false
    lastOverlays = undefined
  }
  const syncDims = () => {
    vW = meta?.videoSize.width || vt.width || video?.videoWidth || 0
    vH = meta?.videoSize.height || vt.height || video?.videoHeight || 0
    if (vW < 1 || vH < 1) return false
    dW = meta ? meta.displaySize.width || meta.rgbFrame[2] : vW >> 1
    dH = meta ? meta.displaySize.height || meta.rgbFrame[3] : vH
    if (syncSize && dW > 0 && dH > 0 && (canvas.width !== dW || canvas.height !== dH)) {
      canvas.width = dW
      canvas.height = dH
    }
    return true
  }
  const draw = (overlays?: readonly EvaOverlayQuad[]) => {
    if (!k || !syncDims()) return false
    k.gl.viewport(0, 0, canvas.width || dW, canvas.height || dH)
    k.gl.disable(0x0be2)
    const premul = alphaMode === 'premultiplied'
    if (meta) {
      const [rx, ry, rw, rh] = meta.rgbFrame,
        [ax, ay, aw, ah] = meta.alphaFrame
      k.drawVideo(
        rx / vW,
        ry / vH,
        (rx + rw) / vW,
        (ry + rh) / vH,
        ax / vW,
        ay / vH,
        (ax + aw) / vW,
        (ay + ah) / vH,
        premul,
      )
    } else {
      const L = alphaDir === 'left' ? 0.5 : 0
      k.drawVideo(L, 0, L + 0.5, 1, 0.5 - L, 0, 1 - L, 1, premul)
    }
    if (overlays?.length && pass && vt.texture) pass.draw(overlays, vt.texture, dW, dH, vW, vH)
    lastOverlays = overlays
    return true
  }
  const onLost = (e: Event) => {
    if (!alive) return
    e.preventDefault()
    lost = true
    vt.width = vt.height = 0
    vt.hasFrame = false
    pass?.resetTextures()
    options.onContextLost?.()
  }
  const onRestored = () => {
    const nk = alive ? createGlKernel(canvas) : null
    if (!nk) return
    k = nk
    vt = nk.videoTex
    lost = false
    if (factory) pass = factory(nk.gl)
    else pass?.reattach(nk.gl)
    options.onContextRestored?.()
  }
  const listen = (on: boolean) => {
    const fn = on ? canvas.addEventListener : canvas.removeEventListener
    fn?.call(canvas, CONTEXT_LOST_EVENT, onLost)
    fn?.call(canvas, 'webglcontextrestored', onRestored)
  }
  const teardown = async (alreadyLost: boolean, resetCanvasSize: boolean) => {
    try {
      dropPass()
      const cur = k
      k = null
      if (cur) await destroyGlKernel(cur, {alreadyLost, resetCanvasSize})
    } finally {
      listen(false)
      video = meta = factory = null
      lastOverlays = undefined
    }
  }
  listen(true)

  const renderer: EvaFrameRenderer = {
    backend: 'webgl',
    get isContextLost() {
      return lost
    },
    configure(p) {
      alphaDir = p.alphaDirection ?? alphaDir
      alphaMode = p.alphaMode ?? alphaMode
      syncSize = p.syncIntrinsicSize ?? syncSize
    },
    bind(v, m) {
      if (!alive) return
      if (video !== v) {
        resetFrame()
        pass?.clearTextures()
      }
      video = v
      meta = m ?? null
      syncDims()
    },
    render(o) {
      if (!alive || lost || !k || !video) return false
      if (o?.forceUpload !== false) uploadVideoTexture(k.gl, vt, video)
      return vt.hasFrame && draw(o?.overlays)
    },
    presentLastFrame: () => alive && !lost && !!k && vt.hasFrame && draw(lastOverlays),
    clear() {
      if (alive && !lost && k) {
        k.clear()
        resetFrame()
      }
    },
    destroy() {
      if (!destroyTask) {
        alive = false
        destroyTask = runDestroyWithBarrier(canvas, () => teardown(lost, true), options.gpuFlushStrategy)
      }
      return destroyTask
    },
  }
  renderer.configure(options)
  hooks.set(renderer, {
    a(p) {
      if (!alive) return false
      dropPass()
      if (typeof p === 'function') {
        factory = p
        pass = k && !lost ? p(k.gl) : null
      } else {
        factory = null
        pass = p
      }
      return !factory || !k || lost || !!pass
    },
    f() {
      if (alive) {
        alive = false
        destroyTask = teardown(true, false)
      }
    },
  })
  return renderer
}
