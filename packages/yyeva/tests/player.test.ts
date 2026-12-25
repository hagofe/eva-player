import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createMemoryCache } from '../src/cache'
import {
  createEvaPlayer,
  EvaError,
  evictEvaCache,
  isEvaError,
  isHevcSupported,
  preloadEva,
} from '../src/index'
import { createIndexedDbStorage } from '../src/storageIdb'
import type { EvaPlayOutcome, EvaStorageAdapter } from '../src/types'
import { releaseManagedVideo } from '../src/video/driver'

const FIXTURE_FH264 = resolve(import.meta.dirname, '../../../projects/es5-demo/public/fh-264.mp4')
const FIXTURE_NOMUSIC = resolve(import.meta.dirname, '../../../projects/es5-demo/public/no-music.mp4')

function readFixtureBytes(path: string): Uint8Array<ArrayBuffer> {
  const buf = readFileSync(path)
  const out = new Uint8Array(buf.byteLength)
  out.set(buf)
  return out
}

afterEach(() => {
  evictEvaCache()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('VideoDriver primitives (releaseManagedVideo & isHevcSupported)', () => {
  it('releaseManagedVideo unconditionally cancels rVFC, pauses, removes src, loads, and removes DOM node even when videoID/id is set', () => {
    const order: string[] = []
    const video = {
      id: 'legacy-shared-id',
      dataset: { videoId: 'keep-me' },
      pause: vi.fn(() => order.push('pause')),
      removeAttribute: vi.fn((attr: string) => order.push(`removeAttribute:${attr}`)),
      load: vi.fn(() => order.push('load')),
      remove: vi.fn(() => order.push('remove')),
      cancelVideoFrameCallback: vi.fn(() => order.push('cancelVFC')),
    } as unknown as HTMLVideoElement

    // Safe no-op on null
    expect(() => releaseManagedVideo(null)).not.toThrow()

    releaseManagedVideo(video)
    expect(video.pause).toHaveBeenCalledTimes(1)
    expect(video.removeAttribute).toHaveBeenCalledWith('src')
    expect(video.load).toHaveBeenCalledTimes(1)
    expect(video.remove).toHaveBeenCalledTimes(1)
    expect(order).toEqual(['pause', 'removeAttribute:src', 'load', 'remove'])
  })

  it('isHevcSupported is SSR-safe (returns false without document)', () => {
    // In Node environment without document, returns false without throwing
    expect(isHevcSupported()).toBe(false)
  })
})

describe('EvaAssetCache, preloadEva, evictEvaCache & storageIdb', () => {
  it('preloadEva mode="http" warms HTTP cache without parsing meta or caching in memory, and never rejects on failure', async () => {
    const fetchMock = vi.fn(async () => new Response(new Uint8Array([1, 2, 3, 4]), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    const okRes = await preloadEva('https://cdn.example.com/a.mp4')
    expect(okRes).toEqual({ ok: true, meta: null })
    expect(fetchMock).toHaveBeenCalledTimes(1)

    fetchMock.mockResolvedValueOnce(new Response(null, { status: 404 }))
    const errRes = await preloadEva('https://cdn.example.com/missing.mp4', { mode: 'http' })
    expect(errRes.ok).toBe(false)
    if (!errRes.ok) expect(errRes.error.code).toBe('LOAD_FAILED')
  })

  it('preloadEva mode="memory" dedupes in-flight fetches, parses meta lazily, caches in LRU, never caches failures, and supports evictEvaCache', async () => {
    const fhBytes = readFixtureBytes(FIXTURE_FH264)
    let fetchCount = 0
    const fetchMock = vi.fn(async (url: string) => {
      fetchCount += 1
      if (url.includes('fail')) throw new Error('network down')
      return new Response(fhBytes.slice(), { status: 200 })
    })
    vi.stubGlobal('fetch', fetchMock)

    // Concurrent in-flight dedupe
    const [r1, r2] = await Promise.all([
      preloadEva('https://cdn.example.com/fh.mp4', { mode: 'memory' }),
      preloadEva('https://cdn.example.com/fh.mp4', { mode: 'memory' }),
    ])
    expect(fetchCount).toBe(1)
    expect(r1.ok).toBe(true)
    expect(r2.ok).toBe(true)
    if (r1.ok) {
      expect(r1.meta).not.toBeNull()
      expect(r1.meta!.hasEffects).toBe(true)
      expect(r1.meta!.effectKeys.length).toBeGreaterThan(0)
    }

    // Cached hit does not re-fetch
    const r3 = await preloadEva('https://cdn.example.com/fh.mp4', { mode: 'memory' })
    expect(fetchCount).toBe(1)
    expect(r3.ok).toBe(true)

    // Evicting forces re-fetch
    evictEvaCache('https://cdn.example.com/fh.mp4')
    const r4 = await preloadEva('https://cdn.example.com/fh.mp4', { mode: 'memory' })
    expect(fetchCount).toBe(2)
    expect(r4.ok).toBe(true)

    // Never caches failures
    const f1 = await preloadEva('https://cdn.example.com/fail.mp4', { mode: 'memory' })
    const f2 = await preloadEva('https://cdn.example.com/fail.mp4', { mode: 'memory' })
    expect(f1.ok).toBe(false)
    expect(f2.ok).toBe(false)
    expect(fetchCount).toBe(4)
  })

  it('createMemoryCache enforces bounded LRU eviction and refcounted objectURL revocation + storage adapter seam', async () => {
    const revoked: string[] = []
    let urlSeq = 0
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => `blob:eva-${++urlSeq}`),
      revokeObjectURL: vi.fn((u: string) => revoked.push(u)),
    })

    const backing = new Map<string, ArrayBuffer | Blob>()
    const storage: EvaStorageAdapter = {
      get: vi.fn(async k => backing.get(k) ?? null),
      set: vi.fn(async (k, v) => { backing.set(k, v) }),
      delete: vi.fn(async k => { backing.delete(k) }),
    }

    const cache = createMemoryCache({ maxEntries: 2, maxBytes: 1024 })
    const b1 = new Uint8Array(200).buffer
    const b2 = new Uint8Array(200).buffer
    const b3 = new Uint8Array(200).buffer
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === 'u1') return new Response(b1.slice(0))
      if (url === 'u2') return new Response(b2.slice(0))
      return new Response(b3.slice(0))
    }))

    const lease1 = await cache.acquire('u1', { parseMeta: false, storage })
    expect(lease1.objectUrl).toBe('blob:eva-1')
    expect(storage.set).toHaveBeenCalledTimes(1)

    const lease2 = await cache.acquire('u2', { parseMeta: false, storage })
    lease2.release() // idle

    // Adding u3 exceeds maxEntries=2; u1 is pinned (refCount=1), so u2 (idle) is evicted immediately
    const lease3 = await cache.acquire('u3', { parseMeta: false, storage })
    expect(revoked).toContain('blob:eva-2')
    expect(revoked).not.toContain('blob:eva-1')

    // Evicting u1 while pinned defers revokeObjectURL until release()
    cache.evict('u1')
    expect(revoked).not.toContain('blob:eva-1')
    lease1.release()
    expect(revoked).toContain('blob:eva-1')
    lease3.release()

    // Reading u1 again hits storage adapter without calling fetch
    const fetchCallsBefore = (globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length
    const lease1Again = await cache.acquire('u1', { parseMeta: false, storage })
    expect((globalThis.fetch as ReturnType<typeof vi.fn>).mock.calls.length).toBe(fetchCallsBefore)
    lease1Again.release()
    cache.evict()
  })

  it('createIndexedDbStorage degrades safely when indexedDB is unavailable and enforces LRU when available', async () => {
    // 1. Safe no-op when indexedDB is unavailable (Node)
    const noopStorage = createIndexedDbStorage()
    expect(await noopStorage.get('k1')).toBeNull()
    await expect(noopStorage.set('k1', new ArrayBuffer(16))).resolves.toBeUndefined()
    await expect(noopStorage.delete('k1')).resolves.toBeUndefined()
    await expect(noopStorage.clear?.()).resolves.toBeUndefined()

    // 2. Functional bounded LRU with mock indexedDB
    const rows = new Map<string, { key: string; value: ArrayBuffer | Blob; bytes: number; accessedAt: number; createdAt: number }>()
    const makeReq = <T>(getter: () => T) => {
      const req: { result?: T; error?: unknown; onsuccess?: () => void; onerror?: () => void } = {}
      queueMicrotask(() => {
        try {
          req.result = getter()
          req.onsuccess?.()
        } catch (e) {
          req.error = e
          req.onerror?.()
        }
      })
      return req
    }
    const mockStore = {
      get: (key: string) => makeReq(() => rows.get(key)),
      put: (record: { key: string; value: ArrayBuffer | Blob; bytes: number; accessedAt: number; createdAt: number }) =>
        makeReq(() => { rows.set(record.key, record); return record.key }),
      delete: (key: string) => makeReq(() => { rows.delete(key) }),
      clear: () => makeReq(() => { rows.clear() }),
      getAll: () => makeReq(() => [...rows.values()]),
    }
    const mockDb = {
      objectStoreNames: { contains: () => true },
      createObjectStore: vi.fn(),
      transaction: () => ({
        objectStore: () => mockStore,
      }),
    }
    vi.stubGlobal('indexedDB', {
      open: () => {
        const req: { result?: unknown; onupgradeneeded?: () => void; onsuccess?: () => void } = {}
        queueMicrotask(() => {
          req.result = mockDb
          req.onupgradeneeded?.()
          req.onsuccess?.()
        })
        return req
      },
    })

    const idb = createIndexedDbStorage({ maxEntries: 2, maxBytes: 100 })
    const nowSpy = vi.spyOn(Date, 'now')
    nowSpy.mockReturnValue(1000)
    await idb.set('a', new ArrayBuffer(40))
    nowSpy.mockReturnValue(2000)
    await idb.set('b', new ArrayBuffer(40))
    // Touch 'a' so 'b' becomes LRU
    nowSpy.mockReturnValue(3000)
    expect((await idb.get('a') as ArrayBuffer | null)?.byteLength).toBe(40)
    nowSpy.mockReturnValue(4000)
    await idb.set('c', new ArrayBuffer(40))

    // 'b' should have been evicted to stay within maxEntries=2 and maxBytes=100
    expect(await idb.get('b')).toBeNull()
    expect((await idb.get('a') as ArrayBuffer | null)?.byteLength).toBe(40)
    expect((await idb.get('c') as ArrayBuffer | null)?.byteLength).toBe(40)

    // Oversized item is skipped safely
    await idb.set('huge', new ArrayBuffer(500))
    expect(await idb.get('huge')).toBeNull()

    // TTL expiration removes stale records
    const idbTtl = createIndexedDbStorage({ maxEntries: 4, maxBytes: 1024, ttlMs: 100 })
    nowSpy.mockReturnValue(10_000)
    await idbTtl.set('exp', new ArrayBuffer(16))
    nowSpy.mockReturnValue(10_050)
    expect((await idbTtl.get('exp') as ArrayBuffer | null)?.byteLength).toBe(16)
    nowSpy.mockReturnValue(10_200)
    expect(await idbTtl.get('exp')).toBeNull()

    await idb.delete('a')
    expect(await idb.get('a')).toBeNull()
    await idb.clear?.()
    expect(await idb.get('c')).toBeNull()
  })
})

