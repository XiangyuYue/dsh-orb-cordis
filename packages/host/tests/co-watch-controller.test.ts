import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_VOICE_SETTINGS, type VoiceSettings } from '@dsh-orb/voice/settings'
import { CO_WATCH_PROMPT, CoWatchController, parseCoWatchObservation, type CoWatchBridge, type CoWatchScheduler } from '../src/co-watch.ts'
import { createCoWatchTool } from '../src/tool-co-watch.ts'
import { VoiceController, type VoiceLink } from '../src/voice.ts'

function output(text: string, withWatch = true): unknown {
  return {
    records: [{
      type: 'event',
      event: {
        type: 'assistant/message',
        data: {
          message: {
            content: [
              ...(withWatch ? [{ type: 'tool-call', name: 'screen_watch', id: 'watch-1' }] : []),
              { type: 'text', text },
            ],
          },
        },
      },
    }],
  }
}

/** Timer wheel under test control: no waiting, one visible pending handle at a time. */
class ManualScheduler implements CoWatchScheduler {
  private readonly pending = new Map<object, { callback: () => void, delayMs: number }>()
  set(callback: () => void, delayMs: number): unknown {
    const handle = {}
    this.pending.set(handle, { callback, delayMs })
    return handle
  }
  clear(handle: unknown): void {
    if (handle !== undefined) this.pending.delete(handle as object)
  }
  get armed(): boolean { return this.pending.size > 0 }
  get armedCount(): number { return this.pending.size }
  get delayMs(): number | undefined { return this.pending.values().next().value?.delayMs }
  trigger(): boolean {
    const first = this.pending.entries().next().value
    if (first === undefined) return false
    const [handle, timer] = first
    this.pending.delete(handle)
    timer.callback()
    return true
  }
}

async function until(check: () => boolean): Promise<void> {
  for (let index = 0; index < 100; index += 1) {
    if (check()) return
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  throw new Error('condition did not settle')
}

function fixture(options: {
  waits?: unknown[]
  busy?: () => boolean
  limits?: ConstructorParameters<typeof CoWatchController>[0]['limits']
  now?: () => number
} = {}) {
  const waits = [...(options.waits ?? [output('SILENT')])]
  const created: string[] = []
  const prompted: string[] = []
  const cancelled: string[] = []
  const published: string[] = []
  const statuses: string[] = []
  const logs: string[] = []
  const events: string[] = []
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
    isUserBusy: options.busy ?? (() => false),
    publish(text) { published.push(text); return true },
    onStatus(text) { statuses.push(text) },
    log(text) { logs.push(text) },
    onSessionCreated(id) { events.push(`+${id}`) },
    onSessionClosed(id) { events.push(`-${id}`) },
    scheduler,
    limits: options.limits,
    now: options.now ?? (() => 100_000),
  })
  async function cycle(): Promise<void> {
    assert.equal(scheduler.trigger(), true, 'a cycle timer should be armed')
    await controller.whenSettled()
  }
  return { controller, scheduler, created, prompted, cancelled, published, statuses, logs, events, bridge, cycle }
}

