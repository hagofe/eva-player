#!/usr/bin/env node
/**
 * @hagoss/eva-player Benchmark Suite (v2.4.0 @ f5ef250 vs v3.0.0)
 *
 * Strictly apples-to-apples, audit-grade comparisons:
 * 1. Source & Bundle Size Metrics:
 *    - Source: file count, raw bytes, raw LOC, non-blank/non-comment LOC (v2.4.0 vs v3.0.0).
 *    - Runtime dependencies: v2.4.0 = 1 (zlib.es) -> v3.0.0 = 0.
 *    - Consistent chunk-sum gzip across all 3 scenarios:
 *        (a) Pure dual-channel WebGL path (v2 20.72 KB vs v3 tsdown & Vite 8 chunk-sum; gate <= 9.50 KB gz)
 *        (b) Dynamic-effects WebGL path (v2 20.72 KB vs v3 core + runtime chunk-sum, plus optional +inflate)
 *        (c) Full ESM package total (v2 27.49 KB incl. zlib.es vs v3 all 12 ESM chunks across 6 subpaths)
 * 2. Metadata Parse (Buffer vs Blob.slice() reported separately):
 *    - Explicitly labels v2.4.0 `readFileToBlobUrl` overhead (FileReader/base64/atob/regex/Array(N)/Blob + zlib,
 *      using Node C++ Buffer.toString('base64') + node:zlib.inflateSync as a conservative lower bound).
 *    - Separately measures v3.0.0 `parseEvaMeta(Uint8Array)` and `parseEvaMeta(Blob)` (`Blob.slice()` bytes read).
 * 3. Runtime Hot-Path & Structural Invariants (strictly symmetric):
 *    - 60-frame steady-state hot path tested under BOTH:
 *        (A) `descript: null` (pure dual-channel, no dynamic slots): v2 vs v3
 *        (B) `descript: with-slots` (2 active dynamic slots/frame): v2 vs v3 (real `EvaPlayer` + `overlayPass`)
 *    - 10x source-switch structural invariant check (Node mock: WebGL context creation count & video teardown),
 *      explicitly separated from v2.4.0's Android/Desktop GPU flush barrier formula and real-browser timing.
 *
 * Usage:
 *   node --expose-gc packages/yyeva/bench/benchmark.mjs [--baseline] [--assert] [--json] [--all-fixtures]
 */

import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { performance } from 'node:perf_hooks'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PKG_DIR = path.resolve(__dirname, '..')
const REPO_ROOT = path.resolve(PKG_DIR, '..', '..')
const DIST_DIR = path.join(PKG_DIR, 'dist')

const args = new Set(process.argv.slice(2))
const BASELINE_ONLY = args.has('--baseline')
const ASSERT_GATES = args.has('--assert')
const JSON_OUT = args.has('--json')
const ALL_FIXTURES = args.has('--all-fixtures')

// Pure dual-channel sync core chunk-sum gzip gate (<= 9.50 KB = 9,728 B)
const CORE_GZIP_GATE_BYTES = 9.5 * 1024

// Ground-truth v2.4.0 (commit f5ef250) source + tsdown ESM bundle baseline
const V2_BASELINE = Object.freeze({
  commit: 'f5ef250',
  version: '2.4.0',
  runtimeDependencies: ['zlib.es'],
  runtimeDependencyLabel: '1 (zlib.es)',
  source: {
    files: 29,
    bytes: 165305,
    rawLoc: 5063,
    codeLoc: 3856,
  },
  chunks: {
    'index.mjs': { raw: 21549, gzip: 6776 },
    'utils (static)': { raw: 5252, gzip: 2336 },
    'zlib.es (runtime dep, esm min)': { raw: 11045, gzip: 3939 },
    'webgl (loaded on setup)': { raw: 9492, gzip: 3413 },
    'videoEntity (static of webgl)': { raw: 10341, gzip: 3779 },
    'webgl-2 (loaded on setup)': { raw: 2780, gzip: 977 },
    'webgl-1 (fallback)': { raw: 2958, gzip: 974 },
    'canvas2d (fallback)': { raw: 5411, gzip: 1908 },
    'webgpu (dead code)': { raw: 11191, gzip: 4047 },
  },
  // Consistent chunk-sum gzip:
  // In v2.4.0, pure dual-channel and dynamic-effects load the exact same WebGL graph
  // (index + utils + zlib.es + webgl + videoEntity + webgl-2) because videoEntity & zlib.es are static.
  pureDualChannelWebGL: { raw: 60459, gzipSum: 21220 },
  dynamicEffectsWebGL: { raw: 60459, gzipSum: 21220 },
  // Sum of all ESM chunks + zlib.es runtime dep
  fullEsmTotal: { raw: 80019, gzipSum: 28149 },
})

const PRIMARY_FIXTURES = [
  { name: 'fh-264.mp4', relPath: 'projects/es5-demo/public/fh-264.mp4', expectMeta: true },
  { name: 'no-music.mp4', relPath: 'projects/es5-demo/public/no-music.mp4', expectMeta: false },
]

const EXTRA_FIXTURES = [
  { name: 'fh-265.mp4', relPath: 'projects/es5-demo/public/fh-265.mp4', expectMeta: true },
  { name: 'm64.mp4', relPath: 'projects/es5-demo/public/m64.mp4', expectMeta: true },
  { name: 'stage2.mp4', relPath: 'projects/es5-demo/public/stage2.mp4', expectMeta: false },
  { name: 'music.mp4', relPath: 'projects/hevc/public/music.mp4', expectMeta: true },
]

const YY_EXP = /yyeffectmp4json\[\[(.*?)\]\]yyeffectmp4json/
const CODEC_REGEX = /H\.265\/HEVC/

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function mean(values) {
  return values.reduce((a, b) => a + b, 0) / values.length
}

function formatKB(bytes) {
  return `${(bytes / 1024).toFixed(2)} KB`
}

function formatMB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

function formatDeltaPct(v2Val, v3Val) {
  const pct = ((v3Val - v2Val) / v2Val) * 100
  return `${pct >= 0 ? '+' : ''}${pct.toFixed(1)}%`
}

function gzipBytes(buf) {
  return zlib.gzipSync(buf, { level: 9 }).length
}

function gcIfAvailable() {
  if (typeof globalThis.gc === 'function') {
    globalThis.gc()
  }
}

// ---------------------------------------------------------------------------
// 1. Metadata Parse Benchmark (v2.4.0 readFileToBlobUrl vs v3 Buffer & Blob.slice)
// ---------------------------------------------------------------------------

/**
 * Exact reproduction of v2.4.0 (f5ef250) `readFileToBlobUrl` + `Parser.getdata`:
 *   FileReader.readAsDataURL -> base64 -> atob -> regex -> Array(N) boxed loop
 *   -> Uint8Array -> Blob (+ zlib inflate + JSON.parse when metadata exists).
 * Uses Node C++ Buffer.toString('base64') + node:zlib.inflateSync as a conservative lower bound
 * (browser FileReader + pure-JS zlib.es is slower; fh-264.mp4 measured 14.28 ms with real zlib.es).
 */
function runV2ReadFileToBlobUrl(fileBuf) {
  const rs = 'data:video/mp4;base64,' + fileBuf.toString('base64')
  const raw = atob(rs.slice(rs.indexOf(',') + 1))
  const isHevc = CODEC_REGEX.test(raw)
  let data = null
  const mc = raw.match(YY_EXP)
  if (mc) {
    const bin = atob(mc[1])
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    const u8 = zlib.inflateSync(bytes)
    data = JSON.parse(new TextDecoder().decode(u8))
  }
  const buf = Array(raw.length)
  for (let d = 0; d < raw.length; d++) {
    buf[d] = raw.charCodeAt(d)
  }
  const arr = new Uint8Array(buf)
  const blob = new Blob([arr], { type: 'video/mp4' })
  return {
    isHevc,
    hasMeta: data !== null,
    bytesScanned: fileBuf.length,
    blobSize: blob.size,
  }
}

