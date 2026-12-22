/**
 * Computer Use-only tools that create, continue, list, and stop first-class
 * standard Sessions for one stretch of file search or file production.
 * @module @deepseek-ai/dsh-experimental-tool-computer-use/src/code-agent
 */

import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId, SessionOrigin } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { SessionCreateRequest, SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import { watchCodeAgentCompletion } from './code-agent-completion.ts'
import { sharedCodeAgentRegistry } from './code-agent-registry.ts'
import { attachUnattendedCodeAgent } from './code-agent-unattended.ts'
import { selectModelKeepDefault, type SelectModelKeepDefaultHost } from './select-model.ts'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-tools'

type WorkspaceId = NonNullable<SessionCreateRequest['workspaceId']>

interface OrbCodeAgentModel {
  currentSelection(): {
    readonly provider: string
    readonly model: string
    readonly reasoningEffort?: string
  } | undefined
}

interface Delegation {
  task: string
  cwd: string
  readonly watches: AbortController[]
}

/** Cordis plugin name. */
export const name = 'tool-code-agent'

/** Services required at apply time. Missing Session Remote keeps the plugin pending. */
export const inject = ['tools', 'sessionController', 'agentDefaultModel']

/** Model-visible tool that creates or continues a background Code session. */
export const TOOL_NAME = 'code_agent'

/** Model-visible tool that lists this Computer Use caller's Code sessions. */
export const STATUS_TOOL_NAME = 'code_agent_status'

/** Model-visible tool that stops one of this Computer Use caller's Code sessions. */
export const STOP_TOOL_NAME = 'code_agent_stop'

const DESCRIPTION = 'Delegate a stretch of professional work to a background Code agent — a standard-mode session that appears in the desktop sidebar like a user-created session — and keep serving the user in the foreground. '
  + 'You are the user\'s secretary: visible GUI work, computer use, small tasks, and real-time interactive requests stay in this chat and use the GUI tools. '
  + 'Do not call this tool for visible GUI work such as opening WeChat or clicking a button in Pages. '
  + 'Call it proactively, without waiting for the user to ask for delegation, for research and deep lookups, writing a project, document, spreadsheet, or site, complex multi-step or cross-file development, builds, tests, software installation, or any long-running task that does not need the screen. '
  + 'A quick lookup that one web_search or web_fetch answers directly stays in this chat. '
  + 'One foreground, many background workers: omit session_id to start a new blank standard session for each independent task, and call this tool again for every unrelated task so they run in parallel. '
  + 'Pass session_id with the id returned by an earlier code_agent result only when continuing that same artifact or investigation, for example making that Word document\'s font green. Never reuse an unrelated session\'s id. '
  + 'session_id must be a session this Computer Use agent started. session_id is an internal handle for tool arguments only: never read it aloud or show it to the user. '
  + 'task is the work to enqueue. The call returns as soon as the background session accepts the message; it never waits for that session to finish, so you stay free to take the user\'s next request, answer questions, or start more workers. '
  + 'Do not call wait, long_wait, or bash sleep to poll that session. '
  + 'Tell the user in one short sentence that the background worker is running. '
  + 'A plugin notice arrives later when that background session finishes and this session is idle, carrying the worker\'s result. Then tell the user the short conclusion, do the remaining GUI the result makes possible, or call code_agent with that session_id for another stretch. Do not recite a long report. '
  + 'ALWAYS pass cwd as an existing absolute directory: a path the user named, <frontmost_folder> when the user says here or this folder and it is present, or the known workspace directory. '
  // 2026-11-19：原来的文案是「Omit cwd to create a new subdirectory under this session\'s workspace」，
  // 而她的会话工作区根是 `D:\\`——省略 cwd 就会去 mkdir 盘根，`EPERM` 直接失败（11-16 装 LibreCAD 废过一次）。
  // 提示词里写「必须显式传 cwd」她也照省不误，因为工具描述本身在教她省。改这里比改提示词管用。
  + 'Omitting cwd asks the harness to create a directory under this session\'s workspace, which fails with EPERM when that workspace is a drive root. '
  + 'session_id cannot target this Computer Use session, a subagent child, or a non-standard session.'
  + ' The background worker follows hard safety boundaries: never read or share credentials or secrets, never make destructive system changes, never upload local private files to external services, and never install system-level software unless the task explicitly asks for it; skip any unauthorized irreversible action and report why.'

/**
 * Role text appended to every queued `code_agent` task.
 * The completion notice keeps the model task only.
 */
export const BACKGROUND_ROLE = 'You are the background worker for a foreground Computer Use secretary session. You do not see the screen, you do not talk to the user, and you must not touch the mouse, keyboard, clipboard, or any GUI: the foreground secretary owns the desktop. '
  + 'Work only with your shell, file, and web tools, and do the task yourself: do not call code_agent, do not delegate to other agents or subagents, and do not wait for the user. '
  + 'If this task asks for a file, document, spreadsheet, site, or project, produce it at a real path and verify it; if it asks for research or an answer, investigate until you can answer. '
  + 'Finish with a concise result for the secretary: what you did, the key findings or delivered paths, any commands or tests you ran, and anything unfinished or risky. Do not write a long report or create files nobody asked for.'
  + ' Hard safety boundaries: never read, copy, or reveal credentials or secrets such as .env files, API keys, tokens, private keys, SSH or GPG key material, browser cookies, or password vaults. '
  + 'Do not perform destructive bulk deletions, format disks, modify system partitions or the system registry, or shut down or reboot the machine. '
  + 'Do not upload the user\'s local private files to external services or public links. '
  + 'Do not install system-level drivers, services, or startup/autostart entries unless the current task explicitly asks to install that software. '
  + 'If a task asks for an irreversible destructive action the user did not clearly authorize, skip it and explain why in your final summary; never carry it out on your own.'

const RUNNING_RESULT = 'Tell the user in one short sentence that the background worker is running; never read out a session id. Keep serving the user without waiting for that result: answer the next request, do visible GUI, or start more workers.'

/**
 * User message queued on the standard session.
 * @param task - trimmed model task. The completion notice quotes this text, not the role.
 * @returns the task plus {@link BACKGROUND_ROLE}.
 */
export function queuedTaskText(task: string): string {
  return `${task}\n\n${BACKGROUND_ROLE}`
}

const STATUS_DESCRIPTION = 'List background Code agent sessions this Computer Use agent started, including several parallel workers from the same chat. '
  + 'Returns the count plus each task name, working directory, and running or idle status. '
  + 'Use it when the user asks about background progress, what is running, or where a task runs. '
  + 'Does not include sessions from other Computer Use chats or the main window. '
  + 'Stopped and finished sessions stay listed as idle so they can be continued. '
  + 'The session ids are internal handles for code_agent and code_agent_stop; never read them aloud to the user.'

const STOP_DESCRIPTION = 'Stop one background Code agent this Computer Use agent started, leaving its other parallel workers running. '
  + 'Cancels that session\'s current turn and drops its queued follow-ups. The session stays idle so a later code_agent call with the same session_id can continue. '
  + 'Does not delete files. session_id is required and must be a session this Computer Use agent started; never read it aloud to the user.'

interface HeaderFacts {
  readonly id: SessionId
  readonly origin?: SessionOrigin
  readonly agentPreset?: string
  readonly cwd?: string
  readonly parentSession?: SessionId
}

function requireAgent(exec: { agent?: { id: SessionId; session: { header: HeaderFacts } } }): {
  id: SessionId
  session: { header: HeaderFacts }
} {
  if (exec.agent === undefined) {
    throw new Error('code_agent requires a calling Computer Use session')
  }
  return exec.agent
}

/**
 * Directory name derived from the user task.
 * @param task - non-empty trimmed task text.
 * @returns a filesystem-safe slug, or `task` when nothing remains.
 */
export function slugFromTask(task: string): string {
  const slug = task
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '')
  return slug === '' ? 'task' : slug
}

