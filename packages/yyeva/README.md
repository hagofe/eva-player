# @hagoss/eva-player

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]
[![bundle][bundle-src]][bundle-href]
[![License][license-src]][license-href]
[![github][github-src]][github-href]

> 零运行时依赖、面向移动端低端 GPU 加固的高性能双通道透明 MP4（YYEVA / VAP）播放器（v3.0.0）。

Language: [English](./README.en.md)

## 核心特性（v3.0.0）

- **零运行时依赖 & 按需分包**：移除 `zlib.es`，ES2020 构建目标（Chromium 67 / iOS 13），`sideEffects: false`，全子路径 ESM + CJS + 严格 `.d.mts`/`.d.cts`，SSR 安全（零顶层 `window`/`document`/`navigator` 访问）。
- **PowerVR / 低端移动 GPU WebGL1 零拷贝加固**：固定 WebGL1 上下文（`depth: false, stencil: false, antialias: false, alpha: true, premultipliedAlpha: true, preserveDrawingBuffer: false`）、1×1 透明初始纹理、`gl.RGBA + texSubImage2D`、Shader 内 Y 轴翻转（关闭 `UNPACK_FLIP_Y`/`PREMULTIPLY`）、默认 `alphaMode: 'premultiplied'` + `min(rgb, vec3(a))` 防 H.264 透明噪点、`readyState >= 2 && !seeking` 双护栏、零每帧 `gl.getParameter()`、以及 `presentLastFrame()` 冻帧保活。
- **同上下文切源复用 & 作用域化 Android SharedImage 屏障**：同一 `EvaPlayer` 实例反复 `load(nextSrc)` 复用当前 WebGL1 上下文，彻底避免切源闪屏与 GPU 显存 ANR；卸载销毁时按 `<canvas>` 粒度执行 GPU flush 屏障后再无条件释放 `<video>` 硬件 `MediaCodec`（`removeAttribute('src'); load(); remove()`）。
- **按需懒加载动态图文与 Canvas2D 降级**：纯双通道播放零拉入动态图文、MP4 元数据解析或 Canvas2D 代码；仅在传入 `effects`/`slots`/`dataUrl` 或 `parseMeta: true` 时并行懒加载 `effects/runtime`（固定 Program 2 遮罩四边形硬件混合 + 纯 Canvas `measureText` 二分缩放/截断）；仅在 WebGL1 不可用或连续 `webglcontextlost` 时按需加载 `Canvas2DRenderer`。
- **6 个清晰子路径**：按需隔离纯元数据解析、外部 `<video>` 渲染器、单上下文多目标共享舞台、可选有界 IndexedDB 存储与 v2 兼容层。

## 安装

```shell
pnpm add @hagoss/eva-player
# or
npm i @hagoss/eva-player
```

## 6 个子路径一览

| 子路径 | 主要导出 | 适用场景 |
| --- | --- | --- |
| `@hagoss/eva-player` | `createEvaPlayer`, `preloadEva`, `evictEvaCache`, `isHevcSupported`, `EvaError`, `isEvaError`, `toEvaError` | 默认 v3 播放器（含同上下文换源、动态槽位、自动降级与内存 LRU） |
| `@hagoss/eva-player/meta` | `inspectEvaBuffer`, `parseEvaMeta`, `normalizeVapMeta`, `fetchEvaMeta` | **100% 零 DOM** MP4 盒遍历（O(1) 跳过 `mdat`，`Blob.slice()` 仅读 <0.5% 字节，优先原生 `DecompressionStream('deflate')` + 懒加载纯 TS Inflate） |
| `@hagoss/eva-player/renderers` | `createWebGLRenderer`, `createCanvas2DRenderer`, `createAutoRenderer` | 绑定外部自管 `<video>`（如帧级预览/对比工具台），`destroy()` 不触碰调用方 `<video>` |
| `@hagoss/eva-player/stage` | `createEvaStage` | 单 WebGL1 上下文多目标共享舞台（URL 去重 `<video>`/纹理池、`zOrder`、画布内 `fallback`、`IntersectionObserver` 离屏策略、`resumeAll()`） |
| `@hagoss/eva-player/storage-idb` | `createIndexedDbStorage` | 可选有界 LRU IndexedDB 持久化适配器（通过 `storage` 注入） |
| `@hagoss/eva-player/compat` | `yyEva`, `wechatPolyfill` | v2 平滑过渡兼容层（保留默认 `alphaDirection: 'left'`、旧 `mode` → CSS `object-fit`、微信与夸克/UC/百度/X5 适配） |

## 快速开始

### 1. 基础播放与同上下文切源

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

// 同上下文切源：复用 WebGL1 上下文，自动释放旧 <video> 解码器
await player.load({
  src: 'https://cdn.example.com/gift-b.mp4',
  hevcSrc: 'https://cdn.example.com/gift-b-hevc.mp4',
})
const outcome = await player.playOnce({ timeoutMs: 8000 })
if (outcome.status === 'ended') {
  console.log('completed')
}

