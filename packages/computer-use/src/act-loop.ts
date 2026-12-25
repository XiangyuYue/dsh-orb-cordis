/**
 * Local condition waiting and multi-round macro scheduling for `act_batch`.
 *
 * Pure orchestration: desktop sampling, step execution, and foreground checks are injected so
 * unit tests never touch real mouse/keyboard and production wiring stays in `plugin.ts`.
 * @module @deepseek-ai/dsh-experimental-tool-computer-use/src/act-loop
 */

import type { BatchLoopConfig, BatchStep } from './batch-actions.ts'
import { delay } from './wait.ts'

/** Small in-memory downsampled frame (4 bytes per pixel) used for local condition checks. */
export interface SampleFrame {
  readonly width: number
  readonly height: number
  readonly data: Uint8Array
}

/** Structural view of a backend that optionally supports fast raw sampling (no UIA/PNG/attachment). */
export interface SampleCapableBackend {
  captureSample?: (screenIndex: number, signal?: AbortSignal) => Promise<SampleFrame>
}

export interface WaitUntilParams {
  readonly condition: 'change' | 'still'
  readonly timeoutMs: number
  readonly stillMs: number
  readonly pollMs: number
  readonly threshold: number
  readonly region?: readonly number[]
  readonly sample: (signal: AbortSignal) => Promise<SampleFrame | undefined>
  readonly signal: AbortSignal
}

export interface WaitUntilResult {
  readonly satisfied: boolean
  readonly elapsedMs: number
  readonly unsupported?: boolean
}

function isAbortFailure(caught: unknown, signal: AbortSignal): boolean {
  if (signal.aborted) return true
  return typeof caught === 'object' && caught !== null && (caught as { name?: unknown }).name === 'AbortError'
}

/**
 * Fraction of pixels whose first three color channels differ by more than 40 (summed abs diff).
 * `region`, when given, is normalized `[x, y, w, h]` in 0–1000 mapped onto the sample grid.
 */
export function diffFraction(
  prev: Uint8Array,
  next: Uint8Array,
  width: number,
  height: number,
  region?: readonly number[],
): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 0
  const w = Math.floor(width)
  const h = Math.floor(height)
  if (w <= 0 || h <= 0 || prev.length !== next.length || prev.length < w * h * 4) return 0
  let x0 = 0
  let y0 = 0
  let x1 = w
  let y1 = h
  if (region !== undefined) {
    if (region.length < 4) return 0
    const rx = region[0]!
    const ry = region[1]!
    const rw = region[2]!
    const rh = region[3]!
    if (!Number.isFinite(rx) || !Number.isFinite(ry) || !Number.isFinite(rw) || !Number.isFinite(rh) || rw <= 0 || rh <= 0) return 0
    x0 = Math.max(0, Math.min(w, Math.floor((rx / 1000) * w)))
    y0 = Math.max(0, Math.min(h, Math.floor((ry / 1000) * h)))
    x1 = Math.max(0, Math.min(w, Math.ceil(((rx + rw) / 1000) * w)))
    y1 = Math.max(0, Math.min(h, Math.ceil(((ry + rh) / 1000) * h)))
    if (x1 <= x0 || y1 <= y0) return 0
  }
  let total = 0
  let changed = 0
  for (let y = y0; y < y1; y += 1) {
    let idx = (y * w + x0) * 4
    for (let x = x0; x < x1; x += 1) {
      total += 1
      const d = Math.abs(prev[idx]! - next[idx]!)
        + Math.abs(prev[idx + 1]! - next[idx + 1]!)
        + Math.abs(prev[idx + 2]! - next[idx + 2]!)
      if (d > 40) changed += 1
      idx += 4
    }
  }
  return total === 0 ? 0 : changed / total
}

/**
 * Wait locally until the sampled screen changes or stays still, with timeout pass-through.
 * Never swallows abort signals as a timeout. If sampling is unavailable, falls back to a short
 * bounded blind delay (`min(timeoutMs, 1000)`) and reports `unsupported: true`.
 */
