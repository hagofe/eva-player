import {type WebGL1StageLayer, createAnimStage} from '@hagoss/anim-stage'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {type EvaStageSlotSnapshot, createEvaStage, registerEvaToStage} from '../src/stage'

function target(left = 20, top = 30, width = 80, height = 80) {
  const rect = {left, top, width, height}
  const element = {getBoundingClientRect: () => ({...rect})} as HTMLElement
  return {element, rect}
}

function videoElement() {
  let frame: (() => void) | undefined
  return {
    style: {},
    paused: true,
    readyState: 0,
    videoWidth: 400,
    videoHeight: 200,
    currentTime: 0,
    seeking: false,
    error: null as MediaError | null,
    onerror: null as (() => void) | null,
    play: vi.fn(function (this: {paused: boolean}) {
      this.paused = false
      return Promise.resolve()
    }),
    pause: vi.fn(function (this: {paused: boolean}) {
      this.paused = true
    }),
    setAttribute: vi.fn(),
    load: vi.fn(),
    removeAttribute: vi.fn(),
    remove: vi.fn(),
    requestVideoFrameCallback: vi.fn((cb: () => void) => {
      frame = cb
      return 1
    }),
    cancelVideoFrameCallback: vi.fn(),
    decode() {
      this.readyState = 4
      this.currentTime += 0.1
      frame?.()
    },
  }
}

