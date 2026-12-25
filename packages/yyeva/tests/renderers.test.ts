import { afterEach, describe, expect, it, vi } from 'vitest'
import { createOverlayPass } from '../src/effects/overlayPass'
import { EvaError } from '../src/error'
import { awaitCanvasBarrier, runDestroyWithBarrier, waitForGpuFlush } from '../src/gpuBarrier'
import { createGlKernel, createSeededTexture, destroyGlKernel, uploadVideoTexture } from '../src/renderers/glKernel'
import {
  createAutoRenderer,
  createCanvas2DRenderer,
  createWebGLRenderer,
} from '../src/renderers/index'
import { attachOverlayPass } from '../src/renderers/webgl'
import type { EvaBinaryMeta, EvaDrawable, EvaOverlayQuad } from '../src/types'

// ---------------------------------------------------------------------------
// Observable Mock WebGL1 Context
// ---------------------------------------------------------------------------

interface GlCallLog {
  contextType: string | null
  contextAttrs: WebGLContextAttributes | undefined
  pixelStoreCalls: Array<{ pname: number; param: number | boolean }>
  texImage2DCalls: Array<{
    args: unknown[]
    format: number
    type: number
    source: unknown
    width?: number
    height?: number
  }>
  texSubImage2DCalls: Array<{
    format: number
    type: number
    source: unknown
  }>
  getParameterCalls: number
  drawArraysCalls: number
  bufferSubDataSnapshots: Float32Array[]
  blendEnabledCalls: number[]
  blendFuncCalls: Array<[number, number]>
  uniform4fCalls: Array<{ name: string; values: [number, number, number, number] }>
  uniform1fCalls: Array<{ name: string; value: number }>
  shaderSources: Array<{ type: number; source: string }>
  createdTextures: object[]
  deletedTextures: object[]
  createdBuffers: object[]
  deletedBuffers: object[]
  createdPrograms: object[]
  deletedPrograms: object[]
  createdShaders: object[]
  deletedShaders: object[]
  enabledVertexAttribs: Set<number>
  disabledVertexAttribCalls: number[]
  loseContextCalls: number
  visibilityAtLoseContext: Array<string | undefined>
  clearCalls: number
}

function createMockWebGL1(
  canvas: MockCanvas,
  opts: { fireLostOnLoseContext?: boolean; hasLoseContextExt?: boolean; onLoseContext?: () => void } = {}
) {
  const log: GlCallLog = {
    contextType: null,
    contextAttrs: undefined,
    pixelStoreCalls: [],
    texImage2DCalls: [],
    texSubImage2DCalls: [],
    getParameterCalls: 0,
    drawArraysCalls: 0,
    bufferSubDataSnapshots: [],
    blendEnabledCalls: [],
    blendFuncCalls: [],
    uniform4fCalls: [],
    uniform1fCalls: [],
    shaderSources: [],
    createdTextures: [],
    deletedTextures: [],
    createdBuffers: [],
    deletedBuffers: [],
    createdPrograms: [],
    deletedPrograms: [],
    createdShaders: [],
    deletedShaders: [],
    enabledVertexAttribs: new Set<number>(),
    disabledVertexAttribCalls: [],
    loseContextCalls: 0,
    visibilityAtLoseContext: [],
    clearCalls: 0,
  }

  let nextId = 1
  const shaderTypes = new WeakMap<object, number>()
  const uniformNames = new WeakMap<object, string>()
  const fireLost = opts.fireLostOnLoseContext ?? true

  const gl = {
    // WebGL1 constants
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    TRIANGLE_STRIP: 0x0005,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    LINEAR: 0x2601,
    CLAMP_TO_EDGE: 0x812f,
    RGBA: 0x1908,
    RGB: 0x1907,
    UNSIGNED_BYTE: 0x1401,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    BLEND: 0x0be2,
    ONE: 1,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    COLOR_BUFFER_BIT: 0x4000,

    createShader(type: number) {
      const s = { id: nextId++, kind: 'shader', type }
      shaderTypes.set(s, type)
      log.createdShaders.push(s)
      return s
    },
    shaderSource(shader: object, source: string) {
      log.shaderSources.push({ type: shaderTypes.get(shader) ?? 0, source })
    },
    compileShader() {},
    getShaderParameter() {
      return true
    },
    deleteShader(shader: object) {
      log.deletedShaders.push(shader)
    },
    createProgram() {
      const p = { id: nextId++, kind: 'program' }
      log.createdPrograms.push(p)
      return p
    },
    attachShader() {},
    linkProgram() {},
    getProgramParameter() {
      return true
    },
    useProgram() {},
    deleteProgram(program: object) {
      log.deletedPrograms.push(program)
    },
    createBuffer() {
      const b = { id: nextId++, kind: 'buffer' }
      log.createdBuffers.push(b)
      return b
    },
    bindBuffer() {},
    bufferData() {},
    bufferSubData(_target: number, _offset: number, data: Float32Array) {
      log.bufferSubDataSnapshots.push(new Float32Array(data))
    },
    deleteBuffer(buffer: object) {
      log.deletedBuffers.push(buffer)
    },
    createTexture() {
      const t = { id: nextId++, kind: 'texture' }
      log.createdTextures.push(t)
      return t
    },
    activeTexture() {},
    bindTexture() {},
    texParameteri() {},
    deleteTexture(texture: object) {
      log.deletedTextures.push(texture)
    },
    pixelStorei(pname: number, param: number | boolean) {
      log.pixelStoreCalls.push({ pname, param })
    },
    texImage2D(...args: unknown[]) {
      if (args.length === 9) {
        // texImage2D(target, level, internalformat, width, height, border, format, type, pixels)
        log.texImage2DCalls.push({
          args,
          width: args[3] as number,
          height: args[4] as number,
          format: args[6] as number,
          type: args[7] as number,
          source: args[8],
        })
      } else {
        // texImage2D(target, level, internalformat, format, type, source)
        log.texImage2DCalls.push({
          args,
          format: args[3] as number,
          type: args[4] as number,
          source: args[5],
        })
      }
    },
    texSubImage2D(
      _target: number,
      _level: number,
      _x: number,
      _y: number,
      format: number,
      type: number,
      source: unknown
    ) {
      log.texSubImage2DCalls.push({ format, type, source })
    },
    getAttribLocation(_program: object, name: string) {
      if (name === 'a_pos') return 0
      if (name === 'a_slotUv') return 1
      if (name === 'a_maskUv') return 2
      return 0
    },
    enableVertexAttribArray(index: number) {
      log.enabledVertexAttribs.add(index)
    },
    disableVertexAttribArray(index: number) {
      log.enabledVertexAttribs.delete(index)
      log.disabledVertexAttribCalls.push(index)
    },
    vertexAttribPointer() {},
    getUniformLocation(_program: object, name: string) {
      const loc = { id: nextId++, name }
      uniformNames.set(loc, name)
      return loc
    },
    uniform1i() {},
    uniform1f(loc: object | null, value: number) {
      if (loc) log.uniform1fCalls.push({ name: uniformNames.get(loc) ?? '', value })
    },
    uniform4f(loc: object | null, a: number, b: number, c: number, d: number) {
      if (loc) log.uniform4fCalls.push({ name: uniformNames.get(loc) ?? '', values: [a, b, c, d] })
    },
    viewport() {},
    enable(cap: number) {
      log.blendEnabledCalls.push(cap)
    },
    disable() {},
    blendFunc(sfactor: number, dfactor: number) {
      log.blendFuncCalls.push([sfactor, dfactor])
    },
    clearColor() {},
    clear() {
      log.clearCalls += 1
    },
    drawArrays() {
      log.drawArraysCalls += 1
    },
    getParameter() {
      log.getParameterCalls += 1
      return 16
    },
    getExtension(name: string) {
      if (name === 'WEBGL_lose_context' && opts.hasLoseContextExt !== false) {
        return {
          loseContext() {
            log.loseContextCalls += 1
            log.visibilityAtLoseContext.push(canvas.style?.visibility)
            opts.onLoseContext?.()
            if (fireLost) {
              canvas.dispatchEvent(createMockEvent('webglcontextlost'))
            }
          },
          restoreContext() {},
        }
      }
      return null
    },
  }

  return { gl: gl as unknown as WebGLRenderingContext, log }
}

