---
status: accepted
---

# 采用 WebGL1 双固定 Shader、按需分包与严格所有权边界重构 `@hagoss/eva-player` 3.0

`@hagoss/eva-player` 3.0 彻底放弃 v2.4.0 的 WebGL2 / WebGPU / 动态 GLSL / 全局单次上下文设计，围绕三条难逆转的底层边界重构引擎：**WebGL1 零拷贝同上下文渲染**、**88% 纯双通道核心与按需懒加载/子路径物理隔离**、以及 **`EvaPlayer` / `/renderers` / `/stage` 之间的 `<video>` 与 GL 上下文所有权边界**。整库彻底删除 WebGPU / MCache / MSE 等 1,061 行历史死代码，运行时 npm 依赖由 `1 (zlib.es)` 降为 `0`，88% 纯双通道同步核心 chunk-sum 降至 ~8.8 KB gzip（对比 v2.4.0 纯 WebGL 路径 20.72 KB 降幅 -57.6%），目标兼容基线对齐 ES2020（Chromium 67 / iOS 13）。

## 1. WebGL1 零拷贝不变量、同上下文复用与删减历史包袱

- **为什么锁死 WebGL1 且固化 PowerVR GE8322 不变量**：v2.4.0 使用 WebGL2 + `depth: true` + `gl.RGB` + 每帧 `texImage2D` + `UNPACK_FLIP_Y_WEBGL` / `UNPACK_PREMULTIPLY_ALPHA_WEBGL`，在低端 Android GPU（PowerVR GE8322 等）上破坏 `SurfaceTexture → EGLImage` 零拷贝路径；未预填充纹理且缺少 `readyState >= 2 && !seeking` 护栏导致持续刷屏 `texture unit is not renderable`；每次切源销毁并重建上下文既触发 Android Chromium `SharedImage mailbox` 闪屏（见 [android-sharedimage-flash.md](../android-sharedimage-flash.md)），又诱发 `IMGSRV AllocateTextureMemory` 与 40s GPU Hang ANR。
  - v3.0.0 在 `src/renderers/glKernel.ts` 中强制固化：`webgl`（`alpha: true, premultipliedAlpha: true, antialias: false, depth: false, stencil: false, preserveDrawingBuffer: false, failIfMajorPerformanceCaveat: false`）、纹理创建即上传 1×1 透明像素、永不开启 `UNPACK_FLIP_Y/PREMULTIPLY`（由 Vertex Shader 完成 Y 轴翻转）、`gl.RGBA + UNSIGNED_BYTE`（仅首次或分辨率变化走 `texImage2D`，稳态帧一律 `texSubImage2D`）、上传前双护栏（`readyState >= 2 && !seeking && videoWidth > 0 && videoHeight > 0`）、零每帧 `gl.getParameter()` 与零每帧 `Float32Array` 分配、以及销毁时显式 `deleteTexture/Buffer/Program/Shader` + `canvas.width = canvas.height = 0` + `WEBGL_lose_context`。
  - 默认 `alphaMode: 'premultiplied'` 并在 Fragment Shader 做 `min(rgb, vec3(a))` 夹紧：核实存量 100% YYEVA / Kiln / 跑酷 MP4 均按黑底预乘编码，若默认按 `'straight'` 再乘一次 `a` 会导致边缘发黑；夹紧则消除 H.264 4:2:0 压缩在透明区产生的加色噪点（非预乘素材可显式选 `'straight'`）。
  - 在 `preserveDrawingBuffer: false` 下引入 `presentLastFrame()`：容器 resize 或页面切回前台时直接重绘驻留 GPU 纹理而不重新上传 `<video>`，保证暂停首帧与 `afterEnd: 'last-frame'` 冻帧不被合成器清空。
