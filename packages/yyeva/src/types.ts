import type {EvaError} from './error'

type EvaSize = {readonly width: number; readonly height: number}

export type EvaAlphaDirection = 'right' | 'left'
export type EvaAlphaMode = 'premultiplied' | 'straight'
export type EvaRect = readonly [x: number, y: number, w: number, h: number]
export type EvaScaleMode = 'cover' | 'contain' | 'fill'

export interface EvaEffectSlot {
  readonly id: number | string
  readonly tag: string
  readonly type: 'img' | 'txt'
  readonly width: number
  readonly height: number
  readonly scaleMode: EvaScaleMode
  readonly fontColor?: string
  readonly fontSize?: number
}

export interface EvaFrameEffectPlacement {
  readonly effectId: number | string
  readonly renderFrame: EvaRect
  readonly outputFrame: EvaRect
}

export interface EvaBinaryMeta {
  readonly format: 'yyeva' | 'vap'
  readonly version: number
  readonly videoSize: EvaSize
  readonly displaySize: EvaSize
  readonly fps: number
  readonly hasAudio: boolean
  readonly isEffect: boolean
  readonly isHevc: boolean
  readonly rgbFrame: EvaRect
  readonly alphaFrame: EvaRect
  readonly effects: readonly EvaEffectSlot[]
  readonly effectsByTag: ReadonlyMap<string, EvaEffectSlot>
  readonly frames: ReadonlyMap<number, readonly EvaFrameEffectPlacement[]>
}

export interface EvaContainerSummary {
  readonly byteLength: number
  readonly mdatBytes: number
  readonly moovBytes: number
  readonly hasEmbeddedMeta: boolean
  readonly isHevc: boolean
}

export interface ParseEvaMetaOptions {
  readonly inflate?: (compressed: Uint8Array) => Uint8Array | Promise<Uint8Array>
}

export type EvaBackend = 'webgl' | 'canvas2d'
export type EvaDrawable = HTMLImageElement | HTMLCanvasElement | ImageBitmap

export interface EvaOverlayQuad {
  readonly drawable: EvaDrawable
  readonly renderFrame: EvaRect
  readonly outputFrame: EvaRect
  readonly version: number
}

export interface EvaRendererOptions {
  readonly alphaDirection?: EvaAlphaDirection
  readonly alphaMode?: EvaAlphaMode
  readonly syncIntrinsicSize?: boolean
  readonly gpuFlushStrategy?: 'auto' | 'none'
  readonly onContextLost?: () => void
  readonly onContextRestored?: () => void
}

export interface EvaAutoRendererOptions extends EvaRendererOptions {
  readonly prefer?: 'auto' | EvaBackend
  readonly maxContextLosses?: number
  readonly contextLossWindowMs?: number
  readonly fallbackToCanvas2D?: boolean
  readonly onFallback?: (reason: 'init-failed' | 'context-lost') => void
}

export interface EvaFrameRenderer {
  readonly backend: EvaBackend
  readonly isContextLost: boolean
  configure(patch: Partial<Pick<EvaRendererOptions, 'alphaDirection' | 'alphaMode' | 'syncIntrinsicSize'>>): void
  bind(video: HTMLVideoElement, meta?: EvaBinaryMeta | null): void
  render(options?: {readonly forceUpload?: boolean; readonly overlays?: readonly EvaOverlayQuad[]}): boolean
  presentLastFrame(): boolean
  clear(): void
  destroy(): Promise<void>
}

export type EvaAfterEnd = 'last-frame' | 'first-frame' | 'clear'
export type EvaInitialFrame = 'none' | 'first'
export type EvaParseMeta = 'auto' | boolean
export type EvaPlayerStatus =
  | 'idle'
  | 'loading'
  | 'ready'
  | 'playing'
  | 'paused'
  | 'stopped'
  | 'ended'
  | 'error'
  | 'disposed'
export type EvaPlayerErrorCode =
  | 'INVALID_SOURCE'
  | 'LOAD_FAILED'
  | 'DECODE_FAILED'
  | 'META_PARSE_FAILED'
  | 'EFFECT_LOAD_FAILED'
  | 'AUTOPLAY_BLOCKED'
  | 'RENDERER_UNAVAILABLE'
  | 'CONTEXT_LOST'
  | 'ABORTED'

export interface EvaStorageAdapter {
  get(key: string): Promise<ArrayBuffer | Blob | null> | ArrayBuffer | Blob | null
  set(key: string, value: ArrayBuffer | Blob): Promise<void> | void
  delete(key: string): Promise<void> | void
  clear?(): Promise<void> | void
}

export interface EvaMemoryCacheOptions {
  readonly maxEntries?: number
  readonly maxBytes?: number
}
export interface EvaIndexedDbStorageOptions {
  readonly dbName?: string
  readonly storeName?: string
  readonly maxEntries?: number
  readonly maxBytes?: number
}

