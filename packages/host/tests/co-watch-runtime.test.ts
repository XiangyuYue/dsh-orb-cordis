import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { OrbRuntime, type OrbContext } from '../src/orb.ts'
import { ProfileStore } from '../src/preferences.ts'

const roots: string[] = []
const runtimes: OrbRuntime[] = []
after(() => {
  for (const runtime of runtimes) runtime.halt()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

async function until(check: () => boolean): Promise<void> {
  for (let index = 0; index < 200; index += 1) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  throw new Error('co-watch bridge did not settle')
}

describe('OrbRuntime co-watch bridge', () => {
  it('restricts the observer and publishes only its approved remark', async () => {
    const profile = mkdtempSync(join(tmpdir(), 'orb-co-watch-runtime-'))
    roots.push(profile)
    const store = new ProfileStore(profile)
    const prompted: string[] = []
    const cancelled: string[] = []
    let allowed: string[] | undefined
    const observerAgent = {
      ctx: {
        tools: {
          getAll: () => [{ name: 'screen_watch' }, { name: 'click' }, { name: 'web_search' }],
          restrict: (filter: { allow?: string[] }) => { allowed = filter.allow },
        },
      },
    }
    const ctx = {
      webServer: { port: 9, register: () => () => {} },
      connection: {},
      workspaceController: { async create() { return { workspace: { workspaceId: 'ws-orb' } } } },
      sessionController: {
        async create() { return { sessionId: 'watch-session' } },
        async resolveAgent() { return { agent: observerAgent } },
        async state() { return { cursor: 0 } },
        async prompt(request: { content: { text?: string }[] }) {
          prompted.push(request.content[0]?.text ?? '')
          return { accepted: true as const }
        },
        async wait() {
          return {
            reason: 'idle',
            state: { running: false },
            output: {
              records: [{
                type: 'event',
                event: {
                  type: 'assistant/message',
                  data: {
                    message: {
                      content: [
                        { type: 'tool-call', name: 'screen_watch', id: 'call-watch' },
                        { type: 'text', text: 'SAY: 刚才那个反转挺突然。' },
                      ],
                    },
                  },
                },
              }],
            },
          }
        },
        async cancel(request: { sessionId: string }) { cancelled.push(request.sessionId) },
        async list() { return { items: [] } },
        async selectModel() { return undefined },
      },
      sessions: { get: () => undefined },
      effect() {},
      get: () => undefined,
      provide() {},
      on: () => () => {},
    }
    const runtime = new OrbRuntime(ctx as unknown as OrbContext, store, { startMonitor: () => undefined })
    runtimes.push(runtime)
    assert.equal(runtime.startCoWatch().active, true)
    await until(() => {
      const snapshot = (runtime as unknown as { mobileSnapshot(): { messages: { kind: string, text: string }[] } }).mobileSnapshot()
      return snapshot.messages.some(message => message.kind === 'assistant' && message.text.includes('反转'))
    })
    const snapshot = (runtime as unknown as { mobileSnapshot(): { messages: { kind: string, text: string }[] } }).mobileSnapshot()
    assert.deepEqual(allowed, ['screen_watch'])
    assert.equal(prompted.length, 1)
    assert.match(prompted[0] ?? '', /宿主发起的下一次陪看观察/)
    assert.equal(snapshot.messages.some(message => message.text.includes('SAY:')), false)
    assert.equal(snapshot.messages.some(message => message.text.includes('screen_watch')), false)
    assert.equal(runtime.stopCoWatch().active, false)
    await until(() => cancelled.includes('watch-session'))
  })
})
