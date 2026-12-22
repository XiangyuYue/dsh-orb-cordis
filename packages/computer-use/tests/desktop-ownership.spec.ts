import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createScope, type Scope } from '@deepseek-ai/dsh-scope'
import { defineTool } from '@deepseek-ai/dsh-tools'
import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'

function trivial(name: string) {
  return defineTool({
    name,
    description: name,
    parameters: {},
    output: { schema: { type: 'object', additionalProperties: false, properties: {} }, render: () => [] },
    execute: () => Promise.resolve({}),
  })
}

const contexts: Context[] = []

/** Model-facing text of one tool outcome. */
function text(result: { content: readonly { type: string; text?: string }[] }): string {
  return result.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
}

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

/**
 * Why ownership rides an execution guard plus a prompt section instead of a tool restriction.
 *
 * `tools.restrict()` filters what a scope INHERITS — the global layer and its ancestors — and never
 * what the scope registers itself. The GUI tools are registered inside the agent's own scope (that
 * is what keeps them out of the host catalog), so their names are not restrictable from that scope
 * at all: the call throws. A restriction from an ancestor cannot reach them either, because the
 * scope's own layer wins the name. That leaves the monotonic guard, which is what
 * `screen-owner.ts` drives.
 */
describe('desktop ownership mechanism', () => {
  it('cannot hide the GUI tools with a restriction, but a scoped guard does decide per agent', async () => {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)

    // Global registration, like the app-level shell plugin.
    ctx.tools.register(trivial('bash'))

    const agent = { id: 'session-a' } as unknown as Agent
    let scope!: Scope
    await ctx.plugin(Object.assign((inner: Context) => { scope = createScope(inner, agent) }, {
      inject: ['tools'],
    }))
    // Scoped registration, like the preset's own GUI tools.
    scope.ctx.tools.register(trivial('click'))

    // An inherited global tool IS restrictable; a tool the scope owns is exempt from restrictions.
    // DSH 0.3: deny accepts any name (no unknown-global throw); the scope's own layer still wins.
    const inherited = scope.ctx.tools.restrict({ deny: ['bash'] })
    const ownRestriction = scope.ctx.tools.restrict({ deny: ['click'] })
    expect(ctx.tools.getAll(agent as never).map(schema => schema.name)).toEqual(['click'])
    inherited()
    ownRestriction()

    // A guard registered through the agent's scope carries that agent's identity. Scope layers are
    // keyed by the identity handed to `createScope`, so the execution must carry that same handle.
    scope.ctx.tools.guard(execution => (
      execution.agent === agent ? 'denied for the background session' : undefined
    ))
    // DSH 0.3 executes a whole model step as one batch; this probe is a one-call batch.
    const call = async (handle: Agent) => {
      const outcome = await ctx.tools.execute({
        signal: new AbortController().signal,
        calls: [{ type: 'tool-call', id: 'ownership-probe' as never, name: 'click', arguments: '{}' }],
        agent: handle,
      })
      const settled = outcome.results[0]
      if (settled === undefined) throw new Error('tool batch returned no result')
      return settled.result
    }
    // A denial materializes as an isError result, which is what reaches the model as the tool result.
    const denied = await call(agent)
    expect(text(denied)).toBe('Error: denied for the background session')
  })
})
