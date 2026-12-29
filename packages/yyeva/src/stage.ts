import {
  type AnimStage,
  type StageLayerHandle,
  type WebGL1RenderContext,
  type WebGL1StageLayer,
  computeFitBox,
  createAnimStage,
} from '@hagoss/anim-stage'
import {
  type GlProgramBundle,
  compileProgram,
  createSeededTexture,
  deleteProgramBundle,
  resetVertexAttribArrays,
} from '@hagoss/anim-stage/gl'
import {EvaError} from './error'
import {type VideoTextureState, uploadVideoTexture} from './renderers/glKernel'
import type {
  EvaAlphaDirection,
  EvaAlphaMode,
  EvaStage,
  EvaStageFit,
  EvaStageHandle,
  EvaStageOffscreenPolicy,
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

export interface EvaAnimStageRegistration extends EvaStageTargetRegistration {
  /** A shared video pauses offscreen only if every registration opts into pause-decode. */
  readonly offscreenPolicy?: EvaStageOffscreenPolicy
  /** The first registration for a resolved URL sets the shared video's setup timeout. */
  readonly setupTimeoutMs?: number
  readonly transformUrl?: (url: string) => string
}

interface Fallback {
  image: HTMLImageElement
  target: HTMLElement
  texture: WebGLTexture | null
  unavailable: boolean
  rect?: DOMRectReadOnly
}

interface Slot {
  resource: Resource
  target: HTMLElement
  pauseDecode: boolean
  visible: boolean
  fit: EvaStageFit
  zOrder: number
  alphaDirection: EvaAlphaDirection
  alphaMode: EvaAlphaMode
  configChanged: boolean
  mode: 'none' | 'video' | 'fallback'
  lastFbReady: boolean
  fallback?: Fallback
  onStateChange?: EvaStageTargetRegistration['onStateChange']
  last?: EvaStageSlotSnapshot
  layerHandle?: StageLayerHandle
  hasGl: boolean
  disposed: boolean
}

interface Resource {
  pool: StageEvaPool
  src: string
  video: HTMLVideoElement
  targets: Set<Slot>
  texState: VideoTextureState
  glRefCount: number
  needsRestartAfterRestore: boolean
  state: EvaStageSlotStatus
  time: number
  dirty: boolean
  frameHandle?: number
  setupTimeoutMs: number
  timer?: ReturnType<typeof setTimeout>
  playAttempt: number
  playbackTime: number
  retryOnResume: boolean
  suspended: boolean
  offscreenPaused: boolean
  released: boolean
}

interface StageEvaPool {
  stage: AnimStage
  resources: Map<string, Resource>
  slots: Set<Slot>
  observed: Map<Element, Set<Slot>>
  observer?: IntersectionObserver
  manualResume: boolean
  gl: WebGLRenderingContext | null
  evaProgram: EvaProgram | null
  glRefCount: number
}

const pools = new WeakMap<AnimStage, StageEvaPool>()
const noopHandle: EvaStageHandle = {update() {}, replay() {}, unregister() {}}

function getPool(stage: AnimStage): StageEvaPool {
  let pool = pools.get(stage)
  if (!pool) {
    pool = {
      stage,
      resources: new Map(),
      slots: new Set(),
      observed: new Map(),
      manualResume: false,
      gl: null,
      evaProgram: null,
      glRefCount: 0,
    }
    pools.set(stage, pool)
  }
  return pool
}

const vertexShader = `
attribute vec2 a_pos;
uniform vec4 u_rgb, u_alpha;
varying highp vec2 v_rgb, v_alpha;
void main() {
  vec2 uv = a_pos * 0.5 + 0.5;
  uv.y = 1.0 - uv.y;
  v_rgb = mix(u_rgb.xy, u_rgb.zw, uv);
  v_alpha = mix(u_alpha.xy, u_alpha.zw, uv);
  gl_Position = vec4(a_pos, 0.0, 1.0);
}`
const fragmentShader = `
precision mediump float;
#ifdef GL_FRAGMENT_PRECISION_HIGH
varying highp vec2 v_rgb, v_alpha;
#else
varying mediump vec2 v_rgb, v_alpha;
#endif
uniform sampler2D u_video;
uniform float u_premultiplied;
void main() {
  vec3 rgb = texture2D(u_video, v_rgb).rgb;
  float a = texture2D(u_video, v_alpha).r;
  gl_FragColor = vec4(u_premultiplied > 0.5 ? min(rgb, vec3(a)) : rgb * a, a);
}`

interface EvaProgram extends GlProgramBundle {
  quadBuffer: WebGLBuffer
  attribLocations: readonly [number]
  rgbLoc: WebGLUniformLocation
  alphaLoc: WebGLUniformLocation
  premulLoc: WebGLUniformLocation
}

function createEvaProgram(gl: WebGLRenderingContext): EvaProgram {
  const bundle = compileProgram(gl, vertexShader, fragmentShader)
  if (!bundle) throw new EvaError('RENDERER_UNAVAILABLE', 'EVA shader compilation failed')
  const {program} = bundle
  let quadBuffer: WebGLBuffer | null = null
  try {
    const posLoc = gl.getAttribLocation(program, 'a_pos')
    const rgbLoc = gl.getUniformLocation(program, 'u_rgb')
    const alphaLoc = gl.getUniformLocation(program, 'u_alpha')
    const premulLoc = gl.getUniformLocation(program, 'u_premultiplied')
    const videoLoc = gl.getUniformLocation(program, 'u_video')
    quadBuffer = gl.createBuffer()
    if (!quadBuffer || posLoc < 0 || rgbLoc === null || alphaLoc === null || premulLoc === null || videoLoc === null)
      throw new EvaError('RENDERER_UNAVAILABLE', 'EVA shader initialization failed')
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
    gl.useProgram(program)
    gl.uniform1i(videoLoc, 0)
    return {...bundle, quadBuffer, attribLocations: [posLoc], rgbLoc, alphaLoc, premulLoc}
  } catch (error) {
    if (quadBuffer) gl.deleteBuffer(quadBuffer)
    deleteProgramBundle(gl, bundle)
    throw error
  }
}

function hasPendingVideoFrame(r: Resource): boolean {
  const v = r.video
  return (
    r.state !== 'error' &&
    v.readyState >= 2 &&
    !v.seeking &&
    v.videoWidth > 0 &&
    v.videoHeight > 0 &&
    (!r.texState.hasFrame || r.dirty || (r.frameHandle === undefined && r.time !== v.currentTime))
  )
}

function drawVideo(gl: WebGLRenderingContext, slot: Slot, program: EvaProgram): boolean {
  const r = slot.resource
  const texture = r.texState.texture
  if (!texture || r.state === 'error') return false
  const {attribLocations, quadBuffer, rgbLoc, alphaLoc, premulLoc} = program
  const [posLoc] = attribLocations
  const right = slot.alphaDirection === 'right'
  try {
    // All slots prepare before the paint pass. Only the first visible draw consumes a decoded frame.
    if (hasPendingVideoFrame(r) && uploadVideoTexture(gl, r.texState, r.video)) {
      r.time = r.video.currentTime
      r.dirty = false
    }
    if (!r.texState.hasFrame) return false
    gl.useProgram(program.program)
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer)
    gl.enableVertexAttribArray(posLoc)
    gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0)
    gl.activeTexture(gl.TEXTURE0)
    gl.bindTexture(gl.TEXTURE_2D, texture)
    gl.uniform4f(rgbLoc, right ? 0 : 0.5, 0, right ? 0.5 : 1, 1)
    gl.uniform4f(alphaLoc, right ? 0.5 : 0, 0, right ? 1 : 0.5, 1)
    gl.uniform1f(premulLoc, slot.alphaMode === 'premultiplied' ? 1 : 0)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  } finally {
    resetVertexAttribArrays(gl, attribLocations)
  }
  setState(r, 'playing')
  return true
}

