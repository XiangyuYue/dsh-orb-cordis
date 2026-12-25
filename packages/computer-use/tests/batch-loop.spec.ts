import { afterEach, describe, expect, it, vi } from 'vitest'
import type { BatchStep } from '../src/batch-actions.ts'
import {
  diffFraction,
  executeBatchLoop,
  waitUntilCondition,
  type SampleFrame,
} from '../src/act-loop.ts'

afterEach(() => {
  vi.restoreAllMocks()
})

function solid(width: number, height: number, v: number): SampleFrame {
  const data = new Uint8Array(width * height * 4).fill(v)
  for (let i = 3; i < data.length; i += 4) data[i] = 255
  return { width, height, data }
}

const clickStep = (x = 1, y = 2): BatchStep => ({ action: 'click', screenIndex: 0, position: [x, y], button: 'left', count: 1, delayMs: 0 })

describe('diffFraction', () => {
  it('computes changed pixel fraction with >40 summed channel threshold', () => {
    const prev = solid(2, 2, 10)
    const next = solid(2, 2, 10)
    expect(diffFraction(prev.data, next.data, 2, 2)).toBe(0)
    // Pixel 0: channels 0 and 1 change by 20 each => 40 (not > 40, unchanged). Pixel 1: 21+20=41 (>40, changed).
    next.data[0] = 30
    next.data[1] = 30
    next.data[4] = 31
    next.data[5] = 30
    expect(diffFraction(prev.data, next.data, 2, 2)).toBeCloseTo(0.25, 6)
  })

  it('restricts counting to the normalized region mapped onto the sample grid', () => {
    const prev = solid(10, 10, 0)
    const next = solid(10, 10, 0)
    next.data[0] = 200 // only top-left pixel changed
    expect(diffFraction(prev.data, next.data, 10, 10)).toBeCloseTo(0.01, 6)
    expect(diffFraction(prev.data, next.data, 10, 10, [0, 0, 100, 100])).toBe(1)
    expect(diffFraction(prev.data, next.data, 10, 10, [500, 500, 500, 500])).toBe(0)
  })

  it('safely returns 0 for zero dimensions or mismatched lengths', () => {
    const a = solid(4, 4, 0)
    const b = new Uint8Array(10)
    expect(diffFraction(a.data, a.data, 0, 4)).toBe(0)
    expect(diffFraction(a.data, a.data, 4, 0)).toBe(0)
    expect(diffFraction(a.data, b, 4, 4)).toBe(0)
    expect(diffFraction(a.data.subarray(0, 8), a.data.subarray(0, 8), 4, 4)).toBe(0)
  })
})