- **同上下文 `load()` 复用与作用域化销毁屏障**：`EvaPlayer.load(nextSrc)` 复用当前 WebGL1 上下文与着色器（10 次连续切源仅 1 个上下文、0ms 销毁屏障）；仅在真正销毁 WebGL 上下文时通过 `src/gpuBarrier.ts` 按 `<canvas>` 粒度（`WeakMap`）执行 Android SharedImage flush，且 Android UA 检测惰性发生在销毁路径内部，不再以进程级全局锁阻塞无关实例，同时保证 SSR 零顶层 `navigator` 访问。
- **彻底删除 WebGPU、MCache 与默认无界 IndexedDB**：GitLab 649 个活跃前端仓普查确认 WebGPU（695 LOC，每帧泄漏 `GPUBuffer`）、`MCache/renderCache`（262 LOC，泄漏 `ImageBitmap`）与 `mse.ts`（104 LOC 死代码）均为 **0 仓使用**；默认无界写 IndexedDB 持续膨胀磁盘，改为显式可选的有界 LRU 适配器 `@hagoss/eva-player/storage-idb`。

## 2. 静态 Program 1 核心、按需懒加载与 `/compat` 物理隔离

- **双固定 Shader 拆包替代动态 GLSL**：约 88% 线上动效为纯双通道透明 MP4（无动态图文）。主入口同步路径只含静态 Program 1 基础视频渲染 + `VideoDriver` + `EvaPlayer` + `gpuBarrier`；动态槽位渲染改为固定 Program 2（`src/effects/overlayPass.ts`，仅对当前帧活跃槽位画小四边形，使用硬件 `BLEND(ONE, ONE_MINUS_SRC_ALPHA)` 与 `src.rgb * (src.a * mask)`，根除动态 GLSL 拼接、每帧 `MAX_TEXTURE_IMAGE_UNITS` 停顿、槽位数量硬上限与二次预乘发黑），随 `src/effects/runtime.ts`（含 `src/meta/index.ts`、`src/cache.ts` 与纯 Canvas `ctx.measureText` O(log N) 二分缩放/截断，零 DOM 回流、零 `convertToBlob()` PNG 往返）一起藏在静态字面量相对路径 `import('./effects/runtime')` 后。仅当传入 `effects`/`slots`/`dataUrl` 或 `parseMeta: true` 时与 MP4 请求并行加载（0ms 额外延迟），且绝不缓存 rejected Promise。
- **Zero-DOM `/meta` 与双层解压策略**：`@hagoss/eva-player/meta` 运行时与 `.d.mts` 均 100% 零 DOM，按 MP4 顶层盒头（32/64-bit `largesize`）O(1) 跳过 `mdat`（对 `Blob`/`File` 经 `Blob.slice()` 仅读 <0.5% 字节，告别 v2.4.0 整文件 Base64 转换的 40MB 堆峰值）；解压优先调用原生 `DecompressionStream('deflate')`，仅在缺失该 API 的 Chrome 67–79 / iOS 13–16.3 再按需 `import('./inflate')` 加载纯 TS RFC 1950/1951 回退（ESM 与 CJS 均干净拆为独立 chunk）。
- **按需降级 `Canvas2DRenderer` 与国内兼容层剥离**：`createCanvas2DRenderer`（双画布上限 + `willReadFrequently: true` 零 Chrome 告警）在 `/renderers` 同步导出，而在 `createEvaPlayer` 中仅当显式指定 `renderer: 'canvas2d'`、WebGL1 初始化失败或窗口期内 `webglcontextlost >= maxContextLosses` 时才动态 `import('./renderers/canvas2d')`；WeChat（`WeixinJSBridgeReady`）、夸克/UC/百度/X5 UA 嗅探及旧版默认参数（`alphaDirection: 'left'`、旧 `mode` → CSS `object-fit`、`yyEva()`）全部收口至 `@hagoss/eva-player/compat`，保持主包 SSR 纯净。

## 3. `<video>` 严格所有权分离与 `EvaStage` 并列复用 `glKernel`

