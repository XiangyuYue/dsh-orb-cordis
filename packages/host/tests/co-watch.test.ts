import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { CoWatchController, parseCoWatchObservation, restrictCoWatchAgentTools, type CoWatchBridge, type CoWatchScheduler } from '../src/co-watch.ts'

function output(text: string, withWatch = true): unknown {
  return {
    records: [
      {
        type: 'event',
        event: {
          type: 'assistant/message',
          data: {
            message: {
              content: [
                ...withWatch ? [{ type: 'tool-call', name: 'screen_watch', id: 'watch-1' }] : [],
                { type: 'text', text },
              ],
            },
          },
        },
      },
    ],
  }
}

class ManualScheduler implements CoWatchScheduler {
  private next: (() => void) | undefined
  set(callback: () => void): unknown {
    this.next = callback
    return callback
  }
  clear(handle: unknown): void {
    if (this.next === handle) this.next = undefined
  }
  get armed(): boolean { return this.next !== undefined }
  trigger(): void {
    const callback = this.next
    this.next = undefined
    callback?.()
  }
}

interface DeferredWait {
  promise: Promise<unknown>
  resolve(value: unknown): void
}

function deferred(): DeferredWait {
  let resolve!: (value: unknown) => void
  const promise = new Promise<unknown>((done) => { resolve = done })
  return { promise, resolve }
}

async function until(check: () => boolean): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 0))
  }
  throw new Error('condition did not settle')
}

function fixture(overrides: {
  waits?: unknown[]
  busy?: () => boolean
  limits?: ConstructorParameters<typeof CoWatchController>[0]['limits']
} = {}) {
  const waits = [...overrides.waits ?? [output('SILENT')]]
  const created: string[] = []
  const prompted: string[] = []
  const cancelled: string[] = []
  const published: string[] = []
  const statuses: string[] = []
  const scheduler = new ManualScheduler()
  let serial = 0
  const bridge: CoWatchBridge = {
    async create(preset) {
      assert.equal(preset, 'co-watch')
      serial += 1
      const id = `watch-${serial}`
      created.push(id)
      return id
    },
    async cursor() { return 0 },
    async prompt(sessionId) { prompted.push(sessionId) },
    async wait() { return waits.length > 1 ? waits.shift() : waits[0] },
    async cancel(sessionId) { cancelled.push(sessionId) },
  }
  const controller = new CoWatchController({
    bridge,
    isUserBusy: overrides.busy ?? (() => false),
    publish(text) { published.push(text); return true },
    onStatus(text) { statuses.push(text) },
    scheduler,
    limits: overrides.limits,
    now: () => 100_000,
  })
  return { controller, scheduler, created, prompted, cancelled, published, statuses, bridge }
}

describe('co-watch observation parser', () => {
  it('requires a real screen_watch call, tolerates presentation wrappers, and truncates long SAY', () => {
    assert.deepEqual(parseCoWatchObservation(output('SAY: 这一幕有点意思')), { kind: 'say', text: '这一幕有点意思' })
    assert.deepEqual(parseCoWatchObservation(output('SILENT')), { kind: 'silent' })
    assert.deepEqual(parseCoWatchObservation(output('SAY: 没有看屏', false)), { kind: 'invalid' })
    // A short plain spoken line without the marker is accepted when the watch happened.
    assert.deepEqual(parseCoWatchObservation(output('普通回复')), { kind: 'say', text: '普通回复' })
    // Presentation noise around SILENT must not cost a whole inspection.
    for (const variant of ['**SILENT**', '"silent."', '「SILENT」', '\u0060\u0060\u0060\nSILENT\n\u0060\u0060\u0060']) {
      assert.deepEqual(parseCoWatchObservation(output(variant)), { kind: 'silent' })
    }
    // SAY is unwrapped and an overlong line is truncated instead of discarded.
    const long = '哈'.repeat(160)
    const parsed = parseCoWatchObservation(output('**SAY:** ' + long))
    assert.equal(parsed.kind, 'say')
    assert.ok(parsed.kind === 'say' && parsed.text.length > 0 && parsed.text.length <= 140)
    // A malformed marker or prose longer than a remark is invalid.
    assert.deepEqual(parseCoWatchObservation(output('SAY:')), { kind: 'invalid' })
    assert.deepEqual(parseCoWatchObservation(output('这是一段超过四十五个字的普通描述'.repeat(3))), { kind: 'invalid' })
  })
})

describe('co-watch agent tool restriction', () => {
  it('fails closed without a usable catalog and leaves only screen_watch otherwise', () => {
    assert.throws(() => restrictCoWatchAgentTools({}), /工具表/)
    let allowed: string[] | undefined
    const agent = {
      ctx: {
        tools: {
          getAll: () => [{ name: 'screen_watch' }, { name: 'click' }, { name: 'web_search' }],
          restrict: (filter: { allow?: string[] }) => { allowed = filter.allow },
        },
      },
    }
    restrictCoWatchAgentTools(agent)
    assert.deepEqual(allowed, ['screen_watch'])
  })
})

