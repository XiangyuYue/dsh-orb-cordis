import { webSocket } from '@kit.NetworkKit'
import { BusinessError } from '@kit.BasicServicesKit'
import { common } from '@kit.AbilityKit'
import { migrateLegacyCloudUrl, caPathFor } from './CloudTls'

/** What one message carried, as the host stores it: the phone fetches bytes by id. */
export interface BlockAttachment {
  kind: string
  attachmentId: string
  mediaType?: string
  width?: number
  height?: number
  name?: string
  bytes?: number
  /** Local preview while an optimistic message has not been confirmed by the host yet. */
  localUri?: string
}

export interface MobileBlock {
  key: string
  kind: string
  text: string
  running: boolean
  response?: boolean
  interrupted?: boolean
  attachments?: BlockAttachment[]
  /** Optimistic UI state only: sending, queued offline, or failed and retryable. */
  localState?: string
  localAt?: number
}

export interface VoiceAudioClip {
  seq: number
  id: string
  key?: string
  text?: string
  url: string
  mime: string
  sampleRate: number
  durationMs: number
  bytes: number
  createdAt: number
}

export interface ServerEvent {
  type: string
  protocol?: number
  name?: string
  sessionId?: string | null
  running?: boolean
  messages?: MobileBlock[]
  key?: string
  kind?: string
  text?: string
  message?: string
  response?: boolean
  interrupted?: boolean
  clientId?: string
  attachments?: BlockAttachment[]
  audio?: VoiceAudioClip[]
  seq?: number
  id?: string
  url?: string
  mime?: string
  sampleRate?: number
  durationMs?: number
  bytes?: number
  createdAt?: number
  pcOnline?: boolean
  bridge?: boolean
}

interface ClientMessage {
  type: string
  text?: string
  clientId?: string
  attachments?: string[]
}

export interface OrbClientListener {
  onEvent: (event: ServerEvent) => void
  onState: (state: string, detail: string) => void
  /** Fired whenever hello/bridge-status changes the computer-availability state. */
  onPcOnline?: (pcOnline: boolean, bridge: boolean) => void
}

/** One in-flight socket. Every callback captures its own attempt, never a shared `socket`. */
interface ConnectAttempt {
  id: number
  socket: webSocket.WebSocket
  rawEndpoint: string
  normalizedEndpoint: string
  timeout: number
  finished: boolean
}

/** Reconnecting, multi-address WebSocket client for the public mobile protocol. */
export class OrbClient {
  /** Must equal MOBILE_PROTOCOL_VERSION on the host; a mismatch is reported, never papered over. */
  static readonly protocol: number = 3
  private readonly listener: OrbClientListener
  private readonly context: common.UIAbilityContext
  /** Defaults to online so a direct LAN gateway without bridge metadata is never gated. */
  private pcOnline: boolean = true
  private bridge: boolean = false
  private candidates: string[] = []
  private token: string = ''
  private shouldConnect: boolean = false
  private connected: boolean = false
  private active: string = ''
  private retries: number = 0
  private reconnectTimer: number = -1
  private staggerTimer: number = -1
  private pingTimer: number = -1
  private watchdogTimer: number = -1
  private lastMessageAt: number = 0
  private lastSyncAt: number = 0
  private attemptSeq: number = 0
  private cycle: number = 0
  private nextCandidateIndex: number = 0
  private activeAttempt: ConnectAttempt | null = null
  private readonly attempts: Map<number, ConnectAttempt> = new Map()

  constructor(endpoints: string[], token: string, listener: OrbClientListener, context: common.UIAbilityContext) {
    this.listener = listener
    this.context = context
    this.configure(endpoints, token)
  }

  /** Replace the candidate list; callers stop/start or reconnectNow afterwards. */
  configure(endpoints: string[], token: string): void {
    const next: string[] = []
    for (const raw of endpoints) {
      const value = migrateLegacyCloudUrl(raw)
      if (value !== '' && !next.includes(value)) next.push(value)
    }
    this.candidates = next
    this.token = token.trim()
  }

  static normalizeEndpoint(raw: string): string {
    let endpoint = migrateLegacyCloudUrl(raw)
    if (endpoint.startsWith('http://')) endpoint = `ws://${endpoint.substring(7)}`
    if (endpoint.startsWith('https://')) endpoint = `wss://${endpoint.substring(8)}`
    if (!endpoint.startsWith('ws://') && !endpoint.startsWith('wss://')) endpoint = `ws://${endpoint}`
    while (endpoint.endsWith('/')) endpoint = endpoint.substring(0, endpoint.length - 1)
    if (!endpoint.endsWith('/ws')) endpoint = `${endpoint}/ws`
    return endpoint
  }