function prepareFrame(slot: Slot, visible: boolean): boolean {
  const r = slot.resource
  if (slot.pauseDecode && !r.pool.observer && slot.visible !== visible) {
    slot.visible = visible
    syncOffscreen(r)
  }
  if (!visible) return false

  const pending = hasPendingVideoFrame(r)
  const video =
    pending || (r.state !== 'error' && r.texState.hasFrame && r.video.videoWidth > 0 && r.video.videoHeight > 0)
  const fb = slot.fallback
  let fbReady =
    !video && !!fb && !fb.unavailable && fb.image.complete && fb.image.naturalWidth > 0 && fb.image.naturalHeight > 0
  let moved = false
  if (fbReady && fb && fb.target !== slot.target) {
    const prev = fb.rect
    const rect = fb.target.getBoundingClientRect()
    fbReady =
      rect.width > 0 &&
      rect.height > 0 &&
      rect.left + rect.width > 0 &&
      rect.top + rect.height > 0 &&
      (typeof window === 'undefined' || (rect.left < window.innerWidth && rect.top < window.innerHeight))
    moved =
      fbReady &&
      (!prev ||
        prev.left !== rect.left ||
        prev.top !== rect.top ||
        prev.width !== rect.width ||
        prev.height !== rect.height)
    fb.rect = rect
  }
  const mode = video ? 'video' : fbReady ? 'fallback' : 'none'
  const dirty =
    pending || slot.configChanged || mode !== slot.mode || moved || (fbReady && (!slot.lastFbReady || !fb?.texture))
  slot.lastFbReady = fbReady
  slot.configChanged = false
  slot.mode = mode
  return dirty
}

