/**
 * Host-side voice controller.
 * The page owns the pin gesture. This decides whether the microphone feeds the
 * wake word or a command, and which sentence the speaker may play.
 * The child process only captures, recognizes, synthesizes, and plays.
 */

import { fork, type ChildProcess } from 'node:child_process'
import { appendFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { isBackchannel, isDismiss, isExplicitStop, isInterject, normalizeUtterance } from '@dsh-orb/voice/dismiss'
import { createIdle, stepIdle, type IdleClock } from '@dsh-orb/voice/idle'
import { holdsDevice, listenMode, transcribing, type ListenMode } from '@dsh-orb/voice/listen'
import {
  bodyBusy,
  createQueue,
  localBusy,
  queueView,
  reduceQueue,
  voiceHold,
  type QueueEffect,
  type QueueEvent,
  type QueueState,
} from '@dsh-orb/voice/queue'
import { isSubstantiveInstruction, noiseReason } from '@dsh-orb/voice/noise'
import { hasWakeWord, ttsReady, type VoiceSettings } from '@dsh-orb/voice/settings'
import { VoiceTrace } from '@dsh-orb/voice/trace'

export interface VoicePresence {
  readonly wake: boolean
  readonly asr: boolean
  readonly tts: boolean
}

export interface VoicePageMessage {
  readonly type: 'pin' | 'unpin' | 'voice-hold' | 'voice-prompt' | 'voice-mode' | 'voice-level' | 'voice-speech'
  readonly hold?: boolean
  readonly text?: string
  readonly mode?: ListenMode
  readonly value?: number
  /** `voice-speech`: a VAD speech segment is open and this audio is going to ASR. */
  readonly open?: boolean
}

export interface VoiceIntentContext {
  readonly speechId?: string
  /** The Orb epoch in which this phrase opened, not the epoch when ASR finished. */
  readonly turn?: number
}

export interface VoiceBargeContext extends VoiceIntentContext {
  readonly reason: 'keyword' | 'vad'
}

export interface VoiceLink {
  send(message: unknown): void
  close(): void
  onMessage(handler: (message: unknown) => void): void
  onExit(handler: () => void): void
}

export interface VoiceControllerOptions {
  settings(): VoiceSettings
  /** Model files on disk. A missing model turns that column off without changing the switch. */
  presence(): VoicePresence
  now(): number
  /** Wall clock for liveness watchdogs. Defaults to Date.now; tests inject a fake clock. */
  clock?(): number
  /** Real host turn state. When provided, agentBusy is reconciled after a grace window. */
  isTurnRunning?(): boolean
  /** Model directories. Absent until the host knows where DeepSeek Harness keeps them. */
  paths?(): { kws: string, asrModel: string, asrTokens: string, asrVad: string, tts: string }
  send(message: VoicePageMessage): void
  /** Fork the voice child. Undefined means this host has no voice runtime. */
  open(): VoiceLink | undefined
  /** 插话原话。orb 会硬停旧轮，再把这句话当作新任务发送。 */
  interject?(text: string, context?: VoiceIntentContext): void
  /** 流式 ASR 非 final partial 原文：只给实时反射引擎旁路转发用，不改变识别、打断与停止逻辑。 */
  onPartialText?(text: string): void
  /** 和点「停止」相同的执行停止。没有在执行时不做事。 */
  stopTurn?(context?: VoiceIntentContext): void
  /** Acoustic barge-in arrives before ASR. Only a keyword may cancel this early. */
  bargeIn?(context: VoiceBargeContext): void
  /** A second consumer for the exact PCM the child is already playing; no extra synthesis. */
  audio?(frame: { id: string, rate: number, frames: number, pcm: string, key?: string, text?: string }): void
  /** Desktop stop/interject also stops any phone playing the mirrored clip. */
  audioStop?(): void
  /**
   * Persist the microphone (收音) switch. The host writes the same orb-voice.json the
   * settings page uses, so a ball toggle and a settings save never disagree.
   */
  persistMicEnabled?(enabled: boolean): void
}

const RESTART_LIMIT = 3
/**
 * A child that cannot start is usually waiting on something outside the plugin
 * (a model still downloading, a dependency being installed, a transient crash).
 * The fast budget above stops a crash loop from spinning; this slow retry is what
 * lets the feature come up by itself later instead of staying dead until the app
 * is restarted.
 */
const SLOW_RETRY_MS = 30_000
/** Let an unstable partial like 停 → 停车场 retract before it cancels work. */
const PARTIAL_STOP_DEBOUNCE_MS = 250
/** Ordinary VAD gets a short semantic window; keyword/stop paths do not wait for it. */
const VAD_BARGE_DEBOUNCE_MS = 200

/** A wanted microphone that stays closed this long gets a forced listen request. */
const MIC_REOPEN_AFTER_MS = 5_000
/** Forced listen requests before the child lifecycle itself is restarted. */
const MIC_HEAL_ATTEMPTS = 3
/** Minimum spacing between self-heal child restarts while the device keeps failing. */
const SELF_HEAL_COOLDOWN_MS = 45_000
/** A stop that has not settled after this long is a lost latch, not a running cancel. */
const STOPPING_TIMEOUT_MS = 15_000
/** Start/end event ordering can skew agentBusy briefly; only a sustained mismatch counts. */
const AGENT_BUSY_GRACE_MS = 3_000

/**
 * Hard deadline for one playing sentence. Chinese TTS speaks roughly 4-5 chars/s;
 * 700 ms per character leaves room for cloud synthesis round-trips and audio setup,
 * on top of 25 s fixed overhead, with a 45 s floor for very short lines and a 180 s
 * ceiling so an ultra-long closing line still cannot hold the queue forever.
 */
export function playbackDeadlineMs(textLength: number): number {
  return Math.min(180_000, Math.max(45_000, 25_000 + textLength * 700))
}

const VOICE_DEBUG_MARKER = join(tmpdir(), 'dsh-orb-voice-debug.on')
const VOICE_DEBUG_LOG = join(tmpdir(), 'dsh-orb-voice-debug.log')

/** Opt-in tracing for "the answer is on screen but nothing is spoken" reports. */
function debug(message: string): void {
  if (!existsSync(VOICE_DEBUG_MARKER)) return
  try {
    appendFileSync(VOICE_DEBUG_LOG, `${new Date().toISOString()} host ${message}\n`)
  } catch {
    // Diagnostics must never take speech down.
  }
}

type BlockOrder = readonly [turn: number, step: number, index: number]

/** `b:turn:step:index` is the orb's assistant block key. Test-only keys parse to undefined. */
function blockOrder(key: string): BlockOrder | undefined {
  const match = /^b:(\d+):(\d+):(\d+)$/.exec(key)
  if (!match) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

function compareBlockOrder(left: BlockOrder, right: BlockOrder): number {
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2]
}

export class VoiceController {
  private queue: QueueState = createQueue(false)
  private idle: IdleClock = createIdle()
  private link: VoiceLink | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  private live = false
  private closing = false
  private restarts = 0
  private failed = false
  /** Slow retry for a child that could not start at all; cleared on every new lifecycle. */
  private slowRetry: ReturnType<typeof setTimeout> | undefined
  private pinned = false
  private agentBusy = false
  private questionOpen = false
  private speechOpen = false
  /** Whether the current final utterance started while speaker audio was active. */
  private speechBodyBusy = false
  private micOpen = false
  private micKnown = false
  private mode: ListenMode = 'off'
  private readonly trace = new VoiceTrace('host')
  private activeSpeechId: string | undefined
  private activeSpeechTurn: number | undefined
  /** Speech consumed as a stop intent must never come back as a new user prompt. */
  private readonly stoppedSpeechIds = new Set<string>()
  private readonly pendingStops = new Map<string, { text: string, timer: ReturnType<typeof setTimeout> }>()
  private readonly vadBargeTimers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly vadSpeechTurns = new Map<string, number>()
  private readonly acceptedBargeSpeechIds = new Set<string>()
  /** Mirrors Orb.turnEpoch because beginTurn is called for every new Orb turn. */
  private voiceTurn = 0
  /** 子进程最近一次采集带不带回声消除。还没收到 mic 时按没有算。 */
  private echoCancel = false
  /**
   * 只合成不响：手机发起的回合由手机出声，电脑这边不能跟着喊。
   *
   * 不能直接关掉 TTS——手机播的是宿主镜像出去的那份 PCM，关掉合成等于把手机关一起哑了。
   */
  private silent = false
  /** setSilent 刚被调用、还没等到本轮 beginTurn。用于区分手机回合与无提示的唤醒回合。 */
  private silentPending = false
  /** 上次发给子进程的设备占用。提问卡关掉后重新打开时用来把种子清零。 */
  private device = false
  /**
   * 收音开关的本地覆盖。undefined 时跟随已保存的 settings.micEnabled；setMicEnabled
   * 立即生效，applySettings（设置文件被外部保存）重新交给存储值。
   */
  private micOverride: boolean | undefined
  /** 关麦时正在收音的语音段作废；迟到的 ASR utterance 不得补发。 */
  private readonly discardedSpeechIds = new Set<string>()
  /** 停止或退下之后，被停的那一轮剩下的正文都不播，直到下一轮开始。 */
  private muted = false
  /** 停止或退下已经发出、执行还没真正停下。这段时间不听。 */
  private stopping = false
  /** When the current stopping latch began, so a lost turn end cannot mute listening forever. */
  private stoppingSince: number | undefined
  /** The queue item the playback watchdog is currently timing. */
  private playingId: string | undefined
  private playingSince = 0
  private lastPlaybackWarnId: string | undefined
  /** Continuous time a wanted microphone has been reported closed (or never reported). */
  private micWantedSince: number | undefined
  private micHealAttempts = 0
  private nextMicHealAt = 0
  private lastSelfHealAt: number | undefined
  /** Since when agentBusy has disagreed with the host's real turn state. */
  private agentMismatchSince: number | undefined
  /** 插话那一刻正在进行的步（`b:${turn}:${step}`）。这些步里的正文只上屏，不出声。 */
  private readonly silencedSteps = new Set<string>()
  /**
   * Audio from just before a command starts, kept so the first syllable survives the switch.
   * Factory 300; one wake with a spoken reply uses zero so that reply is not echoed.
   */
  private commandSeed = 300
  private hold = false
  private seen = new Map<string, string>()
  /** The assistant block currently streaming; a new key starts a new block. */
  private assistantKey: string | undefined
  /** Monotonic suffix that keeps host-initiated remarks out of the assistant block history. */
  private extSerial = 0
  /** Keys that belonged to a previous turn; late updates must not reach the new queue. */
  private staleKeys = new Set<string>()
  /** Queue ids restart at v1, so audio metadata is replaced on every play and cleared on stop. */
  private readonly audioItems = new Map<string, { key?: string, text: string }>()

  constructor(private readonly options: VoiceControllerOptions) {
    this.queue = createQueue(this.ttsOn())
  }

  /**
   * The master switch gates the three columns without rewriting them. The stored column
   * switches keep their values, so turning voice back on restores the user's combination.
   * Reads that do not drive voice behavior (the idle clock) still get the raw values.
   */
  private settings(): VoiceSettings {
    const settings = this.options.settings()
    const mic = this.micEnabled()
    if (settings.voiceEnabled !== false) return { ...settings, micEnabled: mic }
    return {
      ...settings,
      micEnabled: mic,
      wakeEnabled: false,
      commandEnabled: false,
      ttsEnabled: false,
    }
  }

  /**
   * Start the child. A second call while it is up does nothing.
   *
   * `initial` is the state of the ball when this lifecycle starts. The helper is freshly
   * launched and its page starts unpinned, so the pin is always false here; a turn or a
   * question can already exist when the ball is switched back on.
   */
  start(initial: { agentBusy?: boolean, questionOpen?: boolean } = {}): void {
    if (this.live) return
    this.fresh(initial)
    this.launchChild()
  }

  /**
   * Stop the child for this lifecycle. A later {@link start} is a new lifecycle: it must
   * not inherit `closing` or a spent restart budget, or switching the ball off and on
   * would leave voice dead until the whole app restarts.
   */
  close(): void {
    this.closing = true
    this.clearPendingStops()
    this.clearVadBarge()
    this.live = false
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    if (this.slowRetry) clearTimeout(this.slowRetry)
    this.slowRetry = undefined
    this.link?.close()
    this.link = undefined
    this.resetPlayback()
    this.micOpen = false
    this.micKnown = false
    this.echoCancel = false
    this.device = false
    this.discardedSpeechIds.clear()
    this.mode = 'off'
    this.silentPending = false
    this.hold = false
    this.agentBusy = false
    this.muted = false
    this.setStopping(false)
    this.agentMismatchSince = undefined
    this.lastSelfHealAt = undefined
    this.resetLiveness()
    this.setSpeech(false)
    this.speechBodyBusy = false
    this.options.send({ type: 'voice-hold', hold: false })
    this.options.send({ type: 'voice-mode', mode: 'off' })
    this.options.send({ type: 'voice-level', value: 0 })
  }

  /**
   * Null until the child reports, or while the current pin/turn state does not need
   * an open microphone. False means the device is needed but could not be opened.
   */
  microphone(): boolean | null {
    if (!this.deviceWanted()) return null
    if (!this.live || !this.micKnown) return null
    return this.micOpen
  }

  /**
   * Whether the current pin/turn state has a column that can actually listen.
   * A wake-only ball is released while pinned, and a command-only ball while
   * collapsed, so the system does not show a microphone no decoder reads.
   */
  private deviceWanted(settings = this.settings(), presence = this.options.presence()): boolean {
    if (!this.micEnabled() || this.mobileQuiet()) return false
    return holdsDevice({
      wakeEnabled: settings.wakeEnabled,
      wakeWords: settings.wakeWords,
      wakeModel: presence.wake,
      commandEnabled: settings.commandEnabled,
      asrModel: presence.asr,
      pinned: this.pinned,
      agentBusy: this.agentBusy,
      questionOpen: this.questionOpen,
      bodyBusy: bodyBusy(this.queue),
      interjectEnabled: this.interjectEnabled(),
      echoCancel: this.echoCancel,
    })
  }

  /** Whether the page should keep the panel up and the stop button for a closing line or prompt. */
  holdState(): boolean {
    return this.hold
  }

  /** A co-watch remark uses the same speaker queue; do not inspect the screen over it. */
  speechBusy(): boolean {
    return bodyBusy(this.queue) || localBusy(this.queue)
  }

  /** The settings file changed. Switches take effect without reloading a model. */
  applySettings(): void {
    debug(`apply-settings live=${this.live} tts=${this.ttsOn()} enabled=${this.queue.enabled}`)
    if (this.closing) return
    // 设置文件（设置页、球菜单、持久化回调）是收音开关的最终来源。
    this.micOverride = undefined
    if (!this.micEnabled()) this.dropListening()
    if (!this.live) {
      // The child died or never started. A settings save — including the one that
      // follows a finished model download — is the user telling us the cause may be
      // gone, so open a fresh lifecycle instead of staying silent until a restart.
      this.start()
      return
    }
    // A live child can still be holding an expired stopping latch; a settings save is
    // the user asking for a fresh start, so clear it before forcing listen.
    this.expireStopping()
    const enabled = this.ttsOn()
    if (enabled !== this.queue.enabled) this.apply({ type: 'enabled', enabled })
    this.pushConfigure()
    this.pushListen(true)
    this.poll()
  }

  /**
   * 当前真实收音开关。micEnabled=false 时只关麦克风聆听：不唤醒、不 VAD、不 ASR、
   * 不插话/打断；TTS 播报、文字聊天、手机回合完全不受影响。
   */
  micEnabled(): boolean {
    if (this.micOverride !== undefined) return this.micOverride
    return this.options.settings().micEnabled !== false
  }

  /**
   * 一键开关收音。关闭立即生效：作废当前语音段、清掉待决停止/VAD 打断定时器、把子进程
   * 的 KWS/VAD/ASR 缓冲复位并把聆听模式切到 off（不占设备），最后持久化。
   * 打开按当前 voiceEnabled/wakeEnabled/commandEnabled/pinned 状态回到唤醒或原有模式，
   * 不会因为关麦前是 wake 就把开麦变成永久 command。任何内部恢复路径都先查 micEnabled，
   * 只有显式调用本方法才重新开麦。
   */
  setMicEnabled(enabled: boolean): void {
    const before = this.micEnabled()
    this.micOverride = enabled
    if (!enabled) this.dropListening()
    try {
      this.options.persistMicEnabled?.(enabled)
    } catch (error) {
      debug(`persist mic failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!this.live) {
      this.mode = 'off'
      this.options.send({ type: 'voice-mode', mode: 'off' })
      this.options.send({ type: 'voice-level', value: 0 })
      return
    }
    // Opening the microphone by hand must not wait for the stopping watchdog: an expired
    // stopping latch from a lost turn end would otherwise keep the fresh listen at off.
    if (enabled) this.expireStopping()
    // configure 里带 micEnabled，子进程据此静音/解除并清缓冲；mic-mute 是即时兜底。
    this.pushConfigure()
    this.link?.send({ type: 'mic-mute', muted: !enabled })
    this.pushListen(true)
    if (enabled) this.poll()
    debug(`set-mic before=${before} after=${enabled} mode=${this.mode}`)
  }

  /**
   * 丢弃一切正在收音/待识别的状态。只影响麦克风链路：播放队列、TTS、文字聊天不动。
   * 关麦时已经在 VAD/ASR 里的段用 speechId 记入作废集合，稍后到达的 utterance 直接丢。
   */
  private dropListening(): void {
    this.clearPendingStops()
    this.clearVadBarge()
    if (this.activeSpeechId) this.discardedSpeechIds.add(this.activeSpeechId)
    for (const speechId of this.vadSpeechTurns.keys()) this.discardedSpeechIds.add(speechId)
    this.activeSpeechId = undefined
    this.speechBodyBusy = false
    this.setSpeech(false)
    this.mode = 'off'
    this.options.send({ type: 'voice-mode', mode: 'off' })
    this.options.send({ type: 'voice-level', value: 0 })
  }

  /** The page owns the gesture; keep the state even while the child is restarting. */
  setPinned(pinned: boolean): void {
    if (this.pinned === pinned) return
    this.pinned = pinned
    if (!pinned) this.idle = createIdle()
    this.pushListen(false)
    this.poll()
  }

  /** A keystroke, or a text command that was just sent. */
  activity(): void {
    if (!this.live) return
    const step = stepIdle(this.idle, { ...this.sample(), activity: true })
    this.idle = step.clock
  }

  beginTurn(): void {
    debug('beginTurn')
    // 手机回合由 setSilent(true) 紧接着 beginTurn 标记；其他入口（唤醒、主动开口、
    // 恢复会话）没有这个标记，上一轮手机回合的 silent 不能遗留到这一轮。
    const mobile = this.silentPending && this.silent
    this.silentPending = false
    if (!mobile) this.silent = false
    this.voiceTurn += 1
    this.clearPendingStops()
    this.agentBusy = true
    // 手机回合电脑只负责合成+镜像，不参与聆听：整轮（含静音播报尾巴）都不占麦克风。
    if (this.mobileQuiet()) this.dropListening()
    this.muted = false
    this.setStopping(false)
    this.agentMismatchSince = undefined
    this.silencedSteps.clear()
    this.assistantKey = undefined
    // Anything already seen belongs to an older turn. Late updates for those blocks
    // must not leak into the new queue.
    this.staleKeys = new Set(this.seen.keys())
    // A new command owns the speaker: stop the previous closing and drop its queue before
    // the first sentence of this turn arrives.
    this.apply({ type: 'stop' })
    if (this.live) this.link?.send({ type: 'stop-speak', id: 'new-turn' })
    this.pushListen(false)
    this.poll()
  }

  /**
   * 这一轮只合成、不响。
   *
   * 由 orb 按回合来源设置：手机发起的回合设 true，电脑这边保持安静，但 PCM 照旧
   * 镜像进手机出箱；桌面发起的回合设 false，两边都出声。每轮重置，不跨回合遗留。
   */
  setSilent(silent: boolean): void {
    this.silent = silent
    this.silentPending = true
    if (!silent) return
    // 手机回合：电脑这边不响，也不该一直挂在 interject 上听手机外放/环境声。
    // TTS 合成与镜像音频照旧；只是麦克风聆听在这轮期间被抑制。
    if (this.mobileQuiet()) this.dropListening()
    if (this.live) this.pushListen(false)
  }

  /**
   * 手机发起的回合进行中（或它的静音镜像尾巴还在播）时，电脑端不参与聆听。
   * 否则 beginTurn 会把 PC 麦克风挂进 interject，VAD 把手机外放/环境声转写成插话；
   * 而且静音播放没有可参考的回声，AEC 也挡不住。回合结束且队列清空后自动恢复。
   */
  private mobileQuiet(): boolean {
    return this.silent && (this.agentBusy || bodyBusy(this.queue) || localBusy(this.queue))
  }

  /**
   * A new user command arrived while the old turn may still be running. Stop the old
   * speaker immediately and keep the old turn's remaining text silent until {@link beginTurn}.
   */
  prepareNewTurn(): void {
    debug('prepareNewTurn')
    this.muted = true
    this.setStopping(this.agentBusy)
    this.assistantKey = undefined
    this.apply({ type: 'stop' })
    if (this.live) this.link?.send({ type: 'stop-speak', id: 'new-turn' })
    this.pushListen(false)
    this.poll()
  }

  /** The turn's assistant text is already in the queue. Fold the tail into a closing line. */
  endTurn(): void {
    debug(`endTurn live=${this.live} agentBusy=${this.agentBusy}`)
    this.agentBusy = false
    this.setStopping(false)
    this.agentMismatchSince = undefined
    // With no live child there is no speaker to drain; queueing here would leave a
    // `playing` item that never ends after the restart.
    if (!this.live) {
      this.pushListen(false)
      return
    }
    this.apply({ type: 'turn-end' })
    this.poll()
  }

  /** Full assistant text for one block. Only the newly arrived suffix is spoken. */
  noteAssistant(key: string, text: string): void {
    if (this.staleKeys.has(key)) {
      debug(`stale key=${key}`)
      return
    }
    if (this.assistantKey !== undefined && this.assistantKey !== key) {
      const previous = blockOrder(this.assistantKey)
      const next = blockOrder(key)
      if (previous !== undefined && next !== undefined && compareBlockOrder(next, previous) <= 0) {
        // Settled blocks can arrive out of order at turn end. An old block must not clear
        // the newest block's held tail; only a strictly newer block starts a new segment.
        debug(`skip-old key=${key} newest=${this.assistantKey}`)
        return
      }
      // A new assistant block supersedes anything the previous block left in the holding
      // area. The sentence already playing caught the speaker and keeps going.
      this.apply({ type: 'block' })
    }
    this.assistantKey = key
    const previous = this.seen.get(key) ?? ''
    const starts = text.startsWith(previous)
    // Track text even while the child is restarting; otherwise the first update after the
    // restart would feed the whole block to the speaker again.
    this.seen.set(key, text)
    const silenced = this.silencedSteps.has(stepOf(key))
    debug(`note key=${key} prev=${previous.length} next=${text.length} starts=${starts} muted=${this.muted} silenced=${silenced} live=${this.live} enabled=${this.queue.enabled}`)
    if (this.muted || silenced) return
    // A settled message may rewrite what was streamed (formatting, a trimmed prefix, a
    // retry). Requiring startsWith used to drop the whole final answer with no sound.
    let delta = ''
    if (starts) {
      delta = text.slice(previous.length)
    } else {
      let common = 0
      const limit = Math.min(previous.length, text.length)
      while (common < limit && previous[common] === text[common]) common += 1
      delta = text.slice(common)
      debug(`rewrite common=${common} speak=${delta.length}`)
    }
    if (delta && this.live) this.apply({ type: 'text', text: delta })
  }

  /**
   * Speak one host-authored line outside the assistant turn (for example a co-watch remark).
   * Uses the normal sentence queue, but an isolated block key so the surrounding assistant
   * text neither replays nor loses its streaming state. A running turn keeps its mute latch;
   * an idle controller clears a stale mute before enqueueing. Returns whether the line was
   * accepted by a live, unmuted voice link.
   */
  speakExternal(text: string): boolean {
    const trimmed = text.trim()
    if (!trimmed || !this.live) return false
    if (this.muted) {
      if (this.agentBusy) return false
      this.muted = false
    }
    if (!this.queue.enabled) return false
    const previousKey = this.assistantKey
    const extKey = `ext:${Date.now()}:${++this.extSerial}`
    this.apply({ type: 'block' })
    try {
      this.noteAssistant(extKey, trimmed)
    } finally {
      // The synthetic block must leave no trace in normal assistant delta/order tracking.
      this.seen.delete(extKey)
      this.assistantKey = previousKey
    }
    return true
  }

  tool(): void {
    if (!this.live) return
    this.apply({ type: 'tool' })
  }

  questionOpened(): void {
    this.questionOpen = true
    // Without a live child the card still closes the ears once the child is back; there is
    // no speaker to queue the prompt for yet.
    if (!this.live) {
      this.pushListen(false)
      return
    }
    this.apply({ type: 'question', text: this.settings().questionPrompt })
    this.poll()
  }

  questionClosed(): void {
    if (!this.questionOpen) return
    this.questionOpen = false
    if (!this.live) {
      this.pushListen(false)
      return
    }
    this.apply({ type: 'question-closed' })
    this.poll()
  }

  /** Stop button: drop speech. The caller stops the agent turn separately when one is running. */
  haltSpeech(): void {
    debug(`haltSpeech live=${this.live} busy=${this.agentBusy}`)
    // Remember the mute before the liveness check. A child that is restarting must not
    // speak the rest of the stopped turn once it comes back.
    if (this.agentBusy) {
      this.muted = true
      this.setStopping(true)
    } else {
      // No turn is running to own these latches. Leaving them set would mute the next
      // reply or hold listening at off forever; a stop press clears both.
      this.muted = false
      this.setStopping(false)
    }
    if (!this.live) return
    this.apply({ type: 'stop' })
    this.poll()
  }

  /** The panel moved to another conversation. */
  clearSession(): void {
    this.seen.clear()
    this.assistantKey = undefined
    this.staleKeys.clear()
    this.muted = false
    this.setStopping(false)
    this.agentMismatchSince = undefined
    this.silencedSteps.clear()
    this.questionOpen = false
    this.agentBusy = false
    if (!this.live) {
      this.pushListen(false)
      return
    }
    this.apply({ type: 'stop' })
    this.poll()
  }

  /** Advance the idle clock. Tests call this instead of waiting. */
  poll(): void {
    if (!this.live) return
    const now = this.clockNow()
    // Reconcile with the real turn first: a lost turn/end is the root of both the
    // stopping latch and a forever-busy microphone column.
    this.reconcileAgentBusy(now)
    this.expireStopping(now)
    this.trackPlaying(now)
    this.healMicrophone(now)
    this.guardPlayback(now)
    const step = stepIdle(this.idle, this.sample())
    this.idle = step.clock
    if (step.unpin) this.requestUnpin()
  }

  private clockNow(): number {
    return this.options.clock?.() ?? Date.now()
  }

  /** Record the start of a stopping latch without losing an already-running window. */
  private setStopping(value: boolean): void {
    if (value) {
      if (!this.stopping || this.stoppingSince === undefined) this.stoppingSince = this.clockNow()
    } else {
      this.stoppingSince = undefined
    }
    this.stopping = value
  }

  /**
   * A stop that never received its turn end must not silence listening or speech forever.
   * After STOPPING_TIMEOUT_MS the latch is released; muted is only cleared when no turn
   * is running (a live turn still owns its mute until beginTurn/endTurn).
   */
  private expireStopping(now = this.clockNow()): void {
    if (!this.stopping) {
      this.stoppingSince = undefined
      return
    }
    if (this.stoppingSince === undefined) {
      this.stoppingSince = now
      return
    }
    const elapsed = now - this.stoppingSince
    if (elapsed <= STOPPING_TIMEOUT_MS) return
    this.setStopping(false)
    if (this.muted && !this.agentBusy) this.muted = false
    const message = `dsh-orb: clearing stale stopping latch after ${Math.round(elapsed)}ms; restoring listening`
    console.warn(message)
    debug(`stopping-watchdog elapsed=${elapsed} agentBusy=${this.agentBusy} muted=${this.muted} mode=${this.mode}`)
    this.trace.mark('stopping-watchdog', { outcome: 'cleared', mode: this.mode })
    // Expiry is a hard state change: re-evaluate the listen mode now.
    this.pushListen(false)
  }

  /** Align agentBusy with the host's real turn after a sustained mismatch. */
  private reconcileAgentBusy(now: number): void {
    const real = this.options.isTurnRunning?.()
    if (real === undefined) {
      this.agentMismatchSince = undefined
      return
    }
    if (real === this.agentBusy) {
      this.agentMismatchSince = undefined
      return
    }
    if (this.agentMismatchSince === undefined) {
      this.agentMismatchSince = now
      return
    }
    const elapsed = now - this.agentMismatchSince
    if (elapsed <= AGENT_BUSY_GRACE_MS) return
    const was = this.agentBusy
    this.agentBusy = real
    this.agentMismatchSince = undefined
    if (!real) {
      // The turn is gone: its mute and stopping latch go with it.
      this.setStopping(false)
      this.muted = false
    }
    console.warn(`dsh-orb: voice agentBusy reconciled ${was} -> ${real} after ${Math.round(elapsed)}ms mismatch`)
    debug(`agent-busy-reconcile ${was}->${real} muted=${this.muted} mode=${this.mode}`)
    this.trace.mark('agent-busy-reconciled', { outcome: `${was}->${real}`, mode: this.mode })
    this.pushListen(false)
  }

  /** Track which queue item is playing and since when, so a lost end can time out. */
  private trackPlaying(now = this.clockNow()): void {
    const id = this.queue.playing?.id
    if (id === this.playingId) {
      if (id === undefined) this.playingSince = 0
      return
    }
    this.playingId = id
    this.playingSince = id === undefined ? 0 : now
    if (id === undefined) this.lastPlaybackWarnId = undefined
  }

  /**
   * Hard timeout for a playing sentence whose end receipt never arrives. The queue
   * releases the item, drains the next one and re-evaluates listening. A late real
   * playback end for the old id is ignored by reduceQueue (playing id no longer matches).
   */
  private guardPlayback(now: number): void {
    const playing = this.queue.playing
    if (playing === null) return
    if (this.playingId !== playing.id) {
      this.playingId = playing.id
      this.playingSince = now
      return
    }
    const elapsed = now - this.playingSince
    const limit = playbackDeadlineMs(playing.text.length)
    if (elapsed <= limit) return
    if (this.lastPlaybackWarnId !== playing.id) {
      this.lastPlaybackWarnId = playing.id
      // Diagnostics carry only the id and lengths, never the spoken text.
      console.warn(`dsh-orb: playback stuck id=${playing.id} chars=${playing.text.length} elapsed=${Math.round(elapsed)}ms limit=${limit}ms; releasing queue`)
      debug(`playback-watchdog id=${playing.id} chars=${playing.text.length} elapsed=${Math.round(elapsed)} limit=${limit}`)
    }
    this.trace.mark('playback-watchdog', { playbackId: playing.id, outcome: 'timeout', hadPlayer: true })
    // Same wire shape as dispatch()'s stop effect: stop-speak always carries the id.
    this.link?.send({ type: 'stop-speak', id: playing.id })
    this.audioItems.delete(playing.id)
    this.apply({ type: 'playback-ended', id: playing.id })
    // apply() may already have started the next sentence; give it its own full window.
    this.trackPlaying(now)
    this.lastPlaybackWarnId = undefined
  }

  /**
   * Self-heal ladder for "microphone wanted but never open". A wanted closed mic gets a
   * forced listen every 5 s; after 3 attempts the child lifecycle is restarted, at most
   * once per 45 s cooldown. User intent (pinned, micEnabled, voice/tts settings) is kept.
   */
  private healMicrophone(now: number): void {
    if (!this.live || !this.micEnabled() || !this.deviceWanted() || this.micOpen) {
      this.micWantedSince = undefined
      this.micHealAttempts = 0
      this.nextMicHealAt = 0
      return
    }
    if (this.micWantedSince === undefined) {
      this.micWantedSince = now
      this.micHealAttempts = 0
      this.nextMicHealAt = now + MIC_REOPEN_AFTER_MS
      return
    }
    if (this.micHealAttempts >= MIC_HEAL_ATTEMPTS) {
      const coolingDown = this.lastSelfHealAt !== undefined && now - this.lastSelfHealAt < SELF_HEAL_COOLDOWN_MS
      if (coolingDown) {
        // Cooldown: keep nudging the child at the slow rate, never fork a new one per cycle.
        if (now < this.nextMicHealAt) return
        this.nextMicHealAt = now + MIC_REOPEN_AFTER_MS
        debug(`mic-watchdog cooldown relisten micKnown=${this.micKnown} mode=${this.mode}`)
        this.pushListen(true)
        return
      }
      // The cooldown is over and the mic is still closed: restart on the first poll, no
      // need to wait for another slow listen tick.
      this.lastSelfHealAt = now
      this.micWantedSince = undefined
      this.micHealAttempts = 0
      this.nextMicHealAt = 0
      console.warn(`dsh-orb: microphone still closed after ${MIC_HEAL_ATTEMPTS} listen requests; restarting the voice helper`)
      debug(`mic-watchdog restart micKnown=${this.micKnown} mode=${this.mode}`)
      this.trace.mark('mic-watchdog', { mode: this.mode, outcome: 'restart' })
      this.recoverWedgedChild('mic-not-opening')
      return
    }
    if (now < this.nextMicHealAt) return
    this.micHealAttempts += 1
    this.nextMicHealAt = now + MIC_REOPEN_AFTER_MS
    const message = `dsh-orb: microphone closed while listening is wanted; re-requesting listen (attempt ${this.micHealAttempts}/${MIC_HEAL_ATTEMPTS})`
    console.warn(message)
    debug(`mic-watchdog relisten attempt=${this.micHealAttempts} micKnown=${this.micKnown} mode=${this.mode}`)
    this.trace.mark('mic-watchdog', { mode: this.mode, outcome: 'relisten' })
    this.pushListen(true)
  }

  private resetLiveness(): void {
    this.playingId = undefined
    this.playingSince = 0
    this.lastPlaybackWarnId = undefined
    this.micWantedSince = undefined
    this.micHealAttempts = 0
    this.nextMicHealAt = 0
  }

  /**
   * Replace a wedged voice child with a fresh lifecycle without losing what the user chose.
   * Keeps pinned, settings and micEnabled; clears latches, playback and the restart budget.
   */
  private recoverWedgedChild(reason: string): void {
    if (this.closing) return
    debug(`self-heal restart reason=${reason} live=${this.live} agentBusy=${this.agentBusy} pinned=${this.pinned}`)
    this.clearPendingStops()
    this.clearVadBarge()
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    if (this.slowRetry) clearTimeout(this.slowRetry)
    this.slowRetry = undefined
    const old = this.link
    // Detach first so the old link's late exit cannot take down the replacement.
    this.link = undefined
    old?.close()
    this.live = false
    this.micOpen = false
    this.micKnown = false
    this.echoCancel = false
    this.device = false
    this.mode = 'off'
    this.activeSpeechId = undefined
    this.resetPlayback()
    this.audioItems.clear()
    this.setSpeech(false)
    this.speechBodyBusy = false
    this.silentPending = false
    this.setStopping(false)
    this.muted = false
    this.agentBusy = this.options.isTurnRunning?.() ?? this.agentBusy
    this.agentMismatchSince = undefined
    this.idle = createIdle()
    this.commandSeed = 300
    this.hold = false
    this.options.send({ type: 'voice-hold', hold: false })
    this.options.send({ type: 'voice-mode', mode: this.listenMode() })
    this.options.send({ type: 'voice-level', value: 0 })
    this.restarts = 0
    this.failed = false
    this.lastSelfHealAt = this.clockNow()
    this.resetLiveness()
    this.launchChild()
  }

  /** What the child was last told to listen for. Tests read this. */
  listenMode(): ListenMode {
    // 关麦或手机回合静音聆听时对外稳定报 off：页面 meter 熄灭，宿主也不会把任何列当成在听。
    return this.micEnabled() && !this.mobileQuiet() ? this.mode : 'off'
  }

  /** Whether the child has an open VAD speech segment. A reloaded page seeds its ASR lamp from this. */
  speaking(): boolean {
    return this.speechOpen
  }

  snapshot(): { hold: boolean, pinned: boolean, mode: ListenMode, queued: readonly string[] } {
    const view = queueView(this.queue)
    return {
      hold: this.hold,
      pinned: this.pinned,
      mode: this.listenMode(),
      queued: [
        ...view.playing ? [view.playing.text] : [],
        ...view.queued.map((item) => item.text),
      ],
    }
  }

  private onChild(message: unknown): void {
    const record = asRecord(message)
    const type = record?.type
    // 关麦时除设备状态、播放音频/结束回执外的语音事件一律不上报：子进程即使有迟到帧，
    // 也绝不会变成唤醒、电平、VAD 边沿、partial、stop-intent 或 utterance。
    const micEvent = type === 'wake' || type === 'speech' || type === 'barge-in' || type === 'level'
      || type === 'utterance' || type === 'partial' || type === 'stop-intent'
    if (micEvent && (!this.micEnabled() || this.mobileQuiet())) {
      if (type === 'utterance' || type === 'partial') {
        const lateId = typeof record?.speechId === 'string' ? record.speechId : undefined
        if (lateId) this.discardedSpeechIds.add(lateId)
      }
      if (type === 'speech') this.setSpeech(false)
      return
    }
    if (type === 'mic') {
      this.micKnown = true
      this.micOpen = record?.open === true
      this.echoCancel = record?.aec === true
      debug(`mic open=${this.micOpen} aec=${this.echoCancel}`)
      this.pushListen(false)
      return
    }
    if (type === 'wake') {
      this.onWake()
      return
    }
    if (type === 'speech') {
      // A late `speech: true` from a transcription mode that has already ended must not
      // pause the idle clock forever. A falling edge is what releases a listen change
      // that waited out the rest of the sentence.
      const open = record?.open === true
      if (open) this.speechBodyBusy = bodyBusy(this.queue)
      if (open) this.activeSpeechTurn = this.voiceTurn
      this.setSpeech(open && transcribing(this.mode))
      if (!open) this.pushListen(false)
      this.poll()
      return
    }
    if (type === 'barge-in') {
      // The child heard the user over the speaker and already stopped its own clip.
      // Dropping the queue here is what keeps the ball from starting the next sentence
      // on top of the person who just interrupted it.
      debug('barge-in: dropping the speaking queue')
      const speechId = typeof record?.speechId === 'string' ? record.speechId : undefined
      if (speechId) this.activeSpeechId = speechId
      const reason = record?.reason === 'keyword' ? 'keyword' as const : 'vad' as const
      this.activeSpeechTurn ??= this.voiceTurn
      this.trace.mark('barge-in', { speechId, turn: this.activeSpeechTurn, mode: reason })
      if (reason === 'keyword') this.apply({ type: 'stop' })
      else this.deferVadBarge(speechId)
      this.options.bargeIn?.({ speechId, turn: this.activeSpeechTurn, reason })
      return
    }
    if (type === 'level' && typeof record?.value === 'number') {
      // The child measures the same microphone the page is waiting on. Forward it only
      // while transcription is open; never during wake or playback.
      if (transcribing(this.mode)) {
        const value = Math.max(0, Math.min(1, record.value))
        this.options.send({ type: 'voice-level', value })
      }
      return
    }
    if (type === 'utterance' && typeof record?.text === 'string') {
      const speechId = typeof record?.speechId === 'string' ? record.speechId : undefined
      if (speechId && this.discardedSpeechIds.delete(speechId)) {
        this.trace.mark('muted-utterance-drop', { speechId, turn: this.activeSpeechTurn, outcome: 'dropped' })
        this.setSpeech(false)
        this.poll()
        return
      }
      if (speechId && this.stoppedSpeechIds.delete(speechId)) {
        this.trace.mark('stopped-utterance-drop', { speechId, turn: this.activeSpeechTurn, outcome: 'dropped' })
        this.poll()
        return
      }
      this.cancelPendingStop(speechId)
      if (isBackchannel(record.text)) {
        this.cancelVadBarge(speechId)
        if (speechId) this.acceptedBargeSpeechIds.delete(speechId)
        this.trace.mark('backchannel', { speechId, turn: this.activeSpeechTurn, accepted: false })
        this.setSpeech(false)
        this.poll()
        return
      }
      const alreadyAccepted = speechId ? this.acceptedBargeSpeechIds.delete(speechId) : false
      const forcedCommand = alreadyAccepted || this.acceptVadBarge(speechId)
      if (forcedCommand && speechId) this.acceptedBargeSpeechIds.delete(speechId)
      if (speechId !== this.activeSpeechId) this.activeSpeechTurn = this.voiceTurn
      if (speechId) this.activeSpeechId = speechId
      this.activeSpeechTurn ??= this.voiceTurn
      this.trace.mark('utterance', { speechId, turn: this.activeSpeechTurn, mode: typeof record.mode === 'string' ? record.mode : undefined })
      const settings = this.settings()
      if (isExplicitStop(record.text, [...settings.wakeWords, settings.interjectKeyword])) {
        this.consumeStopIntent(speechId, 'partial')
        return
      }
      const speechMs = typeof record.speechMs === 'number' ? record.speechMs : undefined
      const speechRms = typeof record.speechRms === 'number' ? record.speechRms : undefined
      this.onUtterance(record.text, forcedCommand ? 'command' : record.mode, record.keyword === true, speechId, this.activeSpeechTurn, speechMs, speechRms)
      return
    }
    if (type === 'partial' && typeof record?.text === 'string') {
      const speechId = typeof record.speechId === 'string' ? record.speechId : undefined
      if (speechId !== this.activeSpeechId) this.activeSpeechTurn = this.voiceTurn
      if (speechId) this.activeSpeechId = speechId
      this.activeSpeechTurn ??= this.voiceTurn
      this.trace.mark('partial', { speechId, turn: this.activeSpeechTurn })
      try {
        this.options.onPartialText?.(record.text)
      } catch {
        // Partial 旁路监听异常绝不能影响识别、打断与停止处理。
      }
      if (this.vadSpeechTurns.has(speechId ?? '')) {
        if (isBackchannel(record.text)) this.cancelVadBargeTimer(speechId)
        else this.acceptVadBarge(speechId)
      }
      this.deferPartialStop(speechId, record.text)
      return
    }
    if (type === 'stop-intent') {
      const speechId = typeof record?.speechId === 'string' ? record.speechId : undefined
      this.consumeStopIntent(speechId, 'keyword')
      return
    }
    if (type === 'audio' && typeof record?.id === 'string' && typeof record.pcm === 'string') {
      const id = record.id
      const meta = this.audioItems.get(id)
      this.options.audio?.({
        id,
        rate: Number(record.rate) || 24000,
        frames: Number(record.frames) || 0,
        pcm: record.pcm,
        ...(meta?.key === undefined ? {} : { key: meta.key }),
        ...(meta === undefined ? {} : { text: meta.text }),
      })
      return
    }
    if (type === 'playback' && typeof record?.id === 'string' && record.phase === 'end') {
      debug(`playback-end id=${record.id}`)
      this.audioItems.delete(record.id)
      this.apply({ type: 'playback-ended', id: record.id })
      this.poll()
    }
  }

  private consumeStopIntent(speechId: string | undefined, source: 'keyword' | 'partial'): void {
    this.cancelPendingStop(speechId)
    if (speechId && this.stoppedSpeechIds.has(speechId)) return
    if (speechId) {
      this.activeSpeechId = speechId
      this.stoppedSpeechIds.add(speechId)
    }
    this.activeSpeechTurn ??= this.voiceTurn
    this.trace.mark('intent-stop', { speechId, turn: this.activeSpeechTurn, mode: source, accepted: true })
    this.setStopping(this.agentBusy)
    this.apply({ type: 'stop' })
    this.options.stopTurn?.({ speechId, turn: this.activeSpeechTurn })
    this.poll()
  }

  private deferPartialStop(speechId: string | undefined, text: string): void {
    if (!speechId || this.stoppedSpeechIds.has(speechId)) return
    const settings = this.settings()
    const explicit = isExplicitStop(text, [...settings.wakeWords, settings.interjectKeyword])
    const existing = this.pendingStops.get(speechId)
    if (!explicit) {
      this.cancelPendingStop(speechId)
      return
    }
    if (existing?.text === text) return
    if (existing) clearTimeout(existing.timer)
    const timer = setTimeout(() => {
      this.pendingStops.delete(speechId)
      this.consumeStopIntent(speechId, 'partial')
    }, PARTIAL_STOP_DEBOUNCE_MS)
    timer.unref?.()
    this.pendingStops.set(speechId, { text, timer })
  }

  private cancelPendingStop(speechId: string | undefined): void {
    if (!speechId) return
    const pending = this.pendingStops.get(speechId)
    if (!pending) return
    clearTimeout(pending.timer)
    this.pendingStops.delete(speechId)
  }

  private clearPendingStops(): void {
    for (const pending of this.pendingStops.values()) clearTimeout(pending.timer)
    this.pendingStops.clear()
  }

  private deferVadBarge(speechId: string | undefined): void {
    if (!speechId) return
    const turn = this.activeSpeechTurn ?? this.voiceTurn
    this.vadSpeechTurns.set(speechId, turn)
    this.cancelVadBargeTimer(speechId)
    const timer = setTimeout(() => {
      this.vadBargeTimers.delete(speechId)
      this.acceptVadBarge(speechId)
    }, VAD_BARGE_DEBOUNCE_MS)
    timer.unref?.()
    this.vadBargeTimers.set(speechId, timer)
  }

  /** True when this VAD phrase is accepted as a command rather than a backchannel. */
  private acceptVadBarge(speechId: string | undefined): boolean {
    if (!speechId || this.vadSpeechTurns.get(speechId) !== this.voiceTurn) return false
    this.cancelVadBargeTimer(speechId)
    this.vadSpeechTurns.delete(speechId)
    this.acceptedBargeSpeechIds.add(speechId)
    this.trace.mark('vad-accepted', { speechId, turn: this.voiceTurn, accepted: true })
    this.apply({ type: 'stop' })
    this.poll()
    return true
  }

  private cancelVadBargeTimer(speechId: string | undefined): void {
    if (!speechId) return
    const timer = this.vadBargeTimers.get(speechId)
    if (timer) clearTimeout(timer)
    this.vadBargeTimers.delete(speechId)
  }

  private cancelVadBarge(speechId: string | undefined): void {
    this.cancelVadBargeTimer(speechId)
    if (speechId) this.vadSpeechTurns.delete(speechId)
  }

  private clearVadBarge(): void {
    for (const timer of this.vadBargeTimers.values()) clearTimeout(timer)
    this.vadBargeTimers.clear()
    this.vadSpeechTurns.clear()
    this.acceptedBargeSpeechIds.clear()
  }

  /**
   * Forward the VAD speech edge to the page's ASR lamp. The lamp means "this audio is being
   * fed to the recognizer", so a segment that opened before transcription ended must go dark
   * with the mode, and a repeated close must not send another message.
   */
  private setSpeech(open: boolean): void {
    if (this.speechOpen === open) return
    this.speechOpen = open
    this.options.send({ type: 'voice-speech', open })
  }

  private onWake(): void {
    if (!this.micEnabled() || this.mobileQuiet() || this.mode !== 'wake') return
    this.pinned = true
    this.options.send({ type: 'pin' })
    const reply = this.localReply(this.settings().wakeReply)
    // The reply is about to play in the same room; do not hand its tail to the recognizer.
    this.commandSeed = reply ? 0 : 300
    if (reply) this.apply({ type: 'local', text: reply })
    else this.pushListen(false)
    this.poll()
  }

  private onUtterance(text: string, tagged: unknown, keyword = false, speechId?: string, speechTurn?: number, speechMs?: number, speechRms?: number): void {
    const mode: ListenMode = tagged === 'command' || tagged === 'interject' ? tagged : this.mode
    const startedWithBody = this.speechBodyBusy
    this.speechBodyBusy = false
    this.setSpeech(false)
    if (mode !== 'command' && mode !== 'interject') return this.poll()
    const finishable = this.canFinish(mode)
    debug(`utterance mode=${mode} finishable=${finishable} keyword=${keyword} mic=${this.micOpen} stopping=${this.stopping} text=${text.slice(0, 60)}`)
    if (!finishable) return this.poll()
    const settings = this.settings()
    // 宿主侧最后一道噪声闸：即使子进程版本较旧或云端返回了幻觉文本，空白/纯标点、纯语气词、
    // 过短或低能量片段也不会变成用户回合或插话。停止词/退下口令/关键词/唤醒词不受影响。
    const noise = noiseReason(text, {
      keyword,
      wakeWords: settings.wakeWords,
      interjectKeyword: settings.interjectKeyword,
      dismissPhrases: settings.dismissPhrases,
      speechMs,
      speechRms,
      minSpeechMs: settings.minSpeechMs,
      minSpeechRms: settings.minSpeechRms,
    })
    if (noise !== undefined) {
      this.trace.mark('utterance-noise', { speechId, turn: speechTurn, mode, outcome: noise })
      debug(`utterance noise-dropped reason=${noise} mode=${mode} text=${text.slice(0, 60)}`)
      return this.poll()
    }
    if (mode === 'command') {
      const spoken = stripWakePrefix(text, settings.wakeWords)
      if (!spoken) return this.poll()
      // 唤醒前缀剥掉后剩下的如果只是语气词/噪声（例如「阿岚，啊」），也不能变成指令。
      const remainderNoise = noiseReason(spoken, {
        fromWake: true,
        wakeWords: settings.wakeWords,
        interjectKeyword: settings.interjectKeyword,
        dismissPhrases: settings.dismissPhrases,
        speechMs,
        speechRms,
        minSpeechMs: settings.minSpeechMs,
        minSpeechRms: settings.minSpeechRms,
      })
      if (remainderNoise !== undefined) {
        this.trace.mark('utterance-noise', { speechId, turn: speechTurn, mode, outcome: remainderNoise })
        return this.poll()
      }
      if (isDismiss(spoken, settings.dismissPhrases)) return this.dismiss()
      this.options.send({ type: 'voice-prompt', text: spoken })
      this.activity()
      return this.poll()
    }
    // interject：用原话判，不去唤醒词前缀。否则「你好大肥鱼，……」会被剥掉关键词。
    const spoken = text.trim()
    if (isDismiss(spoken, settings.dismissPhrases)) return this.dismiss()
    // While the agent is thinking or using tools there is no speaker echo to reject, so a
    // substantive final utterance is already enough: the user need not say «stop» or the
    // wake name first. During playback keep the acoustic/transcript keyword guard; the
    // separate VAD-accepted command path still handles ordinary speech over the speaker.
    // `keyword` also covers transcript mangling of the name itself.
    const direct = !startedWithBody && !bodyBusy(this.queue)
    const named = keyword || isInterject(spoken, settings.interjectKeyword)
    if (direct || named) {
      // dsh.165 的无播报态直接插话不需要唤醒词；代价是一点环境声被转写成短句就会打断。
      // 这里额外要求「实质指令」：非关键词文本去掉语气词/标点后要有足够信息量，
      // 纯附和（嗯/好的）已由 isBackchannel 处理，纯语气词（啊/哦/那个/诶）单独成句直接丢。
      if (!named && !isSubstantiveInstruction(spoken)) {
        this.trace.mark('interject-noise', { speechId, turn: speechTurn, outcome: 'dropped' })
        debug(`interject noise-dropped text=${spoken.slice(0, 60)}`)
        return this.poll()
      }
      return this.interject(spoken, speechId, speechTurn)
    }
    this.poll()
  }

  /** 开口之后出现了「硬性关掉」的情况，这句就不要了。只是执行结束、正文播完这种变化不算。 */
  private canFinish(mode: 'command' | 'interject'): boolean {
    if (!this.micEnabled() || this.mobileQuiet() || this.questionOpen || this.stopping || localBusy(this.queue) || !this.micOpen) return false
    return mode === 'command' ? this.commandEnabled() : this.interjectEnabled()
  }

  private commandEnabled(): boolean {
    if (!this.micEnabled() || this.mobileQuiet()) return false
    const settings = this.settings()
    return settings.commandEnabled && this.options.presence().asr
  }

  private interjectEnabled(): boolean {
    return this.commandEnabled() && normalizeUtterance(this.settings().interjectKeyword) !== ''
  }

  private dismiss(): void {
    debug(`dismiss busy=${this.agentBusy} live=${this.live}`)
    if (this.agentBusy) {
      this.muted = true
      this.setStopping(true)
      this.options.stopTurn?.({ speechId: this.activeSpeechId, turn: this.activeSpeechTurn })
    }
    this.apply({ type: 'stop' })
    const reply = this.localReply(this.settings().dismissReply)
    if (reply) this.apply({ type: 'local', text: reply })
    this.requestUnpin()
    this.poll()
  }

  private interject(text: string, speechId?: string, speechTurn?: number): void {
    debug(`interject busy=${this.agentBusy} live=${this.live}`)
    // The old turn is about to be cancelled. Re-entering transcription must not seed the
    // speaker tail of the task that is being stopped.
    this.commandSeed = 0
    if (this.agentBusy) {
      this.muted = true
      this.setStopping(true)
    }
    for (const key of this.seen.keys()) this.silencedSteps.add(stepOf(key))
    this.apply({ type: 'stop' })
    this.trace.mark('intent-interject', { speechId, turn: speechTurn, accepted: true })
    this.options.interject?.(text, { speechId, turn: speechTurn })
    this.poll()
  }

  /**
   * The hard interjection could not cancel the old turn. Undo the muted/stopping state
   * so the turn that is still running keeps speaking and listening.
   */
  resumeAfterInterjectFailure(): void {
    this.muted = false
    this.setStopping(false)
    this.commandSeed = 300
    this.silencedSteps.clear()
    if (!this.live) return
    this.pushListen(false)
    this.poll()
  }

  private onChildExit(link?: VoiceLink): void {
    // A replaced lifecycle closed this link; its late exit must not take the new one down.
    if (link !== undefined && link !== this.link) return
    debug(`child-exit closing=${this.closing} restarts=${this.restarts}`)
    this.link = undefined
    this.live = false
    this.micOpen = false
    this.micKnown = false
    this.echoCancel = false
    this.device = false
    this.setSpeech(false)
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    if (this.closing) return
    // The dead child will not send the playback end this queue is waiting for.
    // Clearing it here keeps the microphone from staying shut after a crash.
    this.resetPlayback()
    this.idle = createIdle()
    this.commandSeed = 300
    this.options.send({ type: 'voice-mode', mode: 'off' })
    this.restartChild()
  }

  /** A new lifecycle starts with no inherited queue, pin, speech edge, or restart budget. */
  private fresh(initial: { agentBusy?: boolean, questionOpen?: boolean }): void {
    this.closing = false
    this.restarts = 0
    this.failed = false
    if (this.slowRetry) clearTimeout(this.slowRetry)
    this.slowRetry = undefined
    this.pinned = false
    this.agentBusy = initial.agentBusy === true
    this.muted = false
    this.setStopping(false)
    this.agentMismatchSince = undefined
    this.lastSelfHealAt = undefined
    this.resetLiveness()
    this.questionOpen = initial.questionOpen === true
    this.setSpeech(false)
    this.speechBodyBusy = false
    this.micOpen = false
    this.micKnown = false
    this.echoCancel = false
    this.device = false
    this.discardedSpeechIds.clear()
    this.silentPending = false
    this.mode = 'off'
    this.commandSeed = 300
    this.hold = false
    this.idle = createIdle()
    this.assistantKey = undefined
    this.staleKeys.clear()
    // `seen` follows the displayed conversation, not the child lifecycle. Clearing it here
    // would make the first block update after a ball toggle replay a whole assistant answer.
    this.queue = createQueue(this.ttsOn())
    this.options.send({ type: 'voice-hold', hold: false })
    this.options.send({ type: 'voice-mode', mode: 'off' })
    this.options.send({ type: 'voice-level', value: 0 })
  }

  private launchChild(): void {
    if (this.live) return
    let link: VoiceLink | undefined
    try {
      link = this.options.open()
    } catch {
      link = undefined
    }
    if (link === undefined) {
      debug('launch failed: no link')
      this.failed = true
      this.mode = 'off'
      this.scheduleSlowRetry()
      return
    }
    this.live = true
    this.link = link
    debug(`launch ok tts=${this.ttsOn()}`)
    // A settings edit during a crash/restart may have changed whether speech is allowed.
    const enabled = this.ttsOn()
    if (enabled !== this.queue.enabled) this.queue = createQueue(enabled)
    // Messages and exits from a link that a later lifecycle replaced must be ignored.
    link.onMessage((message) => { if (this.link === link) this.onChild(message) })
    this.timer = setInterval(() => this.poll(), 250)
    this.timer.unref()
    link.onExit(() => this.onChildExit(link))
    this.pushConfigure()
    this.pushListen(true)
  }

  /** A crashed child gets a fresh process, up to the documented limit. */
  private restartChild(): void {
    if (this.closing) return
    this.restarts += 1
    if (this.restarts > RESTART_LIMIT) {
      this.failed = true
      this.mode = 'off'
      this.scheduleSlowRetry()
      return
    }
    this.launchChild()
  }

  /**
   * Keep a low-rate retry alive after the fast budget is spent. A missing model
   * download, an environment fix, or a one-off crash all heal on their own at the
   * next tick; a permanently broken install costs one fork every 30 seconds.
   */
  private scheduleSlowRetry(): void {
    if (this.closing || this.slowRetry !== undefined) return
    this.slowRetry = setTimeout(() => {
      this.slowRetry = undefined
      if (this.closing || this.live) return
      this.restarts = 0
      this.failed = false
      this.launchChild()
    }, SLOW_RETRY_MS)
    this.slowRetry.unref?.()
  }

  private resetPlayback(): void {
    this.queue = createQueue(this.ttsOn())
    this.playingId = undefined
    this.playingSince = 0
    this.lastPlaybackWarnId = undefined
    if (this.hold) {
      this.hold = false
      this.options.send({ type: 'voice-hold', hold: false })
    }
  }

  private requestUnpin(): void {
    if (!this.pinned) return
    this.pinned = false
    this.idle = createIdle()
    this.options.send({ type: 'unpin' })
    this.pushListen(false)
  }

  private apply(event: QueueEvent): void {
    const step = reduceQueue(this.queue, event)
    this.queue = step.state
    this.trackPlaying()
    this.dispatch(step.effects)
    this.syncHold()
    this.pushListen(false)
  }

  private dispatch(effects: readonly QueueEffect[]): void {
    for (const effect of effects) {
      debug(`dispatch ${effect.type} id=${effect.id}${effect.type === 'play' ? ` text=${effect.text.length}` : ''} link=${this.link !== undefined} live=${this.live}`)
      if (effect.type === 'play') {
        this.audioItems.set(effect.id, { key: this.assistantKey, text: effect.text })
        this.link?.send({ type: 'speak', id: effect.id, text: effect.text, ...(this.silent ? { silent: true } : {}) })
      } else {
        this.audioItems.clear()
        this.options.audioStop?.()
        this.link?.send({ type: 'stop-speak', id: effect.id })
      }
    }
  }

  private syncHold(): void {
    const hold = voiceHold(this.queue)
    if (hold === this.hold) return
    this.hold = hold
    this.options.send({ type: 'voice-hold', hold })
  }

  private pushConfigure(): void {
    this.link?.send({
      type: 'configure',
      settings: this.settings(),
      paths: this.options.paths?.(),
    })
  }

  private pushListen(force: boolean): void {
    const settings = this.settings()
    const presence = this.options.presence()
    // 收音开关优先于一切内部状态：关麦时稳定 off，setPinned/turn end/idle 都恢复不了聆听。
    const mode = this.micEnabled() && !this.mobileQuiet() ? listenMode({
      pinned: this.pinned,
      agentBusy: this.agentBusy,
      questionOpen: this.questionOpen,
      bodyBusy: bodyBusy(this.queue),
      localBusy: localBusy(this.queue),
      stopping: this.stopping,
      // An empty wake list means there is no wake word, even when the switch and the model are ready.
      wakeEnabled: settings.wakeEnabled && hasWakeWord(settings.wakeWords) && presence.wake,
      commandEnabled: this.commandEnabled(),
      interjectEnabled: this.interjectEnabled(),
      echoCancel: this.echoCancel,
      micOpen: this.micOpen,
    }) : 'off'
    // The user is mid-sentence. Leaving transcription now would drop it, so wait until
    // the child reports the edge closed. A hard close (question, reply, stop, mic, setting)
    // still switches immediately because canFinish is false.
    if ((this.mode === 'command' || this.mode === 'interject') && !transcribing(mode) && this.speechOpen && this.canFinish(this.mode)) return
    const device = this.deviceWanted(settings, presence)
    if (!force && mode === this.mode && device === this.device) return
    if (transcribing(this.mode) && !transcribing(mode)) this.setSpeech(false)
    const entering = transcribing(mode) && !transcribing(this.mode)
    let seedMs = entering ? this.commandSeed : 0
    // Only the switch right after a spoken reply uses zero. Later entries get the normal
    // pre-roll back, so the first syllable after an agent turn is not clipped.
    if (entering) this.commandSeed = 300
    // Audio buffered before a question card must not prefix the first sentence after it.
    if (!this.device && device) seedMs = 0
    this.mode = mode
    this.device = device
    this.link?.send({ type: 'listen', mode, seedMs, device })
    this.options.send({ type: 'voice-mode', mode })
    if (!transcribing(mode)) this.options.send({ type: 'voice-level', value: 0 })
  }

  private localReply(text: string): string {
    const reply = text.trim()
    if (!reply || !this.ttsOn()) return ''
    return reply
  }

  private ttsOn(): boolean {
    // The selected backend decides readiness: Qwen only needs its key, local needs
    // the downloaded files. An unready backend behaves exactly like the TTS switch off.
    return ttsReady(this.settings(), this.options.presence().tts)
  }

  private sample() {
    return {
      now: this.options.now(),
      pinned: this.pinned,
      agentBusy: this.agentBusy,
      questionOpen: this.questionOpen,
      playbackBusy: queueView(this.queue).playbackBusy,
      speechOpen: this.speechOpen,
      idleMs: this.settings().idleMs,
    }
  }
}

/** `b:${turn}:${step}:${index}` → `b:${turn}:${step}`. Any other key is returned unchanged. */
function stepOf(key: string): string {
  return /^b:\d+:\d+:\d+$/.test(key) ? key.slice(0, key.lastIndexOf(':')) : key
}

/** A leading wake word is not a command. An empty remainder is dropped by the caller. */
export function stripWakePrefix(text: string, words: readonly string[]): string {
  const spoken = text.trim()
  for (const word of words) {
    const phrase = word.trim()
    if (!phrase || !spoken.startsWith(phrase)) continue
    return spoken.slice(phrase.length).trim()
  }
  return spoken
}

/**
 * Fork the voice child when this install has one beside the host.
 * A test run does not start it; the voice tests pass their own script.
 */
export function openVoiceChild(): VoiceLink | undefined {
  if (process.env.NODE_TEST_CONTEXT) return undefined
  const built = fileURLToPath(new URL('../voice/child.js', import.meta.url))
  if (existsSync(built)) return forkChild(built, [])
  const source = fileURLToPath(new URL('../../voice/src/child.ts', import.meta.url))
  if (existsSync(source)) {
    return forkChild(source, ['--experimental-transform-types', '--disable-warning=ExperimentalWarning'])
  }
  return undefined
}

function forkChild(script: string, execArgv: string[]): VoiceLink {
  // The desktop host is the Electron binary in Node mode. The child must keep that
  // marker, or Electron opens another app window instead of running the script.
  const child = fork(script, [], {
    execArgv,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['pipe', 'pipe', 'inherit', 'ipc'],
  })
  return linkProcess(child)
}

/** NDJSON over a child process's stdin and stdout. Lines that arrive before a handler are kept. */
export function linkProcess(child: ChildProcess): VoiceLink {
  const pending: unknown[] = []
  let handler: ((message: unknown) => void) | undefined
  const exits = new Set<() => void>()
  let exited = false
  const finish = () => {
    if (exited) return
    exited = true
    for (const exit of exits) exit()
  }
  if (child.stdout) {
    const lines = createInterface({ input: child.stdout })
    lines.on('line', (line) => {
      if (!line.trim()) return
      let message: unknown
      try {
        message = JSON.parse(line) as unknown
      } catch {
        return
      }
      if (handler) handler(message)
      else pending.push(message)
    })
  }
  // A spawn failure may never produce `exit`. A closing child can also race a queued
  // listen/speak write and raise EPIPE on stdin instead of on the ChildProcess itself.
  // All three mean the link is gone; none may become an uncaught exception.
  child.once('error', finish)
  child.once('exit', finish)
  child.stdin?.on('error', finish)
  return {
    send(message) {
      if (exited || child.stdin === null || child.stdin.destroyed) return
      try {
        child.stdin.write(`${JSON.stringify(message)}\n`)
      } catch {
        finish()
      }
    },
    close() {
      child.kill()
    },
    onMessage(next) {
      handler = next
      const queued = pending.splice(0)
      for (const message of queued) next(message)
    },
    onExit(exit) {
      // The child may already have died between fork() and this registration. Defer so the
      // starting caller can finish wiring the link before the exit path runs.
      if (exited) queueMicrotask(exit)
      else exits.add(exit)
    },
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}
