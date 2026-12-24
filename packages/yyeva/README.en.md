# @hagoss/eva-player

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]
[![bundle][bundle-src]][bundle-href]
[![License][license-src]][license-href]
[![github][github-src]][github-href]

> Zero-dependency, mobile-hardened dual-channel transparent MP4 (YYEVA / VAP) player (v3.0.0).

Language: [中文](./README.md)

## Highlights (v3.0.0)

- **Zero Runtime Dependencies & On-Demand Splitting**: Removed `zlib.es`, targeting ES2020 (Chromium 67 / iOS 13), `sideEffects: false`, strict TypeScript `.d.mts`/`.d.cts` across ESM + CJS, and 100% SSR-safe (no top-level `window`/`document`/`navigator` access).
- **PowerVR / Low-End Mobile WebGL1 Hardening**: Strict WebGL1 context (`depth: false, stencil: false, antialias: false, alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: false`), 1×1 transparent seed pixel, `gl.RGBA + texSubImage2D`, vertex-shader Y-flip (`UNPACK_FLIP_Y`/`PREMULTIPLY` always `false`), default `alphaMode: 'premultiplied'` with `min(rgb, vec3(a))` H.264 noise clamp, `readyState >= 2 && !seeking` upload guard, zero per-frame `gl.getParameter()` stalls, and `presentLastFrame()` frozen-frame preservation.
- **Same-Context Source Swapping & Scoped Android SharedImage Barrier**: Calling `player.load(nextSrc)` reuses the live WebGL1 context (eliminating context-churn flashes and GPU memory ANRs); teardown applies a per-canvas GPU flush barrier before unconditionally releasing hardware `<video>` `MediaCodec` decoders (`removeAttribute('src'); load(); remove()`).
- **Lazy Dynamic Effects & Canvas2D Fallback**: Pure dual-channel playback pays zero bytes for metadata parsing, dynamic slot rendering, or Canvas2D; `effects/runtime` (fixed Program 2 hardware-blended masked quads + Canvas `measureText` binary-search cut/zoom) loads in parallel only when `effects`/`slots`/`dataUrl` or `parseMeta: true` is used, and `Canvas2DRenderer` loads only on fallback or explicit selection.
- **6 Focused Subpaths**: Hard physical boundaries for zero-DOM metadata parsing, external `<video>` renderers, single-context multi-target shared stage, opt-in bounded IndexedDB caching, and v2 compatibility.

## Install

```shell
pnpm add @hagoss/eva-player
# or
npm i @hagoss/eva-player
```

## Subpath Exports

| Subpath | Main Exports | Purpose |
| --- | --- | --- |
| `@hagoss/eva-player` | `createEvaPlayer`, `preloadEva`, `evictEvaCache`, `isHevcSupported`, `EvaError`, `isEvaError`, `toEvaError` | Core v3 player (same-context `load()`, dynamic slots, lazy Canvas2D fallback, memory LRU) |
| `@hagoss/eva-player/meta` | `inspectEvaBuffer`, `parseEvaMeta`, `normalizeVapMeta`, `fetchEvaMeta` | **100% Zero-DOM** MP4 box walker (O(1) `mdat` skip, `Blob.slice()` reading <0.5% of file, native `DecompressionStream('deflate')` with lazy pure-TS inflate fallback) |
| `@hagoss/eva-player/renderers` | `createWebGLRenderer`, `createCanvas2DRenderer`, `createAutoRenderer` | External `<video>` binding for frame-scrubbing tools; `destroy()` never mutates or removes caller `<video>` |
| `@hagoss/eva-player/stage` | `createEvaStage` | Single WebGL1 context multi-target stage (URL-deduped `<video>` & texture pool, `zOrder`, in-canvas fallback, `IntersectionObserver` offscreen policy, `resumeAll()`) |
| `@hagoss/eva-player/storage-idb` | `createIndexedDbStorage` | Opt-in bounded LRU IndexedDB `EvaStorageAdapter` |
| `@hagoss/eva-player/compat` | `yyEva`, `wechatPolyfill` | Legacy v2 compatibility layer (`alphaDirection: 'left'` default, legacy `mode` → CSS `object-fit`, isolated WeChat/Quark/UC/Baidu/X5 shims) |

