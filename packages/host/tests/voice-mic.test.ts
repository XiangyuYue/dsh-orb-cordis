import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_VOICE_SETTINGS, type VoiceSettings } from '@dsh-orb/voice/settings'
import { VoiceController, type VoiceLink, type VoicePageMessage } from '../src/voice.ts'

function settingsWith(patch: Partial<VoiceSettings> = {}): VoiceSettings {
  return {
    ...DEFAULT_VOICE_SETTINGS,
    voiceEnabled: true,
    wakeWords: [...DEFAULT_VOICE_SETTINGS.wakeWords],
    dismissPhrases: [...DEFAULT_VOICE_SETTINGS.dismissPhrases],
    ...patch,
  }
}

function fakeChild() {
  const sent: Record<string, unknown>[] = []
  let message: ((value: unknown) => void) | undefined
  const exits = new Set<() => void>()
  const link: VoiceLink = {
    send(value) { sent.push(value as Record<string, unknown>) },
    close() {},
    onMessage(handler) { message = handler },
    onExit(handler) { exits.add(handler) },
  }
  return {
    sent,
    link,
    emit(value: unknown) { message?.(value) },
    die() { for (const exit of exits) exit() },
  }
}

const presence = () => ({ wake: true, asr: true, tts: true })

function listensOf(child: ReturnType<typeof fakeChild>): Record<string, unknown>[] {
  return child.sent.filter((item) => item.type === 'listen')
}

