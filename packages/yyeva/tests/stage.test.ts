import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {EvaError} from '../src/error'
import {createEvaStage} from '../src/stage'
import type {EvaStageSlotSnapshot, EvaStageStats} from '../src/types'

// ---------------------------------------------------------------------------
// Observable Browser + WebGL1 Stage Test Harness (Node Vitest)
// ---------------------------------------------------------------------------

interface DrawCallRecord {
  texture: object | null
  viewport: [number, number, number, number]
  scissor: [number, number, number, number]
  isStatic: boolean
  premultiplied: boolean
  rgbUv: [number, number, number, number]
  alphaUv: [number, number, number, number]
}

interface MockStageGlLog {
  contextType: string | null
  contextAttrs: WebGLContextAttributes | undefined
  pixelStoreCalls: Array<{pname: number; param: number | boolean}>
  enabledCaps: number[]
  blendFuncs: Array<[number, number]>
  texImage2DCalls: Array<{args: unknown[]; texture: object | null}>
  texSubImage2DCalls: Array<{source: unknown; texture: object | null}>
  getParameterCalls: number
  createdTextures: object[]
  deletedTextures: object[]
  createdBuffers: object[]
  deletedBuffers: object[]
  createdPrograms: object[]
  deletedPrograms: object[]
  createdShaders: object[]
  deletedShaders: object[]
  draws: DrawCallRecord[]
  loseContextCalls: number
}

interface MockElement {
  tagName: string
  style: Record<string, string>
  dataset: Record<string, string>
  attributes: Map<string, string>
  parentNode: MockElement | null
  children: MockElement[]
  clientWidth: number
  clientHeight: number
  rect: DOMRectReadOnly
  listeners: Map<string, Set<(e: unknown) => void>>
  removed: boolean
  setAttribute(name: string, value: string): void
  removeAttribute(name: string): void
  getAttribute(name: string): string | null
  appendChild(child: MockElement): MockElement
  append(...nodes: MockElement[]): void
  remove(): void
  getBoundingClientRect(): DOMRectReadOnly
  addEventListener(type: string, cb: (e: unknown) => void): void
  removeEventListener(type: string, cb: (e: unknown) => void): void
  dispatchEvent(event: {type: string; preventDefault?: () => void}): void
}

interface MockVideoElement extends MockElement {
  src: string
  crossOrigin: string | null
  muted: boolean
  loop: boolean
  playsInline: boolean
  preload: string
  paused: boolean
  seeking: boolean
  readyState: number
  videoWidth: number
  videoHeight: number
  currentTime: number
  error: MediaError | null
  onplaying: (() => void) | null
  ontimeupdate: (() => void) | null
  onerror: (() => void) | null
  playCalls: number
  pauseCalls: number
  loadCalls: number
  removedSrcAttr: boolean
  cancelledVfcHandles: number[]
  vfcCallbacks: Map<number, () => void>
  playBehavior: 'resolve' | 'reject' | 'sync-throw' | 'undefined'
  play(): Promise<void> | undefined
  pause(): void
  load(): void
  requestVideoFrameCallback(cb: () => void): number
  cancelVideoFrameCallback(handle: number): void
  triggerVideoFrame(): void
}

interface MockImageElement {
  src: string
  crossOrigin: string | null
  complete: boolean
  naturalWidth: number
  naturalHeight: number
  removedSrcAttr: boolean
  onerror: (() => void) | null
  removeAttribute(name: string): void
}

interface MockCanvasElement extends MockElement {
  width: number
  height: number
  getContext(type: string, attrs?: WebGLContextAttributes): WebGLRenderingContext | null
}

function makeRect(left: number, top: number, width: number, height: number): DOMRectReadOnly {
  return {
    x: left,
    y: top,
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    toJSON() {
      return {}
    },
  }
}

function createMockElement(tagName: string, rect = makeRect(0, 0, 100, 100)): MockElement {
  const el: MockElement = {
    tagName: tagName.toUpperCase(),
    style: {},
    dataset: {},
    attributes: new Map(),
    parentNode: null,
    children: [],
    clientWidth: rect.width,
    clientHeight: rect.height,
    rect,
    listeners: new Map(),
    removed: false,
    setAttribute(name, value) {
      this.attributes.set(name, value)
    },
    removeAttribute(name) {
      this.attributes.delete(name)
    },
    getAttribute(name) {
      return this.attributes.get(name) ?? null
    },
    appendChild(child) {
      child.parentNode = this
      child.removed = false
      this.children.push(child)
      return child
    },
    append(...nodes) {
      for (const n of nodes) this.appendChild(n)
    },
    remove() {
      this.removed = true
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this)
        if (idx >= 0) this.parentNode.children.splice(idx, 1)
        this.parentNode = null
      }
    },
    getBoundingClientRect() {
      return this.rect
    },
    addEventListener(type, cb) {
      let set = this.listeners.get(type)
      if (!set) {
        set = new Set()
        this.listeners.set(type, set)
      }
      set.add(cb)
    },
    removeEventListener(type, cb) {
      this.listeners.get(type)?.delete(cb)
    },
    dispatchEvent(event) {
      const set = this.listeners.get(event.type)
      if (!set) return
      for (const cb of [...set]) cb(event)
    },
  }
  return el
}

function createMockVideo(): MockVideoElement {
  const base = createMockElement('video', makeRect(0, 0, 2, 2))
  let nextHandle = 1
  const video: MockVideoElement = {
    ...base,
    src: '',
    crossOrigin: null,
    muted: false,
    loop: false,
    playsInline: false,
    preload: '',
    paused: true,
    seeking: false,
    readyState: 0,
    videoWidth: 0,
    videoHeight: 0,
    currentTime: 0,
    error: null,
    onplaying: null,
    ontimeupdate: null,
    onerror: null,
    playCalls: 0,
    pauseCalls: 0,
    loadCalls: 0,
    removedSrcAttr: false,
    cancelledVfcHandles: [],
    vfcCallbacks: new Map(),
    playBehavior: 'resolve',
    removeAttribute(name: string) {
      base.removeAttribute.call(this, name)
      if (name === 'src') {
        this.removedSrcAttr = true
        this.src = ''
      }
    },
    play() {
      this.playCalls += 1
      if (this.playBehavior === 'sync-throw') {
        throw new Error('NotAllowedError')
      }
      if (this.playBehavior === 'reject') {
        return Promise.reject(new Error('NotAllowedError'))
      }
      this.paused = false
      if (this.playBehavior === 'undefined') return undefined
      return Promise.resolve()
    },
    pause() {
      this.pauseCalls += 1
      this.paused = true
    },
    load() {
      this.loadCalls += 1
    },
    requestVideoFrameCallback(cb: () => void) {
      const h = nextHandle++
      this.vfcCallbacks.set(h, cb)
      return h
    },
    cancelVideoFrameCallback(handle: number) {
      this.cancelledVfcHandles.push(handle)
      this.vfcCallbacks.delete(handle)
    },
    triggerVideoFrame() {
      const entries = [...this.vfcCallbacks.entries()]
      this.vfcCallbacks.clear()
      for (const [, cb] of entries) cb()
    },
  }
  return video
}

