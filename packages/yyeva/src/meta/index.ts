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
  readonly fps: number
  readonly videoSize: {readonly width: number; readonly height: number}
  readonly displaySize: {readonly width: number; readonly height: number}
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
type Rec = Record<string, unknown>
const ascii = (s: string): Uint8Array => Uint8Array.from(s, c => c.charCodeAt(0))
const META_START = ascii('yyeffectmp4json[['),
  META_END = ascii(']]yyeffectmp4json')
const HEVC_MARKERS = [ascii('hvc1'), ascii('hev1'), ascii('H.265/HEVC')] as const
const TOP_BOXES = new Set(
  'ftyp moov mdat free skip wide pdin moof mfra styp sidx ssix prft meta meco uuid junk pnot pict'.split(' '),
)
const B64 = new Int8Array(128).fill(-1),
  utf8 = new TextDecoder('utf-8')
for (let i = 0, a = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'; i < 64; i++)
  B64[a.charCodeAt(i)] = i
B64[61] = -2
B64[9] = B64[10] = B64[13] = B64[32] = -3
let cachedInflateZlib: ((compressed: Uint8Array) => Uint8Array) | null = null

function indexOfBytes(hay: Uint8Array, needle: Uint8Array, from = 0): number {
  const nLen = needle.length,
    limit = hay.length - nLen,
    first = needle[0]!
  for (let i = from, pos: number; i <= limit && (pos = hay.indexOf(first, i)) !== -1 && pos <= limit; i = pos + 1) {
    let j = 1
    while (j < nLen && hay[pos + j] === needle[j]) j++
    if (j === nLen) return pos
  }
  return -1
}
const hasHevc = (b: Uint8Array): boolean => HEVC_MARKERS.some(m => indexOfBytes(b, m) !== -1)
const extractMetaB64 = (b: Uint8Array): Uint8Array | null => {
  const s = indexOfBytes(b, META_START),
    from = s + META_START.length,
    e = s === -1 ? -1 : indexOfBytes(b, META_END, from)
  return e === -1 ? null : b.subarray(from, e)
}
function decodeBase64(input: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil((input.length * 3) / 4))
  let outPos = 0,
    buf = 0,
    bits = 0,
    pad = 0
  for (let i = 0; i < input.length; i++) {
    const c = input[i]!,
      v = c < 128 ? B64[c]! : -1
    if (v === -3) continue
    if (v === -2) {
      pad++
      continue
    }
    if (v === -1 || pad > 0) throw new Error('Invalid base64 in EVA metadata')
    buf = (buf << 6) | v
    if ((bits += 6) >= 8) out[outPos++] = (buf >>> (bits -= 8)) & 0xff
  }
  if (bits >= 6 || pad > 2 || (pad > 0 && bits !== pad * 2)) throw new Error('Invalid base64 padding')
  return out.subarray(0, outPos)
}
function readBoxHeader(
  v: DataView,
  off: number,
  rem: number,
  known: boolean,
): {readonly type: string; readonly size: number} | null {
  if (off + 8 > v.byteLength) return null
  const b0 = v.getUint8(off + 4),
    b1 = v.getUint8(off + 5),
    b2 = v.getUint8(off + 6),
    b3 = v.getUint8(off + 7)
  if (b0 < 0x20 || b0 > 0x7e || b1 < 0x20 || b1 > 0x7e || b2 < 0x20 || b2 > 0x7e || b3 < 0x20 || b3 > 0x7e) return null
  const type = String.fromCharCode(b0, b1, b2, b3)
  if (known && !TOP_BOXES.has(type)) return null
  const s32 = v.getUint32(off, false)
  if (s32 === 0) return {type, size: rem}
  if (s32 === 1) {
    if (off + 16 > v.byteLength) return null
    const sz = v.getUint32(off + 8, false) * 4294967296 + v.getUint32(off + 12, false)
    return sz >= 16 && Number.isSafeInteger(sz) ? {type, size: sz} : null
  }
  return s32 >= 8 ? {type, size: s32} : null
}
function walkBoxes(bytes: Uint8Array, onBox: (type: string, start: number, end: number) => void): boolean {
  const total = bytes.byteLength,
    view = new DataView(bytes.buffer, bytes.byteOffset, total)
  let off = 0,
    saw = false
  for (let hdr; off + 8 <= total && (hdr = readBoxHeader(view, off, total - off, off === 0)); ) {
    saw = true
    const end = Math.min(off + hdr.size, total)
    onBox(hdr.type, off, end)
    off = end
  }
  return saw
}
const isBlob = (x: unknown): x is Blob =>
  (typeof Blob !== 'undefined' && x instanceof Blob) ||
  (typeof x === 'object' &&
    x !== null &&
    !(x instanceof ArrayBuffer) &&
    !ArrayBuffer.isView(x) &&
    typeof (x as Blob).slice === 'function' &&
    typeof (x as Blob).size === 'number')
