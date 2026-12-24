import type {EvaAutoRendererOptions, EvaBinaryMeta, EvaFrameRenderer, EvaRendererOptions} from '../types'
import {createCanvas2DRenderer} from './canvas2d'
import {createWebGLRenderer, disposeWebGLForFallback, registerOverlayPassDelegate} from './webgl'

export function createAutoRenderer(canvas: HTMLCanvasElement, options: EvaAutoRendererOptions = {}): EvaFrameRenderer {
  const prefer = options.prefer ?? 'auto',
    maxLosses = Math.max(1, options.maxContextLosses ?? 2)
  const windowMs = Math.max(0, options.contextLossWindowMs ?? 10_000)
  const allowFallback = prefer !== 'webgl' && (options.fallbackToCanvas2D ?? true)
  const cfg: {
    alphaDirection?: EvaRendererOptions['alphaDirection']
    alphaMode?: EvaRendererOptions['alphaMode']
    syncIntrinsicSize?: boolean
    gpuFlushStrategy?: EvaRendererOptions['gpuFlushStrategy']
  } = {
    alphaDirection: options.alphaDirection,
    alphaMode: options.alphaMode,
    syncIntrinsicSize: options.syncIntrinsicSize,
    gpuFlushStrategy: options.gpuFlushStrategy,
  }
  let video: HTMLVideoElement | null = null,
    meta: EvaBinaryMeta | null = null
  let losses: number[] = [],
    destroyed = false,
    destroyTask: Promise<void> | null = null,
    active: EvaFrameRenderer

  const onContextLost = () => {
    options.onContextLost?.()
    if (destroyed || active.backend !== 'webgl' || !allowFallback) return
    const now = Date.now()
    losses = losses.filter(ts => now - ts <= windowMs)
    losses.push(now)
    if (losses.length < maxLosses) return
    try {
      const next = createCanvas2DRenderer(canvas, cfg)
      disposeWebGLForFallback(active)
      if (video) next.bind(video, meta)
      active = next
      options.onFallback?.('context-lost')
    } catch {
      /* canvas locked to webgl */
    }
  }

  if (prefer === 'canvas2d') active = createCanvas2DRenderer(canvas, cfg)
  else {
    try {
      active = createWebGLRenderer(canvas, {...cfg, onContextLost, onContextRestored: options.onContextRestored})
    } catch (err) {
      if (!allowFallback) throw err
      active = createCanvas2DRenderer(canvas, cfg)
      options.onFallback?.('init-failed')
    }
  }
  const renderer: EvaFrameRenderer = {
    get backend() {
      return active.backend
    },
    get isContextLost() {
      return active.isContextLost
    },
    configure(p) {
      cfg.alphaDirection = p.alphaDirection ?? cfg.alphaDirection
      cfg.alphaMode = p.alphaMode ?? cfg.alphaMode
      cfg.syncIntrinsicSize = p.syncIntrinsicSize ?? cfg.syncIntrinsicSize
      active.configure(p)
    },
    bind(v, m) {
      if (!destroyed) {
        video = v
        meta = m ?? null
        active.bind(v, m)
      }
    },
    render: o => active.render(o),
    presentLastFrame: () => active.presentLastFrame(),
    clear: () => active.clear(),
    destroy() {
      if (!destroyTask) {
        destroyed = true
        video = meta = null
        destroyTask = active.destroy()
      }
      return destroyTask
    },
  }
  registerOverlayPassDelegate(renderer, () => active)
  return renderer
}