function createStageGlMock(canvas: MockCanvasElement, opts: {failCreate?: boolean} = {}) {
  const log: MockStageGlLog = {
    contextType: null,
    contextAttrs: undefined,
    pixelStoreCalls: [],
    enabledCaps: [],
    blendFuncs: [],
    texImage2DCalls: [],
    texSubImage2DCalls: [],
    getParameterCalls: 0,
    createdTextures: [],
    deletedTextures: [],
    createdBuffers: [],
    deletedBuffers: [],
    createdPrograms: [],
    deletedPrograms: [],
    createdShaders: [],
    deletedShaders: [],
    draws: [],
    loseContextCalls: 0,
  }

  let nextId = 1
  let contextLost = false
  let boundTexture: object | null = null
  let currentViewport: [number, number, number, number] = [0, 0, 0, 0]
  let currentScissor: [number, number, number, number] = [0, 0, 0, 0]
  const uniformNames = new WeakMap<object, string>()
  const programUniforms = new WeakMap<object, Set<string>>()
  let currentProgram: object | null = null
  let lastPremul = 0
  let lastRgbUv: [number, number, number, number] = [0, 0, 1, 1]
  let lastAlphaUv: [number, number, number, number] = [0, 0, 1, 1]

  const gl = {
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    TRIANGLE_STRIP: 0x0005,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    BLEND: 0x0be2,
    SCISSOR_TEST: 0x0c11,
    ONE: 1,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    COLOR_BUFFER_BIT: 0x4000,

    createShader(type: number) {
      const s = {id: nextId++, kind: 'shader', type}
      log.createdShaders.push(s)
      return s
    },
    shaderSource() {},
    compileShader() {},
    getShaderParameter() {
      return true
    },
    deleteShader(s: object) {
      log.deletedShaders.push(s)
    },
    createProgram() {
      const p = {id: nextId++, kind: 'program'}
      programUniforms.set(p, new Set())
      log.createdPrograms.push(p)
      return p
    },
    attachShader() {},
    linkProgram() {},
    getProgramParameter() {
      return true
    },
    useProgram(program: object | null) {
      currentProgram = program
    },
    deleteProgram(p: object) {
      log.deletedPrograms.push(p)
    },
    createBuffer() {
      const b = {id: nextId++, kind: 'buffer'}
      log.createdBuffers.push(b)
      return b
    },
    bindBuffer() {},
    bufferData() {},
    deleteBuffer(b: object) {
      log.deletedBuffers.push(b)
    },
    createTexture() {
      const t = {id: nextId++, kind: 'texture'}
      log.createdTextures.push(t)
      return t
    },
    activeTexture() {},
    bindTexture(_target: number, texture: object | null) {
      boundTexture = texture
    },
    texParameteri() {},
    deleteTexture(t: object | null) {
      if (t) log.deletedTextures.push(t)
    },
    pixelStorei(pname: number, param: number | boolean) {
      log.pixelStoreCalls.push({pname, param})
    },
    texImage2D(...args: unknown[]) {
      log.texImage2DCalls.push({args, texture: boundTexture})
    },
    texSubImage2D(
      _target: number,
      _level: number,
      _x: number,
      _y: number,
      _format: number,
      _type: number,
      source: unknown,
    ) {
      log.texSubImage2DCalls.push({source, texture: boundTexture})
    },
    getAttribLocation() {
      return 0
    },
    enableVertexAttribArray() {},
    disableVertexAttribArray() {},
    vertexAttribPointer() {},
    getUniformLocation(program: object, name: string) {
      programUniforms.get(program)?.add(name)
      const loc = {id: nextId++, name}
      uniformNames.set(loc, name)
      return loc
    },
    uniform1i() {},
    uniform1f(loc: object | null, value: number) {
      const name = loc ? uniformNames.get(loc) : ''
      if (name === 'u_premultiplied') lastPremul = value
    },
    uniform4f(loc: object | null, a: number, b: number, c: number, d: number) {
      const name = loc ? uniformNames.get(loc) : ''
      if (name === 'u_rgb') lastRgbUv = [a, b, c, d]
      if (name === 'u_alpha') lastAlphaUv = [a, b, c, d]
    },
    viewport(x: number, y: number, w: number, h: number) {
      currentViewport = [x, y, w, h]
    },
    scissor(x: number, y: number, w: number, h: number) {
      currentScissor = [x, y, w, h]
    },
    enable(cap: number) {
      log.enabledCaps.push(cap)
    },
    disable() {},
    blendFunc(src: number, dst: number) {
      log.blendFuncs.push([src, dst])
    },
    clearColor() {},
    clear() {},
    drawArrays() {
      const uniforms = currentProgram && programUniforms.get(currentProgram)
      log.draws.push({
        texture: boundTexture,
        viewport: [...currentViewport],
        scissor: [...currentScissor],
        isStatic: !!uniforms && uniforms.has('u_tex') && uniforms.has('u_uv') && !uniforms.has('u_alpha'),
        premultiplied: lastPremul > 0.5,
        rgbUv: [...lastRgbUv],
        alphaUv: [...lastAlphaUv],
      })
    },
    getParameter() {
      log.getParameterCalls += 1
      return 16
    },
    isContextLost() {
      return contextLost
    },
    getExtension(name: string) {
      if (name === 'WEBGL_lose_context') {
        return {
          loseContext() {
            log.loseContextCalls += 1
            contextLost = true
            canvas.dispatchEvent({type: 'webglcontextlost', preventDefault() {}})
          },
          restoreContext() {
            contextLost = false
            canvas.dispatchEvent({type: 'webglcontextrestored'})
          },
        }
      }
      return null
    },
  }

  canvas.getContext = (type: string, attrs?: WebGLContextAttributes) => {
    log.contextType = type
    log.contextAttrs = attrs
    if (opts.failCreate || type !== 'webgl') return null
    return gl as unknown as WebGLRenderingContext
  }

  return {
    gl: gl as unknown as WebGLRenderingContext,
    log,
    setContextLost(v: boolean) {
      contextLost = v
    },
  }
}