export async function waitUntilCondition(params: WaitUntilParams): Promise<WaitUntilResult> {
  const startTime = Date.now()
  const timeoutMs = Math.max(0, params.timeoutMs)
  const pollMs = Math.max(0, params.pollMs)
  const maxIterations = Math.max(10_000, Math.ceil(timeoutMs / Math.max(1, pollMs)) * 64 + 128)

  const sleep = async (): Promise<void> => {
    const remaining = timeoutMs - (Date.now() - startTime)
    const ms = remaining > 0 && remaining < pollMs ? Math.max(1, Math.round(remaining)) : pollMs
    try {
      await delay(ms, params.signal)
    } catch (caught: unknown) {
      if (isAbortFailure(caught, params.signal)) throw caught
      params.signal.throwIfAborted()
    }
  }

  const sampleSafe = async (): Promise<SampleFrame | undefined> => {
    try {
      const frame = await params.sample(params.signal)
      params.signal.throwIfAborted()
      return frame ?? undefined
    } catch (caught: unknown) {
      if (isAbortFailure(caught, params.signal)) throw caught
      params.signal.throwIfAborted()
      return undefined
    }
  }

  const fallback = async (): Promise<WaitUntilResult> => {
    await delay(Math.min(timeoutMs, 1000), params.signal)
    return { satisfied: false, elapsedMs: Math.max(0, Date.now() - startTime), unsupported: true }
  }

  if (params.condition === 'change') {
    const baseline = await sampleSafe()
    if (baseline === undefined) return fallback()
    for (let iter = 0; iter < maxIterations; iter += 1) {
      params.signal.throwIfAborted()
      const beforeWait = Date.now()
      if (beforeWait - startTime >= timeoutMs) return { satisfied: false, elapsedMs: Math.max(0, beforeWait - startTime) }
      await sleep()
      params.signal.throwIfAborted()
      const next = await sampleSafe()
      const now = Date.now()
      if (next !== undefined) {
        const diff = next.width === baseline.width && next.height === baseline.height
          ? diffFraction(baseline.data, next.data, baseline.width, baseline.height, params.region)
          : 1
        if (diff >= params.threshold) return { satisfied: true, elapsedMs: Math.max(0, now - startTime) }
      }
      if (now - startTime >= timeoutMs) return { satisfied: false, elapsedMs: Math.max(0, now - startTime) }
    }
    return { satisfied: false, elapsedMs: Math.max(0, Date.now() - startTime) }
  }

  let lastFrame = await sampleSafe()
  if (lastFrame === undefined) return fallback()
  let lastChangeAt = Date.now()
  for (let iter = 0; iter < maxIterations; iter += 1) {
    params.signal.throwIfAborted()
    const beforeWait = Date.now()
    if (beforeWait - startTime >= timeoutMs) return { satisfied: false, elapsedMs: Math.max(0, beforeWait - startTime) }
    await sleep()
    params.signal.throwIfAborted()
    const next = await sampleSafe()
    const now = Date.now()
    if (next !== undefined) {
      const diff = lastFrame.width === next.width && lastFrame.height === next.height
        ? diffFraction(next.data, lastFrame.data, next.width, next.height, params.region)
        : 1
      if (diff <= params.threshold) {
        if (now - lastChangeAt >= params.stillMs) return { satisfied: true, elapsedMs: Math.max(0, now - startTime) }
      } else {
        lastChangeAt = now
      }
      lastFrame = next
    }
    if (now - startTime >= timeoutMs) return { satisfied: false, elapsedMs: Math.max(0, now - startTime) }
  }
  return { satisfied: false, elapsedMs: Math.max(0, Date.now() - startTime) }
}

/**
 * Build an injected `sample` function from a desktop backend via the optional `captureSample`
 * method. Missing `captureSample` or non-abort errors (e.g. `unavailable`) yield `undefined`, which
 * `waitUntilCondition` turns into the bounded blind-delay fallback (`unsupported: true`).
 */
export function createSampleSource(backend: unknown): {
  sample: (signal: AbortSignal) => Promise<SampleFrame | undefined>
  sampleSupported: boolean
} {
  const captureSample = (backend as unknown as SampleCapableBackend).captureSample
  const sampleSupported = typeof captureSample === 'function'
  return {
    sampleSupported,
    sample: async (signal: AbortSignal): Promise<SampleFrame | undefined> => {
      if (typeof captureSample !== 'function') return undefined
      try {
        const frame = await captureSample.call(backend, 0, signal)
        return frame
      } catch (caught: unknown) {
        if (isAbortFailure(caught, signal)) throw caught
        return undefined
      }
    },
  }
}

