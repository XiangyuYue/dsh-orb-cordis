/**
 * Voice child process.
 * One microphone is shared by wake and command; it is released when neither column
 * can run. SenseVoice decode runs on a worker thread. This thread resamples, mixes,
 * and runs VAD.
 */

import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { Worker } from 'node:worker_threads'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { contextFromFiles, keywordLines, STOP_KEYWORD_LABEL, stopKeywordLines, tokenizeKeyword } from './keywords.ts'
import { pinyin } from 'pinyin-pro'
import { LevelMeter } from './level.ts'
import { needsMicrophone, transcribing, wantsNativeCapture, type ListenMode } from './listen.ts'
import { isEcho, type SpokenLine } from './echo.ts'
import { speakQwen as startQwenSpeech, type QwenSpeech } from './qwen-tts.ts'
import { synthesizeCustom } from './custom-tts.ts'
import { DEFAULT_QWEN_SPEED, DEFAULT_QWEN_VOICE } from './qwen.ts'
import { isRecoverableSpeakerError } from './speaker.ts'
import { DEFAULT_TTS_VOLUME, scaledSample } from './volume.ts'
import { DEFAULT_MIN_SPEECH_MS, DEFAULT_MIN_SPEECH_RMS, noiseReason } from './noise.ts'
import { captureBinary, CpalCapture, NativeCapture, type CaptureFailure, type CaptureSource } from './capture.ts'
import { type VoiceSettings } from './settings.ts'
import { VoiceTrace } from './trace.ts'

/** 云端识别失败过一次之后，这一句改走本机模型重解。 */
interface Job {
  samples: Float32Array
  mode: ListenMode
  speechId: string
  from: number
  to: number
  keyword: boolean
  /** 原始 VAD 语音段（不含 pre-roll/补头）的时长毫秒与 RMS，用于噪声门槛。 */
  speechMs: number
  speechRms: number
  local?: boolean
}

const require = createRequire(import.meta.url)
const TARGET_RATE = 16000
const RING_SAMPLES = TARGET_RATE / 2

/** Label of the interject keyword inside the spotter's keyword list. */
const INTERJECT_LABEL = 'interject'

const VOICE_DEBUG_MARKER = join(tmpdir(), 'dsh-orb-voice-debug.on')
const VOICE_DEBUG_LOG = join(tmpdir(), 'dsh-orb-voice-debug.log')
/** 抓音看门狗：多久算一次「还有没有 PCM」，以及多久没 PCM 就判定卡死。 */
const MIC_WATCH_MS = 1000
const MIC_STALL_MS = 4000
/** 心跳行（含峰值）的间隔：零值流只能从这条线看出来。 */
const MIC_HEARTBEAT_MS = 10_000
/** 起播后多久检查一次「这条流里到底有没有声音」。 */
const MIC_STARTUP_MS = 2000
/** 低于这个峰值就当设备在给零值流：真人房间的底噪也比它高一个数量级。 */
const MIC_SILENT_PEAK = 0.002
/** 长时间卡死/反复失败后的慢重试间隔：不放弃，也不高频抢设备。 */
const MIC_SLOW_RETRY_MS = 15_000
/** 系统明确拒绝麦克风权限后的慢探测间隔。 */
const MIC_DENIED_RETRY_MS = 30_000
/** 换源时等待旧 helper 自行退出的上限；超时也绝不和旧进程同时抢设备。 */
const MIC_LAUNCH_EXIT_WAIT_MS = 800
/** 记住最近这么多个播放 id 的终结回执，防止迟到回调重复发 end。 */
const PLAYBACK_RECEIPTS_LIMIT = 128
/** 噪声门：低于这个峰值（约 -34 dBFS）的帧不算人声。 */
const NOISE_GATE_PEAK = 0.02
/**
 * 起句门槛：连续这么多帧超过噪声门才算「开口」。
 * 键盘敲击是 1–2 帧的宽带脉冲，真正的说话能持续几十帧以上。
 */
const OPEN_VOICE_RUN = 3

/** 百炼语音识别：和 TTS 共用同一把 key，走就是同一份账单。 */
const CLOUD_ASR_URL = 'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation'
const CLOUD_ASR_MODEL = 'qwen3-asr-flash'
/** 云端最多等这么久；超时就退回本机模型，宁可略慢也不能丢一句话。 */
const CLOUD_ASR_TIMEOUT_MS = 6000

/** Opt-in tracing shared with the host; inert unless the marker file exists. */
function debug(message: string): void {
  if (!existsSync(VOICE_DEBUG_MARKER)) return
  try {
    appendFileSync(VOICE_DEBUG_LOG, `${new Date().toISOString()} child ${message}\n`)
  } catch {
    // Diagnostics must never take speech down.
  }
}

interface ConfigureMessage {
  readonly type: 'configure'
  readonly settings?: VoiceSettings
  readonly paths?: {
    readonly kws?: string
    readonly asrModel?: string
    readonly asrTokens?: string
    readonly asrVad?: string
    readonly tts?: string
    readonly onlineEncoder?: string
    readonly onlineDecoder?: string
    readonly onlineJoiner?: string
    readonly onlineTokens?: string
  }
}

const writeProtocol = (message: unknown) => {
  // A pipe buffers process.stdout, so the host would not see a wake or a
  // playback edge until the buffer filled. The protocol is one line at a time.
  writeSync(1, `${JSON.stringify(message)}\n`)
}

/** Test-only sink; production keeps writing one JSON line to fd 1. */
let emitSink: ((message: unknown) => void) | undefined
export function setChildEmitSink(sink: ((message: unknown) => void) | undefined): void {
  emitSink = sink
}
const emit = (message: unknown) => {
  if (emitSink) emitSink(message)
  else writeProtocol(message)
}

/** Exactly-once terminal receipt for playback ids (bounded memory, newest ids kept). */
export class PlaybackReceipts {
  private readonly ended = new Set<string>()
  private readonly order: string[] = []

  constructor(private readonly limit = PLAYBACK_RECEIPTS_LIMIT) {}

  /** Returns true only for the first terminal receipt of this playback id. */
  claim(id: string): boolean {
    if (this.ended.has(id)) return false
    this.ended.add(id)
    this.order.push(id)
    while (this.order.length > this.limit) {
      const oldest = this.order.shift()
      if (oldest !== undefined) this.ended.delete(oldest)
    }
    return true
  }

  has(id: string): boolean {
    return this.ended.has(id)
  }
}

const fail = (error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  process.stderr.write(`dsh-orb voice: ${message}\n`)
}

class Ring {
  private readonly samples = new Float32Array(RING_SAMPLES)
  private writeAt = 0
  private filled = 0

  push(chunk: Float32Array): void {
    for (let i = 0; i < chunk.length; i += 1) {
      this.samples[this.writeAt] = chunk[i] ?? 0
      this.writeAt = (this.writeAt + 1) % RING_SAMPLES
      if (this.filled < RING_SAMPLES) this.filled += 1
    }
  }

  /** The newest `ms` of audio, in order. */
  last(ms: number): Float32Array {
    const count = Math.min(this.filled, Math.round((TARGET_RATE * ms) / 1000))
    const out = new Float32Array(count)
    const start = (this.writeAt - count + RING_SAMPLES) % RING_SAMPLES
    for (let i = 0; i < count; i += 1) out[i] = this.samples[(start + i) % RING_SAMPLES] ?? 0
    return out
  }

  /** Forget pre-playback audio, so the next command does not inherit the speaker's echo. */
  clear(): void {
    this.writeAt = 0
    this.filled = 0
  }
}

class VadEar {
  private detector: { acceptWaveform(samples: Float32Array): void, isDetected(): boolean, isEmpty(): boolean, front(copy: boolean): { start: number, samples: Float32Array }, pop(): void, flush(): void, reset(): void }
  // 50 ms input chunks keep reset/segment boundaries stable for short commands;
  // 512-sample chunks intermittently skip every other utterance after resets.
  private readonly frameSize = 800
  private readonly padSamples: number
  private readonly minSilenceSamples: number
  private absFed = 0
  private carry = new Float32Array(0)
  private history: { abs: number, samples: Float32Array }[] = []
  private lastEnd = -Infinity
  private detected = false
  private preroll: Float32Array | undefined
  /** True while the VAD has an open phrase; the keyword spotter only arms inside one. */
  get speaking(): boolean {
    return this.detected
  }
  private readonly onSpeech: (open: boolean) => void
  private readonly onSegment: (samples: Float32Array, speech: { durationMs: number, rms: number }) => void

  constructor(vad: VadEar['detector'], padSeconds: number, minSilence: number, onSpeech: (open: boolean) => void, onSegment: (samples: Float32Array, speech: { durationMs: number, rms: number }) => void) {
    this.detector = vad
    this.padSamples = Math.round(padSeconds * TARGET_RATE)
    this.minSilenceSamples = Math.round(minSilence * TARGET_RATE)
    this.onSpeech = onSpeech
    this.onSegment = onSegment
  }

  /** Keep the audio from just before the switch, and attach it to the next phrase only. */
  seed(samples: Float32Array): void {
    if (samples.length === 0) return
    this.preroll = samples
  }

  push(samples: Float32Array): void {
    if (samples.length === 0) return
    this.history.push({ abs: this.absFed, samples })
    this.absFed += samples.length
    const all = this.carry.length ? concat(this.carry, samples) : samples
    let index = 0
    for (; index + this.frameSize <= all.length; index += this.frameSize) {
      this.detector.acceptWaveform(all.subarray(index, index + this.frameSize))
      this.noteDetected()
      this.drain()
    }
    this.carry = all.slice(index)
    this.trim()
  }

  private noteDetected(): void {
    const now = this.detector.isDetected()
    if (now === this.detected) return
    this.detected = now
    // Both edges matter: the host uses the close edge to unpause its idle clock even
    // when the segment was too short to produce an utterance.
    this.onSpeech(now)
  }

  /**
   * The mode left transcription while the user may still be talking. Keep the phrase
   * that is already open — it was captured while listening was on — then clear state.
   */
  flush(): void {
    if (!this.detected) {
      this.reset()
      return
    }
    this.detector.flush()
    this.drain()
    this.reset()
  }

  /** The listening mode changed away from commands. Drop state that must not leak into the next phrase. */
  reset(): void {
    const wasSpeaking = this.detected
    this.detected = false
    this.preroll = undefined
    this.carry = new Float32Array(0)
    this.history = []
    this.lastEnd = -Infinity
    // Discard a segment the old mode had already produced; it must not become an utterance
    // after the mode changed.
    while (!this.detector.isEmpty()) this.detector.pop()
    this.detector.reset()
    if (wasSpeaking) this.onSpeech(false)
  }

  private drain(): void {
    while (!this.detector.isEmpty()) {
      const segment = this.detector.front(false)
      const start = segment.start
      const end = start + segment.samples.length
      let speech = segment.samples
      const gap = start - this.lastEnd
      const needsPad = this.padSamples > 0 && (this.lastEnd === -Infinity || gap >= this.minSilenceSamples)
      if (this.preroll && this.preroll.length > 0) {
        speech = concat(this.preroll, speech)
        this.preroll = undefined
      } else if (needsPad) {
        const head = this.slice(Math.max(0, start - this.padSamples), start)
        if (head.length) speech = concat(head, segment.samples)
      }
      this.lastEnd = end
      // 噪声门槛只统计 VAD 自己产出的原始语音段：不含 pre-roll/补头，也不含尾部静音。
      // 直接复用已有 PCM，不另做重采样或第二次扫描。
      const raw = segment.samples
      let sum = 0
      for (let i = 0; i < raw.length; i += 1) {
        const sample = raw[i] ?? 0
        sum += sample * sample
      }
      const speechMs = raw.length / TARGET_RATE * 1000
      const speechRms = raw.length > 0 ? Math.sqrt(sum / raw.length) : 0
      // Front() is only valid until Pop/Reset. enqueue() copies the samples
      // synchronously, so finish that copy before invalidating the native view.
      this.onSegment(speech, { durationMs: speechMs, rms: speechRms })
      this.detector.pop()
      // sherpa VAD otherwise stops opening after four drained segments even
      // though PCM keeps arriving. enqueue() has copied the samples, so the
      // native detector can be reset without invalidating the ASR job.
      this.detector.reset()
      // Reset also restarts the native sample timeline. Keeping the old
      // absolute offsets would make the next segment's gap negative and its
      // preroll come from an unrelated earlier utterance.
      this.absFed = 0
      this.history = []
      this.lastEnd = -Infinity
      this.preroll = undefined
    }
  }