const readBlob = async (b: Blob): Promise<Uint8Array> =>
  new Uint8Array(typeof b.arrayBuffer === 'function' ? await b.arrayBuffer() : await new Response(b).arrayBuffer())

async function inflatePayload(compressed: Uint8Array, custom?: ParseEvaMetaOptions['inflate']): Promise<Uint8Array> {
  if (custom) return custom(compressed)
  if (typeof DecompressionStream !== 'undefined') {
    let ds: DecompressionStream | null = null
    try {
      ds = new DecompressionStream('deflate')
    } catch {
      ds = null
    }
    if (ds) {
      const w = ds.writable.getWriter()
      const read = new Response(ds.readable).arrayBuffer(),
        write = w.write(new Uint8Array(compressed)).then(() => w.close())
      try {
        return new Uint8Array((await Promise.all([read, write]))[0])
      } catch (err) {
        throw err instanceof Error && err.message ? err : new Error('Failed to inflate EVA metadata')
      }
    }
  }
  if (!cachedInflateZlib) cachedInflateZlib = (await import('./inflate')).inflateZlib
  return cachedInflateZlib(compressed)
}
const numOr = (v: unknown, fb: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : fb)
const posOr = (v: unknown, fb: number): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : fb)
const idOr = (v: unknown): number | string => (typeof v === 'number' || typeof v === 'string' ? v : 0)
const scaleModeOf = (r: unknown): EvaScaleMode =>
  r === 'aspectFill' || r === 'cover' || r === 'centerFull'
    ? 'cover'
    : r === 'aspectFit' || r === 'contain' || r === 'centerFit'
      ? 'contain'
      : 'fill'
function toRect(raw: unknown, label: string): EvaRect {
  if (!Array.isArray(raw) || raw.length < 4) throw new Error(`Invalid EVA rect: ${label}`)
  const rect: [number, number, number, number] = [Number(raw[0]), Number(raw[1]), Number(raw[2]), Number(raw[3])]
  if (!rect.every(Number.isFinite)) throw new Error(`Non-finite EVA rect: ${label}`)
  return rect
}
function normalizeMeta(rawJson: unknown, format: 'yyeva' | 'vap', hevcHint: boolean): EvaBinaryMeta {
  if (typeof rawJson !== 'object' || rawJson === null) throw new Error(`Invalid ${format} metadata`)
  const rec = rawJson as Rec,
    isVap = format === 'vap',
    info = (isVap ? rec.info : rec.descript) as Rec | undefined
  if (!info || typeof info !== 'object') throw new Error(`Missing ${isVap ? 'info' : 'descript'}`)
  const rgbFrame = toRect(info.rgbFrame, 'rgbFrame'),
    alphaFrame = toRect(isVap ? (info.aFrame ?? info.alphaFrame) : info.alphaFrame, 'alphaFrame')
  const effects: EvaEffectSlot[] = [],
    effectsByTag = new Map<string, EvaEffectSlot>()
  for (const e of Array.isArray(isVap ? rec.src : rec.effect) ? ((isVap ? rec.src : rec.effect) as Rec[]) : []) {
    const t = String((isVap ? e.srcType : e.effectType) ?? '').toLowerCase()
    const fc =
      typeof e.fontColor === 'string' ? e.fontColor : isVap && typeof e.color === 'string' ? e.color : undefined
    const fs = typeof e.fontSize === 'number' && Number.isFinite(e.fontSize) ? e.fontSize : undefined
    const slot: EvaEffectSlot = {
      id: idOr(isVap ? e.srcId : e.effectId),
      tag: String((isVap ? e.srcTag : e.effectTag) ?? ''),
      type: t === 'txt' || t === 'text' ? 'txt' : 'img',
      scaleMode: scaleModeOf(e.scaleMode ?? e.fitType),
      width: numOr(isVap ? e.w : e.effectWidth, 0),
      height: numOr(isVap ? e.h : e.effectHeight, 0),
      ...(fc !== undefined ? {fontColor: fc} : {}),
      ...(fs !== undefined ? {fontSize: fs} : {}),
    }
    effects.push(slot)
    if (slot.tag && !effectsByTag.has(slot.tag)) effectsByTag.set(slot.tag, slot)
  }
  const frames = new Map<number, readonly EvaFrameEffectPlacement[]>()
  for (const f of Array.isArray(isVap ? rec.frame : rec.datas) ? ((isVap ? rec.frame : rec.datas) as Rec[]) : []) {
    const idx = Number(isVap ? f.i : f.frameIndex)
    if (Number.isFinite(idx))
      frames.set(
        idx,
        (Array.isArray(isVap ? f.obj : f.data) ? ((isVap ? f.obj : f.data) as Rec[]) : []).map(o => ({
          effectId: idOr(isVap ? o.srcId : o.effectId),
          renderFrame: toRect(isVap ? o.frame : o.renderFrame, 'renderFrame'),
          outputFrame: toRect(isVap ? o.mFrame : o.outputFrame, 'outputFrame'),
        })),
      )
  }
  return {
    format,
    version: numOr(isVap ? (info.v ?? info.version) : info.version, 0),
    fps: posOr(info.fps, 30),
    hasAudio: Boolean(info.hasAudio),
    videoSize: {width: numOr(isVap ? info.videoW : info.width, 0), height: numOr(isVap ? info.videoH : info.height, 0)},
    displaySize: isVap
      ? {width: posOr(info.w, rgbFrame[2]), height: posOr(info.h, rgbFrame[3])}
      : {width: rgbFrame[2], height: rgbFrame[3]},
    isEffect: isVap ? (info.isVapx !== undefined ? Boolean(info.isVapx) : effects.length > 0) : Boolean(info.isEffect),
    isHevc: isVap ? Boolean(info.isHevc) : hevcHint,
    rgbFrame,
    alphaFrame,
    effects,
    effectsByTag,
    frames,
  }
}

