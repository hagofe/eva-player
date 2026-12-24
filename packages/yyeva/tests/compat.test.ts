import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { wechatPolyfill, yyEva } from '../src/compat'

interface MockDomElement {
  tagName: string
  style: Record<string, string>
  dataset: Record<string, string>
  attributes: Map<string, string>
  parentNode: MockDomElement | null
  children: MockDomElement[]
  width?: number
  height?: number
  removed: boolean
  setAttribute(name: string, value: string): void
  getAttribute(name: string): string | null
  removeAttribute(name: string): void
  appendChild(child: MockDomElement): MockDomElement
  remove(): void
}

function createDomElement(tagName: string): MockDomElement {
  return {
    tagName: tagName.toUpperCase(),
    style: {},
    dataset: {},
    attributes: new Map(),
    parentNode: null,
    children: [],
    removed: false,
    setAttribute(name, value) {
      this.attributes.set(name, value)
    },
    getAttribute(name) {
      return this.attributes.get(name) ?? null
    },
    removeAttribute(name) {
      this.attributes.delete(name)
    },
    appendChild(child) {
      child.parentNode = this
      child.removed = false
      this.children.push(child)
      return child
    },
    remove() {
      this.removed = true
      if (this.parentNode) {
        const idx = this.parentNode.children.indexOf(this)
        if (idx >= 0) this.parentNode.children.splice(idx, 1)
        this.parentNode = null
      }
    },
  }
}

function setupWechatDom(userAgent: string) {
  const body = createDomElement('body')
  const docListeners = new Map<string, Set<() => void>>()
  const createdVideos: MockDomElement[] = []
  const win: Record<string, unknown> = {}

  const mockDocument = {
    body,
    getElementById(id: string) {
      return body.children.find(c => c.getAttribute('id') === id) ?? null
    },
    createElement(tag: string) {
      const el = createDomElement(tag)
      if (tag === 'video') createdVideos.push(el)
      return el
    },
    addEventListener(type: string, cb: () => void) {
      let set = docListeners.get(type)
      if (!set) {
        set = new Set()
        docListeners.set(type, set)
      }
      set.add(cb)
    },
    removeEventListener(type: string, cb: () => void) {
      docListeners.get(type)?.delete(cb)
    },
  }

  vi.stubGlobal('navigator', { userAgent })
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', mockDocument)

  return {
    body,
    win,
    createdVideos,
    docListeners,
    fireWeixinReady() {
      for (const cb of [...(docListeners.get('WeixinJSBridgeReady') ?? [])]) cb()
    },
  }
}

