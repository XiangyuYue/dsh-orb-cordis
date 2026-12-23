/**
 * Keep the floating ball's model request small: the preset's own tools plus a few orb/runtime
 * essentials, and nothing else that global plugins (MCP, image/video providers, connectors, …)
 * registered for every agent.
 *
 * Measured on 2026-12-16 before this existed: a ball request declared 195 tools (~55k tokens),
 * 133 of them `mcp__rea__*` reverse-engineering tools the ball never calls. The ball's own preset
 * only contributes ~30 tools; restricting inherited tools per ball agent keeps schema, lookup and
 * execution aligned (the harness hides them consistently).
 */

import type { Context } from '@deepseek-ai/cordis'
import { BALL_PRESET, presetOf } from './screen-owner.ts'

/**
 * Tools the ball may inherit besides its own preset registrations. Preset-scoped tools (fs, web,
 * code_agent, screen_watch, and everything in plugin.ts) are already part of the ball's
 * preset; the entries here also cover the few host-global ones the persona tells her to use:
 * `progress_update` (harness reminder), and `send_to_phone` (orb host).
 *
 * The ball is the user's foreground secretary: `code_agent` and its status/stop companions are
 * how she hands heavy or long-running work to parallel background workers without losing the
 * desktop or the next user message. They are listed here explicitly so the mask survives a change
 * of where they are registered; the allowlist itself is still applied only to tools visible in
 * `tools.getAll(agent)`.
 *
 * Neither official CUA entry is listed: `cua_run_code` is avoided at the source by ui-cua's
 * `agentPreset: false` profile switch (it would otherwise live in the agent's own layer, which
 * `restrict` cannot mask), and the native global `cua` tool is both filtered out here and
 * refused by the execution guard in plugin.ts.
 */
export const ORB_INHERITED_TOOL_ALLOWLIST: ReadonlySet<string> = new Set([
  // Orb host tools that live at the profile level. `progress_update` is deliberately absent:
  // the ball persona forbids it (a mute tool card instead of speech), and it is guarded below.
  'send_to_phone',
  // File and image readers occasionally useful to the ball (memory files, attachments).
  'read',
  'write',
  'edit',
  'glob',
  'grep',
  'read_image',
  // Preset tools, listed so the allow mask survives a change of where they are registered.
  'click',
  'act_batch',
  'input_text',
  'scroll',
  'hotkey',
  'wait',
  'screenshot',
  'long_press',
  'drag',
  'open_app',
  'ui_tree',
  'ui_act',
  'web_search',
  'web_fetch',
  // Secretary delegation: one foreground ball, many parallel background workers.
  'code_agent',
  'code_agent_status',
  'code_agent_stop',
  'screen_watch',
  'co_watch',
])

export const CO_WATCH_PRESET = 'co-watch'

/** Whether this agent preset is one of the orb's own restricted foreground/observer presets. */
export function isRestrictedOrbPreset(preset: string | undefined): boolean {
  return preset === BALL_PRESET || preset === CO_WATCH_PRESET
}
export const CO_WATCH_TOOL_ALLOWLIST: ReadonlySet<string> = new Set(['screen_watch'])

/** Minimal structural types so the helper works against the real ctx and test fakes alike. */
export interface ToolScopeLike {
  /**
   * With no argument this is the unscoped view (global registrations only). Pass the
   * agent object — it is the agent scope's key (`scopeOf(agent.ctx) === agent`) — to
   * include the preset's own registrations, which is exactly the list the model sees.
   */
  getAll(scope?: object): readonly { name: string }[]
  restrict(filter: { allow?: string[]; deny?: string[] }): () => void
}

export interface BallAgentLike {
  id?: string
  session?: { header?: { agentPreset?: unknown } }
  ctx?: { tools?: ToolScopeLike }
}

/**
 * Restrict one ball agent's inherited tools to the allowlist.
 * Returns the disposer, or `undefined` when nothing was restricted.
 */