describe('effects/runtime (lazy slot preparation & overlay quads)', () => {
  it('renders text slots with O(log N) measureText binary search for cut and zoom without DOM reflow or convertToBlob', async () => {
    const measureCalls: Array<{ text: string; font: string }> = []
    const drawnTexts: Array<{ text: string; font: string; fillStyle: string }> = []

    const makeMockCanvas2d = () => {
      let currentFont = '16px sans-serif'
      let currentFill = '#ffffff'
      const ctx = {
        get font() { return currentFont },
        set font(v: string) { currentFont = v },
        get fillStyle() { return currentFill },
        set fillStyle(v: string) { currentFill = v },
        textAlign: 'center',
        textBaseline: 'middle',
        clearRect: vi.fn(),
        drawImage: vi.fn(),
        measureText: vi.fn((text: string) => {
          measureCalls.push({ text, font: currentFont })
          const m = /(\d+(?:\.\d+)?)px/.exec(currentFont)
          const px = m ? Number(m[1]) : 16
          // Deterministic width: 0.6 * fontSize per char
          return { width: text.length * px * 0.6 }
        }),
        fillText: vi.fn((text: string) => {
          drawnTexts.push({ text, font: currentFont, fillStyle: currentFill })
        }),
      }
      const c = {
        width: 0,
        height: 0,
        getContext: vi.fn(() => ctx),
        convertToBlob: vi.fn(() => { throw new Error('convertToBlob must never be called') }),
      }
      return c
    }

    const bodyAppend = vi.fn(() => { throw new Error('DOM body append/reflow must never happen') })
    vi.stubGlobal('document', {
      createElement: vi.fn((tag: string) => {
        if (tag === 'canvas') return makeMockCanvas2d()
        throw new Error(`Unexpected tag: ${tag}`)
      }),
      body: { appendChild: bodyAppend },
    })

    const { createEffectsSession, parseEvaMeta } = await import('../src/effects/runtime')
    const meta = await parseEvaMeta(readFixtureBytes(FIXTURE_FH264))
    expect(meta).not.toBeNull()

    // Synthetic meta with key7_ text slot + zoom text slot
    const txtCutSlot = {
      id: 1,
      tag: 'key7_ffffff_20',
      type: 'txt' as const,
      width: 100,
      height: 40,
      scaleMode: 'fill' as const,
      fontColor: '#ff0000',
      fontSize: 20,
    }
    const txtZoomSlot = {
      id: 2,
      tag: 'nick',
      type: 'txt' as const,
      width: 100,
      height: 40,
      scaleMode: 'fill' as const,
      fontSize: 24,
    }
    const syntheticMeta = {
      ...meta!,
      effects: [txtCutSlot, txtZoomSlot],
      effectsByTag: new Map([
        [txtCutSlot.tag, txtCutSlot],
        [txtZoomSlot.tag, txtZoomSlot],
      ]),
      frames: new Map([
        [
          0,
          [
            { effectId: 1, renderFrame: [0, 0, 100, 40] as const, outputFrame: [0, 0, 100, 40] as const },
            { effectId: 2, renderFrame: [10, 50, 100, 40] as const, outputFrame: [10, 50, 100, 40] as const },
          ],
        ],
      ]),
    }

    const session = createEffectsSession()
    const longStr = 'A'.repeat(200)
    await session.updateEffects(
      {
        // key7_ prefix matches 'key7_ffffff_20'
        key7_: { text: longStr, overflow: 'cut' },
        nick: { text: 'SuperLongNickname', overflow: 'zoom', fontSize: 24, color: '#00ff00' },
      },
      syntheticMeta
    )

    // Binary search on 200 chars takes ~8-10 measureText calls, plus ~7 for zoom fontSize (far less than 200 linear!)
    expect(measureCalls.length).toBeLessThan(30)
    expect(bodyAppend).not.toHaveBeenCalled()

    // Cut text ends with '...' and fits within width 100 (at 20px => 12px/char => max 8 chars incl '...')
    expect(drawnTexts[0].text.endsWith('...')).toBe(true)
    expect(drawnTexts[0].text.length * 20 * 0.6).toBeLessThanOrEqual(100)
    expect(drawnTexts[0].fillStyle).toBe('#ff0000')

    // Zoom text stays intact and shrunk fontSize fits within width 100
    expect(drawnTexts[1].text).toBe('SuperLongNickname')
    const zoomedPx = Number(/(\d+(?:\.\d+)?)px/.exec(drawnTexts[1].font)![1])
    expect(zoomedPx).toBeLessThan(24)
    expect('SuperLongNickname'.length * zoomedPx * 0.6).toBeLessThanOrEqual(100)
    expect(drawnTexts[1].fillStyle).toBe('#00ff00')

    const quads = session.getOverlays(syntheticMeta, 0)
    expect(quads).toHaveLength(2)
    expect(quads![0].version).toBeGreaterThan(0)

    // Direct Canvas/ImageBitmap passthrough via setSlots increments version
    const rawCanvas = { width: 64, height: 64 } as unknown as HTMLCanvasElement
    const prevVersion = quads![1].version
    session.setSlots({ nick: { source: rawCanvas, scaleMode: 'fill' } }, syntheticMeta)
    const nextQuads = session.getOverlays(syntheticMeta, 0)
    expect(nextQuads).toHaveLength(1)
    expect(nextQuads![0].drawable).toBe(rawCanvas)
    expect(nextQuads![0].version).toBeGreaterThan(prevVersion)
  })
})

// ---------------------------------------------------------------------------
// Harness for createEvaPlayer tests (observable WebGL1, Canvas2D, <video>, rVFC/rAF, ResizeObserver)
// ---------------------------------------------------------------------------

interface MockVideoHandle {
  el: HTMLVideoElement
  srcHistory: string[]
  emit(type: string): void
  advanceFrame(timeSec: number, now?: number): void
  setReady(opts?: { width?: number; height?: number; duration?: number; readyState?: number }): void
  setPlayResult(fn: () => Promise<void>): void
  removedSrc: boolean
  loadCount: number
  removeCount: number
  pauseCount: number
  cancelVfcCount: number
  lastLoopProp: boolean
}

