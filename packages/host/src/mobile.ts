/**
 * The phone is another view of the Orb, not another agent. This small WebSocket
 * gateway carries only chat blocks and turn controls; the DSH management server
 * and its credentials are never exposed on the LAN socket.
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { tokensMatch } from './routes.ts'
import type { MobileAudioClip, MobileAudioOutbox } from './mobile-audio.ts'

export const MOBILE_SETTINGS_FILE = 'orb-mobile.json'
export const MOBILE_PROTOCOL_VERSION = 1
export const MOBILE_DEFAULT_PORT = 17381
const MOBILE_MAX_MESSAGE_BYTES = 16 * 1024
const MOBILE_MAX_PROMPT_CHARS = 8000
const MOBILE_MAX_CLIENTS = 4
const MOBILE_HEARTBEAT_MS = 30_000

export interface MobileSettings {
  readonly enabled: boolean
  readonly host: string
  readonly port: number
  readonly token: string
}

export interface MobileMessage {
  readonly key: string
  readonly kind: 'user' | 'assistant' | 'notice'
  readonly text: string
  readonly running: boolean
  readonly response?: boolean
  readonly interrupted?: boolean
}

export interface MobileSnapshot {
  readonly sessionId: string | null
  readonly running: boolean
  readonly messages: readonly MobileMessage[]
  readonly audio?: readonly MobileAudioClip[]
}

interface MobileCallbacks {
  readonly name: () => string
  readonly snapshot: () => MobileSnapshot
  readonly prompt: (text: string) => Promise<void>
  readonly stop: () => Promise<void>
}

interface LiveSocket extends WebSocket {
  alive?: boolean
}

/** Read the opt-in file. Enabling without a token creates and saves one atomically. */
export function readMobileSettings(dir: string): MobileSettings {
  const file = join(dir, MOBILE_SETTINGS_FILE)
  let raw: Record<string, unknown> = {}
  try {
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>
    }
  } catch {
    // A broken file must not silently open an unauthenticated port.
    return { enabled: false, host: '0.0.0.0', port: MOBILE_DEFAULT_PORT, token: '' }
  }
  const port = typeof raw.port === 'number' && Number.isSafeInteger(raw.port) && raw.port >= 0 && raw.port <= 65535
    ? raw.port
    : MOBILE_DEFAULT_PORT
  const settings: MobileSettings = {
    enabled: raw.enabled === true,
    host: typeof raw.host === 'string' && raw.host.trim() !== '' ? raw.host.trim() : '0.0.0.0',
    port,
    token: typeof raw.token === 'string' ? raw.token.trim() : '',
  }
  if (settings.enabled && settings.token === '') {
    const created = { ...settings, token: randomBytes(32).toString('base64url') }
    writeMobileSettings(dir, created)
    return created
  }
  return settings
}

export function writeMobileSettings(dir: string, settings: MobileSettings): void {
  mkdirSync(dir, { recursive: true })
  const file = join(dir, MOBILE_SETTINGS_FILE)
  const temporary = `${file}.${process.pid}.tmp`
  writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 })
  renameSync(temporary, file)
}

/** One LAN/WSS endpoint. Construct only after readMobileSettings() says enabled. */
export class MobileGateway {
  private server: Server | undefined
  private sockets: WebSocketServer | undefined
  private readonly clients = new Set<LiveSocket>()
  private heartbeat: ReturnType<typeof setInterval> | undefined
  private settings: MobileSettings | undefined

  constructor(private readonly callbacks: MobileCallbacks, private readonly audio?: MobileAudioOutbox) {}