describe('@hagoss/eva-player/compat — wechatPolyfill', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    wechatPolyfill.ready = false
  })

  afterEach(() => {
    wechatPolyfill.ready = false
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('fast-resolves true on non-WeChat browsers without listeners or timers', async () => {
    const dom = setupWechatDom('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/120.0.0.0')
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')

    const result = await wechatPolyfill.wxReady()
    expect(result).toBe(true)
    expect(dom.docListeners.get('WeixinJSBridgeReady')?.size ?? 0).toBe(0)
    expect(setIntervalSpy).not.toHaveBeenCalled()

    // initVideoIDPosition is also a no-op outside WeChat iOS
    wechatPolyfill.initVideoIDPosition(['v1', 'v2'])
    expect(dom.createdVideos).toHaveLength(0)
  })

  it('waits for WeixinJSBridgeReady on WeChat iOS without setInterval and cleans up listeners', async () => {
    const dom = setupWechatDom(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 MicroMessenger/8.0.40'
    )
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval')

    let settled = false
    const readyPromise = wechatPolyfill.wxReady().then(val => {
      settled = true
      return val
    })

    await Promise.resolve()
    expect(settled).toBe(false)
    expect(setIntervalSpy).not.toHaveBeenCalled()
    expect(dom.docListeners.get('WeixinJSBridgeReady')?.size).toBe(1)

    dom.fireWeixinReady()
    const val = await readyPromise
    expect(val).toBe(true)
    expect(wechatPolyfill.ready).toBe(true)
    expect(dom.win.yyeva_wx_is_ready).toBe(true)
    expect(dom.docListeners.get('WeixinJSBridgeReady')?.size ?? 0).toBe(0)
  })

  it('resolves pending wxReady() immediately when wechatPolyfill.ready is set to true', async () => {
    const dom = setupWechatDom(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) MicroMessenger/8.0.40'
    )
    const readyPromise = wechatPolyfill.wxReady()
    expect(dom.docListeners.get('WeixinJSBridgeReady')?.size).toBe(1)

    wechatPolyfill.ready = true
    await expect(readyPromise).resolves.toBe(true)
    expect(dom.docListeners.get('WeixinJSBridgeReady')?.size ?? 0).toBe(0)
  })

  it('resolves wxReady() after bounded timeout if WeixinJSBridgeReady was missed', async () => {
    const dom = setupWechatDom(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) MicroMessenger/8.0.40'
    )
    const readyPromise = wechatPolyfill.wxReady()
    vi.advanceTimersByTime(5000)
    await expect(readyPromise).resolves.toBe(true)
    expect(dom.docListeners.get('WeixinJSBridgeReady')?.size ?? 0).toBe(0)
  })

  it('initVideoIDPosition creates hidden video placeholders with X5 hints on WeChat iOS', () => {
    const dom = setupWechatDom(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 16_0 like Mac OS X) MicroMessenger/8.0.40'
    )
    wechatPolyfill.initVideoIDPosition(['pet-1', 'pet-2'])
    expect(dom.createdVideos).toHaveLength(0)

    dom.fireWeixinReady()
    expect(wechatPolyfill.ready).toBe(true)
    expect(dom.createdVideos).toHaveLength(2)
    expect(dom.createdVideos[0].getAttribute('id')).toBe('pet-1')
    expect(dom.createdVideos[0].style.visibility).toBe('hidden')
    expect(dom.createdVideos[0].getAttribute('x5-playsinline')).toBe('true')
    expect(dom.createdVideos[1].getAttribute('id')).toBe('pet-2')
  })

  it('exports yyEva function', () => {
    expect(typeof yyEva).toBe('function')
  })
})

// ---------------------------------------------------------------------------
// End-to-End Compat Harness (real createEvaPlayer + observable WebGL1/Video)
// ---------------------------------------------------------------------------

interface CompatVideoMock extends MockDomElement {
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
  duration: number
  currentTime: number
  error: MediaError | null
  listeners: Map<string, Set<(e?: unknown) => void>>
  vfcCallbacks: Map<number, (now: number, meta: { mediaTime: number }) => void>
  play(): Promise<void>
  pause(): void
  load(): void
  addEventListener(type: string, cb: (e?: unknown) => void): void
  removeEventListener(type: string, cb: (e?: unknown) => void): void
  dispatchEvent(type: string): void
  requestVideoFrameCallback(cb: (now: number, meta: { mediaTime: number }) => void): number
  cancelVideoFrameCallback(id: number): void
  emitFrame(mediaTime?: number): void
}

interface CompatGlLog {
  contextTypes: string[]
  lastRgbUv: [number, number, number, number] | null
  lastAlphaUv: [number, number, number, number] | null
  drawCalls: number
  clearCalls: number
}