function createPlayerHarness(opts: {
  allowWebGL?: boolean
  allow2D?: boolean
  autoReady?: boolean
  useRVFC?: boolean
  onVideoCreated?: (v: MockVideoHandle) => void
} = {}) {
  const allowWebGL = opts.allowWebGL ?? true
  const allow2D = opts.allow2D ?? true
  const autoReady = opts.autoReady ?? true
  const useRVFC = opts.useRVFC ?? true

  const createdVideos: MockVideoHandle[] = []
  let webglCreateCount = 0
  let canvas2dCreateCount = 0
  let drawArraysCount = 0
  let putImageDataCount = 0
  let glClearCount = 0
  let c2dClearCount = 0
  let glDeletedPrograms = 0
  let overlayDraws = 0

  const rafQueue = new Map<number, FrameRequestCallback>()
  let rafSeq = 0
  vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
    const id = ++rafSeq
    rafQueue.set(id, cb)
    return id
  })
  vi.stubGlobal('cancelAnimationFrame', (id: number) => {
    rafQueue.delete(id)
  })

  const resizeObservers: Array<{ trigger(): void; disconnected: boolean }> = []
  vi.stubGlobal(
    'ResizeObserver',
    class MockResizeObserver {
      cb: () => void
      disconnected = false
      constructor(cb: () => void) {
        this.cb = cb
        resizeObservers.push({
          trigger: () => { if (!this.disconnected) this.cb() },
          get disconnected() { return this.disconnected },
          set disconnected(v: boolean) { this.disconnected = v },
        })
      }
      observe() {}
      unobserve() {}
      disconnect() { this.disconnected = true }
    }
  )

  const canvasListeners = new Map<string, Set<(e: Event) => void>>()

  function makeMockWebGL() {
    let nextId = 1
    let currentProgram: { id: number } | null = null
    let programCount = 0
    return {
      VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30, COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82,
      ARRAY_BUFFER: 0x8892, STATIC_DRAW: 0x88e4, DYNAMIC_DRAW: 0x88e8, FLOAT: 0x1406,
      TRIANGLE_STRIP: 0x0005, TEXTURE_2D: 0x0de1, TEXTURE0: 0x84c0, TEXTURE1: 0x84c1,
      TEXTURE_MIN_FILTER: 0x2801, TEXTURE_MAG_FILTER: 0x2800, TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803,
      LINEAR: 0x2601, CLAMP_TO_EDGE: 0x812f, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401,
      UNPACK_FLIP_Y_WEBGL: 0x9240, UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
      BLEND: 0x0be2, ONE: 1, ONE_MINUS_SRC_ALPHA: 0x0303, COLOR_BUFFER_BIT: 0x4000,
      createShader: () => ({ id: nextId++ }),
      shaderSource: () => {},
      compileShader: () => {},
      getShaderParameter: () => true,
      deleteShader: () => {},
      createProgram: () => ({ id: ++programCount }),
      attachShader: () => {},
      linkProgram: () => {},
      getProgramParameter: () => true,
      useProgram: (p: { id: number } | null) => { currentProgram = p },
      deleteProgram: () => { glDeletedPrograms += 1 },
      createBuffer: () => ({ id: nextId++ }),
      bindBuffer: () => {},
      bufferData: () => {},
      bufferSubData: () => {},
      deleteBuffer: () => {},
      createTexture: () => ({ id: nextId++ }),
      activeTexture: () => {},
      bindTexture: () => {},
      texParameteri: () => {},
      deleteTexture: () => {},
      pixelStorei: () => {},
      texImage2D: () => {},
      texSubImage2D: () => {},
      getAttribLocation: (_p: unknown, n: string) => (n === 'a_pos' ? 0 : n === 'a_slotUv' ? 1 : 2),
      enableVertexAttribArray: () => {},
      disableVertexAttribArray: () => {},
      vertexAttribPointer: () => {},
      getUniformLocation: () => ({ id: nextId++ }),
      uniform1i: () => {},
      uniform1f: () => {},
      uniform4f: () => {},
      viewport: () => {},
      enable: () => {},
      disable: () => {},
      blendFunc: () => {},
      clearColor: () => {},
      clear: () => { glClearCount += 1 },
      drawArrays: () => {
        drawArraysCount += 1
        if (currentProgram && currentProgram.id > 1) overlayDraws += 1
      },
      getExtension: (name: string) =>
        name === 'WEBGL_lose_context'
          ? {
              loseContext() {
                dispatchCanvasEvent('webglcontextlost')
              },
            }
          : null,
    }
  }

  function makeMock2D(wRef: { w: number; h: number }) {
    return {
      font: '16px sans-serif',
      fillStyle: '#fff',
      textAlign: 'center',
      textBaseline: 'middle',
      clearRect: () => { c2dClearCount += 1 },
      drawImage: () => {},
      measureText: (t: string) => ({ width: t.length * 8 }),
      fillText: () => {},
      getImageData: (_x: number, _y: number, w: number, h: number) => ({
        data: new Uint8ClampedArray(Math.max(1, Math.round(w) * Math.round(h)) * 4),
        width: Math.max(1, Math.round(w)),
        height: Math.max(1, Math.round(h)),
      }),
      putImageData: () => { putImageDataCount += 1; void wRef },
    }
  }

  function dispatchCanvasEvent(type: string) {
    const evt = { type, defaultPrevented: false, preventDefault() { evt.defaultPrevented = true } }
    const set = canvasListeners.get(type)
    if (set) for (const fn of [...set]) fn(evt as unknown as Event)
  }

  function createMockVideo(): MockVideoHandle {
    const listeners = new Map<string, Set<EventListener>>()
    const vfcMap = new Map<number, (now: number, meta: { mediaTime?: number }) => void>()
    let vfcSeq = 0
    let playFn: () => Promise<void> = () => Promise.resolve()
    let currentTimeVal = 0
    let srcVal = ''
    let loopVal = false

    const handle: MockVideoHandle = {
      el: null as unknown as HTMLVideoElement,
      srcHistory: [],
      removedSrc: false,
      loadCount: 0,
      removeCount: 0,
      pauseCount: 0,
      cancelVfcCount: 0,
      get lastLoopProp() { return loopVal },
      emit(type: string) {
        const set = listeners.get(type)
        if (set) for (const fn of [...set]) fn({ type } as Event)
      },
      advanceFrame(timeSec: number, now = performance.now()) {
        currentTimeVal = timeSec
        if (useRVFC) {
          const entries = [...vfcMap.entries()]
          vfcMap.clear()
          for (const [, cb] of entries) cb(now, { mediaTime: timeSec })
        } else {
          const entries = [...rafQueue.entries()]
          rafQueue.clear()
          for (const [, cb] of entries) cb(now)
        }
      },
      setReady(o = {}) {
        el.videoWidth = o.width ?? 640
        el.videoHeight = o.height ?? 360
        el.duration = o.duration ?? 2
        el.readyState = o.readyState ?? 4
        el.seeking = false
        handle.emit('loadedmetadata')
        handle.emit('loadeddata')
      },
      setPlayResult(fn) {
        playFn = fn
      },
    }

    const el = {
      crossOrigin: '',
      playsInline: false,
      preload: '',
      muted: false,
      style: { cssText: '' },
      videoWidth: 0,
      videoHeight: 0,
      duration: 0,
      readyState: 0,
      seeking: false,
      error: null as { code: number; message: string } | null,
      get loop() { return loopVal },
      set loop(v: boolean) { loopVal = Boolean(v) },
      get src() { return srcVal },
      set src(v: string) {
        srcVal = v
        handle.srcHistory.push(v)
      },
      get currentTime() { return currentTimeVal },
      set currentTime(v: number) {
        currentTimeVal = v
        el.seeking = true
        queueMicrotask(() => {
          el.seeking = false
          handle.emit('seeked')
        })
      },
      setAttribute: vi.fn(),
      removeAttribute: vi.fn((attr: string) => {
        if (attr === 'src') {
          srcVal = ''
          handle.removedSrc = true
        }
      }),
      load: vi.fn(() => {
        handle.loadCount += 1
        if (autoReady && srcVal) {
          queueMicrotask(() => {
            if (srcVal) handle.setReady()
          })
        }
      }),
      play: vi.fn(() => playFn()),
      pause: vi.fn(() => { handle.pauseCount += 1 }),
      remove: vi.fn(() => { handle.removeCount += 1 }),
      canPlayType: vi.fn(() => ''),
      addEventListener(type: string, fn: EventListener) {
        let set = listeners.get(type)
        if (!set) { set = new Set(); listeners.set(type, set) }
        set.add(fn)
      },
      removeEventListener(type: string, fn: EventListener) {
        listeners.get(type)?.delete(fn)
      },
      ...(useRVFC
        ? {
            requestVideoFrameCallback(cb: (now: number, meta: { mediaTime?: number }) => void) {
              const id = ++vfcSeq
              vfcMap.set(id, cb)
              return id
            },
            cancelVideoFrameCallback(id: number) {
              handle.cancelVfcCount += 1
              vfcMap.delete(id)
            },
          }
        : {}),
    }

    handle.el = el as unknown as HTMLVideoElement
    createdVideos.push(handle)
    opts.onVideoCreated?.(handle)
    return handle
  }

  const doc = {
    createElement(tag: string) {
      if (tag === 'video') return createMockVideo().el
      if (tag === 'canvas') {
        const ref = { w: 0, h: 0 }
        const c2d = makeMock2D(ref)
        return {
          get width() { return ref.w },
          set width(v: number) { ref.w = v },
          get height() { return ref.h },
          set height(v: number) { ref.h = v },
          getContext: (t: string) => (t === '2d' ? c2d : null),
        }
      }
      throw new Error(`Unexpected tag: ${tag}`)
    },
  }
  vi.stubGlobal('document', doc)

  const dims = { w: 0, h: 0 }
  let allowWebGLNow = allowWebGL
  let allow2DNow = allow2D
  const canvas = {
    get width() { return dims.w },
    set width(v: number) { dims.w = v },
    get height() { return dims.h },
    set height(v: number) { dims.h = v },
    ownerDocument: doc,
    getContext(type: string) {
      if (type === 'webgl') {
        if (!allowWebGLNow) return null
        webglCreateCount += 1
        return makeMockWebGL()
      }
      if (type === '2d') {
        if (!allow2DNow) return null
        canvas2dCreateCount += 1
        return makeMock2D(dims)
      }
      return null
    },
    addEventListener(type: string, fn: (e: Event) => void) {
      let set = canvasListeners.get(type)
      if (!set) { set = new Set(); canvasListeners.set(type, set) }
      set.add(fn)
    },
    removeEventListener(type: string, fn: (e: Event) => void) {
      canvasListeners.get(type)?.delete(fn)
    },
  } as unknown as HTMLCanvasElement

  return {
    canvas,
    createdVideos,
    resizeObservers,
    dispatchCanvasEvent,
    setAllowWebGL(v: boolean) { allowWebGLNow = v },
    setAllow2D(v: boolean) { allow2DNow = v },
    stats: () => ({
      webglCreateCount,
      canvas2dCreateCount,
      drawArraysCount,
      putImageDataCount,
      glClearCount,
      c2dClearCount,
      glDeletedPrograms,
      overlayDraws,
    }),
  }
}

describe('createEvaPlayer core lifecycle & same-context load()', () => {
  it('reuses 1 WebGL1 context across 10 source swaps, releases every old <video>, streams plain URLs without fetch, and emits start only after first painted frame', async () => {
    const fetchSpy = vi.fn(() => { throw new Error('plain dual-channel URL must stream without fetch') })
    vi.stubGlobal('fetch', fetchSpy)

    const h = createPlayerHarness()
    const player = createEvaPlayer(h.canvas, { loop: true, muted: true })

    for (let i = 0; i < 10; i += 1) {
      const meta = await player.load(`https://cdn.example.com/anim-${i}.mp4`)
      expect(meta.size).toEqual({ width: 320, height: 360 })
      expect(meta.videoSize).toEqual({ width: 640, height: 360 })
      expect(player.status).toBe('ready')
      expect(player.backend).toBe('webgl')
    }

    // Strictly 1 WebGL context created across all 10 source swaps!
    expect(h.stats().webglCreateCount).toBe(1)
    expect(h.createdVideos).toHaveLength(10)
    expect(fetchSpy).not.toHaveBeenCalled()

    // All 9 previous <video> elements were unconditionally torn down
    for (let i = 0; i < 9; i += 1) {
      expect(h.createdVideos[i].removedSrc).toBe(true)
      expect(h.createdVideos[i].removeCount).toBe(1)
      expect(h.createdVideos[i].loadCount).toBeGreaterThanOrEqual(2)
    }

    // With readyState >= 2, play() immediately paints Frame 0 and emits start + frame:0
    // before any rVFC/rAF fires; subsequent frames do NOT re-emit start
    const events: string[] = []
    player.on('start', () => events.push('start'))
    player.on('frame', f => events.push(`frame:${f.frame}`))

    await player.play()
    expect(player.status).toBe('playing')
    expect(events).toEqual(['start', 'frame:0'])
    expect(h.stats().drawArraysCount).toBe(1)

    const activeVideo = h.createdVideos[9]
    activeVideo.advanceFrame(0.033, 16)
    expect(events).toEqual(['start', 'frame:0', 'frame:1'])
    expect(h.stats().drawArraysCount).toBe(2)

    // Subsequent frame does NOT re-emit start
    activeVideo.advanceFrame(0.066, 32)
    expect(events).toEqual(['start', 'frame:0', 'frame:1', 'frame:2'])

    await player.destroy()
    expect(player.status).toBe('disposed')
    expect(activeVideo.removedSrc).toBe(true)
    expect(h.stats().glDeletedPrograms).toBe(1)
    // Idempotent destroy
    await expect(player.destroy()).resolves.toBeUndefined()
  })

  it('cancels superseded in-flight loads via monotonic generation with EvaError("ABORTED") and honors loadTimeoutMs & AbortSignal', async () => {
    const h = createPlayerHarness({ autoReady: false })
    const player = createEvaPlayer(h.canvas, { loadTimeoutMs: 50 })

    // 1. Overlapping load race after first video is already in-flight
    const p1 = player.load('https://cdn.example.com/slow.mp4')
    const p1Outcome = p1.then(() => null, e => e)
    while (h.createdVideos.length < 1) await Promise.resolve()

    const p2 = player.load('https://cdn.example.com/fast.mp4')
    while (h.createdVideos.length < 2) await Promise.resolve()
    h.createdVideos[1].setReady()

    const e1 = await p1Outcome
    expect(isEvaError(e1) && e1.code === 'ABORTED').toBe(true)
    const meta = await p2
    expect(meta.size.width).toBe(320)
    expect(h.createdVideos[0].removedSrc).toBe(true)
    expect(player.status).toBe('ready')

    // 2. AbortSignal cancels load cleanly
    const ac = new AbortController()
    const p3 = player.load('https://cdn.example.com/aborted.mp4', { signal: ac.signal })
    const p3Outcome = p3.then(() => null, e => e)
    while (h.createdVideos.length < 3) await Promise.resolve()
    ac.abort()
    const e3 = await p3Outcome
    expect(isEvaError(e3) && e3.code === 'ABORTED').toBe(true)

    // 3. loadTimeoutMs prevents hanging Promise
    const p4 = player.load('https://cdn.example.com/hangs.mp4')
    await expect(p4).rejects.toSatisfy((e: unknown) => isEvaError(e) && e.code === 'LOAD_FAILED')
    expect(player.status).toBe('error')

    await player.destroy()
  })
})