function releaseTexture(gl: WebGLRenderingContext, owner: Fallback | VideoTextureState): void {
  if (!owner.texture) return
  try {
    gl.deleteTexture(owner.texture)
  } catch {}
  owner.texture = null
}

function drawFallback(ctx: WebGL1RenderContext, slot: Slot, fb: Fallback): boolean {
  const {gl, box, dpr, canvasWidth, canvasHeight, staticQuad} = ctx
  try {
    // createSeededTexture also binds the texture on the active unit.
    gl.activeTexture(gl.TEXTURE0)
    if (!fb.texture) {
      fb.texture = createSeededTexture(gl, false)
      if (!fb.texture) {
        fb.unavailable = true
        return false
      }
      gl.bindTexture(gl.TEXTURE_2D, fb.texture)
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, fb.image)
    }
  } catch {
    releaseTexture(gl, fb)
    fb.unavailable = true
    return false
  }
  if (fb.target === slot.target) {
    staticQuad.drawStatic(fb.texture)
    return true
  }
  const rect = fb.rect
  if (!rect) return false

  // The unfitted target box gives us the surface origin in both local and viewport positioning.
  const itemRect = slot.target.getBoundingClientRect()
  const ox = itemRect.left - box.dx2d / dpr
  const oy = itemRect.top - box.dy2d / dpr
  const fbBox = computeFitBox(rect, ox, oy, canvasWidth, canvasHeight, dpr, slot.fit, {
    width: fb.image.naturalWidth,
    height: fb.image.naturalHeight,
  })
  if (!fbBox) return false
  try {
    gl.viewport(fbBox.dx, fbBox.dy, fbBox.dw, fbBox.dh)
    gl.scissor(fbBox.sx, fbBox.sy, fbBox.sw, fbBox.sh)
    staticQuad.drawStatic(fb.texture)
    return true
  } finally {
    gl.viewport(box.dx, box.dy, box.dw, box.dh)
    gl.scissor(box.sx, box.sy, box.sw, box.sh)
  }
}

function emit(slot: Slot, composited: boolean): void {
  const {
    state: status,
    pool: {stage},
  } = slot.resource
  const canvasOwnsFallback = !stage.isContextLost && !stage.isSuspended && !!slot.fallback && !slot.fallback.unavailable
  const last = slot.last
  if (
    last &&
    last.status === status &&
    last.composited === composited &&
    last.canvasOwnsFallback === canvasOwnsFallback
  )
    return
  slot.last = {status, composited, canvasOwnsFallback}
  try {
    slot.onStateChange?.(slot.last)
  } catch {
    // A consumer callback must not fail playback for the other slots sharing this video.
  }
}

function setState(r: Resource, state: EvaStageSlotStatus): void {
  if (r.state === state) return
  r.state = state
  for (const slot of r.targets) {
    // Loading/error transitions can happen outside paint, even while the same fallback stays visible.
    if (state !== 'playing') slot.layerHandle?.invalidate()
    emit(slot, false)
  }
}

function clearTimer(r: Resource): void {
  if (r.timer !== undefined) {
    clearTimeout(r.timer)
    r.timer = undefined
  }
}

function pauseVideo(r: Resource): void {
  r.playAttempt++
  clearTimer(r)
  r.video.pause()
}

function fail(r: Resource, retry = false): void {
  if (r.released || r.pool.stage.isDisposed) return
  r.retryOnResume = retry
  pauseVideo(r)
  setState(r, 'error')
}

