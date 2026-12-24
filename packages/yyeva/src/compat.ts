import {EvaError} from './error'
import {createEvaPlayer} from './player'
import type {
  EvaEffectInput,
  EvaEffectsMap,
  EvaSourceInput,
  EvaTextEffect,
  LegacyYYEvaHandle,
  LegacyYYEvaOptions,
  WechatPolyfill,
} from './types'

export type {LegacyYYEvaHandle, LegacyYYEvaOptions, WechatPolyfill} from './types'

type WxWindow = {yyeva_wx_is_ready?: boolean; WeixinJSBridge?: unknown}
const MODE_FIT: Record<NonNullable<LegacyYYEvaOptions['mode']>, string> = {
  AspectFill: 'cover',
  cover: 'cover',
  vertical: 'cover',
  AspectFit: 'contain',
  contain: 'contain',
  horizontal: 'contain',
  Fill: 'fill',
}
let wxReadyFlag = false
const wxWaiters = new Set<() => void>()
const wxWin = (): WxWindow | null => (typeof window !== 'undefined' ? (window as unknown as WxWindow) : null)

function detectEnv() {
  const ua = typeof navigator !== 'undefined' ? (navigator.userAgent || '').toLowerCase() : ''
  return {
    weixin: ua.includes('micromessenger'),
    ios: /iphone|ipad|ipod/.test(ua),
    android: /android|adr/.test(ua),
    quark: ua.includes('quark'),
    uc: ua.includes('ucbrowser'),
    baidu: /baidu/.test(ua),
    x5: ua.includes('tbs/') || ua.includes('mqqbrowser') || ua.includes('micromessenger'),
  }
}

function patchUrl(src: string | File, env: ReturnType<typeof detectEnv>): string | File {
  if (!env.quark || !env.android || typeof src !== 'string' || /^(blob|data):/i.test(src) || /_quark_\d+/.test(src))
    return src
  return `${src}${src.includes('?') ? '&' : '?'}_quark_${Math.floor(Math.random() * 100_000)}`
}

function parseFontStyle(raw: unknown): Pick<EvaTextEffect, 'fontWeight' | 'fontSize' | 'fontFamily'> {
  if (typeof raw !== 'string' || !raw.trim()) return {}
  const m = raw.trim().match(/^(.*?)\b(\d+(?:\.\d+)?)px(?:\s+(.+))?$/i)
  if (!m) return {}
  const wt = m[1]
    .trim()
    .split(/\s+/)
    .find(t => /^(bold|bolder|lighter|normal|[1-9]00)$/i.test(t))
  return {...(wt ? {fontWeight: wt} : {}), fontSize: Number(m[2]), ...(m[3]?.trim() ? {fontFamily: m[3].trim()} : {})}
}

function mapLegacyEffects(raw: Record<string, unknown>): EvaEffectsMap {
  const defColor = typeof raw.fontColor === 'string' ? raw.fontColor : undefined
  const defSize = typeof raw.fontSize === 'number' ? raw.fontSize : undefined
  const defStyle = parseFontStyle(raw.fontStyle)
  const hasDef = Boolean(
    defColor || defSize !== undefined || defStyle.fontSize !== undefined || defStyle.fontFamily || defStyle.fontWeight,
  )
  const out: EvaEffectsMap = {}
  for (const [k, v] of Object.entries(raw)) {
    if (k === 'fontColor' || k === 'fontSize' || k === 'fontStyle') continue
    if (typeof v === 'string') {
      out[k] =
        hasDef && !/^((?:https?:)?\/\/|data:|blob:|\/|\.{1,2}\/)/i.test(v)
          ? {
              text: v,
              ...defStyle,
              ...(defColor ? {color: defColor} : {}),
              ...(defSize !== undefined ? {fontSize: defSize} : {}),
            }
          : v
    } else if (v && typeof v === 'object' && typeof (v as Record<string, unknown>).text === 'string') {
      const o = v as Record<string, unknown>,
        st = parseFontStyle(o.fontStyle)
      const color = typeof o.color === 'string' ? o.color : typeof o.fontColor === 'string' ? o.fontColor : defColor
      const fontSize = typeof o.fontSize === 'number' ? o.fontSize : (st.fontSize ?? defSize ?? defStyle.fontSize)
      const fontFamily = typeof o.fontFamily === 'string' ? o.fontFamily : (st.fontFamily ?? defStyle.fontFamily)
      const fontWeight = (o.fontWeight ?? st.fontWeight ?? defStyle.fontWeight) as string | number | undefined
      out[k] = {
        text: o.text as string,
        ...(color ? {color} : {}),
        ...(fontSize !== undefined ? {fontSize} : {}),
        ...(fontFamily ? {fontFamily} : {}),
        ...(fontWeight !== undefined ? {fontWeight} : {}),
        ...(o.align ? {align: o.align as CanvasTextAlign} : {}),
        ...(o.overflow ? {overflow: o.overflow as 'zoom' | 'cut'} : {}),
      }
    } else out[k] = v as EvaEffectInput
  }
  return out
}