export interface EvaAssetMeta {
  readonly size: EvaSize
  readonly videoSize: EvaSize
  readonly fps: number
  readonly frameCount: number
  readonly lastFrame: number
  readonly durationMs: number
  readonly alphaDirection: EvaAlphaDirection
  readonly hasAudio: boolean
  readonly hasEffects: boolean
  readonly isHevc: boolean
  readonly effectKeys: readonly string[]
  readonly slots: Readonly<Record<string, EvaEffectSlot>>
}

export interface EvaSlotDrawableEntry {
  readonly source: EvaDrawable
  readonly scaleMode?: EvaScaleMode
}
export type EvaSlotDrawables = Record<string, EvaSlotDrawableEntry>

export interface EvaSourceInput {
  readonly src: string | File | Blob
  readonly hevcSrc?: string | File | Blob | null
  readonly dataUrl?: string | null
  readonly parseMeta?: EvaParseMeta
  readonly alphaDirection?: EvaAlphaDirection
  readonly alphaMode?: EvaAlphaMode
}

export interface EvaTextEffect {
  readonly text: string
  readonly color?: string
  readonly fontSize?: number
  readonly fontFamily?: string
  readonly fontWeight?: string | number
  readonly align?: CanvasTextAlign
  readonly overflow?: 'zoom' | 'cut'
}

export interface EvaImageEffect {
  readonly src: string | EvaDrawable
  readonly scaleMode?: EvaScaleMode
  readonly crossOrigin?: string
}
export type EvaEffectInput = string | EvaDrawable | EvaTextEffect | EvaImageEffect | null | undefined
export type EvaEffectsMap = Record<string, EvaEffectInput>

export interface EvaPlayerConfig {
  readonly loop: boolean | number
  readonly afterEnd: EvaAfterEnd
  readonly initialFrame: EvaInitialFrame
  readonly endFrame: number | null
  readonly muted: boolean
  readonly alphaDirection: EvaAlphaDirection
  readonly alphaMode: EvaAlphaMode
  readonly renderer: 'auto' | EvaBackend
  readonly maxFps: number | null
  readonly syncIntrinsicSize: boolean
  readonly loadTimeoutMs: number
}

export interface EvaPlayerOptions extends Partial<EvaPlayerConfig> {
  readonly fallbackPolicy?: Pick<
    EvaAutoRendererOptions,
    'maxContextLosses' | 'contextLossWindowMs' | 'fallbackToCanvas2D'
  >
  readonly storage?: EvaStorageAdapter | false
}

export interface EvaFrameEvent {
  readonly frame: number
  readonly totalFrames: number
  readonly progress: number
  readonly currentTimeMs: number
  readonly durationMs: number
}
export type EvaPlayCancelReason = 'stop' | 'superseded' | 'aborted' | 'disposed'
export type EvaPlayOutcome =
  | {readonly status: 'ended'}
  | {readonly status: 'cancelled'; readonly reason: EvaPlayCancelReason}
  | {readonly status: 'timeout'}
  | {readonly status: 'error'; readonly error: EvaError}

export interface EvaPlayerEventMap {
  frame: EvaFrameEvent
  loop: {readonly count: number}
  error: EvaError
  autoplayBlocked: EvaError
  // biome-ignore lint/suspicious/noConfusingVoidType: payload-less events use void in EvaPlayerEventMap contract
  start: void
  // biome-ignore lint/suspicious/noConfusingVoidType: payload-less events use void in EvaPlayerEventMap contract
  pause: void
  // biome-ignore lint/suspicious/noConfusingVoidType: payload-less events use void in EvaPlayerEventMap contract
  resume: void
  // biome-ignore lint/suspicious/noConfusingVoidType: payload-less events use void in EvaPlayerEventMap contract
  stop: void
  // biome-ignore lint/suspicious/noConfusingVoidType: payload-less events use void in EvaPlayerEventMap contract
  end: void
  // biome-ignore lint/suspicious/noConfusingVoidType: payload-less events use void in EvaPlayerEventMap contract
  contextLost: void
  // biome-ignore lint/suspicious/noConfusingVoidType: payload-less events use void in EvaPlayerEventMap contract
  contextRestored: void
  rendererFallback: {readonly from: 'webgl'; readonly to: 'canvas2d'; readonly reason: 'init-failed' | 'context-lost'}
}

export interface EvaLoadOptions {
  readonly signal?: AbortSignal
  readonly slots?: EvaSlotDrawables
  readonly effects?: EvaEffectsMap
}
export interface EvaPlayOnceOptions {
  readonly timeoutMs?: number
  readonly signal?: AbortSignal
  readonly loop?: number
  readonly endFrame?: number | null
  readonly afterEnd?: EvaAfterEnd
}
export interface EvaPreloadOptions {
  readonly mode?: 'http' | 'memory'
  readonly signal?: AbortSignal
  readonly storage?: EvaStorageAdapter | false
}
export type EvaPreloadResult =
  | {readonly ok: true; readonly meta: EvaAssetMeta | null}
  | {readonly ok: false; readonly error: EvaError}