function startPlay(r: Resource): void {
  const {stage} = r.pool
  if (r.released || stage.isDisposed || stage.isSuspended || stage.isContextLost || r.offscreenPaused) return
  const attempt = ++r.playAttempt
  r.dirty = true
  r.retryOnResume = false
  r.playbackTime = r.video.currentTime
  clearTimer(r)
  if (r.state === 'error') setState(r, 'loading')
  if (attempt !== r.playAttempt) return
  const onFail = () => {
    if (attempt === r.playAttempt && !stage.isSuspended) fail(r, true)
  }
  r.timer = setTimeout(onFail, r.setupTimeoutMs)
  try {
    void r.video.play()?.then(undefined, onFail)
  } catch {
    onFail()
  }
}

function createResource(pool: StageEvaPool, src: string, setupTimeoutMs = 30_000): Resource {
  const video = document.createElement('video')
  video.crossOrigin = 'anonymous'
  video.muted = video.loop = video.playsInline = true
  video.preload = 'auto'
  video.setAttribute('playsinline', '')
  video.setAttribute('webkit-playsinline', '')
  video.style.cssText = 'position:fixed;width:2px;height:2px;top:0;left:0;opacity:0;pointer-events:none;'
  const r: Resource = {
    pool,
    src,
    video,
    setupTimeoutMs,
    targets: new Set(),
    texState: {texture: null, width: 0, height: 0, hasFrame: false},
    glRefCount: 0,
    needsRestartAfterRestore: pool.stage.isContextLost,
    state: 'loading',
    time: -1,
    dirty: true,
    playAttempt: 0,
    playbackTime: 0,
    retryOnResume: false,
    suspended: false,
    offscreenPaused: false,
    released: false,
  }
  if (typeof video.requestVideoFrameCallback === 'function') {
    const onFrame = () => {
      if (r.released || pool.stage.isDisposed) return
      r.dirty = true
      r.frameHandle = video.requestVideoFrameCallback(onFrame)
    }
    r.frameHandle = video.requestVideoFrameCallback(onFrame)
  }
  video.onplaying = () => {
    if (pool.stage.isSuspended || pool.stage.isContextLost || r.offscreenPaused) video.pause()
    else clearTimer(r)
  }
  video.ontimeupdate = () => {
    if (!video.paused && !video.seeking && video.currentTime !== r.playbackTime) clearTimer(r)
  }
  video.onerror = () => fail(r, pool.stage.isSuspended || pool.stage.isContextLost)
  video.src = src
  document.body?.appendChild(video)
  pool.resources.set(src, r)
  return r
}

function hasVisibleTarget(r: Resource): boolean {
  // A shared decoder must keep running for any slot that opted into skip-upload.
  for (const slot of r.targets) if (!slot.pauseDecode || slot.visible) return true
  return false
}

function resumeResource(r: Resource): void {
  const {stage, manualResume} = r.pool
  if (stage.isDisposed || stage.isSuspended || stage.isContextLost || r.released) return
  r.offscreenPaused = !hasVisibleTarget(r)
  if (r.offscreenPaused || (r.state === 'error' && !r.retryOnResume && !manualResume)) return
  if (r.video.error) {
    r.video.load()
    r.time = -1
    r.texState.hasFrame = false
  }
  if (r.video.paused || r.state === 'error' || r.video.readyState < 2) startPlay(r)
}

function suspendResource(r: Resource): void {
  if (r.suspended) return
  r.suspended = true
  pauseVideo(r)
  if (r.state !== 'error') setState(r, 'loading')
  for (const slot of r.targets) emit(slot, false)
}

function syncOffscreen(r: Resource): void {
  const {stage} = r.pool
  if (r.released || stage.isDisposed || stage.isSuspended || stage.isContextLost) return
  if (!hasVisibleTarget(r)) {
    if (!r.offscreenPaused) {
      r.offscreenPaused = true
      pauseVideo(r)
    }
  } else if (r.offscreenPaused) {
    resumeResource(r)
  }
}