  isConnected(): boolean {
    return this.connected && this.activeAttempt !== null
  }

  /** True while at least one candidate socket is being opened or a stagger timer is armed. */
  isConnecting(): boolean {
    return this.attempts.size > 0 || this.staggerTimer >= 0
  }

  /** The address that actually won the race; HTTP uploads/attachments/audio use this. */
  activeEndpoint(): string {
    return this.active
  }

  /** The bridge reports false while the home computer is offline; direct LAN stays true. */
  isPcOnline(): boolean {
    return this.pcOnline !== false
  }

  isBridge(): boolean {
    return this.bridge
  }

  /** Normal prompts may enter this connection only while the computer can receive them. */
  canDeliverPrompt(): boolean {
    return this.isConnected() && (this.bridge !== true || this.pcOnline !== false)
  }

  start(): void {
    this.shouldConnect = true
    if (this.connected || this.isConnecting() || this.reconnectTimer >= 0) return
    this.beginCycle()
  }

  /** A healthy socket is never interrupted by a foreground resume or a status-pill tap. */
  reconnectNow(force: boolean = false): void {
    if (this.isConnected() && !force) return
    this.shouldConnect = true
    this.clearReconnectTimer()
    this.clearHeartbeat()
    this.cancelStagger()
    this.disposeAllAttempts()
    this.connected = false
    this.active = ''
    this.retries = 0
    this.lastSyncAt = 0
    this.beginCycle()
  }

  /** Manual disconnect (or leaving the page): stop all retries and close every socket. */
  stop(): void {
    this.shouldConnect = false
    this.connected = false
    this.active = ''
    this.pcOnline = true
    this.bridge = false
    this.cycle += 1
    this.clearReconnectTimer()
    this.clearHeartbeat()
    this.cancelStagger()
    this.disposeAllAttempts()
    this.listener.onState('未连接', '')
  }

  /**
   * `attachments` are upload ids from `POST /upload`, already stored on the host.
   * `clientId` is the caller's optimistic-bubble key when it has one: the host echoes it on
   * `accepted`/`error`, which is how a failed send finds exactly that bubble again.
   */
  sendPrompt(text: string, attachments: string[] = [], clientId: string = ''): boolean {
    const message: ClientMessage = { type: 'prompt', text: text, clientId: clientId !== '' ? clientId : this.clientId() }
    if (attachments.length > 0) message.attachments = attachments
    return this.send(message)
  }

  /** Interrupt the running turn and immediately replace it with this instruction. */
  sendInterject(text: string, attachments: string[] = [], clientId: string = ''): boolean {
    const message: ClientMessage = { type: 'interject', text: text, clientId: clientId !== '' ? clientId : this.clientId() }
    if (attachments.length > 0) message.attachments = attachments
    return this.send(message)
  }

  stopTurn(): boolean {
    return this.send({ type: 'stop' })
  }

  /** Snapshot requests are throttled to one every two seconds, even if a button is spammed. */
  sync(): boolean {
    const now = Date.now()
    if (now - this.lastSyncAt < 2000) return false
    const ok = this.send({ type: 'sync' })
    if (ok) this.lastSyncAt = now
    return ok
  }

  private clientId(): string {
    return `${Date.now()}-${Math.floor(Math.random() * 1000000)}`
  }

  private beginCycle(): void {
    if (!this.shouldConnect) return
    if (this.candidates.length === 0 || this.token === '') {
      this.listener.onState('未配置', '请先填写电脑地址和配对令牌。')
      return
    }
    this.clearReconnectTimer()
    this.cancelStagger()
    this.disposeAllAttempts()
    this.connected = false
    this.active = ''
    this.pcOnline = true
    this.bridge = false
    this.cycle += 1
    const cycle = this.cycle
    this.nextCandidateIndex = 0
    this.listener.onState('连接中', '')
    this.startAttempt(0, cycle)
    if (this.candidates.length > 1) this.armStagger(cycle, 700)
  }

  /** Staggered racing: do not wait for the first address to time out before trying the next. */
  private armStagger(cycle: number, delay: number): void {
    this.cancelStagger()
    this.staggerTimer = setTimeout(() => {
      this.staggerTimer = -1
      if (cycle !== this.cycle || !this.shouldConnect || this.connected) return
      if (this.nextCandidateIndex >= this.candidates.length) return
      const index = this.nextCandidateIndex
      this.startAttempt(index, cycle)
      if (this.nextCandidateIndex < this.candidates.length) this.armStagger(cycle, 700)
    }, delay)
  }

