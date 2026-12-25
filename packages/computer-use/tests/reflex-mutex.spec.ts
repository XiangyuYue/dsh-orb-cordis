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
import { createFakeDesktopBackend, type FakeDesktopBackend } from '../src/fake.ts'
import { applyComputerUse, REFLEX_MOUSE_BUSY_MESSAGE } from '../src/plugin.ts'
import * as uiaModule from '../src/uia.ts'
import type { UiaClient } from '../src/uia.ts'
import { coordinateModeProjectionReady } from '../src/coordinate-mode.ts'
import * as waitModule from '../src/wait.ts'

class CatalogAdapter extends LlmAdapter {
  constructor(private readonly models: LlmModelInfo[]) { super() }
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    const resolved = this.models.find(candidate => candidate.id === model)
    return Promise.resolve({ provider, id: model, name: resolved?.name ?? model, ...resolved?.inputModalities === undefined ? {} : { inputModalities: [...resolved.inputModalities] } })
  }
  override stream(_options: GenerateOptions): AsyncIterable<StreamChunk> { throw new Error('mutex tests never stream') }
}

let call = 0
const homes: string[] = []
const contexts: Context[] = []
const SESSION = newTestSession(SessionId('reflex-mutex-agent'))

function setReflexFlag(value: boolean | undefined) {
  const g = globalThis as { __dshOrbReflexMouseActive?: boolean }
  if (value === undefined) delete g.__dshOrbReflexMouseActive
  else g.__dshOrbReflexMouseActive = value
}

afterEach(async () => {
  setReflexFlag(undefined)
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})
beforeEach(() => {
  setReflexFlag(undefined)
  vi.spyOn(waitModule, 'delay').mockResolvedValue(undefined)
})

async function setup(): Promise<{ ctx: Context; backend: FakeDesktopBackend }> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-cu-reflex-mutex-'))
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
  applyComputerUse(ctx, backend, resolveComputerUseConfig({ postActionWaitMs: 0, legacyTools: true }))
  const fakeUia = {
    request: () => Promise.resolve({ ok: true, windows: [] }),
  } as unknown as UiaClient
  vi.spyOn(uiaModule, 'getUiaClient').mockReturnValue(fakeUia)
  await coordinateModeProjectionReady(ctx)
  return { ctx, backend }
}

async function execute(ctx: Context, tool: string, args: unknown) {
  const outcome = await ctx.tools.execute({
    signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: ToolCallId(`reflex-mutex-${++call}`), name: tool, arguments: JSON.stringify(args) }],
    agent: {
      id: SESSION.id,
      session: SESSION,
      options: { provider: 'visual', model: 'vision-model' },
    } as never,
  })
  const settled = outcome.results[0]
  if (settled === undefined) throw new Error('tool batch returned no result')
  return settled.result
}

function text(result: { content: readonly { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
}

const HID_CASES: Array<{ tool: string; args: Record<string, unknown> }> = [
  { tool: 'click', args: { screen_index: 0, position: [100, 200] } },
  { tool: 'input_text', args: { screen_index: 0, position: [100, 200], text: 'hello' } },
  { tool: 'scroll', args: { screen_index: 0, position: [100, 200], direction: 'down', scroll_level: 3 } },
  { tool: 'hotkey', args: { keys: ['ctrl', 'a'] } },
  { tool: 'drag', args: { start_screen_index: 0, start_position: [10, 10], end_screen_index: 0, end_position: [80, 90] } },
  { tool: 'act_batch', args: { steps: [{ action: 'click', screen_index: 0, position: [10, 10] }, { action: 'hotkey', keys: ['enter'] }] } },
  { tool: 'act_batch', args: { steps: [{ action: 'click', screen_index: 0, position: [10, 10] }], loop: { times: 3 } } },
  { tool: 'long_press', args: { screen_index: 0, position: [100, 200], duration_seconds: 1 } },
]

describe('reflex real-time mouse mutex guard', () => {
  it('rejects every HID tool with zero backend input while __dshOrbReflexMouseActive is true (including act_batch loop)', async () => {
    const { ctx, backend } = await setup()
    setReflexFlag(true)
    for (const { tool, args } of HID_CASES) {
      const result = await execute(ctx, tool, args)
      expect(result.isError, tool).toBe(true)
      expect(text(result), tool).toContain(REFLEX_MOUSE_BUSY_MESSAGE)
      expect(backend.actions, tool + ' must not emit any HID input').toHaveLength(0)
    }
  })

  it('keeps read-only ui_tree / list_apps observation working and never mutex-blocks screenshot', async () => {
    const { ctx } = await setup()
    setReflexFlag(true)
    const tree = await execute(ctx, 'ui_tree', {})
    expect(tree.isError).toBe(false)
    const apps = await execute(ctx, 'list_apps', {})
    expect(apps.isError).toBe(false)
    // screenshot must not be rejected by the HID mutex (never returns REFLEX_MOUSE_BUSY_MESSAGE).
    const shot = await execute(ctx, 'screenshot', {})
    expect(text(shot)).not.toContain(REFLEX_MOUSE_BUSY_MESSAGE)
  })

  it('executes all HID tools normally when __dshOrbReflexMouseActive is false or undefined', async () => {
    const { ctx, backend } = await setup()
    setReflexFlag(false)
    for (let i = 0; i < HID_CASES.length; i += 1) {
      const { tool, args } = HID_CASES[i]!
      const before = backend.actions.length
      const result = await execute(ctx, tool, args)
      expect(result.isError, tool + ': ' + text(result)).toBe(false)
      expect(backend.actions.length, tool + ' should emit backend HID actions when flag is false').toBeGreaterThan(before)
    }
    setReflexFlag(undefined)
    const again = await execute(ctx, 'click', { screen_index: 0, position: [120, 220] })
    expect(again.isError).toBe(false)
    // click(1) + input_text click+type(2) + scroll(1) + hotkey(1) + drag(1) + act_batch 2 + loop 3*1 + long_press(1) + final click(1)
    const types = backend.actions.map(a => a.type)
    expect(types.filter(t => t === 'click').length).toBeGreaterThanOrEqual(6)
    expect(types).toContain('typeText')
    expect(types).toContain('scroll')
    expect(types).toContain('hotkey')
    expect(types).toContain('drag')
    expect(types).toContain('longPress')
    expect(backend.actions.length).toBeGreaterThanOrEqual(10)
  })

  it('registers the shared secure_regions provider hook on globalThis', () => {
    const g = globalThis as { __dshOrbQuerySecureRegions?: unknown }
    expect(typeof g.__dshOrbQuerySecureRegions).toBe('function')
  })
})
