# eva-player

[![npm version][npm-version-src]][npm-version-href]
[![npm downloads][npm-downloads-src]][npm-downloads-href]
[![bundle][bundle-src]][bundle-href]
[![License][license-src]][license-href]
[![github][github-src]][github-href]

> 轻量级、高性能、跨平台的 MP4 动效播放器

> [!NOTE]
> 本仓库基于 [YYEVA-Web](https://github.com/yylive/YYEVA-Web) fork，因原项目长期缺乏维护与更新，在此重新维护并持续迭代。npm 包名为 [`@hagoss/eva-player`](https://www.npmjs.com/package/@hagoss/eva-player)。

## 使用

- 安装、使用、配置项 [说明](packages/eva-player/README.md)
- Typescript [类型文件](packages/eva-player/src/type/mix.ts)

## 平台支持

- 支持 [Android](https://github.com/yylive/YYEVA-Android)、[iOS](https://github.com/yylive/YYEVA-iOS)、[Web](https://github.com/hagofe/eva-player)
- 素材制作 AE 插件 [详情](https://github.com/yylive/YYEVA/tree/main/AEP)

## 文档介绍

相关设计与原理文档仍参考上游 YYEVA：

- [第一篇:直播间礼物动效 - 实现方案](https://github.com/yylive/YYEVA/blob/main/直播间礼物动效实现方案.md)
- [第二篇:透明MP4礼物](https://github.com/yylive/YYEVA/blob/main/透明MP4礼物.md)
- [第三篇:变换矩阵在动画上一些应用](https://github.com/yylive/YYEVA/blob/main/变换矩阵在动画上一些应用.md)
- [第四篇:YYEVA , 让MP4静态资源也能够动态起来](https://github.com/yylive/YYEVA/blob/main/YYEVA-让MP4静态资源也能够动态起来.md)
- [第五篇:YYEVA设计规范](https://github.com/yylive/YYEVA/blob/main/YYEVA设计规范.md)
- [第六篇:YYEVA数据结构](https://github.com/yylive/YYEVA/blob/main/数据结构.md)

## 兼容性

- Web 兼容性 [详情](docs/device.md)
- Android WebView 频繁 destroy/重建闪屏：SharedImage mailbox 根因与包内屏障说明 [详情](docs/android-sharedimage-flash.md)

## 鸣谢

- 感谢 [Vap](https://github.com/Tencent/vap) 优秀的混合渲染方案，本项目 WebGL 部分复用了其思路
- 感谢原 [YYEVA-Web](https://github.com/yylive/YYEVA-Web) 开源贡献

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