  private slice(from: number, to: number): Float32Array {
    const parts: Float32Array[] = []
    for (const chunk of this.history) {
      const start = Math.max(chunk.abs, from)
      const end = Math.min(chunk.abs + chunk.samples.length, to)
      if (end > start) parts.push(chunk.samples.subarray(start - chunk.abs, end - chunk.abs))
    }
    return concat(...parts)
  }

  private trim(): void {
    const keepFrom = this.absFed - (30 + 0.3 + 1) * TARGET_RATE
    while (this.history.length > 0) {
      const first = this.history[0]
      if (!first || first.abs + first.samples.length >= keepFrom) break
      this.history.shift()
    }
  }
}

function concat(...parts: Float32Array[]): Float32Array {
  let total = 0
  for (const part of parts) total += part.length
  const out = new Float32Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

interface Native {
  sherpa: any
  cpal: any
}

function loadNative(): Native | undefined {
  try {
    return { sherpa: require('sherpa-onnx-node'), cpal: require('node-cpal') }
  } catch (error) {
    fail(error)
    return undefined
  }
}

export interface EngineDeps {
  startQwen?: typeof startQwenSpeech
  synthesizeCustom?: typeof synthesizeCustom
  playPcm?: typeof playPcm
  playStream?: typeof createStreamPlayer
}

interface ArmedPlayback {
  id: string
  token: number
  finish(stopped: boolean): void
  /** Local TTS worker job key, so a cancelled synth cannot leak its pending callback. */
  ttsJob?: number
}

export class Engine {
  private mode: ListenMode = 'off'
  private settings: VoiceSettings | undefined
  private paths: ConfigureMessage['paths']
  private readonly ring = new Ring()
  private kws: any
  private kwsStream: any
  private kwsKey = ''
  /** 唤醒词的标签集合；插话词与唤醒词拼音相同时，命中后按模式分流。 */
  private kwsWakeLabels = new Set<string>()
  private kwsSharedInterject = false
  private lastWake = 0
  /** The acoustic keyword spotter fired inside the open phrase; the ASR text need not repeat it. */
  private armedKeyword = false
  private vad: VadEar | undefined
  private worker: Worker | undefined
  private onlineWorker: Worker | undefined
  private workerReady = false
  private jobs: Job[] = []
  private decoding = false
  private jobId = 0
  /** 当前真正在跑的识别任务；取消/关麦后旧结果回来时不会误清解码标志或复活任务。 */
  private activeJobId: number | undefined
  /** 关麦时中止在途的云端识别。 */
  private cloudAbort: AbortController | undefined
  /** 收音开关：true 时 PCM 在进入 KWS/VAD/ASR 之前就被丢弃，缓冲全部复位。 */
  private micMuted = false
  private readonly pending = new Map<number, { mode: ListenMode, speechId: string, from: number, to: number, keyword: boolean, speechMs: number, speechRms: number }>()
  /** The mode at the moment this utterance opened. command and interject share one segment. */
  private segmentMode: ListenMode = 'off'
  /** Correlates this VAD phrase with ASR, host intent and the resulting Agent turn. */
  private segmentSpeechId: string | undefined
  private readonly trace = new VoiceTrace('child')
  private capture: CaptureSource | undefined
  /** False until the host's first listen, so a restart during a question card does not flash the mic. */
  private hostDevice = false
  /** Which source backs the current capture. A mode change can swap it. */
  private captureKind: 'native' | 'cpal' | undefined
  /** Once native capture cannot be used, this process stays on node-cpal. */
  private useCpalUntil = 0
  /** node-cpal reported pure silence; use the capture helper even in wake mode. */
  private forceNative = false
  /** Native capture has been ready at least once; a failure after that is retried. */
  private nativeReady = false
  private captureFailures: number[] = []
  private relaunchTimer: ReturnType<typeof setTimeout> | undefined
  private retryReason: 'denied' | 'failure' | 'slow' | 'native-backoff' | undefined
  /** Bumped on every source swap/stop so stale callbacks from an old helper are ignored. */
  private micGen = 0
  /** Delayed spawn waiting for the previous helper process to leave the device. */
  private launchTimer: ReturnType<typeof setTimeout> | undefined
  private launchPending: 'native' | 'cpal' | undefined
  private retiring: NativeCapture | undefined
  private lastMicAttemptAt = 0
  private micOpen: boolean | undefined
  private readonly dps: EngineDeps = {}
  private readonly receipts = new PlaybackReceipts()
  /**
   * 抓音会静默卡死：helper 进程还在、CPU 归零、一个采样也不出，也没有任何错误事件。
   * 那时候唤醒词永远命不中、面板也没有任何提示——只能靠「多久没收到 PCM」发现。
   */
  private lastPcmAt = 0
  private pcmSamples = 0
  private micWatch: ReturnType<typeof setInterval> | undefined
  private stallRestarts: number[] = []
  private heartbeatAt = 0
  /** 心跳窗口内的峰值：有采样不等于有声音，零值流只能靠峰值认出来。 */
  private peakSinceHeartbeat = 0
  private silentHeartbeats = 0
  private startupPeak = 0
  /** 连续多少帧过门限：用来把键盘敲击这种 1–2 帧的脉冲和真正的说话区分开。 */
  private voiceRun = 0
  /** 开口之前暂时扣下的帧：判定开口后补回去，避免吃掉字头。 */
  private pendingFrames: Float32Array[] = []
  private startupChecked = false
  private sourceStartedAt = 0
  private spoken: SpokenLine[] = []
  private audioHost: any
  private ttsWorker: Worker | undefined
  private readonly ttsWait = new Map<number, (message: { samples?: ArrayBuffer, sampleRate?: number, error?: string }) => void>()
  private ttsSeq = 0
  private speakToken = 0
  /** A segment accepted by the synthesizer and not yet handed to the speaker. */
  private armed: ArmedPlayback | undefined
  private player: { stop(): void } | undefined
  /** 播报期间等待用户持续说话，确认是打断而不是回声残留。 */
  private bargeInTimer: ReturnType<typeof setTimeout> | undefined
  /** The cloud request for the current sentence, so a stop can close it. */
  private qwen: QwenSpeech | undefined
  /** Smoothed microphone level for the input meter. Commands only; never wake or playback. */
  private readonly meter = new LevelMeter()

  constructor(private readonly native: Native, deps: EngineDeps = {}) {
    this.dps = deps
  }

  /** Emit the one terminal receipt for a playback id, no matter how late its callbacks arrive. */
  private endPlayback(id: string, stopped: boolean): void {
    if (!this.receipts.claim(id)) return
    emit({ type: 'playback', id, phase: 'end', ...(stopped ? { stopped: true } : {}) })
  }

  configure(message: ConfigureMessage): void {
    this.settings = message.settings
    this.paths = message.paths
    // 收音开关随 configure 同步：关闭时立刻复位 VAD/KWS/ASR 缓冲，开麦时清掉关麦期间的一切残留。
    if (this.settings?.micEnabled === false) this.applyMicMute(true)
    else if (this.settings?.micEnabled === true) this.applyMicMute(false)
    // 上次已经证明这台机器的 node-cpal 只会给零值流，就别再拿一条哑流去等唤醒词。
    this.readCaptureState()
    debug(`configure backend=${this.settings?.ttsBackend ?? 'local'} key=${this.settings?.qwenApiKey?.trim() ? 'yes' : 'no'} voice=${this.settings?.qwenVoice ?? ''} speed=${this.settings?.qwenSpeed ?? ''} volume=${this.settings?.ttsVolume ?? DEFAULT_TTS_VOLUME} tts=${this.settings?.ttsEnabled === true}`)
    // Build the recognizers before the microphone callback starts. Loading them
    // on the audio thread makes CoreAudio drop the stream.
    this.ensureKws()
    this.ensureAsr()
    // Releasing the device when both listening columns are off is what clears the
    // macOS microphone indicator. It also stops paying for an open input stream.
    this.syncMic()
  }

  listen(mode: ListenMode, seedMs: number, device = true): void {
    // 关麦期间无论宿主发来什么聆听模式，子进程都只认 off，且不占设备。
    if (this.micMuted) {
      mode = 'off'
      device = false
    }
    const previous = this.mode
    this.mode = mode
    const wasTranscribing = transcribing(previous)
    const nowTranscribing = transcribing(mode)
    if (previous !== mode) debug(`listen ${previous}->${mode} device=${device}`)
    if (wasTranscribing && !nowTranscribing) {
      // Playback just ended under a collapsed ball, or listen turned off mid-sentence.
      // Keep the phrase the user already spoke instead of dropping it with the mode.
      // 关麦是唯一例外：正在说的那一段直接作废，不得稍后补发。
      if (this.micMuted) this.vad?.reset()
      else this.vad?.flush()
      emit({ type: 'level', value: 0 })
    }
    if (mode === 'wake' && previous !== 'wake' && this.kws && this.kwsStream) this.kws.reset(this.kwsStream)
    // Leaving wake stops the wake phrase from being spotted again until the next raise.
    if (previous === 'wake' && mode !== 'wake' && this.kws && this.kwsStream) this.kws.reset(this.kwsStream)
    if (mode !== 'interject') this.armedKeyword = false
    if (!wasTranscribing && nowTranscribing) {
      this.meter.reset()
      if (seedMs > 0) this.vad?.seed(this.ring.last(seedMs))
    }
    this.hostDevice = device
    this.syncMic()
  }

  /**
   * 只合成、不响（手机发起的回合用）。
   *
   * 音量置 0 而不是跳过播放：音频仍然要过 `mirrorAudio` 送给出箱，手机那边才有声音；
   * 跳过播放会让手机也一起哑掉——那不是解耦，是把两边都关掉。
   */
  private speakSilent = false

  speak(id: string, text: string, silent = false): void {
    this.speakSilent = silent
    // The host normally serializes sentences, but a new command can arrive while an old
    // player is still draining. Make the new sentence the only audio before it starts.
    this.stopSpeak()
    const token = ++this.speakToken
    debug('speak id=' + id + ' backend=' + (this.settings?.ttsBackend ?? 'local') + ' chars=' + text.length)
    this.cancelQwen()
    if (this.settings?.ttsBackend === 'qwen') {
      this.speakWithQwen(id, text, token)
      return
    }
    if (this.settings?.ttsBackend === 'custom') {
      this.speakWithCustom(id, text, token)
      return
    }
    const speed = this.settings?.ttsSpeed ?? 1.5
    const volume = this.speakSilent ? 0 : (this.settings?.ttsVolume ?? DEFAULT_TTS_VOLUME)
    const worker = this.ensureTts()
    if (!worker) {
      debug('local id=' + id + ' no-worker')
      emit({ type: 'playback', id, phase: 'start' })
      this.endPlayback(id, false)
      return
    }
    const job = ++this.ttsSeq
    let rawPlayer: { stop(): void } | undefined
    let handle: { stop(): void } | undefined
    let line: { text: string, startedAt: number, endedAt: number | undefined } | undefined
    let finalized = false
    const finish = (stopped: boolean): void => {
      if (finalized) return
      finalized = true
      if (this.armed?.token === token) this.armed = undefined
      if (handle && this.player === handle) this.player = undefined
      this.ttsWait.delete(job)
      if (line) line.endedAt = Date.now()
      this.ring.clear()
      this.endPlayback(id, stopped)
    }
    handle = {
      stop: () => {
        try { rawPlayer?.stop() } finally { finish(true) }
      },
    }
    this.armed = { id, token, finish, ttsJob: job }
    worker.postMessage({ id: job, text, speed })
    this.ttsWait.set(job, (message) => {
      if (token !== this.speakToken) return
      if (this.armed?.token === token) this.armed = undefined
      const samples = message.samples ? new Float32Array(message.samples) : new Float32Array(0)
      const sampleRate = message.sampleRate ?? 22050
      if (message.error || samples.length === 0) {
        debug('local id=' + id + ' error=' + String(message.error ?? 'empty') + ' samples=' + samples.length)
        if (message.error) fail(new Error(message.error))
        emit({ type: 'playback', id, phase: 'start' })
        finish(false)
        return
      }
      emit({ type: 'playback', id, phase: 'start' })
      debug('local id=' + id + ' play samples=' + samples.length + ' rate=' + sampleRate)
      this.mirrorAudio(id, samples, sampleRate)
      try {
        const started = { text, startedAt: Date.now(), endedAt: undefined as number | undefined }
        line = started
        this.noteSpoken(started)
        rawPlayer = (this.dps.playPcm ?? playPcm)(this.native.cpal, this.ensureHost(), samples, sampleRate, volume, (stopped) => finish(stopped))
        if (!finalized) this.player = handle
      } catch (error) {
        fail(error)
        this.ring.clear()
        finish(true)
      }
    })
  }

  /**
   * One queued sentence on the user's own HTTP TTS (Feiyu and anything with the same shape).
   *
   * The service is job-based, so this waits for the whole WAV before it starts speaking — a
   * sentence therefore begins a little later than on the streaming backends, but it never
   * half-plays a clip the service is still generating. A newer sentence bumps `speakToken` and
   * this one drops its audio instead of talking over it.
   */
  private speakWithCustom(id: string, text: string, token: number): void {
    const settings = this.settings
    const baseUrl = settings?.customBaseUrl ?? ''
    debug('custom id=' + id + ' url=' + baseUrl + ' chars=' + text.length)
    if (!baseUrl.trim() || !text.trim()) {
      debug('custom id=' + id + ' skipped empty')
      this.endPlayback(id, false)
      return
    }
    const volume = this.speakSilent ? 0 : (settings?.ttsVolume ?? DEFAULT_TTS_VOLUME)
    let rawPlayer: { stop(): void } | undefined
    let handle: { stop(): void } | undefined
    let line: { text: string, startedAt: number, endedAt: number | undefined } | undefined
    let finalized = false
    const finish = (stopped: boolean): void => {
      if (finalized) return
      finalized = true
      if (this.armed?.token === token) this.armed = undefined
      if (handle && this.player === handle) this.player = undefined
      if (line) line.endedAt = Date.now()
      this.ring.clear()
      this.endPlayback(id, stopped)
    }
    handle = {
      stop: () => {
        try { rawPlayer?.stop() } finally { finish(true) }
      },
    }
    this.armed = { id, token, finish }
    void (this.dps.synthesizeCustom ?? synthesizeCustom)({
      baseUrl,
      apiKey: settings?.customApiKey ?? '',
      voice: settings?.customVoice ?? 'feiyu',
      style: settings?.customStyle ?? 'cute',
    }, text).then((audio) => {
      if (token !== this.speakToken) return
      if (this.armed?.token === token) this.armed = undefined
      if (audio.samples.length === 0) {
        debug('custom id=' + id + ' empty audio')
        emit({ type: 'playback', id, phase: 'start' })
        finish(false)
        return
      }
      const started = { text, startedAt: Date.now(), endedAt: undefined as number | undefined }
      line = started
      this.noteSpoken(started)
      debug('custom id=' + id + ' play samples=' + audio.samples.length + ' rate=' + audio.sampleRate)
      this.mirrorAudio(id, audio.samples, audio.sampleRate)
      try {
        emit({ type: 'playback', id, phase: 'start' })
        rawPlayer = (this.dps.playPcm ?? playPcm)(this.native.cpal, this.ensureHost(), audio.samples, audio.sampleRate, volume, (stopped) => finish(stopped))
        if (!finalized) this.player = handle
      } catch (error) {
        fail(error)
        this.ring.clear()
        finish(true)
      }
    }).catch((error: unknown) => {
      debug('custom id=' + id + ' error ' + (error instanceof Error ? error.message : String(error)))
      if (token !== this.speakToken) return
      if (this.armed?.token === token) this.armed = undefined
      fail(error instanceof Error ? error : new Error(String(error)))
      finish(true)
    })
  }

  /**
   * One queued sentence on the cloud backend. Voice and speed are read here, so a
   * settings change reaches the next sentence and never the one already speaking.
   */
  private speakWithQwen(id: string, text: string, token: number): void {
    const apiKey = this.settings?.qwenApiKey ?? ''
    debug('qwen id=' + id + ' key=' + (apiKey.trim() ? 'yes' : 'no') + ' chars=' + text.length)
    if (!apiKey.trim() || !text.trim()) {
      debug('qwen id=' + id + ' skipped empty')
      this.endPlayback(id, false)
      return
    }
    const voice = this.settings?.qwenVoice ?? DEFAULT_QWEN_VOICE
    const speed = this.settings?.qwenSpeed ?? DEFAULT_QWEN_SPEED
    const volume = this.speakSilent ? 0 : (this.settings?.ttsVolume ?? DEFAULT_TTS_VOLUME)
    let player: StreamPlayer | undefined
    let handle: { stop(): void } | undefined
    let line: { text: string, startedAt: number, endedAt: number | undefined } | undefined
    let job: QwenSpeech | undefined
    let settled = false
    let finalized = false
    const mirrored: Float32Array[] = []
    let mirroredRate = 24000
    const finish = (stopped: boolean): void => {
      if (finalized) return
      finalized = true
      debug('qwen id=' + id + ' finish stopped=' + stopped + ' player=' + (player !== undefined))
      if (handle && this.player === handle) this.player = undefined
      if (this.qwen === job) this.qwen = undefined
      if (this.armed?.token === token) this.armed = undefined
      if (line) line.endedAt = Date.now()
      this.ring.clear()
      this.endPlayback(id, stopped)
    }
    handle = {
      stop: () => {
        try { player?.stop() } finally { finish(true) }
      },
    }
    this.armed = { id, token, finish }

    job = (this.dps.startQwen ?? startQwenSpeech)({
      text,
      apiKey,
      voice,
      speed,
      onAudio: (samples, sampleRate) => {
        if (token !== this.speakToken) return
        mirrored.push(samples)
        mirroredRate = sampleRate
        if (!player) {
          if (this.armed?.token === token) this.armed = undefined
          try {
            player = (this.dps.playStream ?? createStreamPlayer)(this.native.cpal, this.ensureHost(), sampleRate, volume, (stopped) => finish(stopped))
          } catch (error) {
            fail(error)
            if (this.armed?.token === token) this.armed = undefined
            job?.cancel()
            finish(true)
            return
          }
          if (finalized) return
          this.player = handle
          debug('qwen id=' + id + ' first-audio rate=' + sampleRate + ' first=' + samples.length)
          const started = { text, startedAt: Date.now(), endedAt: undefined as number | undefined }
          line = started
          this.noteSpoken(started)
          emit({ type: 'playback', id, phase: 'start' })
        }
        if (!finalized) player.push(samples)
      },
      onDone: () => {
        if (token !== this.speakToken) return
        debug('qwen id=' + id + ' done player=' + (player !== undefined))
        settled = true
        if (this.qwen === job) this.qwen = undefined
        if (this.armed?.token === token) this.armed = undefined
        const frames = mirrored.reduce((sum, chunk) => sum + chunk.length, 0)
        const merged = new Float32Array(frames)
        let offset = 0
        for (const chunk of mirrored) {
          merged.set(chunk, offset)
          offset += chunk.length
        }
        this.mirrorAudio(id, merged, mirroredRate)
        if (player) player.end()
        else finish(false)
      },
      onRetry: (message, attempt) => {
        debug('qwen id=' + id + ' retry=' + attempt + ' ' + message.slice(0, 80))
      },
      onError: (message) => {
        if (token !== this.speakToken) return
        debug('qwen id=' + id + ' error ' + message.slice(0, 120))
        settled = true
        if (this.qwen === job) this.qwen = undefined
        if (this.armed?.token === token) this.armed = undefined
        fail(new Error(message))
        if (player) player.stop()
        finish(true)
      },
    })
    this.qwen = job
    if (settled) {
      job.cancel()
      if (this.qwen === job) this.qwen = undefined
    }
  }

  private cancelQwen(): void {
    const job = this.qwen
    this.qwen = undefined
    job?.cancel()
  }

  /** Mirror the already-synthesized PCM; the host, not the phone, owns the WAV outbox. */
  private mirrorAudio(id: string, samples: Float32Array, sampleRate: number): void {
    if (samples.length === 0) return
    const pcm = Buffer.alloc(samples.length * 2)
    for (let index = 0; index < samples.length; index += 1) {
      const value = Math.max(-1, Math.min(1, samples[index] ?? 0))
      pcm.writeInt16LE(Math.round(value * 32767), index * 2)
    }
    emit({ type: 'audio', id, rate: sampleRate, frames: samples.length, pcm: pcm.toString('base64') })
  }

  /**
   * 语音打断：播报时用户开口，就停掉喇叭把这句话接过来。
   *
   * 抓音助手带回声消除，播报本身基本听不到；但残留仍会让 VAD 抖一下，
   * 所以要求「持续说了 250 ms」才真停，避免自己把自己打断。
   */
  private watchBargeIn(open: boolean): void {
    if (!open) {
      if (this.bargeInTimer !== undefined) {
        clearTimeout(this.bargeInTimer)
        this.bargeInTimer = undefined
      }
      return
    }
    if (this.bargeInTimer !== undefined) return
    const player = this.player
    if (player === undefined || this.settings?.bargeIn === false || this.micMuted) return
    // 普通说话打断要持续到 minSpeechMs 才成立，避免一点环境声就把播报掐掉；
    // 关键词打断走 feedKeywords 的即时路径，不受这个等待影响。
    const wait = Math.max(250, this.settings?.minSpeechMs ?? DEFAULT_MIN_SPEECH_MS)
    this.bargeInTimer = setTimeout(() => {
      this.bargeInTimer = undefined
      if (this.player !== player || this.vad?.speaking !== true || this.micMuted) return
      debug('barge-in: host arbitrates user speech before playback stops')
      const speechId = this.segmentSpeechId
      this.trace.mark('barge-in', { speechId, mode: 'vad' })
      // VAD alone is not enough to distinguish a backchannel from a new command.
      // The host briefly arbitrates partial/final text before stopping playback.
      emit({ type: 'barge-in', reason: 'vad', ...(speechId ? { speechId } : {}) })
    }, wait)
    this.bargeInTimer.unref?.()
  }

  /** 宿主麦克风开关消息入口（也可由 configure 的 micEnabled 触发）。 */
  setMicMuted(muted: boolean): void {
    this.applyMicMute(muted)
  }

  /**
   * 只开关“收音聆听”。TTS 播放、合成、镜像音频不经过这里，所以关麦时照常播报。
   * 进入关麦：清掉 barge-in 定时器、复位 VAD/KWS、丢弃 ring 与待识别队列、中止在途云识别；
   * 进入开麦：同样清一遍，确保关麦期间的底噪不会积在 pre-roll 里开麦瞬间爆出来。
   */
  private applyMicMute(muted: boolean): void {
    const changed = this.micMuted !== muted
    this.micMuted = muted
    if (changed || muted) this.discardListening()
    if (changed) debug(`mic-mute ${muted ? 'on' : 'off'}`)
  }

  /** 丢弃一切“正在收音/正在识别”的状态；不触碰播放器与 TTS 任务。 */
  private discardListening(): void {
    if (this.bargeInTimer !== undefined) {
      clearTimeout(this.bargeInTimer)
      this.bargeInTimer = undefined
    }
    this.vad?.reset()
    this.pendingFrames = []
    this.voiceRun = 0
    this.armedKeyword = false
    this.ring.clear()
    this.meter.reset()
    if (this.kws && this.kwsStream) this.kws.reset(this.kwsStream)
    this.jobs = []
    this.pending.clear()
    this.activeJobId = undefined
    this.decoding = false
    this.cloudAbort?.abort()
    this.cloudAbort = undefined
    emit({ type: 'level', value: 0 })
  }

  stopSpeak(): void {
    debug('stop-speak armed=' + (this.armed?.id ?? 'none') + ' player=' + (this.player !== undefined))
    this.speakToken += 1
    this.cancelQwen()
    const armed = this.armed
    this.armed = undefined
    const player = this.player
    this.player = undefined
    this.ring.clear()
    if (player || armed) {
      this.trace.mark('playback-stop', {
        speechId: this.segmentSpeechId,
        playbackId: player === undefined ? armed?.id : undefined,
        hadPlayer: player !== undefined,
        hadArmed: armed !== undefined,
      })
    }
    // The wrapper finalizes each id idempotently even if a native stop never calls back.
    if (player) player.stop()
    if (armed) armed.finish(true)
  }

  /** Keep the input device only while the host asked for it and a listening column can run. */
  private micWanted(): boolean {
    if (!this.hostDevice) return false
    if (this.micMuted || this.settings?.micEnabled === false) return false
    const settings = this.settings
    const paths = this.paths
    if (!settings || !paths) return false
    const kws = paths.kws ? kwsFiles(paths.kws, settings.wakeChunk) : undefined
    const wakeModel = kws !== undefined && existsSync(kws.tokens)
    const asrModel = Boolean(
      paths.asrModel && paths.asrTokens && paths.asrVad
      && existsSync(paths.asrModel) && existsSync(paths.asrTokens) && existsSync(paths.asrVad),
    )
    return needsMicrophone({
      wakeEnabled: settings.wakeEnabled,
      wakeWords: settings.wakeWords,
      wakeModel,
      commandEnabled: settings.commandEnabled,
      asrModel,
    })
  }

  private syncMic(): void {
    if (!this.micWanted()) {
      this.stopMic()
      return
    }
    const kind = this.wantsNative() ? 'native' : 'cpal'
    if (this.capture !== undefined && this.captureKind === kind) return
    if (this.capture === undefined && this.launchPending === kind) return
    if (this.capture === undefined && this.launchPending === undefined && this.relaunchTimer !== undefined) {
      // A fresh listen may probe a denied microphone again, but it must never keep
      // pushing a pending launch or a slow backoff timer forward.
      if (this.retryReason === 'denied' && Date.now() - this.lastMicAttemptAt >= 5000) {
        this.cancelRelaunch()
      } else return
    }
    this.switchMic(kind)
  }

  /**
   * Native VPIO only while transcription is on. `command` is only reachable while the panel
   * is pinned, and `interject` only while a running turn or a held closing line keeps it
   * open; `wake` is the collapsed state. VPIO ducks the whole system output, so keeping it
   * off in `wake` is what leaves the user's music and games alone.
   */
  private wantsNative(): boolean {
    return this.forceNative || wantsNativeCapture(this.mode, this.usingCpal(), captureBinary() !== undefined)
  }

  /**
   * 抓音助手出问题时退回 node-cpal，但只是**一分钟的退避**，不是永久开关。
   * 之前它被写成永久 latch，一次崩溃循环就把回声消除永久关掉——结果是播报期间
   * interject 被判定为不可用、麦克风被释放，打断从此永远不会触发。
   */
  private usingCpal(): boolean {
    return Date.now() < this.useCpalUntil
  }

  private cancelRelaunch(): void {
    if (this.relaunchTimer !== undefined) {
      clearTimeout(this.relaunchTimer)
      this.relaunchTimer = undefined
    }
    this.retryReason = undefined
  }

  private cancelLaunch(): void {
    if (this.launchTimer !== undefined) {
      clearTimeout(this.launchTimer)
      this.launchTimer = undefined
    }
    this.launchPending = undefined
  }

  /**
   * Retry capture after a failure/stall/backoff. Timers are unref'ed; micWanted() is the
   * only authority that may keep the microphone alive, and stopMic clears every timer.
   */
  private scheduleRelaunch(delay: number, reason: 'denied' | 'failure' | 'slow' | 'native-backoff', target?: 'native' | 'cpal', restart = false): void {
    this.cancelRelaunch()
    this.retryReason = reason
    const timer = setTimeout(() => {
      if (this.relaunchTimer === timer) this.relaunchTimer = undefined
      this.retryReason = undefined
      if (!this.micWanted() || this.launchPending !== undefined) return
      if (this.capture !== undefined) {
        const want = target ?? (this.wantsNative() ? 'native' : 'cpal')
        if (this.captureKind === want && !restart) return
        this.switchMic(want, true)
        return
      }
      this.switchMic(target ?? (this.wantsNative() ? 'native' : 'cpal'))
    }, delay)
    timer.unref?.()
    this.relaunchTimer = timer
  }

  /**
   * Swap the capture source without clearing the ring: the 300 ms before a wake→command
   * switch seeds the first phrase after the native unit starts. The old helper is closed
   * first and the new one is only spawned after its exit (or the bounded grace timeout),
   * so two helpers can never fight over the device.
   */
  private switchMic(kind: 'native' | 'cpal', force = false): void {
    if (!this.micWanted()) {
      this.stopMic()
      return
    }
    if (!force) {
      if (this.capture !== undefined && this.captureKind === kind) return
      if (this.capture === undefined && this.launchPending === kind) return
    }
    this.cancelRelaunch()
    this.cancelLaunch()
    const old = this.capture
    const previousRetiring = this.retiring
    this.capture = undefined
    this.captureKind = undefined
    this.retiring = undefined
    const waits: NativeCapture[] = []
    if (old instanceof NativeCapture && !old.exited) waits.push(old)
    if (previousRetiring && previousRetiring !== old && !previousRetiring.exited) waits.push(previousRetiring)
    try { old?.close() } catch (error) { fail(error) }
    const gen = ++this.micGen
    this.launchPending = kind
    const finish = (): void => {
      if (this.micGen !== gen || this.launchPending !== kind) return
      if (this.launchTimer !== undefined) {
        clearTimeout(this.launchTimer)
        this.launchTimer = undefined
      }
      this.launchPending = undefined
      if (this.retiring && waits.includes(this.retiring)) this.retiring = undefined
      if (!this.micWanted()) return
      this.spawnMic(kind, gen)
    }
    if (waits.length === 0) {
      finish()
      return
    }
    this.retiring = waits[0]
    let remaining = waits.length
    let fired = false
    const onExit = (): void => {
      if (this.micGen !== gen || fired) return
      remaining -= 1
      if (remaining > 0) return
      fired = true
      finish()
    }
    for (const wait of waits) wait.onExit = onExit
    const timer = setTimeout(() => {
      if (this.micGen !== gen || fired) return
      fired = true
      debug('capture close waited ' + MIC_LAUNCH_EXIT_WAIT_MS + 'ms; launching ' + kind + ' anyway')
      finish()
    }, MIC_LAUNCH_EXIT_WAIT_MS)
    timer.unref?.()
    this.launchTimer = timer
  }

  private stopMic(): void {
    this.micGen += 1
    this.stopMicWatch()
    this.cancelRelaunch()
    this.cancelLaunch()
    const capture = this.capture
    const retiring = this.retiring
    this.capture = undefined
    this.captureKind = undefined
    this.retiring = undefined
    this.ring.clear()
    try { capture?.close() } catch (error) { fail(error) }
    if (retiring && retiring !== capture) {
      try { retiring.close() } catch (error) { fail(error) }
    }
    this.stallRestarts = []
    this.captureFailures = []
    this.silentHeartbeats = 0
    this.peakSinceHeartbeat = 0
    this.startupChecked = false
  }

  private startMicWatch(): void {
    if (this.micWatch) return
    this.micWatch = setInterval(() => this.checkMic(), MIC_WATCH_MS)
  }

  private stopMicWatch(): void {
    if (!this.micWatch) return
    clearInterval(this.micWatch)
    this.micWatch = undefined
  }

  /**
   * 抓音停了就重启它——这是「叫名字没反应」最常见的那一种：helper 进程还在，
   * CPU 归零，一个采样都不再吐出，也不报错。没有这条看门狗，界面会一直显示「在听」。
   * 连续三次救不回来时不再永久 stopMic：保留慢速重试和 micWatch，等设备/权限恢复。
   */
  private checkMic(): void {
    if (this.capture === undefined || !this.micWanted()) {
      this.stopMicWatch()
      return
    }
    const now = Date.now()
    // 起播两秒就能判出零值流：cpal 自带的静音探测只看开头一秒、且要求「严格全零」，
    // 一串 0.001 的底噪就能骗过它，于是一直用一条没有声音的流去等唤醒词。
    if (!this.startupChecked && this.captureKind === 'cpal' && now - this.sourceStartedAt >= MIC_STARTUP_MS) {
      this.startupChecked = true
      if (this.startupPeak < MIC_SILENT_PEAK) {
        debug('node-cpal silent at start peak=' + this.startupPeak.toFixed(4) + '; using the capture helper')
        this.handleCpalSilence()
        return
      }
    }
    if (now - this.heartbeatAt >= MIC_HEARTBEAT_MS) {
      this.heartbeatAt = now
      const peak = this.peakSinceHeartbeat
      debug('mic alive samples=' + this.pcmSamples + ' silent=' + (now - this.lastPcmAt) + 'ms kind=' + this.captureKind + ' peak=' + peak.toFixed(3))
      // 采样在流、峰值近零：设备给的是一条近零哑流。0.0003 被 toFixed(3) 显示成 0.000，
      // 所以判定必须用阈值而不是 === 0。
      if (peak >= MIC_SILENT_PEAK) {
        this.silentHeartbeats = 0
        this.stallRestarts = []
        this.captureFailures = []
      } else if (this.captureKind === 'cpal') {
        this.silentHeartbeats += 1
      } else {
        this.silentHeartbeats = 0
      }
      this.peakSinceHeartbeat = 0
      if (this.captureKind === 'native' && now - this.lastPcmAt < MIC_STALL_MS) {
        this.stallRestarts = []
        this.captureFailures = []
      }
      if (this.silentHeartbeats >= 2 && this.captureKind === 'cpal') {
        this.silentHeartbeats = 0
        debug('node-cpal stream stayed silent; retrying the capture helper when allowed')
        if (this.relaunchTimer === undefined) this.handleCpalSilence()
        return
      }
    }
    const silentFor = now - this.lastPcmAt
    if (silentFor < MIC_STALL_MS) return
    if (this.stallRestarts.length >= 3) {
      this.reportMic(false)
      if (this.relaunchTimer === undefined) {
        const target = this.wantsNative() ? 'native' : (this.captureKind ?? 'native')
        debug('mic still stalled; slow retry in ' + MIC_SLOW_RETRY_MS + 'ms kind=' + this.captureKind)
        this.scheduleRelaunch(MIC_SLOW_RETRY_MS, 'slow', target, true)
      }
      return
    }
    this.stallRestarts = this.stallRestarts.filter((at) => now - at < 60_000)
    this.stallRestarts.push(now)
    debug('mic stalled ' + silentFor + 'ms kind=' + this.captureKind + ' restarts=' + this.stallRestarts.length)
    if (this.stallRestarts.length >= 3) {
      // 别再空转，把「没在听」如实报上去；但保留慢速重试，绝不永久放弃。
      this.reportMic(false)
      const target = this.wantsNative() ? 'native' : (this.captureKind ?? 'native')
      debug('mic stalled three times; slow retry in ' + MIC_SLOW_RETRY_MS + 'ms kind=' + this.captureKind)
      this.scheduleRelaunch(MIC_SLOW_RETRY_MS, 'slow', target, true)
      return
    }
    this.switchMic(this.captureKind ?? 'native', true)
  }

  private handleCpalSilence(): void {
    const binary = captureBinary()
    debug('node-cpal silent; helper=' + (binary !== undefined ? 'available' : 'missing'))
    if (binary === undefined) {
      if (this.relaunchTimer === undefined) {
        this.scheduleRelaunch(MIC_SLOW_RETRY_MS, 'slow', 'cpal', this.capture !== undefined)
      }
      return
    }
    this.forceNative = true
    this.rememberCpalSilent()
    const remaining = this.useCpalUntil - Date.now()
    if (remaining > 0) {
      // native helper 还在失败退避期：不要每 2 秒 cpal↔native 死循环。
      if (this.relaunchTimer === undefined) {
        this.scheduleRelaunch(Math.max(remaining, 1000), 'native-backoff', 'native')
      }
      return
    }
    this.switchMic('native')
  }

  /** 抓音结论落在模型目录旁边，跨重启有效：不必每次启动都先白等一条零值流。 */
  private captureStatePath(): string | undefined {
    const dir = this.paths?.kws
    return dir ? join(dir, '..', 'capture.json') : undefined
  }

  private rememberCpalSilent(): void {
    const file = this.captureStatePath()
    if (!file) return
    try {
      writeFileSync(file, JSON.stringify({ cpalSilent: true }) + '\n')
    } catch (error) {
      fail(error)
    }
  }

  private readCaptureState(): void {
    const file = this.captureStatePath()
    if (!file || !existsSync(file)) return
    try {
      const state = JSON.parse(readFileSync(file, 'utf8')) as { cpalSilent?: unknown }
      if (state.cpalSilent === true) {
        this.forceNative = true
        debug('capture state: node-cpal was silent before, using the capture helper')
      }
    } catch {
      // 坏文件当作没有，下一次静音探测会重写。
    }
  }

  startMic(kind: 'native' | 'cpal' = 'cpal'): void {
    if (!this.micWanted()) return
    this.switchMic(kind)
  }

  private spawnMic(kind: 'native' | 'cpal', gen: number): void {
    if (this.micGen !== gen || this.capture !== undefined || this.launchPending !== undefined || !this.micWanted()) return
    const now = Date.now()
    this.lastMicAttemptAt = now
    // 新开一路抓音：心跳从这一刻重新计时，否则刚换源就会被自己判成「卡死」。
    this.lastPcmAt = now
    this.sourceStartedAt = now
    this.heartbeatAt = now
    this.startupPeak = 0
    this.startupChecked = false
    this.peakSinceHeartbeat = 0
    this.silentHeartbeats = 0
    this.startMicWatch()
    if (kind === 'native' && !this.usingCpal()) {
      const binary = captureBinary()
      if (binary !== undefined) {
        this.openNative(binary, gen)
        return
      }
      this.useCpalUntil = Date.now() + 60_000
      debug('capture helper missing; node-cpal has no echo cancellation')
    }
    this.openCpal(gen)
  }

  private openNative(binary: string, gen: number): void {
    const source = new NativeCapture(binary)
    this.capture = source
    this.captureKind = 'native'
    const current = (): boolean => this.micGen === gen && this.capture === source
    try {
      source.start({
        onPcm: (samples) => {
          if (!current()) return
          this.onAudio(samples)
        },
        onReady: ({ aec }) => {
          if (!current()) return
          this.nativeReady = true
          debug('mic open source=native aec=' + aec)
          this.reportMic(true, aec)
        },
        onFailure: (reason, detail) => {
          if (!current()) return
          this.onCaptureFailure(source, reason, detail)
        },
      })
    } catch (error) {
      if (current()) this.onCaptureFailure(source, 'failed', error instanceof Error ? error.message : String(error))
    }
  }

  private openCpal(gen: number): void {
    const source = new CpalCapture(this.native)
    this.capture = source
    this.captureKind = 'cpal'
    const current = (): boolean => this.micGen === gen && this.capture === source
    try {
      source.start({
        onPcm: (samples) => {
          if (!current()) return
          this.onAudio(samples)
        },
        onReady: ({ aec }) => {
          if (!current()) return
          debug('mic open source=cpal aec=' + aec)
          this.reportMic(true, aec)
        },
        onFailure: (reason, detail) => {
          if (!current()) return
          this.onCaptureFailure(source, reason, detail)
        },
      })
    } catch (error) {
      if (current()) this.onCaptureFailure(source, 'failed', error instanceof Error ? error.message : String(error))
    }
  }

  private reportMic(open: boolean, aec = false): void {
    if (!open) {
      if (this.micOpen === false) return
      this.micOpen = false
      emit({ type: 'mic', open: false })
      return
    }
    this.micOpen = true
    emit({ type: 'mic', open: true, aec })
  }

  private recordCaptureFailure(now: number): number {
    this.captureFailures = this.captureFailures.filter((at) => now - at < 60_000)
    this.captureFailures.push(now)
    return this.captureFailures.length
  }

  private retireCapture(source: CaptureSource | undefined): void {
    if (!source) return
    try { source.close() } catch { /* already closing */ }
    if (source instanceof NativeCapture && !source.exited) this.retiring = source
  }

  private onCaptureFailure(source: CaptureSource, reason: CaptureFailure, detail: string): void {
    if (this.capture !== source) return
    const kind = this.captureKind
    this.capture = undefined
    this.captureKind = undefined
    const now = Date.now()
    this.micGen += 1
    this.reportMic(false)
    this.retireCapture(source)
    this.silentHeartbeats = 0
    debug('capture failure reason=' + reason + ' kind=' + kind + ' detail=' + detail)
    // 这台机器的 node-cpal 只给近零流：改用带回声消除的抓音助手，但受退避约束，绝不永久停摆。
    if (reason === 'silent' && kind === 'cpal') {
      this.handleCpalSilence()
      return
    }
    if (reason === 'mic-denied') {
      if (kind === 'native') {
        this.scheduleRelaunch(MIC_DENIED_RETRY_MS, 'denied', captureBinary() !== undefined ? 'native' : 'cpal')
      } else {
        this.scheduleRelaunch(MIC_DENIED_RETRY_MS, 'denied', 'cpal')
      }
      return
    }
    const failures = this.recordCaptureFailure(now)
    if (kind === 'native') {
      if (!this.nativeReady || failures >= 3) {
        this.useCpalUntil = now + 60_000
        this.nativeReady = false
        fail(new Error('capture fallback: ' + reason + ' ' + detail))
        if (!this.micWanted()) return
        this.switchMic('cpal')
        if (this.micWanted()) this.scheduleRelaunch(60_000, 'native-backoff', undefined)
        return
      }
      this.scheduleRelaunch(1000, 'failure', 'native')
      return
    }
    // cpal 的非权限失败（failed/crashed/unavailable/no-device）同样不能永久不管。
    const hasBinary = captureBinary() !== undefined
    if (hasBinary && !this.usingCpal()) {
      this.forceNative = true
      const delay = failures >= 2 ? MIC_SLOW_RETRY_MS : 1000
      this.scheduleRelaunch(delay, 'failure', 'native')
      return
    }
    if (hasBinary && this.usingCpal()) {
      const remaining = this.useCpalUntil - Date.now()
      this.scheduleRelaunch(Math.max(remaining, 1000), 'native-backoff', 'native')
      return
    }
    const delay = failures >= 2 ? MIC_SLOW_RETRY_MS : 1000
    this.scheduleRelaunch(delay, 'failure', 'cpal')
  }

  close(): void {
    this.stopSpeak()
    this.stopMic()
    this.stopAsr()
    void this.ttsWorker?.terminate()
  }

  private ensureHost(): any {
    this.audioHost ??= this.native.cpal.defaultHost()
    return this.audioHost
  }

  private ensureTts(): Worker | undefined {
    if (this.ttsWorker) return this.ttsWorker
    const root = this.paths?.tts
    if (!root) return undefined
    const beside = new URL('./tts-worker.js', import.meta.url)
    const source = new URL('./tts-worker.ts', import.meta.url)
    const url = existsSync(fileURLToPath(beside)) ? beside : source
    let worker: Worker
    try {
      worker = new Worker(url, { workerData: { tts: root } })
    } catch (error) {
      fail(error)
      return undefined
    }
    worker.on('message', (message: { id?: number, samples?: ArrayBuffer, sampleRate?: number, error?: string }) => {
      if (typeof message.id !== 'number') return
      const done = this.ttsWait.get(message.id)
      this.ttsWait.delete(message.id)
      done?.(message)
    })
    worker.on('error', (error) => {
      fail(error)
      for (const done of this.ttsWait.values()) done({ error: error.message })
      this.ttsWait.clear()
      this.ttsWorker = undefined
    })
    this.ttsWorker = worker
    return worker
  }

  /** 16 kHz mono PCM from the capture source. */
  private onAudio(samples: Float32Array): void {
    this.lastPcmAt = Date.now()
    this.pcmSamples += samples.length
    let framePeak = 0
    for (let i = 0; i < samples.length; i += 1) {
      const magnitude = samples[i] < 0 ? -samples[i] : samples[i]
      if (magnitude > this.peakSinceHeartbeat) this.peakSinceHeartbeat = magnitude
      if (magnitude > this.startupPeak) this.startupPeak = magnitude
      if (magnitude > framePeak) framePeak = magnitude
    }
    // 彻底截断：关麦期间 PCM 在进入 ring / KWS / VAD / ASR 之前就丢掉，连 pre-roll 都不积。
    // 底层采集若因切换时序晚到几帧，也只会走到这里被丢弃。
    if (this.micMuted || this.settings?.micEnabled === false) return
    this.ring.push(samples)
    // 连续过门限的帧数：键盘敲击只有 1–2 帧，说话能持续几十帧。
    this.voiceRun = framePeak >= NOISE_GATE_PEAK ? this.voiceRun + 1 : 0
    if (this.voiceRun === 0) this.pendingFrames = []
    // 噪声门只挡唤醒词：VAD 必须收到静音帧才能判定一句话结束，全模式拦截会把输入卡死。
    if (this.mode === 'wake' && framePeak < NOISE_GATE_PEAK) return
    // 播报期间也喂 VAD：这是「用户一开口就掐掉喇叭」的前提。回声消除已经把播报减掉，
    // 所以这里听到的开口基本就是用户本人。
    const listening = transcribing(this.mode)
    const watching = this.player !== undefined && this.settings?.bargeIn !== false
    if (!listening && !watching) {
      this.feedKeywords(samples)
      return
    }
    // 面板固定时（command）也喂一份给唤醒词检测器：展开着的时候恰恰最可能喊她的名字。
    if (this.mode === 'command') this.feedKeywords(samples)
    const level = this.meter.push(samples, Date.now())
    if (level !== undefined) emit({ type: 'level', value: level })
    // voiceRun 只用于保留语音头与在线识别门控；真实 PCM 始终进入 VAD，
    // 由 minSpeechDuration 拒绝孤立键盘声，不能再用静音替换抹掉短命令的开头。
    if (this.vad) {
      const open = this.vad.speaking === true || this.voiceRun >= OPEN_VOICE_RUN
      if (open) {
        // 开口了：先把之前扣下的那几帧补回去，否则每次开头都缺 60ms，声母会糊。
        for (const frame of this.pendingFrames) {
          this.vad.push(frame)
          this.onlineAudio(frame)
        }
        this.pendingFrames = []
        this.vad.push(samples)
        this.onlineAudio(samples)
      } else {
        if (framePeak >= NOISE_GATE_PEAK) {
          this.pendingFrames.push(samples.slice())
          if (this.pendingFrames.length > OPEN_VOICE_RUN) this.pendingFrames.shift()
        }
        // Keep the real onset. Replacing low frames with zeros can erase a
        // short command after a VAD reset; minSpeechDuration already rejects
        // isolated keyboard clicks without corrupting the following speech.
        this.vad.push(samples)
      }
    }
    // The ASR text of a short name is unreliable («下培鱼» for «大肥鱼»), so an
    // acoustic hit inside the open phrase is what makes an interjection stick.
    this.feedKeywords(samples)
  }

  private feedKeywords(samples: Float32Array): void {
    const spotter = this.kws
    const stream = this.kwsStream
    if (!spotter || !stream) return
    stream.acceptWaveform({ sampleRate: TARGET_RATE, samples })
    while (spotter.isReady(stream)) {
      spotter.decode(stream)
      const result = spotter.getResult(stream)
      if (!result?.keyword) continue
      spotter.reset(stream)
      const label = String(result.keyword)
      debug(`kws hit label=${label} mode=${this.mode} speaking=${this.vad?.speaking === true}`)
      const now = Date.now()
      if (label === STOP_KEYWORD_LABEL) {
        // Stop is a streaming intent, not a new prompt. The host suppresses this
        // speech id when the final ASR arrives, so "停" cannot start another turn.
        if (this.vad?.speaking !== true || (this.mode !== 'interject' && this.player === undefined)) continue
        const speechId = this.segmentSpeechId
        this.trace.mark('stop-intent', { speechId, mode: 'keyword' })
        this.stopSpeak()
        emit({ type: 'stop-intent', ...(speechId ? { speechId } : {}) })
        continue
      }
      // 固定面板（command）里也在听唤醒词：命中就当一次唤醒，转写照常继续，
      // 这样「阿岚，帮我看看这个」整句仍然会被当成一条指令。
      if (this.mode === 'command' && this.kwsWakeLabels.has(label)) {
        const cooldownMs = this.settings?.wakeCooldownMs ?? 1500
        if (now - this.lastWake >= cooldownMs) {
          this.lastWake = now
          emit({ type: 'wake' })
        }
      }
      // 插话词和唤醒词常常是同一句话，两者拼音序列完全一样，而 sherpa 只按声学序列
      // 匹配、返回其中一行的标签——所以命中之后按模式再判一次，不能只认标签。
      const wakePhrase = this.kwsWakeLabels.has(label)
      const interject = label === INTERJECT_LABEL || (wakePhrase && this.kwsSharedInterject)
      if (this.mode === 'wake') {
        if (!wakePhrase) continue
        const cooldown = this.settings?.wakeCooldownMs ?? 1500
        if (now - this.lastWake < cooldown) continue
        this.lastWake = now
        emit({ type: 'wake' })
        continue
      }
      if (!interject) continue
      // 播报中直接说插话词/唤醒词：立刻掐掉，不再等 VAD 攒够 250 ms。
      // 这条路径是「叫它名字就能打断」，和 VAD 那条「随便说话就能打断」互补。
      if (this.player !== undefined && this.settings?.bargeIn !== false) {
        debug(`kws interject stops playback label=${label}`)
        const speechId = this.segmentSpeechId
        this.trace.mark('barge-in', { speechId, mode: 'keyword' })
        this.stopSpeak()
        this.mode = 'command'
        this.segmentMode = 'command'
        emit({ type: 'barge-in', reason: 'keyword', ...(speechId ? { speechId } : {}) })
      }
      if (this.vad?.speaking !== true) continue
      if (!this.armedKeyword) debug(`kws armed label=${label} mode=${this.mode}`)
      this.armedKeyword = true
    }
  }

  private ensureKws(): void {
    const settings = this.settings
    const dir = this.paths?.kws
    const keyword = settings?.interjectKeyword?.trim() ?? ''
    const wantsWake = settings?.wakeEnabled === true
    const wantsInterject = settings?.commandEnabled === true && keyword !== ''
    if ((!wantsWake && !wantsInterject) || !dir) {
      this.clearKws()
      return
    }
    const files = kwsFiles(dir, settings.wakeChunk)
    if (!files || !existsSync(files.tokens)) {
      this.clearKws()
      return
    }
    let lines: string[] = []
    let wakeLabels = new Set<string>()
    let sharedInterject = false
    try {
      const ctx = contextFromFiles(dir)
      lines = wantsWake ? keywordLines(settings.wakeWords, ctx) : []
      wakeLabels = new Set(
        settings.wakeWords.map((word) => word.trim().replace(/\s+/g, '_')).filter((word) => word !== ''),
      )
      // The interject keyword rides the same spotter as a separate label: the ASR
      // text of a short name is the weak link, the acoustic hit is not.
      if (wantsInterject) {
        try {
          const line = tokenizeKeyword(keyword, ctx, INTERJECT_LABEL)
          const tokens = line.split(' @')[0]
          if (lines.some((existing) => existing.split(' @')[0] === tokens)) {
            // 同一句话同时是唤醒词和插话词：拼音序列完全一样，sherpa 只会返回其中
            // 一行的标签。保留一行，命中后按当前模式决定是唤醒还是插话。
            sharedInterject = true
          } else {
            lines.push(line)
          }
        } catch {
          // A keyword the model cannot tokenize still works through the transcript.
        }
        lines.push(...stopKeywordLines(ctx))
      }
    } catch (error) {
      fail(error)
      // The configured phrase cannot be built. Keeping the previous list would make the
      // removed phrase keep waking the ball.
      this.clearKws()
      return
    }
    // An empty list means the user removed every wake word. Keeping the spotter built from
    // the old list would still fire on the old phrase.
    if (lines.length === 0) {
      this.clearKws()
      return
    }
    this.kwsWakeLabels = wakeLabels
    this.kwsSharedInterject = sharedInterject
    const key = `${settings.wakeChunk}:${settings.wakeThreshold}:${settings.wakeScore}:${lines.join('|')}`
    if (key === this.kwsKey && this.kws) return
    const keywordsFile = join(tmpdir(), `dsh-orb-kws-${process.pid}.txt`)
    writeFileSync(keywordsFile, `${lines.join('\n')}\n`)
    try {
      const spotter = new this.native.sherpa.KeywordSpotter({
        featConfig: { sampleRate: TARGET_RATE, featureDim: 80 },
        modelConfig: {
          transducer: { encoder: files.encoder, decoder: files.decoder, joiner: files.joiner },
          tokens: files.tokens,
          numThreads: 2,
          provider: 'cpu',
          debug: 0,
        },
        keywordsFile,
        keywordsScore: settings.wakeScore,
        keywordsThreshold: settings.wakeThreshold,
      })
      this.kws = spotter
      this.kwsStream = spotter.createStream()
      this.kwsKey = key
    } catch (error) {
      fail(error)
      this.clearKws()
    }
  }

  private clearKws(): void {
    this.kws = undefined
    this.kwsStream = undefined
    this.kwsKey = ''
    this.kwsWakeLabels = new Set<string>()
    this.kwsSharedInterject = false
  }

  private ensureAsr(): void {
    const model = this.paths?.asrModel
    const tokens = this.paths?.asrTokens
    const vadModel = this.paths?.asrVad
    const enabled = Boolean(
      this.settings?.commandEnabled && model && tokens && vadModel
      && existsSync(model) && existsSync(tokens) && existsSync(vadModel),
    )
    if (!enabled) {
      // Switching voice input off should release the recognizer's memory too, not
      // only stop feeding it.
      this.stopAsr()
      return
    }
    if (!this.vad) {
      try {
        // How much silence closes an utterance. The old 0.5 s cut people off mid-thought.
        const silence = Math.min(3, Math.max(0.3, (this.settings?.asrSilenceMs ?? 1000) / 1000))
        // VAD 门槛可配置：原实现硬编码 0.5；出厂 0.6 减少环境声/微声响触发。
        const threshold = Math.min(0.95, Math.max(0.3, this.settings?.vadThreshold ?? 0.6))
        const detector = new this.native.sherpa.Vad({
          sileroVad: {
            model: vadModel,
            threshold,
            minSilenceDuration: silence,
            // 这里保持 0.25s 的原生下限：关键词/停止词靠流式 KWS 与 VAD 开口配合，不能
            // 因为用户把 minSpeechMs 调高而永远打不开 VAD。面向用户的 minSpeechMs 在
            // finishDecode 里按整段时长执行，并对关键词/停止词/退下口令/插话词豁免。
            minSpeechDuration: 0.25,
            maxSpeechDuration: 30,
            windowSize: 512,
          },
          sampleRate: TARGET_RATE,
          numThreads: 1,
          provider: 'cpu',
          debug: 0,
        }, 31.5)
        this.vad = new VadEar(detector, 0.3, silence, (open) => {
          if (open) {
            this.segmentMode = this.mode
            this.segmentSpeechId = this.trace.nextSpeechId()
            this.trace.mark('vad-open', { speechId: this.segmentSpeechId, mode: this.mode })
            this.onlineWorker?.postMessage({ type: 'start', speechId: this.segmentSpeechId })
          } else {
            this.trace.mark('vad-close', { speechId: this.segmentSpeechId, mode: this.segmentMode })
            this.onlineWorker?.postMessage({ type: 'finish' })
          }
          debug(`vad open=${open} mode=${this.mode} segment=${this.segmentMode}`)
          this.watchBargeIn(open)
          emit({ type: 'speech', open })
        }, (samples, speech) => this.enqueue(samples, speech))
      } catch (error) {
        fail(error)
      }
    }
    if (this.worker) return
    let worker: Worker
    try {
      worker = new Worker(new URL('./decode-worker.mjs', import.meta.url), { workerData: { model, tokens } })
    } catch (error) {
      fail(error)
      return
    }
    worker.on('message', (message: { ready?: boolean, id?: number, text?: string, error?: string }) => {
      if (this.worker !== worker) return
      if (message.ready) {
        this.workerReady = true
        this.pump()
        return
      }
      this.finishDecode(message)
    })
    worker.on('error', (error) => {
      if (this.worker === worker) fail(error)
    })
    this.worker = worker
    this.startOnline()
  }

  /** Optional local Zipformer stream; absence never disables the established final-ASR path. */
  private startOnline(): void {
    if (this.onlineWorker) return
    const encoder = this.paths?.onlineEncoder
    const decoder = this.paths?.onlineDecoder
    const joiner = this.paths?.onlineJoiner
    const tokens = this.paths?.onlineTokens
    if (!encoder || !decoder || !joiner || !tokens) return
    if (![encoder, decoder, joiner, tokens].every((file) => existsSync(file))) return
    try {
      const worker = new Worker(new URL('./online-decode-worker.mjs', import.meta.url), {
        workerData: { encoder, decoder, joiner, tokens },
      })
      worker.on('message', (message: { type?: string, speechId?: string, text?: string, error?: string }) => {
        if (this.onlineWorker !== worker) return
        if (message.type === 'partial' && message.text) {
          this.trace.mark('online-partial', { speechId: message.speechId })
          emit({ type: 'partial', speechId: message.speechId, text: message.text })
        } else if (message.type === 'final') {
          this.trace.mark('online-final', { speechId: message.speechId })
        } else if (message.type === 'error') {
          fail(message.error ?? 'online ASR failed')
        }
      })
      worker.on('error', (error) => {
        if (this.onlineWorker === worker) fail(error)
      })
      this.onlineWorker = worker
    } catch (error) {
      fail(error)
    }
  }

  private onlineAudio(samples: Float32Array): void {
    const worker = this.onlineWorker
    if (!worker) return
    const bytes = new ArrayBuffer(samples.byteLength)
    new Uint8Array(bytes).set(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength))
    worker.postMessage({ type: 'audio', samples: bytes }, [bytes])
  }

  /** Drop the recognizer and its queued segments; a later enable rebuilds them. */
  private stopAsr(): void {
    const worker = this.worker
    this.worker = undefined
    this.workerReady = false
    this.vad = undefined
    this.jobs = []
    this.decoding = false
    this.activeJobId = undefined
    this.pending.clear()
    this.cloudAbort?.abort()
    this.cloudAbort = undefined
    if (worker) void worker.terminate()
    const online = this.onlineWorker
    this.onlineWorker = undefined
    if (online) void online.terminate()
  }

  /**
   * 诊断用：把每段送进识别的原始音频落盘（16 kHz 单声道 WAV）。
   * 「语音输入不完整」到底是麦克风少录了、还是识别抄漏了——只有听原始音频能分辨。
   * 只有 %TEMP%/dsh-orb-voice-record.on 存在时才录。
   */
  private recordSegment(samples: Float32Array): void {
    const marker = join(tmpdir(), 'dsh-orb-voice-record.on')
    if (!existsSync(marker)) return
    try {
      const dir = join(tmpdir(), 'dsh-orb-segments')
      mkdirSync(dir, { recursive: true })
      const pcm = Buffer.alloc(samples.length * 2)
      for (let i = 0; i < samples.length; i += 1) {
        const value = Math.max(-1, Math.min(1, samples[i] ?? 0))
        pcm.writeInt16LE(Math.round(value * 32767), i * 2)
      }
      const header = Buffer.alloc(44)
      header.write('RIFF', 0)
      header.writeUInt32LE(36 + pcm.length, 4)
      header.write('WAVE', 8)
      header.write('fmt ', 12)
      header.writeUInt32LE(16, 16)
      header.writeUInt16LE(1, 20)
      header.writeUInt16LE(1, 22)
      header.writeUInt32LE(TARGET_RATE, 24)
      header.writeUInt32LE(TARGET_RATE * 2, 28)
      header.writeUInt16LE(2, 32)
      header.writeUInt16LE(16, 34)
      header.write('data', 36)
      header.writeUInt32LE(pcm.length, 40)
      const name = new Date().toISOString().replace(/[:.]/g, '-')
      writeFileSync(join(dir, `${name}.wav`), Buffer.concat([header, pcm]))
    } catch {
      // 诊断失败绝不影响语音输入。
    }
  }

  private enqueue(samples: Float32Array, speech: { durationMs: number, rms: number }): void {
    // 关麦后任何排队的语音段都不再进入识别队列。
    if (this.micMuted) return
    const copy = new Float32Array(samples)
    this.recordSegment(copy)
    const mode = transcribing(this.segmentMode) ? this.segmentMode : this.mode
    const speechId = this.segmentSpeechId ?? this.trace.nextSpeechId()
    const keyword = this.armedKeyword
    this.armedKeyword = false
    debug(`segment mode=${mode} samples=${copy.length} keyword=${keyword}`)
    this.dumpSegment(copy, mode)
    this.jobs.push({
      samples: copy,
      mode,
      speechId,
      from: Date.now() - samples.length / 16 - 500,
      to: Date.now(),
      keyword,
      speechMs: speech.durationMs,
      speechRms: speech.rms,
    })
    this.pump()
  }

  /**
   * 调试模式下把每一段原始音频写成 WAV。识别出错（比如「测一下语音模型」→「恶型」）时
   * 可以直接拿这份音频离线复现，不用再靠猜是截断、是模型、还是环境噪音。
   */
  private dumpSegment(samples: Float32Array, mode: ListenMode): void {
    if (!existsSync(VOICE_DEBUG_MARKER)) return
    try {
      const dir = join(tmpdir(), 'dsh-orb-asr')
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
      const name = `${new Date().toISOString().replace(/[:.]/g, '-')}-${mode}-${process.pid}.wav`
      writeFileSync(join(dir, name), this.wavBytes(samples))
      this.pruneSegments(dir)
    } catch {
      // 取证失败绝不能影响识别。
    }
  }

  /** 16 kHz 单声道 PCM → WAV 字节；云端识别和取证都用它。 */
  private wavBytes(samples: Float32Array): Buffer {
    const data = Buffer.alloc(44 + samples.length * 2)
    data.write('RIFF', 0)
    data.writeUInt32LE(36 + samples.length * 2, 4)
    data.write('WAVE', 8)
    data.write('fmt ', 12)
    data.writeUInt32LE(16, 16)
    data.writeUInt16LE(1, 20)
    data.writeUInt16LE(1, 22)
    data.writeUInt32LE(TARGET_RATE, 24)
    data.writeUInt32LE(TARGET_RATE * 2, 28)
    data.writeUInt16LE(2, 32)
    data.writeUInt16LE(16, 34)
    data.write('data', 36)
    data.writeUInt32LE(samples.length * 2, 40)
    for (let i = 0; i < samples.length; i += 1) {
      const value = samples[i] < -1 ? -1 : samples[i] > 1 ? 1 : samples[i]
      data.writeInt16LE(Math.round(value * 32767), 44 + i * 2)
    }
    return data
  }

  /** 只留最近 40 段，一段几秒、每段几百 KB。 */
  private pruneSegments(dir: string): void {
    try {
      const files = readdirSync(dir).filter((name) => name.endsWith('.wav')).sort()
      for (const name of files.slice(0, Math.max(0, files.length - 40))) {
        try { unlinkSync(join(dir, name)) } catch { /* 别人正在读 */ }
      }
    } catch {
      // 清理失败无所谓，下一段还会再试。
    }
  }

  /**
   * 名字常被识别成近音字（「阿岚」→「阿南」）：按唤醒词的发音把文本里那一小段改回来。
   * 只比较韵母，并允许 l/n/r 互换——正好覆盖中文里最常见的 l-n 混淆。
   */
  private correctNames(text: string): string {
    let out = text
    for (const word of this.settings?.wakeWords ?? []) {
      const name = word.trim()
      if (name.length < 2 || out.includes(name)) continue
      const target = pinyin(name, { toneType: 'none', type: 'array' })
      for (let i = 0; i + name.length <= out.length; i += 1) {
        const window = out.slice(i, i + name.length)
        if (!/^[\u4e00-\u9fff]+$/.test(window)) continue
        if (!nearPronunciation(window, target)) continue
        out = out.slice(0, i) + name + out.slice(i + name.length)
        break
      }
    }
    return out
  }

  /** 识别结果的统一出口：本机 worker 和云端 ASR 都从这里出去。 */
  private finishDecode(message: { id?: number, text?: string, error?: string }): void {
    const id = typeof message.id === 'number' ? message.id : undefined
    const meta = id === undefined ? undefined : this.pending.get(id)
    if (id !== undefined) {
      // 关麦/取消后旧任务的结果才回来：静默丢弃，不能复活成 utterance，也不能清掉新任务的 decoding。
      if (meta === undefined) {
        debug(`asr stale id=${id} dropped`)
        return
      }
      this.pending.delete(id)
      if (this.activeJobId === id) {
        this.activeJobId = undefined
        this.decoding = false
      }
    } else {
      this.decoding = false
    }
    if (message.error) {
      this.trace.mark('asr-final', { speechId: meta?.speechId, mode: meta?.mode, accepted: false, outcome: 'error' })
      fail(message.error)
    }
    else if (message.text) {
      // An acoustic keyword hit inside this segment is the user, not the speaker:
      // the echo canceller already removed the playback before the spotter saw it.
      const echo = meta !== undefined && meta.keyword !== true && isEcho(message.text, this.spoken, { from: meta.from, to: meta.to }, [
        this.settings?.interjectKeyword ?? '',
        ...(this.settings?.dismissPhrases ?? []),
      ])
      if (echo) {
        this.trace.mark('asr-final', { speechId: meta?.speechId, mode: meta?.mode, accepted: false, outcome: 'echo' })
        debug(`asr echo-dropped mode=${meta?.mode} text=${message.text.slice(0, 60)}`)
        process.stderr.write('echo dropped\n')
      } else {
        // 统一噪声收口：空白/纯标点、纯语气词、过短语音、低能量片段都不得成为用户回合/插话。
        // 关键词命中、明确停止词、退下口令、插话词/唤醒词在 noiseReason 内部豁免。
        const reason = noiseReason(message.text, {
          keyword: meta?.keyword === true,
          wakeWords: this.settings?.wakeWords ?? [],
          interjectKeyword: this.settings?.interjectKeyword ?? '',
          dismissPhrases: this.settings?.dismissPhrases ?? [],
          speechMs: meta?.speechMs,
          speechRms: meta?.speechRms,
          minSpeechMs: this.settings?.minSpeechMs ?? DEFAULT_MIN_SPEECH_MS,
          minSpeechRms: this.settings?.minSpeechRms ?? DEFAULT_MIN_SPEECH_RMS,
        })
        if (reason !== undefined) {
          this.trace.mark('asr-final', { speechId: meta?.speechId, mode: meta?.mode, accepted: false, outcome: reason })
          debug(`asr noise-dropped reason=${reason} mode=${meta?.mode} ms=${meta?.speechMs?.toFixed(0)} rms=${meta?.speechRms?.toFixed(4)} text=${message.text.slice(0, 60)}`)
          emit({ type: 'speech', open: false })
          this.pump()
          return
        }
        const text = this.correctNames(message.text)
        this.trace.mark('asr-final', { speechId: meta?.speechId, mode: meta?.mode, accepted: true, outcome: 'ok' })
        debug(`asr text mode=${meta?.mode} keyword=${meta?.keyword === true} ms=${meta?.speechMs?.toFixed(0)} rms=${meta?.speechRms?.toFixed(4)} text=${text.slice(0, 80)}`)
        emit({
          type: 'utterance',
          text,
          ...(meta?.speechId ? { speechId: meta.speechId } : {}),
          ...(meta ? { mode: meta.mode } : {}),
          ...(meta?.keyword === true ? { keyword: true } : {}),
          ...(meta !== undefined ? { speechMs: Math.round(meta.speechMs), speechRms: Math.round(meta.speechRms * 10000) / 10000 } : {}),
        })
      }
    }
    emit({ type: 'speech', open: false })
    this.pump()
  }

  private pump(): void {
    if (this.decoding || this.jobs.length === 0 || this.micMuted) return
    const job = this.jobs.shift()
    if (!job) return
    const meta = { mode: job.mode, speechId: job.speechId, from: job.from, to: job.to, keyword: job.keyword, speechMs: job.speechMs, speechRms: job.speechRms }
    if (!job.local && this.useCloudAsr()) {
      this.decoding = true
      const cloudId = ++this.jobId
      this.activeJobId = cloudId
      this.pending.set(cloudId, meta)
      void this.transcribeCloud(job, cloudId)
      return
    }
    if (!this.workerReady || !this.worker) return
    this.decoding = true
    const id = ++this.jobId
    this.activeJobId = id
    this.pending.set(id, meta)
    const bytes = new ArrayBuffer(job.samples.byteLength)
    new Uint8Array(bytes).set(new Uint8Array(job.samples.buffer, job.samples.byteOffset, job.samples.byteLength))
    this.worker.postMessage({ id, samples: bytes }, [bytes])
  }

  /**
   * 云端识别（百炼 qwen3-asr-flash）。
   * 本机 SenseVoice 的 int8 权重会把「语音模型」听成「语因模型」、把句首英文听成「helloso」；
   * 同一段音频送云端是准的。失败就把它塞回队列、就地退回本机，绝不让一句话丢掉。
   */
  private async transcribeCloud(job: Job, id: number): Promise<void> {
    const key = this.settings?.qwenApiKey?.trim() ?? ''
    const controller = new AbortController()
    this.cloudAbort = controller
    const timer = setTimeout(() => controller.abort(), CLOUD_ASR_TIMEOUT_MS)
    try {
      const audio = `data:audio/wav;base64,${this.wavBytes(job.samples).toString('base64')}`
      const response = await fetch(CLOUD_ASR_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: CLOUD_ASR_MODEL,
          input: { messages: [{ role: 'user', content: [{ audio }] }] },
          parameters: { asr_options: { language: 'zh' } },
        }),
        signal: controller.signal,
      })
      if (!response.ok) throw new Error(`status ${response.status}`)
      const body = await response.json() as {
        output?: { choices?: { message?: { content?: { text?: string }[] } }[] }
      }
      const text = (body.output?.choices?.[0]?.message?.content ?? []).map((part) => part.text ?? '').join('').trim()
      clearTimeout(timer)
      if (this.cloudAbort === controller) this.cloudAbort = undefined
      debug(`asr cloud id=${id} chars=${text.length}`)
      this.finishDecode({ id, text })
    } catch (error) {
      clearTimeout(timer)
      if (this.cloudAbort === controller) this.cloudAbort = undefined
      // 关麦/取消已经把这个任务从 pending 里拿掉了：结果是作废的，不能退回本机重解。
      if (!this.pending.has(id)) {
        debug(`asr cloud id=${id} cancelled`)
        return
      }
      debug(`asr cloud failed: ${(error as Error).message}; using the local model for this one`)
      this.pending.delete(id)
      if (this.activeJobId === id) {
        this.activeJobId = undefined
        this.decoding = false
      }
      this.jobs.unshift({ ...job, local: true })
      this.pump()
    }
  }

  private useCloudAsr(): boolean {
    const key = this.settings?.qwenApiKey?.trim() ?? ''
    // 没写这个字段（旧宿主）时按云端处理：默认要的就是准，显式写 local 才回本机。
    return this.settings?.asrBackend !== 'local' && key !== '' && this.workerReady
  }

  private noteSpoken(line: SpokenLine): void {
    const cutoff = Date.now() - 30_000
    this.spoken = this.spoken.filter((item) => item.endedAt === undefined || item.endedAt >= cutoff)
    this.spoken.push(line)
  }
}