// ---------------------------------------------------------------------------
// Observable Pixel-Accurate Mock 2D Canvas Context
// ---------------------------------------------------------------------------

interface PixelSurface {
  width: number
  height: number
  pixels: Uint8ClampedArray
}

function createPixelSurface(width: number, height: number): PixelSurface {
  return { width, height, pixels: new Uint8ClampedArray(Math.max(0, width * height * 4)) }
}

function fillRectPixels(
  surface: PixelSurface,
  x: number,
  y: number,
  w: number,
  h: number,
  rgba: readonly [number, number, number, number]
): void {
  for (let row = y; row < y + h; row += 1) {
    for (let col = x; col < x + w; col += 1) {
      if (col < 0 || row < 0 || col >= surface.width || row >= surface.height) continue
      const idx = (row * surface.width + col) * 4
      surface.pixels[idx] = rgba[0]
      surface.pixels[idx + 1] = rgba[1]
      surface.pixels[idx + 2] = rgba[2]
      surface.pixels[idx + 3] = rgba[3]
    }
  }
}

function readPixel(surface: PixelSurface, x: number, y: number): [number, number, number, number] {
  const idx = (y * surface.width + x) * 4
  return [
    surface.pixels[idx],
    surface.pixels[idx + 1],
    surface.pixels[idx + 2],
    surface.pixels[idx + 3],
  ]
}

interface Mock2DContextLog {
  drawImageCalls: Array<{ source: unknown; args: number[] }>
  putImageDataCalls: number
  clearRectCalls: number
}

function createMock2DContext(surfaceRef: { current: PixelSurface }) {
  const log: Mock2DContextLog = { drawImageCalls: [], putImageDataCalls: 0, clearRectCalls: 0 }

  const ctx = {
    clearRect(x: number, y: number, w: number, h: number) {
      log.clearRectCalls += 1
      fillRectPixels(surfaceRef.current, Math.floor(x), Math.floor(y), Math.floor(w), Math.floor(h), [0, 0, 0, 0])
    },
    drawImage(source: unknown, ...nums: number[]) {
      log.drawImageCalls.push({ source, args: nums })
      const srcSurf: PixelSurface | undefined = (source as { __surface?: PixelSurface }).__surface
      if (!srcSurf) return
      let sx = 0, sy = 0, sw = srcSurf.width, sh = srcSurf.height
      let dx = 0, dy = 0, dw = srcSurf.width, dh = srcSurf.height
      if (nums.length === 4) {
        ;[dx, dy, dw, dh] = nums
      } else if (nums.length === 8) {
        ;[sx, sy, sw, sh, dx, dy, dw, dh] = nums
      }
      const dst = surfaceRef.current
      for (let row = 0; row < Math.round(dh); row += 1) {
        const srcY = Math.min(srcSurf.height - 1, Math.floor(sy + (row / Math.max(1, dh)) * sh))
        const dstY = Math.round(dy) + row
        if (dstY < 0 || dstY >= dst.height) continue
        for (let col = 0; col < Math.round(dw); col += 1) {
          const srcX = Math.min(srcSurf.width - 1, Math.floor(sx + (col / Math.max(1, dw)) * sw))
          const dstX = Math.round(dx) + col
          if (dstX < 0 || dstX >= dst.width) continue
          const sIdx = (srcY * srcSurf.width + srcX) * 4
          const dIdx = (dstY * dst.width + dstX) * 4
          const sa = srcSurf.pixels[sIdx + 3] / 255
          const da = dst.pixels[dIdx + 3] / 255
          const outA = sa + da * (1 - sa)
          if (outA <= 0) {
            dst.pixels[dIdx] = dst.pixels[dIdx + 1] = dst.pixels[dIdx + 2] = dst.pixels[dIdx + 3] = 0
          } else {
            dst.pixels[dIdx] = Math.round((srcSurf.pixels[sIdx] * sa + dst.pixels[dIdx] * da * (1 - sa)) / outA)
            dst.pixels[dIdx + 1] = Math.round((srcSurf.pixels[sIdx + 1] * sa + dst.pixels[dIdx + 1] * da * (1 - sa)) / outA)
            dst.pixels[dIdx + 2] = Math.round((srcSurf.pixels[sIdx + 2] * sa + dst.pixels[dIdx + 2] * da * (1 - sa)) / outA)
            dst.pixels[dIdx + 3] = Math.round(outA * 255)
          }
        }
      }
    },
    getImageData(x: number, y: number, w: number, h: number): ImageData {
      const iw = Math.max(0, Math.round(w))
      const ih = Math.max(0, Math.round(h))
      const data = new Uint8ClampedArray(iw * ih * 4)
      const src = surfaceRef.current
      for (let row = 0; row < ih; row += 1) {
        const sy = Math.floor(y) + row
        if (sy < 0 || sy >= src.height) continue
        for (let col = 0; col < iw; col += 1) {
          const sx = Math.floor(x) + col
          if (sx < 0 || sx >= src.width) continue
          const sIdx = (sy * src.width + sx) * 4
          const dIdx = (row * iw + col) * 4
          data[dIdx] = src.pixels[sIdx]
          data[dIdx + 1] = src.pixels[sIdx + 1]
          data[dIdx + 2] = src.pixels[sIdx + 2]
          data[dIdx + 3] = src.pixels[sIdx + 3]
        }
      }
      return { data, width: iw, height: ih, colorSpace: 'srgb' } as ImageData
    },
    putImageData(imageData: ImageData, dx: number, dy: number) {
      log.putImageDataCalls += 1
      const dst = surfaceRef.current
      for (let row = 0; row < imageData.height; row += 1) {
        const y = Math.floor(dy) + row
        if (y < 0 || y >= dst.height) continue
        for (let col = 0; col < imageData.width; col += 1) {
          const x = Math.floor(dx) + col
          if (x < 0 || x >= dst.width) continue
          const sIdx = (row * imageData.width + col) * 4
          const dIdx = (y * dst.width + x) * 4
          dst.pixels[dIdx] = imageData.data[sIdx]
          dst.pixels[dIdx + 1] = imageData.data[sIdx + 1]
          dst.pixels[dIdx + 2] = imageData.data[sIdx + 2]
          dst.pixels[dIdx + 3] = imageData.data[sIdx + 3]
        }
      }
    },
  }

  return { ctx: ctx as unknown as CanvasRenderingContext2D, log }
}

// ---------------------------------------------------------------------------
// Mock Event, Canvas, Video, Drawable
// ---------------------------------------------------------------------------

interface MockEvent extends Event {
  defaultPrevented: boolean
}

function createMockEvent(type: string): MockEvent {
  let prevented = false
  return {
    type,
    get defaultPrevented() {
      return prevented
    },
    preventDefault() {
      prevented = true
    },
  } as unknown as MockEvent
}

interface MockCanvas {
  width: number
  height: number
  style: Record<string, string>
  __surface: PixelSurface
  __glLog?: GlCallLog
  __ctx2dLog?: Mock2DContextLog
  __scratchCanvases: MockCanvas[]
  __getContextCalls: Array<{ type: string; attrs?: WebGLContextAttributes }>
  ownerDocument: { createElement(tag: string): HTMLCanvasElement }
  getContext(type: string, attrs?: WebGLContextAttributes): unknown
  addEventListener(type: string, cb: (e: Event) => void): void
  removeEventListener(type: string, cb: (e: Event) => void): void
  dispatchEvent(event: Event): boolean
}