describe('co-watch observation parser hardening', () => {
  it('accepts case, punctuation, markdown and quote variants of SILENT', () => {
    for (const raw of ['SILENT', 'SILENT。', 'silENT.', 'SILENT！', '**SILENT**', '「SILENT」', '```\nSILENT\n```', '（SILENT）']) {
      assert.deepEqual(parseCoWatchObservation(output(raw)), { kind: 'silent' }, raw)
    }
  })

  it('accepts SAY prefixes, trims wrappers, and truncates overlong remarks instead of dropping them', () => {
    assert.deepEqual(parseCoWatchObservation(output('SAY: 好耶')), { kind: 'say', text: '好耶' })
    assert.deepEqual(parseCoWatchObservation(output('SAY：好耶')), { kind: 'say', text: '好耶' })
    assert.deepEqual(parseCoWatchObservation(output('【SAY】好耶')), { kind: 'say', text: '好耶' })
    assert.deepEqual(parseCoWatchObservation(output('SAY - 好耶')), { kind: 'say', text: '好耶' })
    assert.deepEqual(parseCoWatchObservation(output('**SAY:** “好耶”')), { kind: 'say', text: '好耶' })
    assert.deepEqual(parseCoWatchObservation(output('SAY: 这  一波\n太帅了')), { kind: 'say', text: '这 一波 太帅了' })
    const long = parseCoWatchObservation(output(`SAY: ${'啊'.repeat(200)}`))
    assert.equal(long.kind, 'say')
    if (long.kind === 'say') assert.equal(long.text.length, 120)
    const medium = parseCoWatchObservation(output(`SAY: ${'哈'.repeat(130)}`))
    assert.equal(medium.kind, 'say')
    if (medium.kind === 'say') assert.equal(medium.text.length, 130)
  })

  it('falls back to one short natural spoken line, but rejects meta talk and malformed markers', () => {
    assert.deepEqual(parseCoWatchObservation(output('这也太刺激了吧，绝了！')), { kind: 'say', text: '这也太刺激了吧，绝了！' })
    assert.deepEqual(parseCoWatchObservation(output('我调用了 screen_watch 工具查看屏幕变化')), { kind: 'invalid' })
    assert.deepEqual(parseCoWatchObservation(output('抱歉，我暂时没看清画面。')), { kind: 'invalid' })
    assert.deepEqual(parseCoWatchObservation(output('作为AI，我无法看到你说的画面')), { kind: 'invalid' })
    assert.deepEqual(parseCoWatchObservation(output('SAY:')), { kind: 'invalid' })
    assert.deepEqual(parseCoWatchObservation(output('SAY')), { kind: 'invalid' })
    assert.deepEqual(parseCoWatchObservation(output('SAY: 好耶', false)), { kind: 'invalid' })
    assert.deepEqual(parseCoWatchObservation(output('这波太帅了', false)), { kind: 'invalid' })
  })

  it('asks the observer for fast eight-second looks with friend-like game/video guidance', () => {
    assert.match(CO_WATCH_PROMPT, /screen_watch\(\{seconds:8, quality:"low"\}\)/)
    assert.match(CO_WATCH_PROMPT, /陪用户看视频或看他玩游戏/)
    assert.match(CO_WATCH_PROMPT, /卡关/)
  })
})

describe('co_watch tool copy and schema', () => {
  it('describes video and game companionship and includes invalid in every status result', async () => {
    const status = { active: true, paused: true, cycles: 2, remarks: 1, remainingMs: 500, invalid: 3 }
    const tool = createCoWatchTool({
      startCoWatch: () => status,
      stopCoWatch: () => ({ ...status, active: false, paused: false }),
      coWatchStatus: () => status,
    }) as unknown as {
      name: string
      description: string
      parameters: { properties: { action: { description: string } } }
      output: { schema: { required: string[] } }
      execute(args: { action?: string }): Promise<Record<string, unknown>>
    }
    assert.match(tool.description, /陪我玩.*陪我打游戏.*不抢鼠标/s)
    assert.match(tool.description, /不在这里 start/)
    assert.match(tool.description, /不用陪了/)
    assert.match(tool.parameters.properties.action.description, /陪看\/陪玩/)
    assert.equal(tool.output.schema.required.includes('invalid'), true)
    const started = await tool.execute({ action: 'start' })
    assert.equal(started.message, '陪看/陪玩已启动，我会安静看着、有意思就随口说两句，不抢鼠标。')
    assert.equal(started.invalid, 3)
    const paused = await tool.execute({ action: 'status' })
    assert.equal(paused.message, '陪看短暂避让中，你忙完会自动继续。')
    assert.equal(paused.invalid, 3)
    assert.equal((await tool.execute({ action: 'stop' })).invalid, 3)
    assert.equal(tool.output.schema.required.includes('message'), true)
  })
})

