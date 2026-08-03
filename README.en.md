# eva-player

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]
[![bundle][bundle-src]][bundle-href]
[![License][license-src]][license-href]
[![github][github-src]][github-href]

> A lightweight, high-performance, cross-platform MP4 animation player.

> [!NOTE]
> This repository is a fork of [YYEVA-Web](https://github.com/yylive/YYEVA-Web). Because the upstream project has long lacked maintenance and updates, it is being actively maintained here. The npm package is [`@hagoss/eva-player`](https://www.npmjs.com/package/@hagoss/eva-player).

## Usage

- Install, usage, and options [Learn more](packages/eva-player/README.en.md)
- Typescript [Learn more](packages/eva-player/src/type/mix.ts)

## Platform support

- [Android](https://github.com/yylive/YYEVA-Android), [iOS](https://github.com/yylive/YYEVA-iOS), [Web](https://github.com/hagofe/eva-player)
- Effects production [AE Plug-in](https://github.com/yylive/YYEVA/tree/main/AEP)

## Technology sharing

Design and principle docs from upstream YYEVA:

- [Chapter 1: Live Room Gift Motive Effect - Realization Scheme](https://github.com/yylive/YYEVA/blob/main/直播间礼物动效实现方案.md)
- [Chapter 2: Transparent MP4 Animation](https://github.com/yylive/YYEVA/blob/main/透明MP4礼物.md)
- [Chapter 3: Some Applications of Transformation Matrix in Animation](https://github.com/yylive/YYEVA/blob/main/变换矩阵在动画上一些应用.md)
- [Chapter 4: YYEVA, Allowing MP4 Static Resources To Be Dynamic As Well](https://github.com/yylive/YYEVA/blob/main/YYEVA-让MP4静态资源也能够动态起来.md)
- [Chapter 5: Design Code YYEVA](https://github.com/yylive/YYEVA/blob/main/YYEVA设计规范.md)
- [Chapter 6: Data Structure Of YYEVA](https://github.com/yylive/YYEVA/blob/main/数据结构.md)

## Compatibility

- [Web compatibility](docs/device.md)
- Android WebView flash on rapid destroy/recreate: SharedImage mailbox root cause and in-player barriers — [docs (zh)](docs/android-sharedimage-flash.md)

## Thanks

- Thanks to [VAP](https://github.com/Tencent/vap) for the hybrid rendering approach reused in parts of this project's WebGL path
- Thanks to the original [YYEVA-Web](https://github.com/yylive/YYEVA-Web) project

<!-- Badged -->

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