export interface EvaPlayer {
  readonly status: EvaPlayerStatus
  readonly backend: EvaBackend | null
  readonly meta: EvaAssetMeta | null
  configure(patch: Partial<EvaPlayerConfig>): void
  load(source: string | EvaSourceInput, options?: EvaLoadOptions): Promise<EvaAssetMeta>
  setSlots(slots: EvaSlotDrawables | null): void
  updateEffects(effects: EvaEffectsMap | null): Promise<void>
  play(): Promise<void>
  playOnce(options?: EvaPlayOnceOptions): Promise<EvaPlayOutcome>
  pause(): void
  resume(): Promise<void>
  stop(): void
  suspend(): void
  unsuspend(): Promise<void>
  seek(timeMs: number): Promise<void>
  seekFrame(frame: number): Promise<void>
  renderFrame(): boolean
  clear(): void
  unload(): void
  on<K extends keyof EvaPlayerEventMap>(event: K, handler: (payload: EvaPlayerEventMap[K]) => void): () => void
  destroy(): Promise<void>
}

export type EvaStageOffscreenPolicy = 'skip-upload' | 'pause-decode'
export type EvaStagePositioning = 'local' | 'viewport'
export type EvaStageSlotStatus = 'loading' | 'playing' | 'error'
export type EvaStageFit = 'contain' | 'cover' | 'fill'

export interface EvaStageSlotSnapshot {
  readonly status: EvaStageSlotStatus
  readonly composited: boolean
  readonly canvasOwnsFallback: boolean
}
export interface EvaStageStats {
  readonly fps: number
  readonly videos: number
  readonly playing: number
  readonly rendering: number
  readonly errors: number
  readonly targets: number
  readonly lost: boolean
}

export interface EvaStageOptions {
  readonly positioning?: EvaStagePositioning
  readonly alphaDirection?: EvaAlphaDirection
  readonly alphaMode?: EvaAlphaMode
  readonly offscreenPolicy?: EvaStageOffscreenPolicy
  readonly maxFps?: number | null
  readonly setupTimeoutMs?: number
  readonly transformUrl?: (url: string) => string
  readonly gpuFlushStrategy?: 'auto' | 'none'
  readonly onStats?: (stats: EvaStageStats) => void
  readonly onContextLost?: () => void
  readonly onContextRestored?: () => void
}

export interface EvaStageTargetRegistration {
  readonly src: string
  readonly target: HTMLElement
  readonly zOrder?: number
  readonly alphaDirection?: EvaAlphaDirection
  readonly alphaMode?: EvaAlphaMode
  readonly fit?: EvaStageFit
  readonly fallback?: {readonly src: string; readonly target?: HTMLElement}
  readonly onStateChange?: (snapshot: EvaStageSlotSnapshot) => void
}

export interface EvaStageHandle {
  update(patch: Partial<Pick<EvaStageTargetRegistration, 'zOrder' | 'alphaMode' | 'alphaDirection' | 'fit'>>): void
  replay(): void
  unregister(): void
}

export interface EvaStage {
  readonly isContextLost: boolean
  register(item: EvaStageTargetRegistration): EvaStageHandle
  resumeAll(): void
  pauseAll(): void
  getStats(): EvaStageStats
  destroy(): Promise<void>
}

export interface LegacyYYEvaOptions {
  container: HTMLElement
  videoUrl: string | File
  hevcUrl?: string | File
  dataUrl?: string
  videoID?: string
  loop?: boolean | number
  autoplay?: boolean
  mute?: boolean
  alphaDirection?: 'left' | 'right'
  mode?: 'AspectFill' | 'AspectFit' | 'Fill' | 'vertical' | 'horizontal' | 'contain' | 'cover'
  useMetaData?: boolean
  effects?: Record<string, unknown>
  endPause?: boolean
  endFrame?: number
  fps?: number
  renderType?: 'webgl' | 'webgpu' | 'canvas2d'
  onStart?: () => void
  onEnd?: () => void
  onError?: (err: unknown) => void
  onLoopCount?: (args: {count: number}) => void
}

export interface LegacyYYEvaHandle {
  start(): void
  stop(resetToStart?: boolean): void
  seek(timeSec: number): void
  destroy(): Promise<void>
  onStart?: () => void
  onEnd?: () => void
  onError?: (err: unknown) => void
}

export interface WechatPolyfill {
  ready: boolean
  initVideoIDPosition(list: string[]): void
  wxReady(): Promise<boolean>
}