function kwsFiles(dir: string, chunk: 8 | 16): { encoder: string, decoder: string, joiner: string, tokens: string } | undefined {
  const tag = `chunk-${chunk}`
  const files = {
    encoder: join(dir, `encoder-epoch-13-avg-2-${tag}-left-64.int8.onnx`),
    decoder: join(dir, `decoder-epoch-13-avg-2-${tag}-left-64.onnx`),
    joiner: join(dir, `joiner-epoch-13-avg-2-${tag}-left-64.int8.onnx`),
    tokens: join(dir, 'tokens.txt'),
  }
  if (!existsSync(files.encoder) || !existsSync(files.decoder) || !existsSync(files.joiner)) return undefined
  return files
}

interface StreamPlayer {
  push(samples: Float32Array): void
  /** No more samples will come; finish after the buffer drains. */
  end(): void
  stop(): void
}

/**
 * The speaker end of a cloud sentence. Chunks arrive while the stream is already
 * running; the callback pulls across them and writes silence when the network is
 * behind playback. One call to `onEnded`, exactly like {@link playPcm}.
 */
export function createStreamPlayer(
  cpal: any,
  host: any,
  sampleRate: number,
  volume: number,
  onEnded: (stopped: boolean) => void,
): StreamPlayer {
  const chunks: Float32Array[] = []
  let head = 0
  let headOffset = 0
  let ended = false
  let ending = false
  let notified = false
  let finalStopped = false
  let closeHandle: ReturnType<typeof setImmediate> | undefined
  let rate = sampleRate
  let stream: { close(): void, play(): void } | undefined

  const notify = (): void => {
    if (notified) return
    notified = true
    if (closeHandle !== undefined) {
      clearImmediate(closeHandle)
      closeHandle = undefined
    }
    try { stream?.close() } catch { /* already closed */ }
    stream = undefined
    onEnded(finalStopped)
  }

  // end() (natural drain) and stop() (interruption) may race with an already
  // queued setImmediate from the audio callback. ending makes close happen once;
  // stop() before the immediate flips finalStopped so the callback reports true.
  const finish = (stopped: boolean, defer = false): void => {
    if (notified) return
    if (stopped) finalStopped = true
    if (ending) return
    ending = true
    // Closing from inside the audio callback throws in the native addon.
    if (defer) closeHandle = setImmediate(() => { closeHandle = undefined; notify() })
    else notify()
  }

  let device: any
  try {
    device = host.defaultOutputDevice()
  } catch (error) {
    fail(error)
    finish(true)
    return { push() {}, end() {}, stop() {} }
  }
  if (!device) {
    finish(false, true)
    return { push() {}, end() {}, stop() { finish(true) } }
  }

  const pull = (): number | undefined => {
    while (head < chunks.length) {
      const chunk = chunks[head]
      if (chunk === undefined) {
        head += 1
        headOffset = 0
        continue
      }
      if (headOffset < chunk.length) {
        const value = chunk[headOffset] ?? 0
        headOffset += 1
        if (headOffset >= chunk.length) {
          head += 1
          headOffset = 0
        }
        return scaledSample(value, volume)
      }
      head += 1
      headOffset = 0
    }
    return undefined
  }

  try {
    const chosen = pickOutput(cpal, device, sampleRate)
    rate = chosen.rate
    const config = chosen.config
    const output = device.buildOutputStream(
      config,
      cpal.SampleFormat.F32,
      (data: Float32Array) => {
        const channels = config.channels
        const frames = Math.floor(data.length / channels)
        for (let frame = 0; frame < frames; frame += 1) {
          const sample = pull()
          for (let channel = 0; channel < channels; channel += 1) {
            data[frame * channels + channel] = sample ?? 0
          }
        }
        if (ended && head >= chunks.length) finish(false, true)
      },
      (error: unknown) => {
        // A streaming source underruns whenever the network pauses; the callback
        // already writes silence, so this notice must not end the sentence.
        if (isRecoverableSpeakerError(error)) return
        fail(error)
        finish(true, true)
      },
    )
    stream = output
    output.play()
  } catch (error) {
    fail(error)
    finish(true)
  }

  return {
    push(samples) {
      if (ending || notified || samples.length === 0) return
      chunks.push(rate === sampleRate ? samples : resampleLinear(samples, sampleRate, rate))
    },
    end() {
      if (ending || notified) return
      ended = true
      if (head >= chunks.length) finish(false)
    },
    stop() {
      finish(true)
    },
  }
}