function setupCompatPlayerEnv(userAgent = 'Mozilla/5.0 Chrome/120.0.0.0') {
  const body = createDomElement('body')
  const docListeners = new Map<string, Set<() => void>>()
  const win: Record<string, unknown> = {}
  const videos: CompatVideoMock[] = []
  const canvases: Array<MockDomElement & { width: number; height: number }> = []
  const textDraws: Array<{ text: string; font: string; fillStyle: string }> = []
  const glLog: CompatGlLog = {
    contextTypes: [],
    lastRgbUv: null,
    lastAlphaUv: null,
    drawCalls: 0,
    clearCalls: 0,
  }
  let nextId = 1

  function createCompatGl(canvas: MockDomElement & { dispatchEvent?: (t: string) => void }) {
    const uniformNames = new WeakMap<object, string>()
    return {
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
      COLOR_BUFFER_BIT: 0x4000,
      createShader: () => ({ id: nextId++ }),
      shaderSource() {},
      compileShader() {},
      getShaderParameter: () => true,
      deleteShader() {},
      createProgram: () => ({ id: nextId++ }),
      attachShader() {},
      linkProgram() {},
      getProgramParameter: () => true,
      useProgram() {},
      deleteProgram() {},
      createBuffer: () => ({ id: nextId++ }),
      bindBuffer() {},
      bufferData() {},
      deleteBuffer() {},
      createTexture: () => ({ id: nextId++ }),
      activeTexture() {},
      bindTexture() {},
      texParameteri() {},
      deleteTexture() {},
      pixelStorei() {},
      texImage2D() {},
      texSubImage2D() {},
      getAttribLocation: () => 0,
      enableVertexAttribArray() {},
      vertexAttribPointer() {},
      getUniformLocation(_p: object, name: string) {
        const loc = { id: nextId++, name }
        uniformNames.set(loc, name)
        return loc
      },
      uniform1i() {},
      uniform1f() {},
      uniform4f(loc: object | null, a: number, b: number, c: number, d: number) {
        const name = loc ? uniformNames.get(loc) : ''
        if (name === 'u_rgb') glLog.lastRgbUv = [a, b, c, d]
        if (name === 'u_alpha') glLog.lastAlphaUv = [a, b, c, d]
      },
      viewport() {},
      enable() {},
      disable() {},
      blendFunc() {},
      clearColor() {},
      clear() {
        glLog.clearCalls += 1
      },
      drawArrays() {
        glLog.drawCalls += 1
      },
      isContextLost: () => false,
      getExtension(name: string) {
        if (name === 'WEBGL_lose_context') {
          return {
            loseContext() {
              canvas.dispatchEvent?.('webglcontextlost')
            },
          }
        }
        return null
      },
    }
  }

  function createCompatVideo(): CompatVideoMock {
    const base = createDomElement('video')
    const listeners = new Map<string, Set<(e?: unknown) => void>>()
    const vfcCallbacks = new Map<number, (now: number, meta: { mediaTime: number }) => void>()
    let nextVfc = 1
    let currentTimeVal = 0

    const video: CompatVideoMock = {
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
      duration: 1,
      get currentTime() {
        return currentTimeVal
      },
      set currentTime(val: number) {
        currentTimeVal = val
        this.seeking = false
        queueMicrotask(() => this.dispatchEvent('seeked'))
      },
      error: null,
      listeners,
      vfcCallbacks,
      addEventListener(type, cb) {
        let set = listeners.get(type)
        if (!set) {
          set = new Set()
          listeners.set(type, set)
        }
        set.add(cb)
      },
      removeEventListener(type, cb) {
        listeners.get(type)?.delete(cb)
      },
      dispatchEvent(type) {
        for (const cb of [...(listeners.get(type) ?? [])]) cb({ type })
      },
      play() {
        this.paused = false
        return Promise.resolve()
      },
      pause() {
        this.paused = true
      },
      load() {
        if (!this.src) return
        this.readyState = 4
        this.videoWidth = 400
        this.videoHeight = 200
        this.duration = 1
        queueMicrotask(() => {
          this.dispatchEvent('loadedmetadata')
          this.dispatchEvent('loadeddata')
        })
      },
      requestVideoFrameCallback(cb) {
        const id = nextVfc++
        vfcCallbacks.set(id, cb)
        return id
      },
      cancelVideoFrameCallback(id) {
        vfcCallbacks.delete(id)
      },
      emitFrame(mediaTime = currentTimeVal) {
        currentTimeVal = mediaTime
        const pending = [...vfcCallbacks.entries()]
        vfcCallbacks.clear()
        for (const [, cb] of pending) cb(performance.now(), { mediaTime })
      },
    }
    videos.push(video)
    return video
  }

  const mockDocument = {
    body,
    createElement(tag: string) {
      if (tag === 'video') return createCompatVideo()
      if (tag === 'canvas') {
        const base = createDomElement('canvas')
        const listeners = new Map<string, Set<() => void>>()
        const canvas = {
          ...base,
          width: 0,
          height: 0,
          ownerDocument: mockDocument,
          addEventListener(type: string, cb: () => void) {
            let set = listeners.get(type)
            if (!set) {
              set = new Set()
              listeners.set(type, set)
            }
            set.add(cb)
          },
          removeEventListener(type: string, cb: () => void) {
            listeners.get(type)?.delete(cb)
          },
          dispatchEvent(type: string) {
            for (const cb of [...(listeners.get(type) ?? [])]) cb()
          },
          getContext(type: string) {
            glLog.contextTypes.push(type)
            if (type === 'webgl') return createCompatGl(canvas)
            if (type === '2d') {
              const ctx2d = {
                font: '',
                fillStyle: '',
                textAlign: 'center',
                textBaseline: 'middle',
                clearRect() {},
                drawImage() {},
                measureText(t: string) {
                  return { width: t.length * 8 }
                },
                fillText(text: string) {
                  textDraws.push({ text, font: this.font, fillStyle: this.fillStyle })
                },
              }
              return ctx2d
            }
            return null
          },
        }
        canvases.push(canvas)
        return canvas
      }
      return createDomElement(tag)
    },
    addEventListener(type: string, cb: () => void) {
      let set = docListeners.get(type)
      if (!set) {
        set = new Set()
        docListeners.set(type, set)
      }
      set.add(cb)
    },
    removeEventListener(type: string, cb: () => void) {
      docListeners.get(type)?.delete(cb)
    },
  }

  vi.stubGlobal('navigator', { userAgent })
  vi.stubGlobal('window', win)
  vi.stubGlobal('document', mockDocument)

  const container = createDomElement('div')
  return { container, videos, canvases, glLog, textDraws }
}