function createMockCanvas(
  opts: {
    allowWebGL?: boolean
    allow2D?: boolean
    fireLostOnLoseContext?: boolean
    hasLoseContextExt?: boolean
    onLoseContext?: () => void
    width?: number
    height?: number
  } = {}
): MockCanvas {
  const allowWebGL = opts.allowWebGL ?? true
  const allow2D = opts.allow2D ?? true
  const surfaceRef = { current: createPixelSurface(opts.width ?? 0, opts.height ?? 0) }
  const listeners = new Map<string, Set<(e: Event) => void>>()
  const scratchCanvases: MockCanvas[] = []
  const getContextCalls: Array<{ type: string; attrs?: WebGLContextAttributes }> = []

  let cached2D: ReturnType<typeof createMock2DContext> | null = null

  const canvas: MockCanvas = {
    style: {},
    get width() {
      return surfaceRef.current.width
    },
    set width(v: number) {
      surfaceRef.current = createPixelSurface(v, surfaceRef.current.height)
    },
    get height() {
      return surfaceRef.current.height
    },
    set height(v: number) {
      surfaceRef.current = createPixelSurface(surfaceRef.current.width, v)
    },
    get __surface() {
      return surfaceRef.current
    },
    __scratchCanvases: scratchCanvases,
    __getContextCalls: getContextCalls,
    ownerDocument: {
      createElement(tag: string) {
        if (tag !== 'canvas') throw new Error(`Unexpected tag: ${tag}`)
        const scratch = createMockCanvas({ allowWebGL: false, allow2D: true })
        scratchCanvases.push(scratch)
        return scratch as unknown as HTMLCanvasElement
      },
    },
    getContext(type: string, attrs?: WebGLContextAttributes) {
      getContextCalls.push({ type, attrs })
      if (type === 'webgl') {
        if (!allowWebGL) return null
        const mockGl = createMockWebGL1(canvas, {
          fireLostOnLoseContext: opts.fireLostOnLoseContext,
          hasLoseContextExt: opts.hasLoseContextExt,
          onLoseContext: opts.onLoseContext,
        })
        mockGl.log.contextType = type
        mockGl.log.contextAttrs = attrs
        canvas.__glLog = mockGl.log
        return mockGl.gl
      }
      if (type === '2d') {
        if (!allow2D) return null
        if (!cached2D) cached2D = createMock2DContext(surfaceRef)
        canvas.__ctx2dLog = cached2D.log
        return cached2D.ctx
      }
      return null
    },
    addEventListener(type: string, cb: (e: Event) => void) {
      let set = listeners.get(type)
      if (!set) {
        set = new Set()
        listeners.set(type, set)
      }
      set.add(cb)
    },
    removeEventListener(type: string, cb: (e: Event) => void) {
      listeners.get(type)?.delete(cb)
    },
    dispatchEvent(event: Event) {
      const set = listeners.get(event.type)
      if (set) {
        for (const cb of [...set]) cb(event)
      }
      return !event.defaultPrevented
    },
  }

  return canvas
}

function createMockVideo(
  opts: {
    width?: number
    height?: number
    readyState?: number
    seeking?: boolean
    src?: string
  } = {}
) {
  const width = opts.width ?? 640
  const height = opts.height ?? 360
  const surface = createPixelSurface(width, height)
  const video = {
    videoWidth: width,
    videoHeight: height,
    readyState: opts.readyState ?? 4,
    seeking: opts.seeking ?? false,
    src: opts.src ?? 'https://cdn.example.com/sample.mp4',
    __surface: surface,
    pause: vi.fn(),
    load: vi.fn(),
    removeAttribute: vi.fn(),
    remove: vi.fn(),
  }
  return video
}

function createMockDrawable(width: number, height: number, rgba?: readonly [number, number, number, number]) {
  const surface = createPixelSurface(width, height)
  if (rgba) fillRectPixels(surface, 0, 0, width, height, rgba)
  return {
    width,
    height,
    __surface: surface,
  } as unknown as EvaDrawable & { width: number; height: number; __surface: PixelSurface }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

// ---------------------------------------------------------------------------
// 1. Per-Canvas Android SharedImage Destroy Barrier (`gpuBarrier.ts`)
// ---------------------------------------------------------------------------

describe('gpuBarrier', () => {
  it('scopes destroy barriers per canvas without blocking unrelated canvases', async () => {
    const canvasA = createMockCanvas() as unknown as HTMLCanvasElement
    const canvasB = createMockCanvas() as unknown as HTMLCanvasElement

    let releaseA!: () => void
    const gateA = new Promise<void>(resolve => {
      releaseA = resolve
    })
    const events: string[] = []

    const destroyA = runDestroyWithBarrier(canvasA, async () => {
      events.push('A:start')
      await gateA
      events.push('A:end')
    })

    // Unrelated canvasB must not be blocked while canvasA is destroying
    await awaitCanvasBarrier(canvasB)
    events.push('B:unblocked')

    let aBarrierResolved = false
    const waitA = awaitCanvasBarrier(canvasA).then(() => {
      aBarrierResolved = true
      events.push('A:barrier-released')
    })

    await Promise.resolve()
    expect(aBarrierResolved).toBe(false)

    releaseA()
    await Promise.all([destroyA, waitA])

    expect(aBarrierResolved).toBe(true)
    expect(events).toEqual(['A:start', 'B:unblocked', 'A:end', 'A:barrier-released'])
  })

  it('serializes overlapping destroys on the same canvas and recovers after errors', async () => {
    const canvas = createMockCanvas() as unknown as HTMLCanvasElement
    const order: string[] = []

    const first = runDestroyWithBarrier(canvas, async () => {
      order.push('first:start')
      await new Promise(r => setTimeout(r, 10))
      order.push('first:throw')
      throw new Error('boom')
    })
    const second = runDestroyWithBarrier(canvas, async () => {
      order.push('second:run')
    })

    await expect(first).rejects.toThrow('boom')
    await second
    await expect(awaitCanvasBarrier(canvas)).resolves.toBeUndefined()
    expect(order).toEqual(['first:start', 'first:throw', 'second:run'])
  })

  it('lazily checks Android UA only inside destroy path and honors strategy=none', async () => {
    const canvas = createMockCanvas() as unknown as HTMLCanvasElement
    let rafCount = 0
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafCount += 1
      setTimeout(() => cb(rafCount * 16), 0)
      return rafCount
    })
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 15; itel A6611L)' })

    await runDestroyWithBarrier(canvas, () => {}, 'none')
    expect(rafCount).toBe(0)

    await runDestroyWithBarrier(canvas, () => {}, 'auto')
    // 4 pre-flush frames + 4 post-flush frames on Android
    expect(rafCount).toBe(8)

    await waitForGpuFlush(0, 0)
  })

  it('resolves waitForGpuFlush without hanging when document is hidden or rAF freezes mid-flush', async () => {
    const rafSpy = vi.fn(() => 1)
    vi.stubGlobal('requestAnimationFrame', rafSpy)
    vi.stubGlobal('document', { hidden: true })

    await waitForGpuFlush(4, 0)
    expect(rafSpy).not.toHaveBeenCalled()

    // Visible tab whose rAF freezes mid-flush (e.g. backgrounded mid-destroy): deadline resolves cleanly
    vi.stubGlobal('document', { hidden: false })
    const cancelSpy = vi.fn()
    vi.stubGlobal('cancelAnimationFrame', cancelSpy)
    const started = Date.now()
    await waitForGpuFlush(2, 0)
    expect(rafSpy).toHaveBeenCalledTimes(1)
    expect(cancelSpy).toHaveBeenCalledWith(1)
    expect(Date.now() - started).toBeGreaterThanOrEqual(100)
  })

  it('never reads navigator at module import time (100% SSR safe)', async () => {
    vi.resetModules()
    let navigatorReadAtImport = false
    const origDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      get() {
        navigatorReadAtImport = true
        return { userAgent: 'Android' }
      },
    })
    try {
      await import('../src/gpuBarrier')
      expect(navigatorReadAtImport).toBe(false)
    } finally {
      if (origDesc) Object.defineProperty(globalThis, 'navigator', origDesc)
      else delete (globalThis as Record<string, unknown>).navigator
    }
  })
})

// ---------------------------------------------------------------------------
// 2. WebGL1 PowerVR GE8322 Invariants & `createWebGLRenderer`
// ---------------------------------------------------------------------------

