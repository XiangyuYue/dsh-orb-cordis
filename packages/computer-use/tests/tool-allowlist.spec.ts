import { describe, expect, it } from 'vitest'
import {
  installToolAllowlist,
  ORB_INHERITED_TOOL_ALLOWLIST,
  restrictBallAgentTools,
  type BallAgentLike,
} from '../src/tool-allowlist.ts'
import { BALL_PRESET } from '../src/screen-owner.ts'

const VISIBLE = [
  'click', 'act_batch', 'ui_tree', 'ui_act', 'progress_update', 'send_to_phone', 'read', 'write', 'edit', 'glob', 'grep',
  'code_agent', 'code_agent_status', 'code_agent_stop',
  'mcp__rea__inspect_firmware_mmio', 'mcp__rea__record_unknown', 'minimax_generate_video', 'cua_run_code', 'cua',
  'connector_subagent', 'grok_imagine_image', 'load_workspace_dependencies', 'apply_patch', 'web_search',
]

function fakeAgent(preset: string, visible: string[] = VISIBLE, options: { failAllow?: boolean } = {}) {
  const calls: Array<{ allow?: string[]; deny?: string[] }> = []
  let disposed = 0
  let current = [...visible]
  let agentRef: BallAgentLike | undefined
  const agent: BallAgentLike = {
    id: 'session-ball',
    session: { header: { agentPreset: preset } },
    ctx: {
      tools: {
        // Mirrors DSH 0.3.0-rc.2 at `agent/created`: the unscoped view exposes only the
        // PTC entry and global host tools; the agent-scoped view is the full model list.
        getAll: (scope) => (scope === agentRef ? current : current.filter(name => ['progress_update', 'send_to_phone', 'cua_run_code', 'cua'].includes(name))).map(name => ({ name })),
        restrict: (filter) => {
          calls.push(filter)
          if (filter.allow !== undefined && options.failAllow === true) throw new Error('unknown inherited tool')
          if (filter.allow !== undefined) current = current.filter(name => filter.allow!.includes(name))
          if (filter.deny !== undefined) current = current.filter(name => !filter.deny!.includes(name))
          return () => { disposed += 1 }
        },
      },
    },
  }
  agentRef = agent
  return { agent, calls, visibleNow: () => current, disposed: () => disposed }
}