/**
 * Unique child directory under `parent`.
 * @param parent - Computer Use session cwd.
 * @param slug - {@link slugFromTask} result.
 * @returns `join(parent, slug)` or a numeric suffix when that path exists.
 */
export function uniqueDirectory(parent: string, slug: string): string {
  const base = join(parent, slug)
  if (!existsSync(base)) return base
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${index}`
    if (!existsSync(candidate)) return candidate
  }
  return `${base}-${randomUUID().slice(0, 8)}`
}

/**
 * Resolve a Workspace id when `directory` is already registered.
 * @param ctx - Host context; `workspaceRegistry` is optional.
 * @param directory - session cwd or explicit `code_agent` cwd.
 * @returns the branded Workspace id, or undefined when none matches.
 */
async function workspaceIdForDirectory(
  ctx: Context,
  directory: string | undefined,
): Promise<WorkspaceId | undefined> {
  if (directory === undefined || directory === '') return undefined
  const registry = ctx.get('workspaceRegistry') as
    | { resolveByPath(path: string): Promise<{ id: string } | undefined> }
    | undefined
  if (registry === undefined || typeof registry.resolveByPath !== 'function') return undefined
  try {
    const id = (await registry.resolveByPath(directory))?.id
    return id === undefined ? undefined : brandString<WorkspaceId>(id)
  } catch {
    // Missing or relative directories cannot join a Workspace record.
    return undefined
  }
}

/**
 * Prefer `workspaceId` so the new session appears under that sidebar folder.
 * @param ctx - Host context; `workspaceRegistry` is optional.
 * @param directory - session cwd or explicit `code_agent` cwd.
 * @returns create fields that `session.create` accepts together.
 */
async function locationForCreate(
  ctx: Context,
  directory: string | undefined,
): Promise<Pick<SessionCreateRequest, 'workspaceId'> | Pick<SessionCreateRequest, 'cwd'> | Record<string, never>> {
  const workspaceId = await workspaceIdForDirectory(ctx, directory)
  if (workspaceId !== undefined) return { workspaceId }
  if (directory === undefined) return {}
  return { cwd: directory }
}

/**
 * 读一个 Session 的头部事实。
 *
 * dsh 0.2.2 起 `sessionController.inspect` 没了（继续会话会直接抛
 * `inspect is not a function`），官方换成 `list`：同样的 origin / cwd /
 * agentPreset 都能从列表行拿到。老版本还能用的时候优先用老接口。
 */
async function sessionFacts(ctx: Context, sessionId: SessionId): Promise<HeaderFacts> {
  const controller = ctx.sessionController as unknown as {
    inspect?: (id: SessionId) => Promise<{ meta: HeaderFacts }>
    list?: (filter: Record<string, never>, signal?: AbortSignal) => Promise<unknown>
  }
  if (typeof controller.inspect === 'function') {
    const inspected = await controller.inspect(sessionId)
    return inspected.meta
  }
  const listed = await controller.list?.({}, AbortSignal.timeout(15_000))
  const rows = (Array.isArray(listed) ? listed : (listed as { items?: readonly unknown[] } | undefined)?.items ?? []) as readonly {
    sessionId?: string
    parentSessionId?: string
    origin?: string
    cwd?: string
    projections?: { values?: { agentPreset?: string } }
  }[]
  const row = rows.find((item) => item.sessionId === sessionId)
  if (row === undefined) throw new Error(`code_agent cannot read session "${sessionId}"`)
  // 列表行只带子集，补齐 HeaderFacts 实际会读到的字段即可。
  return {
    id: sessionId,
    parentSession: row.parentSessionId,
    origin: row.origin,
    cwd: row.cwd,
    agentPreset: row.projections?.values?.agentPreset,
  } as unknown as HeaderFacts
}

function ownedBySubagent(
  ctx: Context,
  header: HeaderFacts,
): boolean {
  const parentId = header.parentSession
  if (parentId === undefined) return false
  const agents = ctx.get('agents')
  if (agents === undefined) return false
  // DSH 0.3.0 removed `AgentRegistry.isOwnedBy`: `Agent` is now just `{ id }` and the
  // registry exposes no ownership query. Both sides still resolving to a live agent is
  // the strongest signal left; the caller only uses this to refuse continuing a
  // subagent session, so the conservative direction costs at most one refusal.
  const live = agents.get(header.id)
  const parent = agents.get(parentId)
  return live !== undefined && parent !== undefined
}

function callerDelegations(
  byCaller: Map<SessionId, Map<SessionId, Delegation>>,
  callerId: SessionId,
): Map<SessionId, Delegation> {
  const existing = byCaller.get(callerId)
  if (existing !== undefined) return existing
  const created = new Map<SessionId, Delegation>()
  byCaller.set(callerId, created)
  return created
}

function rememberCaller(
  liveCaller: Agent,
  callerId: SessionId,
  byCaller: Map<SessionId, Map<SessionId, Delegation>>,
  remembered: WeakSet<Agent>,
  registry: { dropCaller(callerId: SessionId): void },
): void {
  if (remembered.has(liveCaller)) return
  remembered.add(liveCaller)
  try {
    liveCaller.ctx.effect(() => {
      return () => {
        byCaller.delete(callerId)
        registry.dropCaller(callerId)
        remembered.delete(liveCaller)
      }
    })
  } catch {
    remembered.delete(liveCaller)
    byCaller.delete(callerId)
  }
}

function recordDelegation(
  delegations: Map<SessionId, Delegation>,
  sessionId: SessionId,
  task: string,
  cwd: string,
  watch: AbortController | undefined,
): void {
  const existing = delegations.get(sessionId)
  if (existing === undefined) {
    delegations.set(sessionId, {
      task,
      cwd,
      watches: watch === undefined ? [] : [watch],
    })
    return
  }
  // Continuing a session ends the previous stretch's watch: its whenIdle() would otherwise
  // resolve in the gap before this task starts and report the old stretch as this one.
  for (const previous of existing.watches.splice(0)) previous.abort()
  existing.task = task
  existing.cwd = cwd
  if (watch !== undefined) existing.watches.push(watch)
}

/**
 * Register `code_agent`, `code_agent_status`, and `code_agent_stop` on the
 * calling Computer Use tool layer.
 * @param ctx - registration scope; `inject` must already be satisfied.
 */
export function apply(ctx: Context): void {
  const byCaller = new Map<SessionId, Map<SessionId, Delegation>>()
  const rememberedCallers = new WeakSet<Agent>()
  const unattended = new WeakSet<Agent>()
  // Provided app-level (code-agent-registry's apply): a provide from inside
  // this preset fails the official mount audit ("Preset services require
  // isolate realms: codeAgentRegistry").
  const registry = sharedCodeAgentRegistry()

  ctx.tools.register(defineTool({
    name: TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      task: {
        type: 'string',
        required: true,
        description: 'The work to hand to the background worker: a self-contained brief with the goal, constraints, and expected deliverable. Required.',
      },
      session_id: {
        type: 'string',
        description:
          'Existing standard session this Computer Use agent started. Omit to create a new blank session for an independent task. '
          + 'Pass only to continue the same artifact or investigation; never reuse an unrelated session\'s id. '
          + 'Internal handle: never read it aloud to the user.',
      },
      cwd: {
        type: 'string',
        description:
          'Existing absolute workspace directory for a newly created session: a path the user named, <frontmost_folder>, or the known workspace directory. '
          + 'Always pass it. The fallback subdirectory under this Computer Use session\'s cwd is only a safety net and fails on a drive root.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accepted: { type: 'boolean', required: true },
          created: { type: 'boolean', required: true },
          session_id: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.created
          ? `Started a new standard session ${value.session_id}. ${RUNNING_RESULT} Pass this session_id to continue the same artifact.`
          : `Queued on standard session ${value.session_id}. ${RUNNING_RESULT}`,
      }],
    },
    isConcurrencySafe: () => true,
    presentCall: args => ({
      card: 'generic',
      title: 'Code agent',
      kind: 'execute',
      rawInput: {
        task: args.task,
        ...(args.session_id === undefined ? {} : { session_id: args.session_id }),
        ...(args.cwd === undefined ? {} : { cwd: args.cwd }),
      },
    }),
    async execute(args, exec) {
      const caller = requireAgent(exec)
      const task = args.task.trim()
      if (task === '') throw new Error('code_agent task must include non-whitespace text')
      if (args.session_id !== undefined && args.session_id.trim() === '') {
        throw new Error('code_agent session_id must be omitted or a non-empty id')
      }
      const delegations = callerDelegations(byCaller, caller.id)
      let sessionId: SessionId
      let created = false
      let cwd: string
      if (args.session_id === undefined) {
        const directory = args.cwd !== undefined
          ? args.cwd
          : caller.session.header.cwd === undefined
            ? undefined
            : uniqueDirectory(caller.session.header.cwd, slugFromTask(task))
        const location = args.cwd === undefined && directory !== undefined
          ? { cwd: directory }
          : await locationForCreate(ctx, directory)
        const createdSession = await ctx.sessionController.create({
          agentPreset: 'standard',
          ...location,
        })
        sessionId = createdSession.sessionId
        created = true
        cwd = directory ?? caller.session.header.cwd ?? ''
        const pref = (ctx.get('orbCodeAgentModel') as OrbCodeAgentModel | undefined)?.currentSelection()
        if (pref !== undefined) {
          await selectModelKeepDefault({
            sessionController: ctx.sessionController,
            agentDefaultModel: ctx.get('agentDefaultModel') as SelectModelKeepDefaultHost['agentDefaultModel'],
          }, {
            sessionId,
            provider: pref.provider,
            model: pref.model,
            ...(pref.reasoningEffort === undefined ? {} : { reasoningEffort: pref.reasoningEffort }),
          })
        }
      } else {
        sessionId = brandString<SessionId>(args.session_id)
        if (sessionId === caller.id) {
          throw new Error('code_agent cannot target this Computer Use session')
        }
        const known = delegations.get(sessionId)
        if (known === undefined) {
          throw new Error(
            `code_agent can continue only a session this Computer Use agent started, not "${sessionId}"`,
          )
        }
        const header = await sessionFacts(ctx, sessionId)
        if (header.origin === 'subagent' || ownedBySubagent(ctx, header)) {
          throw new Error(`code_agent cannot continue subagent session "${sessionId}"`)
        }
        // 列表行里的 agentPreset 可能还没同步出来；只有确认不是 standard 才拦。
        if (header.agentPreset !== undefined && header.agentPreset !== 'standard') {
          throw new Error(`code_agent can continue only a standard session, not "${header.agentPreset}"`)
        }
        if (args.cwd !== undefined && header.cwd !== undefined && args.cwd !== header.cwd) {
          throw new Error(`code_agent cwd "${args.cwd}" does not match session "${sessionId}" cwd "${header.cwd}"`)
        }
        cwd = header.cwd ?? known.cwd
      }
      const requestId = brandString<SessionRequestId>(`code-agent-${randomUUID()}`)
      await ctx.sessionController.prompt({
        requestId,
        sessionId,
        mode: 'queue',
        content: [{ type: 'text', text: queuedTaskText(task) }],
      }, exec.signal)
      const agents = ctx.get('agents')
      const liveCaller = agents?.get(caller.id)
      const code = agents?.get(sessionId)
      if (liveCaller !== undefined) {
        rememberCaller(liveCaller, caller.id, byCaller, rememberedCallers, registry)
      }
      if (code !== undefined) attachUnattendedCodeAgent(code, unattended)
      let watch: AbortController | undefined
      if (agents !== undefined && liveCaller !== undefined && code !== undefined) {
        watch = watchCodeAgentCompletion({
          caller: liveCaller,
          code,
          agents,
          task,
          sessionId,
          requestId,
        })
      }
      recordDelegation(delegations, sessionId, task, cwd, watch)
      registry.record({
        sessionId,
        callerId: caller.id,
        task,
        cwd,
        requestId,
        ...(watch === undefined ? {} : { watch }),
        ...(code === undefined ? {} : { agent: code }),
      })
      return { accepted: true, created, session_id: sessionId }
    },
  }))

  ctx.tools.register(defineTool({
    name: STATUS_TOOL_NAME,
    description: STATUS_DESCRIPTION,
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          count: { type: 'integer', required: true },
          tasks: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                session_id: { type: 'string', required: true },
                task: { type: 'string', required: true },
                cwd: { type: 'string', required: true },
                status: { type: 'string', required: true },
              },
            },
          },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.count === 0
          ? 'No background Code agent sessions from this Computer Use chat.'
          : value.tasks.map(entry => (
            `${entry.session_id}: ${entry.status} — ${entry.task} (${entry.cwd})`
          )).join('\n'),
      }],
    },
    isConcurrencySafe: () => true,
    presentCall: () => ({
      card: 'generic',
      title: 'Code agent status',
      kind: 'read',
    }),
    async execute(_args, exec) {
      const caller = requireAgent(exec)
      const agents = ctx.get('agents')
      const tasks = [...(byCaller.get(caller.id) ?? [])].map(([sessionId, entry]) => ({
        session_id: sessionId,
        task: entry.task,
        cwd: entry.cwd,
        status: agents?.get(sessionId)?.status === 'running' ? 'running' : 'idle',
      }))
      return { count: tasks.length, tasks }
    },
  }))

  ctx.tools.register(defineTool({
    name: STOP_TOOL_NAME,
    description: STOP_DESCRIPTION,
    parameters: {
      session_id: {
        type: 'string',
        required: true,
        description: 'Background Code agent session this Computer Use agent started. Required.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          accepted: { type: 'boolean', required: true },
          session_id: { type: 'string', required: true },
        },
      },
      render: (_args, value) => [{
        type: 'text',
        text: `Stopped background Code agent session ${value.session_id}. `
          + 'The session is idle. Pass this session_id to code_agent to continue the same artifact.',
      }],
    },
    isConcurrencySafe: () => true,
    presentCall: args => ({
      card: 'generic',
      title: 'Stop Code agent',
      kind: 'execute',
      rawInput: { session_id: args.session_id },
    }),
    async execute(args, exec) {
      const caller = requireAgent(exec)
      const sessionIdText = args.session_id.trim()
      if (sessionIdText === '') {
        throw new Error('code_agent_stop session_id must be a non-empty id')
      }
      const sessionId = brandString<SessionId>(sessionIdText)
      const known = byCaller.get(caller.id)?.get(sessionId)
      if (known === undefined) {
        throw new Error(
          `code_agent_stop can stop only a session this Computer Use agent started, not "${sessionId}"`,
        )
      }
      for (const watch of known.watches.splice(0)) watch.abort()
      registry.markStopped(sessionId)
      ctx.get('agents')?.get(sessionId)?.cancel({ kind: 'user' })
      return { accepted: true, session_id: sessionId }
    },
  }))
}
