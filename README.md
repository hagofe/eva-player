# YY-EVA <sup>web</sup> (`@hagoss/eva-player` 3.0)

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]
[![bundle][bundle-src]][bundle-href]
[![License][license-src]][license-href]
[![github][github-src]][github-href]

> 零运行时依赖、面向移动端低端 GPU 加固的高性能双通道透明 MP4（YYEVA / VAP）播放器。

## 文档与入口

- 安装、6 个子路径 API 与 v2 → v3 迁移指南：[中文文档](packages/yyeva/README.md) ｜ [English](packages/yyeva/README.en.md)
- TypeScript 公共类型定义：[packages/yyeva/src/types.ts](packages/yyeva/src/types.ts)
- 架构决策记录（WebGL1 双固定 Shader、按需拆包与所有权边界）：[ADR-0001](docs/adr/0001-webgl1-dual-shader-and-bundle-architecture.md)
- Android WebView SharedImage mailbox 闪屏排查与屏障说明：[android-sharedimage-flash.md](docs/android-sharedimage-flash.md)
- 设备兼容性记录：[docs/device.md](docs/device.md)

## v3.0.0 子路径架构

- `@hagoss/eva-player`：`createEvaPlayer`、`preloadEva`、`evictEvaCache`、`isHevcSupported`、`EvaError`（PowerVR WebGL1 零拷贝加固、同上下文 `load()` 换源、按需懒加载动态图文与 Canvas2D）
- `@hagoss/eva-player/meta`：100% 零 DOM MP4 盒解析（O(1) 跳过 `mdat`、`Blob.slice()`、优先原生 `DecompressionStream('deflate')` + 懒加载纯 TS Inflate）
- `@hagoss/eva-player/renderers`：外部 `<video>` 帧级渲染器（`createWebGLRenderer`、`createCanvas2DRenderer`、`createAutoRenderer`）
- `@hagoss/eva-player/stage`：单 WebGL1 上下文多目标共享舞台（`createEvaStage`，URL 去重 `<video>`/纹理池、`zOrder`、画布内 `fallback`、离屏策略）
- `@hagoss/eva-player/storage-idb`：可选有界 LRU IndexedDB 存储适配器（`createIndexedDbStorage`）
- `@hagoss/eva-player/compat`：v2 平滑过渡兼容层（`yyEva` 默认 `alphaDirection: 'left'`、`wechatPolyfill` 与微信/夸克/UC/百度/X5 适配）

## 平台支持与设计文档

- 支持 [Android](https://github.com/yylive/YYEVA-Android)、[iOS](https://github.com/yylive/YYEVA-iOS)、[Web](https://github.com/hagofe/eva-player)
- 素材制作 AE 插件：[YYEVA AEP](https://github.com/yylive/YYEVA/tree/main/AEP)
- [直播间礼物动效 - 实现方案](https://github.com/yylive/YYEVA/blob/main/直播间礼物动效实现方案.md) · [透明 MP4 礼物](https://github.com/yylive/YYEVA/blob/main/透明MP4礼物.md) · [YYEVA 设计规范](https://github.com/yylive/YYEVA/blob/main/YYEVA设计规范.md) · [YYEVA 数据结构](https://github.com/yylive/YYEVA/blob/main/数据结构.md)

## 本地开发与验证

```shell
pnpm install
pnpm --filter @hagoss/eva-player typecheck
pnpm --filter @hagoss/eva-player test
pnpm --filter @hagoss/eva-player build
```

## 鸣谢

- 感谢 [Vap](https://github.com/Tencent/vap) 优秀的双通道混合渲染方案
- 感谢 UC、夸克浏览器团队与百度小程序团队提供的兼容性支持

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
