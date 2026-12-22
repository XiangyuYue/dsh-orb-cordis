import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_VOICE_SETTINGS, type VoiceSettings } from '@dsh-orb/voice/settings'
import { playbackDeadlineMs, VoiceController, type VoiceLink, type VoicePageMessage } from '../src/voice.ts'

function settingsWith(patch: Partial<VoiceSettings> = {}): VoiceSettings {
  return {
    ...DEFAULT_VOICE_SETTINGS,
    voiceEnabled: true,
    wakeWords: [...DEFAULT_VOICE_SETTINGS.wakeWords],
    dismissPhrases: [...DEFAULT_VOICE_SETTINGS.dismissPhrases],
    ...patch,
  }
}

const presence = () => ({ wake: true, asr: true, tts: true })
const flush = () => new Promise<void>((resolve) => setImmediate(resolve))

interface FakeChild {
  sent: Record<string, unknown>[]
  link: VoiceLink
  readonly closed: boolean
  emit(value: unknown): void
  die(): void
}

function fakeChild(): FakeChild {
  const sent: Record<string, unknown>[] = []
  let message: ((value: unknown) => void) | undefined
  const exits = new Set<() => void>()
  let closed = false
  const link: VoiceLink = {
    send(value) { sent.push(value as Record<string, unknown>) },
    close() { closed = true },
    onMessage(handler) { message = handler },
    onExit(handler) { exits.add(handler) },
  }
  return {
    sent,
    link,
    get closed() { return closed },
    emit(value) { message?.(value) },
    die() { for (const exit of exits) exit() },
  }
}

/** Capture console.warn lines without letting them pollute the test output. */
function captureWarnings(): { lines: string[], restore(): void } {
  const lines: string[] = []
  const original = console.warn
  console.warn = (...args: unknown[]) => { lines.push(args.map(String).join(' ')) }
  return { lines, restore() { console.warn = original } }
}

describe('host playback watchdog', () => {
  it('releases a playing item whose child never sends playback end, drains the next, and ignores the late end', async () => {
    const child = fakeChild()
    let clock = 0
    const voice = new VoiceController({
      settings: () => settingsWith(),
      presence,
      now: () => 0,
      clock: () => clock,
      send() {},
      open: () => child.link,
    })
    voice.start()
    child.emit({ type: 'mic', open: true, aec: true })
    voice.beginTurn()
    voice.noteAssistant('b:1:0:0', '第一句话。')
    const first = child.sent.find((item) => item.type === 'speak' && item.text === '第一句话。')
    assert.ok(first)
    assert.equal(voice.speechBusy(), true)
    // The next sentence is held while the first is stuck on the speaker.
    voice.noteAssistant('b:1:1:0', '第二句话。')
    voice.endTurn()
    assert.equal(child.sent.some((item) => item.type === 'speak' && item.text === '第二句话。'), false)

    // 第一句话。 = 5 chars -> 45 s floor. One millisecond before the deadline nothing happens.
    clock = playbackDeadlineMs(5) - 1
    voice.poll()
    assert.equal(child.sent.some((item) => item.type === 'stop-speak' && item.id === first.id), false)
    assert.equal(voice.snapshot().queued.includes('第一句话。'), true)
    assert.equal(voice.speechBusy(), true)

    clock = playbackDeadlineMs(5) + 1
    const warnings = captureWarnings()
    try {
      voice.poll()
    } finally {
      warnings.restore()
    }
    // The stuck item was stopped by id, released from the queue, and the closing line drained.
    assert.equal(child.sent.some((item) => item.type === 'stop-speak' && item.id === first.id), true)
    assert.equal(voice.snapshot().queued.includes('第一句话。'), false)
    const second = child.sent.find((item) => item.type === 'speak' && item.text === '第二句话。')
    assert.ok(second, 'the next queued sentence should start after the watchdog releases playback')
    assert.notEqual(second.id, first.id)
    assert.equal(voice.snapshot().queued.includes('第二句话。'), true)
    assert.equal(warnings.lines.some((line) => line.includes('playback stuck') && line.includes(String(first.id))), true)
    assert.equal(warnings.lines.some((line) => line.includes('第一句话')), false, 'diagnostics must not log the spoken text')

    // A late, real playback end for the old id must not clear the new playing item.
    child.emit({ type: 'playback', id: first.id, phase: 'end' })
    await flush()
    assert.equal(voice.snapshot().queued.includes('第二句话。'), true)
    assert.equal(voice.speechBusy(), true)

    // The second sentence has its own full deadline measured from when it started playing.
    clock += playbackDeadlineMs('第二句话。'.length) - 1
    voice.poll()
    assert.equal(voice.snapshot().queued.includes('第二句话。'), true)
    clock += 2
    voice.poll()
    assert.equal(voice.snapshot().queued.includes('第二句话。'), false)
    assert.equal(voice.speechBusy(), false, 'releasing the last stuck line must clear bodyBusy')
    voice.close()
  })

  it('scales the playback deadline with text length between a floor and a ceiling', () => {
    assert.equal(playbackDeadlineMs(0), 45_000)
    assert.equal(playbackDeadlineMs(8), 45_000)
    assert.equal(playbackDeadlineMs(60), 67_000)
    assert.equal(playbackDeadlineMs(500), 180_000)
    assert.equal(playbackDeadlineMs(10_000), 180_000)
  })

  it('gives a long closing line its longer deadline instead of the short-line floor', () => {
    const child = fakeChild()
    let clock = 0
    const voice = new VoiceController({
      settings: () => settingsWith(),
      presence,
      now: () => 0,
      clock: () => clock,
      send() {},
      open: () => child.link,
    })
    voice.start()
    child.emit({ type: 'mic', open: true, aec: true })
    voice.beginTurn()
    const long = '这是一段很长的收尾播报文本用来确认播放看门狗不会在短句上限处就把长句清掉并且会按长度给足时间。'
    voice.noteAssistant('b:2:0:0', long)
    const spoken = child.sent.find((item) => item.type === 'speak' && item.text === long)
    assert.ok(spoken)
    // 45 s (short-line floor) has passed; this 44-char line is still within its own deadline.
    clock = 46_000
    voice.poll()
    assert.equal(voice.snapshot().queued.includes(long), true)
    clock = playbackDeadlineMs(long.length) + 1
    voice.poll()
    assert.equal(voice.snapshot().queued.includes(long), false)
    assert.equal(child.sent.some((item) => item.type === 'stop-speak' && item.id === spoken.id), true)
    voice.close()
  })
})

