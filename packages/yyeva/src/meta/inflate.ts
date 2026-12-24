const LEN_BASE = new Uint16Array([
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258,
])
const LEN_EXTRA = new Uint8Array([
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
])
const DIST_BASE = new Uint16Array([
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145,
  8193, 12289, 16385, 24577,
])
const DIST_EXTRA = new Uint8Array([
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
])
const CL_ORDER = new Uint8Array([16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15])
type Huf = {readonly counts: Uint16Array; readonly symbols: Uint16Array}
let fixedTables: readonly [Huf, Huf] | null = null

function buildHuffman(lengths: Uint8Array, count: number): Huf {
  const counts = new Uint16Array(16),
    offsets = new Uint16Array(16),
    symbols = new Uint16Array(count)
  for (let i = 0; i < count; i++) counts[lengths[i]!] = counts[lengths[i]!]! + 1
  for (let l = 1, left = 1; l <= 15; l++) {
    if ((left = (left << 1) - counts[l]!) < 0) throw new Error('Oversubscribed Huffman tree')
    if (l < 15) offsets[l + 1] = offsets[l]! + counts[l]!
  }
  for (let sym = 0; sym < count; sym++) {
    const l = lengths[sym]!
    if (l !== 0) {
      symbols[offsets[l]!] = sym
      offsets[l] = offsets[l]! + 1
    }
  }
  return {counts, symbols}
}

function adler32(data: Uint8Array): number {
  let s1 = 1,
    s2 = 0
  for (let i = 0; i < data.length; ) {
    for (const end = Math.min(i + 5552, data.length); i < end; ) {
      s1 += data[i++]!
      s2 += s1
    }
    s1 %= 65521
    s2 %= 65521
  }
  return ((s2 << 16) | s1) >>> 0
}

/** Pure-TS RFC 1950 (zlib) + RFC 1951 (DEFLATE) inflater for Chrome 67-79 / iOS 13-16.3. */
export function inflateZlib(compressed: Uint8Array): Uint8Array {
  const len = compressed.length
  if (len < 6) throw new Error('Zlib stream too short')
  const cmf = compressed[0]!,
    flg = compressed[1]!
  if ((cmf & 0x0f) !== 8 || cmf >>> 4 > 7 || ((cmf << 8) | flg) % 31 !== 0) throw new Error('Invalid zlib header')
  if ((flg & 0x20) !== 0) throw new Error('Unsupported zlib preset dictionary')

  let bytePos = 2,
    bitBuf = 0,
    bitCount = 0
  const readBits = (n: number): number => {
    while (bitCount < n) {
      if (bytePos >= len) throw new Error('Unexpected end of deflate stream')
      bitBuf |= compressed[bytePos++]! << bitCount
      bitCount += 8
    }
    const v = bitBuf & ((1 << n) - 1)
    bitBuf >>>= n
    bitCount -= n
    return v
  }
  const decode = (t: Huf): number => {
    for (let bits = 1, code = 0, first = 0, idx = 0; bits <= 15; bits++) {
      code |= readBits(1)
      const cnt = t.counts[bits]!
      if (code - cnt < first) return t.symbols[idx + (code - first)]!
      idx += cnt
      first = (first + cnt) << 1
      code <<= 1
    }
    throw new Error('Invalid Huffman code')
  }

  let out = new Uint8Array(Math.max(len * 4, 256)),
    outLen = 0
  const ensure = (extra: number): void => {
    if (outLen + extra <= out.length) return
    let cap = out.length
    while (cap < outLen + extra) cap *= 2
    const next = new Uint8Array(cap)
    next.set(out.subarray(0, outLen))
    out = next
  }

  for (let bfinal = 0; bfinal === 0; ) {
    bfinal = readBits(1)
    const btype = readBits(2)
    if (btype === 0) {
      bitBuf = bitCount = 0
      if (bytePos + 4 > len) throw new Error('Truncated stored block')
      const blockLen = compressed[bytePos]! | (compressed[bytePos + 1]! << 8)
      const nlen = compressed[bytePos + 2]! | (compressed[bytePos + 3]! << 8)
      if ((blockLen ^ 0xffff) !== nlen || (bytePos += 4) + blockLen > len) throw new Error('Invalid stored block')
      ensure(blockLen)
      out.set(compressed.subarray(bytePos, (bytePos += blockLen)), outLen)
      outLen += blockLen
      continue
    }
    let lit: Huf, dist: Huf
    if (btype === 1) {
      if (!fixedTables)
        fixedTables = [
          buildHuffman(new Uint8Array(288).fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280, 288), 288),
          buildHuffman(new Uint8Array(32).fill(5), 32),
        ]
      ;[lit, dist] = fixedTables
    } else if (btype === 2) {
      const hlit = readBits(5) + 257,
        hdist = readBits(5) + 1,
        hclen = readBits(4) + 4
      if (hlit > 286) throw new Error('Invalid dynamic Huffman header')
      const clLen = new Uint8Array(19)
      for (let i = 0; i < hclen; i++) clLen[CL_ORDER[i]!] = readBits(3)
      const clTable = buildHuffman(clLen, 19),
        total = hlit + hdist,
        lengths = new Uint8Array(total)
      for (let i = 0; i < total; ) {
        const sym = decode(clTable)
        if (sym < 16) lengths[i++] = sym
        else {
          if (sym === 16 && i === 0) throw new Error('Invalid Huffman repeat')
          const val = sym === 16 ? lengths[i - 1]! : 0
          const rep = sym === 16 ? readBits(2) + 3 : sym === 17 ? readBits(3) + 3 : readBits(7) + 11
          if (i + rep > total) throw new Error('Huffman length overflow')
          lengths.fill(val, i, (i += rep))
        }
      }
      if (lengths[256] === 0) throw new Error('Missing end-of-block code')
      lit = buildHuffman(lengths.subarray(0, hlit), hlit)
      dist = buildHuffman(lengths.subarray(hlit, total), hdist)
    } else throw new Error('Invalid deflate block type')

    for (let sym = decode(lit); sym !== 256; sym = decode(lit)) {
      if (sym < 256) {
        ensure(1)
        out[outLen++] = sym
      } else {
        const li = sym - 257
        if (li >= 29) throw new Error('Invalid length symbol')
        const copyLen = LEN_BASE[li]! + readBits(LEN_EXTRA[li]!),
          di = decode(dist)
        if (di >= 30) throw new Error('Invalid distance symbol')
        const d = DIST_BASE[di]! + readBits(DIST_EXTRA[di]!)
        if (d > outLen) throw new Error('Invalid back-reference distance')
        ensure(copyLen)
        for (let k = 0, src = outLen - d; k < copyLen; k++) out[outLen++] = out[src++]!
      }
    }
  }
  if (bytePos + 4 > len) throw new Error('Truncated zlib trailer')
  const expected =
    ((compressed[bytePos]! << 24) |
      (compressed[bytePos + 1]! << 16) |
      (compressed[bytePos + 2]! << 8) |
      compressed[bytePos + 3]!) >>>
    0
  const result = out.subarray(0, outLen)
  if (adler32(result) !== expected) throw new Error('Invalid zlib checksum')
  return result
}