export function playPcm(
  cpal: any,
  host: any,
  samples: Float32Array,
  sampleRate: number,
  volume: number,
  onEnded: (stopped: boolean) => void,
): { stop(): void } {
  let device: any
  try {
    device = host.defaultOutputDevice()
  } catch (error) {
    fail(error)
    onEnded(true)
    return { stop() {} }
  }
  if (!device) {
    onEnded(false)
    return { stop() {} }
  }
  let config: { channels: number, sampleRate: number }
  let pcm: Float32Array
  try {
    const chosen = pickOutput(cpal, device, sampleRate)
    config = chosen.config
    pcm = chosen.rate === sampleRate ? samples : resampleLinear(samples, sampleRate, chosen.rate)
  } catch (error) {
    fail(error)
    onEnded(true)
    return { stop() {} }
  }
  let cursor = 0
  let ended = false
  let pending: ReturnType<typeof setImmediate> | undefined
  let stream: { close(): void, play(): void } | undefined
  const finish = (stopped: boolean) => {
    if (ended) return
    ended = true
    if (pending !== undefined) {
      clearImmediate(pending)
      pending = undefined
    }
    try { stream?.close() } catch { /* already closed */ }
    stream = undefined
    onEnded(stopped)
  }
  try {
    stream = device.buildOutputStream(
      config,
      cpal.SampleFormat.F32,
      (data: Float32Array) => {
        if (ended) return
        const channels = config.channels
        const frames = Math.floor(data.length / channels)
        for (let frame = 0; frame < frames; frame += 1) {
          const sample = scaledSample(cursor < pcm.length ? pcm[cursor] ?? 0 : 0, volume)
          for (let channel = 0; channel < channels; channel += 1) data[frame * channels + channel] = sample
          cursor += 1
        }
        // One queued finish is enough; stop() can still win before it runs.
        if (cursor >= pcm.length && pending === undefined) {
          pending = setImmediate(() => {
            pending = undefined
            finish(false)
          })
        }
      },
      (error: unknown) => {
        fail(error)
        finish(true)
      },
    )
    stream!.play()
  } catch (error) {
    fail(error)
    finish(true)
  }
  return { stop() { finish(true) } }
}