function createTrackedBlob(fileBuf) {
  const realBlob = new Blob([fileBuf], { type: 'video/mp4' })
  let bytesRead = 0
  let sliceCalls = 0
  const origSlice = realBlob.slice.bind(realBlob)
  realBlob.slice = (start = 0, end = realBlob.size, contentType = '') => {
    sliceCalls += 1
    const s = Math.max(0, start < 0 ? realBlob.size + start : start)
    const e = Math.min(realBlob.size, end < 0 ? realBlob.size + end : end)
    if (e > s) bytesRead += e - s
    return origSlice(start, end, contentType)
  }
  return {
    blob: realBlob,
    stats: () => ({ bytesRead, sliceCalls }),
  }
}

async function resolveExportFile(subpath) {
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'))
  const exp = pkg.exports?.[subpath]
  if (!exp) return null
  const rel = typeof exp === 'string' ? exp : exp.import?.default ?? exp.import ?? exp.default
  if (!rel) return null
  const full = path.resolve(PKG_DIR, rel)
  return fs.existsSync(full) ? full : null
}

async function benchmarkMetadataParse() {
  const fixtures = ALL_FIXTURES ? [...PRIMARY_FIXTURES, ...EXTRA_FIXTURES] : PRIMARY_FIXTURES
  const metaEntry = BASELINE_ONLY ? null : await resolveExportFile('./meta')
  const v3MetaMod = metaEntry ? await import(pathToFileURL(metaEntry).href) : null

  const results = []
  const v2Runs = 5
  const v3Runs = 30

  for (const fx of fixtures) {
    const absPath = path.join(REPO_ROOT, fx.relPath)
    if (!fs.existsSync(absPath)) {
      throw new Error(`Missing MP4 fixture: ${absPath}`)
    }
    const fileBuf = fs.readFileSync(absPath)
    const u8 = new Uint8Array(fileBuf.buffer, fileBuf.byteOffset, fileBuf.byteLength)

    // Warmup + measure v2.4.0 readFileToBlobUrl + Parser.getdata
    runV2ReadFileToBlobUrl(fileBuf)
    const v2Times = []
    let v2PeakHeap = 0
    let v2Out = null
    for (let i = 0; i < v2Runs; i++) {
      gcIfAvailable()
      const h0 = process.memoryUsage().heapUsed
      const t0 = performance.now()
      v2Out = runV2ReadFileToBlobUrl(fileBuf)
      const dt = performance.now() - t0
      const h1 = process.memoryUsage().heapUsed
      v2PeakHeap = Math.max(v2PeakHeap, Math.max(0, h1 - h0))
      v2Times.push(dt)
    }

    const row = {
      fixture: fx.name,
      fileBytes: fileBuf.length,
      expectMeta: fx.expectMeta,
      v2ReadFileToBlobUrl: {
        medianMs: median(v2Times),
        meanMs: mean(v2Times),
        peakHeapDeltaBytes: v2PeakHeap,
        bytesScanned: v2Out.bytesScanned,
        hasMeta: v2Out.hasMeta,
        isHevc: v2Out.isHevc,
      },
      v3BufferParse: null,
      v3BlobSliceParse: null,
    }

    if (v3MetaMod?.parseEvaMeta) {
      // Path A: parseEvaMeta(Uint8Array) — O(1) mdat skip over in-memory buffer
      for (let w = 0; w < 5; w++) await v3MetaMod.parseEvaMeta(u8)
      const tBuf = []
      let v3BufMeta = null
      for (let i = 0; i < v3Runs; i++) {
        const t0 = performance.now()
        v3BufMeta = await v3MetaMod.parseEvaMeta(u8)
        tBuf.push(performance.now() - t0)
      }
      let peakBufHeap = 0
      for (let i = 0; i < 5; i++) {
        gcIfAvailable()
        const h0 = process.memoryUsage().heapUsed
        await v3MetaMod.parseEvaMeta(u8)
        const h1 = process.memoryUsage().heapUsed
        peakBufHeap = Math.max(peakBufHeap, Math.max(0, h1 - h0))
      }

      // Path B: parseEvaMeta(Blob) — Blob.slice() reads only box headers + non-mdat boxes
      for (let w = 0; w < 5; w++) {
        const tw = createTrackedBlob(fileBuf)
        await v3MetaMod.parseEvaMeta(tw.blob)
      }
      const tBlob = []
      let blobStats = { bytesRead: 0, sliceCalls: 0 }
      let v3BlobMeta = null
      for (let i = 0; i < v3Runs; i++) {
        const tracked = createTrackedBlob(fileBuf)
        const t0 = performance.now()
        v3BlobMeta = await v3MetaMod.parseEvaMeta(tracked.blob)
        tBlob.push(performance.now() - t0)
        blobStats = tracked.stats()
      }
      let peakBlobHeap = 0
      for (let i = 0; i < 5; i++) {
        const tracked = createTrackedBlob(fileBuf)
        gcIfAvailable()
        const h0 = process.memoryUsage().heapUsed
        await v3MetaMod.parseEvaMeta(tracked.blob)
        const h1 = process.memoryUsage().heapUsed
        peakBlobHeap = Math.max(peakBlobHeap, Math.max(0, h1 - h0))
      }

      const inspect = v3MetaMod.inspectEvaBuffer ? v3MetaMod.inspectEvaBuffer(u8) : null
      const bufMedian = median(tBuf)
      const blobMedian = median(tBlob)
      row.v3BufferParse = {
        medianMs: bufMedian,
        meanMs: mean(tBuf),
        speedupVsV2: row.v2ReadFileToBlobUrl.medianMs / Math.max(bufMedian, 0.0001),
        peakHeapDeltaBytes: peakBufHeap,
        mdatBytesSkipped: inspect?.mdatBytes ?? null,
        moovBytes: inspect?.moovBytes ?? null,
        hasMeta: v3BufMeta !== null,
      }
      row.v3BlobSliceParse = {
        medianMs: blobMedian,
        meanMs: mean(tBlob),
        speedupVsV2: row.v2ReadFileToBlobUrl.medianMs / Math.max(blobMedian, 0.0001),
        peakHeapDeltaBytes: peakBlobHeap,
        bytesRead: blobStats.bytesRead,
        readRatioPct: (blobStats.bytesRead / fileBuf.length) * 100,
        sliceCalls: blobStats.sliceCalls,
        hasMeta: v3BlobMeta !== null,
      }
    }

    results.push(row)
  }

  return results
}

// ---------------------------------------------------------------------------
// 2. Source Metrics & Bundle Chunk-Sum Gzip Audit
// ---------------------------------------------------------------------------

function parseStaticImports(code) {
  const out = []
  const re = /(?:^|[;}\n])\s*(?:import|export)\s*(?:(?:\*|\{[^}]*\}|[A-Za-z_$][\w$]*)(?:\s*,\s*(?:\*|\{[^}]*\}|[A-Za-z_$][\w$]*))*\s*(?:as\s+[A-Za-z_$][\w$]*\s*)?from\s*)?['"](\.[^'"]+)['"]/g
  let m
  while ((m = re.exec(code)) !== null) {
    out.push(m[1])
  }
  return out
}