function observe(slot: Slot): void {
  if (!slot.pauseDecode || typeof IntersectionObserver === 'undefined') return
  const {pool} = slot.resource
  pool.observer ??= new IntersectionObserver(entries => {
    const changed = new Set<Resource>()
    for (const {target, rootBounds, isIntersecting} of entries) {
      if (rootBounds && (rootBounds.width === 0 || rootBounds.height === 0)) continue
      const slots = pool.observed.get(target)
      if (!slots) continue
      for (const s of slots) {
        s.visible = isIntersecting
        changed.add(s.resource)
      }
    }
    for (const r of changed) syncOffscreen(r)
  })
  const slots = pool.observed.get(slot.target)
  if (slots) {
    slot.visible = slots.values().next().value?.visible ?? true
    slots.add(slot)
  } else {
    pool.observed.set(slot.target, new Set([slot]))
    pool.observer.observe(slot.target)
  }
}

function dispose(slot: Slot): void {
  if (slot.disposed) return
  slot.disposed = true
  const {resource: r, fallback: fb} = slot
  const {pool, video} = r
  const observed = pool.observed.get(slot.target)
  if (observed?.delete(slot) && !observed.size) {
    pool.observed.delete(slot.target)
    pool.observer?.unobserve(slot.target)
  }
  if (fb) {
    fb.image.onerror = fb.image.onload = null
    fb.image.removeAttribute?.('src')
  }
  pool.slots.delete(slot)
  r.targets.delete(slot)
  if (pool.slots.size === 0) {
    pool.observer?.disconnect()
    pool.observer = undefined
  }
  if (r.targets.size) {
    syncOffscreen(r)
    return
  }
  pool.resources.delete(r.src)
  r.released = true
  if (r.frameHandle !== undefined) video.cancelVideoFrameCallback?.(r.frameHandle)
  video.onerror = video.onplaying = video.ontimeupdate = null
  pauseVideo(r)
  // During stage destruction this runs after context loss, inside the SharedImage barrier.
  try {
    video.removeAttribute('src')
    video.load()
  } catch {
    // Some WebViews reject load() during teardown.
  }
  try {
    video.remove()
  } catch {
    // A detached WebView may no longer allow DOM mutations.
  }
}

function releaseProgram(pool: StageEvaPool, gl: WebGLRenderingContext): void {
  if (pool.evaProgram) {
    try {
      gl.deleteBuffer(pool.evaProgram.quadBuffer)
    } catch {}
    try {
      deleteProgramBundle(gl, pool.evaProgram)
    } catch {}
    pool.evaProgram = null
  }
  pool.gl = null
}

function contextReady(slot: Slot, gl: WebGLRenderingContext): void {
  const r = slot.resource
  const {pool, texState} = r
  if (!pool.evaProgram || pool.gl !== gl) {
    pool.evaProgram = createEvaProgram(gl)
    pool.gl = gl
  }
  try {
    texState.texture ??= createSeededTexture(gl, true)
    if (!texState.texture) throw new EvaError('RENDERER_UNAVAILABLE', 'EVA video texture unavailable')
  } catch (error) {
    if (!pool.glRefCount) releaseProgram(pool, gl)
    throw error
  }
  if (!slot.hasGl) {
    slot.hasGl = true
    pool.glRefCount++
    r.glRefCount++
  }
  if (!r.needsRestartAfterRestore) return
  r.needsRestartAfterRestore = false
  for (const s of r.targets) {
    if (s.fallback) {
      s.fallback.texture = null
      s.fallback.unavailable = false
    }
  }
  texState.width = texState.height = 0
  texState.hasFrame = false
  r.time = -1
  r.dirty = true
  if (r.state !== 'error' || r.retryOnResume) {
    setState(r, 'loading')
    resumeResource(r)
  }
}

function contextLost(slot: Slot): void {
  const r = slot.resource
  const {pool} = r
  if (pool.gl) {
    pool.evaProgram = null
    pool.gl = null
    pool.glRefCount = 0
  }
  slot.hasGl = false
  if (slot.fallback) slot.fallback.texture = null
  if (!r.needsRestartAfterRestore) {
    r.needsRestartAfterRestore = true
    r.glRefCount = 0
    r.texState = {texture: null, width: 0, height: 0, hasFrame: false}
    if (r.state !== 'error' || r.retryOnResume) fail(r, true)
  }
  emit(slot, false)
}