## Quick Start

### 1. Core Player & Same-Context Source Swap

```ts
import { createEvaPlayer, preloadEva } from '@hagoss/eva-player'

const canvas = document.querySelector<HTMLCanvasElement>('#eva')!
const player = createEvaPlayer(canvas, {
  loop: true,
  muted: true,
  alphaDirection: 'right',
  alphaMode: 'premultiplied',
  afterEnd: 'last-frame',
})

player.on('start', () => console.log('first frame painted'))
player.on('autoplayBlocked', (err) => console.warn('needs user gesture', err.code))

await player.load('https://cdn.example.com/gift-a.mp4', {
  effects: {
    nick: { text: 'Player1', color: '#ffffff', overflow: 'zoom' },
    avatar: { src: 'https://cdn.example.com/avatar.png', scaleMode: 'cover' },
  },
})
await player.play()

// Same-context swap: reuses WebGL1 context and releases previous <video>
await player.load({
  src: 'https://cdn.example.com/gift-b.mp4',
  hevcSrc: 'https://cdn.example.com/gift-b-hevc.mp4',
})
const outcome = await player.playOnce({ timeoutMs: 8000 })
if (outcome.status === 'ended') {
  console.log('completed')
}

// Hot-update dynamic slots without reloading the video
await player.updateEffects({ nick: 'Player2' })

await preloadEva('https://cdn.example.com/gift-c.mp4', { mode: 'http' })
await player.destroy()
```

### 2. Multi-Target Shared Stage (`/stage`)

```ts
import { createEvaStage } from '@hagoss/eva-player/stage'

const stage = createEvaStage(stageCanvas, {
  positioning: 'local',
  offscreenPolicy: 'pause-decode',
  maxFps: 30,
})

const handle = stage.register({
  src: 'https://cdn.example.com/pet.mp4',
  target: slotElement,
  zOrder: 10,
  fit: 'contain',
  fallback: { src: 'https://cdn.example.com/pet-static.png' },
})

handle.update({ zOrder: 20 })
stage.resumeAll() // Unlock playback inside a user gesture
handle.unregister()
await stage.destroy()
```

### 3. Zero-DOM Metadata (`/meta`) & External `<video>` Renderers (`/renderers`)

```ts
import { inspectEvaBuffer, parseEvaMeta } from '@hagoss/eva-player/meta'
import { createAutoRenderer } from '@hagoss/eva-player/renderers'

// Works in Node, Workers, and browsers without DOM
const summary = inspectEvaBuffer(await file.arrayBuffer())
const meta = summary.hasEmbeddedMeta ? await parseEvaMeta(file) : null

// Frame-accurate external <video> rendering
const renderer = createAutoRenderer(canvas, { alphaDirection: 'right' })
renderer.bind(externalVideo, meta)
renderer.render({ forceUpload: true })
await renderer.destroy()
```

### 4. Opt-In Bounded IndexedDB Storage (`/storage-idb`)

```ts
import { createEvaPlayer } from '@hagoss/eva-player'
import { createIndexedDbStorage } from '@hagoss/eva-player/storage-idb'

const storage = createIndexedDbStorage({ maxEntries: 20, maxBytes: 32 * 1024 * 1024 })
const player = createEvaPlayer(canvas, { storage })
```

