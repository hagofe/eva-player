import {EvaError, toEvaError} from './error'
import {parseEvaMeta} from './meta/index'
import type {
  EvaAlphaDirection,
  EvaAssetMeta,
  EvaBinaryMeta,
  EvaEffectSlot,
  EvaMemoryCacheOptions,
  EvaStorageAdapter,
} from './types'

interface CacheEntry {
  readonly key: string
  readonly blob: Blob
  readonly bytes: number
  binaryMeta: EvaBinaryMeta | null
  metaParsed: boolean
  objectUrl: string | null
  refCount: number
  evicted: boolean
}

export interface CacheLease {
  readonly objectUrl: string
  readonly binaryMeta: EvaBinaryMeta | null
  readonly blob: Blob
  release(): void
}
export interface CacheAcquireOptions {
  readonly parseMeta: boolean
  readonly signal?: AbortSignal
  readonly storage?: EvaStorageAdapter | false
}
export interface EvaMemoryCache {
  peek(key: string): boolean
  acquire(key: string, options: CacheAcquireOptions): Promise<CacheLease>
  loadEntry(key: string, options: CacheAcquireOptions): Promise<{readonly binaryMeta: EvaBinaryMeta | null}>
  evict(key?: string): void
}

export function buildAssetMeta(
  bm: EvaBinaryMeta | null,
  video: HTMLVideoElement | null,
  fallbackAlpha: EvaAlphaDirection,
  usedHevc: boolean,
): EvaAssetMeta {
  const vW = bm?.videoSize.width || video?.videoWidth || 0
  const vH = bm?.videoSize.height || video?.videoHeight || 0
  const fps = bm?.fps || 30
  let frameCount = 0,
    durationMs = 0
  if (video && Number.isFinite(video.duration) && video.duration > 0) {
    durationMs = Math.round(video.duration * 1000)
    frameCount = Math.max(1, Math.round(video.duration * fps))
  } else if (bm && bm.frames.size > 0) {
    for (const idx of bm.frames.keys()) if (idx + 1 > frameCount) frameCount = idx + 1
    durationMs = Math.round((frameCount / fps) * 1000)
  }
  const slots: Record<string, EvaEffectSlot> = {},
    effectKeys: string[] = []
  if (bm)
    for (const s of bm.effects)
      if (s.tag) {
        effectKeys.push(s.tag)
        if (!slots[s.tag]) slots[s.tag] = s
      }
  return {
    size: bm ? {width: bm.displaySize.width, height: bm.displaySize.height} : {width: vW >> 1, height: vH},
    videoSize: {width: vW, height: vH},
    fps,
    frameCount,
    lastFrame: Math.max(0, frameCount - 1),
    durationMs,
    alphaDirection: bm ? (bm.alphaFrame[0] < bm.rgbFrame[0] ? 'left' : 'right') : fallbackAlpha,
    hasAudio: bm?.hasAudio ?? false,
    hasEffects: Boolean(bm && (bm.isEffect || bm.effects.length > 0)),
    isHevc: bm?.isHevc ?? usedHevc,
    effectKeys,
    slots,
  }
}

const revokeEntry = (e: CacheEntry) => {
  if (e.objectUrl) {
    try {
      URL.revokeObjectURL(e.objectUrl)
    } catch {}
    e.objectUrl = null
  }
}

function withSignal<T>(p: Promise<T>, sig: AbortSignal | undefined, src: string): Promise<T> {
  if (!sig) return p
  if (sig.aborted) return Promise.reject(new EvaError('ABORTED', 'Aborted', {src}))
  return new Promise<T>((res, rej) => {
    const onAb = () => rej(new EvaError('ABORTED', 'Aborted', {src}))
    sig.addEventListener?.('abort', onAb, {once: true})
    p.then(
      v => {
        sig.removeEventListener?.('abort', onAb)
        res(v)
      },
      e => {
        sig.removeEventListener?.('abort', onAb)
        rej(e)
      },
    )
  })
}