// 播放中热更新动态槽位，不重载视频
await player.updateEffects({ nick: 'Player2' })

await preloadEva('https://cdn.example.com/gift-c.mp4', { mode: 'http' })
await player.destroy()
```

### 2. 单上下文多目标共享舞台（`/stage`）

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
stage.resumeAll() // 用户手势触发时批量恢复播放
handle.unregister()
await stage.destroy()
```

### 3. 零 DOM 元数据解析（`/meta`）与外部 `<video>` 渲染（`/renderers`）

```ts
import { inspectEvaBuffer, parseEvaMeta } from '@hagoss/eva-player/meta'
import { createAutoRenderer } from '@hagoss/eva-player/renderers'

// 零 DOM 上传校验（Node / Worker / 浏览器通用）
const summary = inspectEvaBuffer(await file.arrayBuffer())
const meta = summary.hasEmbeddedMeta ? await parseEvaMeta(file) : null

// 外部 <video> 帧级渲染（destroy 不修改 externalVideo）
const renderer = createAutoRenderer(canvas, { alphaDirection: 'right' })
renderer.bind(externalVideo, meta)
renderer.render({ forceUpload: true })
await renderer.destroy()
```

### 4. 可选持久化缓存（`/storage-idb`）

```ts
import { createEvaPlayer } from '@hagoss/eva-player'
import { createIndexedDbStorage } from '@hagoss/eva-player/storage-idb'

const storage = createIndexedDbStorage({ maxEntries: 20, maxBytes: 32 * 1024 * 1024 })
const player = createEvaPlayer(canvas, { storage })
```

## 核心配置项（`EvaPlayerOptions`）

| 选项 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `loop` | `boolean \| number` | `true` | `true` / `0` 无限循环，`false` / `1` 单次，`n > 1` 播放 `n` 次 |
| `afterEnd` | `'last-frame' \| 'first-frame' \| 'clear'` | `'last-frame'` | 有限播放结束后的画面行为 |
| `initialFrame` | `'none' \| 'first'` | `'none'` | 加载完成未播前是否渲染第 0 帧 |
| `endFrame` | `number \| null` | `null` | 提前停止/回环的目标帧号 |
| `muted` | `boolean` | `true` | 是否静音播放；非静音受限时触发 `autoplayBlocked` |
| `alphaDirection` | `'right' \| 'left'` | `'right'` | 无内嵌元数据时 Alpha 通道位置（v2 默认 `'left'`） |
| `alphaMode` | `'premultiplied' \| 'straight'` | `'premultiplied'` | 颜色通道预乘模式 |
| `renderer` | `'auto' \| 'webgl' \| 'canvas2d'` | `'auto'` | 渲染后端策略；`'auto'` 优先 WebGL1 并按需降级 Canvas2D |
| `maxFps` | `number \| null` | `null` | 可选帧率上限 |
| `syncIntrinsicSize` | `boolean` | `true` | 自动将 `<canvas>` 固有像素同步为展示尺寸，布局交由 CSS `object-fit` |
| `loadTimeoutMs` | `number` | `30000` | 媒体加载超时（毫秒） |
| `fallbackPolicy` | `{ maxContextLosses?, contextLossWindowMs?, fallbackToCanvas2D? }` | `2 次 / 窗口降级` | WebGL 上下文丢失降级策略 |
| `storage` | `EvaStorageAdapter \| false` | `false` | 可选外部二进制缓存适配器（如 `createIndexedDbStorage()`） |

## 从 v2 迁移

1. **零改动平滑过渡**：将主入口导入切换为 `@hagoss/eva-player/compat`，即可继续使用 `yyEva()` 与 `wechatPolyfill`（保持旧版默认 `alphaDirection: 'left'`、旧 `mode` 映射与可变 `onStart`/`onEnd`/`onError` 回调），并自动获得底层 WebGL1 零拷贝与 `MediaCodec` 清理收益：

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

2. **主要破坏性变更（v2 → v3）**：
   - 主入口导出改为纯 v3 API（`createEvaPlayer`），`yyEva` / `wechatPolyfill` 及微信/夸克/UC/百度/X5 适配移至 `@hagoss/eva-player/compat`。
   - 主入口默认 `alphaDirection: 'right'`、`muted: true`、`alphaMode: 'premultiplied'`。
   - 删除已废弃的 WebGPU 渲染器、`useFrameCache`、`useOfsRender`、`videoID` DOM 复用及默认无界 `useVideoDBCache`（改为可选 `@hagoss/eva-player/storage-idb`）。
   - 架构决策详情见 [ADR-0001](../../docs/adr/0001-webgl1-dual-shader-and-bundle-architecture.md) 与 [Android SharedImage 闪屏说明](../../docs/android-sharedimage-flash.md)。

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