/** Execute one `wait_until` sub-step via `waitUntilCondition` and format an honest summary line. */
export async function runWaitUntilStep(
  step: BatchStep,
  sample: (signal: AbortSignal) => Promise<SampleFrame | undefined>,
  signal: AbortSignal,
): Promise<string> {
  const condition = step.condition ?? 'still'
  const outcome = await waitUntilCondition({
    condition,
    timeoutMs: (step.timeoutSeconds ?? 10) * 1000,
    stillMs: step.stillMs ?? 800,
    pollMs: step.pollMs ?? 250,
    threshold: step.threshold ?? 0.02,
    ...step.region === undefined ? {} : { region: step.region },
    sample,
    signal,
  })
  if (outcome.unsupported === true) {
    return `wait_until ${condition} unsupported (sampling unavailable); waited ${String(outcome.elapsedMs)}ms`
  }
  return outcome.satisfied
    ? `wait_until ${condition} satisfied in ${String(outcome.elapsedMs)}ms`
    : `wait_until ${condition} timed out after ${String(outcome.elapsedMs)}ms (not met, continuing)`
}

export interface ExecuteBatchLoopParams {
  readonly steps: readonly BatchStep[]
  readonly loop: BatchLoopConfig
  readonly verifyForeground: boolean
  readonly signal: AbortSignal
  /** Executes one sub-step and returns its human summary. `round` is 1-based. */
  readonly runStep: (step: BatchStep, indexInSteps: number, round: number) => Promise<string>
  /** Returns true when the foreground still matches the pre-batch identity. */
  readonly checkForeground: () => Promise<boolean>
  readonly sample?: (signal: AbortSignal) => Promise<SampleFrame | undefined>
  readonly sampleSupported?: boolean
  readonly onStepResult?: (round: number, indexInSteps: number, summary: string) => void
}

export interface ExecuteBatchLoopResult {
  readonly executed: number
  readonly total: number
  readonly elapsedMs: number
  readonly roundsCompleted: number
  readonly ok: boolean
  readonly stoppedAtStep?: number
  readonly stoppedAtRound?: number
  readonly stopReason?: string
  readonly stoppedReason?: string
  readonly stepResults: string[]
}

interface RoundRecord {
  readonly round: number
  okCount: number
  readonly lines: string[]
}

function buildStepResults(
  records: readonly RoundRecord[],
  stepCount: number,
  times: number,
): string[] {
  const flat = records.flatMap(record => record.lines)
  if (times === 1 && flat.length <= 20 && flat.join('\n').length <= 950) return flat

  // Compressed form: 1–2 overview lines covering every round + last round detail, total < 1000 chars.
  const entries = records.map(record => `r${String(record.round)}:${String(record.okCount)}/${String(stepCount)}`)
  const joinedEntries = entries.join(', ')
  const overview: string[] = []
  if (joinedEntries.length <= 240 || entries.length === 0) {
    overview.push(`Rounds [${joinedEntries}]`)
  } else {
    let splitAt = Math.floor(entries.length / 2)
    const half = entries.slice(0, splitAt).join(', ').length
    if (half > 420) splitAt = Math.max(1, Math.floor((entries.length * 400) / Math.max(1, half)))
    overview.push(`Rounds [${entries.slice(0, splitAt).join(', ')}, …]`)
    overview.push(`…[${entries.slice(splitAt).join(', ')}]`)
  }

  const budget = 960
  const overviewChars = overview.join('\n').length
  const last = records[records.length - 1]
  const detailBudget = Math.max(120, budget - overviewChars - 24)
  const detail: string[] = []
  if (last !== undefined) {
    let used = 0
    const picked: string[] = []
    for (let i = last.lines.length - 1; i >= 0; i -= 1) {
      const rawLine = last.lines[i]!
      const line = rawLine.length > 90 ? `${rawLine.slice(0, 89)}…` : rawLine
      if (used + line.length + 1 > detailBudget && picked.length > 0) break
      picked.unshift(line)
      used += line.length + 1
      if (picked.length >= 10) break
    }
    const omitted = last.lines.length - picked.length
    if (omitted > 0 && detailBudget >= 160) detail.push(`Round ${String(last.round)} (${String(omitted)} earlier lines omitted):`)
    detail.push(...picked)
  }
  let combined = [...overview, ...detail]
  while (combined.join('\n').length >= 995 && detail.length > 1) {
    detail.splice(0, 1)
    combined = [...overview, ...detail]
  }
  if (combined.join('\n').length >= 995) {
    return [overview[0]!.slice(0, 300), ...detail.slice(-2).map(line => line.slice(0, 120))]
  }
  return combined
}

