# Android WebView：SharedImage mailbox 闪屏说明

> 问题专题：Android WebView 上 Eva（WebGL + video）频繁 **destroy ↔ 重建** 时概率性闪黑 / 闪屏。  
> 根因：Chromium GPU **SharedImage mailbox use-after-free**，不是单纯 CSS / loading 空窗。  
> 本仓库修复：可 await 的 `destroy`、GPU flush、`webglcontextlost` 等待、立刻 `detachFromDom`，以及 `yyEva` 创建前等待 inflight destroy。

---

## 1. 现象

| 项 | 描述 |
| --- | --- |
| 场景 | 业务侧频繁切换动效：WebGL Eva 反复 **播放 ↔ 销毁 / 重建** |
| 表现 | Android WebView 概率性 **整页或局部闪黑 / 闪一下** |
| 特征 | iOS 少见；桌面 Chrome 难复现；与切换速度、实例数正相关 |
| 易误判 | 「loading 图闪一下」「v-if 空窗」「组件封装问题」 |

**结论**：根因在 Chromium GPU **SharedImage mailbox** 竞态，不是单纯业务 UI。

---

## 2. 如何定位到 GPU

### 2.1 分层排除

```mermaid
flowchart TD
  A[① 业务页闪屏] --> B[② 独立复现页<br/>仍用封装组件]
  B --> C{还闪吗?}
  C -->|不闪| B1[查业务：路由 / UI / 切换逻辑]
  C -->|仍闪| D[③ 直挂 yyEva<br/>去掉封装]
  D --> E{还闪吗?}
  E -->|不闪| E1[查封装 destroy / init 时序]
  E -->|仍闪| F[④ adb 抓 GPU 日志]
  F --> G{有 ProduceSkia / mailbox?}
  G -->|有| H[SharedImage 竞态<br/>修播放器侧]
  G -->|无| I[再查 UI / 资源加载]
```

要点：

1. 独立复现页排除路由、全局状态、其它 UI。
2. 去掉封装直调 `yyEva` 仍复现 → 指向 **播放器销毁时序 + WebView GPU**。
3. App 常规 dump 往往没有 Chromium GPU tag，需专用 `adb logcat`。

### 2.2 抓取命令与信号

```bash
adb logcat -v threadtime | grep -E \
  'SharedImage|ProduceSkia|non-existent mailbox|ERROR:gpu|webglcontextlost|RENDER WARNING|WebGL|texture bound'
```

典型日志：

```text
SharedImageManager::ProduceSkia: Trying to Produce a Skia representation from a non-existent mailbox.
RENDER WARNING: texture bound to texture unit 1 is not renderable
```

| 日志 | 含义 | 与代码的关系 |
| --- | --- | --- |
| `ProduceSkia` + `non-existent mailbox` | 合成器拿着**旧取件码**去取图，资源已回收 | **强证据**：destroy 过快 / 立刻新建，GPU 未跟上 |
| `texture … is not renderable` | 某纹理槽绑了无效源 | 常见于 video/canvas 已卸仍有一帧在用旧纹理 |
| `.WebGL-0x…` 上下文 ID 频繁变化 | 不断新建 / 销毁 WebGL 上下文 | 对应狂切 `destroy`↔`yyEva` |

---

## 3. 根因（白话）

### 3.1 一句话

**画面纹理（SharedImage）在 GPU 侧已释放，合成器还拿着旧 mailbox 去 `ProduceSkia` → 取不到 → 闪一下。**

### 3.2 术语对照

| 术语 | 可当成 | 说明 |
| --- | --- | --- |
| 纹理 / texture | 柜里的图 | 最终要画到屏幕的像素 |
| SharedImage | 跨进程快递柜格子 | 浏览器进程与 GPU 进程共享的图像资源；Android WebView 上 canvas / video 常走这套 |
| mailbox | 取件码 | 指向 SharedImage 的句柄 |
| 合成器 | 贴屏的人 | 可能比 JS 晚几拍才用到刚销毁的层 |
| ProduceSkia | 用取件码取出可绘制对象 | mailbox 对应资源没了 → 日志失败 → 该帧花/闪 |

JS 里常见踩坑：

```ts
player.destroy()           // 以为销毁完了（fire-and-forget）
await yyEva({ container }) // 马上新建 WebGL
```

