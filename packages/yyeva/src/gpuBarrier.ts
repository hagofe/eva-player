const barriers = new WeakMap<HTMLCanvasElement, Promise<void>>()

export const waitForGpuFlush = (frames = 2, settleMs = 0): Promise<void> =>
  new Promise(resolve => {
    const delay = settleMs > 0 ? settleMs : 0
    const hidden = typeof document !== 'undefined' && document.hidden === true
    const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : null
    if (frames <= 0 || !raf || hidden) {
      setTimeout(resolve, (frames > 0 ? frames * 16 : 0) + delay)
      return
    }
    let settled = false
    let rafId = 0
    let settleTimer: ReturnType<typeof setTimeout> | undefined
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      clearTimeout(settleTimer)
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      resolve()
    }
    const deadline = setTimeout(finish, Math.max(120, frames * 32) + delay)
    const tick = () => {
      if (settled) return
      if (--frames <= 0) {
        rafId = 0
        settleTimer = setTimeout(finish, delay)
      } else {
        rafId = raf(tick)
      }
    }
    rafId = raf(tick)
  })

export const awaitCanvasBarrier = async (canvas: HTMLCanvasElement): Promise<void> => {
  await barriers.get(canvas)?.catch(() => {})
}

export function runDestroyWithBarrier(
  canvas: HTMLCanvasElement,
  fn: () => void | Promise<void>,
  strategy: 'auto' | 'none' = 'auto',
): Promise<void> {
  const prev = awaitCanvasBarrier(canvas)
  const task = (async () => {
    await prev
    const flush = strategy !== 'none' && typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent || '')
    if (flush) await waitForGpuFlush(4, 32)
    try {
      await fn()
    } finally {
      if (flush) await waitForGpuFlush(4, 32)
    }
  })()
  barriers.set(canvas, task)
  const clear = () => {
    if (barriers.get(canvas) === task) barriers.delete(canvas)
  }
  void task.then(clear, clear)
  return task
}