/**
 * Run validated `act_batch` steps locally for one or `loop.times` rounds with injected dependencies.
 * `times === 1` is the legacy single-pass mode: no `maxSeconds` truncation and identical stop shapes.
 */
export async function executeBatchLoop(params: ExecuteBatchLoopParams): Promise<ExecuteBatchLoopResult> {
  const startedAt = Date.now()
  const steps = params.steps
  const times = Math.max(1, Math.floor(params.loop.times))
  const isMultiRound = times > 1
  const totalPlanned = isMultiRound ? steps.length * times : steps.length
  const maxBudgetMs = params.loop.maxSeconds * 1000
  const records: RoundRecord[] = []
  let executed = 0
  let roundsCompleted = 0
  let stoppedAtStep: number | undefined
  let stoppedAtRound: number | undefined
  let stopReason: string | undefined

  outer: for (let round = 1; round <= times; round += 1) {
    params.signal.throwIfAborted()
    const record: RoundRecord = { round, okCount: 0, lines: [] }
    records.push(record)
    let roundCompleted = true

    for (let indexInSteps = 0; indexInSteps < steps.length; indexInSteps += 1) {
      const step = steps[indexInSteps]!
      const stepNo = indexInSteps + 1
      params.signal.throwIfAborted()
      let summary: string
      try {
        summary = await params.runStep(step, indexInSteps, round)
      } catch (caught: unknown) {
        if (isAbortFailure(caught, params.signal)) throw caught
        const message = caught instanceof Error ? caught.message : String(caught)
        stoppedAtStep = stepNo
        stoppedAtRound = round
        stopReason = `${step.action} failed: ${message}`
        record.lines.push(`${String(stepNo)}. ${step.action} failed`)
        params.onStepResult?.(round, indexInSteps, `${step.action} failed: ${message}`)
        roundCompleted = false
        break
      }
      executed += 1
      record.okCount += 1
      record.lines.push(`${String(stepNo)}. ${summary}`)
      params.onStepResult?.(round, indexInSteps, summary)
      params.signal.throwIfAborted()

      const hasLaterStepInRound = stepNo < steps.length
      const hasLaterRound = isMultiRound && round < times
      if (!hasLaterStepInRound && !hasLaterRound) break

      // Safe-point time budget check only in multi-round loop mode (times === 1 keeps legacy behavior).
      if (isMultiRound && Date.now() - startedAt >= maxBudgetMs) {
        stopReason = `reached max_seconds=${String(params.loop.maxSeconds)}s budget (safe-point stop)`
        roundCompleted = stepNo === steps.length
        break
      }

      if (params.verifyForeground) {
        let matches = false
        try {
          matches = await params.checkForeground()
        } catch (caught: unknown) {
          if (isAbortFailure(caught, params.signal)) throw caught
          matches = false
        }
        if (!matches) {
          roundCompleted = false
          if (hasLaterStepInRound) {
            stoppedAtStep = stepNo + 1
            stoppedAtRound = round
            stopReason = `foreground changed after step ${String(stepNo)}`
          } else {
            stoppedAtStep = 1
            stoppedAtRound = round + 1
            stopReason = `foreground changed after step ${String(stepNo)} (end of round ${String(round)})`
          }
          break
        }
      }

      await delay(step.delayMs, params.signal)
    }

    if (roundCompleted) roundsCompleted += 1
    if (stoppedAtStep !== undefined || stopReason !== undefined || !roundCompleted) break outer
  }

  const reason = stopReason
  return {
    executed,
    total: totalPlanned,
    elapsedMs: Math.max(0, Date.now() - startedAt),
    roundsCompleted,
    ok: stoppedAtStep === undefined,
    ...stoppedAtStep === undefined ? {} : { stoppedAtStep },
    ...stoppedAtRound === undefined ? {} : { stoppedAtRound },
    ...reason === undefined ? {} : { stopReason: reason, stoppedReason: reason },
    stepResults: buildStepResults(records, steps.length, times),
  }
}