function pickOutput(cpal: any, device: any, sampleRate: number): { config: { channels: number, sampleRate: number }, rate: number } {
  const ranges = [...device.supportedOutputConfigs()]
  const f32 = ranges.filter((range: any) => range.sampleFormat() === cpal.SampleFormat.F32)
  const exact = f32.find((range: any) => range.channels() === 1 && range.containsRate(sampleRate))
    ?? f32.find((range: any) => range.containsRate(sampleRate))
  if (exact) {
    const supported = exact.tryWithSampleRate?.(sampleRate) ?? exact
    const config = typeof supported.config === 'function' ? supported.config() : new cpal.StreamConfig({
      channels: exact.channels(),
      sampleRate,
      bufferSize: cpal.BufferSize.Default,
    })
    return { config, rate: config.sampleRate ?? sampleRate }
  }
  const fallback = device.defaultOutputConfig()
  return { config: fallback.config(), rate: fallback.config().sampleRate }
}

function resampleLinear(samples: Float32Array, from: number, to: number): Float32Array {
  if (from === to || samples.length === 0) return samples
  const length = Math.max(1, Math.round((samples.length * to) / from))
  const out = new Float32Array(length)
  for (let i = 0; i < length; i += 1) {
    const position = (i * from) / to
    const left = Math.floor(position)
    const right = Math.min(left + 1, samples.length - 1)
    const mix = position - left
    out[i] = (samples[left] ?? 0) + ((samples[right] ?? 0) - (samples[left] ?? 0)) * mix
  }
  return out
}

