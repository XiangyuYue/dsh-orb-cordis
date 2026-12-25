/**
 * Validation and normalization for the native multi-step desktop tool `act_batch`.
 *
 * A batch is a list of 1–10 predictable actions executed back to back under one GUI turn.
 * Sub-step field names mirror the corresponding single-step tools, so a model that already
 * knows `click` / `input_text` / `hotkey` / `scroll` / `drag` can reuse them verbatim.
 * @module @deepseek-ai/dsh-experimental-tool-computer-use/src/batch-actions
 */

/** Maximum number of sub-steps in one batch. */
export const MAX_BATCH_STEPS = 10
/** Default pause between two sub-steps, in milliseconds. */
export const DEFAULT_BATCH_GAP_MS = 120
/** Upper bound for one sub-step's extra `delay_ms`, in milliseconds. */
export const MAX_STEP_DELAY_MS = 2000
/** Longest single `wait` sub-step, in seconds. */
export const MAX_STEP_WAIT_SECONDS = 30
/** Default duration of a `wait` sub-step without `wait_seconds`, in seconds. */
export const DEFAULT_STEP_WAIT_SECONDS = 1

/** Actions a batch sub-step can request. */
export type BatchAction = 'click' | 'input_text' | 'hotkey' | 'scroll' | 'drag' | 'wait' | 'wait_until'

/** One validated, normalized sub-step. Fields not relevant to `action` are dropped. */
export interface BatchStep {
  readonly action: BatchAction
  readonly screenIndex?: number
  readonly position?: readonly number[]
  readonly button?: 'left' | 'right'
  readonly count?: 1 | 2
  readonly modifiers?: readonly string[]
  readonly text?: string
  readonly replace?: boolean
  readonly submit?: boolean
  readonly keys?: readonly string[]
  readonly direction?: 'up' | 'down'
  readonly scrollLevel?: number
  readonly startScreenIndex?: number
  readonly startPosition?: readonly number[]
  readonly endScreenIndex?: number
  readonly endPosition?: readonly number[]
  readonly waitSeconds?: number
  /** Condition for `wait_until`: `change` when changed fraction >= threshold, `still` when quiet for stillMs. */
  readonly condition?: 'change' | 'still'
  /** Optional normalized `[x, y, w, h]` region (0–1000) for `wait_until`. */
  readonly region?: readonly number[]
  /** Changed-pixel fraction threshold for `wait_until` (0.001–1, default 0.02). */
  readonly threshold?: number
  /** Required quiet duration in ms for `wait_until` `still` (100–10000, default 800). */
  readonly stillMs?: number
  /** Maximum wait in seconds for `wait_until` (0.2–30, default 10). */
  readonly timeoutSeconds?: number
  /** Poll interval in ms for `wait_until` (50–1000, default 250). */
  readonly pollMs?: number
  /** Pause after this sub-step before the next one. Defaults to {@link DEFAULT_BATCH_GAP_MS}. */
  readonly delayMs: number
}

/** Local repetition configuration for one `act_batch` call. */
export interface BatchLoopConfig {
  readonly times: number
  readonly maxSeconds: number
}

const ACTIONS: ReadonlySet<string> = new Set<BatchAction>(['click', 'input_text', 'hotkey', 'scroll', 'drag', 'wait', 'wait_until'])

function fail(message: string): never {
  throw new Error(`act_batch: ${message}`)
}

function requireInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) fail(`${label} must be an integer`)
  return value
}

function requireArray(value: unknown, label: string): readonly unknown[] {
  if (!Array.isArray(value)) fail(`${label} must be an array`)
  return value
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== 'string') fail(`${label} must be a string`)
  return value
}

function optionalNumberArray(value: unknown, label: string): readonly number[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'number')) {
    fail(`${label} must be a [x, y] pair of numbers`)
  }
  return value as readonly number[]
}

function clampDelay(value: unknown, label: string): number {
  if (value === undefined) return DEFAULT_BATCH_GAP_MS
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(`${label} must be a finite number of milliseconds`)
  return Math.min(MAX_STEP_DELAY_MS, Math.max(0, Math.round(value)))
}