describe('createEvaPlayer loops, endFrame, playOnce, frozen frames, autoplay & fallback', () => {
  it('enforces finite loop (NEVER sets video.loop=true), endFrame stop, and deterministic playOnce outcomes', async () => {
    const h = createPlayerHarness()
    const player = createEvaPlayer(h.canvas, { loop: true })
    await player.load('https://cdn.example.com/anim.mp4')
    const v = h.createdVideos[0]

    // 1. playOnce coerces loop >= 1 even when player config.loop === true, and NEVER sets video.loop=true
    const loops: number[] = []
    player.on('loop', e => loops.push(e.count))
    const pEnded = player.playOnce({ loop: 2, endFrame: 10 })
    await new Promise(r => setTimeout(r, 0))
    expect(v.lastLoopProp).toBe(false)

    v.advanceFrame(0.1, 16) // frame 3
    v.advanceFrame(10 / 30, 32) // frame 10 -> loop 1 complete -> starts seek to 0 (seeking = true)
    expect(loops).toEqual([1])
    // Regression (#33): stale tick while video.seeking === true MUST NOT double-trigger loop 2
    v.advanceFrame(10 / 30, 40)
    expect(loops).toEqual([1])
    await Promise.resolve() // seek to 0 finishes (seeking = false)
    v.advanceFrame(10 / 30, 48) // frame 10 -> loop 2 complete -> ended
    const o1: EvaPlayOutcome = await pEnded
    expect(o1).toEqual({ status: 'ended' })
    expect(player.status).toBe('ended')

    // 2. cancelled: stop
    const pStop = player.playOnce()
    await Promise.resolve()
    player.stop()
    expect(await pStop).toEqual({ status: 'cancelled', reason: 'stop' })

    // 3. cancelled: superseded (by another playOnce)
    const pSup1 = player.playOnce()
    await Promise.resolve()
    const pSup2 = player.playOnce()
    expect(await pSup1).toEqual({ status: 'cancelled', reason: 'superseded' })
    player.stop()
    expect(await pSup2).toEqual({ status: 'cancelled', reason: 'stop' })

    // 4. cancelled: aborted (both mid-play and pre-aborted)
    const ac = new AbortController()
    const pAbort = player.playOnce({ signal: ac.signal })
    await Promise.resolve()
    ac.abort()
    expect(await pAbort).toEqual({ status: 'cancelled', reason: 'aborted' })
    expect(await player.playOnce({ signal: ac.signal })).toEqual({ status: 'cancelled', reason: 'aborted' })

    // 5. timeout
    const pTimeout = player.playOnce({ timeoutMs: 25 })
    expect(await pTimeout).toEqual({ status: 'timeout' })

    // 6. error (AUTOPLAY_BLOCKED) never rejects playOnce
    v.setPlayResult(() => Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' })))
    const oErr = await player.playOnce()
    expect(oErr.status).toBe('error')
    if (oErr.status === 'error') expect(oErr.error.code).toBe('AUTOPLAY_BLOCKED')

    // 7. cancelled: disposed
    v.setPlayResult(() => Promise.resolve())
    const pDisp = player.playOnce()
    await Promise.resolve()
    await player.destroy()
    expect(await pDisp).toEqual({ status: 'cancelled', reason: 'disposed' })
    expect(await player.playOnce()).toEqual({ status: 'cancelled', reason: 'disposed' })
  })

  it('supports initialFrame="first", afterEnd modes, ResizeObserver presentLastFrame, seek/seekFrame, and silent suspend/unsuspend', async () => {
    const h = createPlayerHarness()
    const player = createEvaPlayer(h.canvas, {
      initialFrame: 'first',
      loop: false,
      afterEnd: 'last-frame',
    })

    await player.load('https://cdn.example.com/a.mp4')
    expect(player.status).toBe('ready')
    // initialFrame: 'first' painted frame 0 while paused
    expect(h.stats().drawArraysCount).toBe(1)

    // ResizeObserver calls presentLastFrame() on frozen 'ready' state
    h.resizeObservers[0].trigger()
    expect(h.stats().drawArraysCount).toBe(2)

    // Pause-safe seek & seekFrame while paused
    await player.seek(500)
    expect(h.createdVideos[0].el.currentTime).toBeCloseTo(0.5, 2)
    expect(h.stats().drawArraysCount).toBe(3)
    await player.seekFrame(15)
    expect(h.createdVideos[0].el.currentTime).toBeCloseTo(0.5, 2)

    // Regression (#26): seek() on readyState=4 && !seeking video MUST wait for actual 'seeked' event
    const vEl = h.createdVideos[0].el as unknown as { readyState: number; seeking: boolean; currentTime: number }
    let finishManualSeek: (() => void) | null = null
    let manualTime = vEl.currentTime
    const origDesc = Object.getOwnPropertyDescriptor(vEl, 'currentTime')!
    Object.defineProperty(vEl, 'currentTime', {
      configurable: true,
      get: () => manualTime,
      set: (val: number) => {
        manualTime = val
        vEl.seeking = true
        finishManualSeek = () => {
          vEl.seeking = false
          h.createdVideos[0].emit('seeked')
        }
      },
    })
    let seekResolved = false
    const pendingSeek = player.seek(1500).then(() => { seekResolved = true })
    await new Promise(r => setTimeout(r, 10))
    // Must NOT have resolved prematurely before 'seeked' fires!
    expect(vEl.seeking).toBe(true)
    expect(seekResolved).toBe(false)
    const drawsBeforeSeeked = h.stats().drawArraysCount
    finishManualSeek!()
    await pendingSeek
    expect(seekResolved).toBe(true)
    expect(vEl.currentTime).toBeCloseTo(1.5, 2)
    expect(h.stats().drawArraysCount).toBe(drawsBeforeSeeked + 1)
    Object.defineProperty(vEl, 'currentTime', origDesc)
    vEl.currentTime = 0.5
    await Promise.resolve()

    // suspend() / unsuspend() pause & resume hardware video WITHOUT emitting public pause/resume
    const pubEvents: string[] = []
    player.on('pause', () => pubEvents.push('pause'))
    player.on('resume', () => pubEvents.push('resume'))

    await player.play()
    const pausesBefore = h.createdVideos[0].pauseCount
    player.suspend()
    expect(player.status).toBe('playing')
    expect(h.createdVideos[0].pauseCount).toBe(pausesBefore + 1)
    expect(pubEvents).toEqual([])

    await player.unsuspend()
    expect(player.status).toBe('playing')
    expect(pubEvents).toEqual([])

    // Explicit pause() emits pause, freezes frame, and ResizeObserver calls presentLastFrame()
    player.pause()
    expect(player.status).toBe('paused')
    expect(pubEvents).toEqual(['pause'])
    const drawsBeforeResize = h.stats().drawArraysCount
    h.resizeObservers[0].trigger()
    expect(h.stats().drawArraysCount).toBe(drawsBeforeResize + 1)

    await player.resume()
    expect(pubEvents).toEqual(['pause', 'resume'])

    // afterEnd: 'first-frame' seeks back to 0 and renders frame 0
    const pFirst = player.playOnce({ afterEnd: 'first-frame' })
    await new Promise(r => setTimeout(r, 0))
    h.createdVideos[0].advanceFrame(1.5, 16)
    h.createdVideos[0].emit('ended')
    expect(await pFirst).toEqual({ status: 'ended' })
    expect(h.createdVideos[0].el.currentTime).toBe(0)
    const drawsAfterFirstEnd = h.stats().drawArraysCount
    h.resizeObservers[0].trigger()
    expect(h.stats().drawArraysCount).toBe(drawsAfterFirstEnd + 1)

    // afterEnd: 'clear' clears canvas and ResizeObserver does NOT repaint
    const clearsBefore = h.stats().glClearCount
    const pClear = player.playOnce({ afterEnd: 'clear' })
    await new Promise(r => setTimeout(r, 0))
    h.createdVideos[0].advanceFrame(1.0, 32)
    h.createdVideos[0].emit('ended')
    expect(await pClear).toEqual({ status: 'ended' })
    expect(h.stats().glClearCount).toBeGreaterThan(clearsBefore)
    const drawsAfterClear = h.stats().drawArraysCount
    h.resizeObservers[0].trigger()
    expect(h.stats().drawArraysCount).toBe(drawsAfterClear)

    await player.destroy()
  })

  it('keeps status="ready" and emits autoplayBlocked without error event on NotAllowedError (including unsuspend)', async () => {
    const h = createPlayerHarness()
    const player = createEvaPlayer(h.canvas, { muted: false })
    await player.load('https://cdn.example.com/sound.mp4')

    h.createdVideos[0].setPlayResult(() =>
      Promise.reject(Object.assign(new Error('play() failed: user gesture required'), { name: 'NotAllowedError' }))
    )

    const errors: EvaError[] = []
    const blocked: EvaError[] = []
    player.on('error', e => errors.push(e))
    player.on('autoplayBlocked', e => blocked.push(e))

    await expect(player.play()).rejects.toSatisfy((e: unknown) => isEvaError(e) && e.code === 'AUTOPLAY_BLOCKED')
    expect(player.status).toBe('ready')
    expect(errors).toHaveLength(0)
    expect(blocked).toHaveLength(1)
    expect(blocked[0].code).toBe('AUTOPLAY_BLOCKED')

    // Regression (#17): unsuspend() hitting NotAllowedError also transitions to 'ready' & emits autoplayBlocked
    h.createdVideos[0].setPlayResult(() => Promise.resolve())
    await player.play()
    player.suspend()
    h.createdVideos[0].setPlayResult(() =>
      Promise.reject(Object.assign(new Error('unsuspend blocked'), { name: 'NotAllowedError' }))
    )
    await expect(player.unsuspend()).rejects.toSatisfy((e: unknown) => isEvaError(e) && e.code === 'AUTOPLAY_BLOCKED')
    expect(player.status).toBe('ready')
    expect(errors).toHaveLength(0)
    expect(blocked).toHaveLength(2)

    await player.destroy()
  })

  it('emits incrementing loop count on infinite loop + endFrame and isolates concurrent preloadEva aborts (#17 regressions)', async () => {
    // 1. Infinite loop + endFrame increments loop count (1, 2, ... never 0)
    const h = createPlayerHarness()
    const player = createEvaPlayer(h.canvas, { loop: true, endFrame: 10 })
    await player.load('https://cdn.example.com/inf.mp4')
    const counts: number[] = []
    player.on('loop', e => counts.push(e.count))
    await player.play()
    h.createdVideos[0].advanceFrame(10 / 30, 16)
    await Promise.resolve()
    h.createdVideos[0].advanceFrame(10 / 30, 32)
    expect(counts).toEqual([1, 2])
    await player.destroy()

    // 2. Concurrent preloadEva(mode="memory"): caller 1 aborting does NOT abort or corrupt caller 2
    const fhBytes = readFixtureBytes(FIXTURE_FH264)
    let resolveFetch!: (res: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(r => { resolveFetch = r })))
    const ac1 = new AbortController()
    const p1 = preloadEva('https://cdn.example.com/shared.mp4', { mode: 'memory', signal: ac1.signal })
    const p2 = preloadEva('https://cdn.example.com/shared.mp4', { mode: 'memory' })
    await new Promise(r => setTimeout(r, 0))
    ac1.abort()
    resolveFetch(new Response(fhBytes.slice(), { status: 200 }))
    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.ok).toBe(false)
    if (!r1.ok) expect(r1.error.code).toBe('ABORTED')
    expect(r2.ok).toBe(true)
    if (r2.ok) expect(r2.meta?.hasEffects).toBe(true)
  })

  it('lazily falls back to Canvas2D on WebGL init failure, on 2x contextlost within window, and retries cleanly after a failed lazy import', async () => {
    // 1. WebGL init fails -> lazy Canvas2D fallback
    const h1 = createPlayerHarness({ allowWebGL: false, allow2D: true })
    const p1 = createEvaPlayer(h1.canvas, { renderer: 'auto' })
    const fallbacks1: unknown[] = []
    p1.on('rendererFallback', e => fallbacks1.push(e))

    await p1.load('https://cdn.example.com/a.mp4')
    expect(p1.backend).toBe('canvas2d')
    expect(fallbacks1).toEqual([{ from: 'webgl', to: 'canvas2d', reason: 'init-failed' }])
    expect(p1.renderFrame()).toBe(true)
    expect(h1.stats().putImageDataCount).toBeGreaterThan(0)
    await p1.destroy()

    // 2. 2x contextlost within contextLossWindowMs -> lazy Canvas2D fallback
    const h2 = createPlayerHarness({ allowWebGL: true, allow2D: true })
    const p2 = createEvaPlayer(h2.canvas, {
      fallbackPolicy: { maxContextLosses: 2, contextLossWindowMs: 5000 },
    })
    const events2: string[] = []
    p2.on('contextLost', () => events2.push('lost'))
    p2.on('rendererFallback', e => events2.push(`fallback:${e.reason}`))

    await p2.load('https://cdn.example.com/b.mp4')
    expect(p2.backend).toBe('webgl')

    // 1st contextlost stays on WebGL
    h2.dispatchCanvasEvent('webglcontextlost')
    await new Promise(r => setTimeout(r, 10))
    expect(p2.backend).toBe('webgl')

    // 2nd contextlost within window triggers lazy Canvas2D fallback
    h2.dispatchCanvasEvent('webglcontextlost')
    await new Promise(r => setTimeout(r, 20))
    expect(p2.backend).toBe('canvas2d')
    expect(events2).toEqual(['lost', 'lost', 'fallback:context-lost'])
    await p2.destroy()

    // 3. Failed lazy Canvas2D creation/import is NOT cached — subsequent retry succeeds
    const h3 = createPlayerHarness({ allowWebGL: false, allow2D: false })
    const p3 = createEvaPlayer(h3.canvas, { renderer: 'auto' })
    await expect(p3.load('https://cdn.example.com/c.mp4')).rejects.toSatisfy(
      (e: unknown) => isEvaError(e) && e.code === 'RENDERER_UNAVAILABLE'
    )
    h3.setAllow2D(true)
    await p3.load('https://cdn.example.com/c.mp4')
    expect(p3.backend).toBe('canvas2d')
    await p3.destroy()
  })

  it('hot-updates slots and effects without reloading <video> or recreating WebGL context (real fh-264.mp4 meta)', async () => {
    const fhBytes = readFixtureBytes(FIXTURE_FH264)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(fhBytes.slice(), { status: 200 })))
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:eva-fh')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const h = createPlayerHarness()
    const player = createEvaPlayer(h.canvas, { initialFrame: 'first' })
    const meta = await player.load('https://cdn.example.com/fh-264.mp4', {
      effects: { a1: 'Initial Text' },
    })

    expect(meta.hasEffects).toBe(true)
    expect(meta.effectKeys.length).toBeGreaterThan(0)
    const videoCountAfterLoad = h.createdVideos.length
    const glCountAfterLoad = h.stats().webglCreateCount

    // Hot-update effects without reloading video or recreating GL context
    await player.updateEffects({ a1: { text: 'Updated Text', overflow: 'zoom' } })
    expect(h.createdVideos.length).toBe(videoCountAfterLoad)
    expect(h.stats().webglCreateCount).toBe(glCountAfterLoad)

    // Hot-update raw Canvas drawable via setSlots
    const slotKey = meta.effectKeys[0]
    const rawCanvas = { width: 100, height: 100 } as unknown as HTMLCanvasElement
    player.setSlots({ [slotKey]: { source: rawCanvas } })
    expect(h.createdVideos.length).toBe(videoCountAfterLoad)
    expect(h.stats().webglCreateCount).toBe(glCountAfterLoad)
    expect(player.renderFrame()).toBe(true)

    await player.destroy()
  })

  it('supports image effects with crossOrigin & cover/contain, VAP dataUrl, Blob/File sources, unload(), and pause-while-suspended', async () => {
    const drawImageCalls: Array<unknown[]> = []
    const loadedImgs: Array<{ src: string; crossOrigin: string }> = []
    vi.stubGlobal(
      'Image',
      class MockImage {
        crossOrigin = ''
        naturalWidth = 200
        naturalHeight = 100
        width = 200
        height = 100
        onload: (() => void) | null = null
        onerror: ((e: unknown) => void) | null = null
        private _src = ''
        get src() { return this._src }
        set src(v: string) {
          this._src = v
          loadedImgs.push({ src: v, crossOrigin: this.crossOrigin })
          queueMicrotask(() => {
            if (v.includes('broken')) this.onerror?.(new Error('404'))
            else this.onload?.()
          })
        }
      }
    )

    const h = createPlayerHarness()
    const origCreate = globalThis.document.createElement
    vi.spyOn(globalThis.document, 'createElement').mockImplementation(((tag: string) => {
      const el = origCreate.call(globalThis.document, tag)
      if (tag === 'canvas') {
        const origGetCtx = (el as unknown as { getContext: (t: string) => Record<string, unknown> | null }).getContext
        ;(el as unknown as { getContext: (t: string) => Record<string, unknown> | null }).getContext = (t: string) => {
          const ctx = origGetCtx(t)
          if (ctx) {
            ctx.drawImage = (...args: unknown[]) => { drawImageCalls.push(args) }
          }
          return ctx
        }
      }
      return el
    }) as typeof document.createElement)

    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:local-file')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const vapJson = {
      info: { v: 2, videoW: 640, videoH: 360, w: 320, h: 360, fps: 30, isVapx: 1, rgbFrame: [0, 0, 320, 360], aFrame: [320, 0, 320, 360] },
      src: [
        { srcId: '1', srcTag: 'avatar', srcType: 'img', w: 100, h: 100, fitType: 'aspectFill' },
        { srcId: '2', srcTag: 'badge', srcType: 'img', w: 100, h: 100, fitType: 'aspectFit' },
      ],
      frame: [{ i: 0, obj: [{ srcId: '1', frame: [0, 0, 100, 100], mFrame: [0, 0, 100, 100] }] }],
    }
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(vapJson), { status: 200 })))

    const player = createEvaPlayer(h.canvas)
    const meta = await player.load(
      { src: 'https://cdn.example.com/vap.mp4', dataUrl: 'https://cdn.example.com/vap.json' },
      {
        effects: {
          avatar: { src: 'https://cdn.example.com/av.png', scaleMode: 'cover', crossOrigin: 'use-credentials' },
          badge: { src: 'https://cdn.example.com/bd.png', scaleMode: 'contain' },
        },
      }
    )
    expect(meta.hasEffects).toBe(true)
    expect(loadedImgs[0]).toEqual({ src: 'https://cdn.example.com/av.png', crossOrigin: 'use-credentials' })
    expect(loadedImgs[1]).toEqual({ src: 'https://cdn.example.com/bd.png', crossOrigin: 'anonymous' })
    expect(drawImageCalls.length).toBeGreaterThanOrEqual(2)

    // Broken image effect rejects with EFFECT_LOAD_FAILED
    await expect(
      player.updateEffects({ avatar: 'https://cdn.example.com/broken.png' })
    ).rejects.toSatisfy((e: unknown) => isEvaError(e) && e.code === 'EFFECT_LOAD_FAILED')

    // pause() while suspended prevents unsuspend() from restarting playback
    await player.play()
    player.suspend()
    player.pause()
    expect(player.status).toBe('paused')
    await player.unsuspend()
    expect(player.status).toBe('paused')

    // unload() releases video while preserving WebGL context
    const glCountBefore = h.stats().webglCreateCount
    player.unload()
    expect(player.status).toBe('idle')
    expect(player.meta).toBeNull()
    expect(h.createdVideos[0].removedSrc).toBe(true)

    // Blob source uses Blob.slice() meta parsing and reuses WebGL context
    const blob = new Blob([readFixtureBytes(FIXTURE_NOMUSIC)], { type: 'video/mp4' })
    const blobMeta = await player.load({ src: blob })
    expect(blobMeta.hasEffects).toBe(false)
    expect(h.stats().webglCreateCount).toBe(glCountBefore)

    await player.destroy()
  })

  it('satisfies ADR-0001 destroy order (pause -> GL barrier/loseContext -> video teardown + blob revoke) and guards async races (#33 P0/P1/P2 regressions)', async () => {
    // 1. P0: destroy() tears down GL kernel under Android gpuBarrier BEFORE video.removeAttribute('src') & revokeObjectURL
    vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Linux; Android 15; itel A6611L)' })
    const order: string[] = []
    const revoked: string[] = []
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:destroy-order')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(u => {
      revoked.push(u)
      order.push('revokeBlob')
    })

    const h1 = createPlayerHarness()
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      const id = setTimeout(() => cb(16), 0)
      return id as unknown as number
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>))

    const p1 = createEvaPlayer(h1.canvas)
    await p1.load({ src: new Blob([readFixtureBytes(FIXTURE_NOMUSIC)], { type: 'video/mp4' }) })
    const v1 = h1.createdVideos[0]
    const origPause = v1.el.pause as () => void
    const origRemSrc = v1.el.removeAttribute as (a: string) => void
    v1.el.pause = vi.fn(() => { order.push('video.pause'); origPause() })
    v1.el.removeAttribute = vi.fn((a: string) => { order.push(`video.removeAttribute:${a}`); origRemSrc(a) })
    h1.canvas.addEventListener('webglcontextlost', () => order.push('gl.loseContext'))

    const dP = p1.destroy()
    expect(order[0]).toBe('video.pause')
    expect(v1.removedSrc).toBe(false)
    expect(revoked).toEqual([])
    await dP
    expect(order.indexOf('gl.loseContext')).toBeGreaterThan(order.indexOf('video.pause'))
    expect(order.indexOf('video.removeAttribute:src')).toBeGreaterThan(order.indexOf('gl.loseContext'))
    expect(order.indexOf('revokeBlob')).toBeGreaterThan(order.indexOf('gl.loseContext'))

    // 2. P0: runPlay() & playOnce() race — stop/supersede during pending video.play() prevents stale resolve/AbortError from corrupting state or newer playOnce
    vi.unstubAllGlobals()
    const h2 = createPlayerHarness()
    const p2 = createEvaPlayer(h2.canvas)
    const errors2: EvaError[] = []
    p2.on('error', e => errors2.push(e))
    await p2.load('https://cdn.example.com/race.mp4')
    let resolvePlay!: () => void
    let rejectPlay!: (e: unknown) => void
    h2.createdVideos[0].setPlayResult(() => new Promise<void>((res, rej) => { resolvePlay = res; rejectPlay = rej }))
    const playP = p2.play().catch(e => e)
    p2.stop()
    expect(p2.status).toBe('stopped')
    resolvePlay()
    await playP
    expect(p2.status).toBe('stopped')
    expect(errors2).toHaveLength(0)

    h2.createdVideos[0].setPlayResult(() => new Promise<void>((res, rej) => { resolvePlay = res; rejectPlay = rej }))
    const playP2 = p2.play().catch(e => e)
    p2.stop()
    rejectPlay(Object.assign(new Error('interrupted'), { name: 'AbortError' }))
    await playP2
    expect(p2.status).toBe('stopped')
    expect(errors2).toHaveLength(0)

    // Superseded playOnce #1 whose pending play() later rejects MUST NOT fail playOnce #2
    let rejectPo1!: (e: unknown) => void
    let callN = 0
    h2.createdVideos[0].setPlayResult(() =>
      ++callN === 1 ? new Promise<void>((_r, rej) => { rejectPo1 = rej }) : Promise.resolve()
    )
    const poSup1 = p2.playOnce()
    const poSup2 = p2.playOnce()
    rejectPo1(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    expect(await poSup1).toEqual({ status: 'cancelled', reason: 'superseded' })
    await new Promise(r => setTimeout(r, 0))
    expect(p2.status).toBe('playing')
    h2.createdVideos[0].emit('ended')
    expect(await poSup2).toEqual({ status: 'ended' })

    // 3. P0: finishEnd() with afterEnd:'first-frame' — seek(0) throw settles playOnce with error; interruption by new playOnce does not block new end
    h2.createdVideos[0].setPlayResult(() => Promise.resolve())
    const poErrP = p2.playOnce({ afterEnd: 'first-frame' })
    await new Promise(r => setTimeout(r, 0))
    h2.createdVideos[0].advanceFrame(1.2, 16)
    const v2El = h2.createdVideos[0].el as unknown as { currentTime: number; seeking: boolean }
    const origCtDesc = Object.getOwnPropertyDescriptor(v2El, 'currentTime')!
    Object.defineProperty(v2El, 'currentTime', {
      configurable: true,
      get: () => 1.2,
      set: () => { throw new Error('seek hardware fault') },
    })
    h2.createdVideos[0].emit('ended')
    const poErrRes = await poErrP
    expect(poErrRes.status).toBe('error')
    if (poErrRes.status === 'error') expect(poErrRes.error.code).toBe('DECODE_FAILED')

    // Interruption during finishEnd()'s async seek(0) allows new playOnce() to finish cleanly
    let finishSeek0: (() => void) | null = null
    let manualT = 1.2
    Object.defineProperty(v2El, 'currentTime', {
      configurable: true,
      get: () => manualT,
      set: (val: number) => {
        manualT = val
        v2El.seeking = true
        finishSeek0 = () => { v2El.seeking = false; h2.createdVideos[0].emit('seeked') }
      },
    })
    const poInt1 = p2.playOnce({ afterEnd: 'first-frame' })
    await new Promise(r => setTimeout(r, 0))
    h2.createdVideos[0].emit('ended')
    // Interrupt while seek(0) is still pending
    const poInt2 = p2.playOnce({ afterEnd: 'last-frame' })
    expect(await poInt1).toEqual({ status: 'cancelled', reason: 'superseded' })
    finishSeek0!()
    await new Promise(r => setTimeout(r, 0))
    expect(p2.status).toBe('playing')
    h2.createdVideos[0].emit('ended')
    expect(await poInt2).toEqual({ status: 'ended' })
    Object.defineProperty(v2El, 'currentTime', origCtDesc)

    // 4. P0: ensureRenderer() deduplicates concurrent load() calls (1 WebGL context total) & destroy() during barrier leaks 0 contexts
    await p2.destroy()
    const h3 = createPlayerHarness()
    const p3 = createEvaPlayer(h3.canvas)
    const l1 = p3.load('https://cdn.example.com/c1.mp4').catch(() => null)
    const l2 = p3.load('https://cdn.example.com/c2.mp4')
    await Promise.all([l1, l2])
    expect(h3.stats().webglCreateCount).toBe(1)
    await p3.destroy()

    // destroy() during lazy canvas2d import leaks 0 renderers
    const h3b = createPlayerHarness({ allowWebGL: false, allow2D: true })
    const p3b = createEvaPlayer(h3b.canvas, { renderer: 'canvas2d' })
    const l3b = p3b.load('https://cdn.example.com/c3.mp4').catch(e => e)
    await p3b.destroy()
    const e3b = await l3b
    expect(isEvaError(e3b) && e3b.code === 'ABORTED').toBe(true)
    expect(p3b.backend).toBeNull()

    // 5. P0: VAP dataUrl + parseMeta: true MUST fetch dataUrl (NOT parse MP4 embedded meta)
    const h4 = createPlayerHarness()
    const fetchedUrls: string[] = []
    const vapJson = {
      info: { v: 2, videoW: 640, videoH: 360, w: 320, h: 360, fps: 30, isVapx: 1, rgbFrame: [0, 0, 320, 360], aFrame: [320, 0, 320, 360] },
      src: [{ srcId: '1', srcTag: 'title', srcType: 'txt', w: 100, h: 40 }],
      frame: [{ i: 0, obj: [{ srcId: '1', frame: [0, 0, 100, 40], mFrame: [0, 0, 100, 40] }] }],
    }
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      fetchedUrls.push(url)
      return new Response(JSON.stringify(vapJson), { status: 200 })
    }))
    const p4 = createEvaPlayer(h4.canvas)
    const vapMeta = await p4.load(
      { src: 'https://cdn.example.com/vap.mp4', dataUrl: 'https://cdn.example.com/vap.json', parseMeta: true },
      { effects: { title: 'VAP OK' } }
    )
    expect(fetchedUrls).toEqual(['https://cdn.example.com/vap.json'])
    expect(vapMeta.hasEffects).toBe(true)
    expect(vapMeta.effectKeys).toEqual(['title'])

    // 6. P1: visibilitychange repaints frozen frame via presentLastFrame() when returning to foreground
    const docListeners = new Map<string, Set<EventListener>>()
    const h5 = createPlayerHarness()
    const origDoc = globalThis.document as unknown as Record<string, unknown>
    origDoc.hidden = false
    origDoc.addEventListener = (t: string, fn: EventListener) => {
      let s = docListeners.get(t); if (!s) { s = new Set(); docListeners.set(t, s) }
      s.add(fn)
    }
    origDoc.removeEventListener = (t: string, fn: EventListener) => { docListeners.get(t)?.delete(fn) }
    const p5 = createEvaPlayer(h5.canvas, { initialFrame: 'first' })
    await p5.load('https://cdn.example.com/vis.mp4')
    const drawsVis0 = h5.stats().drawArraysCount
    for (const fn of docListeners.get('visibilitychange') ?? []) fn({ type: 'visibilitychange' } as Event)
    expect(h5.stats().drawArraysCount).toBe(drawsVis0 + 1)
    await p5.destroy()
    expect(docListeners.get('visibilitychange')?.size ?? 0).toBe(0)

    // 7. P1: swapC2d('context-lost') failing (2D context null) sets status='error' and settles active playOnce
    const h6 = createPlayerHarness({ allowWebGL: true, allow2D: false })
    const p6 = createEvaPlayer(h6.canvas, { fallbackPolicy: { maxContextLosses: 1, contextLossWindowMs: 5000 } })
    await p6.load('https://cdn.example.com/cl.mp4')
    const po6 = p6.playOnce()
    await new Promise(r => setTimeout(r, 0))
    h6.dispatchCanvasEvent('webglcontextlost')
    const res6 = await po6
    expect(res6.status).toBe('error')
    if (res6.status === 'error') expect(res6.error.code).toBe('RENDERER_UNAVAILABLE')
    expect(p6.status).toBe('error')
    await p6.destroy()

    // 8. P1: setSlots(a) -> setSlots(null) race & concurrent updateEffects() sequence guard
    let resolveSlowImg!: () => void
    vi.stubGlobal(
      'Image',
      class SlowImg {
        crossOrigin = ''
        naturalWidth = 100
        naturalHeight = 100
        width = 100
        height = 100
        onload: (() => void) | null = null
        onerror: (() => void) | null = null
        set src(_v: string) { resolveSlowImg = () => this.onload?.() }
      }
    )
    const p4Slow = p4.updateEffects({ title: { src: 'https://cdn.example.com/slow.png' } as unknown as string })
    await p4.updateEffects(null)
    resolveSlowImg?.()
    await p4Slow

    // setSlots(a) -> setSlots(null) on a fresh player before ensureFx() resolves must leave 0 overlays
    const h7 = createPlayerHarness()
    const p7 = createEvaPlayer(h7.canvas)
    await p7.load('https://cdn.example.com/plain.mp4')
    p7.setSlots({ title: { source: { width: 10, height: 10 } as unknown as HTMLCanvasElement } })
    p7.setSlots(null)
    await new Promise(r => setTimeout(r, 10))
    expect(p7.status).toBe('ready')
    await p7.destroy()

    // 9. P1: seek() superseded by unload() does not paint/freeze stale frame
    const p4Seek = p4.seek(500)
    p4.unload()
    await p4Seek
    expect(p4.status).toBe('idle')
    await p4.destroy()

    // 10. P2: cache.acquire() pins refCount BEFORE prune() so entries > maxBytes do NOT self-evict
    const revokedUrls: string[] = []
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:oversized')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(u => { revokedUrls.push(u) })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Uint8Array(500))))
    const tinyCache = createMemoryCache({ maxEntries: 2, maxBytes: 100 })
    const bigLease = await tinyCache.acquire('https://cdn.example.com/big.mp4', { parseMeta: false })
    expect(revokedUrls).toEqual([])
    bigLease.release()
    expect(revokedUrls).toEqual(['blob:oversized'])
  })

  it('isHevcSupported lazily caches browser capability when document is present', async () => {
    vi.resetModules()
    const canPlayType = vi.fn((mime: string) => (mime.includes('hvc1') ? 'probably' : ''))
    vi.stubGlobal('document', {
      createElement: vi.fn(() => ({ canPlayType })),
    })
    const fresh = await import('../src/video/driver')
    expect(fresh.isHevcSupported()).toBe(true)
    expect(fresh.isHevcSupported()).toBe(true)
    expect((globalThis.document.createElement as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1)
  })

  it('handles HEVC negotiation with fallback to H.264 on decode error, rAF currentTime dedupe, and maxFps throttling', async () => {
    vi.resetModules()
    let hevcAttempted = false
    const h = createPlayerHarness({
      useRVFC: false,
      autoReady: false,
      onVideoCreated(v) {
        ;(v.el as unknown as { canPlayType: (m: string) => string }).canPlayType = (m: string) =>
          m.includes('hvc1') ? 'probably' : ''
        const origLoad = v.el.load as () => void
        v.el.load = vi.fn(() => {
          origLoad()
          const s = v.el.src
          if (!s) return
          queueMicrotask(() => {
            if (s.includes('hevc')) {
              hevcAttempted = true
              ;(v.el as unknown as { error: { code: number; message: string } }).error = {
                code: 3,
                message: 'HEVC decode failed',
              }
              v.emit('error')
            } else {
              ;(v.el as unknown as { error: null }).error = null
              v.setReady({ duration: 2 })
            }
          })
        })
      },
    })

    const { createEvaPlayer: createFreshPlayer } = await import('../src/index')
    const player = createFreshPlayer(h.canvas, { maxFps: 10 })
    const meta = await player.load({
      src: 'https://cdn.example.com/h264.mp4',
      hevcSrc: 'https://cdn.example.com/hevc.mp4',
    })
    expect(hevcAttempted).toBe(true)
    expect(meta.isHevc).toBe(false)

    const frames: number[] = []
    player.on('frame', f => frames.push(f.frame))
    await player.play()
    expect(frames).toEqual([0])
    const v = h.createdVideos[0]
    const t0 = performance.now()
    v.advanceFrame(0.0, t0 + 10)
    v.advanceFrame(0.0, t0 + 150)
    v.advanceFrame(0.05, t0 + 30)
    v.advanceFrame(0.1, t0 + 120)
    expect(frames).toEqual([0, 3])
    await player.destroy()
  })

  it('is 100% SSR safe (zero top-level window/document/navigator reads at module import time)', async () => {
    vi.resetModules()
    const touched: string[] = []
    const origNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
    const origWin = Object.getOwnPropertyDescriptor(globalThis, 'window')
    const origDoc = Object.getOwnPropertyDescriptor(globalThis, 'document')
    for (const key of ['navigator', 'window', 'document'] as const) {
      Object.defineProperty(globalThis, key, {
        configurable: true,
        get() {
          touched.push(key)
          return undefined
        },
      })
    }
    try {
      await import('../src/index')
      expect(touched).toEqual([])
    } finally {
      if (origNav) Object.defineProperty(globalThis, 'navigator', origNav)
      else delete (globalThis as Record<string, unknown>).navigator
      if (origWin) Object.defineProperty(globalThis, 'window', origWin)
      else delete (globalThis as Record<string, unknown>).window
      if (origDoc) Object.defineProperty(globalThis, 'document', origDoc)
      else delete (globalThis as Record<string, unknown>).document
    }
  })

  it('prefers hevcSrc inside effects/runtime when isHevcSupported() is true (single fetch, no double bandwidth)', async () => {
    vi.resetModules()
    const fhBytes = readFixtureBytes(FIXTURE_FH264)
    const fetched: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      fetched.push(url)
      return new Response(fhBytes.slice(), { status: 200 })
    }))
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:hevc-fx')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    const h = createPlayerHarness({
      onVideoCreated(v) {
        ;(v.el as unknown as { canPlayType: (m: string) => string }).canPlayType = (m: string) =>
          m.includes('hvc1') ? 'probably' : ''
      },
    })
    const { createEvaPlayer: createFresh } = await import('../src/index')
    const p = createFresh(h.canvas)
    const meta = await p.load(
      { src: 'https://cdn.example.com/h264-fx.mp4', hevcSrc: 'https://cdn.example.com/hevc-fx.mp4' },
      { effects: { a1: 'HEVC FX' } }
    )
    expect(fetched).toEqual(['https://cdn.example.com/hevc-fx.mp4'])
    expect(meta.hasEffects).toBe(true)
    await p.destroy()
  })

  it('never caches rejected lazy chunk imports (canvas2d and effects/runtime retry succeeds)', async () => {
    vi.resetModules()
    let failCanvas2d = true
    let failEffects = true

    vi.doMock('../src/renderers/canvas2d', async () => {
      if (failCanvas2d) {
        failCanvas2d = false
        throw new Error('transient chunk network error: canvas2d')
      }
      return vi.importActual('../src/renderers/canvas2d')
    })
    vi.doMock('../src/effects/runtime', async () => {
      if (failEffects) {
        failEffects = false
        throw new Error('transient chunk network error: effects/runtime')
      }
      return vi.importActual('../src/effects/runtime')
    })

    try {
      const { createEvaPlayer: createFresh, isEvaError: isFreshEvaError } = await import('../src/index')
      const h = createPlayerHarness({ allowWebGL: false, allow2D: true })
      const player = createFresh(h.canvas, { renderer: 'auto' })

      // 1st load fails when lazy canvas2d chunk rejects
      await expect(player.load('https://cdn.example.com/a.mp4')).rejects.toSatisfy(
        (e: unknown) => isFreshEvaError(e) && e.code === 'RENDERER_UNAVAILABLE'
      )
      // 2nd load retries lazy canvas2d chunk and succeeds!
      await player.load('https://cdn.example.com/a.mp4')
      expect(player.backend).toBe('canvas2d')

      // 1st updateEffects fails when lazy effects/runtime chunk rejects
      await expect(player.updateEffects({ nick: 'hi' })).rejects.toSatisfy(
        (e: unknown) => isFreshEvaError(e) && e.code === 'EFFECT_LOAD_FAILED'
      )
      // 2nd updateEffects retries lazy effects/runtime chunk and succeeds!
      await expect(player.updateEffects({ nick: 'hi' })).resolves.toBeUndefined()

      await player.destroy()
    } finally {
      vi.doUnmock('../src/renderers/canvas2d')
      vi.doUnmock('../src/effects/runtime')
    }
  })

  it('resolves load() on loadedmetadata (readyState=1, videoWidth>0) for initialFrame="none", while initialFrame="first" and hevcSrc wait for readyState >= 2', async () => {
    // 1. initialFrame: 'none' resolves on loadedmetadata once readyState >= 1 && videoWidth > 0
    const h1 = createPlayerHarness({ autoReady: false })
    const p1 = createEvaPlayer(h1.canvas, { initialFrame: 'none' })
    let resolved1 = false
    const load1 = p1.load('https://cdn.example.com/meta-only.mp4').then(m => {
      resolved1 = true
      return m
    })
    while (h1.createdVideos.length < 1) await Promise.resolve()
    const v1 = h1.createdVideos[0]
    const v1El = v1.el as unknown as { readyState: number; videoWidth: number; videoHeight: number; duration: number }
    // readyState=1 with videoWidth=0 must NOT resolve prematurely
    v1El.readyState = 1
    v1El.videoWidth = 0
    v1El.videoHeight = 0
    v1El.duration = 2
    v1.emit('loadedmetadata')
    await new Promise(r => setTimeout(r, 5))
    expect(resolved1).toBe(false)

    // readyState=1 with videoWidth>0 resolves immediately on loadedmetadata (no loadeddata needed)
    v1El.videoWidth = 640
    v1El.videoHeight = 360
    v1.emit('loadedmetadata')
    const meta1 = await load1
    expect(resolved1).toBe(true)
    expect(meta1.size).toEqual({ width: 320, height: 360 })
    expect(meta1.durationMs).toBe(2000)
    expect(p1.status).toBe('ready')
    expect(h1.stats().drawArraysCount).toBe(0)
    await p1.destroy()

    // 2. initialFrame: 'first' still waits for readyState >= 2
    const h2 = createPlayerHarness({ autoReady: false })
    const p2 = createEvaPlayer(h2.canvas, { initialFrame: 'first' })
    let resolved2 = false
    const load2 = p2.load('https://cdn.example.com/first-frame.mp4').then(m => {
      resolved2 = true
      return m
    })
    while (h2.createdVideos.length < 1) await Promise.resolve()
    const v2 = h2.createdVideos[0]
    const v2El = v2.el as unknown as { readyState: number; videoWidth: number; videoHeight: number; duration: number }
    v2El.readyState = 1
    v2El.videoWidth = 640
    v2El.videoHeight = 360
    v2El.duration = 2
    v2.emit('loadedmetadata')
    await new Promise(r => setTimeout(r, 5))
    expect(resolved2).toBe(false)

    v2El.readyState = 2
    v2.emit('loadeddata')
    await load2
    expect(resolved2).toBe(true)
    expect(h2.stats().drawArraysCount).toBe(1)
    await p2.destroy()

    // 3. hevcSrc (when HEVC supported) still waits for readyState >= 2 even with initialFrame: 'none'
    vi.resetModules()
    const h3 = createPlayerHarness({
      autoReady: false,
      onVideoCreated(v) {
        ;(v.el as unknown as { canPlayType: (m: string) => string }).canPlayType = (m: string) =>
          m.includes('hvc1') ? 'probably' : ''
      },
    })
    const { createEvaPlayer: createFresh } = await import('../src/index')
    const p3 = createFresh(h3.canvas, { initialFrame: 'none' })
    let resolved3 = false
    const load3 = p3
      .load({ src: 'https://cdn.example.com/h264.mp4', hevcSrc: 'https://cdn.example.com/hevc.mp4' })
      .then(m => {
        resolved3 = true
        return m
      })
    while (h3.createdVideos.length < 1) await Promise.resolve()
    const v3 = h3.createdVideos[0]
    const v3El = v3.el as unknown as { readyState: number; videoWidth: number; videoHeight: number; duration: number }
    v3El.readyState = 1
    v3El.videoWidth = 640
    v3El.videoHeight = 360
    v3El.duration = 2
    v3.emit('loadedmetadata')
    await new Promise(r => setTimeout(r, 5))
    expect(resolved3).toBe(false)

    v3El.readyState = 2
    v3.emit('loadeddata')
    const meta3 = await load3
    expect(resolved3).toBe(true)
    expect(meta3.isHevc).toBe(true)
    await p3.destroy()
  })

  it('paints Frame 0 and emits start + frame immediately on play() when readyState >= 2, guards AUTOPLAY_BLOCKED, defers when not paintable, and avoids duplicate frames on resume/unsuspend', async () => {
    // 1. Immediate Frame-0 paint on readyState >= 2 before any rVFC/rAF fires, and zero duplicates on resume/unsuspend
    const h1 = createPlayerHarness()
    const p1 = createEvaPlayer(h1.canvas, { loop: true })
    await p1.load('https://cdn.example.com/immediate.mp4')
    const events1: string[] = []
    p1.on('start', () => events1.push('start'))
    p1.on('frame', f => events1.push(`frame:${f.frame}`))

    await p1.play()
    expect(events1).toEqual(['start', 'frame:0'])
    expect(h1.stats().drawArraysCount).toBe(1)

    // pause -> resume and suspend -> unsuspend do NOT emit duplicate frame events
    h1.createdVideos[0].advanceFrame(0.5, 16)
    expect(events1).toEqual(['start', 'frame:0', 'frame:15'])
    p1.pause()
    await p1.resume()
    expect(events1).toEqual(['start', 'frame:0', 'frame:15'])
    p1.suspend()
    await p1.unsuspend()
    expect(events1).toEqual(['start', 'frame:0', 'frame:15'])
    h1.createdVideos[0].advanceFrame(0.533, 32)
    expect(events1).toEqual(['start', 'frame:0', 'frame:15', 'frame:16'])
    await p1.destroy()

    // 2. AUTOPLAY_BLOCKED with readyState >= 2 emits neither start nor frame and paints 0 frames
    const h2 = createPlayerHarness()
    const p2 = createEvaPlayer(h2.canvas, { muted: false })
    await p2.load('https://cdn.example.com/blocked.mp4')
    h2.createdVideos[0].setPlayResult(() =>
      Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }))
    )
    const events2: string[] = []
    p2.on('start', () => events2.push('start'))
    p2.on('frame', f => events2.push(`frame:${f.frame}`))
    await expect(p2.play()).rejects.toSatisfy((e: unknown) => isEvaError(e) && e.code === 'AUTOPLAY_BLOCKED')
    expect(events2).toEqual([])
    expect(h2.stats().drawArraysCount).toBe(0)
    await p2.destroy()

    // 3. If readyState >= 2 but renderNow() returns false (e.g. videoWidth === 0), drawn is NOT latched
    // so the very first actual paintable rAF tick still paints Frame 0 at t=0
    const h3 = createPlayerHarness({ useRVFC: false, autoReady: false })
    const p3 = createEvaPlayer(h3.canvas)
    const load3 = p3.load('https://cdn.example.com/zero-w.mp4')
    while (h3.createdVideos.length < 1) await Promise.resolve()
    const v3 = h3.createdVideos[0]
    const v3El = v3.el as unknown as { readyState: number; videoWidth: number; videoHeight: number; duration: number }
    v3El.readyState = 2
    v3El.videoWidth = 0
    v3El.videoHeight = 360
    v3El.duration = 2
    v3.emit('loadeddata')
    await load3

    const events3: string[] = []
    p3.on('start', () => events3.push('start'))
    p3.on('frame', f => events3.push(`frame:${f.frame}`))
    await p3.play()
    expect(events3).toEqual([])
    expect(h3.stats().drawArraysCount).toBe(0)

    // Once videoWidth becomes valid at the same currentTime=0, rAF paints Frame 0 cleanly
    v3El.videoWidth = 640
    v3.advanceFrame(0, 16)
    expect(events3).toEqual(['start', 'frame:0'])
    expect(h3.stats().drawArraysCount).toBe(1)
    await p3.destroy()
  })

  it('completes cleanly on immediate Frame-0 paint when endFrame === 0 with readyState >= 2 without scheduling orphan callbacks', async () => {
    // 1. rVFC path with loop: false & endFrame: 0
    const h1 = createPlayerHarness({ useRVFC: true })
    const p1 = createEvaPlayer(h1.canvas, { loop: false, endFrame: 0 })
    await p1.load('https://cdn.example.com/ef0.mp4')
    const rvfcSpy = vi.spyOn(
      h1.createdVideos[0].el as unknown as { requestVideoFrameCallback: (...args: unknown[]) => number },
      'requestVideoFrameCallback'
    )
    const events1: string[] = []
    p1.on('start', () => events1.push('start'))
    p1.on('frame', f => events1.push(`frame:${f.frame}`))
    p1.on('end', () => events1.push('end'))

    await p1.play()
    expect(events1).toEqual(['start', 'frame:0', 'end'])
    expect(p1.status).toBe('ended')
    expect(h1.stats().drawArraysCount).toBeGreaterThanOrEqual(1)
    expect(rvfcSpy).not.toHaveBeenCalled()
    await p1.destroy()

    // 2. rAF path with playOnce({ endFrame: 0 })
    const h2 = createPlayerHarness({ useRVFC: false })
    const rafSpy = vi.fn(() => 999)
    vi.stubGlobal('requestAnimationFrame', rafSpy)
    const p2 = createEvaPlayer(h2.canvas)
    await p2.load('https://cdn.example.com/ef0-raf.mp4')
    const outcome = await p2.playOnce({ endFrame: 0 })
    expect(outcome).toEqual({ status: 'ended' })
    expect(p2.status).toBe('ended')
    expect(rafSpy).not.toHaveBeenCalled()
    await p2.destroy()
  })

  it('cache fetchEntry uses res.blob() directly when no storage adapter is configured and res.arrayBuffer() when storage is set', async () => {
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:eva-direct')
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})

    let blobCalls = 0
    let abCalls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        blob: async () => {
          blobCalls += 1
          return new Blob([new Uint8Array([1, 2, 3, 4])], { type: 'video/mp4' })
        },
        arrayBuffer: async () => {
          abCalls += 1
          return new Uint8Array([1, 2, 3, 4]).buffer
        },
      }))
    )

    const cache = createMemoryCache({ maxEntries: 4, maxBytes: 1024 })
    const l1 = await cache.acquire('https://cdn.example.com/no-storage.mp4', { parseMeta: false })
    expect(blobCalls).toBe(1)
    expect(abCalls).toBe(0)
    expect(l1.blob.size).toBe(4)
    l1.release()

    const stored = new Map<string, ArrayBuffer | Blob>()
    const storage: EvaStorageAdapter = {
      get: async k => stored.get(k) ?? null,
      set: async (k, v) => { stored.set(k, v) },
      delete: async k => { stored.delete(k) },
    }
    const l2 = await cache.acquire('https://cdn.example.com/with-storage.mp4', { parseMeta: false, storage })
    expect(blobCalls).toBe(1)
    expect(abCalls).toBe(1)
    expect(stored.get('https://cdn.example.com/with-storage.mp4')).toBeInstanceOf(ArrayBuffer)
    l2.release()
    cache.evict()
  })
})