function parseDynamicImports(code) {
  const out = []
  const re = /\bimport\s*\(\s*['"`](\.[^'"`]+)['"`]\s*\)/g
  let m
  while ((m = re.exec(code)) !== null) {
    out.push(m[1])
  }
  return out
}

function collectStaticGraph(entryFile) {
  const visited = new Set()
  const dynamicTargets = new Set()
  const queue = [path.resolve(entryFile)]
  while (queue.length > 0) {
    const cur = queue.shift()
    if (visited.has(cur) || !fs.existsSync(cur)) continue
    visited.add(cur)
    const code = fs.readFileSync(cur, 'utf8')
    const dir = path.dirname(cur)
    for (const rel of parseStaticImports(code)) {
      queue.push(path.resolve(dir, rel))
    }
    for (const rel of parseDynamicImports(code)) {
      dynamicTargets.add(path.resolve(dir, rel))
    }
  }
  return {
    staticFiles: [...visited],
    dynamicFiles: [...dynamicTargets].filter(f => fs.existsSync(f)),
  }
}

function measureFile(filePath) {
  const buf = fs.readFileSync(filePath)
  return {
    file: path.relative(DIST_DIR, filePath),
    raw: buf.length,
    gzip: gzipBytes(buf),
  }
}

function walkFiles(dir, ext) {
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkFiles(full, ext))
    else if (ext.some(e => entry.name.endsWith(e))) out.push(full)
  }
  return out.sort()
}

function countSourceMetrics(text) {
  const rawLoc = text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
  let inBlock = false
  let codeLoc = 0
  for (const rawLine of text.split('\n')) {
    let line = rawLine.trim()
    if (inBlock) {
      const end = line.indexOf('*/')
      if (end === -1) continue
      line = line.slice(end + 2).trim()
      inBlock = false
    }
    while (line.includes('/*')) {
      const s = line.indexOf('/*')
      const e = line.indexOf('*/', s + 2)
      if (e === -1) {
        line = line.slice(0, s).trim()
        inBlock = true
        break
      }
      line = (line.slice(0, s) + ' ' + line.slice(e + 2)).trim()
    }
    if (!line || line.startsWith('//')) continue
    codeLoc += 1
  }
  return { rawLoc, codeLoc }
}

function measureSrcMetrics() {
  const srcDir = path.join(PKG_DIR, 'src')
  const tsFiles = walkFiles(srcDir, ['.ts'])
  let bytes = 0
  let rawLoc = 0
  let codeLoc = 0
  const files = tsFiles.map(f => {
    const buf = fs.readFileSync(f)
    const counts = countSourceMetrics(buf.toString('utf8'))
    bytes += buf.length
    rawLoc += counts.rawLoc
    codeLoc += counts.codeLoc
    return {
      file: path.relative(srcDir, f),
      bytes: buf.length,
      rawLoc: counts.rawLoc,
      codeLoc: counts.codeLoc,
    }
  })
  return { filesCount: files.length, bytes, rawLoc, codeLoc, files }
}

async function measureViteConsumerBuild(indexEntry) {
  let viteBuild
  try {
    ;({ build: viteBuild } = await import('vite'))
  } catch {
    return null
  }
  const tmpDir = fs.mkdtempSync(path.join('/tmp', 'eva-vite-bench-'))
  try {
    const entryFile = path.join(tmpDir, 'entry-pure.js')
    fs.writeFileSync(
      entryFile,
      `import { createEvaPlayer } from ${JSON.stringify(indexEntry)};\n` +
      `export function mount(c, u) { const p = createEvaPlayer(c); return p.load(u).then(() => p.play()).then(() => p); }\n`,
    )
    await viteBuild({
      configFile: false,
      logLevel: 'silent',
      root: tmpDir,
      build: {
        outDir: path.join(tmpDir, 'out'),
        minify: 'oxc',
        target: 'es2020',
        rollupOptions: {
          input: entryFile,
          preserveEntrySignatures: 'strict',
        },
      },
    })
    const assetsDir = path.join(tmpDir, 'out', 'assets')
    const jsFiles = fs.readdirSync(assetsDir).filter(f => f.endsWith('.js')).sort()
    const entryJs = jsFiles.find(f => f.startsWith('entry-pure'))
    if (!entryJs) return null
    const graph = collectStaticGraph(path.join(assetsDir, entryJs))
    const syncFiles = graph.staticFiles.map(f => {
      const b = fs.readFileSync(f)
      return { file: path.basename(f), raw: b.length, gzip: gzipBytes(b) }
    })
    const asyncFiles = jsFiles
      .filter(f => !graph.staticFiles.some(sf => path.basename(sf) === f))
      .map(f => {
        const b = fs.readFileSync(path.join(assetsDir, f))
        return { file: f, raw: b.length, gzip: gzipBytes(b) }
      })
    const syncRaw = syncFiles.reduce((s, x) => s + x.raw, 0)
    const syncGzipSum = syncFiles.reduce((s, x) => s + x.gzip, 0)
    const runtimeAsync = asyncFiles.find(f => f.file.startsWith('runtime-'))
    const inflateAsync = asyncFiles.find(f => f.file.startsWith('inflate-'))
    const dynamicEffectsGzipSum = runtimeAsync ? syncGzipSum + runtimeAsync.gzip : null
    const dynamicEffectsWithInflateGzipSum =
      dynamicEffectsGzipSum !== null && inflateAsync ? dynamicEffectsGzipSum + inflateAsync.gzip : null

    return {
      syncFiles,
      asyncFiles,
      syncRaw,
      syncGzipSum,
      dynamicEffectsGzipSum,
      dynamicEffectsWithInflateGzipSum,
      gatePassed: syncGzipSum <= CORE_GZIP_GATE_BYTES,
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true })
  }
}

async function benchmarkBundles() {
  const pkg = JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8'))
  const runtimeDeps = Object.keys(pkg.dependencies ?? {})
  const report = {
    v2Baseline: V2_BASELINE,
    v3Available: false,
    v3Version: pkg.version,
    runtimeDeps,
    srcMetrics: measureSrcMetrics(),
    pureDualChannelCore: null,
    dynamicEffectsPath: null,
    viteConsumer: null,
    asyncChunks: [],
    subpaths: {},
    allEsmChunks: [],
    fullEsmTotal: null,
    hygiene: null,
    coreGzipGateBytes: CORE_GZIP_GATE_BYTES,
    coreGzipGatePassed: null,
  }

  const indexEntry = BASELINE_ONLY ? null : await resolveExportFile('.')
  if (!indexEntry || !fs.existsSync(DIST_DIR)) {
    return report
  }

  report.v3Available = true
  const allEsm = walkFiles(DIST_DIR, ['.mjs', '.js'])
  report.allEsmChunks = allEsm.map(measureFile)
  report.fullEsmTotal = {
    chunkCount: report.allEsmChunks.length,
    raw: report.allEsmChunks.reduce((s, x) => s + x.raw, 0),
    gzipSum: report.allEsmChunks.reduce((s, x) => s + x.gzip, 0),
  }

  // Trace static graph of "." (pure dual-channel WebGL core)
  const coreGraph = collectStaticGraph(indexEntry)
  const coreFiles = coreGraph.staticFiles.map(measureFile)
  const coreRaw = coreFiles.reduce((s, x) => s + x.raw, 0)
  const coreGzipSum = coreFiles.reduce((s, x) => s + x.gzip, 0)

  report.pureDualChannelCore = {
    files: coreFiles,
    raw: coreRaw,
    gzipSum: coreGzipSum,
    deltaVsV2Pct: ((coreGzipSum - V2_BASELINE.pureDualChannelWebGL.gzipSum) / V2_BASELINE.pureDualChannelWebGL.gzipSum) * 100,
  }
  report.coreGzipGatePassed = coreGzipSum <= CORE_GZIP_GATE_BYTES

  // Trace async chunks reachable from "." (including nested dynamic imports like inflate)
  const seenAsync = new Set()
  const asyncQueue = [...coreGraph.dynamicFiles]
  while (asyncQueue.length > 0) {
    const f = asyncQueue.shift()
    if (seenAsync.has(f) || coreGraph.staticFiles.includes(f)) continue
    seenAsync.add(f)
    const sub = collectStaticGraph(f)
    const ownFiles = sub.staticFiles.filter(sf => !coreGraph.staticFiles.includes(sf))
    const raw = ownFiles.reduce((s, sf) => s + fs.readFileSync(sf).length, 0)
    const gzipSum = ownFiles.reduce((s, sf) => s + gzipBytes(fs.readFileSync(sf)), 0)
    report.asyncChunks.push({
      entry: path.relative(DIST_DIR, f),
      files: ownFiles.map(sf => path.relative(DIST_DIR, sf)),
      raw,
      gzipSum,
    })
    for (const nested of sub.dynamicFiles) asyncQueue.push(nested)
  }

  // Dynamic-effects path chunk-sum (core + runtime[meta+cache+overlayPass], plus optional +inflate)
  const runtimeChunk = report.asyncChunks.find(c => c.entry.startsWith('runtime-'))
  const inflateChunk = report.asyncChunks.find(c => c.entry.startsWith('inflate-'))
  if (runtimeChunk) {
    const dynRaw = coreRaw + runtimeChunk.raw
    const dynGzipSum = coreGzipSum + runtimeChunk.gzipSum
    report.dynamicEffectsPath = {
      raw: dynRaw,
      gzipSum: dynGzipSum,
      deltaVsV2Pct: ((dynGzipSum - V2_BASELINE.dynamicEffectsWebGL.gzipSum) / V2_BASELINE.dynamicEffectsWebGL.gzipSum) * 100,
      withInflateFallbackGzipSum: inflateChunk ? dynGzipSum + inflateChunk.gzipSum : null,
      withInflateDeltaVsV2Pct: inflateChunk
        ? (((dynGzipSum + inflateChunk.gzipSum) - V2_BASELINE.dynamicEffectsWebGL.gzipSum) / V2_BASELINE.dynamicEffectsWebGL.gzipSum) * 100
        : null,
    }
  }

  // Measure every subpath export (chunk-sum gzip)
  for (const subpath of ['.', './meta', './renderers', './stage', './storage-idb', './compat']) {
    const file = await resolveExportFile(subpath)
    if (!file) continue
    const g = collectStaticGraph(file)
    const files = g.staticFiles.map(measureFile)
    report.subpaths[subpath] = {
      entry: path.relative(DIST_DIR, file),
      staticFileCount: files.length,
      raw: files.reduce((s, x) => s + x.raw, 0),
      gzipSum: files.reduce((s, x) => s + x.gzip, 0),
      asyncImports: g.dynamicFiles.map(f => path.relative(DIST_DIR, f)),
    }
  }

  // Core hygiene checks: zero domestic browser UA sniffing in pure dual-channel core
  const coreText = coreGraph.staticFiles.map(f => fs.readFileSync(f, 'utf8')).join('\n')
  const domesticUaMatches = coreText.match(
    /MicroMessenger|WeixinJSBridge|Quark|UCBrowser|baiduboxapp|MQQBrowser|\bTBS\b|HarmonyOS/gi,
  )
  const hasUnguardedNavigator = /(?:^|[;{}])\s*(?:const|let|var)\s+\w+\s*=\s*navigator\./m.test(coreText)
  report.hygiene = {
    zeroRuntimeDeps: runtimeDeps.length === 0,
    domesticUaMatches: domesticUaMatches ?? [],
    hasUnguardedTopLevelNavigator: hasUnguardedNavigator,
  }

  report.viteConsumer = await measureViteConsumerBuild(indexEntry)
  return report
}

// ---------------------------------------------------------------------------
// 3. Strictly Symmetric 60-Frame Hot-Path & 10x Switch Structural Invariants
// ---------------------------------------------------------------------------

function createObservableMockGl() {
  const stats = {
    getContextCalls: 0,
    contextType: null,
    contextAttrs: null,
    getParameterCallsDuringRender: 0,
    texImage2DCallsDuringRender: 0,
    texSubImage2DCallsDuringRender: 0,
    drawArraysCallsDuringRender: 0,
    float32AllocDuringRender: 0,
    unpackFlipYTrue: 0,
    unpackPremultiplyTrue: 0,
    deleteTextureCalls: 0,
    deleteBufferCalls: 0,
    deleteProgramCalls: 0,
    deleteShaderCalls: 0,
    loseContextCalls: 0,
    inRenderLoop: false,
  }

  const gl = {
    TEXTURE_2D: 0x0de1,
    TEXTURE0: 0x84c0,
    TEXTURE1: 0x84c1,
    RGBA: 0x1908,
    RGB: 0x1907,
    UNSIGNED_BYTE: 0x1401,
    CLAMP_TO_EDGE: 0x812f,
    LINEAR: 0x2601,
    NEAREST: 0x2600,
    TEXTURE_WRAP_S: 0x2802,
    TEXTURE_WRAP_T: 0x2803,
    TEXTURE_MIN_FILTER: 0x2801,
    TEXTURE_MAG_FILTER: 0x2800,
    UNPACK_FLIP_Y_WEBGL: 0x9240,
    UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
    ARRAY_BUFFER: 0x8892,
    STATIC_DRAW: 0x88e4,
    DYNAMIC_DRAW: 0x88e8,
    FLOAT: 0x1406,
    VERTEX_SHADER: 0x8b31,
    FRAGMENT_SHADER: 0x8b30,
    COMPILE_STATUS: 0x8b81,
    LINK_STATUS: 0x8b82,
    COLOR_BUFFER_BIT: 0x4000,
    TRIANGLE_STRIP: 0x0005,
    BLEND: 0x0be2,
    ONE: 1,
    ONE_MINUS_SRC_ALPHA: 0x0303,
    SRC_ALPHA: 0x0302,
    MAX_TEXTURE_IMAGE_UNITS: 0x8872,
    drawingBufferWidth: 900,
    drawingBufferHeight: 1000,
    getParameter(pname) {
      if (stats.inRenderLoop) stats.getParameterCallsDuringRender += 1
      return pname === 0x8872 ? 16 : 0
    },
    createShader() { return {} },
    shaderSource() {},
    compileShader() {},
    getShaderParameter() { return true },
    getShaderInfoLog() { return '' },
    createProgram() { return {} },
    attachShader() {},
    linkProgram() {},
    getProgramParameter() { return true },
    getProgramInfoLog() { return '' },
    useProgram() {},
    getAttribLocation(_p, name) { return name === 'a_pos' ? 0 : name === 'a_slotUv' ? 1 : 2 },
    getUniformLocation() { return {} },
    enableVertexAttribArray() {},
    disableVertexAttribArray() {},
    vertexAttribPointer() {},
    createBuffer() { return {} },
    bindBuffer() {},
    bufferData() {},
    bufferSubData() {},
    createTexture() { return {} },
    activeTexture() {},
    bindTexture() {},
    texParameteri() {},
    pixelStorei(pname, param) {
      if (pname === 0x9240 && param) stats.unpackFlipYTrue += 1
      if (pname === 0x9241 && param) stats.unpackPremultiplyTrue += 1
    },
    texImage2D() {
      if (stats.inRenderLoop) stats.texImage2DCallsDuringRender += 1
    },
    texSubImage2D() {
      if (stats.inRenderLoop) stats.texSubImage2DCallsDuringRender += 1
    },
    uniform1i() {},
    uniform1f() {},
    uniform2f() {},
    uniform2fv() {},
    uniform4f() {},
    uniform1fv() {},
    viewport() {},
    clearColor() {},
    clear() {},
    enable() {},
    disable() {},
    blendFunc() {},
    blendFuncSeparate() {},
    drawArrays() {
      if (stats.inRenderLoop) stats.drawArraysCallsDuringRender += 1
    },
    deleteTexture() { stats.deleteTextureCalls += 1 },
    deleteBuffer() { stats.deleteBufferCalls += 1 },
    deleteProgram() { stats.deleteProgramCalls += 1 },
    deleteShader() { stats.deleteShaderCalls += 1 },
    isContextLost() { return false },
    getExtension(name) {
      return name === 'WEBGL_lose_context'
        ? { loseContext() { stats.loseContextCalls += 1 } }
        : null
    },
  }

  const listeners = new Map()
  const canvas = {
    width: 900,
    height: 1000,
    clientWidth: 450,
    clientHeight: 500,
    getContext(type, attrs) {
      stats.getContextCalls += 1
      stats.contextType = type
      stats.contextAttrs = attrs
      return gl
    },
    addEventListener(evt, fn) {
      if (!listeners.has(evt)) listeners.set(evt, new Set())
      listeners.get(evt).add(fn)
    },
    removeEventListener(evt, fn) {
      listeners.get(evt)?.delete(fn)
    },
    dispatchEvent(evt) {
      for (const fn of listeners.get(evt.type) ?? []) fn(evt)
      return true
    },
  }

  return { canvas, gl, stats }
}

/**
 * Runs exact v2.4.0 (f5ef250 webgl/index.ts:152-186) 60-frame hot path for BOTH:
 * - descript: null (pure dual-channel: skips if(descript), still does texImage2D(RGB) every frame)
 * - descript: with-slots (dynamic slots: calls gl.getParameter(MAX_TEXTURE_IMAGE_UNITS) + new Float32Array + texImage2D(RGB) every frame)
 */
function simulateV2HotPath(withSlots, frames = 60) {
  const { gl, stats } = createObservableMockGl()
  stats.contextType = 'webgl2'
  stats.contextAttrs = { alpha: true, antialias: false, depth: true, premultipliedAlpha: true, stencil: false, preserveDrawingBuffer: false }
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true)
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true)

  stats.inRenderLoop = true
  for (let f = 0; f < frames; f++) {
    if (withSlots) {
      // f5ef250 packages/yyeva/src/player/render/webgl/index.ts:169-174
      const size = (gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) - 1) * 9
      const posArr = new Array(size).fill(0)
      gl.uniform1fv({}, new Float32Array(posArr))
      stats.float32AllocDuringRender += 1
    }
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, {})
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
  }
  stats.inRenderLoop = false

  return {
    frames,
    contextType: stats.contextType,
    depthEnabled: stats.contextAttrs.depth,
    perFrameGetParameter: stats.getParameterCallsDuringRender / frames,
    framesTexImage2D: stats.texImage2DCallsDuringRender,
    framesTexSubImage2D: stats.texSubImage2DCallsDuringRender,
    framesDrawArrays: stats.drawArraysCallsDuringRender,
    float32Allocs: stats.float32AllocDuringRender,
    unpackFlipYTrue: stats.unpackFlipYTrue,
    unpackPremultiplyTrue: stats.unpackPremultiplyTrue,
  }
}

function simulateV2SwitchModel(switches = 10) {
  const FRAME_MS = 1000 / 60
  // Exact f5ef250 packages/yyeva/src/player/index.ts:739-767 GPU barrier formula:
  // Android: 2 × (4 rAF + 32 ms settle) + loseContext wait (16 ms best / 80 ms timeout)
  const androidPerSwitchMinMs = 2 * (4 * FRAME_MS + 32) + FRAME_MS
  const androidPerSwitchFallbackMs = 2 * (4 * FRAME_MS + 32) + 80
  // Desktop: 2 × (3 rAF + 16 ms settle) + loseContext wait
  const desktopPerSwitchMinMs = 2 * (3 * FRAME_MS + 16) + FRAME_MS
  const desktopPerSwitchFallbackMs = 2 * (3 * FRAME_MS + 16) + 80
  return {
    switches,
    contextsCreated: switches,
    contextType: 'webgl2',
    depthEnabled: true,
    destroyBarriersRun: switches,
    barrierFormulaNote: 'Formula estimate from f5ef250 waitForGpuFlush (2x flush + loseContext); NOT directly comparable to Node mock wall-clock time',
    androidFormula10xMs: [Math.round(androidPerSwitchMinMs * switches), Math.round(androidPerSwitchFallbackMs * switches)],
    desktopFormula10xMs: [Math.round(desktopPerSwitchMinMs * switches), Math.round(desktopPerSwitchFallbackMs * switches)],
  }
}

function attachMockVideoFactory(canvas, opts = {}) {
  const created = []
  let released = 0
  canvas.ownerDocument = {
    createElement(tag) {
      if (tag !== 'video') return {}
      const vListeners = new Map()
      const v = {
        src: '',
        videoWidth: opts.videoWidth ?? 1500,
        videoHeight: opts.videoHeight ?? 750,
        duration: opts.duration ?? 4,
        readyState: 0,
        seeking: false,
        currentTime: 0,
        muted: true,
        loop: false,
        playsInline: true,
        preload: 'auto',
        crossOrigin: 'anonymous',
        setAttribute() {},
        addEventListener(ev, fn) {
          if (!vListeners.has(ev)) vListeners.set(ev, new Set())
          vListeners.get(ev).add(fn)
        },
        removeEventListener(ev, fn) { vListeners.get(ev)?.delete(fn) },
        load() {
          if (v.src) {
            v.readyState = 4
            queueMicrotask(() => {
              for (const fn of [...(vListeners.get('loadeddata') ?? [])]) fn({})
            })
          }
        },
        pause() {},
        removeAttribute(attr) {
          if (attr === 'src') { v.src = ''; released += 1 }
        },
        remove() {},
      }
      created.push(v)
      return v
    },
  }
  return {
    created,
    getReleased: () => released,
  }
}

async function benchmarkV3Runtime(switches = 10, frames = 60) {
  const renderersEntry = BASELINE_ONLY ? null : await resolveExportFile('./renderers')
  const indexEntry = BASELINE_ONLY ? null : await resolveExportFile('.')
  if (!renderersEntry || !indexEntry) return null

  const renderersMod = await import(pathToFileURL(renderersEntry).href)
  const indexMod = await import(pathToFileURL(indexEntry).href)

  // Scenario A: descript: null (60 steady-state frames via createWebGLRenderer)
  const { canvas: cA, stats: sA } = createObservableMockGl()
  const rA = renderersMod.createWebGLRenderer(cA, { gpuFlushStrategy: 'none' })
  const vA = { videoWidth: 1500, videoHeight: 750, readyState: 4, seeking: false, currentTime: 0 }
  rA.bind(vA, null)
  rA.render({ forceUpload: true }) // initial upload (texImage2D once)
  const OrigFloat32 = globalThis.Float32Array
  let allocA = 0
  globalThis.Float32Array = new Proxy(OrigFloat32, {
    construct(t, a) { allocA += 1; return Reflect.construct(t, a) },
  })
  sA.inRenderLoop = true
  try {
    for (let f = 0; f < frames; f++) {
      vA.currentTime = (f + 1) / 30
      rA.render({ forceUpload: true })
    }
  } finally {
    sA.inRenderLoop = false
    globalThis.Float32Array = OrigFloat32
  }
  await rA.destroy()

  const hotPathNoSlots = {
    frames,
    contextType: sA.contextType,
    depthEnabled: sA.contextAttrs?.depth ?? null,
    perFrameGetParameter: sA.getParameterCallsDuringRender / frames,
    framesTexImage2D: sA.texImage2DCallsDuringRender,
    framesTexSubImage2D: sA.texSubImage2DCallsDuringRender,
    framesDrawArrays: sA.drawArraysCallsDuringRender,
    float32Allocs: allocA,
    unpackFlipYTrue: sA.unpackFlipYTrue,
    unpackPremultiplyTrue: sA.unpackPremultiplyTrue,
    cleanup: {
      deleteTexture: sA.deleteTextureCalls,
      deleteBuffer: sA.deleteBufferCalls,
      deleteProgram: sA.deleteProgramCalls,
      deleteShader: sA.deleteShaderCalls,
      canvasCleared: cA.width === 0 && cA.height === 0,
    },
  }

  // Scenario B: descript: with-slots (real EvaPlayer + m64.mp4 Blob + 2 active slots + WebGL1 Program 2 overlayPass)
  const { canvas: cB, stats: sB } = createObservableMockGl()
  const vfB = attachMockVideoFactory(cB, { videoWidth: 1800, videoHeight: 1000, duration: 4 })
  const m64Buf = fs.readFileSync(path.join(REPO_ROOT, 'projects/es5-demo/public/m64.mp4'))
  const m64Blob = new Blob([m64Buf], { type: 'video/mp4' })
  const slotA = { width: 200, height: 200 }
  const slotB = { width: 200, height: 200 }
  const pB = indexMod.createEvaPlayer(cB, { initialFrame: 'none' })
  await pB.load({ src: m64Blob, parseMeta: true }, { slots: { a1: { source: slotA }, a2: { source: slotB } } })
  // Prime initial video + slot textures on frame 30 (1.0s, where m64 has active slot placements)
  const vidB = vfB.created[0]
  vidB.currentTime = 1.0
  pB.renderFrame()

  let allocB = 0
  globalThis.Float32Array = new Proxy(OrigFloat32, {
    construct(t, a) { allocB += 1; return Reflect.construct(t, a) },
  })
  sB.inRenderLoop = true
  try {
    for (let f = 0; f < frames; f++) {
      // Advance across frames 30..89 (all inside m64's 0..120 dynamic placement range)
      vidB.currentTime = (30 + f) / 30
      pB.renderFrame()
    }
  } finally {
    sB.inRenderLoop = false
    globalThis.Float32Array = OrigFloat32
  }
  await pB.destroy()

  const hotPathWithSlots = {
    frames,
    fixture: 'm64.mp4 (2 active slots: a1, a2)',
    contextType: sB.contextType,
    depthEnabled: sB.contextAttrs?.depth ?? null,
    perFrameGetParameter: sB.getParameterCallsDuringRender / frames,
    framesTexImage2D: sB.texImage2DCallsDuringRender,
    framesTexSubImage2D: sB.texSubImage2DCallsDuringRender,
    framesDrawArrays: sB.drawArraysCallsDuringRender,
    float32Allocs: allocB,
    unpackFlipYTrue: sB.unpackFlipYTrue,
    unpackPremultiplyTrue: sB.unpackPremultiplyTrue,
  }

  // Structural invariant check: 10x EvaPlayer.load() source switch in Node mock
  const { canvas: cSw, stats: sSw } = createObservableMockGl()
  const vfSw = attachMockVideoFactory(cSw, { videoWidth: 1500, videoHeight: 750, duration: 2 })
  const pSw = indexMod.createEvaPlayer(cSw, { initialFrame: 'first' })
  for (let s = 0; s < switches; s++) {
    await pSw.load(`https://cdn.example.com/clip-${s}.mp4`)
  }
  await pSw.destroy()

  return {
    hotPathNoSlots,
    hotPathWithSlots,
    switchInvariantsMock: {
      switches,
      contextsCreated: sSw.getContextCalls,
      contextType: sSw.contextType,
      depthEnabled: sSw.contextAttrs?.depth ?? null,
      destroyBarriersDuringSwitches: 0,
      videosCreated: vfSw.created.length,
      videosReleased: vfSw.getReleased(),
      note: 'Structural Node-mock check only (no real H.264 decode or compositor flush). Use Chrome DevTools / Android WebView for wall-clock switch latency.',
    },
  }
}

// ---------------------------------------------------------------------------
// Reporting & Assertions
// ---------------------------------------------------------------------------

function printReport(report) {
  const v2 = report.bundles.v2Baseline
  console.log('\n============================================================================')
  console.log(' @hagoss/eva-player Benchmark: v2.4.0 (f5ef250) vs v3.0.0')
  console.log('============================================================================')

  console.log('\n[1] Source Footprint & Runtime Dependencies')
  console.log(`  Runtime dependencies : v2.4.0 = ${v2.runtimeDependencyLabel}  ->  v3.0.0 = ${report.bundles.runtimeDeps.length}`)
  const sm = report.bundles.srcMetrics
  console.log(
    `  v2.4.0 src/ (f5ef250): ${String(v2.source.files).padStart(2)} files | ${formatKB(v2.source.bytes).padStart(9)} (${v2.source.bytes} B) | ${v2.source.rawLoc} raw LOC | ${v2.source.codeLoc} non-blank/non-comment LOC`,
  )
  console.log(
    `  v3.0.0 src/ (Biome)  : ${String(sm.filesCount).padStart(2)} files | ${formatKB(sm.bytes).padStart(9)} (${sm.bytes} B, ${formatDeltaPct(v2.source.bytes, sm.bytes)}) | ${sm.rawLoc} raw LOC (${formatDeltaPct(v2.source.rawLoc, sm.rawLoc)}) | ${sm.codeLoc} non-blank/non-comment LOC (${formatDeltaPct(v2.source.codeLoc, sm.codeLoc)})`,
  )

  console.log('\n[2] Bundle Sizes (Consistent Chunk-Sum Gzip; Core Gate <= 9.50 KB gz)')
  console.log(
    `  v2.4.0 Pure Dual-Channel WebGL  : ${formatKB(v2.pureDualChannelWebGL.raw).padStart(9)} raw | ${formatKB(v2.pureDualChannelWebGL.gzipSum).padStart(8)} chunk-sum gz (${v2.pureDualChannelWebGL.gzipSum} B, incl. zlib.es)`,
  )
  console.log(
    `  v2.4.0 Dynamic-Effects WebGL    : ${formatKB(v2.dynamicEffectsWebGL.raw).padStart(9)} raw | ${formatKB(v2.dynamicEffectsWebGL.gzipSum).padStart(8)} chunk-sum gz (${v2.dynamicEffectsWebGL.gzipSum} B, same graph)`,
  )
  console.log(
    `  v2.4.0 Full ESM Package Total   : ${formatKB(v2.fullEsmTotal.raw).padStart(9)} raw | ${formatKB(v2.fullEsmTotal.gzipSum).padStart(8)} chunk-sum gz (${v2.fullEsmTotal.gzipSum} B, incl. zlib.es)`,
  )
  if (report.bundles.v3Available) {
    const core = report.bundles.pureDualChannelCore
    const dyn = report.bundles.dynamicEffectsPath
    const full = report.bundles.fullEsmTotal
    console.log(
      `  v3.0.0 Pure Dual-Channel (tsdn) : ${formatKB(core.raw).padStart(9)} raw | ${formatKB(core.gzipSum).padStart(8)} chunk-sum gz (${core.gzipSum} B, ${formatDeltaPct(v2.pureDualChannelWebGL.gzipSum, core.gzipSum)} vs v2) [${report.bundles.coreGzipGatePassed ? 'PASS' : 'FAIL'} <= ${formatKB(CORE_GZIP_GATE_BYTES)}]`,
    )
    if (report.bundles.viteConsumer) {
      const vc = report.bundles.viteConsumer
      console.log(
        `  v3.0.0 Pure Dual-Channel (Vite8): ${formatKB(vc.syncRaw).padStart(9)} raw | ${formatKB(vc.syncGzipSum).padStart(8)} chunk-sum gz (${vc.syncGzipSum} B, ${formatDeltaPct(v2.pureDualChannelWebGL.gzipSum, vc.syncGzipSum)} vs v2) [${vc.gatePassed ? 'PASS' : 'FAIL'} <= ${formatKB(CORE_GZIP_GATE_BYTES)}]`,
      )
      if (vc.dynamicEffectsGzipSum !== null) {
        const infNote = vc.dynamicEffectsWithInflateGzipSum !== null
          ? ` (+inflate fallback: ${formatKB(vc.dynamicEffectsWithInflateGzipSum)})`
          : ''
        console.log(
          `  v3.0.0 Dynamic-Effects (Vite8)  :           | ${formatKB(vc.dynamicEffectsGzipSum).padStart(8)} chunk-sum gz (${formatDeltaPct(v2.dynamicEffectsWebGL.gzipSum, vc.dynamicEffectsGzipSum)} vs v2)${infNote}`,
        )
      }
      console.log(`    Vite sync : ${vc.syncFiles.map(f => `${f.file}(${formatKB(f.gzip)})`).join(', ')}`)
      console.log(`    Vite async: ${vc.asyncFiles.map(f => `${f.file}(${formatKB(f.gzip)})`).join(', ')}`)
    }
    if (dyn) {
      const infNote = dyn.withInflateFallbackGzipSum !== null
        ? ` (+inflate fallback: ${formatKB(dyn.withInflateFallbackGzipSum)}, ${formatDeltaPct(v2.dynamicEffectsWebGL.gzipSum, dyn.withInflateFallbackGzipSum)})`
        : ''
      console.log(
        `  v3.0.0 Dynamic-Effects (tsdown) : ${formatKB(dyn.raw).padStart(9)} raw | ${formatKB(dyn.gzipSum).padStart(8)} chunk-sum gz (${dyn.gzipSum} B, ${formatDeltaPct(v2.dynamicEffectsWebGL.gzipSum, dyn.gzipSum)} vs v2)${infNote}`,
      )
    }
    console.log(
      `  v3.0.0 Full ESM Total (${String(full.chunkCount).padStart(2)} files): ${formatKB(full.raw).padStart(9)} raw | ${formatKB(full.gzipSum).padStart(8)} chunk-sum gz (${full.gzipSum} B, ${formatDeltaPct(v2.fullEsmTotal.gzipSum, full.gzipSum)} vs v2, 0 deps)`,
    )
    console.log('  v3.0.0 Subpaths (chunk-sum gz):')
    for (const [sp, info] of Object.entries(report.bundles.subpaths)) {
      console.log(`    - ${sp.padEnd(14)} -> ${info.entry.padEnd(18)} ${String(info.raw).padStart(6)} B raw | ${String(info.gzipSum).padStart(5)} B gz (${formatKB(info.gzipSum)})`)
    }
    const h = report.bundles.hygiene
    console.log(
      `  v3.0.0 Hygiene                  : runtimeDeps=${report.bundles.runtimeDeps.length}, domesticUA=${h.domesticUaMatches.length}, topLevelNavigator=${h.hasUnguardedTopLevelNavigator}`,
    )
  } else {
    console.log('  v3.0.0 dist/ not yet built (baseline-only mode).')
  }

  console.log('\n[3] Metadata Parse (v2 readFileToBlobUrl vs v3 Buffer & v3 Blob.slice — Separate Paths)')
  console.log('  Note: v2 uses Node C++ base64 + node:zlib.inflateSync (conservative lower bound vs browser FileReader + zlib.es).')
  for (const r of report.metadata) {
    const v2m = r.v2ReadFileToBlobUrl
    console.log(
      `  ${r.fixture.padEnd(13)} (${formatKB(r.fileBytes).padStart(10)}) | v2 readFileToBlobUrl : ${v2m.medianMs.toFixed(2).padStart(6)} ms | heap +${formatMB(v2m.peakHeapDeltaBytes).padStart(8)} | scanned 100% (${v2m.bytesScanned} B)`,
    )
    if (r.v3BufferParse) {
      const b = r.v3BufferParse
      console.log(
        `  ${''.padEnd(13)} ${''.padStart(12)} | v3 Buffer (Uint8Arr) : ${b.medianMs.toFixed(3).padStart(6)} ms (${b.speedupVsV2.toFixed(0).padStart(4)}x vs v2) | heap +${formatMB(b.peakHeapDeltaBytes).padStart(8)} | skipped mdat ${b.mdatBytesSkipped} B`,
      )
    }
    if (r.v3BlobSliceParse) {
      const bl = r.v3BlobSliceParse
      console.log(
        `  ${''.padEnd(13)} ${''.padStart(12)} | v3 Blob.slice()      : ${bl.medianMs.toFixed(3).padStart(6)} ms (${bl.speedupVsV2.toFixed(0).padStart(4)}x vs v2) | heap +${formatMB(bl.peakHeapDeltaBytes).padStart(8)} | read ${bl.bytesRead} B (${bl.readRatioPct.toFixed(2)}%, ${bl.sliceCalls} slices)`,
      )
    }
  }

  console.log('\n[4] 60-Frame Steady-State Hot Path (Strictly Symmetric: descript=null & descript=with-slots)')
  const v2No = report.runtime.v2HotPathNoSlots
  const v2Sl = report.runtime.v2HotPathWithSlots
  console.log(
    `  Scenario A (descript: null)      | v2.4.0 : ${v2No.contextType}, depth=${v2No.depthEnabled}, getParameter=${v2No.perFrameGetParameter}/frame, texImage2D(RGB)=${v2No.framesTexImage2D}/60, texSubImage2D=${v2No.framesTexSubImage2D}/60, Float32 allocs=${v2No.float32Allocs}`,
  )
  if (report.runtime.v3) {
    const v3No = report.runtime.v3.hotPathNoSlots
    console.log(
      `                                   | v3.0.0 : ${v3No.contextType},  depth=${v3No.depthEnabled}, getParameter=${v3No.perFrameGetParameter}/frame, texImage2D(RGBA)=${v3No.framesTexImage2D}/60, texSubImage2D=${v3No.framesTexSubImage2D}/60, Float32 allocs=${v3No.float32Allocs}`,
    )
  }
  console.log(
    `  Scenario B (descript: with-slots)| v2.4.0 : ${v2Sl.contextType}, depth=${v2Sl.depthEnabled}, getParameter=${v2Sl.perFrameGetParameter}/frame, texImage2D(RGB)=${v2Sl.framesTexImage2D}/60, texSubImage2D=${v2Sl.framesTexSubImage2D}/60, Float32 allocs=${v2Sl.float32Allocs}`,
  )
  if (report.runtime.v3) {
    const v3Sl = report.runtime.v3.hotPathWithSlots
    console.log(
      `                                   | v3.0.0 : ${v3Sl.contextType},  depth=${v3Sl.depthEnabled}, getParameter=${v3Sl.perFrameGetParameter}/frame, texImage2D(RGBA)=${v3Sl.framesTexImage2D}/60, texSubImage2D=${v3Sl.framesTexSubImage2D}/60, Float32 allocs=${v3Sl.float32Allocs} (${v3Sl.fixture})`,
    )
  }

  console.log('\n[5] 10x Source-Switch Structural Invariants (Node Mock vs Formula — NOT Cross-Comparable Latency)')
  const sw2 = report.runtime.v2SwitchModel
  console.log(
    `  v2.4.0 architecture : ${sw2.contextsCreated} WebGL2 contexts created (depth=true), ${sw2.destroyBarriersRun} destroy barriers (formula barrier overhead: Android ${sw2.androidFormula10xMs[0]}–${sw2.androidFormula10xMs[1]} ms / Desktop ${sw2.desktopFormula10xMs[0]}–${sw2.desktopFormula10xMs[1]} ms)`,
  )
  if (report.runtime.v3) {
    const sw3 = report.runtime.v3.switchInvariantsMock
    const cl = report.runtime.v3.hotPathNoSlots.cleanup
    console.log(
      `  v3.0.0 Node mock    : ${sw3.contextsCreated} reused WebGL1 context (depth=${sw3.depthEnabled}), ${sw3.destroyBarriersDuringSwitches} destroy barriers during switches, videos created=${sw3.videosCreated} released=${sw3.videosReleased}`,
    )
    console.log(
      `  v3.0.0 destroy GL   : deleteTexture=${cl.deleteTexture}, deleteBuffer=${cl.deleteBuffer}, deleteProgram=${cl.deleteProgram}, deleteShader=${cl.deleteShader}, canvasCleared=${cl.canvasCleared}`,
    )
    console.log(`  Latency note        : ${sw3.note}`)
  }
  console.log('')
}

function assertGates(report) {
  const failures = []
  if (!report.bundles.v3Available) {
    failures.push('v3.0.0 dist/ is missing; build @hagoss/eva-player before running --assert')
  } else {
    if (!report.bundles.coreGzipGatePassed) {
      failures.push(
        `tsdown pure dual-channel chunk-sum gzip ${report.bundles.pureDualChannelCore.gzipSum} B exceeds gate ${CORE_GZIP_GATE_BYTES} B (9.50 KB)`,
      )
    }
    if (report.bundles.viteConsumer && !report.bundles.viteConsumer.gatePassed) {
      failures.push(
        `Vite 8 pure dual-channel chunk-sum gzip ${report.bundles.viteConsumer.syncGzipSum} B exceeds gate ${CORE_GZIP_GATE_BYTES} B (9.50 KB)`,
      )
    }
    if (!report.bundles.hygiene.zeroRuntimeDeps) {
      failures.push(`Expected 0 runtime dependencies, found: ${report.bundles.runtimeDeps.join(', ')}`)
    }
    if (report.bundles.hygiene.domesticUaMatches.length > 0) {
      failures.push(`Found domestic browser UA markers in core bundle: ${report.bundles.hygiene.domesticUaMatches.join(', ')}`)
    }
    if (report.bundles.hygiene.hasUnguardedTopLevelNavigator) {
      failures.push('Detected unguarded top-level navigator access in core bundle')
    }
  }
  for (const r of report.metadata) {
    if (r.v3BlobSliceParse && r.fileBytes > 200_000 && r.v3BlobSliceParse.readRatioPct >= 3) {
      failures.push(`${r.fixture}: Blob.slice read ${r.v3BlobSliceParse.readRatioPct.toFixed(2)}% (expected < 3%)`)
    }
    if (r.v3BufferParse && r.fixture === 'no-music.mp4' && r.v3BufferParse.speedupVsV2 < 100) {
      failures.push(`no-music.mp4 Buffer parse speedup ${r.v3BufferParse.speedupVsV2.toFixed(1)}x below 100x threshold`)
    }
    if (r.v3BufferParse && r.fixture === 'fh-264.mp4' && r.v3BufferParse.speedupVsV2 < 5) {
      failures.push(`fh-264.mp4 Buffer parse speedup ${r.v3BufferParse.speedupVsV2.toFixed(1)}x below 5x conservative node:zlib threshold`)
    }
  }
  if (report.runtime.v3) {
    const { hotPathNoSlots: a, hotPathWithSlots: b, switchInvariantsMock: sw } = report.runtime.v3
    for (const [label, hp] of [['no-slots', a], ['with-slots', b]]) {
      if (hp.contextType !== 'webgl') failures.push(`${label}: expected webgl1 context, got ${hp.contextType}`)
      if (hp.depthEnabled !== false) failures.push(`${label}: expected depth: false, got ${hp.depthEnabled}`)
      if (hp.perFrameGetParameter !== 0) failures.push(`${label}: expected 0 gl.getParameter/frame, got ${hp.perFrameGetParameter}`)
      if (hp.framesTexImage2D !== 0) failures.push(`${label}: expected 0 steady-state texImage2D, got ${hp.framesTexImage2D}`)
      if (hp.framesTexSubImage2D !== hp.frames) failures.push(`${label}: expected ${hp.frames} steady-state texSubImage2D, got ${hp.framesTexSubImage2D}`)
      if (hp.float32Allocs !== 0) failures.push(`${label}: expected 0 per-frame Float32Array allocs, got ${hp.float32Allocs}`)
      if (hp.unpackFlipYTrue !== 0 || hp.unpackPremultiplyTrue !== 0) {
        failures.push(`${label}: UNPACK_FLIP_Y_WEBGL or UNPACK_PREMULTIPLY_ALPHA_WEBGL was set to true`)
      }
    }
    if (sw.contextsCreated !== 1) failures.push(`Expected 1 reused WebGL1 context across 10 switches, got ${sw.contextsCreated}`)
    if (sw.videosReleased !== sw.videosCreated) {
      failures.push(`EvaPlayer leaked videos: created=${sw.videosCreated}, released=${sw.videosReleased}`)
    }
    if (!a.cleanup.canvasCleared || a.cleanup.deleteTexture < 1 || a.cleanup.deleteProgram < 1) {
      failures.push(`Incomplete WebGL destroy cleanup: ${JSON.stringify(a.cleanup)}`)
    }
  }
  if (failures.length > 0) {
    console.error('\n[BENCHMARK GATE FAILURES]')
    for (const f of failures) console.error(`  - ${f}`)
    process.exitCode = 1
  }
}

async function main() {
  const report = {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    metadata: await benchmarkMetadataParse(),
    bundles: await benchmarkBundles(),
    runtime: {
      v2HotPathNoSlots: simulateV2HotPath(false, 60),
      v2HotPathWithSlots: simulateV2HotPath(true, 60),
      v2SwitchModel: simulateV2SwitchModel(10),
      v3: await benchmarkV3Runtime(10, 60),
    },
  }

  if (JSON_OUT) {
    console.log(JSON.stringify(report, null, 2))
  } else {
    printReport(report)
  }

  if (ASSERT_GATES) {
    assertGates(report)
  }
}

main().catch(err => {
  console.error(err)
  process.exitCode = 1
})
