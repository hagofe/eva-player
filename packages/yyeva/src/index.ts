import config from 'src/helper/config'
import {logger, versionTips} from 'src/helper/logger'
import Player from 'src/player'
import {polyfill, wechatPolyfill} from './helper/polyfill'
import {isOffscreenCanvasSupported} from './helper/utils'
import type {MixEvideoOptions} from './type/mix'

const DEFAULT_OPTIONS: Partial<MixEvideoOptions> = {
  showVideo: false,
  useWorker: false,
  loop: true,
  autoplay: true,
  videoUrl: '',
  videoID: null,
  dataUrl: '',
  offset: 0,
  usePrefetch: true,
  useBitmap: true,
  useAccurate: true,
  useMetaData: false,
  alphaDirection: 'left',
  useVideoDBCache: true,
  useFrameCache: false,
  useOfsRender: false,
  resizeCanvas: 'percent',
  showPlayerInfo: true,
  forceBlob: false,
  checkTimeout: false,
  endPause: false,
  font: { overflow: 'cut' },
}

const EVENTS = ['Start', 'Stop', 'End', 'Pause', 'Resume', 'Process', 'Error'] as const

/** 同一 container 上未完成的 destroy，新建实例前必须等它结束 */
const pendingDestroyByContainer = new WeakMap<object, Promise<void>>()

/**
 * 进行中的 destroy（可并行）。
 * 注意：不要用串行队列——否则多实例 Destroy All 会一个个卸 DOM，体感很慢。
 * 新建前用 awaitAllInflightDestroys 挡住即可（SharedImage 进程级屏障）。
 */
const inflightDestroys = new Set<Promise<void>>()

const trackInflightDestroy = (p: Promise<void>): Promise<void> => {
  inflightDestroys.add(p)
  void p.finally(() => {
    inflightDestroys.delete(p)
  })
  return p
}

const awaitAllInflightDestroys = async () => {
  // 可能有 destroy 在 await 期间新入队，循环直到清空
  while (inflightDestroys.size > 0) {
    await Promise.all([...inflightDestroys])
  }
}

async function yyEva(options: MixEvideoOptions): Promise<Player> {
  const op = { ...DEFAULT_OPTIONS, ...options }

  // 功能特性检测与降级处理
  const featureChecks = {
    bitmap: () => self.createImageBitmap,
    offscreen: () => isOffscreenCanvasSupported() && op.useOfsRender,
    indexedDB: () => self.indexedDB,
    accurate: () => !(polyfill.android && polyfill.baidu)
  }

  if (!featureChecks.bitmap()) op.useBitmap = false
  if (!featureChecks.offscreen()) {
    op.useOfsRender = false
    op.useFrameCache = false
  }
  if (!featureChecks.indexedDB()) op.useVideoDBCache = false
  if (!featureChecks.accurate()) op.useAccurate = false

  // 特殊配置处理
  if (op.useMetaData) op.usePrefetch = true
  if (op.useFrameCache) op.useOfsRender = true

  // 日志设置
  logger.setup({level: op.logLevel, showtips: !!op.showPlayerInfo})

  // 等所有进行中的 destroy 结束再创建（跨 container；destroy 本身可并行）
  try {
    await awaitAllInflightDestroys()
  } catch (e) {
    logger.debug('[yyEva] inflight destroys rejected', e)
  }

  const container = op.container as object
  const pendingDestroy = pendingDestroyByContainer.get(container)
  if (pendingDestroy) {
    logger.debug('[yyEva] await pending destroy before create')
    try {
      await pendingDestroy
    } catch (e) {
      logger.debug('[yyEva] pending destroy rejected', e)
    }
  }

  // 微信环境处理
  if (polyfill.weixin && polyfill.ios) await wechatPolyfill.wxReady()

  // 创建播放器实例
  const player = new Player(op)

  // 绑定事件
  EVENTS.forEach(event => {
    const handler = op[`on${event}`]
    if (handler) player[`on${event}`] = handler
  })

  // 包装 destroy：登记 inflight + container 闸门；destroy 互相之间不串行
  const rawDestroy = player.destroy.bind(player)
  player.destroy = () => {
    const p = trackInflightDestroy(rawDestroy())
    pendingDestroyByContainer.set(container, p)
    void p.finally(() => {
      if (pendingDestroyByContainer.get(container) === p) {
        pendingDestroyByContainer.delete(container)
      }
    })
    return p
  }

  // 初始化播放器
  await player.setup()
  op.showPlayerInfo && versionTips(op, player)
  op.onGetConfig?.(op)

  return player
}

export const version = config.version
export const mode = config.mode
export {yyEva, wechatPolyfill}
export type YYEvaType = Player
export type YYEvaOptionsType = MixEvideoOptions
export default yyEva
