import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { constants as zlibConstants, deflateSync, inflateSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  fetchEvaMeta,
  inspectEvaBuffer,
  normalizeVapMeta,
  parseEvaMeta,
  type EvaBinaryMeta,
} from '../src/meta'
import { inflateZlib } from '../src/meta/inflate'

const REPO_ROOT = resolve(import.meta.dirname, '../../..')
const FIXTURES = {
  fh264: resolve(REPO_ROOT, 'projects/es5-demo/public/fh-264.mp4'),
  fh265: resolve(REPO_ROOT, 'projects/es5-demo/public/fh-265.mp4'),
  m64: resolve(REPO_ROOT, 'projects/es5-demo/public/m64.mp4'),
  music: resolve(REPO_ROOT, 'projects/hevc/public/music.mp4'),
  stage2: resolve(REPO_ROOT, 'projects/es5-demo/public/stage2.mp4'),
  noMusic: resolve(REPO_ROOT, 'projects/es5-demo/public/no-music.mp4'),
} as const

interface V2RawJson {
  descript: {
    width: number
    height: number
    isEffect: number
    version: number
    rgbFrame: [number, number, number, number]
    alphaFrame: [number, number, number, number]
    fps: number
    hasAudio?: boolean
  }
  effect: Array<{
    effectWidth: number
    effectHeight: number
    effectId: number | string
    effectTag: string
    effectType: string
    fontColor?: string
    fontSize?: number
    scaleMode?: string
  }>
  datas: Array<{
    frameIndex: number
    data: Array<{
      renderFrame: [number, number, number, number]
      effectId: number | string
      outputFrame: [number, number, number, number]
    }>
  }>
}

function readFixture(key: keyof typeof FIXTURES): Uint8Array<ArrayBuffer> {
  const buf = readFileSync(FIXTURES[key])
  const out = new Uint8Array(buf.byteLength)
  out.set(buf)
  return out
}

function decodeV2Reference(buf: Uint8Array): { compressed: Uint8Array; rawUtf8: Uint8Array; json: V2RawJson } {
  const str = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength).toString('latin1')
  const match = str.match(/yyeffectmp4json\[\[(.*?)\]\]yyeffectmp4json/)
  if (!match?.[1]) throw new Error('Expected yyeffectmp4json marker in fixture')
  const compressed = new Uint8Array(Buffer.from(match[1], 'base64'))
  const rawUtf8 = new Uint8Array(inflateSync(compressed))
  const json = JSON.parse(Buffer.from(rawUtf8).toString('utf8')) as V2RawJson
  return { compressed, rawUtf8, json }
}

function makeBox(type: string, payload: Uint8Array, useLargeSize = false): Uint8Array {
  const headerSize = useLargeSize ? 16 : 8
  const total = headerSize + payload.byteLength
  const out = new Uint8Array(total)
  const view = new DataView(out.buffer)
  if (useLargeSize) {
    view.setUint32(0, 1, false)
    view.setUint32(8, Math.floor(total / 4294967296), false)
    view.setUint32(12, total >>> 0, false)
  } else {
    view.setUint32(0, total, false)
  }
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(payload, headerSize)
  return out
}

function concatBytes(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const total = parts.reduce((sum, p) => sum + p.byteLength, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.byteLength
  }
  return out
}

