import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  OrbRuntime,
  SESSION_NOISE_SOURCE_KINDS,
  isSessionNoiseMessage,
  sessionIdOfPreStep,
  type OrbContext,
} from '../src/orb.ts'
import { ProfileStore } from '../src/preferences.ts'

const home = mkdtempSync(join(tmpdir(), 'orb-noise-filter-'))
process.env.DSH_HOME = home
const runtimes: OrbRuntime[] = []
after(() => {
  for (const runtime of runtimes) runtime.halt()
  rmSync(home, { recursive: true, force: true })
})

type PreStep = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

interface Internals {
  sessionId: string | undefined
  observerSessionIds: Set<string>
  installSessionNoiseGuard(): void
}

function boot() {
  const profile = mkdtempSync(join(home, 'profile-'))
  const store = new ProfileStore(profile)
  let handler: PreStep | undefined
  let registrations = 0
  let disposals = 0
  let globalOption: boolean | undefined
  const ctx = {
    webServer: { port: 9, register: () => () => {} },
    connection: {},
    workspaceController: { async create() { return { workspace: { workspaceId: 'ws-noise' } } } },
    sessionController: {
      async create() { return { sessionId: 'session-unused' } },
      async resolveAgent() { return { error: { code: 'not-found' } } },
      async prompt() { return { accepted: true as const } },
      async list() { return { items: [] } },
      async selectModel() { return undefined },
      async cancel() { return undefined },
    },
    sessions: { get() { return undefined } },
    effect() {},
    get() { return undefined },
    provide() {},
    on(name: string, listener: (...args: never[]) => unknown, options?: { global?: boolean }) {
      if (name === 'agent/pre-step') {
        handler = listener as unknown as PreStep
        globalOption = options?.global
        registrations += 1
        return () => { disposals += 1 }
      }
      return () => {}
    },
  }
  const runtime = new OrbRuntime(ctx as unknown as OrbContext, store, { startMonitor: () => undefined })
  runtimes.push(runtime)
  return {
    runtime,
    internals: runtime as unknown as Internals,
    handler: () => handler,
    registrations: () => registrations,
    disposals: () => disposals,
    globalOption: () => globalOption,
  }
}

const noise = (kind: string) => ({ role: 'user', source: { kind }, content: [{ type: 'text', text: `[${kind}] reminder` }] })
const userMessage = { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '帮我看看这个' }] }
const assistantContext = { role: 'assistant', content: [{ type: 'text', text: '好的' }] }
const NOISE_KINDS = [
  'progress-updates-nudge',
  'runtime-meter',
  'deepseek-v41-flash-anchor',
  'deepseek-v41-flash-runaway',
  'repeat-tool-reminder',
  'kimi-repeat-breaker',
]