## Configuration (`EvaPlayerOptions`)

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `loop` | `boolean \| number` | `true` | `true` / `0` infinite, `false` / `1` once, `n > 1` plays `n` times |
| `afterEnd` | `'last-frame' \| 'first-frame' \| 'clear'` | `'last-frame'` | Canvas state after a finite playback completes |
| `initialFrame` | `'none' \| 'first'` | `'none'` | Whether to paint frame 0 immediately on load while paused |
| `endFrame` | `number \| null` | `null` | Optional early stop / loop boundary frame index |
| `muted` | `boolean` | `true` | Start muted; unmuted blocks emit `autoplayBlocked` while keeping `ready` status |
| `alphaDirection` | `'right' \| 'left'` | `'right'` | Alpha channel side when no embedded metadata exists (v2 defaulted to `'left'`) |
| `alphaMode` | `'premultiplied' \| 'straight'` | `'premultiplied'` | RGB premultiplication mode |
| `renderer` | `'auto' \| 'webgl' \| 'canvas2d'` | `'auto'` | Renderer preference (`'auto'` uses WebGL1 with lazy Canvas2D fallback) |
| `maxFps` | `number \| null` | `null` | Optional frame-rate cap |
| `syncIntrinsicSize` | `boolean` | `true` | Sync `<canvas>` pixel dimensions to display size; style layout via CSS `object-fit` |
| `loadTimeoutMs` | `number` | `30000` | Media load timeout in milliseconds |
| `fallbackPolicy` | `{ maxContextLosses?, contextLossWindowMs?, fallbackToCanvas2D? }` | `2 losses` | Policy for falling back to Canvas2D on repeated `webglcontextlost` |
| `storage` | `EvaStorageAdapter \| false` | `false` | Optional persistent binary cache adapter (e.g. `createIndexedDbStorage()`) |

## Migrating from v2

1. **Zero-rewrite transition**: Switch your import to `@hagoss/eva-player/compat` to keep calling `yyEva()` and `wechatPolyfill` (preserving legacy `alphaDirection: 'left'`, legacy `mode` mapping, and mutable `onStart`/`onEnd`/`onError` hooks) on top of the v3 WebGL1 engine:

```ts
import { wechatPolyfill, yyEva } from '@hagoss/eva-player/compat'

await wechatPolyfill.wxReady()
const player = await yyEva({
  container,
  videoUrl,
  alphaDirection: 'left',
  loop: true,
})
player.start()
await player.destroy()
```

2. **Breaking Changes (v2 → v3)**:
   - Root entry exports the v3 API (`createEvaPlayer`); `yyEva`, `wechatPolyfill`, and domestic mobile browser shims moved to `@hagoss/eva-player/compat`.
   - Root defaults changed to `alphaDirection: 'right'`, `muted: true`, and `alphaMode: 'premultiplied'`.
   - Removed WebGPU renderer, `useFrameCache`, `useOfsRender`, `videoID` DOM element reuse, and default unbounded `useVideoDBCache` (opt in via `@hagoss/eva-player/storage-idb`).
   - See [ADR-0001](../../docs/adr/0001-webgl1-dual-shader-and-bundle-architecture.md) and [Android SharedImage Flash Guide](../../docs/android-sharedimage-flash.md) for architectural rationale.

<!-- Badges -->

[npm-version-src]: https://img.shields.io/npm/v/@hagoss/eva-player?style=flat&colorA=18181B&colorB=F0DB4F
[npm-version-href]: https://npmjs.com/package/@hagoss/eva-player
[npm-downloads-src]: https://img.shields.io/npm/dm/@hagoss/eva-player?style=flat&colorA=18181B&colorB=F0DB4F
[npm-downloads-href]: https://npmjs.com/package/@hagoss/eva-player
[bundle-src]: https://img.shields.io/bundlephobia/minzip/@hagoss/eva-player?style=flat&colorA=18181B&colorB=F0DB4F
[bundle-href]: https://bundlephobia.com/result?p=@hagoss/eva-player
[license-src]: https://img.shields.io/github/license/hagofe/eva-player.svg?style=flat&colorA=18181B&colorB=F0DB4F
[license-href]: https://github.com/hagofe/eva-player/blob/main/LICENSE
[github-src]: https://img.shields.io/badge/github-eva--player-blue?style=flat&colorA=18181B&colorB=F0DB4F
[github-href]: https://github.com/hagofe/eva-player