function mapExpectedScaleMode(raw?: string): 'cover' | 'contain' | 'fill' {
  if (raw === 'aspectFill') return 'cover'
  if (raw === 'aspectFit') return 'contain'
  return 'fill'
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('inflateZlib (RFC 1950 + RFC 1951 pure-TS fallback)', () => {
  it('inflates empty, stored, fixed Huffman, and dynamic Huffman blocks', () => {
    const empty = new Uint8Array(deflateSync(Buffer.alloc(0)))
    expect(inflateZlib(empty)).toEqual(new Uint8Array(0))

    const sample = Buffer.from('EVA-v3-metadata-'.repeat(400) + 'end-marker-12345')

    const stored = new Uint8Array(deflateSync(sample, { level: 0 }))
    expect(Buffer.from(inflateZlib(stored))).toEqual(sample)

    const fixed = new Uint8Array(deflateSync(sample, { level: 6, strategy: zlibConstants.Z_FIXED }))
    expect(Buffer.from(inflateZlib(fixed))).toEqual(sample)

    const dynamic = new Uint8Array(deflateSync(sample, { level: 9 }))
    expect(Buffer.from(inflateZlib(dynamic))).toEqual(sample)
  })

  it('handles overlapping LZ77 back-references and multi-block payloads > 64KB', () => {
    const big = new Uint8Array(70_000)
    big.fill(0x41, 0, 20_000)
    let seed = 0x12345678
    for (let i = 20_000; i < 55_000; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      big[i] = seed & 0xff
    }
    for (let i = 55_000; i < 70_000; i++) big[i] = (i % 7) + 33

    const compressed = new Uint8Array(deflateSync(big, { level: 6 }))
    expect(inflateZlib(compressed)).toEqual(big)
  })

  it('matches Node zlib.inflateSync byte-for-byte on all 4 real metadata MP4 payloads', () => {
    for (const key of ['fh264', 'fh265', 'm64', 'music'] as const) {
      const { compressed, rawUtf8 } = decodeV2Reference(readFixture(key))
      expect(inflateZlib(compressed)).toEqual(rawUtf8)
    }
  })

  it('throws on invalid zlib header, preset dictionary, bad checksum, or truncated data', () => {
    const valid = new Uint8Array(deflateSync(Buffer.from('{"ok":true}')))

    expect(() => inflateZlib(new Uint8Array(3))).toThrow()

    const badMethod = valid.slice()
    badMethod[0] = 0x79
    expect(() => inflateZlib(badMethod)).toThrow()

    const fdict = valid.slice()
    fdict[0] = 0x78
    fdict[1] = 0xbb // valid FCHECK with FDICT bit set
    expect(() => inflateZlib(fdict)).toThrow()

    const badChecksum = valid.slice()
    badChecksum[badChecksum.length - 1]! ^= 0xff
    expect(() => inflateZlib(badChecksum)).toThrow()

    expect(() => inflateZlib(valid.subarray(0, valid.length - 2))).toThrow()
  })
})

describe('inspectEvaBuffer', () => {
  it('inspects all 6 real MP4 fixtures with exact box byte accounting and HEVC/meta detection', () => {
    expect(inspectEvaBuffer(readFixture('fh264'))).toEqual({
      byteLength: 1_100_625,
      mdatBytes: 1_095_804,
      moovBytes: 4_781,
      hasEmbeddedMeta: true,
      isHevc: false,
    })
    expect(inspectEvaBuffer(readFixture('fh265'))).toEqual({
      byteLength: 528_631,
      mdatBytes: 521_229,
      moovBytes: 7_366,
      hasEmbeddedMeta: true,
      isHevc: true,
    })
    expect(inspectEvaBuffer(readFixture('m64'))).toEqual({
      byteLength: 30_654,
      mdatBytes: 26_290,
      moovBytes: 4_324,
      hasEmbeddedMeta: true,
      isHevc: false,
    })
    expect(inspectEvaBuffer(readFixture('music'))).toEqual({
      byteLength: 381_399,
      mdatBytes: 371_957,
      moovBytes: 9_402,
      hasEmbeddedMeta: true,
      isHevc: false,
    })
    expect(inspectEvaBuffer(readFixture('stage2'))).toEqual({
      byteLength: 424_105,
      mdatBytes: 422_669,
      moovBytes: 1_396,
      hasEmbeddedMeta: false,
      isHevc: false,
    })
    expect(inspectEvaBuffer(readFixture('noMusic'))).toEqual({
      byteLength: 1_939_427,
      mdatBytes: 1_935_462,
      moovBytes: 3_886,
      hasEmbeddedMeta: false,
      isHevc: false,
    })
  })

  it('walks 64-bit largesize boxes and ignores fake markers inside mdat', () => {
    const ftyp = makeBox('ftyp', new TextEncoder().encode('isom\0\0\0\0'))
    const fakeMdatPayload = new TextEncoder().encode('yyeffectmp4json[[AAAA]]yyeffectmp4json hvc1 hev1 H.265/HEVC')
    const mdat64 = makeBox('mdat', fakeMdatPayload, true)
    const moov = makeBox('moov', new TextEncoder().encode('avc1-track-only'))
    const mp4 = concatBytes(ftyp, mdat64, moov)

    expect(inspectEvaBuffer(mp4)).toEqual({
      byteLength: mp4.byteLength,
      mdatBytes: mdat64.byteLength,
      moovBytes: moov.byteLength,
      hasEmbeddedMeta: false,
      isHevc: false,
    })

    // Detect hvc1 in non-mdat moov box even after a 64-bit mdat
    const hevcMoov = makeBox('moov', new TextEncoder().encode('trak-stsd-hvc1-box'))
    const hevcMp4 = concatBytes(ftyp, mdat64, hevcMoov)
    expect(inspectEvaBuffer(hevcMp4.buffer).isHevc).toBe(true)

    // Box with size=0 extends to EOF
    const zeroSizeMoov = new Uint8Array(8 + 16)
    zeroSizeMoov.set(new TextEncoder().encode('moovhev1-eof-box----'), 4)
    const zeroSizeMp4 = concatBytes(ftyp, zeroSizeMoov)
    const zeroSummary = inspectEvaBuffer(zeroSizeMp4)
    expect(zeroSummary.moovBytes).toBe(zeroSizeMoov.byteLength)
    expect(zeroSummary.isHevc).toBe(true)
  })

  it('supports Uint8Array views with non-zero byteOffset and handles truncated/corrupted inputs', () => {
    const fh265 = readFixture('fh265')
    const padded = new Uint8Array(fh265.byteLength + 32)
    padded.set(fh265, 17)
    const view = padded.subarray(17, 17 + fh265.byteLength)

    expect(inspectEvaBuffer(view)).toEqual({
      byteLength: fh265.byteLength,
      mdatBytes: 521_229,
      moovBytes: 7_366,
      hasEmbeddedMeta: true,
      isHevc: true,
    })

    expect(inspectEvaBuffer(new Uint8Array(0))).toEqual({
      byteLength: 0,
      mdatBytes: 0,
      moovBytes: 0,
      hasEmbeddedMeta: false,
      isHevc: false,
    })

    // Invalid size (< 8) and non-MP4 noise must exit safely
    const corrupt = new Uint8Array([0, 0, 0, 4, 0x66, 0x74, 0x79, 0x70, 1, 2, 3, 4])
    expect(inspectEvaBuffer(corrupt)).toEqual({
      byteLength: 12,
      mdatBytes: 0,
      moovBytes: 0,
      hasEmbeddedMeta: false,
      isHevc: false,
    })
  })
})

describe('parseEvaMeta', () => {
  it.each([
    { key: 'fh264' as const, expectHevc: false },
    { key: 'fh265' as const, expectHevc: true },
    { key: 'm64' as const, expectHevc: false },
    { key: 'music' as const, expectHevc: false },
  ])('matches v2 zlib-decoded JSON field-by-field on $key.mp4', async ({ key, expectHevc }) => {
    const bytes = readFixture(key)
    const { json: v2 } = decodeV2Reference(bytes)

    const meta = await parseEvaMeta(bytes)
    expect(meta).not.toBeNull()
    const m = meta as EvaBinaryMeta

    expect(m.format).toBe('yyeva')
    expect(m.version).toBe(v2.descript.version)
    expect(m.videoSize).toEqual({ width: v2.descript.width, height: v2.descript.height })
    expect(m.displaySize).toEqual({ width: v2.descript.rgbFrame[2], height: v2.descript.rgbFrame[3] })
    expect(m.fps).toBe(v2.descript.fps)
    expect(m.hasAudio).toBe(Boolean(v2.descript.hasAudio))
    expect(m.isEffect).toBe(Boolean(v2.descript.isEffect))
    expect(m.isHevc).toBe(expectHevc)
    expect(m.rgbFrame).toEqual(v2.descript.rgbFrame)
    expect(m.alphaFrame).toEqual(v2.descript.alphaFrame)

    // Verify every effect slot and effectsByTag lookup
    expect(m.effects).toHaveLength(v2.effect.length)
    v2.effect.forEach((rawEff, idx) => {
      const slot = m.effects[idx]!
      expect(slot.id).toBe(rawEff.effectId)
      expect(slot.tag).toBe(rawEff.effectTag)
      expect(slot.type).toBe(rawEff.effectType === 'txt' ? 'txt' : 'img')
      expect(slot.width).toBe(rawEff.effectWidth)
      expect(slot.height).toBe(rawEff.effectHeight)
      expect(slot.scaleMode).toBe(mapExpectedScaleMode(rawEff.scaleMode))
      expect(slot.fontColor).toBe(rawEff.fontColor)
      expect(slot.fontSize).toBe(rawEff.fontSize)
      expect(m.effectsByTag.get(rawEff.effectTag)?.tag).toBe(rawEff.effectTag)
    })

    // Verify every single frame in O(1) frames Map
    expect(m.frames.size).toBe(v2.datas.length)
    for (const rawFrame of v2.datas) {
      const placements = m.frames.get(rawFrame.frameIndex)
      expect(placements).toBeDefined()
      expect(placements).toHaveLength(rawFrame.data.length)
      rawFrame.data.forEach((rawItem, idx) => {
        expect(placements![idx]).toEqual({
          effectId: rawItem.effectId,
          renderFrame: rawItem.renderFrame,
          outputFrame: rawItem.outputFrame,
        })
      })
    }
  })

  it('returns null for normal dual-channel MP4s without embedded metadata', async () => {
    expect(await parseEvaMeta(readFixture('stage2'))).toBeNull()
    expect(await parseEvaMeta(readFixture('noMusic'))).toBeNull()
  })

  it('reads < 3% of file bytes via Blob.slice() on fh-264.mp4 without loading mdat', async () => {
    const bytes = readFixture('fh264')
    const blob = new Blob([bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)])
    const origSlice = blob.slice.bind(blob)
    let bytesSliced = 0
    const sliceSpy = vi.spyOn(blob, 'slice').mockImplementation((start = 0, end = blob.size, contentType) => {
      const s = Math.max(0, start)
      const e = Math.min(blob.size, end)
      bytesSliced += Math.max(0, e - s)
      return origSlice(start, end, contentType)
    })

    const blobMeta = await parseEvaMeta(blob)
    const bufMeta = await parseEvaMeta(bytes)

    expect(sliceSpy).toHaveBeenCalled()
    expect(bytesSliced / blob.size).toBeLessThan(0.03)
    expect(blobMeta).toEqual(bufMeta)

    // File subclass behaves identically
    const file = new File([bytes], 'fh-264.mp4', { type: 'video/mp4' })
    expect(await parseEvaMeta(file)).toEqual(bufMeta)
  })

  it('parses Blob with a 64-bit largesize mdat box followed by moov metadata', async () => {
    const { compressed } = decodeV2Reference(readFixture('m64'))
    const b64 = Buffer.from(compressed).toString('base64')
    const ftyp = makeBox('ftyp', new TextEncoder().encode('isom\0\0\0\0'))
    const bigMdat = makeBox('mdat', new Uint8Array(64 * 1024), true)
    const moov = makeBox('moov', new TextEncoder().encode(`udta yyeffectmp4json[[${b64}]]yyeffectmp4json`))
    const synthetic = concatBytes(ftyp, bigMdat, moov)

    const blob = new Blob([synthetic])
    const origSlice = blob.slice.bind(blob)
    let sliced = 0
    vi.spyOn(blob, 'slice').mockImplementation((start = 0, end = blob.size, ct) => {
      sliced += Math.max(0, Math.min(blob.size, end) - Math.max(0, start))
      return origSlice(start, end, ct)
    })

    const meta = await parseEvaMeta(blob)
    expect(meta?.effects.map((e) => e.tag)).toEqual(['a1', 'a2'])
    expect(sliced).toBeLessThan(moov.byteLength + 128)
  })

  it('produces byte-for-byte identical inflated JSON and EvaBinaryMeta across DecompressionStream and pure-TS inflateZlib', async () => {
    for (const key of ['fh264', 'fh265', 'm64', 'music'] as const) {
      const bytes = readFixture(key)
      const { compressed } = decodeV2Reference(bytes)

      // Byte-for-byte JSON comparison between native DecompressionStream and pure-TS inflateZlib
      const ds = new DecompressionStream('deflate')
      const writer = ds.writable.getWriter()
      const readAll = new Response(ds.readable).arrayBuffer()
      const [nativeAb] = await Promise.all([
        readAll,
        writer.write(new Uint8Array(compressed)).then(() => writer.close()),
      ])
      expect(inflateZlib(compressed)).toEqual(new Uint8Array(nativeAb))

      // 1. Native DecompressionStream
      expect(typeof globalThis.DecompressionStream).toBe('function')
      const nativeMeta = await parseEvaMeta(bytes)

      // 2. Lazy import('./inflate') fallback when DecompressionStream is unavailable
      vi.stubGlobal('DecompressionStream', undefined)
      const fallbackMeta = await parseEvaMeta(bytes)
      vi.unstubAllGlobals()

      // 3. Explicit custom inflate hook
      const customInflate = vi.fn((c: Uint8Array) => inflateZlib(c))
      const customMeta = await parseEvaMeta(bytes, { inflate: customInflate })

      expect(customInflate).toHaveBeenCalledTimes(1)
      expect(fallbackMeta).toEqual(nativeMeta)
      expect(customMeta).toEqual(nativeMeta)
    }
  })

  it('falls back to lazy pure-TS inflateZlib when new DecompressionStream("deflate") throws synchronously', async () => {
    const bytes = readFixture('fh264')
    const expected = await parseEvaMeta(bytes)

    vi.stubGlobal(
      'DecompressionStream',
      class ThrowingDecompressionStream {
        constructor() {
          throw new TypeError('Unsupported compression format: deflate')
        }
      }
    )

    const fallbackMeta = await parseEvaMeta(bytes)
    expect(fallbackMeta).toEqual(expected)
  })

  it('falls back to full scan only when input has no valid MP4 box header, and ignores fake metadata in mdat', async () => {
    const { compressed } = decodeV2Reference(readFixture('fh264'))
    const b64 = Buffer.from(compressed).toString('base64')
    const rawPayload = new TextEncoder().encode(`prefix yyeffectmp4json[[${b64}]]yyeffectmp4json suffix`)

    const rawMeta = await parseEvaMeta(rawPayload)
    expect(rawMeta?.effects[0]?.tag).toBe('anchor_nick')

    // Same marker hidden inside mdat of a valid MP4 MUST be skipped
    const mp4WithFakeMdat = concatBytes(
      makeBox('ftyp', new TextEncoder().encode('isom\0\0\0\0')),
      makeBox('mdat', rawPayload),
      makeBox('moov', new TextEncoder().encode('avc1'))
    )
    expect(await parseEvaMeta(mp4WithFakeMdat)).toBeNull()
  })

  it('handles truncated buffers cleanly and rejects corrupted embedded payloads', async () => {
    const fh264 = readFixture('fh264')
    // Truncated before moov completes
    expect(await parseEvaMeta(fh264.subarray(0, 1024))).toBeNull()
    expect(await parseEvaMeta(new Uint8Array(0))).toBeNull()

    // Corrupted base64 inside markers
    const badB64 = concatBytes(
      makeBox('ftyp', new TextEncoder().encode('isom\0\0\0\0')),
      makeBox('moov', new TextEncoder().encode('yyeffectmp4json[[!!!not-base64!!!]]yyeffectmp4json'))
    )
    await expect(parseEvaMeta(badB64)).rejects.toThrow()

    // Valid base64 but corrupted zlib bytes inside markers
    const badZlib = concatBytes(
      makeBox('ftyp', new TextEncoder().encode('isom\0\0\0\0')),
      makeBox('moov', new TextEncoder().encode(`yyeffectmp4json[[${Buffer.from([0x78, 0x9c, 0xff, 0xff, 0xff, 0xff]).toString('base64')}]]yyeffectmp4json`))
    )
    await expect(parseEvaMeta(badZlib)).rejects.toThrow()

    // Valid zlib but invalid JSON inside markers
    const badJsonCompressed = deflateSync(Buffer.from('{not valid json'))
    const badJson = concatBytes(
      makeBox('ftyp', new TextEncoder().encode('isom\0\0\0\0')),
      makeBox('moov', new TextEncoder().encode(`yyeffectmp4json[[${badJsonCompressed.toString('base64')}]]yyeffectmp4json`))
    )
    await expect(parseEvaMeta(badJson)).rejects.toThrow()
  })
})