export function createMemoryCache(options: EvaMemoryCacheOptions = {}): EvaMemoryCache {
  const maxEntries = Math.max(1, options.maxEntries ?? 12)
  const maxBytes = Math.max(1, options.maxBytes ?? 24 * 1024 * 1024)
  const entries = new Map<string, CacheEntry>()
  const inFlight = new Map<string, Promise<CacheEntry>>()
  let totalBytes = 0

  const evictEntry = (e: CacheEntry) => {
    if (entries.delete(e.key)) totalBytes -= e.bytes
    e.evicted = true
    if (e.refCount <= 0) revokeEntry(e)
  }
  const prune = () => {
    for (const e of [...entries.values()]) {
      if (entries.size <= maxEntries && totalBytes <= maxBytes) break
      if (e.refCount <= 0) evictEntry(e)
    }
  }
  const parseEntry = async (e: CacheEntry) => {
    if (e.metaParsed) return
    try {
      e.binaryMeta = await parseEvaMeta(e.blob)
      e.metaParsed = true
    } catch (err) {
      throw toEvaError(err, 'META_PARSE_FAILED', e.key)
    }
  }

  async function fetchEntry(key: string, opts: CacheAcquireOptions): Promise<CacheEntry> {
    const st = opts.storage || null
    let blob: Blob | null = null
    if (st) {
      try {
        const hit = await st.get(key)
        if (hit) blob = hit instanceof Blob ? hit : new Blob([hit], {type: 'video/mp4'})
      } catch {}
    }
    if (!blob) {
      const res = await fetch(key)
      if (!res.ok) throw new EvaError('LOAD_FAILED', `HTTP ${res.status}`, {src: key})
      if (st) {
        const ab = await res.arrayBuffer()
        Promise.resolve(st.set(key, ab)).catch(() => {})
        blob = new Blob([ab], {type: 'video/mp4'})
      } else blob = await res.blob()
    }
    const entry: CacheEntry = {
      key,
      blob,
      bytes: blob.size,
      binaryMeta: null,
      metaParsed: false,
      objectUrl: null,
      refCount: 0,
      evicted: false,
    }
    if (opts.parseMeta) await parseEntry(entry)
    entries.set(key, entry)
    totalBytes += entry.bytes
    return entry
  }

  async function getEntry(key: string, opts: CacheAcquireOptions): Promise<CacheEntry> {
    if (opts.signal?.aborted) throw new EvaError('ABORTED', 'Aborted', {src: key})
    const hit = entries.get(key)
    if (hit) {
      entries.delete(key)
      entries.set(key, hit)
      if (opts.parseMeta && !hit.metaParsed) await withSignal(parseEntry(hit), opts.signal, key)
      return hit
    }
    let pending = inFlight.get(key)
    if (!pending) {
      pending = fetchEntry(key, opts).finally(() => {
        if (inFlight.get(key) === pending) inFlight.delete(key)
      })
      inFlight.set(key, pending)
    }
    const entry = await withSignal(pending, opts.signal, key)
    if (opts.parseMeta && !entry.metaParsed) await withSignal(parseEntry(entry), opts.signal, key)
    return entry
  }

  return {
    peek: k => entries.has(k),
    async loadEntry(k, o) {
      const e = await getEntry(k, o)
      prune()
      return {binaryMeta: e.binaryMeta}
    },
    async acquire(k, o) {
      const e = await getEntry(k, o)
      e.refCount += 1
      if (!e.objectUrl) e.objectUrl = URL.createObjectURL(e.blob)
      prune()
      let done = false
      return {
        objectUrl: e.objectUrl,
        binaryMeta: e.binaryMeta,
        blob: e.blob,
        release() {
          if (done) return
          done = true
          e.refCount = Math.max(0, e.refCount - 1)
          if (e.refCount === 0) e.evicted ? revokeEntry(e) : prune()
        },
      }
    },
    evict(k) {
      if (k !== undefined) {
        const e = entries.get(k)
        if (e) evictEntry(e)
        return
      }
      for (const e of [...entries.values()]) evictEntry(e)
    },
  }
}

export const defaultEvaCache = createMemoryCache()