describe('createWebGLRenderer (PowerVR GE8322 invariants)', () => {
  it('requests WebGL1 with strict PowerVR context attributes, false UNPACK flags, and 1x1 transparent seed pixel', () => {
    const canvas = createMockCanvas()
    const renderer = createWebGLRenderer(canvas as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'none',
    })

    expect(renderer.backend).toBe('webgl')
    expect(renderer.isContextLost).toBe(false)

    // Strictly WebGL1 (never webgl2)
    expect(canvas.__getContextCalls).toHaveLength(1)
    expect(canvas.__getContextCalls[0].type).toBe('webgl')
    expect(canvas.__getContextCalls[0].attrs).toEqual({
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      failIfMajorPerformanceCaveat: false,
    })

    const glLog = canvas.__glLog!
    // UNPACK_FLIP_Y_WEBGL and UNPACK_PREMULTIPLY_ALPHA_WEBGL explicitly false, NEVER true
    expect(glLog.pixelStoreCalls).toEqual([
      { pname: 0x9240, param: false },
      { pname: 0x9241, param: false },
    ])
    expect(glLog.pixelStoreCalls.some(c => c.param === true || c.param === 1)).toBe(false)

    // 1x1 transparent initial seed pixel uploaded immediately on texture creation
    expect(glLog.texImage2DCalls).toHaveLength(1)
    expect(glLog.texImage2DCalls[0].width).toBe(1)
    expect(glLog.texImage2DCalls[0].height).toBe(1)
    expect(glLog.texImage2DCalls[0].format).toBe(0x1908) // gl.RGBA
    expect(glLog.texImage2DCalls[0].type).toBe(0x1401) // gl.UNSIGNED_BYTE
    expect(glLog.texImage2DCalls[0].source).toEqual(new Uint8Array([0, 0, 0, 0]))

    // Core Program 1 ONLY (1 program, 2 shaders — NO Program 2 compiled!)
    expect(glLog.createdPrograms).toHaveLength(1)
    expect(glLog.createdShaders).toHaveLength(2)
    expect(glLog.shaderSources[0].source).toContain('1.0-uv.y')
    expect(glLog.shaderSources[1].source).toContain('precision mediump float;')
    expect(glLog.shaderSources[1].source).toContain('min(rgb,vec3(a))')
    for (const { source } of glLog.shaderSources) {
      expect(source).not.toMatch(/[^\n]#(?:if|else|endif|define)/)
    }
  })

  it('uses texImage2D once on first frame/resize and texSubImage2D on steady-state frames with 0 getParameter and 0 Float32Array allocations', () => {
    const canvas = createMockCanvas()
    const video = createMockVideo({ width: 640, height: 360 })
    const renderer = createWebGLRenderer(canvas as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'none',
    })
    const glLog = canvas.__glLog!

    renderer.bind(video as unknown as HTMLVideoElement)
    expect(canvas.width).toBe(320)
    expect(canvas.height).toBe(360)

    // Frame 1: initial video upload via texImage2D(RGBA, UNSIGNED_BYTE)
    expect(renderer.render()).toBe(true)
    const videoUploadsAfterF1 = glLog.texImage2DCalls.filter(c => c.source === video)
    expect(videoUploadsAfterF1).toHaveLength(1)
    expect(videoUploadsAfterF1[0].format).toBe(0x1908) // gl.RGBA (never gl.RGB)
    expect(videoUploadsAfterF1[0].type).toBe(0x1401) // gl.UNSIGNED_BYTE
    expect(glLog.texSubImage2DCalls).toHaveLength(0)

    // Steady-state loop: assert 0 texImage2D, 0 getParameter, 0 Float32Array allocations
    const OrigFloat32Array = globalThis.Float32Array
    let float32AllocCount = 0
    vi.stubGlobal(
      'Float32Array',
      new Proxy(OrigFloat32Array, {
        construct(target, args) {
          float32AllocCount += 1
          return Reflect.construct(target, args)
        },
      })
    )

    for (let i = 0; i < 10; i += 1) {
      expect(renderer.render()).toBe(true)
    }

    expect(glLog.texImage2DCalls.filter(c => c.source === video)).toHaveLength(1)
    expect(glLog.texSubImage2DCalls).toHaveLength(10)
    expect(glLog.texSubImage2DCalls.every(c => c.format === 0x1908 && c.type === 0x1401)).toBe(true)
    expect(glLog.getParameterCalls).toBe(0)
    expect(float32AllocCount).toBe(0)

    // Resolution change triggers one texImage2D, then returns to texSubImage2D
    video.videoWidth = 1280
    video.videoHeight = 720
    expect(renderer.render()).toBe(true)
    expect(glLog.texImage2DCalls.filter(c => c.source === video)).toHaveLength(2)
    expect(canvas.width).toBe(640)
    expect(canvas.height).toBe(720)

    expect(renderer.render()).toBe(true)
    expect(glLog.texSubImage2DCalls).toHaveLength(11)
  })

  it('skips upload on readyState < 2 or seeking and retains previous valid texture across loop-wrap seeking', () => {
    const canvas = createMockCanvas()
    const video = createMockVideo({ width: 640, height: 360, readyState: 1, seeking: false })
    const renderer = createWebGLRenderer(canvas as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'none',
    })
    const glLog = canvas.__glLog!

    renderer.bind(video as unknown as HTMLVideoElement)

    // Before first valid frame: readyState < 2 skips upload & draw
    expect(renderer.render()).toBe(false)
    expect(glLog.texImage2DCalls.filter(c => c.source === video)).toHaveLength(0)
    expect(glLog.drawArraysCalls).toBe(0)

    // Seeking before first valid frame: skips upload & draw
    video.readyState = 4
    video.seeking = true
    expect(renderer.render()).toBe(false)
    expect(glLog.drawArraysCalls).toBe(0)

    // First valid frame uploads and draws
    video.seeking = false
    expect(renderer.render()).toBe(true)
    expect(glLog.texImage2DCalls.filter(c => c.source === video)).toHaveLength(1)
    expect(glLog.drawArraysCalls).toBe(1)

    // Loop-wrap seeking: skips upload (0 texImage2D / 0 texSubImage2D), retains & draws previous valid texture
    video.seeking = true
    expect(renderer.render()).toBe(true)
    expect(glLog.texImage2DCalls.filter(c => c.source === video)).toHaveLength(1)
    expect(glLog.texSubImage2DCalls).toHaveLength(0)
    expect(glLog.drawArraysCalls).toBe(2)
  })

  it('presentLastFrame() redraws resident GPU texture without re-uploading from video', () => {
    const canvas = createMockCanvas()
    const video = createMockVideo({ width: 640, height: 360 })
    const renderer = createWebGLRenderer(canvas as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'none',
    })
    const glLog = canvas.__glLog!

    // Nothing uploaded yet
    expect(renderer.presentLastFrame()).toBe(false)

    renderer.bind(video as unknown as HTMLVideoElement)
    expect(renderer.render()).toBe(true)
    const uploadsBefore = glLog.texImage2DCalls.length + glLog.texSubImage2DCalls.length
    const drawsBefore = glLog.drawArraysCalls

    // presentLastFrame redraws without touching video texture
    expect(renderer.presentLastFrame()).toBe(true)
    expect(glLog.texImage2DCalls.length + glLog.texSubImage2DCalls.length).toBe(uploadsBefore)
    expect(glLog.drawArraysCalls).toBe(drawsBefore + 1)

    // After clear(), presentLastFrame returns false until next upload
    renderer.clear()
    expect(renderer.presentLastFrame()).toBe(false)
  })

  it('respects alphaDirection, alphaMode, and meta rgbFrame/alphaFrame uniforms', () => {
    const canvas = createMockCanvas()
    const video = createMockVideo({ width: 800, height: 400 })
    const renderer = createWebGLRenderer(canvas as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'none',
    })
    const glLog = canvas.__glLog!

    renderer.bind(video as unknown as HTMLVideoElement)
    renderer.render()

    // Default: alphaDirection='right', alphaMode='premultiplied'
    expect(glLog.uniform4fCalls.filter(c => c.name === 'u_rgb').at(-1)?.values).toEqual([0, 0, 0.5, 1])
    expect(glLog.uniform4fCalls.filter(c => c.name === 'u_alpha').at(-1)?.values).toEqual([0.5, 0, 1, 1])
    expect(glLog.uniform1fCalls.filter(c => c.name === 'u_premultiplied').at(-1)?.value).toBe(1)

    renderer.configure({ alphaDirection: 'left', alphaMode: 'straight' })
    renderer.render()
    expect(glLog.uniform4fCalls.filter(c => c.name === 'u_rgb').at(-1)?.values).toEqual([0.5, 0, 1, 1])
    expect(glLog.uniform4fCalls.filter(c => c.name === 'u_alpha').at(-1)?.values).toEqual([0, 0, 0.5, 1])
    expect(glLog.uniform1fCalls.filter(c => c.name === 'u_premultiplied').at(-1)?.value).toBe(0)

    const meta: EvaBinaryMeta = {
      format: 'yyeva',
      version: 1,
      videoSize: { width: 1000, height: 500 },
      displaySize: { width: 400, height: 500 },
      fps: 30,
      hasAudio: false,
      isEffect: false,
      isHevc: false,
      rgbFrame: [100, 0, 400, 500],
      alphaFrame: [500, 0, 200, 250],
      effects: [],
      effectsByTag: new Map(),
      frames: new Map(),
    }
    renderer.bind(video as unknown as HTMLVideoElement, meta)
    renderer.render()
    expect(canvas.width).toBe(400)
    expect(canvas.height).toBe(500)
    expect(glLog.uniform4fCalls.filter(c => c.name === 'u_rgb').at(-1)?.values).toEqual([0.1, 0, 0.5, 1])
    expect(glLog.uniform4fCalls.filter(c => c.name === 'u_alpha').at(-1)?.values).toEqual([0.5, 0, 0.7, 0.5])
  })

  it('handles runtime contextlost/contextrestored and cleanly releases all GL objects without touching external <video>', async () => {
    const canvas = createMockCanvas({ fireLostOnLoseContext: true })
    const video = createMockVideo({ width: 640, height: 360 })
    const onContextLost = vi.fn()
    const onContextRestored = vi.fn()

    const renderer = createWebGLRenderer(canvas as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'none',
      onContextLost,
      onContextRestored,
    })
    renderer.bind(video as unknown as HTMLVideoElement)
    renderer.render()

    // Runtime context loss calls preventDefault and notifies callback
    const lostEvent = createMockEvent('webglcontextlost')
    canvas.dispatchEvent(lostEvent)
    expect(lostEvent.defaultPrevented).toBe(true)
    expect(renderer.isContextLost).toBe(true)
    expect(onContextLost).toHaveBeenCalledTimes(1)
    expect(renderer.render()).toBe(false)

    // Restore recreates kernel and resumes rendering
    canvas.dispatchEvent(createMockEvent('webglcontextrestored'))
    expect(renderer.isContextLost).toBe(false)
    expect(onContextRestored).toHaveBeenCalledTimes(1)
    expect(renderer.render()).toBe(true)

    const activeGlLog = canvas.__glLog!
    await renderer.destroy()

    // Explicit deletion of every created texture, buffer, program, shader + canvas zeroed
    expect(activeGlLog.deletedTextures).toEqual(activeGlLog.createdTextures)
    expect(activeGlLog.deletedBuffers).toEqual(activeGlLog.createdBuffers)
    expect(activeGlLog.deletedPrograms).toEqual(activeGlLog.createdPrograms)
    expect(activeGlLog.deletedShaders).toEqual(activeGlLog.createdShaders)
    expect(activeGlLog.loseContextCalls).toBe(1)
    expect(canvas.width).toBe(0)
    expect(canvas.height).toBe(0)
    // Active destroy must NOT trigger onContextLost callback
    expect(onContextLost).toHaveBeenCalledTimes(1)

    // External <video> is completely untouched!
    expect(video.pause).not.toHaveBeenCalled()
    expect(video.load).not.toHaveBeenCalled()
    expect(video.removeAttribute).not.toHaveBeenCalled()
    expect(video.remove).not.toHaveBeenCalled()
    expect(video.src).toBe('https://cdn.example.com/sample.mp4')
  })

  it('resolves destroy() via 80ms timeout when WebView never dispatches webglcontextlost', async () => {
    const canvas = createMockCanvas({ fireLostOnLoseContext: false })
    const renderer = createWebGLRenderer(canvas as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'none',
    })
    const started = Date.now()
    await renderer.destroy()
    expect(Date.now() - started).toBeGreaterThanOrEqual(70)
    expect(canvas.width).toBe(0)
    expect(canvas.height).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// 3. Lazy Program 2 (`overlayPass.ts`)
// ---------------------------------------------------------------------------

describe('overlayPass (lazy Program 2 masked quads)', () => {
  it('blends masked quads with version-keyed texture cache, zero per-frame Float32Array allocs, and full cleanup', async () => {
    const canvas = createMockCanvas()
    const video = createMockVideo({ width: 1000, height: 500 })
    const renderer = createWebGLRenderer(canvas as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'none',
    })
    const glLog = canvas.__glLog!

    expect(attachOverlayPass(renderer, createOverlayPass)).toBe(true)
    expect(glLog.createdPrograms).toHaveLength(2)
    for (const { source } of glLog.shaderSources) {
      expect(source).not.toMatch(/[^\n]#(?:if|else|endif|define)/)
    }

    const meta: EvaBinaryMeta = {
      format: 'yyeva',
      version: 1,
      videoSize: { width: 1000, height: 500 },
      displaySize: { width: 500, height: 500 },
      fps: 30,
      hasAudio: false,
      isEffect: true,
      isHevc: false,
      rgbFrame: [0, 0, 500, 500],
      alphaFrame: [500, 0, 500, 500],
      effects: [],
      effectsByTag: new Map(),
      frames: new Map(),
    }
    renderer.bind(video as unknown as HTMLVideoElement, meta)

    const slotA = createMockDrawable(100, 100)
    const slotB = createMockDrawable(80, 40)
    const overlaysV1: EvaOverlayQuad[] = [
      { drawable: slotA, renderFrame: [50, 50, 100, 100], outputFrame: [500, 0, 100, 100], version: 1 },
      { drawable: slotB, renderFrame: [200, 100, 80, 40], outputFrame: [600, 0, 80, 40], version: 1 },
    ]

    // Frame 1: uploads both slots once + blends with (ONE, ONE_MINUS_SRC_ALPHA)
    expect(renderer.render({ overlays: overlaysV1 })).toBe(true)
    expect(glLog.texImage2DCalls.filter(c => c.source === slotA)).toHaveLength(1)
    expect(glLog.texImage2DCalls.filter(c => c.source === slotB)).toHaveLength(1)
    expect(glLog.blendEnabledCalls).toContain(0x0be2) // gl.BLEND
    expect(glLog.blendFuncCalls).toContainEqual([1, 0x0303]) // ONE, ONE_MINUS_SRC_ALPHA
    expect(glLog.pixelStoreCalls.some(c => c.param === true || c.param === 1)).toBe(false)
    // Bug 1 fix: slotUv (1) & maskUv (2) vertex attrib arrays disabled after draw() so Program 1 never sees dangling attribs
    expect(glLog.enabledVertexAttribs.has(1)).toBe(false)
    expect(glLog.enabledVertexAttribs.has(2)).toBe(false)
    expect(glLog.disabledVertexAttribCalls).toContain(1)
    expect(glLog.disabledVertexAttribCalls).toContain(2)

    // Verify quad NDC + mask UV coordinates for slotA ([50, 50, 100, 100] on 500x500 display; mask [500, 0, 100, 100] on 1000x500 video)
    const snapA = glLog.bufferSubDataSnapshots[0]
    expect(snapA[0]).toBeCloseTo(-0.8) // x0 = (50/500)*2 - 1
    expect(snapA[1]).toBeCloseTo(0.4) // yBot = 1 - (150/500)*2
    expect(snapA[4]).toBeCloseTo(0.5) // mu0 = 500/1000
    expect(snapA[5]).toBeCloseTo(0.2) // mvBot = 100/500
    expect(snapA[19]).toBeCloseTo(0.8) // yTop = 1 - (50/500)*2
    expect(snapA[22]).toBeCloseTo(0.6) // mu1 = 600/1000
    expect(snapA[23]).toBeCloseTo(0.0) // mvTop = 0/500

    // Frame 2 with same versions: 0 slot uploads & 0 Float32Array allocations in overlayPass!
    const OrigFloat32Array = globalThis.Float32Array
    let overlayAllocs = 0
    // Disable snapshot copying in mock for alloc assertion by checking via proxy exclusion
    glLog.bufferSubDataSnapshots.length = 0
    const origSubData = (canvas as unknown as { __glLog: GlCallLog }).__glLog
    void origSubData
    const slotAUploadsBefore = glLog.texImage2DCalls.filter(c => c.source === slotA).length
    const slotASubBefore = glLog.texSubImage2DCalls.filter(c => c.source === slotA).length
    expect(renderer.render({ overlays: overlaysV1 })).toBe(true)
    expect(glLog.texImage2DCalls.filter(c => c.source === slotA)).toHaveLength(slotAUploadsBefore)
    expect(glLog.texSubImage2DCalls.filter(c => c.source === slotA)).toHaveLength(slotASubBefore)
    expect(glLog.getParameterCalls).toBe(0)

    // Bump slotA version to 2 (same size) -> triggers 1 texSubImage2D (not texImage2D)
    const overlaysV2: EvaOverlayQuad[] = [
      { drawable: slotA, renderFrame: [50, 50, 100, 100], outputFrame: [500, 0, 100, 100], version: 2 },
    ]
    expect(renderer.render({ overlays: overlaysV2 })).toBe(true)
    expect(glLog.texImage2DCalls.filter(c => c.source === slotA)).toHaveLength(1)
    expect(glLog.texSubImage2DCalls.filter(c => c.source === slotA)).toHaveLength(1)

    // Verify 0 Float32Array allocations inside overlayPass when bufferSubData doesn't clone
    const bareCanvas = createMockCanvas()
    const bareRenderer = createWebGLRenderer(bareCanvas as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'none',
    })
    attachOverlayPass(bareRenderer, gl => {
      // Replace mock's test snapshot copy with noop so we only measure production code allocations
      gl.bufferSubData = () => {}
      return createOverlayPass(gl)
    })
    bareRenderer.bind(video as unknown as HTMLVideoElement, meta)
    bareRenderer.render({ overlays: overlaysV1 })
    vi.stubGlobal(
      'Float32Array',
      new Proxy(OrigFloat32Array, {
        construct(target, args) {
          overlayAllocs += 1
          return Reflect.construct(target, args)
        },
      })
    )
    bareRenderer.render({ overlays: overlaysV1 })
    expect(overlayAllocs).toBe(0)

    // Destroy cleans up all textures (video + 2 slots), both buffers, both programs, all 4 shaders
    await renderer.destroy()
    expect(glLog.deletedTextures).toHaveLength(3)
    expect(glLog.deletedBuffers).toHaveLength(2)
    expect(glLog.deletedPrograms).toHaveLength(2)
    expect(glLog.deletedShaders).toHaveLength(4)
  })

  it('deletes stale slot textures on bind(nextVideo) and pruneTextures() without leaking GPU textures', async () => {
    const canvas = createMockCanvas()
    const video1 = createMockVideo({ width: 1000, height: 500 })
    const video2 = createMockVideo({ width: 1000, height: 500 })
    const renderer = createWebGLRenderer(canvas as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'none',
    })
    const glLog = canvas.__glLog!
    let passHandle: ReturnType<typeof createOverlayPass> = null
    attachOverlayPass(renderer, gl => {
      passHandle = createOverlayPass(gl)
      return passHandle
    })

    const slotA = createMockDrawable(64, 64)
    const slotB = createMockDrawable(64, 64)
    renderer.bind(video1 as unknown as HTMLVideoElement)
    renderer.render({
      overlays: [
        { drawable: slotA, renderFrame: [0, 0, 64, 64], outputFrame: [500, 0, 64, 64], version: 1 },
        { drawable: slotB, renderFrame: [64, 0, 64, 64], outputFrame: [564, 0, 64, 64], version: 1 },
      ],
    })
    expect(glLog.createdTextures).toHaveLength(3) // 1 video + 2 slots
    expect(glLog.deletedTextures).toHaveLength(0)

    // pruneTextures keeps slotA cached and deletes slotB immediately
    passHandle!.pruneTextures(new Set([slotA]))
    expect(glLog.deletedTextures).toHaveLength(1)
    const slotAUploadsBefore = glLog.texImage2DCalls.filter(c => c.source === slotA).length
    renderer.render({
      overlays: [{ drawable: slotA, renderFrame: [0, 0, 64, 64], outputFrame: [500, 0, 64, 64], version: 1 }],
    })
    expect(glLog.texImage2DCalls.filter(c => c.source === slotA)).toHaveLength(slotAUploadsBefore)

    // bind(video2) calls clearTextures() to delete remaining slotA GPU texture (video texture stays alive)
    renderer.bind(video2 as unknown as HTMLVideoElement)
    expect(glLog.deletedTextures).toHaveLength(2)

    await renderer.destroy()
    expect(glLog.deletedTextures).toHaveLength(3)
  })

  it('skips 0x0, incomplete, and broken HTMLImageElement drawables without creating or uploading textures', async () => {
    const canvas = createMockCanvas()
    const video = createMockVideo({ width: 1000, height: 500 })
    const renderer = createWebGLRenderer(canvas as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'none',
    })
    attachOverlayPass(renderer, createOverlayPass)
    renderer.bind(video as unknown as HTMLVideoElement)
    const glLog = canvas.__glLog!

    const zeroCanvas = createMockDrawable(0, 0)
    const loadingImg = { width: 100, height: 100, naturalWidth: 100, naturalHeight: 100, complete: false } as unknown as EvaDrawable
    const brokenImg = { width: 100, height: 100, naturalWidth: 0, naturalHeight: 0, complete: true } as unknown as EvaDrawable
    const readyImg = { width: 64, height: 64, naturalWidth: 64, naturalHeight: 64, complete: true } as unknown as EvaDrawable

    expect(
      renderer.render({
        overlays: [
          { drawable: zeroCanvas, renderFrame: [0, 0, 50, 50], outputFrame: [500, 0, 50, 50], version: 1 },
          { drawable: loadingImg, renderFrame: [0, 0, 50, 50], outputFrame: [500, 0, 50, 50], version: 1 },
          { drawable: brokenImg, renderFrame: [0, 0, 50, 50], outputFrame: [500, 0, 50, 50], version: 1 },
          { drawable: readyImg, renderFrame: [0, 0, 64, 64], outputFrame: [500, 0, 64, 64], version: 1 },
        ],
      })
    ).toBe(true)

    // Only video (1) + readyImg (1) textures created; 0 uploads for zero/loading/broken drawables
    expect(glLog.createdTextures).toHaveLength(2)
    expect(glLog.texImage2DCalls.filter(c => c.source === zeroCanvas)).toHaveLength(0)
    expect(glLog.texImage2DCalls.filter(c => c.source === loadingImg)).toHaveLength(0)
    expect(glLog.texImage2DCalls.filter(c => c.source === brokenImg)).toHaveLength(0)
    expect(glLog.texImage2DCalls.filter(c => c.source === readyImg)).toHaveLength(1)

    await renderer.destroy()
  })
})

