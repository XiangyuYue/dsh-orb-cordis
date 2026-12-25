import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId, LlmAdapter, LlmRuntime } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { newTestSession } from './fixtures/test-session.ts'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { resolveComputerUseConfig } from '../src/config.ts'
import { createFakeDesktopBackend } from '../src/fake.ts'
import { applyComputerUse } from '../src/plugin.ts'
import { coordinateModeProjectionReady } from '../src/coordinate-mode.ts'
import { ORB_INHERITED_TOOL_ALLOWLIST, isRestrictedOrbPreset } from '../src/tool-allowlist.ts'
import * as waitModule from '../src/wait.ts'
import { parseBatchLoop, parseBatchSteps } from '../src/batch-actions.ts'

class CatalogAdapter extends LlmAdapter {
  constructor(private readonly models: LlmModelInfo[]) { super() }
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const resolved = this.models.find(candidate => candidate.id === model)
    return Promise.resolve({ provider, id: model, name: resolved?.name ?? model, ...resolved?.inputModalities === undefined ? {} : { inputModalities: [...resolved.inputModalities] } })
  }
  override stream(_options: GenerateOptions): AsyncIterable<StreamChunk> { throw new Error('batch tests never stream') }
}

let call = 0
const homes: string[] = []
const contexts: Context[] = []
const SESSION = newTestSession(SessionId('batch-agent'))

afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})
beforeEach(() => { vi.spyOn(waitModule, 'delay').mockResolvedValue(undefined) })

async function setup() {
  const home = await mkdtemp(join(tmpdir(), 'dsh-cu-batch-'))
  homes.push(home)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(LocalAttachmentStore, { dshHome: home })
  await ctx.plugin(LlmRuntime)
  ctx.llm.registerAdapter(['visual'], new CatalogAdapter([
    { provider: 'visual', id: 'vision-model', name: 'Vision', inputModalities: ['text', 'image'] },
  ]))
  const backend = createFakeDesktopBackend()
  applyComputerUse(ctx, backend, resolveComputerUseConfig({ postActionWaitMs: 0, legacyTools: false }))
  await coordinateModeProjectionReady(ctx)
  return { ctx, backend }
}

function agentOn() {
  return { options: { provider: 'visual', model: 'vision-model' }, session: SESSION, id: SESSION.id, ctx: { tools: undefined } }
}

