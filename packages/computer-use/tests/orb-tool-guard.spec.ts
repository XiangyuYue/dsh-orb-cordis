import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { resolveComputerUseConfig } from '../src/config.ts'
import { createFakeDesktopBackend } from '../src/fake.ts'
import { applyComputerUse } from '../src/plugin.ts'
import { ORB_INHERITED_TOOL_ALLOWLIST, restrictBallAgentTools } from '../src/tool-allowlist.ts'

function trivial(name: string) {
  return defineTool({
    name,
    description: name,
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { ran: { type: 'string' } } },
      render: (_args: unknown, value: any) => [{ type: 'text' as const, text: String(value?.ran ?? '') }],
    },
    execute: () => Promise.resolve({ ran: `ran ${name}` }),
  })
}

const contexts: Context[] = []
const homes: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})

async function baseContext(withAttachments = false): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  if (withAttachments) {
    const home = await mkdtemp(join(tmpdir(), 'dsh-orb-guard-'))
    homes.push(home)
    await ctx.plugin(LocalAttachmentStore, { dshHome: home })
  }
  return ctx
}

async function mintAgent(ctx: Context, id: string, preset: string): Promise<{ agent: any; scope: Scope }> {
  const agent = { id, session: { header: { agentPreset: preset } } } as unknown as Agent
  let scope!: Scope
  await ctx.plugin(Object.assign((inner: Context) => { scope = createScope(inner, agent) }, { inject: ['tools'] }))
  ;(agent as any).ctx = scope.ctx
  return { agent, scope }
}

function text(result: { content: readonly { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
}

async function call(ctx: Context, handle: unknown, name: string) {
  const outcome = await ctx.tools.execute({
    signal: new AbortController().signal,
    calls: [{ type: 'tool-call', id: `orb-guard-${name}` as never, name, arguments: '{}' }],
    agent: handle as never,
  })
  return outcome.results[0]!.result
}

describe('orb tool allowlist against a real inherited catalog', () => {
  it('filters the global native cua tool, cua_run_code and progress_update but keeps act_batch and click', async () => {
    const ctx = await baseContext()
    for (const name of ['cua', 'cua_run_code', 'progress_update', 'send_to_phone', 'click', 'act_batch']) {
      ctx.tools.register(trivial(name))
    }
    const { agent, scope } = await mintAgent(ctx, 'session-ball-global-cua', 'computer-use')
    expect(ctx.tools.getAll(agent as never).map(entry => entry.name)).toEqual(expect.arrayContaining(['cua', 'cua_run_code', 'progress_update', 'act_batch', 'click']))
    const dispose = restrictBallAgentTools(agent)
    expect(dispose).toBeTypeOf('function')
    const visible = ctx.tools.getAll(agent as never).map(entry => entry.name)
    expect(visible).toContain('act_batch')
    expect(visible).toContain('click')
    for (const hidden of ['cua', 'cua_run_code', 'progress_update']) expect(visible).not.toContain(hidden)
    expect(ORB_INHERITED_TOOL_ALLOWLIST.has('cua')).toBe(false)
    expect(ORB_INHERITED_TOOL_ALLOWLIST.has('cua_run_code')).toBe(false)
    dispose!()
    await scope.dispose()
  })
})

describe('orb execution guard for CUA and progress_update', () => {
  it('refuses cua, cua_run_code and progress_update for the ball and co-watch, while standard keeps native cua', async () => {
    const ctx = await baseContext(true)
    // Native global tool exposed by @deepseek-ai/dsh-cua when agentPreset:false.
    ctx.tools.register(trivial('cua'))
    applyComputerUse(ctx, createFakeDesktopBackend(), resolveComputerUseConfig({ postActionWaitMs: 0, legacyTools: false }))

    // Simulate the old ui-cua agentPreset:'ptc' path: cua_run_code and progress_update registered in
    // each agent's own layer. dsh.170 removes cua_run_code at the source via profile ui-cua
    // agentPreset:false; this guard is the backstop that still refuses execution if one is present.
    const ball = await mintAgent(ctx, 'session-ball-guard', 'computer-use')
    const observer = await mintAgent(ctx, 'session-co-watch-guard', 'co-watch')
    const standard = await mintAgent(ctx, 'session-standard-guard', 'standard')
    for (const { scope } of [ball, observer, standard]) {
      scope.ctx.tools.register(trivial('cua_run_code'))
      scope.ctx.tools.register(trivial('progress_update'))
    }

    for (const handle of [ball.agent, observer.agent]) {
      for (const name of ['cua', 'cua_run_code', 'progress_update']) {
        const result = await call(ctx, handle, name)
        expect(result.isError, `${name} must be refused`).toBe(true)
        expect(text(result)).toContain(`${name} is disabled for the orb foreground`)
      }
    }

    expect(text(await call(ctx, standard.agent, 'cua'))).toContain('ran cua')
    expect(text(await call(ctx, standard.agent, 'cua_run_code'))).toContain('ran cua_run_code')
    expect(text(await call(ctx, standard.agent, 'progress_update'))).toContain('ran progress_update')
  })
})