export function normalizeVapMeta(rawJson: unknown): EvaBinaryMeta {
  return normalizeMeta(rawJson, 'vap', false)
}
export function inspectEvaBuffer(input: ArrayBuffer | Uint8Array): EvaContainerSummary {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  let mdatBytes = 0,
    moovBytes = 0,
    hasEmbeddedMeta = false,
    isHevc = false
  walkBoxes(bytes, (type, s, e) => {
    if (type === 'mdat') {
      mdatBytes += e - s
      return
    }
    if (type === 'moov') moovBytes += e - s
    const box = bytes.subarray(s, e)
    if (!hasEmbeddedMeta) hasEmbeddedMeta = indexOfBytes(box, META_START) !== -1
    if (!isHevc) isHevc = hasHevc(box)
  })
  return {byteLength: bytes.byteLength, mdatBytes, moovBytes, hasEmbeddedMeta, isHevc}
}
export async function parseEvaMeta(
  input: ArrayBuffer | Uint8Array | Blob | File,
  options?: ParseEvaMetaOptions,
): Promise<EvaBinaryMeta | null> {
  let b64: Uint8Array | null = null,
    isHevc = false
  const scan = (box: Uint8Array): void => {
    if (!b64) b64 = extractMetaB64(box)
    if (!isHevc) isHevc = hasHevc(box)
  }
  if (isBlob(input)) {
    const total = input.size
    let off = 0,
      saw = false
    while (off + 8 <= total) {
      const hb = await readBlob(input.slice(off, Math.min(off + 16, total)))
      const hdr = readBoxHeader(new DataView(hb.buffer, hb.byteOffset, hb.byteLength), 0, total - off, off === 0)
      if (!hdr) break
      saw = true
      const end = Math.min(off + hdr.size, total)
      if (hdr.type !== 'mdat')
        scan(end - off <= hb.byteLength ? hb.subarray(0, end - off) : await readBlob(input.slice(off, end)))
      off = end
    }
    if (!saw && total > 0) scan(await readBlob(input))
  } else {
    const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
    if (
      !walkBoxes(bytes, (t, s, e) => {
        if (t !== 'mdat') scan(bytes.subarray(s, e))
      }) &&
      bytes.byteLength > 0
    )
      scan(bytes)
  }
  return b64
    ? normalizeMeta(JSON.parse(utf8.decode(await inflatePayload(decodeBase64(b64), options?.inflate))), 'yyeva', isHevc)
    : null
}
export async function fetchEvaMeta(
  url: string,
  options?: {readonly signal?: AbortSignal},
): Promise<EvaBinaryMeta | null> {
  const res = await fetch(url, options?.signal ? {signal: options.signal} : undefined)
  if (!res.ok) throw new Error(`Failed to fetch EVA metadata: HTTP ${res.status}`)
  return parseEvaMeta(await res.arrayBuffer())
}