describe('waitUntilCondition (real timer, in-memory samples only)', () => {
  it('change: resolves satisfied as soon as diff >= threshold', async () => {
    let calls = 0
    const res = await waitUntilCondition({
      condition: 'change',
      timeoutMs: 1000,
      stillMs: 100,
      pollMs: 15,
      threshold: 0.05,
      sample: async () => {
        calls += 1
        return solid(8, 8, calls >= 3 ? 200 : 0)
      },
      signal: new AbortController().signal,
    })
    expect(res.satisfied).toBe(true)
    expect(res.unsupported).toBeUndefined()
    expect(calls).toBe(3)
    expect(res.elapsedMs).toBeLessThan(800)
  })

  it('change: times out with satisfied=false when nothing changes', async () => {
    const res = await waitUntilCondition({
      condition: 'change',
      timeoutMs: 90,
      stillMs: 100,
      pollMs: 15,
      threshold: 0.05,
      sample: async () => solid(8, 8, 50),
      signal: new AbortController().signal,
    })
    expect(res.satisfied).toBe(false)
    expect(res.unsupported).toBeUndefined()
    expect(res.elapsedMs).toBeGreaterThanOrEqual(80)
    expect(res.elapsedMs).toBeLessThan(600)
  })

  it('still: measures quiet duration from the last change (lastChangeAt), not from start', async () => {
    let calls = 0
    const res = await waitUntilCondition({
      condition: 'still',
      timeoutMs: 1000,
      stillMs: 80,
      pollMs: 20,
      threshold: 0.05,
      sample: async () => {
        calls += 1
        // Frame 1 (baseline): 0; frame 2 (first poll): changes to 200; frames 3+: stay 200.
        return solid(8, 8, calls === 1 ? 0 : 200)
      },
      signal: new AbortController().signal,
    })
    expect(res.satisfied).toBe(true)
    expect(res.elapsedMs).toBeGreaterThanOrEqual(80)
    expect(res.elapsedMs).toBeLessThan(600)
  })

  it('still: times out while screen keeps changing every poll', async () => {
    let calls = 0
    const res = await waitUntilCondition({
      condition: 'still',
      timeoutMs: 120,
      stillMs: 60,
      pollMs: 20,
      threshold: 0.05,
      sample: async () => {
        calls += 1
        return solid(8, 8, calls % 2 === 0 ? 200 : 0)
      },
      signal: new AbortController().signal,
    })
    expect(res.satisfied).toBe(false)
    expect(res.elapsedMs).toBeGreaterThanOrEqual(105)
  })

  it('falls back to bounded blind wait with unsupported=true when sample is undefined or throws', async () => {
    const undefRes = await waitUntilCondition({
      condition: 'change', timeoutMs: 70, stillMs: 100, pollMs: 15, threshold: 0.05,
      sample: async () => undefined, signal: new AbortController().signal,
    })
    expect(undefRes.satisfied).toBe(false)
    expect(undefRes.unsupported).toBe(true)
    expect(undefRes.elapsedMs).toBeGreaterThanOrEqual(55)

    const throwRes = await waitUntilCondition({
      condition: 'still', timeoutMs: 60, stillMs: 100, pollMs: 15, threshold: 0.05,
      sample: async () => { throw new Error('captureSample unavailable') }, signal: new AbortController().signal,
    })
    expect(throwRes.satisfied).toBe(false)
    expect(throwRes.unsupported).toBe(true)
  })

  it('propagates pre-aborted signal and abort during delay without turning it into timeout', async () => {
    const pre = new AbortController()
    pre.abort()
    await expect(waitUntilCondition({
      condition: 'change', timeoutMs: 5000, stillMs: 100, pollMs: 50, threshold: 0.05,
      sample: async () => solid(4, 4, 0), signal: pre.signal,
    })).rejects.toBeDefined()

    const during = new AbortController()
    const started = Date.now()
    setTimeout(() => during.abort(), 30)
    await expect(waitUntilCondition({
      condition: 'change', timeoutMs: 5000, stillMs: 100, pollMs: 4000, threshold: 0.05,
      sample: async () => solid(4, 4, 0), signal: during.signal,
    })).rejects.toBeDefined()
    expect(Date.now() - started).toBeLessThan(1000)
  })

  it('propagates abort thrown inside sample instead of degrading to unsupported', async () => {
    const ctrl = new AbortController()
    await expect(waitUntilCondition({
      condition: 'change', timeoutMs: 5000, stillMs: 100, pollMs: 50, threshold: 0.05,
      sample: async () => {
        ctrl.abort()
        throw new Error('aborted by test')
      },
      signal: ctrl.signal,
    })).rejects.toThrow()
  })
})

