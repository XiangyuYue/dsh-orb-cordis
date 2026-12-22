/**
 * Microphone capture for the voice child.
 * A native helper supplies echo-cancelled PCM when it is installed. Otherwise
 * node-cpal opens the default input and the host turns listening off while
 * our own speech is playing.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const TARGET_RATE = 16000
const READY_MS = 5000
/** Grace period for a helper to leave after stdin closes before it is killed. */
const CLOSE_KILL_MS = 500

export type CaptureFailure = 'mic-denied' | 'no-device' | 'unavailable' | 'failed' | 'crashed' | 'silent'

export interface CaptureHandlers {
  onPcm(samples: Float32Array): void
  onReady(info: { aec: boolean }): void
  onFailure(reason: CaptureFailure, detail: string): void
}

export interface CaptureSource {
  start(handlers: CaptureHandlers): void
  close(): void
}

export interface CpalNative {
  cpal: any
  sherpa: { LinearResampler: new (from: number, to: number) => { resample(samples: Float32Array): Float32Array } }
}

/** The helper named by the test env, or the prebuild next to this file. */
export function captureBinary(): string | undefined {
  const fromEnv = process.env.DSH_ORB_CAPTURE_BIN
  if (fromEnv) return fromEnv
  const name = process.platform === 'win32'
    ? 'win32-x64/dsh-orb-voice-capture.exe'
    : 'darwin-universal/dsh-orb-voice-capture'
  for (const url of [new URL(`./prebuilds/${name}`, import.meta.url), new URL(`../prebuilds/${name}`, import.meta.url)]) {
    const path = fileURLToPath(url)
    if (existsSync(path)) return path
  }
  return undefined
}

export class NativeCapture implements CaptureSource {
  private child: ChildProcessWithoutNullStreams | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private killTimer: ReturnType<typeof setTimeout> | undefined
  private lines: ReturnType<typeof createInterface> | undefined
  private settled = false
  private reportedError = false
  /** 主动关闭（换源/停止听）时 helper 也会退出，那不是崩溃。 */
  private closing = false
  private gone = false
  /** True once the helper process has exited (or was never started). */
  exited = false
  /** Notified after the process is gone, so a new capture never races it for the device. */
  onExit: (() => void) | undefined

  constructor(private readonly binary: string, onExit?: () => void) {
    this.onExit = onExit
  }

  start(handlers: CaptureHandlers): void {
    if (this.child) return
    this.exited = false
    const script = /\.(?:mjs|cjs|js)$/.test(this.binary)
    const child = spawn(script ? process.execPath : this.binary, script ? [this.binary] : [], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    this.timer = setTimeout(() => {
      this.fail(handlers, 'unavailable', 'capture ready timed out')
      child.kill()
    }, READY_MS)
    let pending = Buffer.alloc(0)
    child.stdout.on('data', (chunk: Buffer) => {
      if (this.settled) return
      pending = Buffer.concat([pending, chunk])
      const usable = pending.length - (pending.length % 4)
      if (usable < 4) return
      const slice = Buffer.from(pending.subarray(0, usable))
      pending = Buffer.from(pending.subarray(usable))
      const samples = new Float32Array(slice.buffer, slice.byteOffset, usable / 4)
      handlers.onPcm(new Float32Array(samples))
    })
    const lines = createInterface({ input: child.stderr })
    this.lines = lines
    lines.on('line', (line) => {
      let message: { event?: string, aec?: unknown, code?: unknown, message?: unknown }
      try {
        message = JSON.parse(line) as typeof message
      } catch {
        process.stderr.write(`${line}\n`)
        return
      }
      if (message.event === 'ready') {
        if (this.settled) return
        if (this.timer) clearTimeout(this.timer)
        this.timer = undefined
        handlers.onReady({ aec: message.aec === true })
        return
      }
      if (message.event === 'error') {
        const code = message.code
        const reason: CaptureFailure = code === 'mic-denied' || code === 'no-device' || code === 'unavailable' || code === 'failed'
          ? code
          : 'failed'
        this.reportedError = true
        this.fail(handlers, reason, typeof message.message === 'string' ? message.message : reason)
      }
    })
    child.on('error', (error) => {
      this.fail(handlers, 'failed', error.message)
      this.cleanup(child, lines)
    })
    child.on('exit', () => {
      const notify = !this.reportedError && !this.closing
      if (notify) {
        if (!this.settled) this.fail(handlers, 'crashed', 'capture exited before ready')
        else handlers.onFailure('crashed', 'capture exited after ready')
      }
      this.cleanup(child, lines)
    })
    // close (not exit) is emitted for spawn errors as well; cleanup is idempotent.
    child.on('close', () => this.cleanup(child, lines))
  }

  close(): void {
    this.closing = true
    this.settled = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    const child = this.child
    if (!child) {
      this.finishGone()
      return
    }
    try { child.stdin.end() } catch { /* stdin may already be gone */ }
    if (this.gone || child.exitCode !== null || child.signalCode !== null) {
      this.finishGone()
      return
    }
    if (this.killTimer) clearTimeout(this.killTimer)
    this.killTimer = setTimeout(() => {
      this.killTimer = undefined
      if (!this.gone && child.exitCode === null && child.signalCode === null) {
        try { child.kill() } catch { /* already gone */ }
      }
    }, CLOSE_KILL_MS)
    this.killTimer.unref?.()
  }

  private cleanup(child: ChildProcessWithoutNullStreams, lines: ReturnType<typeof createInterface>): void {
    if (this.child === child) this.child = undefined
    if (this.lines === lines) this.lines = undefined
    try { lines.close() } catch { /* already closed */ }
    if (this.gone) return
    this.gone = true
    this.exited = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    if (this.killTimer) clearTimeout(this.killTimer)
    this.killTimer = undefined
    this.onExit?.()
  }

  private finishGone(): void {
    if (this.gone) return
    this.gone = true
    this.exited = true
    if (this.killTimer) clearTimeout(this.killTimer)
    this.killTimer = undefined
    if (this.lines) {
      try { this.lines.close() } catch { /* already closed */ }
      this.lines = undefined
    }
    this.onExit?.()
  }

  private fail(handlers: CaptureHandlers, reason: CaptureFailure, detail: string): void {
    if (this.settled) return
    this.settled = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    handlers.onFailure(reason, detail)
  }
}

/** The previous node-cpal input. It does not cancel echo. */
export class CpalCapture implements CaptureSource {
  private stream: { close(): void, play(): void } | undefined
  private closed = false

