import { afterEach, describe, expect, it, vi } from 'vitest'
import { ScreenWatchDeadlineError, withWatchDeadline } from '../src/screen-watch.ts'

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
})