function setup({frameCallbacks = true} = {}) {
  const frames = new Map<number, FrameRequestCallback>()
  let next = 0
  let time = 0
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    frames.set(++next, cb)
    return next
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id))
  function tick() {
    time += 16
    const pending = [...frames.values()]
    frames.clear()
    for (const cb of pending) cb(time)
  }

  const enabledVertexAttribs = new Set<number>()
  const caps = new Set<number>()
  let activeTexture = -1
  let blend: number[] = []
  function state() {
    return {
      attributes: [...enabledVertexAttribs],
      blend: caps.has(0x0be2),
      scissor: caps.has(0x0c11),
      blendFunc: blend,
      activeTexture,
    }
  }
  const canvas = Object.assign(new EventTarget(), {
    tagName: 'CANVAS',
    style: {},
    setAttribute: vi.fn(),
    getContext: () => gl,
    getBoundingClientRect: () => ({left: 10, top: 20, width: 400, height: 300}),
  })
  let lost = false
  const loseContext = vi.fn(() => {
    lost = true
    canvas.dispatchEvent(new Event('webglcontextlost', {cancelable: true}))
  })
  function restoreContext() {
    lost = false
    canvas.dispatchEvent(new Event('webglcontextrestored'))
  }
  let id = 0
  const allocate = () => ({id: ++id})
  const gl = {
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    FLOAT: 0x1406,
    TRIANGLE_STRIP: 5,
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    RGBA: 0x1908,
    UNSIGNED_BYTE: 0x1401,
    BLEND: 0x0be2,
    SCISSOR_TEST: 0x0c11,
    ONE: 1,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    createShader: vi.fn(allocate),
    shaderSource: vi.fn(),
    compileShader: vi.fn(),
    getShaderParameter: vi.fn(() => true),
    createProgram: vi.fn(allocate),
    attachShader: vi.fn(),
    linkProgram: vi.fn(),
    getProgramParameter: vi.fn(() => true),
    useProgram: vi.fn(),
    createBuffer: vi.fn(allocate),
    bindBuffer: vi.fn(),
    bufferData: vi.fn(),
    createTexture: vi.fn(allocate),
    bindTexture: vi.fn(() => activeTexture),
    texParameteri: vi.fn(),
    texImage2D: vi.fn(),
    texSubImage2D: vi.fn(),
    getAttribLocation: vi.fn(() => 2),
    enableVertexAttribArray: vi.fn((i: number) => enabledVertexAttribs.add(i)),
    disableVertexAttribArray: vi.fn((i: number) => enabledVertexAttribs.delete(i)),
    vertexAttribPointer: vi.fn(),
    getUniformLocation: vi.fn((program: object, name: string) => ({program, name})),
    uniform1i: vi.fn(),
    uniform1f: vi.fn(),
    uniform4f: vi.fn(),
    getParameter: vi.fn(),
    pixelStorei: vi.fn(),
    enable: vi.fn((cap: number) => caps.add(cap)),
    disable: vi.fn((cap: number) => caps.delete(cap)),
    blendFunc: vi.fn((a: number, b: number) => {
      blend = [a, b]
    }),
    activeTexture: vi.fn((unit: number) => {
      activeTexture = unit
    }),
    viewport: vi.fn(),
    scissor: vi.fn(),
    clearColor: vi.fn(),
    clear: vi.fn(),
    drawArrays: vi.fn(state),
    deleteShader: vi.fn(),
    deleteProgram: vi.fn(),
    deleteBuffer: vi.fn(),
    deleteTexture: vi.fn(),
    isContextLost: () => lost,
    getExtension: (name: string) => (name === 'WEBGL_lose_context' ? {loseContext, restoreContext} : null),
  }

  const host = {
    children: [] as unknown[],
    getBoundingClientRect: canvas.getBoundingClientRect,
    appendChild(child: {parentNode: unknown}) {
      child.parentNode = this
      this.children.push(child)
    },
    removeChild(child: unknown) {
      this.children.splice(this.children.indexOf(child), 1)
    },
  }
  const videos: ReturnType<typeof videoElement>[] = []
  const images: MockImage[] = []
  class MockImage {
    complete = false
    naturalWidth = 80
    naturalHeight = 40
    onload: (() => void) | null = null
    onerror: (() => void) | null = null
    removeAttribute = vi.fn()
    constructor() {
      images.push(this)
    }
    ready() {
      this.complete = true
      this.onload?.()
    }
  }
  vi.stubGlobal('Image', MockImage)
  vi.stubGlobal('IntersectionObserver', undefined)
  vi.stubGlobal('window', Object.assign(new EventTarget(), {innerWidth: 800, innerHeight: 600}))
  vi.stubGlobal(
    'document',
    Object.assign(new EventTarget(), {
      hidden: false,
      body: {appendChild: vi.fn()},
      createElement(tag: string) {
        if (tag === 'canvas') return canvas
        const video = videoElement()
        if (!frameCallbacks) Object.assign(video, {requestVideoFrameCallback: undefined})
        videos.push(video)
        return video
      },
    }),
  )
  return {
    host: host as unknown as HTMLElement,
    canvas: canvas as unknown as HTMLCanvasElement,
    videos,
    images,
    gl,
    state,
    tick,
    loseContext,
    restoreContext,
  }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('registerEvaToStage', () => {
  it('shares one decoder, texture, program and quad across resolved URLs until the final unregister', async () => {
    const {host, canvas, videos, gl, tick} = setup()
    const stage = createAnimStage(host)
    const a = registerEvaToStage(stage, {
      target: target().element,
      src: 'pet.mp4',
      transformUrl: src => '/cdn/' + src,
    })
    const b = registerEvaToStage(stage, {target: target(120).element, src: '/cdn/pet.mp4'})
    expect(stage.glCanvas).toBe(canvas)
    expect(host.children).toHaveLength(1)
    expect(videos).toHaveLength(1)
    expect(document.body.appendChild).toHaveBeenCalledWith(videos[0])
    expect(videos[0]).toMatchObject({src: '/cdn/pet.mp4', preload: 'auto', crossOrigin: 'anonymous'})
    expect(videos[0].play).toHaveBeenCalledTimes(1)
    expect(gl.createTexture).toHaveBeenCalledTimes(1)
    // StageCore owns the static quad. EVA owns the second program and buffer.
    expect(gl.createProgram).toHaveBeenCalledTimes(2)
    expect(gl.createBuffer).toHaveBeenCalledTimes(2)
    const program = gl.createProgram.mock.results[1].value
    expect(
      gl.getUniformLocation.mock.calls
        .filter(([p]) => p === program)
        .map(([, name]) => name)
        .sort(),
    ).toEqual(['u_alpha', 'u_premultiplied', 'u_rgb', 'u_video'])
    videos[0].decode()
    tick()
    expect(gl.texImage2D.mock.calls.filter(args => args[5] === videos[0])).toHaveLength(1)
    expect(gl.drawArrays).toHaveBeenCalledTimes(2)
    videos[0].decode()
    tick()
    expect(gl.texSubImage2D).toHaveBeenCalledTimes(1)
    expect(gl.drawArrays).toHaveBeenCalledTimes(4)

    a.unregister()
    a.unregister()
    expect(stage.getStats().layers).toBe(1)
    expect(videos[0].remove).not.toHaveBeenCalled()
    expect(gl.deleteTexture).not.toHaveBeenCalled()
    expect(gl.deleteProgram).not.toHaveBeenCalled()
    expect(gl.deleteBuffer).not.toHaveBeenCalled()
    b.unregister()
    expect(gl.deleteTexture).toHaveBeenCalledExactlyOnceWith(gl.createTexture.mock.results[0].value)
    expect(gl.deleteProgram).toHaveBeenCalledExactlyOnceWith(program)
    expect(gl.deleteBuffer).toHaveBeenCalledExactlyOnceWith(gl.createBuffer.mock.results[1].value)
    expect(gl.deleteShader).toHaveBeenCalledTimes(2)
    expect(videos[0].cancelVideoFrameCallback).toHaveBeenCalledOnce()
    expect(videos[0].remove).toHaveBeenCalledOnce()
    await stage.destroy()
    expect(host.children).toHaveLength(0)
    expect(gl.deleteProgram).toHaveBeenCalledTimes(2)
  })

  it('isolates EVA video and static draws from interleaved three-attribute layers on the same surface', async () => {
    const {host, gl, videos, images, state, tick} = setup()
    const stage = createAnimStage(host)
    const register = vi.spyOn(stage, 'register')
    const entries: ReturnType<typeof state>[] = []
    const external: WebGL1StageLayer = {
      kind: 'webgl1',
      target: target().element,
      attribLocations: [0, 1, 2],
      renderWebGL(ctx) {
        entries.push(state())
        for (const loc of [0, 1, 2]) ctx.gl.enableVertexAttribArray(loc)
      },
    }
    registerEvaToStage(stage, {target: target().element, src: 'a', zOrder: 0})
    const other = stage.register({...external, zOrder: 1})
    registerEvaToStage(stage, {target: target().element, src: 'b', zOrder: 2, fallback: {src: 'b.png'}})
    stage.register({...external, zOrder: 3})
    expect((register.mock.calls[0][0] as WebGL1StageLayer).attribLocations).toEqual([2])
    const locations = gl.getUniformLocation.mock.calls.length
    videos[0].decode()
    images[0].ready()
    const clean = {attributes: [], blend: true, scissor: true, blendFunc: [1, 0x0303], activeTexture: 0x84c0}
    tick()
    expect(entries).toEqual([clean, clean])
    expect(state()).toEqual(clean)
    expect(gl.drawArrays.mock.results.map(call => call.value)).toEqual([
      {...clean, attributes: [2]},
      {...clean, attributes: [2]},
    ])
    expect(gl.clear).toHaveBeenCalledOnce()
    expect(gl.viewport).toHaveBeenCalledTimes(4)
    expect(gl.scissor).toHaveBeenCalledTimes(4)
    const imagesBefore = gl.texImage2D.mock.calls.length
    other.invalidate()
    tick()
    expect(gl.clear).toHaveBeenCalledTimes(2)
    expect(gl.drawArrays).toHaveBeenCalledTimes(4)
    expect(gl.texImage2D).toHaveBeenCalledTimes(imagesBefore)
    expect(gl.texSubImage2D).not.toHaveBeenCalled()
    expect(entries).toEqual([clean, clean, clean, clean])
    expect(state()).toEqual(clean)
    expect(gl.pixelStorei).toHaveBeenCalledWith(gl.UNPACK_FLIP_Y_WEBGL, false)
    expect(gl.pixelStorei).toHaveBeenCalledWith(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false)
    for (const [key, value] of gl.pixelStorei.mock.calls) {
      if (key === gl.UNPACK_FLIP_Y_WEBGL || key === gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL) expect(value).toBe(false)
    }
    for (const [unit] of gl.activeTexture.mock.calls) expect(unit).toBe(gl.TEXTURE0)
    for (const args of gl.blendFunc.mock.calls) expect(args).toEqual([gl.ONE, gl.ONE_MINUS_SRC_ALPHA])
    expect(gl.disable.mock.calls).toEqual([[gl.SCISSOR_TEST], [gl.SCISSOR_TEST]])
    expect(gl.getParameter).not.toHaveBeenCalled()
    expect(gl.getAttribLocation).toHaveBeenCalledTimes(2)
    expect(gl.getUniformLocation).toHaveBeenCalledTimes(locations)
    expect(gl.uniform1i).toHaveBeenCalledTimes(2)
    await stage.destroy()
  })

  it('binds fallback and cached video textures on unit zero even if another unit is active at layer entry', async () => {
    const {host, gl, images, videos, tick} = setup()
    const stage = createAnimStage(host)
    const register = vi.spyOn(stage, 'register')
    registerEvaToStage(stage, {target: target().element, src: 'a', fallback: {src: 'a.png'}})
    const layer = register.mock.calls[0][0] as WebGL1StageLayer
    const render = layer.renderWebGL
    layer.renderWebGL = ctx => {
      ctx.gl.activeTexture(gl.TEXTURE0 + 1)
      return render(ctx)
    }
    gl.bindTexture.mockClear()
    images[0].ready()
    tick()
    videos[0].decode()
    tick()
    stage.invalidate()
    tick()
    expect(gl.drawArrays).toHaveBeenCalledTimes(3)
    expect(gl.texSubImage2D).not.toHaveBeenCalled()
    expect(new Set(gl.bindTexture.mock.results.map(call => call.value))).toEqual(new Set([gl.TEXTURE0]))
    await stage.destroy()
  })

  it('skips unchanged frames and only uploads new decoded frames, including after a resize', async () => {
    const {host, gl, videos, tick} = setup()
    const stage = createAnimStage(host)
    const register = vi.spyOn(stage, 'register')
    const handle = registerEvaToStage(stage, {target: target().element, src: 'a'})
    const invalidate = vi.spyOn(register.mock.results[0].value, 'invalidate')
    const video = videos[0]
    video.decode()
    tick()
    const skips = stage.getStats().skippedFrames
    vi.clearAllMocks()
    tick()
    tick()
    expect(stage.getStats().skippedFrames).toBe(skips + 2)
    expect(gl.clear).not.toHaveBeenCalled()
    expect(gl.drawArrays).not.toHaveBeenCalled()
    expect(gl.texImage2D).not.toHaveBeenCalled()
    expect(gl.texSubImage2D).not.toHaveBeenCalled()
    expect(gl.pixelStorei).not.toHaveBeenCalled()

    video.decode()
    tick()
    expect(gl.clear).toHaveBeenCalledOnce()
    expect(gl.drawArrays).toHaveBeenCalledOnce()
    expect(gl.texSubImage2D).toHaveBeenCalledOnce()
    expect(gl.texImage2D).not.toHaveBeenCalled()
    handle.update({alphaMode: 'straight'})
    expect(invalidate).toHaveBeenCalledOnce()
    tick()
    expect(gl.drawArrays).toHaveBeenCalledTimes(2)
    expect(gl.uniform1f).toHaveBeenLastCalledWith(expect.objectContaining({name: 'u_premultiplied'}), 0)
    expect(gl.texSubImage2D).toHaveBeenCalledOnce()
    handle.update({alphaMode: 'straight'})
    tick()
    expect(gl.clear).toHaveBeenCalledTimes(2)
    expect(invalidate).toHaveBeenCalledOnce()
    handle.update({alphaDirection: 'left'})
    expect(invalidate).toHaveBeenCalledTimes(2)
    video.videoWidth = 800
    video.decode()
    tick()
    expect(gl.texImage2D).toHaveBeenCalledExactlyOnceWith(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video)
    expect(gl.texSubImage2D).toHaveBeenCalledOnce()
    expect(gl.getParameter).not.toHaveBeenCalled()
    expect(gl.getAttribLocation).not.toHaveBeenCalled()
    expect(gl.getUniformLocation).not.toHaveBeenCalled()
    await stage.destroy()
  })

  it('polls media time without video frame callbacks and waits for seeking to finish before uploading', async () => {
    const {host, videos, gl, tick} = setup({frameCallbacks: false})
    const stage = createAnimStage(host)
    const states: EvaStageSlotSnapshot[] = []
    registerEvaToStage(stage, {src: 'a', target: target().element, onStateChange: s => states.push(s)})
    registerEvaToStage(stage, {src: 'a', target: target(120).element})
    const video = videos[0]
    video.decode()
    tick()
    tick()
    expect(gl.drawArrays).toHaveBeenCalledTimes(2)
    video.seeking = true
    video.currentTime = 0.5
    tick()
    expect(gl.texSubImage2D).not.toHaveBeenCalled()
    video.seeking = false
    tick()
    tick()
    expect(gl.texSubImage2D).toHaveBeenCalledOnce()
    expect(gl.drawArrays).toHaveBeenCalledTimes(4)
    expect(states.at(-1)?.composited).toBe(true)
    await stage.destroy()
  })

  it('tracks independent fallback movement, restores the item box and stops tracking when video takes over', async () => {
    const {host, gl, videos, images, tick} = setup()
    const stage = createAnimStage(host, {dpr: 2})
    const fb = target(1000, 60, 100, 100)
    const register = vi.spyOn(stage, 'register')
    registerEvaToStage(stage, {src: 'a', target: target().element, fallback: {src: 'a.png', target: fb.element}})
    const invalidate = vi.spyOn(register.mock.results[0].value, 'invalidate')
    tick()
    tick()
    expect(gl.drawArrays).not.toHaveBeenCalled()
    images[0].ready()
    expect(invalidate).toHaveBeenCalledOnce()
    tick()
    const skipped = stage.getStats().skippedFrames
    tick()
    expect(stage.getStats().skippedFrames).toBe(skipped + 1)
    expect(gl.createTexture).toHaveBeenCalledOnce()
    fb.rect.left = 50
    tick()
    // Local origin (10,20), DPR 2, 2:1 image contained in a 100px square.
    expect(gl.viewport.mock.calls.slice(-3)).toEqual([
      [20, 420, 160, 160],
      [80, 370, 200, 100],
      [20, 420, 160, 160],
    ])
    expect(gl.scissor.mock.calls.slice(-3)).toEqual(gl.viewport.mock.calls.slice(-3))
    tick()
    expect(gl.drawArrays).toHaveBeenCalledOnce()
    fb.rect.left += 10
    tick()
    expect(gl.viewport.mock.calls.at(-2)).toEqual([100, 370, 200, 100])
    expect(gl.drawArrays).toHaveBeenCalledTimes(2)
    expect(gl.texImage2D.mock.calls.filter(args => args[5] === images[0])).toHaveLength(1)
    fb.rect.left = 1000
    tick()
    expect(gl.drawArrays).toHaveBeenCalledTimes(2)
    videos[0].decode()
    tick()
    expect(gl.drawArrays).toHaveBeenCalledTimes(3)
    fb.rect.left = 50
    tick()
    expect(gl.drawArrays).toHaveBeenCalledTimes(3)
    await stage.destroy()
  })
})