describe('@hagoss/eva-player/compat — yyEva', () => {
  beforeEach(() => {
    wechatPolyfill.ready = false
  })

  afterEach(() => {
    wechatPolyfill.ready = false
    vi.unstubAllGlobals()
  })

  it('defaults alphaDirection to left, maps renderType: webgpu to WebGL1, sets mute default true, and removes canvas on destroy', async () => {
    const env = setupCompatPlayerEnv()
    const handle = await yyEva({
      container: env.container as unknown as HTMLElement,
      videoUrl: 'https://cdn.example/legacy.mp4',
      renderType: 'webgpu',
      // Legacy no-op flags ignored cleanly
      ...({ useFrameCache: true, useOfsRender: true } as Record<string, unknown>),
    })

    expect(env.container.children).toHaveLength(1)
    expect(env.glLog.contextTypes).toContain('webgl')
    expect(env.glLog.contextTypes).not.toContain('webgpu')
    expect(env.videos[0].muted).toBe(true)

    env.videos[0].emitFrame(0.1)
    expect(env.glLog.drawCalls).toBeGreaterThan(0)
    // Legacy default alphaDirection: 'left' => RGB on right [0.5..1], Alpha on left [0..0.5]
    expect(env.glLog.lastRgbUv).toEqual([0.5, 0, 1, 1])
    expect(env.glLog.lastAlphaUv).toEqual([0, 0, 0.5, 1])

    await handle.destroy()
    await handle.destroy()
    expect(env.container.children).toHaveLength(0)
  })

  it('maps all legacy mode values to CSS object-fit and applies Quark Android URL shim', async () => {
    const modePairs = [
      ['AspectFill', 'cover'],
      ['cover', 'cover'],
      ['vertical', 'cover'],
      ['AspectFit', 'contain'],
      ['contain', 'contain'],
      ['horizontal', 'contain'],
      ['Fill', 'fill'],
    ] as const

    for (const [legacyMode, expectedFit] of modePairs) {
      const env = setupCompatPlayerEnv()
      const handle = await yyEva({
        container: env.container as unknown as HTMLElement,
        videoUrl: 'https://cdn.example/m.mp4',
        mode: legacyMode,
        mute: false,
      })
      expect(env.canvases[0].style.objectFit).toBe(expectedFit)
      expect(env.videos[0].muted).toBe(false)
      await handle.destroy()
      vi.unstubAllGlobals()
    }

    // Quark + Android URL cache-busting shim isolated in compat
    const quarkEnv = setupCompatPlayerEnv(
      'Mozilla/5.0 (Linux; Android 12) AppleWebKit/537.36 Quark/6.0 Mobile Safari/537.36'
    )
    const qHandle = await yyEva({
      container: quarkEnv.container as unknown as HTMLElement,
      videoUrl: 'https://cdn.example/quark.mp4',
    })
    expect(quarkEnv.videos[0].src).toMatch(/^https:\/\/cdn\.example\/quark\.mp4\?_quark_\d+$/)
    await qHandle.destroy()
  })

  it('supports endPause, mutable onStart/onEnd/onError callbacks, onLoopCount, seek(sec), and stop(resetToStart)', async () => {
    const env = setupCompatPlayerEnv()
    const initialStart = vi.fn()
    const replacedStart = vi.fn()
    const initialEnd = vi.fn()
    const replacedEnd = vi.fn()
    const replacedError = vi.fn()
    const loopCountSpy = vi.fn()

    const handle = await yyEva({
      container: env.container as unknown as HTMLElement,
      videoUrl: 'https://cdn.example/once.mp4',
      loop: 2,
      autoplay: false,
      endPause: false,
      onStart: initialStart,
      onEnd: initialEnd,
      onLoopCount: loopCountSpy,
    })

    // Reassign mutable callbacks AFTER yyEva() resolves (matches slack-plus v1 / ho-use v0.7 callers)
    handle.onStart = replacedStart
    handle.onEnd = replacedEnd
    handle.onError = replacedError

    // Not auto-played because autoplay: false
    expect(env.videos[0].paused).toBe(true)

    // seek(timeSec) converts seconds -> ms
    handle.seek(0.5)
    await Promise.resolve()
    expect(env.videos[0].currentTime).toBe(0.5)

    // start() plays (async play() Promise resolves before rVFC pump starts) and emits first frame -> replacedStart
    handle.start()
    await Promise.resolve()
    await Promise.resolve()
    env.videos[0].emitFrame(0.05)
    expect(replacedStart).toHaveBeenCalledTimes(1)
    expect(initialStart).not.toHaveBeenCalled()

    // First cycle end -> loop count 1
    env.videos[0].dispatchEvent('ended')
    expect(loopCountSpy).toHaveBeenCalledWith({ count: 1 })
    expect(replacedEnd).not.toHaveBeenCalled()

    // Second cycle end -> endPause: false => clears canvas and invokes replacedEnd
    const clearsBefore = env.glLog.clearCalls
    env.videos[0].dispatchEvent('ended')
    await Promise.resolve()
    await Promise.resolve()
    expect(env.glLog.clearCalls).toBeGreaterThan(clearsBefore)
    expect(replacedEnd).toHaveBeenCalledTimes(1)
    expect(initialEnd).not.toHaveBeenCalled()

    // Error event during active playback routes through mutable handle.onError
    handle.start()
    await Promise.resolve()
    await Promise.resolve()
    env.videos[0].error = { code: 3, message: 'decode err' } as MediaError
    env.videos[0].dispatchEvent('error')
    expect(replacedError).toHaveBeenCalledTimes(1)

    // stop(true) resets time to 0
    env.videos[0].currentTime = 0.75
    handle.stop(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(env.videos[0].currentTime).toBe(0)

    await handle.destroy()

    // Verify endPause: true keeps last frame (does NOT clear on end)
    const env2 = setupCompatPlayerEnv()
    const end2 = vi.fn()
    const handle2 = await yyEva({
      container: env2.container as unknown as HTMLElement,
      videoUrl: 'https://cdn.example/hold.mp4',
      loop: false,
      endPause: true,
      onEnd: end2,
    })
    env2.videos[0].emitFrame(0.2)
    const clearsBeforeEnd = env2.glLog.clearCalls
    env2.videos[0].dispatchEvent('ended')
    await Promise.resolve()
    await Promise.resolve()
    expect(end2).toHaveBeenCalledTimes(1)
    expect(env2.glLog.clearCalls).toBe(clearsBeforeEnd)
    await handle2.destroy()
  })

  it('cleans up managed canvas if yyEva load fails or container is missing', async () => {
    await expect(
      yyEva({ container: null as unknown as HTMLElement, videoUrl: 'https://cdn.example/x.mp4' })
    ).rejects.toThrow()

    const env = setupCompatPlayerEnv()
    const onError = vi.fn()
    // Empty videoUrl triggers INVALID_SOURCE during player.load()
    await expect(
      yyEva({
        container: env.container as unknown as HTMLElement,
        videoUrl: '',
        onError,
      })
    ).rejects.toThrow()
    expect(env.container.children).toHaveLength(0)
    expect(onError).toHaveBeenCalledTimes(1)
  })

  it('allows overriding alphaDirection to right and is SSR safe when globals are absent', async () => {
    const env = setupCompatPlayerEnv()
    const handle = await yyEva({
      container: env.container as unknown as HTMLElement,
      videoUrl: 'https://cdn.example/right.mp4',
      alphaDirection: 'right',
    })
    env.videos[0].emitFrame(0.1)
    expect(env.glLog.lastRgbUv).toEqual([0, 0, 0.5, 1])
    expect(env.glLog.lastAlphaUv).toEqual([0.5, 0, 1, 1])
    await handle.destroy()

    // SSR safety: wxReady resolves true cleanly with undefined browser globals
    vi.unstubAllGlobals()
    await expect(wechatPolyfill.wxReady()).resolves.toBe(true)
    expect(() => wechatPolyfill.initVideoIDPosition(['ssr-id'])).not.toThrow()
  })

  it('maps legacy effects text fields (fontColor, fontStyle, top-level defaults) to v3 EvaTextEffect', async () => {
    const env = setupCompatPlayerEnv()
    const vapJson = {
      info: { v: 2, w: 200, h: 200, videoW: 400, videoH: 200, fps: 30, rgbFrame: [200, 0, 200, 200], aFrame: [0, 0, 200, 200] },
      src: [
        { srcId: '1', srcTag: 'nick', srcType: 'txt', w: 200, h: 40 },
        { srcId: '2', srcTag: 'title', srcType: 'txt', w: 200, h: 40 },
      ],
      frame: [],
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => vapJson,
      }))
    )

    const handle = await yyEva({
      container: env.container as unknown as HTMLElement,
      videoUrl: 'https://cdn.example/vap.mp4',
      dataUrl: 'https://cdn.example/vap.json',
      effects: {
        fontColor: '#ffaa00',
        fontStyle: '600 22px Microsoft YaHei',
        title: 'TopTitle',
        nick: {
          text: 'Alice',
          fontColor: '#00ff88',
          fontStyle: 'bold 28px PingFang SC',
        },
      },
    })

    const nickDraw = env.textDraws.find(d => d.text === 'Alice')
    const titleDraw = env.textDraws.find(d => d.text === 'TopTitle')
    expect(nickDraw).toEqual({
      text: 'Alice',
      fillStyle: '#00ff88',
      font: 'bold 28px PingFang SC',
    })
    expect(titleDraw).toEqual({
      text: 'TopTitle',
      fillStyle: '#ffaa00',
      font: '600 22px Microsoft YaHei',
    })

    await handle.destroy()
  })
})