  private startAttempt(index: number, cycle: number): void {
    if (cycle !== this.cycle || !this.shouldConnect || this.connected) return
    if (index < 0 || index >= this.candidates.length) return
    if (index + 1 > this.nextCandidateIndex) this.nextCandidateIndex = index + 1
    else if (index === this.nextCandidateIndex) this.nextCandidateIndex = index + 1
    const raw = this.candidates[index]
    const normalized = OrbClient.normalizeEndpoint(raw)
    if (normalized === '' || this.token === '') return
    const socket = webSocket.createWebSocket()
    this.attemptSeq += 1
    const attempt: ConnectAttempt = {
      id: this.attemptSeq,
      socket: socket,
      rawEndpoint: raw,
      normalizedEndpoint: normalized,
      timeout: -1,
      finished: false
    }
    this.attempts.set(attempt.id, attempt)
    attempt.timeout = setTimeout(() => {
      this.failAttempt(attempt, cycle, '连接超时，请检查电脑和手机是否在同一 Wi-Fi。')
    }, 3500)

    socket.on('open', () => {
      if (attempt.finished || cycle !== this.cycle || !this.shouldConnect) {
        this.disposeAttempt(attempt, true)
        return
      }
      if (this.connected) {
        this.disposeAttempt(attempt, true)
        return
      }
        // Winner: stop the race before touching shared state, so a late loser cannot interfere.
      this.pcOnline = true
      this.bridge = false
      this.cancelStagger()
      this.clearReconnectTimer()
      this.disposeOtherAttempts(attempt.id)
      if (attempt.timeout >= 0) clearTimeout(attempt.timeout)
      attempt.timeout = -1
      this.attempts.delete(attempt.id)
      this.activeAttempt = attempt
      this.connected = true
      this.active = attempt.rawEndpoint
      this.retries = 0
      this.lastMessageAt = Date.now()
      this.listener.onState('已连接', '')
      this.startHeartbeat()
      // The host sends `hello` on connect; no automatic sync storm is needed here.
    })

    socket.on('message', (error: BusinessError, data: string | ArrayBuffer) => {
      if (!this.isWinner(attempt, cycle)) return
      if (error) {
        this.listener.onState('消息异常', error.message)
        return
      }
      if (typeof data !== 'string') return
      this.lastMessageAt = Date.now()
      try {
        const event = JSON.parse(data) as ServerEvent
        if (typeof event.type === 'string') {
          this.applyAvailability(event)
          this.listener.onEvent(event)
        }
      } catch (_) {
        this.listener.onState('消息异常', '电脑返回了无法识别的内容。')
      }
    })

    socket.on('error', (error: BusinessError) => {
      if (attempt === this.activeAttempt && this.connected) {
        this.failActive(attempt, error.message)
        return
      }
      this.failAttempt(attempt, cycle, error.message)
    })

    socket.on('close', (_error: BusinessError, _data: webSocket.CloseResult) => {
      if (attempt === this.activeAttempt && this.connected) {
        this.failActive(attempt, '连接已断开')
        return
      }
      this.failAttempt(attempt, cycle, '连接已断开')
    })

    try {
      const options: webSocket.WebSocketRequestOptions = {
        header: { Authorization: `Bearer ${this.token}` }
      }
      const cp = caPathFor(this.context, normalized)
      if (cp !== '') options.caPath = cp
      socket.connect(normalized, options, (error: BusinessError) => {
        if (error) {
          if (attempt === this.activeAttempt && this.connected) this.failActive(attempt, error.message)
          else this.failAttempt(attempt, cycle, error.message)
        }
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.failAttempt(attempt, cycle, message)
    }
  }

  private applyAvailability(event: ServerEvent): void {
    let changed = false
    if (event.type === 'hello') {
      const nextOnline = event.pcOnline !== false
      const nextBridge = event.bridge === true
      changed = this.pcOnline !== nextOnline || this.bridge !== nextBridge
      this.pcOnline = nextOnline
      this.bridge = nextBridge
    } else if (event.type === 'bridge-status' && typeof event.pcOnline === 'boolean') {
      changed = this.pcOnline !== event.pcOnline
      this.pcOnline = event.pcOnline
    } else {
      return
    }
    if (changed && this.listener.onPcOnline !== undefined) this.listener.onPcOnline(this.pcOnline, this.bridge)
  }

  private isWinner(attempt: ConnectAttempt, cycle: number): boolean {
    return cycle === this.cycle && this.connected && this.activeAttempt === attempt && !attempt.finished
  }

  /** A losing attempt is silent: remove every listener before closing it. */
  private failAttempt(attempt: ConnectAttempt, cycle: number, detail: string): void {
    if (attempt.finished || cycle !== this.cycle) return
    if (attempt === this.activeAttempt) {
      this.failActive(attempt, detail)
      return
    }
    if (!this.attempts.has(attempt.id)) return
    this.disposeAttempt(attempt, true)
    if (!this.shouldConnect || this.connected) return
    // If another candidate is still in flight, let it finish. Otherwise start the next one now.
    if (this.nextCandidateIndex < this.candidates.length) {
      this.listener.onState('连接中', detail)
      const index = this.nextCandidateIndex
      this.startAttempt(index, cycle)
      if (this.nextCandidateIndex < this.candidates.length) this.armStagger(cycle, 700)
      return
    }
    if (this.attempts.size > 0 || this.staggerTimer >= 0) {
      this.listener.onState('连接中', detail)
      return
    }
    this.listener.onState('连接失败', detail)
    this.scheduleReconnect()
  }

  /** Error/close on the chosen socket: tear down heartbeats and retry with short backoff. */
  private failActive(attempt: ConnectAttempt, detail: string): void {
    if (this.activeAttempt !== attempt) return
    this.clearHeartbeat()
    this.disposeAttempt(attempt, true)
    this.activeAttempt = null
    this.connected = false
    this.active = ''
    if (!this.shouldConnect) return
    this.listener.onState('已断开', detail)
    this.scheduleReconnect()
  }

  private startHeartbeat(): void {
    this.clearHeartbeat()
    this.pingTimer = setInterval(() => {
      if (!this.connected || this.activeAttempt === null) return
      const ping: ClientMessage = { type: 'ping' }
      try {
        this.activeAttempt.socket.send(JSON.stringify(ping), (_error: BusinessError) => {})
      } catch (_) {
        // The watchdog below turns a dead socket into a reconnect.
      }
    }, 20000)
    this.watchdogTimer = setInterval(() => {
      if (!this.connected || this.activeAttempt === null) return
      if (Date.now() - this.lastMessageAt > 50000) {
        this.failActive(this.activeAttempt, '长时间没有收到电脑的消息，正在重连…')
      }
    }, 5000)
  }

  private clearHeartbeat(): void {
    if (this.pingTimer >= 0) clearInterval(this.pingTimer)
    if (this.watchdogTimer >= 0) clearInterval(this.watchdogTimer)
    this.pingTimer = -1
    this.watchdogTimer = -1
  }

  private scheduleReconnect(): void {
    if (!this.shouldConnect || this.connected || this.reconnectTimer >= 0) return
    this.retries += 1
    const exponent = Math.min(this.retries - 1, 4)
    const delay = Math.min(5000, 500 * Math.pow(2, exponent))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = -1
      this.beginCycle()
    }, delay)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer >= 0) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = -1
  }

  private cancelStagger(): void {
    if (this.staggerTimer >= 0) clearTimeout(this.staggerTimer)
    this.staggerTimer = -1
  }

  private disposeAttempt(attempt: ConnectAttempt, close: boolean): void {
    if (attempt.finished) return
    attempt.finished = true
    if (attempt.timeout >= 0) clearTimeout(attempt.timeout)
    attempt.timeout = -1
    this.attempts.delete(attempt.id)
    try {
      attempt.socket.off('open')
      attempt.socket.off('message')
      attempt.socket.off('error')
      attempt.socket.off('close')
    } catch (_) {
      // The socket may already be torn down.
    }
    if (close) {
      try {
        attempt.socket.close((_error: BusinessError) => {})
      } catch (_) {
        // Closing an already-suspended socket is harmless.
      }
    }
  }

  private disposeOtherAttempts(winnerId: number): void {
    const ids: number[] = []
    this.attempts.forEach((_attempt: ConnectAttempt, id: number) => {
      if (id !== winnerId) ids.push(id)
    })
    for (const id of ids) {
      const attempt = this.attempts.get(id)
      if (attempt !== undefined) this.disposeAttempt(attempt, true)
    }
  }

  private disposeAllAttempts(): void {
    const pending: ConnectAttempt[] = []
    this.attempts.forEach((attempt: ConnectAttempt) => { pending.push(attempt) })
    for (const attempt of pending) this.disposeAttempt(attempt, true)
    const active = this.activeAttempt
    this.activeAttempt = null
    if (active !== null) this.disposeAttempt(active, true)
  }

  private send(message: ClientMessage): boolean {
    const attempt = this.activeAttempt
    if (!this.connected || attempt === null) {
      this.listener.onState('尚未连接', '当前没有可用的连接。')
      return false
    }
    try {
      attempt.socket.send(JSON.stringify(message), (error: BusinessError) => {
        // A late callback from a replaced socket must not fail a newer optimistic message.
        if (error && this.activeAttempt === attempt) this.listener.onState('发送失败', error.message)
      })
      return true
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      this.listener.onState('发送失败', detail)
      return false
    }
  }
}