function main(): void {
  const native = loadNative()
  const engine = native ? new Engine(native) : undefined
  if (!engine) emit({ type: 'mic', open: false })

  const lines = createInterface({ input: process.stdin })
  lines.on('line', (line) => {
    let message: { type?: string, mode?: ListenMode, seedMs?: number, device?: boolean, muted?: boolean, id?: string, settings?: VoiceSettings, paths?: ConfigureMessage['paths'] }
    try {
      message = JSON.parse(line) as typeof message
    } catch {
      return
    }
    try {
      if (message.type === 'configure') {
        engine?.configure(message as ConfigureMessage)
        return
      }
      if (message.type === 'listen' && (message.mode === 'off' || message.mode === 'wake' || message.mode === 'command' || message.mode === 'interject')) {
        engine?.listen(message.mode, message.seedMs ?? 0, message.device !== false)
        return
      }
      if (message.type === 'mic-mute') {
        engine?.setMicMuted(message.muted === true)
        return
      }
      if (message.type === 'speak' && typeof message.id === 'string') {
        const spoken = typeof (message as { text?: unknown }).text === 'string' ? (message as { text: string }).text : ''
        const silent = (message as { silent?: unknown }).silent === true
        debug(`stdin speak id=${message.id} chars=${spoken.length} silent=${silent}`)
        if (engine) engine.speak(message.id, spoken, silent)
        else {
          emit({ type: 'playback', id: message.id, phase: 'start' })
          emit({ type: 'playback', id: message.id, phase: 'end' })
        }
        return
      }
      if (message.type === 'stop-speak') engine?.stopSpeak()
    } catch (error) {
      // One bad command must not take the microphone down for the rest of the session.
      fail(error)
      // A play request that never started still needs its end, or the host queue waits forever.
      if (message.type === 'speak' && typeof message.id === 'string') {
        emit({ type: 'playback', id: message.id, phase: 'end' })
      }
    }
  })
  lines.on('close', () => {
    try { engine?.close() } catch { /* native streams may already be gone */ }
    process.exit(0)
  })
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    // Closing the microphone from a signal handler throws inside the native addon
    // and aborts the process. Exiting lets the operating system release the device.
    process.on(signal, () => { process.exit(0) })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()

/** 声母里最容易互相听错的几个：中文里 l/n 不分，r/l 也常混。 */
const CONFUSABLE_INITIAL = new Set(['l', 'n', 'r', ''])

function splitInitial(syllable: string): [string, string] {
  const match = /^(zh|ch|sh|[bpmfdtnlgkhjqxrzcsyw])?(.*)$/.exec(syllable)
  return [match?.[1] ?? '', match?.[2] ?? syllable]
}

/** 韵母一致、声母只在 l/n/r 之间不同，就算「可能是同一个人名」。 */
function nearPronunciation(text: string, target: readonly string[]): boolean {
  const got = pinyin(text, { toneType: 'none', type: 'array' })
  if (got.length !== target.length) return false
  let fuzzy = 0
  for (let i = 0; i < got.length; i += 1) {
    if (got[i] === target[i]) continue
    const [gotInitial, gotFinal] = splitInitial(got[i])
    const [wantInitial, wantFinal] = splitInitial(target[i])
    if (gotFinal !== wantFinal) return false
    if (!CONFUSABLE_INITIAL.has(gotInitial) || !CONFUSABLE_INITIAL.has(wantInitial)) return false
    fuzzy += 1
  }
  return fuzzy > 0
}