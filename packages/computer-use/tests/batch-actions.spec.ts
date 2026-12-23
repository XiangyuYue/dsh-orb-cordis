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