- **外部 `<video>` 仅归 `/renderers`，`EvaPlayer` 100% 独占自管 `<video>`**：v2.4.0 的 `videoID` 复用机制存在双重陷阱——默认以 URL 为 ID 导致同页多实例互杀 `<video>`，手配 `videoID` 又导致销毁跳过 `removeAttribute('src'); load(); remove()` 泄漏硬件 `MediaCodec`。v3.0.0 切断混合所有权：
  - `EvaPlayer` 绝不接受外部 `<video>`、绝不复用 DOM `id`，换源与销毁一律经 `releaseManagedVideo` 无条件执行 `cancelVideoFrameCallback → 解绑监听 → pause() → removeAttribute('src') → load() → remove()`；
  - 需要绑定调用方自管 `<video>` 做暂停帧对比的场景（如预览工具台 `fex/kiln-page`）明确走 `@hagoss/eva-player/renderers`（`bind(video, meta)`），并保证渲染器 `destroy()` 绝不修改或移除外部 `<video>`。
- **`EvaStage` 并列复用 `glKernel`，而非包装 N 个 `EvaPlayer`**：同屏多动画场景（如跑酷页 7+ 宠物）若叠加 N 个 `EvaPlayer`，会分配 N 个 WebGL 上下文（触发低端机上限与显存 ANR）、为相同 URL 创建重复硬件解码器，且无法与静态兜底图在同一画布内交错排序。`@hagoss/eva-player/stage` 作为独立子路径与 `EvaPlayer` 并列复用内部 `glKernel` 与 `gpuBarrier`：单 WebGL1 上下文（`SCISSOR_TEST + BLEND`）、按 URL 引用计数去重 `<video>` 与纹理池、同画布 `zOrder` 交错绘制 `in-canvas fallback`（`webglcontextlost` 时交还 DOM 兜底）、以及基于 `IntersectionObserver` 的 `skip-upload` / `pause-decode` 离屏策略；普通单播页面不引入 `/stage` 即可零字节开销。

## Considered Options

- **继续在 WebGL2 上修补，或保留 WebGPU 与动态 GLSL 切换开关**：无法规避低端机 WebGL2/PowerVR 零拷贝退化与每帧驱动开销，且动态 GLSL + WebGPU 维护与体积成本均由 88% 纯双通道场景买单。
- **在 `EvaPlayer` 中用 `EvaSource = string | File | HTMLVideoElement` 兼容外部 `<video>`**：会把「拥有 vs 借用」条件分支扩散到换源、循环、销毁和错误恢复的每条路径，重新引入条件跳过清理导致的 `MediaCodec` 泄漏风险。
- **让单一入口依靠打包器 Tree-shaking 消除元数据、多目标舞台与兼容层**：存量老 Webpack / CJS 工程无法可靠剥离跨模块副作用与动态兼容逻辑；显式 6 子路径（`.` / `/meta` / `/renderers` / `/stage` / `/storage-idb` / `/compat`）叠加静态字面量动态 `import()` 才提供可验证的硬边界。
- **用 `EvaStage` 内部托管 N 个 `EvaPlayer` 或让主入口直接导出 `createEvaStage`**：前者直接违背单上下文与 URL 级 `<video>` 去重初衷，后者会把多目标布局/IO 调度打进单播首包。

## Consequences

- **主包默认行为变更（3.0 Breaking Change）**：主入口默认 `alphaDirection: 'right'`、`muted: true`、`alphaMode: 'premultiplied'`，且取消默认自动写 IndexedDB；存量业务若需零改平滑迁移，先经 `@hagoss/eva-player/compat`（保留 `alphaDirection: 'left'` 与 `wechatPolyfill`）过渡，持久化缓存按需接入 `@hagoss/eva-player/storage-idb`。
- **销毁顺序硬约束**：无论是 `EvaPlayer` 还是 `EvaStage`，在 Android 上销毁 WebGL 上下文时都必须先暂停解码并在 `runDestroyWithBarrier` 内完成 `destroyGlKernel`（释放纹理/缓冲/着色器并 `loseContext`），再执行 `video.removeAttribute('src'); load(); remove()`，避免提前卸载视频引发 `SharedImage` 竞态。
- **打包契约约束**：`src/index.ts` 与 `src/player.ts` 禁止静态导入 `./meta/*`、`./effects/*`、`./renderers/canvas2d`、`./stage`、`./storageIdb`、`./compat`；所有按需加载必须使用包内静态字面量相对路径 `import()`，由 `tsdown`（ESM + CJS）与真实消费端 Vite 构建门禁持续校验。