describe('agent/pre-step session noise guard', () => {
  it('registers one global middleware and exposes the known noisy source kinds', () => {
    const h = boot()
    assert.equal(h.registrations(), 1)
    assert.equal(h.globalOption(), true)
    assert.equal(typeof h.handler(), 'function')
    for (const kind of NOISE_KINDS) assert.equal(SESSION_NOISE_SOURCE_KINDS.has(kind), true, kind)
    assert.equal(isSessionNoiseMessage(userMessage), false)
    assert.equal(isSessionNoiseMessage(assistantContext), false)
    assert.equal(isSessionNoiseMessage(null), false)
    assert.equal(isSessionNoiseMessage({ source: { kind: 'notice' } }), false)
  })

  it('filters the ball session only, keeping real user and assistant context', async () => {
    const h = boot()
    h.internals.sessionId = 'session-ball'
    const decision = { kind: 'enter', messages: [...NOISE_KINDS.map(noise), userMessage, assistantContext] }
    const next = async () => decision
    const result = await h.handler()!({ agent: { session: { id: 'session-ball' } } }, next)
    assert.notEqual(result, decision)
    const record = result as { kind: string; messages: unknown[] }
    assert.equal(record.kind, 'enter')
    assert.deepEqual(record.messages, [userMessage, assistantContext])
    assert.equal(decision.messages.length, NOISE_KINDS.length + 2, 'original decision is not mutated')
  })

  it('never touches ordinary main-window or code_agent subagent sessions', async () => {
    const h = boot()
    h.internals.sessionId = 'session-ball'
    for (const id of ['session-main-window', 'session-code-agent-sub']) {
      const decision = { kind: 'enter', messages: [...NOISE_KINDS.map(noise), userMessage] }
      const result = await h.handler()!({ agent: { session: { id } } }, async () => decision)
      assert.equal(result, decision, `passthrough reference for ${id}`)
      assert.equal((result as { messages: unknown[] }).messages.length, NOISE_KINDS.length + 1)
    }
    const viaTopLevel = { kind: 'enter', messages: [noise('runtime-meter')] }
    assert.equal(await h.handler()!({ sessionId: 'session-other' }, async () => viaTopLevel), viaTopLevel)
  })

  it('also filters co-watch observer sessions registered by the controller callbacks', async () => {
    const h = boot()
    h.internals.sessionId = 'session-ball'
    h.internals.observerSessionIds.add('session-observer-1')
    const decision = { kind: 'enter', messages: [...NOISE_KINDS.map(noise), userMessage] }
    const result = await h.handler()!({ agent: { session: { id: 'session-observer-1' } } }, async () => decision)
    assert.deepEqual((result as { messages: unknown[] }).messages, [userMessage])
    h.internals.observerSessionIds.delete('session-observer-1')
    const afterClose = { kind: 'enter', messages: [...NOISE_KINDS.map(noise), userMessage] }
    assert.equal(await h.handler()!({ agent: { session: { id: 'session-observer-1' } } }, async () => afterClose), afterClose)
  })

  it('passes through untouched when nothing is filtered, the decision is not enter, or the payload is malformed', async () => {
    const h = boot()
    h.internals.sessionId = 'session-ball'
    const clean = { kind: 'enter', messages: [userMessage, assistantContext] }
    assert.equal(await h.handler()!({ sessionId: 'session-ball' }, async () => clean), clean)
    const skipped = { kind: 'skip', messages: [noise('runtime-meter')] }
    assert.equal(await h.handler()!({ sessionId: 'session-ball' }, async () => skipped), skipped)
    const oddMessages = { kind: 'enter', messages: 'not-an-array' }
    assert.equal(await h.handler()!({ sessionId: 'session-ball' }, async () => oddMessages), oddMessages)
    const noisy = { kind: 'enter', messages: [noise('runtime-meter')] }
    assert.equal(await h.handler()!(null, async () => noisy), noisy)
    assert.equal(await h.handler()!({ agent: {} }, async () => noisy), noisy)
  })

  it('propagates next() failures untouched instead of blocking or swallowing the turn', async () => {
    const h = boot()
    h.internals.sessionId = 'session-ball'
    const boom = new Error('downstream pre-step failed')
    await assert.rejects(
      h.handler()!({ sessionId: 'session-ball' }, async () => { throw boom }),
      (error: unknown) => error === boom,
    )
  })

  it('resolves the session id from all supported payload shapes', () => {
    assert.equal(sessionIdOfPreStep({ sessionId: 'session-a' }), 'session-a')
    assert.equal(sessionIdOfPreStep({ agent: { session: { id: 'session-b' } } }), 'session-b')
    assert.equal(sessionIdOfPreStep({ agent: { id: 'session-c' } }), 'session-c')
    assert.equal(sessionIdOfPreStep({ session: { id: 'session-d' } }), 'session-d')
    assert.equal(sessionIdOfPreStep({ agent: { session: { id: 42 } } }), undefined)
    assert.equal(sessionIdOfPreStep(undefined), undefined)
    assert.equal(sessionIdOfPreStep('session-string'), undefined)
  })

  it('installs idempotently, disposes on halt, and can be re-armed afterwards', () => {
    const h = boot()
    assert.equal(h.registrations(), 1)
    h.internals.installSessionNoiseGuard()
    h.internals.installSessionNoiseGuard()
    assert.equal(h.registrations(), 1, 'already installed: no duplicate middleware')
    h.runtime.halt()
    assert.equal(h.disposals(), 1)
    h.runtime.halt()
    assert.equal(h.disposals(), 1, 'second halt does not double-dispose')
    h.internals.installSessionNoiseGuard()
    assert.equal(h.registrations(), 2, 'a later lifecycle can register again')
    h.runtime.halt()
    assert.equal(h.disposals(), 2)
  })
})