export function restrictBallAgentTools(agent: BallAgentLike, log?: (message: string) => void): (() => void) | undefined {
  const preset = presetOf(agent)
  const allowlist = preset === BALL_PRESET
    ? ORB_INHERITED_TOOL_ALLOWLIST
    : preset === CO_WATCH_PRESET ? CO_WATCH_TOOL_ALLOWLIST : undefined
  if (allowlist === undefined) return undefined
  const tools = agent.ctx?.tools
  if (tools === undefined) return undefined
  let visible: string[]
  try {
    // `getAll()` with no scope runs before the preset tools are in view: on DSH
    // 0.3.0-rc.2 it listed only the PTC entry plus two global tools, and the `allow`
    // mask built from that intersection then removed all 31 preset tools from the
    // request. The model's own tool list is `tools.getAll(agent)`.
    visible = tools.getAll(agent as object).map(entry => entry.name)
  } catch (error) {
    log?.(`orb: reading tool catalog for ${String(agent.id)} failed: ${messageOf(error)}`)
    return undefined
  }
  const allowed = visible.filter(name => allowlist.has(name))
  if (allowed.length === visible.length) return undefined
  log?.(`orb: ${preset} tool allowlist sees ${visible.length} tools, keeping ${allowed.length}`)
  try {
    return tools.restrict({ allow: allowed })
  } catch (error) {
    // `allow` validates names against the inherited catalog; if an entry is agent-owned rather
    // than inherited, fall back to denying everything else (deny accepts any name).
    const deny = visible.filter(name => !allowlist.has(name))
    if (deny.length === 0) return undefined
    try {
      return tools.restrict({ deny })
    } catch (fallbackError) {
      log?.(`orb: restricting tools for ${String(agent.id)} failed: ${messageOf(error)} / ${messageOf(fallbackError)}`)
      return undefined
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Watch for ball agents and mask the tools they inherit. Installed at the end of
 * `applyComputerUse`, once per host, and also applies to agents that already exist.
 */
export function installToolAllowlist(ctx: Context): void {
  const masks = new Map<object, () => void>()
  const log = (message: string): void => {
    try {
      ;(ctx as unknown as { logger?: { warn?: (text: string) => void } }).logger?.warn?.(message)
    } catch { /* logging is best-effort */ }
  }
  const attach = (agent: unknown): void => {
    if (agent === null || typeof agent !== 'object' || masks.has(agent)) return
    const dispose = restrictBallAgentTools(agent as BallAgentLike, log)
    if (dispose !== undefined) {
      masks.set(agent, dispose)
      log(`orb: ball tool allowlist applied (${masks.size} ball agent${masks.size === 1 ? '' : 's'})`)
    }
  }
  const detach = (agent: unknown): void => {
    if (agent === null || typeof agent !== 'object') return
    const dispose = masks.get(agent)
    if (dispose === undefined) return
    masks.delete(agent)
    try { dispose() } catch { /* agent scope already disposed */ }
  }

  ctx.on('agent/created', (payload: { agent?: unknown }) => { attach(payload?.agent); return undefined }, { global: true } as any)
  ctx.on('agent/disposed', (payload: { agent?: unknown }) => { detach(payload?.agent); return undefined }, { global: true } as any)

  try {
    const holder = ctx as unknown as { get?: (name: string) => unknown; agents?: { list?: () => Iterable<unknown> } }
    const agents = (typeof holder.get === 'function' ? holder.get('agents') : undefined) as { list?: () => Iterable<unknown> } | undefined
      ?? holder.agents
    if (typeof agents?.list === 'function') {
      for (const agent of agents.list()) attach(agent)
    }
  } catch (error) {
    log(`orb: enumerating existing agents failed: ${messageOf(error)}`)
  }

  ctx.effect(() => () => {
    for (const dispose of masks.values()) {
      try { dispose() } catch { /* scope already disposed */ }
    }
    masks.clear()
  }, 'orb: ball tool allowlist')
}