interface StageTestEnv {
  canvas: MockCanvasElement
  glLog: MockStageGlLog
  setContextLost(v: boolean): void
  videos: MockVideoElement[]
  images: MockImageElement[]
  docListeners: Map<string, Set<(e: unknown) => void>>
  winListeners: Map<string, Set<(e: unknown) => void>>
  docHidden: boolean
  setDocHidden(v: boolean): void
  fireDocEvent(type: string): void
  fireWinEvent(type: string): void
  rafQueue: Map<number, (now: number) => void>
  now: number
  stepFrame(deltaMs?: number): void
  ioObservers: Array<{
    callback: (
      entries: Array<{target: unknown; isIntersecting: boolean; rootBounds?: {width: number; height: number} | null}>,
    ) => void
    observed: Set<unknown>
    disconnected: boolean
  }>
  emitIntersection(target: unknown, isIntersecting: boolean, rootBounds?: {width: number; height: number} | null): void
  cleanup(): void
}

function setupStageEnv(opts: {failGl?: boolean; disableIO?: boolean} = {}): StageTestEnv {
  const body = createMockElement('body', makeRect(0, 0, 800, 600))
  const videos: MockVideoElement[] = []
  const images: MockImageElement[] = []
  const docListeners = new Map<string, Set<(e: unknown) => void>>()
  const winListeners = new Map<string, Set<(e: unknown) => void>>()
  const rafQueue = new Map<number, (now: number) => void>()
  const ioObservers: StageTestEnv['ioObservers'] = []
  let nextRafId = 1
  let docHidden = false
  let now = 100

  const mockDocument = {
    body,
    get hidden() {
      return docHidden
    },
    createElement(tag: string) {
      if (tag === 'video') {
        const v = createMockVideo()
        videos.push(v)
        return v
      }
      return createMockElement(tag)
    },
    addEventListener(type: string, cb: (e: unknown) => void) {
      let set = docListeners.get(type)
      if (!set) {
        set = new Set()
        docListeners.set(type, set)
      }
      set.add(cb)
    },
    removeEventListener(type: string, cb: (e: unknown) => void) {
      docListeners.get(type)?.delete(cb)
    },
  }

  const mockWindow = {
    devicePixelRatio: 1,
    innerWidth: 800,
    innerHeight: 600,
    scrollX: 0,
    scrollY: 0,
    addEventListener(type: string, cb: (e: unknown) => void) {
      let set = winListeners.get(type)
      if (!set) {
        set = new Set()
        winListeners.set(type, set)
      }
      set.add(cb)
    },
    removeEventListener(type: string, cb: (e: unknown) => void) {
      winListeners.get(type)?.delete(cb)
    },
  }

  class MockImage implements MockImageElement {
    src = ''
    crossOrigin: string | null = null
    complete = false
    naturalWidth = 0
    naturalHeight = 0
    removedSrcAttr = false
    onerror: (() => void) | null = null
    constructor() {
      images.push(this)
    }
    removeAttribute(name: string) {
      if (name === 'src') {
        this.removedSrcAttr = true
        this.src = ''
      }
    }
  }

  class MockIntersectionObserver {
    callback: (
      entries: Array<{target: unknown; isIntersecting: boolean; rootBounds?: {width: number; height: number} | null}>,
    ) => void
    observed = new Set<unknown>()
    disconnected = false
    constructor(
      cb: (
        entries: Array<{target: unknown; isIntersecting: boolean; rootBounds?: {width: number; height: number} | null}>,
      ) => void,
    ) {
      this.callback = cb
      ioObservers.push(this)
    }
    observe(target: unknown) {
      this.observed.add(target)
    }
    unobserve(target: unknown) {
      this.observed.delete(target)
    }
    disconnect() {
      this.disconnected = true
      this.observed.clear()
    }
  }

  vi.stubGlobal('document', mockDocument)
  vi.stubGlobal('window', mockWindow)
  vi.stubGlobal('Image', MockImage)
  vi.stubGlobal('innerWidth', 800)
  vi.stubGlobal('innerHeight', 600)
  vi.stubGlobal('requestAnimationFrame', (cb: (ts: number) => void) => {
    const id = nextRafId++
    rafQueue.set(id, cb)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    rafQueue.delete(id)
  })
  vi.stubGlobal('performance', {now: () => now})
  if (opts.disableIO) {
    vi.stubGlobal('IntersectionObserver', undefined)
  } else {
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver)
  }

  const canvasBase = createMockElement('canvas', makeRect(0, 0, 800, 600))
  const canvas: MockCanvasElement = {
    ...canvasBase,
    width: 800,
    height: 600,
    getContext: () => null,
  }
  const {log: glLog, setContextLost} = createStageGlMock(canvas, {failCreate: opts.failGl})

  return {
    canvas,
    glLog,
    setContextLost,
    videos,
    images,
    docListeners,
    winListeners,
    get docHidden() {
      return docHidden
    },
    setDocHidden(v: boolean) {
      docHidden = v
    },
    fireDocEvent(type: string) {
      for (const cb of [...(docListeners.get(type) ?? [])]) cb({type})
    },
    fireWinEvent(type: string) {
      for (const cb of [...(winListeners.get(type) ?? [])]) cb({type})
    },
    rafQueue,
    get now() {
      return now
    },
    stepFrame(deltaMs = 16) {
      now += deltaMs
      const pending = [...rafQueue.entries()]
      rafQueue.clear()
      for (const [, cb] of pending) cb(now)
    },
    ioObservers,
    emitIntersection(target: unknown, isIntersecting: boolean, rootBounds?: {width: number; height: number} | null) {
      for (const io of ioObservers) {
        if (!io.disconnected && io.observed.has(target)) {
          io.callback([{target, isIntersecting, rootBounds}])
        }
      }
    },
    cleanup() {
      vi.unstubAllGlobals()
    },
  }
}