describe('executeBatchLoop (pure injected scheduling)', () => {
  it('runs exactly loop.times rounds and records compact stepResults and roundsCompleted', async () => {
    const seen: Array<[number, number]> = []
    const onResults: string[] = []
    const steps = [clickStep(1, 2), clickStep(3, 4)]
    const result = await executeBatchLoop({
      steps,
      loop: { times: 3, maxSeconds: 30 },
      verifyForeground: true,
      signal: new AbortController().signal,
      runStep: async (_step, indexInSteps, round) => {
        seen.push([round, indexInSteps])
        return `click [${indexInSteps}]`
      },
      checkForeground: async () => true,
      onStepResult: (round, indexInSteps, summary) => { onResults.push(`${round}:${indexInSteps}:${summary}`) },
    })
    expect(seen).toEqual([[1, 0], [1, 1], [2, 0], [2, 1], [3, 0], [3, 1]])
    expect(result.executed).toBe(6)
    expect(result.total).toBe(6)
    expect(result.roundsCompleted).toBe(3)
    expect(result.ok).toBe(true)
    expect(result.stoppedAtStep).toBeUndefined()
    expect(onResults).toHaveLength(6)
    expect(result.stepResults.join('\n').length).toBeLessThan(1000)
  })

  it('times=1 legacy mode does not truncate by maxSeconds and keeps legacy failure fields', async () => {
    const steps = Array.from({ length: 5 }, (_, i) => clickStep(i, i))
    const okRun = await executeBatchLoop({
      steps, loop: { times: 1, maxSeconds: 0 }, verifyForeground: false, signal: new AbortController().signal,
      runStep: async () => 'click ok', checkForeground: async () => false,
    })
    expect(okRun.executed).toBe(5)
    expect(okRun.total).toBe(5)
    expect(okRun.ok).toBe(true)

    const failRun = await executeBatchLoop({
      steps, loop: { times: 1, maxSeconds: 30 }, verifyForeground: false, signal: new AbortController().signal,
      runStep: async (_s, i) => { if (i === 2) throw new Error('boom on third'); return 'ok' },
      checkForeground: async () => true,
    })
    expect(failRun.executed).toBe(2)
    expect(failRun.total).toBe(5)
    expect(failRun.stoppedAtStep).toBe(3)
    expect(failRun.stopReason).toBe('click failed: boom on third')
    expect(failRun.ok).toBe(false)
    expect(failRun.roundsCompleted).toBe(0)
    expect(failRun.stepResults).toContain('3. click failed')
  })

  it('stops at maxSeconds safe point in multi-round loop with summary < 1000 chars', async () => {
    let fakeNow = 1_000
    vi.spyOn(Date, 'now').mockImplementation(() => fakeNow)
    const steps = [clickStep(1), clickStep(2), clickStep(3)]
    const result = await executeBatchLoop({
      steps, loop: { times: 20, maxSeconds: 1 }, verifyForeground: false, signal: new AbortController().signal,
      runStep: async () => { fakeNow += 150; return 'ok' }, checkForeground: async () => true,
    })
    expect(result.executed).toBe(7)
    expect(result.roundsCompleted).toBe(2)
    expect(result.stoppedAtStep).toBeUndefined()
    expect(result.stopReason).toContain('max_seconds')
    expect(result.ok).toBe(true)
    expect(result.stepResults.join('\n').length).toBeLessThan(1000)
  })

  it('stops whole loop on failure or foreground change and respects verifyForeground=false', async () => {
    const failRes = await executeBatchLoop({
      steps: [clickStep(1), clickStep(2), clickStep(3)], loop: { times: 5, maxSeconds: 30 }, verifyForeground: false, signal: new AbortController().signal,
      runStep: async (_s, i, r) => { if (r === 2 && i === 1) throw new Error('dead'); return 'ok' },
      checkForeground: async () => true,
    })
    expect(failRes.executed).toBe(4)
    expect(failRes.total).toBe(15)
    expect(failRes.roundsCompleted).toBe(1)
    expect(failRes.stoppedAtStep).toBe(2)
    expect(failRes.stoppedAtRound).toBe(2)
    expect(failRes.stopReason).toBe('click failed: dead')

    const fgCheck = vi.fn(async () => false)
    const fgRes = await executeBatchLoop({
      steps: [clickStep(1), clickStep(2), clickStep(3), clickStep(4)], loop: { times: 1, maxSeconds: 30 }, verifyForeground: true, signal: new AbortController().signal,
      runStep: async () => 'ok', checkForeground: fgCheck,
    })
    expect(fgRes.executed).toBe(1)
    expect(fgRes.stoppedAtStep).toBe(2)
    expect(fgRes.stopReason).toBe('foreground changed after step 1')
    expect(fgCheck).toHaveBeenCalledTimes(1)

    const offCheck = vi.fn(async () => false)
    const offRes = await executeBatchLoop({
      steps: [clickStep(1), clickStep(2)], loop: { times: 2, maxSeconds: 30 }, verifyForeground: false, signal: new AbortController().signal,
      runStep: async () => 'ok', checkForeground: offCheck,
    })
    expect(offRes.executed).toBe(4)
    expect(offCheck).not.toHaveBeenCalled()
  })

  it('rethrows aborts instead of converting them into stopReason', async () => {
    const ctrl = new AbortController()
    let calls = 0
    await expect(executeBatchLoop({
      steps: [clickStep(1), clickStep(2), clickStep(3)], loop: { times: 3, maxSeconds: 30 }, verifyForeground: true, signal: ctrl.signal,
      runStep: async () => {
        calls += 1
        if (calls === 1) ctrl.abort()
        return 'ok'
      },
      checkForeground: async () => true,
    })).rejects.toBeDefined()
    expect(calls).toBe(1)
  })
})