describe('normalizeVapMeta', () => {
  it('normalizes VAP info/src/frame JSON into EvaBinaryMeta with O(1) frames Map and scaleMode mapping', () => {
    const vapJson = {
      info: {
        v: 2,
        videoW: 1500,
        videoH: 800,
        w: 750,
        h: 800,
        fps: 25,
        isVapx: 1,
        rgbFrame: [0, 0, 750, 800],
        aFrame: [750, 0, 750, 800],
        hasAudio: true,
      },
      src: [
        { srcId: 's1', srcTag: 'avatar', srcType: 'image', w: 120, h: 120, scaleMode: 'aspectFill' },
        { srcId: 's2', srcTag: 'badge', srcType: 'img', w: 80, h: 80, fitType: 'centerFit' },
        { srcId: 's3', srcTag: 'nick', srcType: 'text', w: 200, h: 36, color: '#ffffff', fontSize: 24 },
      ],
      frame: [
        {
          i: 0,
          obj: [
            { srcId: 's1', frame: [10, 20, 120, 120], mFrame: [800, 10, 120, 120] },
            { srcId: 's3', frame: [140, 50, 200, 36], mFrame: [800, 140, 200, 36] },
          ],
        },
        {
          i: 12,
          obj: [{ srcId: 's2', frame: [300, 300, 80, 80], mFrame: [950, 10, 80, 80] }],
        },
      ],
    }

    const meta = normalizeVapMeta(vapJson)
    expect(meta.format).toBe('vap')
    expect(meta.version).toBe(2)
    expect(meta.videoSize).toEqual({ width: 1500, height: 800 })
    expect(meta.displaySize).toEqual({ width: 750, height: 800 })
    expect(meta.fps).toBe(25)
    expect(meta.hasAudio).toBe(true)
    expect(meta.isEffect).toBe(true)
    expect(meta.isHevc).toBe(false)
    expect(meta.rgbFrame).toEqual([0, 0, 750, 800])
    expect(meta.alphaFrame).toEqual([750, 0, 750, 800])

    expect(meta.effects).toEqual([
      { id: 's1', tag: 'avatar', type: 'img', width: 120, height: 120, scaleMode: 'cover' },
      { id: 's2', tag: 'badge', type: 'img', width: 80, height: 80, scaleMode: 'contain' },
      { id: 's3', tag: 'nick', type: 'txt', width: 200, height: 36, scaleMode: 'fill', fontColor: '#ffffff', fontSize: 24 },
    ])
    expect(meta.effectsByTag.get('avatar')?.scaleMode).toBe('cover')
    expect(meta.effectsByTag.get('nick')?.fontColor).toBe('#ffffff')

    expect(meta.frames.size).toBe(2)
    expect(meta.frames.get(0)).toEqual([
      { effectId: 's1', renderFrame: [10, 20, 120, 120], outputFrame: [800, 10, 120, 120] },
      { effectId: 's3', renderFrame: [140, 50, 200, 36], outputFrame: [800, 140, 200, 36] },
    ])
    expect(meta.frames.get(12)).toEqual([
      { effectId: 's2', renderFrame: [300, 300, 80, 80], outputFrame: [950, 10, 80, 80] },
    ])
    expect(meta.frames.get(99)).toBeUndefined()
  })

  it('rejects malformed VAP JSON', () => {
    expect(() => normalizeVapMeta(null)).toThrow()
    expect(() => normalizeVapMeta({})).toThrow()
    expect(() => normalizeVapMeta({ info: { rgbFrame: [0, 0] } })).toThrow()
  })
})