describe('CoWatchController observability and sessions', () => {
  it('counts invalid replies, logs the first three and every tenth, resets the error streak, and redacts samples', async () => {
    const f = fixture({ waits: [output('我调用了工具但没给出标记 sk-secret1234567890')] })
    f.controller.start()
    for (let index = 1; index <= 3; index += 1) {
      await f.cycle()
      assert.equal(f.controller.status().invalid, index)
      assert.equal(f.logs.length, index)
      assert.equal(f.scheduler.delayMs, 500, 'a parsed-but-invalid round is not a transport error')
    }
    assert.match(f.logs[0] ?? '', /co-watch invalid observation #1 \(no SAY\/SILENT parsed; sample=/)
    assert.equal(f.logs.some(line => line.includes('sk-secret1234567890')), false)
    for (let index = 4; index <= 9; index += 1) {
      await f.cycle()
      assert.equal(f.logs.length, 3, `#${index} is rate-limited`)
    }
    await f.cycle()
    assert.equal(f.controller.status().invalid, 10)
    assert.equal(f.logs.length, 4)
    assert.match(f.logs[3] ?? '', /#10 \(no SAY\/SILENT parsed; sample=/)
    f.controller.stop()
    assert.equal(f.scheduler.armedCount, 0)
  })

  it('pairs created/closed callbacks across creation, rotation, stop and yield/resume', async () => {
    const rotated = fixture({ limits: { maxSessionCycles: 2 } })
    rotated.controller.start()
    await rotated.cycle()
    await rotated.cycle()
    assert.deepEqual(rotated.events, ['+watch-1'])
    await rotated.cycle()
    assert.deepEqual(rotated.events, ['+watch-1', '-watch-1', '+watch-2'])
    assert.deepEqual(rotated.created, ['watch-1', 'watch-2'])
    assert.deepEqual(rotated.cancelled, ['watch-1'])
    rotated.controller.stop()
    assert.deepEqual(rotated.events, ['+watch-1', '-watch-1', '+watch-2', '-watch-2'])
    rotated.controller.stop()
    assert.deepEqual(rotated.events, ['+watch-1', '-watch-1', '+watch-2', '-watch-2'], 'stop is idempotent')
    assert.equal(rotated.scheduler.armedCount, 0)

    const yielded = fixture()
    yielded.controller.start()
    await yielded.cycle()
    assert.deepEqual(yielded.events, ['+watch-1'])
    yielded.controller.yieldForUser()
    assert.deepEqual(yielded.events, ['+watch-1', '-watch-1'])
    assert.equal(yielded.cancelled.includes('watch-1'), true)
    assert.equal(yielded.controller.status().paused, true)
    assert.equal(yielded.scheduler.delayMs, 1000)
    yielded.controller.resume()
    assert.equal(yielded.controller.status().paused, false)
    assert.equal(yielded.scheduler.delayMs, 250)
    await yielded.cycle()
    assert.deepEqual(yielded.events, ['+watch-1', '-watch-1', '+watch-2'])
    yielded.controller.stop()
    assert.deepEqual(yielded.events, ['+watch-1', '-watch-1', '+watch-2', '-watch-2'])
    assert.equal(yielded.scheduler.armedCount, 0)
  })

  it('publishes 125 remarks under the raised defaults (not capped at the old 30)', async () => {
    let now = 100_000
    const f = fixture({ waits: [output('SAY: 好耶')], now: () => now })
    f.controller.start()
    for (let index = 0; index < 125; index += 1) {
      await f.cycle()
      now += 18_000
    }
    assert.equal(f.published.length, 125)
    assert.equal(f.controller.status().remarks, 125)
    assert.equal(f.created.length, 4, 'default rotation is every 32 cycles, not every 8')
    assert.equal(f.prompted.length, 125)
    f.controller.stop()
  })
})

describe('CoWatchController paused self-heal', () => {
  it('does zero model work while paused, then resumes after 2.5s idle and still stops cleanly', async () => {
    let now = 100_000
    const f = fixture({ now: () => now })
    f.controller.start()
    await f.cycle()
    assert.equal(f.prompted.length, 1)
    f.controller.yieldForUser()
    assert.equal(f.controller.status().paused, true)
    assert.equal(f.scheduler.armedCount, 1)
    assert.equal(f.scheduler.delayMs, 1000)

    // First paused tick observes idle and starts the 2.5 s grace clock only.
    assert.equal(f.scheduler.trigger(), true)
    await until(() => true)
    assert.equal(f.controller.status().paused, true)
    assert.equal(f.scheduler.armedCount, 1)
    assert.equal(f.scheduler.delayMs, 1000)
    assert.equal(f.created.length, 1, 'no observer session while paused')
    assert.equal(f.prompted.length, 1, 'no model prompt while paused')

    now += 2_000
    assert.equal(f.scheduler.trigger(), true)
    await until(() => true)
    assert.equal(f.controller.status().paused, true, 'not idle long enough yet')
    assert.equal(f.prompted.length, 1)

    now += 500
    assert.equal(f.scheduler.trigger(), true)
    await until(() => f.controller.status().paused === false)
    assert.equal(f.controller.status().paused, false)
    assert.equal(f.scheduler.delayMs, 250, 'resume arms a real inspection, not another paused tick')
    assert.equal(f.created.length, 1, 'resume itself does not build a session before the timer fires')

    await f.cycle()
    assert.equal(f.created.length, 2)
    assert.equal(f.prompted.length, 2)
    assert.equal(f.controller.status().cycles, 2)

    f.controller.stop()
    assert.equal(f.scheduler.armedCount, 0)
    assert.equal(f.scheduler.trigger(), false)
    assert.equal(f.created.length, 2)
    assert.equal(f.prompted.length, 2)
  })

  it('resets the idle grace clock whenever the user becomes busy again', async () => {
    let now = 100_000
    let busy = false
    const f = fixture({ now: () => now, busy: () => busy })
    f.controller.start()
    await f.cycle()
    f.controller.yieldForUser()
    assert.equal(f.scheduler.trigger(), true)
    assert.equal(f.controller.status().paused, true)
    busy = true
    now += 5_000
    assert.equal(f.scheduler.trigger(), true)
    assert.equal(f.controller.status().paused, true, 'busy user keeps observation paused')
    busy = false
    assert.equal(f.scheduler.trigger(), true)
    await until(() => true)
    assert.equal(f.controller.status().paused, true, 'idle clock restarts after busy')
    now += 2_500
    assert.equal(f.scheduler.trigger(), true)
    await until(() => f.controller.status().paused === false)
    assert.equal(f.controller.status().paused, false)
    f.controller.stop()
    assert.equal(f.scheduler.armedCount, 0)
  })
})

describe('VoiceController speakExternal', () => {
  function settingsWith(): VoiceSettings {
    return {
      ...DEFAULT_VOICE_SETTINGS,
      voiceEnabled: true,
      wakeWords: [...DEFAULT_VOICE_SETTINGS.wakeWords],
      dismissPhrases: [...DEFAULT_VOICE_SETTINGS.dismissPhrases],
    }
  }

  function fakeChild() {
    const sent: Record<string, unknown>[] = []
    let message: ((value: unknown) => void) | undefined
    const link: VoiceLink = {
      send(value) { sent.push(value as Record<string, unknown>) },
      close() {},
      onMessage(handler) { message = handler },
      onExit() {},
    }
    return { sent, link, emit(value: unknown) { message?.(value) } }
  }

  function controllerFor(child: ReturnType<typeof fakeChild>): VoiceController {
    const voice = new VoiceController({
      settings: settingsWith,
      presence: () => ({ wake: true, asr: true, tts: true }),
      now: () => 0,
      clock: () => 0,
      send() {},
      open: () => child.link,
    })
    voice.start()
    return voice
  }

  it('sends one speak to the child, ignores blank text, and clears an idle stale mute', () => {
    const child = fakeChild()
    const voice = controllerFor(child)
    assert.equal(voice.speakExternal('   '), false)
    voice.prepareNewTurn()
    assert.equal(voice.speakExternal('  好耶，这波太帅了！  '), true)
    const speaks = child.sent.filter(item => item.type === 'speak' && item.text === '好耶，这波太帅了！')
    assert.equal(speaks.length, 1)
    assert.equal(speaks[0]?.text, '好耶，这波太帅了！')
    voice.close()
  })

  it('does not steal a running muted turn, and keeps normal assistant deltas intact around a remark', async () => {
    const mutedChild = fakeChild()
    const mutedVoice = controllerFor(mutedChild)
    mutedVoice.beginTurn()
    mutedVoice.prepareNewTurn()
    assert.equal(mutedVoice.speakExternal('这句不该强抢当前回合！'), false)
    assert.equal(mutedChild.sent.some(item => item.type === 'speak' && item.text === '这句不该强抢当前回合！'), false)
    mutedVoice.close()

    const child = fakeChild()
    const voice = controllerFor(child)
    voice.noteAssistant('b:1:0:0', '正常')
    assert.equal(child.sent.some(item => item.type === 'speak'), false)
    assert.equal(voice.speakExternal('好耶！'), true)
    // The bubble path is block(silent:true) in orb and does not call noteAssistant; only this call speaks.
    voice.noteAssistant('b:1:0:0', '正常回答。')
    voice.endTurn()
    const external = child.sent.find(item => item.type === 'speak' && item.text === '好耶！')
    assert.ok(external)
    assert.equal(child.sent.filter(item => item.type === 'speak' && item.text === '好耶！').length, 1)
    child.emit({ type: 'playback', id: external.id, phase: 'end' })
    await until(() => child.sent.some(item => item.type === 'speak' && item.text === '回答。'))
    const spoken = child.sent.filter(item => item.type === 'speak').map(item => String(item.text))
    assert.deepEqual(spoken, ['好耶！', '回答。'], 'the remark is spoken once and the normal block resumes without replay')
    voice.close()
  })
})