describe('EVA layer lifecycle', () => {
  it('refreshes the texture once on resume without waiting for another decoded frame', async () => {
    const {host, videos, gl, tick} = setup()
    const stage = createAnimStage(host)
    registerEvaToStage(stage, {target: target().element, src: 'a'})
    videos[0].decode()
    tick()
    stage.suspend()
    stage.resume()
    tick()
    tick()
    expect(gl.texSubImage2D).toHaveBeenCalledOnce()
    await stage.destroy()
  })

  it('replays a paused offscreen video and invalidates every target while still loading', async () => {
    const {host, videos, tick} = setup()
    const stage = createAnimStage(host)
    const register = vi.spyOn(stage, 'register')
    const item = {src: 'a', offscreenPolicy: 'pause-decode'} as const
    const handle = registerEvaToStage(stage, {...item, target: target(20, 900).element})
    registerEvaToStage(stage, {...item, target: target(120, 900).element})
    tick()
    expect(videos[0].paused).toBe(true)
    const invalidations = register.mock.results.map(result => vi.spyOn(result.value, 'invalidate'))
    handle.replay()
    expect(videos[0].paused).toBe(false)
    for (const invalidate of invalidations) expect(invalidate).toHaveBeenCalledOnce()
    await stage.destroy()
  })

  it('finishes fallback and context cleanup even when WebGL deletions throw', async () => {
    const {host, images, gl, tick} = setup()
    const stage = createAnimStage(host)
    const register = vi.spyOn(stage, 'register')
    const item = {src: 'a', target: target().element, fallback: {src: 'a.png'}}
    const first = registerEvaToStage(stage, item)
    const second = registerEvaToStage(stage, item)
    const render = vi.spyOn(register.mock.calls[0][0] as WebGL1StageLayer, 'renderWebGL')
    const release = vi.spyOn(register.mock.calls[1][0] as WebGL1StageLayer, 'onContextRelease')
    const lost = () => {
      throw new Error('context lost')
    }
    gl.texImage2D.mockImplementationOnce(lost)
    gl.deleteTexture.mockImplementation(lost)
    gl.deleteBuffer.mockImplementationOnce(lost)
    gl.deleteProgram.mockImplementationOnce(lost)
    for (const image of images) image.ready()
    tick()
    expect(render).toHaveReturnedWith(false)
    first.unregister()
    second.unregister()
    expect(release).toHaveReturned()
    expect(gl.deleteTexture).toHaveBeenCalledTimes(3)
    expect(gl.deleteBuffer).toHaveBeenCalledOnce()
    expect(gl.deleteProgram).toHaveBeenCalledOnce()
    await stage.destroy()
  })

  it('cleans up a failed probe and releases an eagerly initialized canvas with zero targets', async () => {
    const {canvas, videos, gl, loseContext} = setup()
    const removeDocumentListener = vi.spyOn(document, 'removeEventListener')
    const removeWindowListener = vi.spyOn(window, 'removeEventListener')
    vi.spyOn(canvas, 'getContext').mockReturnValueOnce(null)
    expect(() => createEvaStage(canvas)).toThrow('WebGL1 unavailable')
    expect(removeDocumentListener).toHaveBeenCalledWith('visibilitychange', expect.any(Function))
    for (const name of ['pagehide', 'pageshow', 'focus'])
      expect(removeWindowListener).toHaveBeenCalledWith(name, expect.any(Function))

    const stage = createEvaStage(canvas)
    expect(gl.createProgram).toHaveBeenCalledOnce()
    expect(gl.createTexture).not.toHaveBeenCalled()
    expect(videos).toHaveLength(0)
    const destroy = stage.destroy()
    expect(stage.destroy()).toBe(destroy)
    await destroy
    expect(gl.deleteProgram).toHaveBeenCalledOnce()
    expect(loseContext).toHaveBeenCalledOnce()
    expect(canvas.style.visibility).toBe('hidden')
  })

  it('keeps a mixed-policy decoder running until the last skip-upload slot unregisters', async () => {
    const {host, videos, tick} = setup()
    const stage = createAnimStage(host)
    const item = {src: 'a', target: target(20, 900).element}
    registerEvaToStage(stage, {...item, offscreenPolicy: 'pause-decode'})
    const keepDecoding = registerEvaToStage(stage, item)
    tick()
    expect(videos).toHaveLength(1)
    expect(videos[0].paused).toBe(false)
    keepDecoding.unregister()
    expect(videos[0].paused).toBe(true)
    await stage.destroy()
  })

  it('rebuilds shared resources and fallback textures once per context and restarts each video once', async () => {
    const {host, gl, videos, images, tick, loseContext, restoreContext} = setup()
    const stage = createAnimStage(host)
    const snapshots: EvaStageSlotSnapshot[] = []
    registerEvaToStage(stage, {target: target().element, src: 'a'})
    registerEvaToStage(stage, {target: target(120).element, src: 'a'})
    registerEvaToStage(stage, {
      target: target(220).element,
      src: 'b',
      fallback: {src: 'b.png'},
      onStateChange: s => snapshots.push(s),
    })
    videos[0].decode()
    images[0].ready()
    tick()
    expect(gl.createTexture).toHaveBeenCalledTimes(3)
    expect(gl.drawArrays).toHaveBeenCalledTimes(3)
    const first = gl.createTexture.mock.results.map(call => call.value)
    loseContext()
    expect(stage.isContextLost).toBe(true)
    expect(snapshots.at(-1)).toEqual({status: 'error', composited: false, canvasOwnsFallback: false})
    for (const video of videos) expect(video.pause).toHaveBeenCalledOnce()
    tick()
    expect(gl.drawArrays).toHaveBeenCalledTimes(3)
    restoreContext()
    expect(stage.isContextLost).toBe(false)
    expect(gl.createProgram).toHaveBeenCalledTimes(4)
    expect(gl.createBuffer).toHaveBeenCalledTimes(4)
    expect(gl.createTexture).toHaveBeenCalledTimes(5)
    for (const video of videos) expect(video.play).toHaveBeenCalledTimes(2)
    tick()
    expect(gl.createTexture).toHaveBeenCalledTimes(6)
    expect(gl.drawArrays).toHaveBeenCalledTimes(6)
    expect(gl.texImage2D.mock.calls.filter(args => args[5] === videos[0])).toHaveLength(2)
    expect(gl.texImage2D.mock.calls.filter(args => args[5] === images[0])).toHaveLength(2)
    expect(snapshots.at(-1)).toEqual({status: 'loading', composited: true, canvasOwnsFallback: true})
    await stage.destroy()
    expect(gl.deleteTexture).toHaveBeenCalledTimes(3)
    for (const texture of first) expect(gl.deleteTexture).not.toHaveBeenCalledWith(texture)
    expect(gl.deleteProgram).toHaveBeenCalledTimes(2)
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(2)
  })

  it('holds an offscreen decoded frame without IO and defers a suspended restore until resume', async () => {
    const {host, videos, gl, tick, loseContext, restoreContext} = setup()
    const stage = createAnimStage(host)
    const a = target()
    const b = target(120)
    for (const {element} of [a, b])
      registerEvaToStage(stage, {target: element, src: 'a', offscreenPolicy: 'pause-decode'})
    const video = videos[0]
    video.decode()
    tick()
    a.rect.top = 900
    tick()
    expect(video.paused).toBe(false)
    b.rect.top = 900
    video.decode()
    tick()
    expect(video.paused).toBe(true)
    expect(gl.texSubImage2D).not.toHaveBeenCalled()
    b.rect.top = 40
    tick()
    expect(video.play).toHaveBeenCalledTimes(2)
    expect(gl.texSubImage2D).toHaveBeenCalledOnce()
    stage.suspend()
    loseContext()
    restoreContext()
    expect(video.play).toHaveBeenCalledTimes(2)
    stage.resume()
    expect(video.play).toHaveBeenCalledTimes(3)
    tick()
    expect(gl.texImage2D.mock.calls.filter(args => args[5] === video)).toHaveLength(2)
    await stage.destroy()
  })

  it('rolls back an EVA shader failure and permits an immediate retry on the existing surface', async () => {
    const {canvas, gl, videos, images} = setup()
    const stage = createAnimStage(canvas)
    const element = target().element
    stage.register({kind: 'webgl1', target: element, renderWebGL: () => false})
    gl.getShaderParameter.mockReturnValueOnce(false)
    expect(() => registerEvaToStage(stage, {src: 'bad', target: element, fallback: {src: 'fb'}})).toThrow()
    expect(stage.getStats().layers).toBe(1)
    expect(videos[0].remove).toHaveBeenCalledOnce()
    expect(videos[0].cancelVideoFrameCallback).toHaveBeenCalledOnce()
    expect(images[0].removeAttribute).toHaveBeenCalledWith('src')
    expect(images[0].onload).toBeNull()
    expect(images[0].onerror).toBeNull()
    const good = registerEvaToStage(stage, {src: 'bad', target: element})
    expect(videos).toHaveLength(2)
    expect(videos[1].play).toHaveBeenCalledOnce()
    expect(stage.getStats().layers).toBe(2)
    good.unregister()
    expect(gl.deleteProgram).toHaveBeenCalledOnce()
    await stage.destroy()
  })

  it('releases GL objects between Android pre-flush and context loss, then detaches media before post-flush', async () => {
    const {host, videos, images, gl, tick, loseContext} = setup()
    vi.stubGlobal('navigator', {userAgent: 'Android 15'})
    const stage = createAnimStage(host)
    const item = {target: target().element, src: 'a', fallback: {src: 'a.png'}}
    const handle = registerEvaToStage(stage, item)
    const video = videos[0]
    const image = images[0]
    image.ready()
    tick()
    video.decode()
    tick()
    const done = vi.fn()
    const destroy = stage.destroy()
    void destroy.then(done)
    expect(video.pause).toHaveBeenCalledOnce()
    expect(stage.isDisposed).toBe(true)
    handle.unregister()
    const dead = registerEvaToStage(stage, {...item, src: 'after'})
    dead.update({alphaMode: 'straight'})
    dead.replay()
    dead.unregister()
    expect(videos).toHaveLength(1)
    expect(images).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(0)
    for (let i = 0; i < 4; i++) tick()
    await vi.advanceTimersByTimeAsync(31)
    expect(gl.deleteTexture).not.toHaveBeenCalled()
    expect(video.removeAttribute).not.toHaveBeenCalled()
    expect(image.removeAttribute).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(loseContext).toHaveBeenCalledOnce()
    for (const release of [gl.deleteTexture, gl.deleteBuffer, gl.deleteProgram]) {
      expect(release).toHaveBeenCalledTimes(2)
      expect(release.mock.invocationCallOrder[1]).toBeLessThan(loseContext.mock.invocationCallOrder[0])
    }
    expect(video.removeAttribute).toHaveBeenCalledWith('src')
    expect(image.removeAttribute).toHaveBeenCalledWith('src')
    expect(loseContext).toHaveBeenCalledBefore(image.removeAttribute)
    expect(loseContext).toHaveBeenCalledBefore(video.removeAttribute)
    expect(video.removeAttribute).toHaveBeenCalledBefore(video.load)
    expect(video.load).toHaveBeenCalledBefore(video.remove)
    expect(done).not.toHaveBeenCalled()
    for (let i = 0; i < 4; i++) tick()
    await vi.advanceTimersByTimeAsync(32)
    await destroy
    expect(done).toHaveBeenCalledOnce()
    registerEvaToStage(stage, item).unregister()
    expect(videos).toHaveLength(1)
  })

  it('counts composited videos across skips and retries shared media exactly once per manual resume', async () => {
    const {canvas, videos, tick} = setup()
    const stage = createEvaStage(canvas)
    stage.register({src: 'a', target: target().element})
    stage.register({src: 'a', target: target(120).element})
    const video = videos[0]
    video.decode()
    tick()
    tick()
    expect(stage.getStats()).toMatchObject({videos: 1, targets: 2, rendering: 1, playing: 1})
    video.error = {code: 4} as MediaError
    video.onerror?.()
    stage.resumeAll()
    expect(video.play).toHaveBeenCalledTimes(2)
    expect(video.load).toHaveBeenCalledOnce()
    stage.pauseAll()
    stage.pauseAll()
    expect(stage.getStats()).toMatchObject({playing: 0, rendering: 0, fps: 0})
    stage.resumeAll()
    expect(video.play).toHaveBeenCalledTimes(3)
    await stage.destroy()
  })
})