describe('fetchEvaMeta', () => {
  it('fetches MP4 bytes with AbortSignal and parses embedded metadata', async () => {
    const bytes = readFixture('m64')
    const controller = new AbortController()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), { status: 200 })
    )

    const meta = await fetchEvaMeta('https://cdn.example.com/m64.mp4', { signal: controller.signal })
    expect(fetchSpy).toHaveBeenCalledWith('https://cdn.example.com/m64.mp4', { signal: controller.signal })
    expect(meta?.effects.map((e) => e.tag)).toEqual(['a1', 'a2'])
  })

  it('throws when HTTP response is not ok', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }))
    await expect(fetchEvaMeta('https://cdn.example.com/missing.mp4')).rejects.toThrow(/404/)
  })
})

describe('Zero-DOM Node execution guarantee', () => {
  it('runs in pure Node without window/document/navigator and contains no DOM globals in meta source', () => {
    expect(typeof (globalThis as Record<string, unknown>).window).toBe('undefined')
    expect(typeof (globalThis as Record<string, unknown>).document).toBe('undefined')

    const metaSrc = readFileSync(resolve(import.meta.dirname, '../src/meta/index.ts'), 'utf8')
    const inflateSrc = readFileSync(resolve(import.meta.dirname, '../src/meta/inflate.ts'), 'utf8')
    const combined = `${metaSrc}\n${inflateSrc}`

    for (const forbidden of ['window', 'document', 'navigator', 'FileReader', 'HTMLElement', 'atob']) {
      expect(combined).not.toMatch(new RegExp(`\\b${forbidden}\\b`))
    }
  })
})