/**
 * Validate the model-supplied `steps` array before any desktop input is sent.
 * Shape errors throw; nothing is executed on a rejected batch.
 * @param raw - tool argument `steps`.
 * @returns normalized steps in input order.
 * @throws when the batch is empty, too long, or a sub-step is malformed.
 */
export function parseBatchSteps(raw: unknown): BatchStep[] {
  const list = requireArray(raw, 'steps')
  if (list.length === 0) fail(`steps must contain between 1 and ${String(MAX_BATCH_STEPS)} actions, got 0`)
  if (list.length > MAX_BATCH_STEPS) {
    fail(`steps must contain between 1 and ${String(MAX_BATCH_STEPS)} actions, got ${String(list.length)}; split the batch`)
  }
  return list.map((entry, index) => parseStep(entry, index))
}

function parseStep(raw: unknown, index: number): BatchStep {
  const where = `steps[${String(index)}]`
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail(`${where} must be an object`)
  const input = raw as Record<string, unknown>
  const action = input.action
  if (typeof action !== 'string' || !ACTIONS.has(action)) {
    fail(`${where}.action must be one of click, input_text, hotkey, scroll, drag, wait, wait_until`)
  }
  const delayMs = clampDelay(input.delay_ms, `${where}.delay_ms`)
  const screenIndex = input.screen_index === undefined ? undefined : requireInteger(input.screen_index, `${where}.screen_index`)
  const position = optionalNumberArray(input.position, `${where}.position`)

  switch (action as BatchAction) {
    case 'click': {
      if (screenIndex === undefined) fail(`${where}.screen_index is required for click`)
      if (position === undefined) fail(`${where}.position is required for click`)
      const button = input.button === undefined ? 'left' : input.button
      if (button !== 'left' && button !== 'right') fail(`${where}.button must be "left" or "right"`)
      const count = input.count === undefined ? 1 : requireInteger(input.count, `${where}.count`)
      if (count !== 1 && count !== 2) fail(`${where}.count must be 1 or 2`)
      let modifiers: readonly string[] | undefined
      if (input.modifiers !== undefined) {
        modifiers = requireArray(input.modifiers, `${where}.modifiers`).map((token, i) => requireString(token, `${where}.modifiers[${String(i)}]`))
      }
      return { action: 'click', screenIndex, position, button, count: count as 1 | 2, ...modifiers === undefined ? {} : { modifiers }, delayMs }
    }
    case 'input_text': {
      if (screenIndex === undefined) fail(`${where}.screen_index is required for input_text`)
      if (position === undefined) fail(`${where}.position is required for input_text`)
      const text = requireString(input.text, `${where}.text`)
      const replace = input.replace === undefined ? false : input.replace
      const submit = input.submit === undefined ? false : input.submit
      if (typeof replace !== 'boolean') fail(`${where}.replace must be a boolean`)
      if (typeof submit !== 'boolean') fail(`${where}.submit must be a boolean`)
      return { action: 'input_text', screenIndex, position, text, replace, submit, delayMs }
    }
    case 'hotkey': {
      const keys = requireArray(input.keys, `${where}.keys`).map((token, i) => requireString(token, `${where}.keys[${String(i)}]`))
      if (keys.length === 0) fail(`${where}.keys must contain at least one key`)
      return { action: 'hotkey', keys, delayMs }
    }
    case 'scroll': {
      if (screenIndex === undefined) fail(`${where}.screen_index is required for scroll`)
      if (position === undefined) fail(`${where}.position is required for scroll`)
      const direction = input.direction
      if (direction !== 'up' && direction !== 'down') fail(`${where}.direction must be "up" or "down"`)
      const scrollLevel = requireInteger(input.scroll_level, `${where}.scroll_level`)
      if (scrollLevel < 1 || scrollLevel > 10) fail(`${where}.scroll_level must be an integer from 1 to 10`)
      return { action: 'scroll', screenIndex, position, direction, scrollLevel, delayMs }
    }
    case 'drag': {
      const startScreenIndex = requireInteger(input.start_screen_index, `${where}.start_screen_index`)
      const endScreenIndex = requireInteger(input.end_screen_index, `${where}.end_screen_index`)
      const startPosition = optionalNumberArray(input.start_position, `${where}.start_position`)
      const endPosition = optionalNumberArray(input.end_position, `${where}.end_position`)
      if (startPosition === undefined || endPosition === undefined) {
        fail(`${where}.start_position and ${where}.end_position are required for drag`)
      }
      return { action: 'drag', startScreenIndex, startPosition, endScreenIndex, endPosition, delayMs }
    }
    case 'wait': {
      const rawSeconds = input.wait_seconds ?? input.duration_seconds
      const seconds = rawSeconds === undefined ? DEFAULT_STEP_WAIT_SECONDS : rawSeconds
      if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0 || seconds > MAX_STEP_WAIT_SECONDS) {
        fail(`${where}.wait_seconds must be a number from 0 to ${String(MAX_STEP_WAIT_SECONDS)}`)
      }
      return { action: 'wait', waitSeconds: seconds, delayMs }
    }
    case 'wait_until': {
      const condition = input.condition === undefined ? 'still' : input.condition
      if (condition !== 'change' && condition !== 'still') fail(`${where}.condition must be "change" or "still"`)
      let region: readonly number[] | undefined
      if (input.region !== undefined) {
        const rawRegion = requireArray(input.region, `${where}.region`)
        if (rawRegion.length !== 4 || rawRegion.some(v => typeof v !== 'number' || !Number.isFinite(v))) {
          fail(`${where}.region must be four finite numbers [x, y, w, h]`)
        }
        const nums = rawRegion as readonly number[]
        const x = nums[0]!
        const y = nums[1]!
        const w = nums[2]!
        const h = nums[3]!
        if (x < 0 || x > 1000 || y < 0 || y > 1000 || w <= 0 || h <= 0 || x + w > 1000 || y + h > 1000) {
          fail(`${where}.region must be [x, y, w, h] within 0-1000 with w>0, h>0 and x+w<=1000, y+h<=1000`)
        }
        region = [x, y, w, h]
      }
      const threshold = input.threshold === undefined ? 0.02 : input.threshold
      if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0.001 || threshold > 1) {
        fail(`${where}.threshold must be a number from 0.001 to 1`)
      }
      const stillMs = input.still_ms === undefined ? 800 : input.still_ms
      if (typeof stillMs !== 'number' || !Number.isFinite(stillMs) || stillMs < 100 || stillMs > 10000) {
        fail(`${where}.still_ms must be a number from 100 to 10000`)
      }
      const timeoutSeconds = input.timeout_seconds === undefined ? 10 : input.timeout_seconds
      if (typeof timeoutSeconds !== 'number' || !Number.isFinite(timeoutSeconds) || timeoutSeconds < 0.2 || timeoutSeconds > 30) {
        fail(`${where}.timeout_seconds must be a number from 0.2 to 30`)
      }
      const pollMs = input.poll_ms === undefined ? 250 : input.poll_ms
      if (typeof pollMs !== 'number' || !Number.isFinite(pollMs) || pollMs < 50 || pollMs > 1000) {
        fail(`${where}.poll_ms must be a number from 50 to 1000`)
      }
      return {
        action: 'wait_until',
        condition,
        ...region === undefined ? {} : { region },
        threshold,
        stillMs,
        timeoutSeconds,
        pollMs,
        delayMs,
      }
    }
  }
}

/**
 * Validate optional top-level `loop` argument of `act_batch`.
 * When omitted, returns a single-pass config (`times: 1`); callers treat `times === 1` as the
 * legacy single batch without `maxSeconds` budget truncation.
 */
export function parseBatchLoop(raw: unknown): BatchLoopConfig {
  if (raw === undefined) return { times: 1, maxSeconds: 30 }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail('loop must be an object')
  const input = raw as Record<string, unknown>
  let times = 1
  if (input.times !== undefined) {
    times = requireInteger(input.times, 'loop.times')
    if (times < 1 || times > 30) fail('loop.times must be an integer from 1 to 30')
  }
  const defaultMaxSeconds = Math.min(300, Math.max(30, times * 30))
  let maxSeconds = defaultMaxSeconds
  if (input.max_seconds !== undefined) {
    maxSeconds = requireInteger(input.max_seconds, 'loop.max_seconds')
    if (maxSeconds < 1 || maxSeconds > 300) fail('loop.max_seconds must be an integer from 1 to 300')
  }
  return { times, maxSeconds }
}