function contextRelease(slot: Slot, gl: WebGLRenderingContext): void {
  const {resource: r, fallback: fb} = slot
  if (fb) releaseTexture(gl, fb)
  if (!slot.hasGl) return
  slot.hasGl = false
  if (--r.glRefCount === 0) releaseTexture(gl, r.texState)
  if (--r.pool.glRefCount === 0) releaseProgram(r.pool, gl)
}

const noAttributes: readonly number[] = []

function createLayer(slot: Slot): WebGL1StageLayer {
  const r = slot.resource
  const {pool, video} = r
  return {
    kind: 'webgl1',
    target: slot.target,
    zOrder: slot.zOrder,
    fit: slot.fit,
    get attribLocations() {
      return slot.hasGl && pool.evaProgram ? pool.evaProgram.attribLocations : noAttributes
    },
    onContextReady: gl => contextReady(slot, gl),
    onContextLost: () => contextLost(slot),
    onContextRelease: gl => contextRelease(slot, gl),
    onSuspend: () => suspendResource(r),
    onResume() {
      if (!r.suspended) return
      r.suspended = false
      resumeResource(r)
    },
    prepareFrame(_now, visible) {
      if (r.timer !== undefined && !video.paused && !video.seeking && video.currentTime !== r.playbackTime)
        clearTimer(r)
      return prepareFrame(slot, visible)
    },
    getContentSize() {
      if (slot.mode === 'video') return {width: video.videoWidth / 2, height: video.videoHeight}
      const fb = slot.fallback
      if (slot.mode === 'fallback' && fb && fb.target === slot.target)
        return {width: fb.image.naturalWidth, height: fb.image.naturalHeight}
      return null
    },
    renderWebGL(ctx) {
      if (slot.mode === 'fallback' && slot.fallback) return drawFallback(ctx, slot, slot.fallback)
      if (slot.mode !== 'video' || !pool.evaProgram || !slot.hasGl) return false
      try {
        return drawVideo(ctx.gl, slot, pool.evaProgram)
      } catch {
        fail(r)
        return false
      }
    },
    onPaintStatus: painted => emit(slot, painted),
    dispose: () => dispose(slot),
  }
}

/** Attach an EVA layer to a caller-owned stage. Slots with the same resolved URL share playback. */
export function registerEvaToStage(stage: AnimStage, item: EvaAnimStageRegistration): EvaStageHandle {
  if (stage.isDisposed) return noopHandle
  const pool = getPool(stage)
  const src = item.transformUrl ? item.transformUrl(item.src) : item.src
  const r = pool.resources.get(src) ?? createResource(pool, src, item.setupTimeoutMs)
  const slot: Slot = {
    resource: r,
    target: item.target,
    pauseDecode: item.offscreenPolicy === 'pause-decode',
    visible: true,
    zOrder: item.zOrder ?? 0,
    fit: item.fit ?? 'contain',
    alphaDirection: item.alphaDirection ?? 'right',
    alphaMode: item.alphaMode ?? 'premultiplied',
    configChanged: false,
    mode: 'none',
    lastFbReady: false,
    onStateChange: item.onStateChange,
    hasGl: false,
    disposed: false,
  }
  pool.slots.add(slot)
  r.targets.add(slot)
  try {
    if (item.fallback && typeof Image !== 'undefined') {
      const image = new Image()
      slot.fallback = {image, target: item.fallback.target ?? item.target, texture: null, unavailable: false}
      image.crossOrigin = 'anonymous'
      image.onload = () => slot.layerHandle?.invalidate()
      image.onerror = () => {
        if (slot.disposed || stage.isDisposed || !slot.fallback) return
        slot.fallback.unavailable = true
        emit(slot, slot.mode === 'video' && !!slot.last?.composited)
      }
      image.src = item.transformUrl ? item.transformUrl(item.fallback.src) : item.fallback.src
    }
    observe(slot)
    slot.layerHandle = stage.register(createLayer(slot))
  } catch (error) {
    if (slot.hasGl && pool.gl) contextRelease(slot, pool.gl)
    dispose(slot)
    throw error
  }
  if (r.targets.size === 1) resumeResource(r)
  else syncOffscreen(r)
  emit(slot, false)

  return {
    update(patch) {
      if (slot.disposed || stage.isDisposed) return
      const direction = patch.alphaDirection ?? slot.alphaDirection
      const mode = patch.alphaMode ?? slot.alphaMode
      if (slot.alphaDirection !== direction || slot.alphaMode !== mode) {
        slot.alphaDirection = direction
        slot.alphaMode = mode
        slot.configChanged = true
        slot.layerHandle?.invalidate()
      }
      const fit = patch.fit ?? slot.fit
      const zOrder = patch.zOrder ?? slot.zOrder
      if (slot.fit !== fit || slot.zOrder !== zOrder) {
        slot.fit = fit
        slot.zOrder = zOrder
        slot.layerHandle?.update({fit, zOrder})
      }
    },
    replay() {
      if (slot.disposed || stage.isDisposed) return
      r.playAttempt++
      clearTimer(r)
      r.texState.hasFrame = false
      r.time = -1
      r.dirty = true
      r.retryOnResume = true
      r.offscreenPaused = false
      if (r.state === 'loading') {
        for (const s of r.targets) s.layerHandle?.invalidate()
      } else setState(r, 'loading')
      if (r.video.error) r.video.load()
      try {
        r.video.currentTime = 0
      } catch {
        // A media element without metadata may reject seeking.
      }
      startPlay(r)
    },
    unregister() {
      if (!slot.disposed && !stage.isDisposed) slot.layerHandle?.unregister()
    },
  }
}