  async start(settings: MobileSettings): Promise<{ host: string; port: number } | undefined> {
    if (!settings.enabled || settings.token === '' || this.server) return undefined
    this.settings = settings
    const server = createServer((req, res) => this.http(req, res))
    const sockets = new WebSocketServer({ noServer: true, maxPayload: MOBILE_MAX_MESSAGE_BYTES })
    this.server = server
    this.sockets = sockets
    server.on('upgrade', (req, socket, head) => this.upgrade(req, socket, head))
    sockets.on('connection', (socket: LiveSocket) => this.connect(socket))
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => reject(error)
      server.once('error', onError)
      server.listen(settings.port, settings.host, () => {
        server.off('error', onError)
        resolve()
      })
    }).catch((error: unknown) => {
      this.server = undefined
      this.sockets = undefined
      sockets.close()
      server.close()
      throw error
    })
    const address = server.address()
    const port = typeof address === 'object' && address !== null ? address.port : settings.port
    this.heartbeat = setInterval(() => this.checkHeartbeat(), MOBILE_HEARTBEAT_MS)
    this.heartbeat.unref()
    return { host: settings.host, port }
  }

  /** Send a runtime event to every phone, reducing it to the public chat schema first. */
  publish(message: unknown): void {
    if (this.clients.size === 0) return
    const event = publicEvent(message)
    if (!event) return
    const payload = JSON.stringify(event)
    for (const client of this.clients) this.send(client, payload)
  }

  /** Audio metadata stays on WebSocket; the WAV bytes use the authenticated HTTP route below. */
  publishAudio(clip: MobileAudioClip): void {
    if (this.clients.size === 0) return
    const payload = JSON.stringify({ type: 'voice-audio', ...clip })
    for (const client of this.clients) this.send(client, payload)
  }

  publishVoiceStop(): void {
    if (this.clients.size === 0) return
    const payload = JSON.stringify({ type: 'voice-audio-stop' })
    for (const client of this.clients) this.send(client, payload)
  }

  async stop(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = undefined
    for (const client of this.clients) client.terminate()
    this.clients.clear()
    const sockets = this.sockets
    const server = this.server
    this.sockets = undefined
    this.server = undefined
    this.settings = undefined
    sockets?.close()
    if (!server) return
    await new Promise<void>((resolve) => { server.close(() => resolve()) })
  }

  private http(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    const audioMatch = /^\/audio\/(\d+)\.wav$/.exec(path)
    if (req.method === 'GET' && audioMatch) {
      const authorization = req.headers.authorization ?? ''
      const given = authorization.startsWith('Bearer ')
        ? authorization.slice('Bearer '.length)
        : url.searchParams.get('token') ?? ''
      if (!tokensMatch(given, this.settings?.token ?? '')) {
        res.writeHead(401).end()
        return
      }
      const item = this.audio?.read(Number(audioMatch[1]))
      if (!item) {
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, {
        'content-type': item.clip.mime,
        'content-length': item.data.length,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      res.end(item.data)
      return
    }
    if (req.method === 'GET' && path === '/health') {
      const body = JSON.stringify({ ok: true, protocol: MOBILE_PROTOCOL_VERSION })
      res.writeHead(200, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
      })
      res.end(body)
      return
    }
    res.writeHead(404).end()
  }

  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const authorization = req.headers.authorization ?? ''
    const given = authorization.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length)
      : url.searchParams.get('token') ?? ''
    const expected = this.settings?.token ?? ''
    if (url.pathname !== '/ws' || !tokensMatch(given, expected) || this.clients.size >= MOBILE_MAX_CLIENTS) {
      const status = this.clients.size >= MOBILE_MAX_CLIENTS ? '503 Service Unavailable' : '401 Unauthorized'
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      socket.destroy()
      return
    }
    this.sockets?.handleUpgrade(req, socket, head, (client) => {
      this.sockets?.emit('connection', client, req)
    })
  }

  private connect(socket: LiveSocket): void {
    socket.alive = true
    this.clients.add(socket)
    socket.on('pong', () => { socket.alive = true })
    socket.on('close', () => { this.clients.delete(socket) })
    socket.on('error', () => { this.clients.delete(socket); socket.terminate() })
    socket.on('message', (data: Buffer | string, isBinary: boolean) => {
      if (isBinary) {
        socket.close(1003, 'json-only')
        return
      }
      void this.receive(socket, data.toString()).catch(() => {
        this.send(socket, JSON.stringify({ type: 'error', message: '消息处理失败，请重试。' }))
      })
    })
    this.sendSnapshot(socket)
  }

  private async receive(socket: LiveSocket, payload: string): Promise<void> {
    let message: Record<string, unknown>
    try {
      const parsed = JSON.parse(payload) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('invalid')
      message = parsed as Record<string, unknown>
    } catch {
      this.send(socket, JSON.stringify({ type: 'error', message: '消息格式不正确。' }))
      return
    }
    if (message.type === 'sync') {
      this.sendSnapshot(socket)
      return
    }
    if (message.type === 'ping') {
      this.send(socket, JSON.stringify({ type: 'pong', at: Date.now() }))
      return
    }
    if (message.type === 'stop') {
      await this.callbacks.stop()
      return
    }
    if (message.type !== 'prompt' || typeof message.text !== 'string') {
      this.send(socket, JSON.stringify({ type: 'error', message: '不支持的消息类型。' }))
      return
    }
    const text = message.text.trim()
    if (text === '' || text.length > MOBILE_MAX_PROMPT_CHARS) {
      this.send(socket, JSON.stringify({ type: 'error', message: `一句话最多 ${MOBILE_MAX_PROMPT_CHARS} 字。` }))
      return
    }
    await this.callbacks.prompt(text)
    this.send(socket, JSON.stringify({
      type: 'accepted',
      ...(typeof message.clientId === 'string' ? { clientId: message.clientId.slice(0, 100) } : {}),
    }))
  }

  private sendSnapshot(socket: LiveSocket): void {
    this.send(socket, JSON.stringify({
      type: 'hello',
      protocol: MOBILE_PROTOCOL_VERSION,
      name: this.callbacks.name(),
      ...this.callbacks.snapshot(),
    }))
  }

  private send(socket: LiveSocket, payload: string): void {
    if (socket.readyState !== WebSocket.OPEN) return
    // A phone that stopped reading must not turn a model stream into host memory growth.
    if (socket.bufferedAmount > 1024 * 1024) {
      socket.terminate()
      this.clients.delete(socket)
      return
    }
    socket.send(payload)
  }

  private checkHeartbeat(): void {
    for (const client of this.clients) {
      if (client.alive === false) {
        client.terminate()
        this.clients.delete(client)
        continue
      }
      client.alive = false
      client.ping()
    }
  }
}