function markVideoReady(video: MockVideoElement, time = 0.1, width = 400, height = 200) {
  video.readyState = 4
  video.seeking = false
  video.videoWidth = width
  video.videoHeight = height
  video.currentTime = time
}

describe('@hagoss/eva-player/stage', () => {
  let env: StageTestEnv | null = null

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    env?.cleanup()
    env = null
    vi.useRealTimers()
  })

  it('throws EvaError(RENDERER_UNAVAILABLE) when WebGL1 context is unavailable', () => {
    env = setupStageEnv({failGl: true})
    expect(() => createEvaStage(env!.canvas as unknown as HTMLCanvasElement)).toThrow(EvaError)
    try {
      createEvaStage(env!.canvas as unknown as HTMLCanvasElement)
    } catch (err) {
      expect(err).toBeInstanceOf(EvaError)
      expect((err as EvaError).code).toBe('RENDERER_UNAVAILABLE')
    }
  })

  it('initializes WebGL1 with PowerVR invariants, deduplicates shared URLs, and releases video+texture on last unregister', async () => {
    env = setupStageEnv()
    const stage = createEvaStage(env.canvas as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'none',
    })

    // PowerVR WebGL1 invariants
    expect(env.glLog.contextType).toBe('webgl')
    expect(env.glLog.contextAttrs).toMatchObject({
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
    })
    expect(env.glLog.enabledCaps).toContain(0x0be2) // BLEND
    expect(env.glLog.enabledCaps).toContain(0x0c11) // SCISSOR_TEST
    expect(env.glLog.blendFuncs).toContainEqual([1, 0x0303]) // ONE, ONE_MINUS_SRC_ALPHA
    expect(env.glLog.getParameterCalls).toBe(0)

    const targetA = createMockElement('div', makeRect(0, 0, 200, 200))
    const targetB = createMockElement('div', makeRect(300, 0, 200, 200))
    const statesA: EvaStageSlotSnapshot[] = []
    const statesB: EvaStageSlotSnapshot[] = []

    const hA = stage.register({
      src: 'https://cdn.example/pet.mp4',
      target: targetA as unknown as HTMLElement,
      onStateChange: s => statesA.push(s),
    })
    const hB = stage.register({
      src: 'https://cdn.example/pet.mp4',
      target: targetB as unknown as HTMLElement,
      onStateChange: s => statesB.push(s),
    })

    // Both targets share one video and one video texture.
    expect(env.videos).toHaveLength(1)
    expect(env.glLog.createdTextures).toHaveLength(1)
    expect(stage.getStats()).toMatchObject({videos: 1, targets: 2, lost: false})

    const video = env.videos[0]
    expect(video.muted).toBe(true)
    expect(video.loop).toBe(true)
    expect(video.playsInline).toBe(true)
    expect(video.crossOrigin).toBe('anonymous')

    // Upload first frame (texImage2D), then steady-state frame (texSubImage2D)
    const seededTexImageCalls = env.glLog.texImage2DCalls.length
    markVideoReady(video, 0.1, 400, 200)
    env.stepFrame()

    expect(env.glLog.texImage2DCalls.length).toBe(seededTexImageCalls + 1)
    expect(env.glLog.draws).toHaveLength(2)
    expect(statesA.at(-1)).toEqual({status: 'playing', composited: true, canvasOwnsFallback: false})
    expect(statesB.at(-1)).toEqual({status: 'playing', composited: true, canvasOwnsFallback: false})

    // Second decoded frame -> texSubImage2D (single upload for 2 targets)
    video.currentTime = 0.2
    video.triggerVideoFrame()
    env.stepFrame()
    expect(env.glLog.texSubImage2DCalls).toHaveLength(1)
    expect(env.glLog.draws).toHaveLength(4)
    expect(env.glLog.getParameterCalls).toBe(0)

    // Unregister first target: video and texture MUST remain alive
    hA.unregister()
    expect(video.removed).toBe(false)
    expect(video.removedSrcAttr).toBe(false)
    expect(env.glLog.deletedTextures).toHaveLength(0)
    expect(stage.getStats().targets).toBe(1)

    // Unregister last target: unconditional <video> teardown + gl.deleteTexture
    const videoTex = env.glLog.createdTextures[0]
    hB.unregister()
    expect(video.cancelledVfcHandles.length).toBeGreaterThan(0)
    expect(video.onplaying).toBeNull()
    expect(video.ontimeupdate).toBeNull()
    expect(video.onerror).toBeNull()
    expect(video.pauseCalls).toBeGreaterThan(0)
    expect(video.removedSrcAttr).toBe(true)
    expect(video.loadCalls).toBeGreaterThan(0)
    expect(video.removed).toBe(true)
    expect(env.glLog.deletedTextures).toContain(videoTex)
    expect(stage.getStats()).toMatchObject({videos: 0, targets: 0})

    // Destroy tears down kernel resources idempotently
    await stage.destroy()
    await stage.destroy()
    expect(env.glLog.deletedBuffers).toHaveLength(env.glLog.createdBuffers.length)
    expect(env.glLog.deletedPrograms).toHaveLength(env.glLog.createdPrograms.length)
    expect(env.glLog.deletedShaders).toHaveLength(env.glLog.createdShaders.length)
    expect(env.glLog.deletedTextures).toHaveLength(env.glLog.createdTextures.length)
    expect(env.canvas.width).toBe(0)
    expect(env.canvas.height).toBe(0)
    expect(env.glLog.loseContextCalls).toBe(1)
    expect(env.canvas.style.visibility).toBe('hidden')
  })

  it('draws targets sorted by zOrder and respects handle.update for zOrder, alphaDirection, alphaMode, and fit', async () => {
    env = setupStageEnv()
    const stage = createEvaStage(env.canvas as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'none',
    })

    // Canvas is 800x600 at (0,0)
    const frontEl = createMockElement('div', makeRect(100, 100, 200, 100))
    const backEl = createMockElement('div', makeRect(0, 0, 100, 100))

    // Register higher zOrder FIRST to ensure sorting is not registration-order
    const hFront = stage.register({
      src: 'https://cdn.example/front.mp4',
      target: frontEl as unknown as HTMLElement,
      zOrder: 10,
      alphaDirection: 'left',
      alphaMode: 'straight',
      fit: 'fill',
    })
    const hBack = stage.register({
      src: 'https://cdn.example/back.mp4',
      target: backEl as unknown as HTMLElement,
      zOrder: 2,
      fit: 'cover',
    })

    // front: 200x200 content (400x200 video), back: 400x200 content (800x200 video, 2:1 aspect)
    markVideoReady(env.videos[0], 0.1, 400, 200)
    markVideoReady(env.videos[1], 0.1, 800, 200)

    env.stepFrame()
    expect(env.glLog.draws).toHaveLength(2)

    // First draw must be backEl (zOrder 2) with fit='cover' in 100x100 box at top-left (0,0)
    // boxX=0, boxY=600-100=500, boxW=100, boxH=100. 2:1 content covered -> drawW=200, drawH=100, drawX=-50, drawY=500
    // scissor MUST be clipped to target box [0, 500, 100, 100]!
    const draw0 = env.glLog.draws[0]
    expect(draw0.viewport).toEqual([-50, 500, 200, 100])
    expect(draw0.scissor).toEqual([0, 500, 100, 100])
    expect(draw0.rgbUv).toEqual([0, 0, 0.5, 1]) // default 'right'
    expect(draw0.premultiplied).toBe(true)

    // Second draw must be frontEl (zOrder 10) with fit='fill', alphaDirection='left', alphaMode='straight'
    // boxX=100, boxY=600-(100+100)=400, boxW=200, boxH=100
    const draw1 = env.glLog.draws[1]
    expect(draw1.viewport).toEqual([100, 400, 200, 100])
    expect(draw1.scissor).toEqual([100, 400, 200, 100])
    expect(draw1.rgbUv).toEqual([0.5, 0, 1, 1]) // 'left'
    expect(draw1.alphaUv).toEqual([0, 0, 0.5, 1])
    expect(draw1.premultiplied).toBe(false)

    // Dynamically invert zOrder & switch frontEl to contain + right + premultiplied
    hFront.update({zOrder: 1, fit: 'contain', alphaDirection: 'right', alphaMode: 'premultiplied'})
    hBack.update({zOrder: 20})
    env.glLog.draws.length = 0
    env.stepFrame()

    expect(env.glLog.draws).toHaveLength(2)
    // Now frontEl draws FIRST with contain (1:1 content inside 200x100 -> 100x100 centered at x=150, y=400)
    expect(env.glLog.draws[0].viewport).toEqual([150, 400, 100, 100])
    expect(env.glLog.draws[0].rgbUv).toEqual([0, 0, 0.5, 1])
    expect(env.glLog.draws[0].premultiplied).toBe(true)
    // backEl draws SECOND
    expect(env.glLog.draws[1].viewport).toEqual([-50, 500, 200, 100])

    await stage.destroy()
  })

  it('supports viewport positioning, maxFps throttling, and 1s onStats reporting', async () => {
    env = setupStageEnv()
    const reported: EvaStageStats[] = []
    const stage = createEvaStage(env.canvas as unknown as HTMLCanvasElement, {
      positioning: 'viewport',
      maxFps: 20, // 50ms interval
      onStats: s => reported.push(s),
      gpuFlushStrategy: 'none',
    })

    const el = createMockElement('div', makeRect(20, 40, 100, 100))
    stage.register({
      src: 'https://cdn.example/v.mp4',
      target: el as unknown as HTMLElement,
    })
    markVideoReady(env.videos[0], 0.1, 200, 100)
    ;(window as unknown as {scrollX: number; scrollY: number}).scrollX = 12
    ;(window as unknown as {scrollX: number; scrollY: number}).scrollY = 34

    // First frame draws at t=116
    env.stepFrame(16)
    expect(env.canvas.style.transform).toBe('translate3d(12px, 34px, 0)')
    expect(env.canvas.style.height).toBe('600px')
    expect(env.glLog.draws).toHaveLength(1)

    // 16ms later (< 50ms min interval): throttled!
    env.videos[0].currentTime = 0.2
    env.videos[0].triggerVideoFrame()
    env.stepFrame(16)
    expect(env.glLog.draws).toHaveLength(1)

    // 40ms later (total 56ms >= 50ms): draws!
    env.stepFrame(40)
    expect(env.glLog.draws).toHaveLength(2)

    // Advance past 1000ms window to trigger onStats FPS report
    env.stepFrame(1000)
    expect(reported.length).toBeGreaterThanOrEqual(1)
    const latest = reported.at(-1)!
    expect(latest.fps).toBeGreaterThan(0)
    expect(latest.videos).toBe(1)
    expect(latest.rendering).toBe(1)
    expect(latest.targets).toBe(1)

    await stage.destroy()
  })

  it('renders in-canvas fallback at exact zOrder while loading/error and hands off to DOM fallback on webglcontextlost/restored', async () => {
    env = setupStageEnv()
    const lostSpy = vi.fn()
    const restoredSpy = vi.fn()
    const stage = createEvaStage(env.canvas as unknown as HTMLCanvasElement, {
      setupTimeoutMs: 5000,
      onContextLost: lostSpy,
      onContextRestored: restoredSpy,
      gpuFlushStrategy: 'none',
    })

    const backTarget = createMockElement('div', makeRect(0, 0, 100, 100))
    const frontTarget = createMockElement('div', makeRect(50, 0, 100, 100))
    const customFallbackTarget = createMockElement('div', makeRect(60, 10, 80, 80))

    const frontStates: EvaStageSlotSnapshot[] = []

    // Back video (zOrder 1) is playing
    stage.register({
      src: 'https://cdn.example/back.mp4',
      target: backTarget as unknown as HTMLElement,
      zOrder: 1,
    })
    // Front video (zOrder 5) is still loading, with an in-canvas fallback at custom target
    const frontHandle = stage.register({
      src: 'https://cdn.example/front.mp4',
      target: frontTarget as unknown as HTMLElement,
      zOrder: 5,
      fallback: {
        src: 'https://cdn.example/front.png',
        target: customFallbackTarget as unknown as HTMLElement,
      },
      onStateChange: s => frontStates.push(s),
    })

    // Back video ready, front video still loading (readyState 0), front fallback image loaded
    markVideoReady(env.videos[0], 0.1, 200, 100)
    expect(env.images).toHaveLength(1)
    env.images[0].complete = true
    env.images[0].naturalWidth = 80
    env.images[0].naturalHeight = 80

    env.stepFrame()

    // Both must be drawn in exact zOrder: back video first (zOrder 1), front static fallback second (zOrder 5)
    expect(env.glLog.draws).toHaveLength(2)
    expect(env.glLog.draws[0].isStatic).toBe(false)
    expect(env.glLog.draws[1].isStatic).toBe(true)
    // Custom fallback target rect: (60, 10, 80, 80) -> y = 600 - (10 + 80) = 510
    expect(env.glLog.draws[1].viewport).toEqual([60, 510, 80, 80])
    expect(frontStates.at(-1)).toEqual({
      status: 'loading',
      composited: true,
      canvasOwnsFallback: true,
    })

    // Setup timeout triggers 'error', yet in-canvas fallback MUST continue drawing at zOrder 5
    vi.advanceTimersByTime(5000)
    env.glLog.draws.length = 0
    env.stepFrame()
    expect(env.glLog.draws).toHaveLength(2)
    expect(env.glLog.draws[1].isStatic).toBe(true)
    expect(frontStates.at(-1)).toEqual({
      status: 'error',
      composited: true,
      canvasOwnsFallback: true,
    })

    // replay() resets to loading and restarts playback
    const playsBefore = env.videos[1].playCalls
    frontHandle.replay()
    expect(env.videos[1].playCalls).toBe(playsBefore + 1)
    expect(frontStates.at(-1)?.status).toBe('loading')

    // webglcontextlost -> lost=true, canvas hidden, canvasOwnsFallback=false so DOM fallback shows!
    const preventDefault = vi.fn()
    env.setContextLost(true)
    env.canvas.dispatchEvent({type: 'webglcontextlost', preventDefault})
    expect(preventDefault).toHaveBeenCalled()
    expect(stage.isContextLost).toBe(true)
    expect(stage.getStats().lost).toBe(true)
    expect(lostSpy).toHaveBeenCalledTimes(1)
    expect(env.canvas.style.visibility).toBe('hidden')
    expect(frontStates.at(-1)).toEqual({
      status: 'error',
      composited: false,
      canvasOwnsFallback: false,
    })

    // webglcontextrestored -> rebuilds kernel + textures, resumes playback, reclaims canvasOwnsFallback
    const programsBefore = env.glLog.createdPrograms.length
    const texturesBefore = env.glLog.createdTextures.length
    env.setContextLost(false)
    env.canvas.dispatchEvent({type: 'webglcontextrestored'})
    expect(stage.isContextLost).toBe(false)
    expect(restoredSpy).toHaveBeenCalledTimes(1)
    expect(env.glLog.createdPrograms.length).toBeGreaterThan(programsBefore)
    expect(env.glLog.createdTextures.length).toBeGreaterThan(texturesBefore)
    expect(env.canvas.style.visibility).not.toBe('hidden')

    // Next frame uploads rebuilt fallback/video textures and takes back canvasOwnsFallback
    env.glLog.draws.length = 0
    env.stepFrame()
    expect(env.glLog.draws.length).toBeGreaterThanOrEqual(2)
    expect(frontStates.at(-1)?.canvasOwnsFallback).toBe(true)

    await stage.destroy()
    // Fallback image src should be cleared on destroy
    expect(env.images[0].removedSrcAttr).toBe(true)
  })

  it('pauses shared <video> decoder under offscreenPolicy: pause-decode only when ALL targets are offscreen and resumes when any re-enters', async () => {
    env = setupStageEnv()
    const stage = createEvaStage(env.canvas as unknown as HTMLCanvasElement, {
      offscreenPolicy: 'pause-decode',
      gpuFlushStrategy: 'none',
    })

    const elA = createMockElement('div', makeRect(0, 0, 100, 100))
    const elB = createMockElement('div', makeRect(200, 0, 100, 100))

    const hA = stage.register({src: 'https://cdn.example/shared.mp4', target: elA as unknown as HTMLElement})
    const hB = stage.register({src: 'https://cdn.example/shared.mp4', target: elB as unknown as HTMLElement})

    const video = env.videos[0]
    markVideoReady(video, 0.1, 200, 100)
    env.stepFrame()
    expect(video.paused).toBe(false)
    expect(env.glLog.draws).toHaveLength(2)

    // Only elA leaves viewport -> elB is still visible, so video MUST keep decoding!
    env.emitIntersection(elA, false)
    expect(video.paused).toBe(false)
    env.glLog.draws.length = 0
    env.stepFrame()
    expect(env.glLog.draws).toHaveLength(1) // only elB drawn

    // Now elB ALSO leaves viewport -> ALL targets offscreen -> video MUST pause!
    const pausesBefore = video.pauseCalls
    env.emitIntersection(elB, false)
    expect(video.pauseCalls).toBe(pausesBefore + 1)
    expect(video.paused).toBe(true)

    // Offscreen frame does not upload or draw
    const uploadsBefore = env.glLog.texSubImage2DCalls.length
    video.currentTime = 0.2
    video.triggerVideoFrame()
    env.glLog.draws.length = 0
    env.stepFrame()
    expect(env.glLog.texSubImage2DCalls.length).toBe(uploadsBefore)
    expect(env.glLog.draws).toHaveLength(0)

    // elA re-enters viewport -> video MUST resume decoding!
    const playsBefore = video.playCalls
    env.emitIntersection(elA, true)
    expect(video.playCalls).toBe(playsBefore + 1)
    expect(video.paused).toBe(false)
    env.stepFrame()
    expect(env.glLog.draws).toHaveLength(1)

    // If the only visible target (elA) unregisters while elB is still offscreen, video MUST pause!
    hA.unregister()
    expect(video.paused).toBe(true)

    // Unregistering an offscreen target or registering after destroy is safe
    const elOff = createMockElement('div', makeRect(0, 0, 100, 100))
    const hOff = stage.register({
      src: 'https://cdn.example/off-fb.mp4',
      target: elOff as unknown as HTMLElement,
      fallback: {src: 'https://cdn.example/off-fb.png'},
    })
    const fbImg = env.images.at(-1)!
    fbImg.complete = true
    fbImg.naturalWidth = 100
    fbImg.naturalHeight = 100
    env.emitIntersection(elOff, false)
    env.glLog.draws.length = 0
    env.stepFrame()
    // Offscreen target's fallback MUST also be culled by IntersectionObserver
    expect(env.glLog.draws.some(d => d.isStatic)).toBe(false)
    hOff.unregister()

    hB.unregister()
    await stage.destroy()

    // Registering after destroy is a safe no-op (creates zero new videos)
    const videosAfterDestroy = env.videos.length
    const deadHandle = stage.register({
      src: 'https://cdn.example/after-destroy.mp4',
      target: elA as unknown as HTMLElement,
    })
    deadHandle.update({zOrder: 9})
    deadHandle.replay()
    deadHandle.unregister()
    expect(env.videos.length).toBe(videosAfterDestroy)
  })

  it('keeps decoding under offscreenPolicy: skip-upload while skipping GPU upload, and falls back safely without IntersectionObserver', async () => {
    env = setupStageEnv({disableIO: true})
    const stage = createEvaStage(env.canvas as unknown as HTMLCanvasElement, {
      offscreenPolicy: 'skip-upload',
      gpuFlushStrategy: 'none',
    })

    const el = createMockElement('div', makeRect(0, 0, 100, 100))
    stage.register({src: 'https://cdn.example/pet.mp4', target: el as unknown as HTMLElement})
    const video = env.videos[0]
    markVideoReady(video, 0.1, 200, 100)
    env.stepFrame()
    expect(env.glLog.draws).toHaveLength(1)

    // Move element offscreen via rect (no IO available)
    el.rect = makeRect(0, 1200, 100, 100)
    video.currentTime = 0.2
    video.triggerVideoFrame()
    env.glLog.draws.length = 0
    const subBefore = env.glLog.texSubImage2DCalls.length
    env.stepFrame()

    expect(env.glLog.draws).toHaveLength(0)
    expect(env.glLog.texSubImage2DCalls.length).toBe(subBefore)
    expect(video.paused).toBe(false) // skip-upload keeps decoder running

    await stage.destroy()
  })

  it('handles visibilitychange, pagehide/pageshow, focus, pauseAll(), and synchronous resumeAll() user-gesture unlock', async () => {
    env = setupStageEnv()
    const stage = createEvaStage(env.canvas as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'none',
    })

    const elA = createMockElement('div', makeRect(0, 0, 100, 100))
    const elB = createMockElement('div', makeRect(150, 0, 100, 100))
    const statesA: EvaStageSlotSnapshot[] = []

    stage.register({
      src: 'https://cdn.example/a.mp4',
      target: elA as unknown as HTMLElement,
      fallback: {src: 'https://cdn.example/a.png'},
      onStateChange: s => statesA.push(s),
    })
    stage.register({
      src: 'https://cdn.example/b.mp4',
      target: elB as unknown as HTMLElement,
    })

    const videoA = env.videos[0]
    const videoB = env.videos[1]
    markVideoReady(videoA, 0.1, 200, 100)
    markVideoReady(videoB, 0.1, 200, 100)
    env.stepFrame()
    expect(videoA.paused).toBe(false)
    expect(videoB.paused).toBe(false)
    expect(statesA.at(-1)?.canvasOwnsFallback).toBe(true)

    // Hard media error on videoB: should NOT auto-retry on normal visibility restore
    videoB.error = {code: 4} as MediaError
    videoB.onerror?.()
    expect(stage.getStats().errors).toBe(1)

    // visibilitychange -> hidden pauses all videos, stops rAF, hides canvas, releases fallback to DOM
    env.setDocHidden(true)
    env.fireDocEvent('visibilitychange')
    expect(videoA.paused).toBe(true)
    expect(env.canvas.style.visibility).toBe('hidden')
    expect(env.rafQueue.size).toBe(0)
    expect(statesA.at(-1)?.canvasOwnsFallback).toBe(false)

    // visibilitychange -> visible resumes videoA, keeps hard-errored videoB stopped
    const bPlaysBefore = videoB.playCalls
    env.setDocHidden(false)
    env.fireDocEvent('visibilitychange')
    expect(videoA.paused).toBe(false)
    expect(videoB.playCalls).toBe(bPlaysBefore)
    expect(env.rafQueue.size).toBeGreaterThan(0)

    // pagehide pauses; pageshow resumes
    env.fireWinEvent('pagehide')
    expect(videoA.paused).toBe(true)
    expect(env.canvas.style.visibility).toBe('hidden')
    env.fireWinEvent('pageshow')
    expect(videoA.paused).toBe(false)

    // Explicit pauseAll() pauses everything
    stage.pauseAll()
    expect(videoA.paused).toBe(true)
    expect(env.canvas.style.visibility).toBe('hidden')

    // Synchronous resumeAll() unlocks even previously errored videoB synchronously (user gesture)
    videoB.error = null
    const aPlaysBefore = videoA.playCalls
    const bPlaysBeforeManual = videoB.playCalls
    stage.resumeAll()
    expect(videoA.playCalls).toBe(aPlaysBefore + 1)
    expect(videoB.playCalls).toBe(bPlaysBeforeManual + 1)
    expect(videoA.paused).toBe(false)
    expect(videoB.paused).toBe(false)

    // Focus also restores after pagehide when document is visible
    env.fireWinEvent('pagehide')
    expect(videoA.paused).toBe(true)
    env.fireWinEvent('focus')
    expect(videoA.paused).toBe(false)

    await stage.destroy()
    // All document/window/canvas listeners cleaned up
    expect(env.docListeners.get('visibilitychange')?.size ?? 0).toBe(0)
    expect(env.winListeners.get('pagehide')?.size ?? 0).toBe(0)
    expect(env.winListeners.get('pageshow')?.size ?? 0).toBe(0)
    expect(env.winListeners.get('focus')?.size ?? 0).toBe(0)
  })

  it('destroys GL kernel inside gpuBarrier BEFORE tearing down <video> elements (Android SharedImage ordering)', async () => {
    env = setupStageEnv()
    vi.stubGlobal('navigator', {userAgent: 'Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36'})
    const order: string[] = []

    const stage = createEvaStage(env.canvas as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'auto',
    })

    const el = createMockElement('div', makeRect(0, 0, 100, 100))
    stage.register({
      src: 'https://cdn.example/order.mp4',
      target: el as unknown as HTMLElement,
      fallback: {src: 'https://cdn.example/order.png'},
    })
    const video = env.videos[0]
    const img = env.images[0]
    img.complete = true
    img.naturalWidth = 50
    img.naturalHeight = 50
    env.stepFrame()

    // Instrument ordering hooks on video & GL loseContext
    const origPause = video.pause.bind(video)
    video.pause = () => {
      order.push('video.pause')
      origPause()
    }
    const origRemoveAttr = video.removeAttribute.bind(video)
    video.removeAttribute = (name: string) => {
      if (name === 'src') order.push('video.removeAttribute(src)')
      origRemoveAttr(name)
    }
    const origLoad = video.load.bind(video)
    video.load = () => {
      order.push('video.load')
      origLoad()
    }
    const origRemove = video.remove.bind(video)
    video.remove = () => {
      order.push('video.remove')
      origRemove()
    }
    const origGetExt = (
      env.canvas.getContext('webgl') as unknown as {getExtension: (n: string) => {loseContext(): void} | null}
    ).getExtension
    ;(env.canvas.getContext('webgl') as unknown as {getExtension: (n: string) => unknown}).getExtension = (
      name: string,
    ) => {
      const ext = origGetExt(name)
      if (name === 'WEBGL_lose_context' && ext) {
        return {
          loseContext() {
            order.push('gl.loseContext')
            ext.loseContext()
          },
        }
      }
      return ext
    }

    const destroyPromise = stage.destroy()
    // Synchronously: video is paused, but src removal/load/remove MUST wait for gpuBarrier + GL teardown!
    expect(order).toContain('video.pause')
    expect(order).not.toContain('video.removeAttribute(src)')
    expect(order).not.toContain('video.load')
    expect(order).not.toContain('video.remove')

    // Drive Android gpuBarrier flush frames & timers to completion
    for (let i = 0; i < 12; i++) {
      env.stepFrame(16)
      await vi.advanceTimersByTimeAsync(40)
    }
    await destroyPromise

    const loseIdx = order.indexOf('gl.loseContext')
    const rmSrcIdx = order.indexOf('video.removeAttribute(src)')
    const loadIdx = order.indexOf('video.load')
    const rmIdx = order.indexOf('video.remove')
    expect(loseIdx).toBeGreaterThan(-1)
    expect(rmSrcIdx).toBeGreaterThan(loseIdx)
    expect(loadIdx).toBeGreaterThan(rmSrcIdx)
    expect(rmIdx).toBeGreaterThan(loadIdx)
    expect(env.glLog.deletedTextures).toHaveLength(env.glLog.createdTextures.length)
    expect(img.removedSrcAttr).toBe(true)
  })

  it('hands fallback back to DOM when fallback image fails (onerror or texImage2D error), guards 0x0 IO rootBounds, sets playsinline, and restores viewport canvas styles on destroy', async () => {
    env = setupStageEnv()
    env.canvas.style.visibility = 'visible'
    env.canvas.style.transform = 'none'
    env.canvas.style.height = '100%'
    const stage = createEvaStage(env.canvas as unknown as HTMLCanvasElement, {
      positioning: 'viewport',
      offscreenPolicy: 'pause-decode',
      gpuFlushStrategy: 'none',
    })

    const elA = createMockElement('div', makeRect(0, 0, 100, 100))
    const elB = createMockElement('div', makeRect(120, 0, 100, 100))
    const snapsA: EvaStageSlotSnapshot[] = []
    const snapsB: EvaStageSlotSnapshot[] = []

    stage.register({
      src: 'https://cdn.example/a.mp4',
      target: elA as unknown as HTMLElement,
      fallback: {src: 'https://cdn.example/broken.png'},
      onStateChange: s => snapsA.push(s),
    })
    stage.register({
      src: 'https://cdn.example/b.mp4',
      target: elB as unknown as HTMLElement,
      fallback: {src: 'https://cdn.example/tainted.png'},
      onStateChange: s => snapsB.push(s),
    })

    // playsinline attr set alongside webkit-playsinline
    expect(env.videos[0].getAttribute('playsinline')).toBe('')
    expect(env.videos[0].getAttribute('webkit-playsinline')).toBe('')

    // 1) Broken fallback image fires onerror -> canvasOwnsFallback MUST flip false so DOM fallback displays!
    expect(snapsA.at(-1)?.canvasOwnsFallback).toBe(true)
    env.images[0].onerror?.()
    expect(snapsA.at(-1)?.canvasOwnsFallback).toBe(false)

    // 2) CORS-tainted fallback fails texImage2D -> canvasOwnsFallback MUST flip false on render!
    env.images[1].complete = true
    env.images[1].naturalWidth = 64
    env.images[1].naturalHeight = 64
    const glObj = env.canvas.getContext('webgl') as unknown as {texImage2D: (...a: unknown[]) => void}
    const origTexImage = glObj.texImage2D
    glObj.texImage2D = (...args: unknown[]) => {
      if (args[5] === env!.images[1]) throw new Error('SecurityError: tainted canvas')
      origTexImage(...args)
    }
    ;(window as unknown as {scrollY: number}).scrollY = 48
    env.stepFrame()
    expect(env.canvas.style.transform).toBe('translate3d(0px, 48px, 0)')
    expect(snapsB.at(-1)?.canvasOwnsFallback).toBe(false)

    // 3) 0x0 IntersectionObserver rootBounds entry MUST be ignored (keeps video playing)
    markVideoReady(env.videos[0], 0.1, 200, 100)
    expect(env.videos[0].paused).toBe(false)
    env.emitIntersection(elA, false, {width: 0, height: 0})
    expect(env.videos[0].paused).toBe(false)

    // 4) destroy() isolates per-video teardown throws AND restores viewport canvas styles
    env.videos[0].load = () => {
      throw new Error('video teardown boom')
    }
    await stage.destroy()
    expect(env.videos[1].removedSrcAttr).toBe(true)
    expect(env.videos[1].removed).toBe(true)
    expect(env.canvas.style.visibility).toBe('hidden')
    expect(env.canvas.style.transform).toBe('none')
    expect(env.canvas.style.height).toBe('100%')
  })
})