describe('host microphone self-heal ladder', () => {
  it('re-requests listen after 5 s closed, restarts the child after 3 attempts, respects cooldown, and keeps pinned', () => {
    const children = [fakeChild(), fakeChild(), fakeChild(), fakeChild()]
    let opened = 0
    let clock = 0
    const page: VoicePageMessage[] = []
    const voice = new VoiceController({
      settings: () => settingsWith({ micEnabled: true }),
      presence,
      now: () => 0,
      clock: () => clock,
      send: (message) => { page.push(message) },
      open: () => {
        const next = children[opened]
        opened += 1
        return next?.link
      },
    })
    const listens = (child: FakeChild) => child.sent.filter((item) => item.type === 'listen')
    voice.start()
    assert.equal(opened, 1)
    assert.equal(listens(children[0]!).length, 1)
    children[0]!.emit({ type: 'mic', open: false })
    voice.setPinned(true)
    assert.equal(listens(children[0]!).length, 1, 'a repeated closed mic must not spam listen')
    // First poll starts the continuous-closed timer.
    clock = 0
    voice.poll()

    const warnings = captureWarnings()
    try {
      clock = 4_999
      voice.poll()
      assert.equal(listens(children[0]!).length, 1)
      clock = 5_000
      voice.poll()
      assert.equal(listens(children[0]!).length, 2, 'first forced listen at 5 s')
      assert.equal(listens(children[0]!).at(-1)?.device, true)
      assert.equal(warnings.lines.some((line) => line.includes('microphone closed while listening is wanted') && line.includes('attempt 1/3')), true)

      clock = 10_000
      voice.poll()
      assert.equal(listens(children[0]!).length, 3, 'second forced listen at 10 s')
      clock = 15_000
      voice.poll()
      assert.equal(listens(children[0]!).length, 4, 'third forced listen at 15 s')
      assert.equal(opened, 1, 'no restart before the third forced listen has had its window')

      clock = 20_000
      voice.poll()
    } finally {
      warnings.restore()
    }
    // Escalation: old link closed, fresh lifecycle opened, new link configured and told to listen.
    assert.equal(opened, 2)
    assert.equal(children[0]!.closed, true)
    assert.equal(children[1]!.sent.some((item) => item.type === 'configure'), true)
    assert.equal(listens(children[1]!).at(-1)?.device, true)
    assert.equal(voice.snapshot().pinned, true, 'user pin must survive the self-heal restart')
    // New lifecycle: its own poll initializes the closed-mic timer.
    voice.poll()

    // Attempts again at +5 s, +10 s, +15 s on the new link, still inside the 45 s restart cooldown.
    for (const at of [25_000, 30_000, 35_000]) {
      clock = at
      voice.poll()
    }
    const listensAfterAttempts = listens(children[1]!).length
    clock = 40_000
    voice.poll()
    assert.equal(opened, 2, 'cooldown must not fork another child')
    assert.equal(listens(children[1]!).length, listensAfterAttempts + 1, 'cooldown keeps slow forced listen')
    assert.equal(children[1]!.closed, false)

    clock = 64_999
    voice.poll()
    assert.equal(opened, 2, 'still cooling down just before 45 s after the restart')
    clock = 65_001
    voice.poll()
    assert.equal(opened, 3, 'after the cooldown a persistently closed mic restarts again')
    assert.equal(children[1]!.closed, true)

    // A healthy microphone on the new link restores the pinned command column.
    children[2]!.emit({ type: 'mic', open: true, aec: true })
    assert.equal(voice.listenMode(), 'command')
    voice.close()
  })

  it('never starts a helper or opens the mic when mic is disabled', () => {
    const children = [fakeChild(), fakeChild()]
    let opened = 0
    let clock = 0
    const page: VoicePageMessage[] = []
    const voice = new VoiceController({
      settings: () => settingsWith({ micEnabled: false }),
      presence,
      now: () => 0,
      clock: () => clock,
      send: (message) => { page.push(message) },
      open: () => {
        const next = children[opened]
        opened += 1
        return next?.link
      },
    })
    voice.start()
    assert.equal(opened, 1, 'start still owns the TTS child')
    const initialSends = children[0]!.sent.length
    children[0]!.emit({ type: 'mic', open: false })
    const warnings = captureWarnings()
    try {
      for (const at of [0, 5_000, 10_000, 15_000, 20_000, 65_000, 200_000]) {
        clock = at
        voice.poll()
      }
    } finally {
      warnings.restore()
    }
    assert.equal(opened, 1, 'a disabled mic must never trigger a self-heal restart')
    assert.equal(children[0]!.closed, false)
    assert.equal(children[0]!.sent.slice(initialSends).some((item) => item.type === 'listen' && item.device === true), false)
    assert.equal(voice.listenMode(), 'off')

    // Turning the mic on manually clears an expired stopping latch immediately.
    const voice2 = new VoiceController({
      settings: () => settingsWith({ micEnabled: false }),
      presence,
      now: () => 0,
      clock: () => clock,
      send() {},
      open: () => fakeChild().link,
    })
    voice2.start()
    voice2.setMicEnabled(true)
    assert.equal(voice2.micEnabled(), true)
    voice2.close()
    voice.close()
  })

  it('setMicEnabled(true) clears an expired stopping latch without waiting for the next poll', () => {
    const child = fakeChild()
    let clock = 0
    const voice = new VoiceController({
      settings: () => settingsWith(),
      presence,
      now: () => 0,
      clock: () => clock,
      send() {},
      open: () => child.link,
      interject: () => {},
    })
    voice.start()
    child.emit({ type: 'mic', open: true, aec: true })
    voice.beginTurn()
    child.emit({ type: 'utterance', text: '换个话题继续', mode: 'interject', speechId: 's-stop', speechMs: 900, speechRms: 0.05 })
    assert.equal(voice.listenMode(), 'off')
    voice.setMicEnabled(false)
    clock = 20_000
    voice.setMicEnabled(true)
    // 20 s > 15 s stopping timeout: the stopping latch is dropped before forcing listen,
    // so the reopened microphone returns to the running turn's interject column at once.
    assert.equal(voice.listenMode(), 'interject')
    voice.close()
  })
})

