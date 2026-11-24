import { webSocket } from '@kit.NetworkKit'
import { BusinessError } from '@kit.BasicServicesKit'

/** What one message carried, as the host stores it: the phone fetches bytes by id. */
export interface BlockAttachment {
  kind: string
  attachmentId: string
  mediaType?: string
  width?: number
  height?: number
  name?: string
  bytes?: number
}

export interface MobileBlock {
  key: string
  kind: string
  text: string
  running: boolean
  response?: boolean
  interrupted?: boolean
  attachments?: BlockAttachment[]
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
}

/** Reconnecting WebSocket client for the one public protocol in packages/host/src/mobile.ts. */
export class OrbClient {
  /** Must equal MOBILE_PROTOCOL_VERSION on the host; a mismatch is reported, never papered over. */
  static readonly protocol: number = 3
  private socket: webSocket.WebSocket | null = null
  private shouldConnect: boolean = false
  private connected: boolean = false
  private retries: number = 0
  private reconnectTimer: number = -1
  private endpoint: string = ''
  private token: string = ''
  private readonly listener: OrbClientListener

  constructor(endpoint: string, token: string, listener: OrbClientListener) {
    this.endpoint = OrbClient.normalizeEndpoint(endpoint)
    this.token = token.trim()
    this.listener = listener
  }

  static normalizeEndpoint(raw: string): string {
    let endpoint = raw.trim()
    if (endpoint.startsWith('http://')) endpoint = `ws://${endpoint.substring(7)}`
    if (endpoint.startsWith('https://')) endpoint = `wss://${endpoint.substring(8)}`
    if (!endpoint.startsWith('ws://') && !endpoint.startsWith('wss://')) endpoint = `ws://${endpoint}`
    while (endpoint.endsWith('/')) endpoint = endpoint.substring(0, endpoint.length - 1)
    if (!endpoint.endsWith('/ws')) endpoint = `${endpoint}/ws`
    return endpoint
  }

  isConnected(): boolean {
    return this.connected
  }

  start(): void {
    this.shouldConnect = true
    if (this.socket === null) this.open()
  }

  stop(): void {
    this.shouldConnect = false
    this.connected = false
    if (this.reconnectTimer >= 0) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = -1
    const socket = this.socket
    this.socket = null
    if (socket !== null) {
      socket.off('open')
      socket.off('message')
      socket.off('error')
      socket.off('close')
      socket.close((error: BusinessError) => {
        // Closing an already-suspended socket is harmless; no surface error is needed.
      })
    }
    this.listener.onState('未连接', '')
  }

  /** `attachments` are upload ids from `POST /upload`, already stored on the host. */
  sendPrompt(text: string, attachments: string[] = []): boolean {
    const message: ClientMessage = { type: 'prompt', text, clientId: `${Date.now()}` }
    if (attachments.length > 0) message.attachments = attachments
    return this.send(message)
  }

  stopTurn(): boolean {
    return this.send({ type: 'stop' })
  }

  sync(): boolean {
    return this.send({ type: 'sync' })
  }

  private open(): void {
    if (!this.shouldConnect || this.socket !== null) return
    if (this.endpoint === '' || this.token === '') {
      this.listener.onState('未配置', '请先填写电脑地址和配对令牌。')
      return
    }
    this.listener.onState('连接中', '')
    const socket = webSocket.createWebSocket()
    this.socket = socket
    const timeout = setTimeout(() => {
      if (this.socket === socket && !this.connected) this.fail(socket, '连接超时，请检查电脑和手机是否在同一 Wi-Fi。')
    }, 10000)

    socket.on('open', () => {
      if (this.socket !== socket) return
      clearTimeout(timeout)
      this.connected = true
      this.retries = 0
      this.listener.onState('已连接', '')
      this.sync()
    })

    socket.on('message', (error: BusinessError, data: string | ArrayBuffer) => {
      if (error) {
        this.listener.onState('消息异常', error.message)
        return
      }
      if (typeof data !== 'string') return
      try {
        const event = JSON.parse(data) as ServerEvent
        if (typeof event.type === 'string') this.listener.onEvent(event)
      } catch (_) {
        this.listener.onState('消息异常', '电脑返回了无法识别的内容。')
      }
    })

    socket.on('error', (error: BusinessError) => {
      this.fail(socket, error.message)
    })

    socket.on('close', (error: BusinessError, data: webSocket.CloseResult) => {
      clearTimeout(timeout)
      if (this.socket !== socket) return
      this.socket = null
      this.connected = false
      this.listener.onState('已断开', '正在等待重连…')
      this.scheduleReconnect()
    })

    socket.connect(this.endpoint, {
      header: { Authorization: `Bearer ${this.token}` }
    }, (error: BusinessError) => {
      if (error) this.fail(socket, error.message)
    })
  }

  private fail(socket: webSocket.WebSocket, detail: string): void {
    if (this.socket !== socket) return
    this.socket = null
    this.connected = false
    this.listener.onState('连接失败', detail)
    socket.close((error: BusinessError) => {})
    this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (!this.shouldConnect || this.reconnectTimer >= 0) return
    this.retries += 1
    const delay = Math.min(15000, 1000 * Math.pow(2, Math.min(this.retries - 1, 4)))
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = -1
      this.open()
    }, delay)
  }

  private send(message: ClientMessage): boolean {
    const socket = this.socket
    if (!this.connected || socket === null) {
      this.listener.onState('尚未连接', '等连接恢复后再发，刚才那句话还留在输入框里。')
      return false
    }
    socket.send(JSON.stringify(message), (error: BusinessError) => {
      if (error) this.listener.onState('发送失败', error.message)
    })
    return true
  }
}
