import { afterEach, describe, expect, it, vi } from 'vitest'
import { apply as applyScreenWatch, ScreenWatchDeadlineError, withWatchDeadline } from '../src/screen-watch.ts'

afterEach(() => { vi.useRealTimers() })

describe('screen_watch total deadline', () => {
  it('returns a completed capture without firing the timeout cleanup', async () => {
    const stop = vi.fn()
    const result = await withWatchDeadline(Date.now() + 1000, new AbortController().signal, async () => 'sheet', stop)
    expect(result).toBe('sheet')
    expect(stop).not.toHaveBeenCalled()
  })

  it('stops capture when a stalled post-capture stage crosses the shared deadline', async () => {
    vi.useFakeTimers()
    const stop = vi.fn()
    const task = withWatchDeadline(Date.now() + 25, new AbortController().signal, async () => await new Promise(() => {}), stop)
    const rejected = expect(task).rejects.toBeInstanceOf(ScreenWatchDeadlineError)
    await vi.advanceTimersByTimeAsync(26)
    await rejected
    expect(stop).toHaveBeenCalledOnce()
  })

  it('stops capture immediately when the tool is cancelled', async () => {
    const controller = new AbortController()
    const stop = vi.fn()
    const task = withWatchDeadline(Date.now() + 60_000, controller.signal, async () => await new Promise(() => {}), stop)
    controller.abort(new Error('user cancelled'))
    await expect(task).rejects.toThrow('user cancelled')
    expect(stop).toHaveBeenCalledOnce()
  })

  it('never starts work after a pre-existing cancel or an expired queue budget', async () => {
    const controller = new AbortController()
    controller.abort(new Error('already cancelled'))
    const run = vi.fn(async () => 'unexpected')
    const stop = vi.fn()
    await expect(withWatchDeadline(Date.now() + 1000, controller.signal, run, stop)).rejects.toThrow('already cancelled')
    await expect(withWatchDeadline(Date.now() - 1, new AbortController().signal, run, stop)).rejects.toBeInstanceOf(ScreenWatchDeadlineError)
    expect(run).not.toHaveBeenCalled()
    expect(stop).toHaveBeenCalledTimes(2)
  })

  it('does not leave a timer that can kill a later capture after success', async () => {
    vi.useFakeTimers()
    const stop = vi.fn()
    await withWatchDeadline(Date.now() + 25, new AbortController().signal, async () => 'done', stop)
    await vi.advanceTimersByTimeAsync(1000)
    expect(stop).not.toHaveBeenCalled()
  })

  it('rechecks password regions after the total deadline and returns the privacy reason without saving', async () => {
    let calls = 0
    let saves = 0
    const tools: any[] = []
    const ctx = {
      effect: () => () => undefined,
      tools: { register: (tool: any) => { tools.push(tool) } },
      attachments: { saveImage: async () => { saves += 1 } },
    }
    // The first privacy scan stalls past the watch budget; the independent late recheck confirms a
    // password field. Privacy must win over the timeout reason even though no raster was captured.
    applyScreenWatch(ctx as any, async () => {
      calls += 1
      if (calls === 1) return await new Promise<never>(() => {})
      return [{ x: 10, y: 20, width: 100, height: 24 }]
    })
    const result = await tools[0].execute({ seconds: 1 }, { signal: new AbortController().signal })
    expect(calls).toBe(2)
    expect(result.ok).toBe(false)
    expect(result.error).toContain('密码输入框')
    expect(result.image).toBeUndefined()
    expect(saves).toBe(0)
  }, 8_000)
})
