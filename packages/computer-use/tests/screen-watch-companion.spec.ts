import { describe, expect, it } from 'vitest'
import { normalizeSeconds, normalizeWatchMode, watchSummary } from '../src/screen-watch.ts'

describe('screen_watch companion mode', () => {
  it('keeps one-off watching as the default and only opts in explicitly', () => {
    expect(normalizeWatchMode(undefined)).toBe('once')
    expect(normalizeWatchMode('once')).toBe('once')
    expect(normalizeWatchMode('unexpected')).toBe('once')
    expect(normalizeWatchMode('companion')).toBe('companion')
  })

  it('uses shorter companion segments without weakening the existing hard cap', () => {
    expect(normalizeSeconds(undefined)).toBe(20)
    expect(normalizeSeconds(undefined, 'companion')).toBe(12)
    expect(normalizeSeconds(8, 'companion')).toBe(8)
    expect(normalizeSeconds(1000, 'companion')).toBe(60)
    expect(normalizeSeconds(0, 'companion')).toBe(1)
  })

  it('tells the model to continue silently instead of summarizing every segment', () => {
    const text = watchSummary({
      ok: true,
      mode: 'companion',
      width: 798,
      height: 450,
      frames: [{ t: 0, tier: 0, via: 'test' }],
      fromSec: 0,
      toSec: 12,
      waitedMs: 12_000,
    })
    expect(text).toContain('不要总结、不要结束回合')
    expect(text).toContain('立即再次调用')
    expect(text).toContain('用户插话会取消')
    expect(watchSummary({ ok: true, mode: 'once', frames: [] })).not.toContain('陪看继续')
  })
})