/** Keep reasoning, tool arguments, voice levels, and desktop-only state off the phone channel. */
function publicEvent(message: unknown): Record<string, unknown> | undefined {
  if (typeof message !== 'object' || message === null) return undefined
  const record = message as Record<string, unknown>
  if (record.type === 'block' && (record.kind === 'user' || record.kind === 'assistant' || record.kind === 'notice')) {
    if (typeof record.key !== 'string' || typeof record.text !== 'string') return undefined
    return {
      type: 'block', key: record.key, kind: record.kind, text: record.text,
      running: record.running === true,
      ...(record.response === true ? { response: true } : {}),
      ...(record.interrupted === true ? { interrupted: true } : {}),
    }
  }
  if (record.type === 'block-drop' && typeof record.key === 'string') return { type: 'block-drop', key: record.key }
  if (record.type === 'turn') {
    return {
      type: 'turn', running: record.running === true,
      ...(record.interrupted === true ? { interrupted: true } : {}),
    }
  }
  if (record.type === 'session' && typeof record.sessionId === 'string') return { type: 'session', sessionId: record.sessionId }
  if (record.type === 'status' && typeof record.text === 'string') return { type: 'status', text: record.text.slice(0, 500) }
  if (record.type === 'reset') return { type: 'reset' }
  return undefined
}