// ---------------------------------------------------------------------------
// 4. `createCanvas2DRenderer` Compositing, Overlays, and Cleanup
// ---------------------------------------------------------------------------

describe('createCanvas2DRenderer', () => {
  it('composites premultiplied and straight RGB+Alpha using max 2 canvases and supports overlays with mask alpha', async () => {
    const canvas = createMockCanvas({ allowWebGL: false, allow2D: true })
    // 8x4 dual-channel video: left 4x4 = RGB, right 4x4 = Alpha
    const video = createMockVideo({ width: 8, height: 4 })
    // Left half RGB = (100, 50, 20, 255) premultiplied at 50% alpha (a = 128)
    fillRectPixels(video.__surface, 0, 0, 4, 4, [100, 50, 20, 255])
    // Right half Alpha: top half a=128, bottom half a=0
    fillRectPixels(video.__surface, 4, 0, 4, 2, [128, 128, 128, 255])
    fillRectPixels(video.__surface, 4, 2, 4, 2, [0, 0, 0, 255])

    const renderer = createCanvas2DRenderer(canvas as unknown as HTMLCanvasElement)
    expect(renderer.backend).toBe('canvas2d')
    // Strictly 2 canvases max: display + 1 scratch, both using willReadFrequently: true
    expect(canvas.__scratchCanvases).toHaveLength(1)
    expect(canvas.__getContextCalls.at(-1)).toEqual({ type: '2d', attrs: { willReadFrequently: true } })
    expect(canvas.__scratchCanvases[0].__getContextCalls.at(-1)).toEqual({
      type: '2d',
      attrs: { willReadFrequently: true },
    })

    renderer.bind(video as unknown as HTMLVideoElement)
    expect(renderer.render()).toBe(true)
    expect(canvas.width).toBe(4)
    expect(canvas.height).toBe(4)

    // Premultiplied mode un-premultiplies (100 * 255 / 128 = 199, 50 * 255 / 128 = 100, 20 * 255 / 128 = 40, a = 128)
    expect(readPixel(canvas.__surface, 1, 0)).toEqual([199, 100, 40, 128])
    // Zero-alpha region is strictly transparent black (eliminates H.264 noise)
    expect(readPixel(canvas.__surface, 1, 3)).toEqual([0, 0, 0, 0])

    // Straight mode keeps RGB verbatim and writes alpha directly
    renderer.configure({ alphaMode: 'straight' })
    expect(renderer.render()).toBe(true)
    expect(readPixel(canvas.__surface, 1, 0)).toEqual([100, 50, 20, 128])

    // Overlay compositing with mask alpha from outputFrame:
    // Put solid green drawable (0, 255, 0, 255) over bottom-left [0, 2, 2, 2] masked by [4, 0, 2, 2] (mask=128)
    const slot = createMockDrawable(2, 2, [0, 255, 0, 255])
    expect(
      renderer.render({
        overlays: [{ drawable: slot, renderFrame: [0, 2, 2, 2], outputFrame: [4, 0, 2, 2], version: 1 }],
      })
    ).toBe(true)
    expect(readPixel(canvas.__surface, 0, 2)).toEqual([0, 255, 0, 128])

    // presentLastFrame redraws without reading from video
    const videoReadsBefore = canvas.__scratchCanvases[0].__ctx2dLog!.drawImageCalls.filter(
      c => c.source === video
    ).length
    expect(renderer.presentLastFrame()).toBe(true)
    const videoReadsAfter = canvas.__scratchCanvases[0].__ctx2dLog!.drawImageCalls.filter(
      c => c.source === video
    ).length
    expect(videoReadsAfter).toBe(videoReadsBefore)

    // Destroy resets both display and scratch canvas dimensions to 0 and leaves <video> untouched
    await renderer.destroy()
    expect(canvas.width).toBe(0)
    expect(canvas.height).toBe(0)
    expect(canvas.__scratchCanvases[0].width).toBe(0)
    expect(canvas.__scratchCanvases[0].height).toBe(0)
    expect(video.pause).not.toHaveBeenCalled()
    expect(video.removeAttribute).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 5. `createAutoRenderer` Fallback (Init Fail & 2x Context Lost)
// ---------------------------------------------------------------------------

describe('createAutoRenderer', () => {
  it('falls back to Canvas2D on WebGL init failure and invokes onFallback("init-failed")', () => {
    const canvas = createMockCanvas({ allowWebGL: false, allow2D: true })
    const onFallback = vi.fn()
    const renderer = createAutoRenderer(canvas as unknown as HTMLCanvasElement, { onFallback })

    expect(renderer.backend).toBe('canvas2d')
    expect(onFallback).toHaveBeenCalledWith('init-failed')
  })

  it('throws EvaError("RENDERER_UNAVAILABLE") when WebGL fails and fallbackToCanvas2D is false', () => {
    const canvas = createMockCanvas({ allowWebGL: false, allow2D: true })
    expect(() =>
      createAutoRenderer(canvas as unknown as HTMLCanvasElement, { fallbackToCanvas2D: false })
    ).toThrow(EvaError)
  })

  it('falls back to Canvas2D after 2x webglcontextlost within window and preserves bound video', async () => {
    const canvas = createMockCanvas({ allowWebGL: true, allow2D: true })
    const video = createMockVideo({ width: 8, height: 4 })
    fillRectPixels(video.__surface, 0, 0, 4, 4, [200, 100, 50, 255])
    fillRectPixels(video.__surface, 4, 0, 4, 4, [255, 255, 255, 255])

    const onFallback = vi.fn()
    const onContextLost = vi.fn()
    const renderer = createAutoRenderer(canvas as unknown as HTMLCanvasElement, {
      maxContextLosses: 2,
      contextLossWindowMs: 5_000,
      gpuFlushStrategy: 'none',
      onFallback,
      onContextLost,
    })
    renderer.bind(video as unknown as HTMLVideoElement)
    expect(renderer.backend).toBe('webgl')
    expect(renderer.render()).toBe(true)

    // 1st context loss: still WebGL, awaiting restore
    canvas.dispatchEvent(createMockEvent('webglcontextlost'))
    expect(renderer.backend).toBe('webgl')
    expect(renderer.isContextLost).toBe(true)
    expect(onFallback).not.toHaveBeenCalled()

    // Restore then 2nd context loss within window -> triggers fallback to Canvas2D
    canvas.dispatchEvent(createMockEvent('webglcontextrestored'))
    expect(renderer.isContextLost).toBe(false)
    const glLogBeforeFallback = canvas.__glLog!

    // Track exact order: WebGL clear/delete must happen BEFORE Canvas2D bind sets final canvas size
    const events: string[] = []
    const origClear = glLogBeforeFallback.clearCalls
    const origWidthDesc = Object.getOwnPropertyDescriptor(canvas, 'width')!
    Object.defineProperty(canvas, 'width', {
      configurable: true,
      get: origWidthDesc.get,
      set(v: number) {
        events.push(`canvas.width=${v}(glCleared=${glLogBeforeFallback.clearCalls > origClear})`)
        origWidthDesc.set!.call(this, v)
      },
    })

    canvas.dispatchEvent(createMockEvent('webglcontextlost'))
    Object.defineProperty(canvas, 'width', origWidthDesc)

    expect(renderer.backend).toBe('canvas2d')
    expect(renderer.isContextLost).toBe(false)
    expect(onContextLost).toHaveBeenCalledTimes(2)
    expect(onFallback).toHaveBeenCalledWith('context-lost')
    // WebGL disposed before Canvas2D bound; canvas dimensions preserved cleanly for 2D
    expect(glLogBeforeFallback.deletedPrograms).toEqual(glLogBeforeFallback.createdPrograms)
    expect(events.every(e => !e.includes('glCleared=false'))).toBe(true)
    expect(canvas.width).toBe(4)
    expect(canvas.height).toBe(4)

    // Fallback Canvas2D is already bound to video and renders valid pixels immediately
    expect(renderer.render()).toBe(true)
    expect(readPixel(canvas.__surface, 0, 0)).toEqual([200, 100, 50, 255])

    await renderer.destroy()
    expect(canvas.width).toBe(0)
    expect(canvas.height).toBe(0)
    expect(video.pause).not.toHaveBeenCalled()
  })

  it('does not fall back when context losses fall outside contextLossWindowMs and forwards attachOverlayPass', async () => {
    let now = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    const canvas = createMockCanvas({ allowWebGL: true, allow2D: true })
    const onFallback = vi.fn()
    const renderer = createAutoRenderer(canvas as unknown as HTMLCanvasElement, {
      maxContextLosses: 2,
      contextLossWindowMs: 2_000,
      gpuFlushStrategy: 'none',
      onFallback,
    })

    expect(attachOverlayPass(renderer, createOverlayPass)).toBe(true)
    expect(canvas.__glLog!.createdPrograms).toHaveLength(2)

    canvas.dispatchEvent(createMockEvent('webglcontextlost'))
    canvas.dispatchEvent(createMockEvent('webglcontextrestored'))
    now += 5_000 // Outside 2_000ms window
    canvas.dispatchEvent(createMockEvent('webglcontextlost'))

    expect(renderer.backend).toBe('webgl')
    expect(onFallback).not.toHaveBeenCalled()

    // Re-attaches overlayPass on restore
    canvas.dispatchEvent(createMockEvent('webglcontextrestored'))
    expect(canvas.__glLog!.createdPrograms).toHaveLength(2)

    await renderer.destroy()
  })
})

describe('glKernel reusable primitives & extended edge cases', () => {
  it('supports EvaStage primitives (createGlKernel, createSeededTexture, uploadVideoTexture, drawStatic, destroyGlKernel)', async () => {
    const canvas = createMockCanvas()
    const kernel = createGlKernel(canvas as unknown as HTMLCanvasElement)!
    expect(kernel).not.toBeNull()
    const glLog = canvas.__glLog!

    const extraTex = createSeededTexture(kernel.gl)!
    expect(extraTex).not.toBeNull()
    const extraState = { texture: extraTex, width: 0, height: 0, hasFrame: false }
    const video = createMockVideo({ width: 320, height: 180 })

    expect(uploadVideoTexture(kernel.gl, extraState, video as unknown as HTMLVideoElement, 0)).toBe(true)
    expect(extraState.hasFrame).toBe(true)
    expect(uploadVideoTexture(kernel.gl, extraState, video as unknown as HTMLVideoElement, 0)).toBe(true)
    expect(glLog.texSubImage2DCalls).toHaveLength(1)

    kernel.drawStatic(extraTex, 0.1, 0.2, 0.9, 0.8)
    expect(glLog.uniform1fCalls.at(-1)).toEqual({ name: 'u_static', value: 1 })
    expect(glLog.uniform4fCalls.filter(c => c.name === 'u_rgb').at(-1)?.values).toEqual([0.1, 0.2, 0.9, 0.8])

    await destroyGlKernel(kernel, { extraTextures: [extraTex] })
    expect(glLog.deletedTextures).toHaveLength(2)
    expect(glLog.deletedBuffers).toHaveLength(1)
    expect(glLog.deletedPrograms).toHaveLength(1)
    expect(glLog.deletedShaders).toHaveLength(2)
    expect(canvas.width).toBe(0)
    expect(canvas.height).toBe(0)
  })

  it('reuses single WebGL context across bind(video2), re-uploads resized overlay slot, and handles Canvas2D alphaDirection=left + half-res meta + seeking guard', async () => {
    const canvas = createMockCanvas()
    const video1 = createMockVideo({ width: 640, height: 360 })
    const video2 = createMockVideo({ width: 640, height: 360 })
    const renderer = createWebGLRenderer(canvas as unknown as HTMLCanvasElement, { gpuFlushStrategy: 'none' })
    attachOverlayPass(renderer, createOverlayPass)

    renderer.bind(video1 as unknown as HTMLVideoElement)
    expect(renderer.render()).toBe(true)

    // Switch source on the exact same WebGL context (0 new contexts)
    renderer.bind(video2 as unknown as HTMLVideoElement)
    expect(canvas.__getContextCalls).toHaveLength(1)
    expect(renderer.presentLastFrame()).toBe(false)
    expect(renderer.render()).toBe(true)
    // Same dimensions as video1 -> steady-state texSubImage2D reused!
    expect(canvas.__glLog!.texSubImage2DCalls.some(c => c.source === video2)).toBe(true)

    // Overlay slot size change on version bump triggers texImage2D (not texSubImage2D)
    const slot = createMockDrawable(40, 40)
    renderer.render({ overlays: [{ drawable: slot, renderFrame: [0, 0, 40, 40], outputFrame: [320, 0, 40, 40], version: 1 }] })
    slot.width = 80
    slot.height = 80
    renderer.render({ overlays: [{ drawable: slot, renderFrame: [0, 0, 80, 80], outputFrame: [320, 0, 80, 80], version: 2 }] })
    expect(canvas.__glLog!.texImage2DCalls.filter(c => c.source === slot)).toHaveLength(2)
    await renderer.destroy()

    // Canvas2D: alphaDirection='left', half-res alphaFrame meta, syncIntrinsicSize=false, seeking guard
    const c2d = createMockCanvas({ allowWebGL: false, allow2D: true, width: 4, height: 4 })
    const v2d = createMockVideo({ width: 8, height: 4, readyState: 1 })
    fillRectPixels(v2d.__surface, 4, 0, 4, 4, [60, 120, 180, 255]) // right = RGB
    fillRectPixels(v2d.__surface, 0, 0, 2, 2, [255, 255, 255, 255]) // top-left 2x2 = half-res alpha=255
    const r2d = createCanvas2DRenderer(c2d as unknown as HTMLCanvasElement, {
      alphaDirection: 'left',
      alphaMode: 'straight',
      syncIntrinsicSize: false,
    })
    const meta: EvaBinaryMeta = {
      format: 'yyeva',
      version: 1,
      videoSize: { width: 8, height: 4 },
      displaySize: { width: 4, height: 4 },
      fps: 30,
      hasAudio: false,
      isEffect: false,
      isHevc: false,
      rgbFrame: [4, 0, 4, 4],
      alphaFrame: [0, 0, 2, 2],
      effects: [],
      effectsByTag: new Map(),
      frames: new Map(),
    }
    r2d.bind(v2d as unknown as HTMLVideoElement, meta)
    expect(r2d.render()).toBe(false) // readyState < 2 guard

    v2d.readyState = 4
    expect(r2d.render()).toBe(true)
    expect(readPixel(c2d.__surface, 2, 2)).toEqual([60, 120, 180, 255])

    // Seeking retains previous frame without re-reading video
    v2d.seeking = true
    expect(r2d.render()).toBe(true)
    r2d.clear()
    expect(r2d.presentLastFrame()).toBe(false)
    await r2d.destroy()
  })

  it('hides canvas before calling ext.loseContext() to prevent Chromium sad-face flash, and preserves visibility on alreadyLost/null-ext/Canvas2D fallback', async () => {
    // (a) Normal WebGL destroy sets canvas.style.visibility = 'hidden' synchronously BEFORE ext.loseContext()
    let observedInCallback: string | undefined
    const canvasA = createMockCanvas({
      onLoseContext() {
        observedInCallback = canvasA.style.visibility
      },
    })
    canvasA.style.visibility = 'visible'
    const rendererA = createWebGLRenderer(canvasA as unknown as HTMLCanvasElement, {
      gpuFlushStrategy: 'none',
    })
    await rendererA.destroy()
    expect(canvasA.__glLog!.loseContextCalls).toBe(1)
    expect(observedInCallback).toBe('hidden')
    expect(canvasA.__glLog!.visibilityAtLoseContext).toEqual(['hidden'])
    expect(canvasA.style.visibility).toBe('hidden')

    // (b1) destroyGlKernel with alreadyLost: true MUST NOT touch canvas.style.visibility
    const canvasB = createMockCanvas()
    canvasB.style.visibility = 'visible'
    const kernelB = createGlKernel(canvasB as unknown as HTMLCanvasElement)!
    await destroyGlKernel(kernelB, { alreadyLost: true, resetCanvasSize: false })
    expect(canvasB.__glLog!.loseContextCalls).toBe(0)
    expect(canvasB.style.visibility).toBe('visible')

    // (b2) destroyGlKernel when WEBGL_lose_context extension is null MUST NOT touch canvas.style.visibility
    const canvasNoExt = createMockCanvas({ hasLoseContextExt: false })
    canvasNoExt.style.visibility = 'visible'
    const kernelNoExt = createGlKernel(canvasNoExt as unknown as HTMLCanvasElement)!
    await destroyGlKernel(kernelNoExt)
    expect(canvasNoExt.__glLog!.loseContextCalls).toBe(0)
    expect(canvasNoExt.style.visibility).toBe('visible')

    // (b3) createAutoRenderer 2x context-lost fallback (disposeWebGLForFallback -> alreadyLost: true) MUST NOT hide Canvas2D canvas
    const canvasFallback = createMockCanvas({ allowWebGL: true, allow2D: true })
    canvasFallback.style.visibility = 'visible'
    const autoRenderer = createAutoRenderer(canvasFallback as unknown as HTMLCanvasElement, {
      maxContextLosses: 2,
      contextLossWindowMs: 5_000,
      gpuFlushStrategy: 'none',
    })
    canvasFallback.dispatchEvent(createMockEvent('webglcontextlost'))
    canvasFallback.dispatchEvent(createMockEvent('webglcontextrestored'))
    canvasFallback.dispatchEvent(createMockEvent('webglcontextlost'))
    expect(autoRenderer.backend).toBe('canvas2d')
    expect(canvasFallback.style.visibility).toBe('visible')
    await autoRenderer.destroy()
  })
})