export const wechatPolyfill: WechatPolyfill = {
  get ready() {
    return Boolean(wxReadyFlag || wxWin()?.yyeva_wx_is_ready)
  },
  set ready(v: boolean) {
    wxReadyFlag = Boolean(v)
    const w = wxWin()
    if (w) w.yyeva_wx_is_ready = wxReadyFlag
    if (wxReadyFlag) {
      for (const fn of [...wxWaiters]) fn()
      wxWaiters.clear()
    }
  },
  initVideoIDPosition(list: string[]) {
    const env = detectEnv()
    if (!env.weixin || !env.ios || typeof document === 'undefined') return
    const inject = () => {
      wechatPolyfill.ready = true
      for (const id of list) {
        if (!id || document.getElementById?.(id)) continue
        const v = document.createElement('video')
        v.setAttribute('id', id)
        v.style.visibility = 'hidden'
        if (env.x5 || env.weixin) {
          v.setAttribute('x5-playsinline', 'true')
          v.setAttribute('x5-video-player-type', 'h5')
        }
        if (env.quark || env.uc) v.setAttribute('renderer', 'standard')
        document.body?.appendChild(v)
      }
    }
    if (wechatPolyfill.ready || wxWin()?.WeixinJSBridge) return inject()
    const onReady = () => {
      document.removeEventListener('WeixinJSBridgeReady', onReady)
      inject()
    }
    document.addEventListener('WeixinJSBridgeReady', onReady)
  },
  wxReady(): Promise<boolean> {
    const env = detectEnv()
    if (!env.weixin || !env.ios || typeof document === 'undefined') return Promise.resolve(true)
    if (wechatPolyfill.ready || wxWin()?.WeixinJSBridge) {
      wechatPolyfill.ready = true
      return Promise.resolve(true)
    }
    return new Promise<boolean>(resolve => {
      let done = false
      const finish = (mark: boolean) => {
        if (done) return
        done = true
        clearTimeout(timer)
        document.removeEventListener('WeixinJSBridgeReady', onBridge)
        wxWaiters.delete(onManual)
        if (mark) wechatPolyfill.ready = true
        resolve(true)
      }
      const onBridge = () => finish(true),
        onManual = () => finish(false)
      wxWaiters.add(onManual)
      document.addEventListener('WeixinJSBridgeReady', onBridge)
      const timer = setTimeout(() => finish(false), 5000)
    })
  },
}

export async function yyEva(options: LegacyYYEvaOptions): Promise<LegacyYYEvaHandle> {
  if (!options?.container) throw new EvaError('INVALID_SOURCE', 'yyEva requires container')
  const env = detectEnv()
  if (env.weixin && env.ios) await wechatPolyfill.wxReady()
  const doc = options.container.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  if (!doc) throw new EvaError('RENDERER_UNAVAILABLE', 'Document unavailable')
  const canvas = doc.createElement('canvas')
  canvas.style.display = 'block'
  canvas.style.width = '100%'
  canvas.style.height = '100%'
  if (options.mode) canvas.style.objectFit = MODE_FIT[options.mode]
  if (env.x5 || env.quark || env.uc) canvas.dataset.evaCompat = 'domestic'
  options.container.appendChild(canvas)
  const alphaDirection = options.alphaDirection ?? 'left'
  const player = createEvaPlayer(canvas, {
    loop: options.loop ?? true,
    muted: options.mute !== false,
    alphaDirection,
    afterEnd: options.endPause ? 'last-frame' : 'clear',
    endFrame: options.endFrame ?? null,
    maxFps: options.fps ?? null,
    renderer: options.renderType === 'canvas2d' || options.renderType === 'webgl' ? options.renderType : 'auto',
    storage: env.baidu || env.quark || env.uc ? false : undefined,
  })
  let destroyed = false
  const handle: LegacyYYEvaHandle = {
    onStart: options.onStart,
    onEnd: options.onEnd,
    onError: options.onError,
    start() {
      if (!destroyed) void player.play().catch(() => {})
    },
    stop(reset = false) {
      if (!destroyed) {
        player.stop()
        if (reset) void player.seek(0).catch(() => {})
      }
    },
    seek(sec: number) {
      if (!destroyed) void player.seek(Math.max(0, sec * 1000)).catch(() => {})
    },
    async destroy() {
      if (destroyed) return
      destroyed = true
      for (const off of unsubs) off()
      unsubs.length = 0
      try {
        await player.destroy()
      } finally {
        canvas.remove()
      }
    },
  }
  const unsubs = [
    player.on('start', () => handle.onStart?.()),
    player.on('end', () => handle.onEnd?.()),
    player.on('error', err => handle.onError?.(err)),
    player.on('autoplayBlocked', err => handle.onError?.(err)),
    player.on('loop', p => options.onLoopCount?.(p)),
  ]
  const source: EvaSourceInput = {
    src: patchUrl(options.videoUrl, env),
    hevcSrc: options.hevcUrl ? patchUrl(options.hevcUrl, env) : undefined,
    dataUrl: options.dataUrl,
    parseMeta: options.useMetaData ? true : 'auto',
    alphaDirection,
  }
  try {
    await player.load(source, options.effects ? {effects: mapLegacyEffects(options.effects)} : undefined)
    if (options.autoplay !== false) await player.play().catch(() => {})
  } catch (err) {
    await handle.destroy()
    throw err
  }
  return handle
}
