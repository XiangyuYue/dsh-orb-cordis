/**
 * Opt-in, content-free timing evidence for the Windows duplex work.
 *
 * Every process uses the same wall clock for cross-process ordering and its own
 * monotonic clock for local durations. A speech id ties the child's audio to the
 * host's cancellation and the orb's turn. No utterance, reply, path or error text
 * is accepted by the record shape.
 */

import { appendFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'

export const VOICE_TRACE_MARKER = join(tmpdir(), 'dsh-orb-voice-trace.on')
export const VOICE_TRACE_FILE = join(tmpdir(), 'dsh-orb-voice-trace.jsonl')

export interface VoiceTraceFields {
  readonly speechId?: string
  readonly turn?: number
  readonly playbackId?: string
  readonly mode?: string
  readonly outcome?: string
  readonly hadPlayer?: boolean
  readonly hadArmed?: boolean
  readonly accepted?: boolean
}

interface VoiceTraceOptions {
  readonly enabled?: () => boolean
  readonly wall?: () => number
  readonly mono?: () => number
  readonly write?: (line: string) => void
}

function defaultWrite(line: string): void {
  appendFileSync(VOICE_TRACE_FILE, line, 'utf8')
}

export class VoiceTrace {
  private sequence = 0
  private speechSequence = 0
  private readonly enabled: () => boolean
  private readonly wall: () => number
  private readonly mono: () => number
  private readonly write: (line: string) => void

  constructor(private readonly source: 'child' | 'host' | 'orb' | 'test', options: VoiceTraceOptions = {}) {
    this.enabled = options.enabled ?? (() => existsSync(VOICE_TRACE_MARKER))
    this.wall = options.wall ?? Date.now
    this.mono = options.mono ?? (() => performance.now())
    this.write = options.write ?? defaultWrite
  }

  /** Allocate an id even while tracing is off, so existing messages need no mode switch. */
  nextSpeechId(): string {
    this.speechSequence += 1
    return `s${process.pid}-${this.speechSequence}`
  }

  mark(event: string, fields: VoiceTraceFields = {}): void {
    if (!this.enabled()) return
    this.sequence += 1
    const record = {
      at: this.wall(),
      mono: this.mono(),
      source: this.source,
      pid: process.pid,
      seq: this.sequence,
      event,
      ...fields,
    }
    try {
      this.write(`${JSON.stringify(record)}\n`)
    } catch {
      // Diagnostics must never break listening, playback or cancellation.
    }
  }
}

export interface VoiceTraceRecord extends VoiceTraceFields {
  readonly at: number
  readonly source: string
  readonly event: string
}

export interface DuplexMeasurement {
  readonly speechId: string
  readonly stopPlaybackMs?: number
  readonly asrAfterOpenMs?: number
  readonly cancelAfterOpenMs?: number
  readonly cancelAfterAsrMs?: number
  readonly newTurnAfterCancelMs?: number
}

/**
 * Reduce raw events to the five durations used by the M0 baseline. Missing
 * stages stay undefined; negative values are retained as evidence of a race,
 * never clamped into a flattering zero.
 */
export function measureDuplexTrace(records: readonly VoiceTraceRecord[]): DuplexMeasurement[] {
  const ids = new Set(records.flatMap((record) => record.speechId ? [record.speechId] : []))
  return [...ids].sort().map((speechId) => {
    const own = records.filter((record) => record.speechId === speechId)
    const first = (event: string, source?: string, after?: number) => own.find((record) => record.event === event
      && (source === undefined || record.source === source)
      && (after === undefined || record.at >= after))?.at
    const opened = first('vad-open', 'child')
    const stopped = opened === undefined ? undefined : first('playback-stop', 'child', opened)
    const acceptedAsr = own.find((record) => record.event === 'asr-final' && record.source === 'child' && record.accepted === true)?.at
    const cancel = first('cancel-request', 'orb')
    const begun = cancel === undefined ? undefined : first('turn-begin', 'orb', cancel)
    return {
      speechId,
      ...(opened !== undefined && stopped !== undefined ? { stopPlaybackMs: stopped - opened } : {}),
      ...(opened !== undefined && acceptedAsr !== undefined ? { asrAfterOpenMs: acceptedAsr - opened } : {}),
      ...(opened !== undefined && cancel !== undefined ? { cancelAfterOpenMs: cancel - opened } : {}),
      ...(acceptedAsr !== undefined && cancel !== undefined ? { cancelAfterAsrMs: cancel - acceptedAsr } : {}),
      ...(cancel !== undefined && begun !== undefined ? { newTurnAfterCancelMs: begun - cancel } : {}),
    }
  })
}

