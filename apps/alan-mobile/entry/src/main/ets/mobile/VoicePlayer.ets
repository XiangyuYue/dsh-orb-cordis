import { http } from '@kit.NetworkKit'
import { media } from '@kit.MediaKit'
import { audio } from '@kit.AudioKit'
import { fileIo } from '@kit.CoreFileKit'
import { common } from '@kit.AbilityKit'
import { BusinessError } from '@kit.BasicServicesKit'
import { OrbClient, VoiceAudioClip } from './OrbClient'
import { caPathFor } from './CloudTls'

interface VoicePlayerListener {
  onPlaying: (playing: boolean) => void
  onError: (message: string) => void
}

/** Authenticated download → sandbox WAV → AVPlayer, one sentence at a time. */
export class VoicePlayer {
  private enabled: boolean = true
  private pumping: boolean = false
  private generation: number = 0
  private knownSeq: number = 0
  private queue: VoiceAudioClip[] = []
  private request: http.HttpRequest | null = null
  private player: media.AVPlayer | null = null
  private file: fileIo.File | null = null
  private endpoint: string
  private token: string
  private readonly context: common.UIAbilityContext
  private readonly listener: VoicePlayerListener

  constructor(context: common.UIAbilityContext, endpoint: string, token: string, listener: VoicePlayerListener) {
    this.context = context
    this.endpoint = endpoint
    this.token = token
    this.listener = listener
  }

  configure(endpoint: string, token: string): void {
    if (this.endpoint === endpoint && this.token === token) return
    this.endpoint = endpoint
    this.token = token
    // Only a genuinely different gateway invalidates queued audio; a routine hello on the same
    // connection must not interrupt the sentence that is currently playing.
    this.stop()
  }

  /** Reconnect snapshots are history, not an invitation to replay the whole outbox. */
  sync(clips: VoiceAudioClip[]): void {
    let latest = 0
    for (const clip of clips) latest = Math.max(latest, clip.seq)
    this.knownSeq = latest
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
    if (!enabled) this.stop()
  }

  enqueue(clip: VoiceAudioClip): void {
    if (clip.seq <= this.knownSeq) return
    this.knownSeq = clip.seq
    if (!this.enabled) return
    this.queue.push(clip)
    if (!this.pumping) {
      this.pumping = true
      this.pump().finally(() => {
        this.pumping = false
        this.listener.onPlaying(false)
      })
    }
  }

  stop(): void {
    this.generation += 1
    this.queue = []
    this.request?.destroy()
    this.request = null
    const player = this.player
    if (player !== null) player.stop().catch(() => {})
  }

  destroy(): void {
    this.enabled = false
    this.stop()
  }

  private async pump(): Promise<void> {
    while (this.enabled && this.queue.length > 0) {
      const clip = this.queue.shift()
      if (clip === undefined) break
      const generation = this.generation
      try {
        const path = await this.download(clip)
        if (generation !== this.generation || !this.enabled) {
          this.deleteFile(path)
          continue
        }
        await this.playFile(path, generation)
      } catch (error) {
        if (generation === this.generation && this.enabled) {
          const message = error instanceof Error ? error.message : String(error)
          this.listener.onError(`语音播放失败：${message}`)
        }
      }
    }
  }

  private async download(clip: VoiceAudioClip): Promise<string> {
    const normalized = OrbClient.normalizeEndpoint(this.endpoint)
    const base = normalized.substring(0, normalized.length - 3)
      .replace('wss://', 'https://')
      .replace('ws://', 'http://')
    const path = `${this.context.filesDir}/alan-voice-${clip.seq}.wav`
    const request = http.createHttp()
    this.request = request
    try {
      const url = `${base}${clip.url}`
      const options: http.HttpRequestOptions = {
        method: http.RequestMethod.GET,
        header: { Authorization: `Bearer ${this.token}` },
        expectDataType: http.HttpDataType.ARRAY_BUFFER,
        connectTimeout: 10000,
        readTimeout: 60000
      }
      const cp = caPathFor(this.context, url)
      if (cp !== '') options.caPath = cp
      const response = await request.request(url, options)
      if (response.responseCode !== 200) throw new Error(`HTTP ${response.responseCode}`)
      const bytes = response.result as ArrayBuffer
      const file = fileIo.openSync(path, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC)
      try {
        fileIo.writeSync(file.fd, bytes)
      } finally {
        fileIo.closeSync(file)
      }
      return path
    } finally {
      if (this.request === request) this.request = null
      request.destroy()
    }
  }

  private async playFile(path: string, generation: number): Promise<void> {
    if (generation !== this.generation) {
      this.deleteFile(path)
      return
    }
    const player = await media.createAVPlayer()
    this.player = player
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false
        const finish = (error?: Error): void => {
          if (settled) return
          settled = true
          if (error) reject(error)
          else resolve()
        }
        player.on('stateChange', (state: media.AVPlayerState) => {
          if (state === 'initialized') {
            player.audioRendererInfo = { usage: audio.StreamUsage.STREAM_USAGE_VOICE_ASSISTANT, rendererFlags: 0 }
            player.prepare().catch((error: BusinessError) => finish(new Error(error.message)))
          } else if (state === 'prepared') {
            if (generation !== this.generation) {
              player.stop().catch(() => {})
              return
            }
            player.play().catch((error: BusinessError) => finish(new Error(error.message)))
          } else if (state === 'playing') {
            this.listener.onPlaying(true)
          } else if (state === 'completed' || state === 'stopped') {
            finish()
          } else if (state === 'error') {
            finish(new Error('播放器进入错误状态'))
          }
        })
        player.on('error', (error: BusinessError) => finish(new Error(error.message)))
        const file = fileIo.openSync(path, fileIo.OpenMode.READ_ONLY)
        this.file = file
        player.fdSrc = { fd: file.fd }
      })
    } finally {
      player.off('stateChange')
      player.off('error')
      await player.release().catch(() => {})
      if (this.player === player) this.player = null
      this.closeFile()
      this.deleteFile(path)
    }
  }

  private closeFile(): void {
    const file = this.file
    this.file = null
    if (file !== null) fileIo.closeSync(file)
  }

  private deleteFile(path: string): void {
    try { fileIo.unlinkSync(path) } catch (_) { /* already gone */ }
  }
}