async function execute(ctx: Context, tool: string, args: unknown) {
  const outcome = await ctx.tools.execute({
    signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId(`batch-${++call}`), name: tool, arguments: JSON.stringify(args) }],
    agent: agentOn() as never,
  })
  return outcome.results[0]!.result
}
function text(result: { content: readonly { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
}
function images(result: { content: readonly { type: string }[] }): number {
  return result.content.filter(block => block.type === 'image').length
}
const click = (x: number, y: number) => ({ action: 'click', screen_index: 0, position: [x, y] })

describe('act_batch native multi-step tool', () => {
  it('runs 5 clicks in order with click-identical coordinates and only one final observation', async () => {
    const { ctx, backend } = await setup()
    const single = await execute(ctx, 'click', { screen_index: 0, position: [570, 660] })
    expect(single.isError).toBe(false)
    const singleInput = (backend.actions[0] as { type: 'click'; input: { position: readonly number[] } }).input
    const saveImage = vi.spyOn(ctx.attachments, 'saveImage')
    const capture = vi.spyOn(backend, 'capture')
    const inspect = vi.spyOn(backend, 'inspectForeground')
    const before = backend.actions.length
    const positions = [[570, 660], [100, 100], [200, 200], [300, 300], [999, 999]]
    const result = await execute(ctx, 'act_batch', { steps: positions.map(([x, y]) => click(x!, y!)) })
    expect(result.isError).toBe(false)
    expect(images(result)).toBe(1)
    expect(text(result)).toContain('Executed 5/5 steps')
    const clicks = backend.actions.slice(before) as Array<{ type: string; input: { position: readonly number[] } }>
    expect(clicks.map(action => action.type)).toEqual(['click', 'click', 'click', 'click', 'click'])
    expect(clicks.map(action => action.input.position)).toEqual(positions)
    // The first batch click lands on exactly the same HID coordinates as the single click tool.
    expect(clicks[0]!.input.position).toEqual(singleInput.position)
    // Exactly one capture / attachment for the whole batch; never one per sub-step.
    expect(capture).toHaveBeenCalledTimes(1)
    expect(saveImage).toHaveBeenCalledTimes(1)
    // Initial identity snapshot + one check per non-final step + the final recapture's own inspect.
    expect(inspect).toHaveBeenCalledTimes(1 + 4 + 1)
    // Default inter-step gap is 120 ms, after each of the first 4 steps only.
    expect(waitModule.delay).toHaveBeenCalledTimes(4)
    expect((waitModule.delay as unknown as { mock: { calls: Array<[number]> } }).mock.calls.map(args => args[0])).toEqual([120, 120, 120, 120])
  })

  it('executes mixed input_text / hotkey / scroll / drag / wait in order', async () => {
    const { ctx, backend } = await setup()
    const capture = vi.spyOn(backend, 'capture')
    const result = await execute(ctx, 'act_batch', {
      steps: [
        { action: 'input_text', screen_index: 0, position: [10, 20], text: 'hello', replace: true, submit: true, delay_ms: 250 },
        { action: 'hotkey', keys: ['ctrl', 'a'] },
        { action: 'scroll', screen_index: 0, position: [30, 40], direction: 'down', scroll_level: 3 },
        { action: 'drag', start_screen_index: 0, start_position: [1, 2], end_screen_index: 0, end_position: [50, 60] },
        { action: 'wait', wait_seconds: 0.25 },
      ],
    })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('Executed 5/5 steps')
    expect(backend.actions.map(action => action.type)).toEqual(['typeText', 'hotkey', 'scroll', 'drag'])
    expect(backend.actions[0]).toMatchObject({ type: 'typeText', input: { position: [10, 20], text: 'hello', replace: true, submit: true } })
    expect(backend.actions[3]).toMatchObject({ type: 'drag', input: { startPosition: [1, 2], endPosition: [50, 60] } })
    // delay calls: 250ms after step 1, 120ms after steps 2–4, and the 250ms wait sub-step.
    const delays = (waitModule.delay as unknown as { mock: { calls: Array<[number]> } }).mock.calls.map(args => args[0])
    expect(delays).toEqual([250, 120, 120, 120, 250])
    expect(capture).toHaveBeenCalledTimes(1)
    expect(images(result)).toBe(1)
  })

  it('captures final screen once and stops blind steps when the third sub-step throws', async () => {
    const { ctx, backend } = await setup()
    const original = backend.click.bind(backend)
    let clickCount = 0
    vi.spyOn(backend, 'click').mockImplementation(async (input, signal) => {
      clickCount += 1
      if (clickCount === 3) throw new Error('boom on third')
      return original(input, signal)
    })
    const capture = vi.spyOn(backend, 'capture')
    const saveImage = vi.spyOn(ctx.attachments, 'saveImage')
    const result = await execute(ctx, 'act_batch', { steps: [click(1, 2), click(3, 4), click(5, 6), click(7, 8), click(9, 10)] })
    expect(result.isError).toBe(false)
    expect(clickCount).toBe(3)
    expect(capture).toHaveBeenCalledTimes(1)
    expect(saveImage).toHaveBeenCalledTimes(1)
    expect(images(result)).toBe(1)
    expect(text(result)).toContain('Executed 2/5 steps')
    expect(text(result)).toContain('stopped at step 3: click failed: boom on third')
  })

  it('brakes when the foreground app or title changes between sub-steps', async () => {
    const { ctx, backend } = await setup()
    let foreground = { appName: 'Pages', windowTitle: 'Doc' }
    vi.spyOn(backend, 'inspectForeground').mockImplementation(async () => foreground)
    const original = backend.click.bind(backend)
    vi.spyOn(backend, 'click').mockImplementation(async (input, signal) => {
      const p = original(input, signal)
      foreground = { appName: 'Notepad', windowTitle: 'Crash dialog' }
      return p
    })
    const capture = vi.spyOn(backend, 'capture')
    const result = await execute(ctx, 'act_batch', { steps: [click(1, 2), click(3, 4), click(5, 6)] })
    expect(result.isError).toBe(false)
    expect(backend.actions.filter(action => action.type === 'click')).toHaveLength(1)
    expect(text(result)).toContain('Executed 1/3 steps')
    expect(text(result)).toContain('stopped at step 2: foreground changed after step 1')
    expect(text(result)).toContain('Notepad')
    expect(images(result)).toBe(1)
    expect(capture).toHaveBeenCalledTimes(1)
  })

  it('aborts remaining steps immediately when the execution signal fires', async () => {
    const { ctx, backend } = await setup()
    let aborted: AbortController | undefined
    ;(waitModule.delay as unknown as { mockImplementation: (fn: (ms: number, signal: AbortSignal) => Promise<void>) => void }).mockImplementation((_ms, signal) => new Promise<void>((_resolve, reject) => {
      const onAbort = () => reject(new Error('aborted by test'))
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
      setTimeout(() => { aborted?.abort() }, 5)
    }))
    aborted = new AbortController()
    const outcome = await ctx.tools.execute({
      signal: aborted.signal,
      calls: [{ type: 'tool-call', id: ToolCallId(`batch-${++call}`), name: 'act_batch', arguments: JSON.stringify({ steps: [click(1, 2), click(3, 4), click(5, 6)] }) }],
      agent: agentOn() as never,
    })
    const result = outcome.results[0]!.result
    expect(result.isError).toBe(true)
    expect(backend.actions.filter(action => action.type === 'click')).toHaveLength(1)
  })

  it('rejects an empty or oversized batch before touching the desktop', async () => {
    const { ctx, backend } = await setup()
    const capture = vi.spyOn(backend, 'capture')
    const empty = await execute(ctx, 'act_batch', { steps: [] })
    expect(empty.isError).toBe(true)
    expect(text(empty)).toContain('between 1 and 10')
    const many = await execute(ctx, 'act_batch', { steps: Array.from({ length: 11 }, () => click(1, 1)) })
    expect(many.isError).toBe(true)
    expect(text(many)).toContain('between 1 and 10')
    expect(backend.actions).toHaveLength(0)
    expect(capture).not.toHaveBeenCalled()
  })

  it('keeps act_batch on the ball allowlist and does not offer the mute progress_update', () => {
    expect(ORB_INHERITED_TOOL_ALLOWLIST.has('act_batch')).toBe(true)
    expect(ORB_INHERITED_TOOL_ALLOWLIST.has('cua_run_code')).toBe(false)
    expect(ORB_INHERITED_TOOL_ALLOWLIST.has('progress_update')).toBe(false)
    expect(isRestrictedOrbPreset('computer-use')).toBe(true)
    expect(isRestrictedOrbPreset('co-watch')).toBe(true)
    expect(isRestrictedOrbPreset('standard')).toBe(false)
  })
})

describe('batch-actions wait_until and loop parsing', () => {
  it('parses wait_until defaults and explicit snake_case fields', () => {
    const [defaults] = parseBatchSteps([{ action: 'wait_until' }])
    expect(defaults).toEqual({
      action: 'wait_until', condition: 'still', threshold: 0.02, stillMs: 800, timeoutSeconds: 10, pollMs: 250, delayMs: 120,
    })
    const [full] = parseBatchSteps([{
      action: 'wait_until', condition: 'change', region: [100, 200, 300, 400], threshold: 0.1, still_ms: 1500, timeout_seconds: 2.5, poll_ms: 100, delay_ms: 40,
    }])
    expect(full).toEqual({
      action: 'wait_until', condition: 'change', region: [100, 200, 300, 400], threshold: 0.1, stillMs: 1500, timeoutSeconds: 2.5, pollMs: 100, delayMs: 40,
    })
  })

  it('rejects malformed wait_until fields with act_batch errors', () => {
    const bad: unknown[] = [
      { action: 'wait_until', condition: 'move' },
      { action: 'wait_until', region: [0, 0, 100] },
      { action: 'wait_until', region: [-1, 0, 100, 100] },
      { action: 'wait_until', region: [0, 0, 0, 100] },
      { action: 'wait_until', region: [0, 0, 100, 0] },
      { action: 'wait_until', region: [900, 0, 200, 100] },
      { action: 'wait_until', region: [0, 950, 100, 100] },
      { action: 'wait_until', region: [0, 0, 100, Number.NaN] },
      { action: 'wait_until', threshold: 0 },
      { action: 'wait_until', threshold: 0.0005 },
      { action: 'wait_until', threshold: 1.01 },
      { action: 'wait_until', still_ms: 50 },
      { action: 'wait_until', still_ms: 10001 },
      { action: 'wait_until', timeout_seconds: 0.1 },
      { action: 'wait_until', timeout_seconds: 31 },
      { action: 'wait_until', poll_ms: 10 },
      { action: 'wait_until', poll_ms: 2000 },
    ]
    for (const entry of bad) expect(() => parseBatchSteps([entry])).toThrow('act_batch:')
    // Boundaries are accepted.
    expect(() => parseBatchSteps([{ action: 'wait_until', condition: 'change', region: [0, 0, 1000, 1000], threshold: 0.001, still_ms: 100, timeout_seconds: 0.2, poll_ms: 50 }])).not.toThrow()
    expect(() => parseBatchSteps([{ action: 'wait_until', region: [1000, 1000, 0.5, 0.5].map((v, i) => (i < 2 ? 900 : 100)) }])).not.toThrow()
  })

  it('keeps other action parsing unchanged', () => {
    const [step] = parseBatchSteps([{ action: 'click', screen_index: 0, position: [10, 20], condition: 'change' }])
    expect(step).toEqual({ action: 'click', screenIndex: 0, position: [10, 20], button: 'left', count: 1, delayMs: 120 })
  })

  it('parses loop defaults and validates bounds', () => {
    expect(parseBatchLoop(undefined)).toEqual({ times: 1, maxSeconds: 30 })
    expect(parseBatchLoop({})).toEqual({ times: 1, maxSeconds: 30 })
    expect(parseBatchLoop({ times: 5 })).toEqual({ times: 5, maxSeconds: 150 })
    expect(parseBatchLoop({ times: 2, max_seconds: 45 })).toEqual({ times: 2, maxSeconds: 45 })
    expect(parseBatchLoop({ times: 20 })).toEqual({ times: 20, maxSeconds: 300 })
    const bad: unknown[] = [
      null, 3, [], { times: 0 }, { times: 31 }, { times: 1.5 }, { times: '3' }, { max_seconds: 0 }, { max_seconds: 301 }, { max_seconds: 2.5 },
    ]
    for (const raw of bad) expect(() => parseBatchLoop(raw)).toThrow('act_batch:')
  })
})

describe('act_batch wait_until and loop execution on fake backend', () => {
  const solidFrame = (v: number) => {
    const data = new Uint8Array(4 * 4 * 4).fill(v)
    for (let i = 3; i < data.length; i += 4) data[i] = 255
    return { width: 4, height: 4, data }
  }
  type SampleFn = (screenIndex: number, signal?: AbortSignal) => Promise<{ width: number; height: number; data: Uint8Array }>
  const attachSample = (backend: object, fn: SampleFn) => {
    ;(backend as { captureSample?: SampleFn }).captureSample = fn
  }

  it('wait_until change returns early on change and only captures once at the end', async () => {
    const { ctx, backend } = await setup()
    let sampleCalls = 0
    attachSample(backend, async () => {
      sampleCalls += 1
      return solidFrame(sampleCalls >= 3 ? 255 : 0)
    })
    const capture = vi.spyOn(backend, 'capture')
    const saveImage = vi.spyOn(ctx.attachments, 'saveImage')
    const result = await execute(ctx, 'act_batch', {
      steps: [
        { action: 'wait_until', condition: 'change', threshold: 0.5, timeout_seconds: 5, poll_ms: 50, delay_ms: 0 },
        click(10, 20),
      ],
    })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('Executed 2/2 steps')
    expect(text(result)).toContain('wait_until change satisfied')
    expect(sampleCalls).toBe(3)
    expect(backend.actions.filter(a => a.type === 'click')).toHaveLength(1)
    expect(capture).toHaveBeenCalledTimes(1)
    expect(saveImage).toHaveBeenCalledTimes(1)
    expect(images(result)).toBe(1)
  })

  it('wait_until still accumulates quiet time and timeout passes through honestly', async () => {
    const { ctx, backend } = await setup()
    let now = 10_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    ;(waitModule.delay as unknown as { mockImplementation: (fn: (ms: number) => Promise<void>) => void }).mockImplementation(async (ms) => { now += ms })
    let n = 0
    attachSample(backend, async () => {
      n += 1
      return solidFrame(n <= 2 ? n * 200 : 200)
    })
    const stillRes = await execute(ctx, 'act_batch', {
      steps: [{ action: 'wait_until', condition: 'still', still_ms: 100, poll_ms: 50, timeout_seconds: 2, delay_ms: 0 }],
    })
    expect(stillRes.isError).toBe(false)
    expect(text(stillRes)).toContain('wait_until still satisfied')

    // Timeout: screen never changes relative to baseline, timeout reached -> step continues and is recorded.
    attachSample(backend, async () => solidFrame(0))
    const timeoutRes = await execute(ctx, 'act_batch', {
      steps: [
        { action: 'wait_until', condition: 'change', timeout_seconds: 1, poll_ms: 250, delay_ms: 0 },
        click(5, 6),
      ],
    })
    expect(timeoutRes.isError).toBe(false)
    expect(text(timeoutRes)).toContain('timed out')
    expect(text(timeoutRes)).toContain('not met, continuing')
    expect(text(timeoutRes)).toContain('Executed 2/2 steps')
    expect(backend.actions.filter(a => a.type === 'click')).toHaveLength(1)
    expect(images(timeoutRes)).toBe(1)
  })

  it('wait_until falls back to bounded blind delay when captureSample is unsupported', async () => {
    const { ctx, backend } = await setup()
    const capture = vi.spyOn(backend, 'capture')
    const result = await execute(ctx, 'act_batch', {
      steps: [
        { action: 'wait_until', condition: 'change', timeout_seconds: 8, delay_ms: 0 },
        click(7, 8),
      ],
    })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('unsupported')
    const delays = (waitModule.delay as unknown as { mock: { calls: Array<[number]> } }).mock.calls.map(args => args[0])
    expect(delays).toContain(1000)
    expect(backend.actions.filter(a => a.type === 'click')).toHaveLength(1)
    expect(capture).toHaveBeenCalledTimes(1)
    expect(images(result)).toBe(1)
  })

  it('loop repeats steps locally for N rounds with one final screenshot and compact summary', async () => {
    const { ctx, backend } = await setup()
    const capture = vi.spyOn(backend, 'capture')
    const saveImage = vi.spyOn(ctx.attachments, 'saveImage')
    const steps = Array.from({ length: 5 }, (_, i) => ({ ...click(10 + i, 20 + i), delay_ms: 0 }))
    const result = await execute(ctx, 'act_batch', { steps, loop: { times: 30, max_seconds: 120 }, verify_foreground: false })
    expect(result.isError).toBe(false)
    expect(text(result)).toContain('Executed 150/150 steps')
    expect(text(result)).toContain('across 30 rounds')
    expect(backend.actions.filter(a => a.type === 'click')).toHaveLength(150)
    expect(text(result).length).toBeLessThan(1000)
    expect(text(result).endsWith('…')).toBe(false)
    expect(capture).toHaveBeenCalledTimes(1)
    expect(saveImage).toHaveBeenCalledTimes(1)
    expect(images(result)).toBe(1)
  })

  it('loop stops immediately on sub-step failure and still returns one final screenshot', async () => {
    const { ctx, backend } = await setup()
    const original = backend.click.bind(backend)
    let count = 0
    vi.spyOn(backend, 'click').mockImplementation(async (input, signal) => {
      count += 1
      if (count === 5) throw new Error('combo broken')
      return original(input, signal)
    })
    const capture = vi.spyOn(backend, 'capture')
    const steps = [click(1, 1), click(2, 2), click(3, 3)].map(s => ({ ...s, delay_ms: 0 }))
    const result = await execute(ctx, 'act_batch', { steps, loop: { times: 5, max_seconds: 30 } })
    expect(result.isError).toBe(false)
    expect(count).toBe(5)
    expect(text(result)).toContain('Executed 4/15 steps')
    expect(text(result)).toContain('round 2')
    expect(text(result)).toContain('click failed: combo broken')
    expect(capture).toHaveBeenCalledTimes(1)
    expect(images(result)).toBe(1)
  })

  it('loop brakes on foreground change between steps', async () => {
    const { ctx, backend } = await setup()
    let foreground = { appName: 'Game', windowTitle: 'Arena' }
    vi.spyOn(backend, 'inspectForeground').mockImplementation(async () => foreground)
    const original = backend.click.bind(backend)
    let count = 0
    vi.spyOn(backend, 'click').mockImplementation(async (input, signal) => {
      count += 1
      if (count === 2) foreground = { appName: 'Overlay', windowTitle: 'Popup' }
      return original(input, signal)
    })
    const capture = vi.spyOn(backend, 'capture')
    const steps = [click(1, 1), click(2, 2), click(3, 3)].map(s => ({ ...s, delay_ms: 0 }))
    const result = await execute(ctx, 'act_batch', { steps, loop: { times: 10, max_seconds: 30 } })
    expect(result.isError).toBe(false)
    expect(count).toBe(2)
    expect(text(result)).toContain('foreground changed after step 2')
    expect(text(result)).toContain('Overlay')
    expect(capture).toHaveBeenCalledTimes(1)
    expect(images(result)).toBe(1)
  })

  it('rejects invalid loop or wait_until args before touching desktop', async () => {
    const { ctx, backend } = await setup()
    const capture = vi.spyOn(backend, 'capture')
    for (const loop of [{ times: 0 }, { times: 31 }, { max_seconds: 0 }, { max_seconds: 999 }]) {
      const res = await execute(ctx, 'act_batch', { steps: [click(1, 1)], loop })
      expect(res.isError).toBe(true)
      expect(text(res)).toContain('act_batch:')
    }
    const badRegion = await execute(ctx, 'act_batch', { steps: [{ action: 'wait_until', region: [950, 0, 100, 100] }] })
    expect(badRegion.isError).toBe(true)
    expect(backend.actions).toHaveLength(0)
    expect(capture).not.toHaveBeenCalled()
  })
})