  constructor(private readonly native: CpalNative) {}

  start(handlers: CaptureHandlers): void {
    try {
      const { cpal, sherpa } = this.native
      const device = cpal.defaultHost().defaultInputDevice()
      if (!device) {
        handlers.onFailure('no-device', 'no input device')
        return
      }
      const capture = pickCapture(cpal, device)
      const resampler = capture.needsResample ? new sherpa.LinearResampler(capture.rate, TARGET_RATE) : undefined
      // node-cpal can hand back a running stream that never leaves zero (an Intel Smart Sound
      // device does exactly this here). One second of pure silence is not an ambient room, and
      // the caller needs to hear about it so it can fall back to the capture helper.
      let silentSamples = 0
      let heardAnything = false
      let silenceReported = false
      const stream = device.buildInputStream(
        capture.config,
        cpal.SampleFormat.F32,
        (data: Float32Array) => {
          if (this.closed || silenceReported) return
          if (!heardAnything) {
            for (let i = 0; i < data.length; i += 1) {
              if (data[i] !== 0) { heardAnything = true; break }
            }
            if (!heardAnything) {
              silentSamples += data.length
              if (silentSamples >= TARGET_RATE) {
                silenceReported = true
                handlers.onFailure('silent', 'node-cpal delivered one second of exact silence')
                return
              }
            }
          }
          let mono = toMono(data, capture.channels)
          if (resampler) mono = resampler.resample(mono)
          handlers.onPcm(mono)
        },
        (error: unknown) => {
          const message = error instanceof Error ? error.message : String(error)
          if (message.includes('underrun') || message.includes('overrun')) {
            try { stream.play() } catch { /* the next error reports the real failure */ }
            return
          }
          handlers.onFailure('failed', message)
        },
      )
      handlers.onReady({ aec: false })
      stream.play()
      this.stream = stream
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      handlers.onFailure('failed', message)
    }
  }

  close(): void {
    this.closed = true
    const stream = this.stream
    this.stream = undefined
    try { stream?.close() } catch { /* the device may already be gone */ }
  }
}

function toMono(data: Float32Array, channels: number): Float32Array {
  if (channels <= 1) return data
  const frames = Math.floor(data.length / channels)
  const out = new Float32Array(frames)
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0
    for (let channel = 0; channel < channels; channel += 1) sum += data[frame * channels + channel] ?? 0
    out[frame] = sum / channels
  }
  return out
}

function pickCapture(cpal: any, device: any): { config: unknown, channels: number, rate: number, needsResample: boolean } {
  const ranges = [...device.supportedInputConfigs()]
  const f32 = ranges.filter((range: any) => range.sampleFormat() === cpal.SampleFormat.F32)
  const exact = f32.find((range: any) => range.channels() === 1 && range.containsRate(TARGET_RATE))
    ?? f32.find((range: any) => range.containsRate(TARGET_RATE))
  if (exact) {
    return {
      config: new cpal.StreamConfig({ channels: exact.channels(), sampleRate: TARGET_RATE, bufferSize: cpal.BufferSize.Default }),
      channels: exact.channels(),
      rate: TARGET_RATE,
      needsResample: false,
    }
  }
  const fallback = device.defaultInputConfig()
  const config = fallback.config()
  return { config, channels: config.channels, rate: config.sampleRate, needsResample: config.sampleRate !== TARGET_RATE }
}