实际时间线：

```text
停播 / 卸 DOM / loseContext     合成器仍可能引用旧 mailbox
        |------------------------------------>|
        新建 WebGL / 新 texImage2D
        |---- overlap：竞态窗口 ---->
```

`destroy()` 返回（甚至 Promise resolve）**不保证** GPU 进程已不再使用旧 mailbox。

### 3.3 为何「业务只改 stop/play」不够

- **stop/play** 减少重建 → 应优先，能大幅降频。
- 卸载、换源、`onUnmounted`、调试页 Destroy 仍会走 destroy。
- 封装层常不 await → **播放器必须自带屏障**。

---

## 4. 本仓库修复方案

### 4.1 `destroy` 时序

```text
1. renderGeneration++        → 作废进行中的帧回调
2. stop / pause / 清 onUpdate
3. detachFromDom()           → 视觉立刻消失（不等 GPU）
4. 卸 video 事件（暂留元素）
5. waitForGpuFlush           → 让合成器消化在途 mailbox
6. WebGL：unbind → loseContext → await contextlost（超时兜底）
7. 再卸 video / revoke blob
8. waitForGpuFlush 再一次
9. 清空引用；同实例重复 destroy 复用同一 Promise
```

主动 destroy 时 **不对** `webglcontextlost` 做 `preventDefault`，避免再走 `contextrestored` 占坑。

### 4.2 工厂层闸门（`yyEva`）

```text
yyEva(container)
  ├─ await 所有 inflight destroy（跨实例；SharedImage 进程级）
  ├─ await 同 container 的 pending destroy（若有）
  └─ new Player → setup → 包装 destroy 登记到 inflight + WeakMap
```

业务即使 `void destroy()`，下一次同页 `yyEva` 也会在包内等到释放完成。

**注意**：destroy **彼此可并行**（多实例 Destroy All 立刻一起消失）；**新建前**才汇合等待全部 inflight。曾试过全局串行 destroy，闪屏更稳但多实例会一个个卸 DOM，体验差，已弃用。

### 4.3 flush 参数（经验值）

Chromium **没有**「mailbox 已释放」的 JS 回调，只能用显示帧 + macrotask 对齐合成器：

| 环境 | 帧数 | settle |
| --- | --- | --- |
| Android | 4 | 32ms |
| 其它 | 3 | 16ms |

前后各一轮。属务实硬编码，非精确 API。

### 4.4 业务侧建议

| 建议 | 原因 |
| --- | --- |
| 切换优先 **stop / play**，少 destroy→init | 从源头减少 GPU 抖动 |
| 必须销毁时尽量 **await destroy()** 再重建 | 双保险；包内闸门兜底 |
| 确认依赖已包含本修复 | 避免 CDN / WebView 缓存旧包 |

---

## 5. 相关源码

| 路径 | 说明 |
| --- | --- |
| `packages/eva-player/src/player/index.ts` | `doDestroy` / flush / renderGeneration |
| `packages/eva-player/src/index.ts` | inflight destroy 闸门、per-container pending |
| `packages/eva-player/src/player/render/webgl/index.ts` | `detachFromDom` / `loseContext` / 等 contextlost |
| `packages/eva-player/src/helper/utils.ts` | `waitForGpuFlush` |

---

## 6. FAQ

**Q：为什么不直接 `setTimeout(500)`？**  
A：能「压住」但拖慢所有销毁；用 rAF 对齐合成帧，并在 create 闸门汇合等待更贴 GPU。

**Q：业务全部 await destroy 是否还要包内闸门？**  
A：要。多实例并行 destroy、unmount、第三方封装仍会 fire-and-forget。

**Q：硬编码 4 帧优雅吗？**  
A：不优雅，但是对「无完成回调」问题的务实解；可后续做成命名常量或可选 options。

---

## 7. Takeaway

1. WebGL + video 在 Android WebView 上，**destroy 是跨进程异步问题**，不能当同步 DOM 清理。
2. **隔离复现页** 再抓 GPU 日志，比在大业务页里猜更快。
3. 播放器提供 **awaitable destroy + 创建闸门**；业务减少无谓重建。
4. **安全屏障别做成串行卸 UI**——GPU 等待可后台做，画面应立刻清。