describe('CoWatchController', () => {
  it('owns the next cycle after silence and waits while the user is busy', async () => {
    let busy = true
    const f = fixture({ busy: () => busy })
    f.controller.start()
    f.scheduler.trigger()
    await f.controller.whenSettled()
    assert.equal(f.created.length, 0)
    assert.equal(f.scheduler.armed, true)
    busy = false
    f.scheduler.trigger()
    await f.controller.whenSettled()
    assert.deepEqual(f.created, ['watch-1'])
    assert.equal(f.published.length, 0)
    assert.equal(f.controller.status().cycles, 1)
    f.scheduler.trigger()
    await f.controller.whenSettled()
    assert.equal(f.controller.status().cycles, 2)
    assert.equal(f.prompted.length, 2)
    f.controller.stop()
  })

  it('publishes only a backed SAY remark and applies the remark cooldown', async () => {
    let now = 100_000
    const f = fixture({ waits: [output('SAY: 第一句'), output('SAY: 第二句'), output('SAY: 第三句')] })
    // Replace the fixed clock for this cooldown check.
    const scheduler = f.scheduler
    const controller = new CoWatchController({
      bridge: f.bridge,
      isUserBusy: () => false,
      publish(text) { f.published.push(text); return true },
      scheduler,
      now: () => now,
      limits: { remarkCooldownMs: 15_000 },
    })
    controller.start()
    scheduler.trigger()
    await controller.whenSettled()
    scheduler.trigger()
    await controller.whenSettled()
    assert.deepEqual(f.published, ['第一句'])
    now += 16_000
    scheduler.trigger()
    await controller.whenSettled()
    assert.deepEqual(f.published, ['第一句', '第三句'])
    controller.stop()
  })

  it('cancels observation for a user interruption and drops its late remark', async () => {
    const wait = deferred()
    const f = fixture()
    const base = f.bridge.wait
    f.bridge.wait = async () => await wait.promise
    f.controller.start()
    f.scheduler.trigger()
    await until(() => f.prompted.length === 1)
    f.controller.yieldForUser()
    assert.deepEqual(f.cancelled, ['watch-1'])
    wait.resolve(output('SAY: 迟到的旁白'))
    await f.controller.whenSettled()
    assert.deepEqual(f.published, [])
    assert.equal(f.controller.status().paused, true)
    // Keep the original fake available for the resumed fresh session.
    f.bridge.wait = base
    f.controller.resume()
    f.scheduler.trigger()
    await f.controller.whenSettled()
    assert.deepEqual(f.created, ['watch-1', 'watch-2'])
    f.controller.stop()
  })

  it('stops even when no main Orb turn is running', async () => {
    const f = fixture()
    f.controller.start()
    f.scheduler.trigger()
    await f.controller.whenSettled()
    f.controller.stop()
    assert.deepEqual(f.cancelled, ['watch-1'])
    assert.equal(f.controller.status().active, false)
    assert.equal(f.scheduler.armed, false)
  })

  it('rotates observer sessions to bound their image history', async () => {
    const f = fixture({ limits: { maxSessionCycles: 1 } })
    f.controller.start()
    f.scheduler.trigger()
    await f.controller.whenSettled()
    f.scheduler.trigger()
    await f.controller.whenSettled()
    assert.deepEqual(f.created, ['watch-1', 'watch-2'])
    f.controller.stop()
  })

  it('cancels a timed-out observer instead of queueing behind its running turn', async () => {
    const f = fixture({ waits: [{ reason: 'timeout', state: { running: true }, records: [] }, output('SILENT')] })
    f.controller.start()
    f.scheduler.trigger()
    await f.controller.whenSettled()
    assert.deepEqual(f.cancelled, ['watch-1'])
    f.scheduler.trigger()
    await f.controller.whenSettled()
    assert.deepEqual(f.created, ['watch-1', 'watch-2'])
    assert.deepEqual(f.prompted, ['watch-1', 'watch-2'])
    f.controller.stop()
  })

  it('ends at the explicit cycle budget instead of watching forever', async () => {
    const f = fixture({ limits: { maxCycles: 1 } })
    f.controller.start()
    f.scheduler.trigger()
    await f.controller.whenSettled()
    f.scheduler.trigger()
    await f.controller.whenSettled()
    assert.equal(f.created.length, 1)
    assert.equal(f.controller.status().active, false)
    assert.equal(f.statuses.length, 1)
    assert.match(f.statuses[0] ?? '', /预算/)
  })
})