describe('voice state latch recovery', () => {
  it('clears a stopping latch after 15 s without turn end and restores a non-off listen mode', () => {
    const child = fakeChild()
    let clock = 0
    const voice = new VoiceController({
      settings: () => settingsWith(),
      presence,
      now: () => 0,
      clock: () => clock,
      send() {},
      open: () => child.link,
      interject: () => {},
    })
    voice.start()
    child.emit({ type: 'mic', open: true, aec: true })
    voice.beginTurn()
    child.emit({ type: 'utterance', text: '换个话题继续', mode: 'interject', speechId: 's-lost', speechMs: 900, speechRms: 0.05 })
    const internal = voice as unknown as { stopping: boolean, muted: boolean, agentBusy: boolean }
    assert.equal(internal.stopping, true)
    assert.equal(internal.muted, true)
    assert.equal(voice.listenMode(), 'off')

    clock = 15_000
    voice.poll()
    assert.equal(internal.stopping, true, 'exactly at the timeout is not yet expired')

    clock = 15_001
    const warnings = captureWarnings()
    try {
      voice.poll()
    } finally {
      warnings.restore()
    }
    assert.equal(internal.stopping, false)
    assert.equal(warnings.lines.some((line) => line.includes('clearing stale stopping latch')), true)
    assert.notEqual(voice.listenMode(), 'off', 'a running turn resumes interject listening after the latch clears')
    assert.equal(voice.listenMode(), 'interject')

    voice.endTurn()
    assert.equal(voice.listenMode(), 'wake')
    voice.close()
  })

  it('reconciles agentBusy with isTurnRunning only after a sustained 3 s mismatch', () => {
    const child = fakeChild()
    let clock = 0
    let hostTurn = true
    const voice = new VoiceController({
      settings: () => settingsWith(),
      presence,
      now: () => 0,
      clock: () => clock,
      send: () => {},
      open: () => child.link,
      isTurnRunning: () => hostTurn,
      interject: () => {},
    })
    const internal = voice as unknown as { stopping: boolean, muted: boolean, agentBusy: boolean }
    voice.start()
    child.emit({ type: 'mic', open: true, aec: true })
    clock = 1000
    voice.poll()
    assert.equal(internal.agentBusy, false, 'first mismatch poll only records the start')

    clock = 4000
    voice.poll()
    assert.equal(internal.agentBusy, false, 'within the 3 s grace window nothing changes')

    clock = 4001
    const warnings = captureWarnings()
    try {
      voice.poll()
    } finally {
      warnings.restore()
    }
    assert.equal(internal.agentBusy, true, 'host turn is running so agentBusy aligns up')
    assert.equal(warnings.lines.some((line) => line.includes('voice agentBusy reconciled')), true)
    assert.equal(voice.listenMode(), 'interject')

    // Now the host turn ends but voice.endTurn() never arrives (lost turn/end).
    hostTurn = false
    clock = 5000
    voice.poll()
    assert.equal(internal.agentBusy, true)
    clock = 8001
    voice.poll()
    assert.equal(internal.agentBusy, false, 'after 3 s of mismatch agentBusy aligns down')
    assert.equal(internal.stopping, false)
    assert.equal(internal.muted, false)
    assert.equal(voice.listenMode(), 'wake')
    voice.close()
  })

  it('does not reconcile agentBusy when isTurnRunning is not provided', () => {
    const child = fakeChild()
    let clock = 0
    const voice = new VoiceController({
      settings: () => settingsWith(),
      presence,
      now: () => 0,
      clock: () => clock,
      send() {},
      open: () => child.link,
    })
    const internal = voice as unknown as { agentBusy: boolean }
    voice.start()
    child.emit({ type: 'mic', open: true, aec: true })
    voice.beginTurn()
    clock = 100_000
    voice.poll()
    assert.equal(internal.agentBusy, true, 'test doubles without isTurnRunning keep the old behaviour')
    voice.endTurn()
    voice.close()
  })

  it('haltSpeech clears muted, stopping and agentBusy once no turn owns them', () => {
    const child = fakeChild()
    let clock = 0
    const voice = new VoiceController({
      settings: () => settingsWith(),
      presence,
      now: () => 0,
      clock: () => clock,
      send() {},
      open: () => child.link,
    })
    const internal = voice as unknown as { stopping: boolean, muted: boolean, agentBusy: boolean }
    voice.start()
    child.emit({ type: 'mic', open: true, aec: true })
    voice.beginTurn()
    voice.haltSpeech()
    assert.equal(internal.stopping, true, 'a running turn is muted until its end arrives')
    assert.equal(internal.muted, true)

    voice.endTurn()
    assert.equal(internal.agentBusy, false)
    assert.equal(internal.stopping, false)
    assert.equal(internal.muted, true, 'muted survives until the next turn starts')

    voice.haltSpeech()
    assert.equal(internal.agentBusy, false)
    assert.equal(internal.stopping, false)
    assert.equal(internal.muted, false)

    // A new turn also clears muted so the new reply is spoken.
    voice.beginTurn()
    voice.noteAssistant('b:3:0:0', '新回合第一句。')
    assert.equal(child.sent.some((item) => item.type === 'speak' && item.text === '新回合第一句。'), true)
    voice.endTurn()
    voice.close()
  })

  it('close clears stale voice latches for a fresh lifecycle', () => {
    const child = fakeChild()
    let clock = 0
    const voice = new VoiceController({
      settings: () => settingsWith(),
      presence,
      now: () => 0,
      clock: () => clock,
      send() {},
      open: () => child.link,
      interject: () => {},
    })
    const internal = voice as unknown as { stopping: boolean, muted: boolean, agentBusy: boolean }
    voice.start()
    child.emit({ type: 'mic', open: true, aec: true })
    voice.beginTurn()
    child.emit({ type: 'utterance', text: '换个话题继续', mode: 'interject', speechId: 's-close', speechMs: 900, speechRms: 0.05 })
    assert.equal(internal.stopping, true)
    voice.close()
    assert.equal(internal.agentBusy, false)
    assert.equal(internal.stopping, false)
    assert.equal(internal.muted, false)
  })
})