function buildStats(pool: StageEvaPool, fps: number): EvaStageStats {
  const {stage, resources, slots} = pool
  const lost = stage.isContextLost
  const active = !lost && !stage.isSuspended
  let playing = 0
  let rendering = 0
  let errors = 0
  for (const r of resources.values()) {
    if (!r.video.paused && !r.video.error) playing++
    if (r.state === 'error') errors++
    if (!active || r.state !== 'playing') continue
    for (const slot of r.targets) {
      if (slot.mode === 'video' && slot.last?.composited) {
        rendering++
        break
      }
    }
  }
  return {fps: active ? fps : 0, videos: resources.size, playing, rendering, errors, targets: slots.size, lost}
}

export function createEvaStage(canvas: HTMLCanvasElement, options: EvaStageOptions = {}): EvaStage {
  const {positioning, maxFps, gpuFlushStrategy, onContextLost, onContextRestored, onStats} = options
  const {alphaDirection: stageDir, alphaMode: stageMode, offscreenPolicy, setupTimeoutMs, transformUrl} = options
  const animStage = createAnimStage(canvas, {
    positioning,
    maxFps,
    gpuFlushStrategy,
    onContextLost,
    onContextRestored,
    onStats: ({fps}) => onStats?.(buildStats(pool, fps)),
  })
  const pool = getPool(animStage)
  try {
    // StageCore retains the initialized surface after the probe is removed.
    animStage.register({kind: 'webgl1', target: canvas, renderWebGL: () => false}).unregister()
  } catch {
    void animStage.destroy()
    throw new EvaError('RENDERER_UNAVAILABLE', 'WebGL1 unavailable')
  }

  function pauseAll() {
    if (animStage.isDisposed) return
    if (!animStage.isSuspended) return animStage.suspend()
    for (const r of pool.resources.values()) {
      if (!r.video.paused) pauseVideo(r)
      suspendResource(r)
    }
    onStats?.(buildStats(pool, 0))
  }

  let destroyPromise: Promise<void> | undefined
  return {
    get isContextLost() {
      return animStage.isContextLost
    },
    register(item) {
      if (animStage.isDisposed) return noopHandle
      return registerEvaToStage(animStage, {
        ...item,
        alphaDirection: item.alphaDirection ?? stageDir,
        alphaMode: item.alphaMode ?? stageMode,
        offscreenPolicy,
        setupTimeoutMs,
        transformUrl,
      })
    },
    pauseAll,
    resumeAll() {
      if (animStage.isDisposed) return
      if (typeof document !== 'undefined' && document.hidden) return pauseAll()
      // A user gesture can also unlock a failed play() while StageCore is already active.
      const active = !animStage.isSuspended
      pool.manualResume = true
      try {
        animStage.resume()
        if (active) {
          for (const r of pool.resources.values()) resumeResource(r)
          onStats?.(buildStats(pool, animStage.getStats().fps))
        }
      } finally {
        pool.manualResume = false
      }
    },
    getStats: () => buildStats(pool, animStage.getStats().fps),
    destroy() {
      destroyPromise ??= animStage.destroy().finally(() => {
        canvas.style.visibility = 'hidden'
      })
      return destroyPromise
    },
  }
}
