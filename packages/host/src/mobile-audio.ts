/** Bounded WAV outbox shared by the voice child mirror and the phone HTTP gateway. */

import { mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const MAX_CLIPS = 24
const MAX_TOTAL_BYTES = 12 * 1024 * 1024
const MAX_CLIP_BYTES = 6 * 1024 * 1024
const MAX_CLIP_SECONDS = 120

export interface VoiceAudioFrame {
  readonly id: string
  readonly rate: number
  readonly frames: number
  readonly pcm: string
  readonly key?: string
  readonly text?: string
}

export interface MobileAudioClip {
  readonly seq: number
  readonly id: string
  readonly key?: string
  readonly text?: string
  readonly url: string
  readonly mime: 'audio/wav'
  readonly sampleRate: number
  readonly durationMs: number
  readonly bytes: number
  readonly createdAt: number
}

export class MobileAudioOutbox {
  private sequence = 0
  private clips: MobileAudioClip[] = []

  constructor(private readonly dir: string) {}

  start(): void {
    rmSync(this.dir, { recursive: true, force: true })
    mkdirSync(this.dir, { recursive: true })
    this.sequence = 0
    this.clips = []
  }

  stop(): void {
    this.clips = []
    this.sequence = 0
    rmSync(this.dir, { recursive: true, force: true })
  }

  list(): MobileAudioClip[] {
    return [...this.clips]
  }

  write(frame: VoiceAudioFrame): MobileAudioClip | undefined {
    const rate = Math.trunc(frame.rate)
    const frames = Math.trunc(frame.frames)
    if (rate < 8000 || rate > 96000 || frames <= 0 || frames > rate * MAX_CLIP_SECONDS) return undefined
    const pcm = Buffer.from(frame.pcm, 'base64')
    if (pcm.length !== frames * 2 || pcm.length > MAX_CLIP_BYTES) return undefined
    const seq = ++this.sequence
    const temporary = join(this.dir, `${seq}.${process.pid}.tmp`)
    const file = join(this.dir, `${seq}.wav`)
    try {
      const header = wavHeader(rate, pcm.length)
      writeFileSync(temporary, Buffer.concat([header, pcm]))
      renameSync(temporary, file)
    } catch {
      rmSync(temporary, { force: true })
      return undefined
    }
    const clip: MobileAudioClip = {
      seq,
      id: frame.id,
      ...(frame.key === undefined ? {} : { key: frame.key }),
      ...(frame.text === undefined ? {} : { text: frame.text }),
      url: `/audio/${seq}.wav`,
      mime: 'audio/wav',
      sampleRate: rate,
      durationMs: Math.round(frames / rate * 1000),
      bytes: pcm.length + 44,
      createdAt: Date.now(),
    }
    this.clips.push(clip)
    this.prune()
    return clip
  }

  read(seq: number): { clip: MobileAudioClip; data: Buffer } | undefined {
    const clip = this.clips.find((item) => item.seq === seq)
    if (!clip) return undefined
    try {
      return { clip, data: readFileSync(join(this.dir, `${seq}.wav`)) }
    } catch {
      return undefined
    }
  }

  private prune(): void {
    let total = this.clips.reduce((sum, clip) => sum + clip.bytes, 0)
    while (this.clips.length > MAX_CLIPS || total > MAX_TOTAL_BYTES) {
      const oldest = this.clips.shift()
      if (!oldest) break
      total -= oldest.bytes
      try { unlinkSync(join(this.dir, `${oldest.seq}.wav`)) } catch { /* already gone */ }
    }
  }
}

function wavHeader(sampleRate: number, dataBytes: number): Buffer {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + dataBytes, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20) // integer PCM
  header.writeUInt16LE(1, 22) // mono
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(dataBytes, 40)
  return header
}