describe('orb ball tool allowlist', () => {
  it('keeps only the ball tools and drops MCP / media / connector noise', () => {
    const fake = fakeAgent(BALL_PRESET)
    // The trap that broke dsh.144: unscoped getAll() sees only these three.
    expect(fake.agent.ctx!.tools!.getAll().map(entry => entry.name)).toEqual(['progress_update', 'send_to_phone', 'cua_run_code', 'cua'])
    const dispose = restrictBallAgentTools(fake.agent)
    expect(dispose).toBeTypeOf('function')
    expect(fake.calls).toHaveLength(1)
    const allow = fake.calls[0]!.allow!
    expect(allow).toContain('ui_tree')
    expect(allow).toContain('ui_act')
    expect(allow).toContain('act_batch')
    expect(allow).toContain('send_to_phone')
    expect(allow).toContain('click')
    // The persona forbids progress_update: the mute tool card must not be offered to the ball.
    expect(allow).not.toContain('progress_update')
    // Secretary delegation stays visible: one foreground ball, many background workers.
    expect(allow).toEqual(expect.arrayContaining(['code_agent', 'code_agent_status', 'code_agent_stop']))
    expect(fake.visibleNow()).toEqual(expect.arrayContaining(['code_agent', 'code_agent_status', 'code_agent_stop']))
    expect(allow).not.toContain('mcp__rea__inspect_firmware_mmio')
    expect(allow).not.toContain('minimax_generate_video')
    expect(allow).not.toContain('cua_run_code')
    // The native global `cua` tool exposed by ui-cua with agentPreset:false is not a ball tool.
    expect(allow).not.toContain('cua')
    expect(allow).not.toContain('connector_subagent')
    expect(fake.visibleNow()).not.toContain('cua')
    expect(fake.visibleNow()).not.toContain('cua_run_code')
    expect(fake.visibleNow()).not.toContain('progress_update')
    expect(fake.visibleNow()).not.toContain('mcp__rea__record_unknown')
    expect(fake.visibleNow()).not.toContain('minimax_generate_video')
    expect(fake.visibleNow()).toContain('click')
    dispose!()
    expect(fake.disposed()).toBe(1)
  })

  it('leaves other presets untouched', () => {
    const fake = fakeAgent('standard')
    expect(restrictBallAgentTools(fake.agent)).toBeUndefined()
    expect(fake.calls).toHaveLength(0)
    expect(fake.visibleNow()).toHaveLength(VISIBLE.length)
  })

  it('gives the independent observer screen_watch and nothing else', () => {
    const fake = fakeAgent('co-watch', ['screen_watch', 'co_watch', 'click', 'read', 'web_search', 'cua_run_code'])
    const dispose = restrictBallAgentTools(fake.agent)
    expect(dispose).toBeTypeOf('function')
    expect(fake.calls[0]!.allow).toEqual(['screen_watch'])
    expect(fake.visibleNow()).toEqual(['screen_watch'])
    dispose!()
  })

  it('does nothing when no tools would be hidden', () => {
    const small = ['click', 'ui_tree', 'ui_act']
    const fake = fakeAgent(BALL_PRESET, small)
    expect(restrictBallAgentTools(fake.agent)).toBeUndefined()
    expect(fake.calls).toHaveLength(0)
  })

  it('falls back to a deny mask when allow names are not all inherited', () => {
    const fake = fakeAgent(BALL_PRESET, VISIBLE, { failAllow: true })
    const dispose = restrictBallAgentTools(fake.agent)
    expect(dispose).toBeTypeOf('function')
    expect(fake.calls).toHaveLength(2)
    expect(fake.calls[0]!.allow).toBeDefined()
    const deny = fake.calls[1]!.deny!
    expect(deny).toContain('mcp__rea__inspect_firmware_mmio')
    expect(deny).not.toContain('ui_tree')
    expect(fake.visibleNow()).toEqual([
      'click', 'act_batch', 'ui_tree', 'ui_act', 'send_to_phone', 'read', 'write', 'edit', 'glob', 'grep',
      'code_agent', 'code_agent_status', 'code_agent_stop', 'web_search',
    ])
    // The deny fallback still never strips the secretary's background workers.
    expect(deny).not.toContain('code_agent')
    expect(deny).not.toContain('code_agent_status')
    expect(deny).not.toContain('code_agent_stop')
  })
})

describe('installToolAllowlist wiring', () => {
  it('covers existing and newly created ball agents, and releases on dispose and teardown', () => {
    const listeners = new Map<string, (payload: any) => void>()
    const existing = fakeAgent(BALL_PRESET)
    const later = fakeAgent(BALL_PRESET)
    const other = fakeAgent('standard')
    let cleanup: (() => void) | undefined
    const ctx = {
      on: (event: string, handler: (payload: any) => void) => { listeners.set(event, handler) },
      effect: (factory: () => (() => void)) => { cleanup = factory() },
      agents: { list: () => [existing.agent, other.agent] },
    }
    installToolAllowlist(ctx as any)
    expect(existing.calls).toHaveLength(1)
    expect(other.calls).toHaveLength(0)
    listeners.get('agent/created')!({ agent: later.agent })
    expect(later.calls).toHaveLength(1)
    // Re-announcing the same agent does not stack a second mask.
    listeners.get('agent/created')!({ agent: later.agent })
    expect(later.calls).toHaveLength(1)
    listeners.get('agent/disposed')!({ agent: later.agent })
    expect(later.disposed()).toBe(1)
    listeners.get('agent/disposed')!({ agent: existing.agent })
    expect(existing.disposed()).toBe(1)
    cleanup!()
    expect(other.disposed()).toBe(0)
  })

  it('allowlist contains the tools the ball persona references', () => {
    for (const name of ['ui_tree', 'ui_act', 'click', 'act_batch', 'hotkey', 'screen_watch', 'co_watch', 'web_search', 'web_fetch', 'read', 'write', 'edit', 'grep', 'glob', 'code_agent', 'code_agent_status', 'code_agent_stop']) {
      expect(ORB_INHERITED_TOOL_ALLOWLIST.has(name)).toBe(true)
    }
    // 26 entries: the old 26 minus the mute progress_update plus the native act_batch.
    expect(ORB_INHERITED_TOOL_ALLOWLIST.size).toBe(26)
    for (const name of ['long_wait', 'apply_patch', 'read_feed', 'progress_update', 'cua_run_code', 'cua']) {
      expect(ORB_INHERITED_TOOL_ALLOWLIST.has(name)).toBe(false)
    }
  })
})