describe('microphone listening switch (micEnabled)', () => {
  it('turns only listening off, persists it, drops every mic event, and restores wake on reopen', () => {
    const settings = settingsWith()
    const child = fakeChild()
    const page: VoicePageMessage[] = []
    const saved: boolean[] = []
    const heard: string[] = []
    let stops = 0
    let barges = 0
    const voice = new VoiceController({
      settings: () => settings,
      presence,
      now: () => 0,
      send: (message) => { page.push(message) },
      open: () => child.link,
      persistMicEnabled: (enabled) => { saved.push(enabled) },
      interject: (text) => { heard.push(text) },
      stopTurn: () => { stops += 1 },
      bargeIn: () => { barges += 1 },
    })
    voice.start()
    assert.equal(voice.micEnabled(), true, 'a settings object without an explicit false listens by default')
    child.emit({ type: 'mic', open: true, aec: true })
    assert.equal(voice.listenMode(), 'wake')

    voice.setMicEnabled(false)
    assert.equal(voice.micEnabled(), false)
    assert.deepEqual(saved, [false])
    assert.equal(voice.listenMode(), 'off')
    assert.equal(voice.microphone(), null)
    const off = listensOf(child).at(-1)
    assert.equal(off?.mode, 'off')
    assert.equal(off?.device, false)
    assert.equal(child.sent.filter((item) => item.type === 'configure').at(-1)?.settings && (child.sent.filter((item) => item.type === 'configure').at(-1)?.settings as { micEnabled?: boolean }).micEnabled, false)
    assert.equal(child.sent.some((item) => item.type === 'mic-mute' && item.muted === true), true)
    assert.equal(page.filter((item) => item.type === 'voice-mode').at(-1)?.mode, 'off')

    // 关麦期间任何语音事件都不上报：不唤醒、不转写、不插话、不打断、不亮电平、不停回合。
    child.emit({ type: 'wake' })
    child.emit({ type: 'speech', open: true })
    child.emit({ type: 'partial', speechId: 's-off', text: '打开记事本' })
    child.emit({ type: 'utterance', text: '打开记事本', mode: 'command', speechId: 's-off-2' })
    child.emit({ type: 'utterance', text: '换个角色继续打', mode: 'interject', speechId: 's-off-3' })
    child.emit({ type: 'level', value: 0.77 })
    child.emit({ type: 'barge-in', reason: 'keyword', speechId: 's-off-4' })
    child.emit({ type: 'stop-intent', speechId: 's-off-5' })
    assert.equal(page.some((item) => item.type === 'pin'), false)
    assert.equal(page.some((item) => item.type === 'voice-prompt'), false)
    assert.equal(page.some((item) => item.type === 'voice-level' && item.value === 0.77), false)
    assert.deepEqual(heard, [])
    assert.equal(stops, 0)
    assert.equal(barges, 0)
    assert.equal(voice.listenMode(), 'off')

    // TTS、文字回合照常：关麦期间跑完一轮正文仍然合成并播放，但模式不会回到聆听。
    voice.beginTurn()
    voice.noteAssistant('b:1:0:0', '今天晴。')
    voice.endTurn()
    assert.equal(child.sent.some((item) => item.type === 'speak' && item.text === '今天晴。'), true)
    assert.equal(voice.listenMode(), 'off')
    const spoken = child.sent.find((item) => item.type === 'speak' && item.text === '今天晴。')
    assert.ok(spoken)
    child.emit({ type: 'playback', id: spoken.id, phase: 'end' })
    assert.equal(voice.listenMode(), 'off', 'finishing playback still does not reopen a muted microphone')

    // 内部恢复路径（固定、取消固定、turn end、idle）都不得偷偷开麦。
    voice.setPinned(true)
    assert.equal(voice.listenMode(), 'off')
    voice.setPinned(false)
    assert.equal(voice.listenMode(), 'off')
    voice.poll()
    assert.equal(voice.listenMode(), 'off')

    // 只有显式开麦才恢复；关麦前是 wake，回来仍是 wake 而不是永久 command。
    voice.setMicEnabled(true)
    assert.equal(voice.micEnabled(), true)
    assert.deepEqual(saved, [false, true])
    assert.equal(voice.listenMode(), 'wake')
    assert.equal(voice.microphone(), true)
    assert.equal(child.sent.filter((item) => item.type === 'mic-mute').at(-1)?.muted, false)
    assert.equal(page.filter((item) => item.type === 'voice-mode').at(-1)?.mode, 'wake')
    voice.close()
  })

  it('returns to the pinned command column, not wake, when it was pinned before muting', () => {
    const settings = settingsWith()
    const child = fakeChild()
    const voice = new VoiceController({
      settings: () => settings,
      presence,
      now: () => 0,
      send() {},
      open: () => child.link,
    })
    voice.start()
    child.emit({ type: 'mic', open: true, aec: true })
    voice.setPinned(true)
    assert.equal(voice.listenMode(), 'command')
    voice.setMicEnabled(false)
    assert.equal(voice.listenMode(), 'off')
    voice.setMicEnabled(true)
    assert.equal(voice.listenMode(), 'command')
    voice.close()
  })

  it('does not interrupt an already playing sentence when the microphone is muted', () => {
    const settings = settingsWith()
    const child = fakeChild()
    const voice = new VoiceController({
      settings: () => settings,
      presence,
      now: () => 0,
      send() {},
      open: () => child.link,
    })
    voice.start()
    child.emit({ type: 'mic', open: true, aec: true })
    voice.beginTurn()
    voice.noteAssistant('b:1:0:0', '今天晴。')
    assert.equal(child.sent.some((item) => item.type === 'speak' && item.text === '今天晴。'), true)
    const stopBefore = child.sent.filter((item) => item.type === 'stop-speak').length
    voice.setMicEnabled(false)
    assert.equal(child.sent.filter((item) => item.type === 'stop-speak').length, stopBefore)
    assert.equal(voice.snapshot().queued.includes('今天晴。'), true)
    assert.equal(voice.micEnabled(), false)
    voice.close()
  })

  it('discards the in-flight speech segment and never replays its late utterance after reopening', () => {
    const settings = settingsWith()
    const child = fakeChild()
    const heard: string[] = []
    const voice = new VoiceController({
      settings: () => settings,
      presence,
      now: () => 0,
      send() {},
      open: () => child.link,
      interject: (text) => { heard.push(text) },
    })
    voice.start()
    child.emit({ type: 'mic', open: true, aec: true })
    voice.beginTurn()
    assert.equal(voice.listenMode(), 'interject')
    child.emit({ type: 'speech', open: true })
    child.emit({ type: 'partial', speechId: 's-late', text: '打开' })
    voice.setMicEnabled(false)
    voice.setMicEnabled(true)
    assert.equal(voice.listenMode(), 'interject')
    child.emit({ type: 'utterance', text: '打开记事本', mode: 'interject', speechId: 's-late' })
    assert.deepEqual(heard, [], 'the sentence started before mute must not be delivered later')
    child.emit({ type: 'utterance', text: '换个角色继续打', mode: 'interject', speechId: 's-new' })
    assert.deepEqual(heard, ['换个角色继续打'])
    voice.close()
  })

  it('honours a saved micEnabled=false at startup and picks up an external settings change', () => {
    const settings = settingsWith({ micEnabled: false })
    const child = fakeChild()
    const page: VoicePageMessage[] = []
    const voice = new VoiceController({
      settings: () => settings,
      presence,
      now: () => 0,
      send: (message) => { page.push(message) },
      open: () => child.link,
    })
    voice.start()
    child.emit({ type: 'mic', open: true, aec: true })
    assert.equal(voice.micEnabled(), false)
    assert.equal(voice.listenMode(), 'off')
    assert.equal(listensOf(child).at(-1)?.mode, 'off')
    assert.equal(listensOf(child).at(-1)?.device, false)
    assert.equal((child.sent.find((item) => item.type === 'configure')?.settings as { micEnabled?: boolean }).micEnabled, false)
    child.emit({ type: 'wake' })
    assert.equal(page.some((item) => item.type === 'pin'), false)

    // 设置页保存（或球菜单）把文件里的开关改成 true，applySettings 重新按存储值开麦。
    settings.micEnabled = true
    voice.applySettings()
    assert.equal(voice.micEnabled(), true)
    assert.equal(voice.listenMode(), 'wake')
    voice.close()
  })

  it('filters micro-noise transcripts before they become a command or a direct interjection', () => {
    const settings = settingsWith()
    const child = fakeChild()
    const page: VoicePageMessage[] = []
    const heard: string[] = []
    const voice = new VoiceController({
      settings: () => settings,
      presence,
      now: () => 0,
      send: (message) => { page.push(message) },
      open: () => child.link,
      interject: (text) => { heard.push(text) },
    })
    voice.start()
    child.emit({ type: 'mic', open: true, aec: true })
    // command 模式：空白/语气词/低能量碎片都不是指令，但真正的指令照常。
    voice.setPinned(true)
    child.emit({ type: 'utterance', text: '啊，。', mode: 'command' })
    child.emit({ type: 'utterance', text: '那个', mode: 'command' })
    child.emit({ type: 'utterance', text: '明天多云', mode: 'command', speechMs: 120, speechRms: 0.05 })
    child.emit({ type: 'utterance', text: '明天多云', mode: 'command', speechMs: 900, speechRms: 0.0004 })
    assert.equal(page.some((item) => item.type === 'voice-prompt'), false)
    child.emit({ type: 'utterance', text: '打开记事本', mode: 'command', speechMs: 900, speechRms: 0.05 })
    assert.equal(page.filter((item) => item.type === 'voice-prompt').length, 1)
    assert.equal(page.find((item) => item.type === 'voice-prompt')?.text, '打开记事本')
    voice.setPinned(false)

    // 无播报态直接插话：纯语气词/纯附和不够实质；有信息量或关键词仍放行。
    voice.beginTurn()
    assert.equal(voice.listenMode(), 'interject')
    for (const text of ['啊', '哦', '那个', '诶', '嗯', '好的']) {
      child.emit({ type: 'utterance', text, mode: 'interject', speechMs: 900, speechRms: 0.05 })
    }
    assert.deepEqual(heard, [])
    child.emit({ type: 'utterance', text: '换个角色继续打', mode: 'interject', speechMs: 900, speechRms: 0.05 })
    assert.deepEqual(heard, ['换个角色继续打'])
    // 明确停止词快速通道仍然优先。
    let stops = 0
    const stopper = new VoiceController({
      settings: () => settings,
      presence,
      now: () => 0,
      send() {},
      open: () => child.link,
      stopTurn: () => { stops += 1 },
    })
    stopper.start()
    stopper.beginTurn()
    child.emit({ type: 'utterance', text: '停', mode: 'interject', speechMs: 80, speechRms: 0.0001 })
    assert.equal(stops, 1)
    voice.close()
    stopper.close()
  })

  it('keeps the PC microphone out of a silent mobile turn, then resumes wake and later desktop turns', () => {
    const settings = settingsWith()
    const child = fakeChild()
    const heard: string[] = []
    const voice = new VoiceController({
      settings: () => settings,
      presence,
      now: () => 0,
      send() {},
      open: () => child.link,
      interject: (text) => { heard.push(text) },
    })
    voice.start()
    child.emit({ type: 'mic', open: true, aec: true })
    assert.equal(voice.listenMode(), 'wake')
    // orb 在手机回合 beginTurn 之前调用 setSilent(true)。
    voice.setSilent(true)
    voice.beginTurn()
    assert.equal(voice.listenMode(), 'off', 'a phone turn must not leave the PC mic in interject')
    assert.equal(listensOf(child).at(-1)?.mode, 'off')
    assert.equal(listensOf(child).at(-1)?.device, false)
    child.emit({ type: 'utterance', text: '换个角色继续打', mode: 'interject' })
    child.emit({ type: 'barge-in', reason: 'vad', speechId: 's-phone' })
    assert.deepEqual(heard, [], 'phone speaker/room noise must not become a PC interjection')
    // 手机回合的 TTS 仍然只合成+镜像：PC 静音播放照常发 speak，只是不收音。
    voice.noteAssistant('b:1:0:0', '今天晴。')
    const spoken = child.sent.find((item) => item.type === 'speak' && item.text === '今天晴。')
    assert.ok(spoken)
    assert.equal(spoken.silent, true)
    voice.endTurn()
    assert.equal(voice.listenMode(), 'off', 'the silent mirrored closing line still suppresses listening')
    child.emit({ type: 'playback', id: spoken.id, phase: 'end' })
    assert.equal(voice.listenMode(), 'wake', 'idle wake resumes once the phone turn and its mirror drain')
    // 下一次没有 setSilent 标记的回合（唤醒/主动开口）不能继承手机回合的静音或抑制。
    voice.beginTurn()
    assert.equal(voice.listenMode(), 'interject')
    voice.noteAssistant('b:2:0:0', '明天多云。')
    const desktop = child.sent.find((item) => item.type === 'speak' && item.text === '明天多云。')
    assert.ok(desktop)
    assert.equal(desktop.silent, undefined)
    voice.close()
  })

  it('keeps wake-prefixed short commands at low speechMs/RMS while rejecting filler remnants and ambient noise', () => {
    const settings = settingsWith({ wakeWords: ['阿岚'], interjectKeyword: '阿岚' })
    const child = fakeChild()
    const page: VoicePageMessage[] = []
    const heard: string[] = []
    const voice = new VoiceController({
      settings: () => settings,
      presence,
      now: () => 0,
      send: (message) => { page.push(message) },
      open: () => child.link,
      interject: (text) => { heard.push(text) },
    })
    voice.start()
    child.emit({ type: 'mic', open: true, aec: true })
    voice.setPinned(true)
    assert.equal(voice.listenMode(), 'command')
    const prompts = () => page.filter((item) => item.type === 'voice-prompt').map((item) => item.text)

    // 原始整句含唤醒词（第一道判定按唤醒词放行），剥前缀后的短指令在 250ms/低能量下也不得被二次吞掉。
    child.emit({ type: 'utterance', text: '阿岚开灯', mode: 'command', speechMs: 250, speechRms: 0.004 })
    child.emit({ type: 'utterance', text: '阿岚暂停', mode: 'command', speechMs: 80, speechRms: 0.0005 })
    child.emit({ type: 'utterance', text: '阿岚算了', mode: 'command', speechMs: 250, speechRms: 0.004 })
    assert.deepEqual(prompts(), ['开灯', '暂停', '算了'])

    // 剥唤醒后的纯语气词/附和/纯标点仍被拒；fromWake 不是 keyword:true，不会把「啊/哦」送出去。
    for (const text of ['阿岚啊', '阿岚哦', '阿岚那个', '阿岚，。']) {
      child.emit({ type: 'utterance', text, mode: 'command', speechMs: 250, speechRms: 0.004 })
    }
    assert.deepEqual(prompts(), ['开灯', '暂停', '算了'])

    // 环境微噪：没有唤醒前缀的非保护短片段在 200ms 或低 RMS 下仍被声学门槛拦截。
    child.emit({ type: 'utterance', text: '滋', mode: 'command', speechMs: 200, speechRms: 0.03 })
    child.emit({ type: 'utterance', text: '明天多云', mode: 'command', speechMs: 200, speechRms: 0.03 })
    child.emit({ type: 'utterance', text: '明天多云', mode: 'command', speechMs: 800, speechRms: 0.001 })
    assert.deepEqual(prompts(), ['开灯', '暂停', '算了'])

    // ambient：非关键词纯噪声/语气词在直接插话路径仍被拦；受保护短指令与短情绪句可直接插话。
    voice.setPinned(false)
    assert.equal(voice.listenMode(), 'wake')
    voice.beginTurn()
    assert.equal(voice.listenMode(), 'interject')
    child.emit({ type: 'utterance', text: '滋味', mode: 'interject', speechMs: 200, speechRms: 0.03 })
    child.emit({ type: 'utterance', text: '嗯哼', mode: 'interject', speechMs: 900, speechRms: 0.05 })
    child.emit({ type: 'utterance', text: '啊', mode: 'interject', speechMs: 900, speechRms: 0.05 })
    assert.deepEqual(heard, [])
    child.emit({ type: 'utterance', text: '暂停', mode: 'interject', speechMs: 300, speechRms: 0.03 })
    assert.deepEqual(heard, ['暂停'])
    voice.close()

    // 短情绪句同样可直接插话；用新的控制器是因为上一句插话已开始停止旧回合。
    const emoChild = fakeChild()
    const emoHeard: string[] = []
    const emo = new VoiceController({
      settings: () => settings,
      presence,
      now: () => 0,
      send() {},
      open: () => emoChild.link,
      interject: (text) => { emoHeard.push(text) },
    })
    emo.start()
    emoChild.emit({ type: 'mic', open: true, aec: true })
    emo.beginTurn()
    assert.equal(emo.listenMode(), 'interject')
    emoChild.emit({ type: 'utterance', text: '好烦', mode: 'interject', speechMs: 300, speechRms: 0.03 })
    assert.deepEqual(emoHeard, ['好烦'])
    emo.close()
  })
})
