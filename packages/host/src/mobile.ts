/**
 * The phone is another view of the Orb, not another agent. This small WebSocket
 * gateway carries only chat blocks and turn controls; the DSH management server
 * and its credentials are never exposed on the LAN socket.
 */

import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { basename, join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { tokensMatch } from './routes.ts'
import type { MobileAudioClip, MobileAudioOutbox } from './mobile-audio.ts'

export const MOBILE_SETTINGS_FILE = 'orb-mobile.json'
export const MOBILE_PROTOCOL_VERSION = 3
export const MOBILE_DEFAULT_PORT = 17381
const MOBILE_MAX_MESSAGE_BYTES = 64 * 1024
const MOBILE_MAX_PROMPT_CHARS = 8000
const MOBILE_MAX_CLIENTS = 4
const MOBILE_HEARTBEAT_MS = 30_000
/** A phone's hello and the sync it sends on open share one snapshot build for this long. */
const MOBILE_SNAPSHOT_TTL_MS = 1000
/** Identical syncs from one socket inside this window are answered by the hello already sent. */
const MOBILE_SYNC_COALESCE_MS = 500
/** One photo or one document; larger uploads are refused before a byte is buffered. */
export const MOBILE_MAX_UPLOAD_BYTES = 24 * 1024 * 1024
/** How many uploads one turn may carry. */
const MOBILE_MAX_ATTACHMENTS = 9
/** All uploads waiting for their prompt together; a phone that never sends cannot exhaust memory. */
const MOBILE_MAX_PENDING_BYTES = 96 * 1024 * 1024
/** An upload whose prompt never arrives is dropped, so a forgotten photo does not leak memory. */
const MOBILE_UPLOAD_TTL_MS = 15 * 60_000
/** Image formats the attachment store accepts; anything else would be refused later with a worse error. */
const MOBILE_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const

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
  /** Photos and documents this message carried; the phone draws them instead of the label text. */
  readonly attachments?: readonly MobileBlockAttachment[]
}

/** One attachment as the phone needs to draw it: no bytes, only what it takes to fetch them. */
export interface MobileBlockAttachment {
  readonly kind: 'image' | 'file'
  readonly attachmentId: string
  readonly mediaType?: string
  readonly width?: number
  readonly height?: number
  readonly name?: string
  readonly bytes?: number
}

export interface MobileSnapshot {
  readonly sessionId: string | null
  readonly running: boolean
  readonly messages: readonly MobileMessage[]
  readonly audio?: readonly MobileAudioClip[]
}

/** One uploaded photo or document, still waiting for the prompt that names it. */
export interface MobileAttachment {
  readonly id: string
  readonly name: string
  /** `image` rides the model's image channel, `file` is stored verbatim and referenced. */
  readonly kind: 'image' | 'file'
  readonly mediaType: string
  readonly data: Buffer
}

/** What the phone is told after an upload; the bytes stay on the host. */
export interface MobileUploadReceipt {
  readonly id: string
  readonly name: string
  readonly bytes: number
  readonly kind: 'image' | 'file'
  readonly mediaType: string
}

interface PendingUpload extends MobileUploadReceipt {
  readonly data: Buffer
  readonly at: number
}

interface MobileCallbacks {
  readonly name: () => string
  readonly snapshot: () => MobileSnapshot
  readonly prompt: (text: string, attachments: readonly MobileAttachment[]) => Promise<void>
  /**
   * Interrupt the running turn and take over with this message. Optional so an older host keeps
   * serving prompt/stop; the phone gets a clear error instead of a silently ignored interject.
   */
  readonly interject?: (text: string, attachments: readonly MobileAttachment[]) => Promise<void>
  readonly stop: () => Promise<void>
  /** Serve one stored attachment back to the phone, which draws it in the transcript. */
  readonly readAttachment?: (attachmentId: string) => { readonly mediaType: string; readonly data: Buffer } | undefined
}

interface LiveSocket extends WebSocket {
  alive?: boolean
}

/** Who asked: the direct peer, plus the forwarding header when something in front sets one. */
function callerOf(req: IncomingMessage): string {
  const remote = req.socket.remoteAddress ?? '?'
  const header = req.headers['x-forwarded-for']
  const forwarded = (Array.isArray(header) ? header.join(',') : header ?? '').trim()
  return forwarded === '' ? remote : `${remote} via ${forwarded}`
}

/**
 * 一条能被 grep 到的连接记录。
 *
 * 这条链路上（公网域名 → Cloudflare → 服务器 → SSH 隧道 → 这台电脑）出问题时，
 * 以前日志里一个字都没有：连上了没、被什么挡的，全靠猜。令牌本身永不进日志。
 */
function logMobile(message: string): void {
  console.error(`dsh-orb: mobile ${message}`)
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
  private readonly uploads = new Map<string, PendingUpload>()
  private heartbeat: ReturnType<typeof setInterval> | undefined
  private settings: MobileSettings | undefined
  /** Built snapshots for a short window; invalidated by every state change below. */
  private snapshotCache: { at: number; value: MobileSnapshot } | undefined
  private snapshotVersion = 0
  /** The snapshot version + time each socket last received, so a redundant sync can be merged. */
  private snapshotDelivered = new WeakMap<LiveSocket, { version: number; at: number }>()

  constructor(private readonly callbacks: MobileCallbacks, private readonly audio?: MobileAudioOutbox) {}

  async start(settings: MobileSettings): Promise<{ host: string; port: number } | undefined> {
    if (!settings.enabled || settings.token === '' || this.server) return undefined
    this.settings = settings
    const server = createServer((req, res) => this.http(req, res))
    const sockets = new WebSocketServer({ noServer: true, maxPayload: MOBILE_MAX_MESSAGE_BYTES })
    this.server = server
    this.sockets = sockets
    server.on('upgrade', (req, socket, head) => this.upgrade(req, socket, head))
    sockets.on('connection', (socket: LiveSocket, request: IncomingMessage) => this.connect(socket, request))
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
    const event = publicEvent(message)
    if (!event) return
    // Even with no phone connected: a snapshot cached for an earlier phone must not be served
    // stale to the next one after state moved on.
    this.invalidateSnapshot()
    if (this.clients.size === 0) return
    const payload = JSON.stringify(event)
    for (const client of this.clients) this.send(client, payload)
  }

  /** Audio metadata stays on WebSocket; the WAV bytes use the authenticated HTTP route below. */
  publishAudio(clip: MobileAudioClip): void {
    this.invalidateSnapshot()
    if (this.clients.size === 0) return
    const payload = JSON.stringify({ type: 'voice-audio', ...clip })
    for (const client of this.clients) this.send(client, payload)
  }

  publishVoiceStop(): void {
    this.invalidateSnapshot()
    if (this.clients.size === 0) return
    const payload = JSON.stringify({ type: 'voice-audio-stop' })
    for (const client of this.clients) this.send(client, payload)
  }

  async stop(): Promise<void> {
    if (this.heartbeat) clearInterval(this.heartbeat)
    this.heartbeat = undefined
    for (const client of this.clients) client.terminate()
    this.clients.clear()
    this.uploads.clear()
    this.snapshotCache = undefined
    this.snapshotVersion += 1
    this.snapshotDelivered = new WeakMap()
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
      if (!this.authorized(req, url)) {
        this.refuse(req, res, url)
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
    // Raw bytes in, id out: the phone never sees the attachment store, only this receipt.
    if (req.method === 'POST' && path === '/upload') {
      if (!this.authorized(req, url)) {
        this.refuse(req, res, url)
        return
      }
      this.receiveUpload(req, res, url)
      return
    }
    // A photo's bytes, fetched by the id its block quotes; the phone caches it on disk.
    if (req.method === 'GET' && path.startsWith('/attachment/')) {
      if (!this.authorized(req, url)) {
        this.refuse(req, res, url)
        return
      }
      const id = decodeURIComponent(path.slice('/attachment/'.length))
      const stored = this.callbacks.readAttachment?.(id)
      if (!stored) {
        // 404 也要留痕：手机那边只会显示「HTTP 404」，不给一行日志就只能靠猜是哪个 id。
        logMobile(`attachment ${id} is missing from the store`)
        res.writeHead(404).end()
        return
      }
      res.writeHead(200, {
        'content-type': stored.mediaType,
        'content-length': stored.data.length,
        'cache-control': 'private, max-age=86400',
        'x-content-type-options': 'nosniff',
      })
      res.end(stored.data)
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

  /** Bearer header or `?token=`, the same pair the audio route has always accepted. */
  private authorized(req: IncomingMessage, url: URL): boolean {
    const authorization = req.headers.authorization ?? ''
    const given = authorization.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length)
      : url.searchParams.get('token') ?? ''
    return tokensMatch(given, this.settings?.token ?? '')
  }

  /** A 401 with no log is a silent dead end; every refusal leaves one line behind. */
  private refuse(req: IncomingMessage, res: ServerResponse, url: URL): void {
    const given = req.headers.authorization ?? url.searchParams.get('token') ?? ''
    const why = given === '' ? 'no token sent' : 'token mismatch'
    logMobile(`refused ${req.method ?? '?'} ${url.pathname} from ${callerOf(req)}: ${why}`)
    res.writeHead(401).end()
  }

  /** Buffer one upload, then answer with the id its prompt must name. */
  private receiveUpload(req: IncomingMessage, res: ServerResponse, url: URL): void {
    this.pruneUploads()
    const declared = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
    const name = uploadName(url.searchParams.get('name') ?? '', declared)
    const mediaType = declared !== '' && declared !== 'application/octet-stream' ? declared : mediaTypeOf(name)
    if (mediaType.startsWith('image/') && !isAllowedImage(mediaType)) {
      this.reply(res, 415, { error: `这个图片格式不支持（${mediaType}），换 JPEG 或 PNG 再发。` })
      return
    }
    const declaredLength = Number(req.headers['content-length'] ?? '0')
    if (Number.isFinite(declaredLength) && declaredLength > MOBILE_MAX_UPLOAD_BYTES) {
      this.reply(res, 413, { error: `单个文件最多 ${bytesLabel(MOBILE_MAX_UPLOAD_BYTES)}。` })
      req.resume()
      return
    }
    const chunks: Buffer[] = []
    let bytes = 0
    let refused = false
    req.on('data', (chunk: Buffer) => {
      if (refused) return
      bytes += chunk.length
      if (bytes > MOBILE_MAX_UPLOAD_BYTES) {
        refused = true
        this.reply(res, 413, { error: `单个文件最多 ${bytesLabel(MOBILE_MAX_UPLOAD_BYTES)}。` })
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (refused) return
      if (bytes === 0) {
        this.reply(res, 400, { error: '这个文件是空的。' })
        return
      }
      const pending = this.uploads.size
      if (pending >= MOBILE_MAX_ATTACHMENTS) {
        this.reply(res, 429, { error: `一次最多带 ${MOBILE_MAX_ATTACHMENTS} 个文件。` })
        return
      }
      const held = [...this.uploads.values()].reduce((sum, item) => sum + item.bytes, 0)
      if (held + bytes > MOBILE_MAX_PENDING_BYTES) {
        this.reply(res, 429, { error: '待发送的附件太多，先把这一批发出去。' })
        return
      }
      const data = Buffer.concat(chunks)
      const receipt: PendingUpload = {
        id: randomUUID(),
        name,
        bytes: data.length,
        kind: mediaType.startsWith('image/') ? 'image' : 'file',
        mediaType,
        data,
        at: Date.now(),
      }
      this.uploads.set(receipt.id, receipt)
      logMobile(`upload ${receipt.name} ${receipt.bytes}B ${receipt.mediaType} from ${callerOf(req)}`)
      this.reply(res, 200, {
        id: receipt.id, name: receipt.name, bytes: receipt.bytes,
        kind: receipt.kind, mediaType: receipt.mediaType,
      })
    })
    req.on('error', () => { if (!refused) this.reply(res, 400, { error: '上传中断，请重发。' }) })
  }

  private reply(res: ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) return
    const text = JSON.stringify(body)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      'cache-control': 'no-store',
    })
    res.end(text)
  }

  /** Expire uploads whose prompt never came, so a forgotten photo cannot hold memory forever. */
  private pruneUploads(): void {
    const cutoff = Date.now() - MOBILE_UPLOAD_TTL_MS
    for (const [id, item] of this.uploads) if (item.at < cutoff) this.uploads.delete(id)
  }

  /** Resolve the ids one prompt names; an unknown or expired id refuses the whole message. */
  private takeUploads(ids: readonly string[]): MobileAttachment[] | undefined {
    this.pruneUploads()
    if (ids.length > MOBILE_MAX_ATTACHMENTS) return undefined
    const picked: MobileAttachment[] = []
    for (const id of ids) {
      const item = this.uploads.get(id)
      if (!item) return undefined
      picked.push({ id: item.id, name: item.name, kind: item.kind, mediaType: item.mediaType, data: item.data })
    }
    return picked
  }

  /** Only a prompt that the host accepted may retire its uploads; a rejected one stays retryable. */
  private commitUploads(attachments: readonly MobileAttachment[]): void {
    for (const item of attachments) this.uploads.delete(item.id)
  }

  private upgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const authorization = req.headers.authorization ?? ''
    const given = authorization.startsWith('Bearer ')
      ? authorization.slice('Bearer '.length)
      : url.searchParams.get('token') ?? ''
    const expected = this.settings?.token ?? ''
    if (url.pathname !== '/ws' || !tokensMatch(given, expected) || this.clients.size >= MOBILE_MAX_CLIENTS) {
      const full = this.clients.size >= MOBILE_MAX_CLIENTS
      const status = full ? '503 Service Unavailable' : '401 Unauthorized'
      const why = url.pathname !== '/ws'
        ? `wrong path ${url.pathname}`
        : full
          ? `already ${this.clients.size} phones`
          : given === '' ? 'no token sent' : 'token mismatch'
      logMobile(`refused ws from ${callerOf(req)}: ${why}`)
      socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      socket.destroy()
      return
    }
    this.sockets?.handleUpgrade(req, socket, head, (client) => {
      this.sockets?.emit('connection', client, req)
    })
  }

  private connect(socket: LiveSocket, req: IncomingMessage): void {
    socket.alive = true
    this.clients.add(socket)
    const from = callerOf(req)
    const openedAt = Date.now()
    logMobile(`connected from ${from} clients=${this.clients.size}`)
    const forget = (): void => {
      this.clients.delete(socket)
      logMobile(`closed ${from} after ${Math.round((Date.now() - openedAt) / 1000)}s clients=${this.clients.size}`)
    }
    socket.on('pong', () => { socket.alive = true })
    socket.on('close', forget)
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
      // The client's open handler sends a sync right after the connect-time hello. When the
      // same state was already delivered to this socket moments ago, there is nothing new to
      // say: answer with the hello it already has instead of rebuilding the whole snapshot.
      const last = this.snapshotDelivered.get(socket)
      if (last !== undefined && last.version === this.snapshotVersion && Date.now() - last.at < MOBILE_SYNC_COALESCE_MS) return
      this.sendSnapshot(socket)
      return
    }
    if (message.type === 'ping') {
      // Liveness only: no model, no disk, no snapshot rebuild.
      this.send(socket, JSON.stringify({ type: 'pong', at: Date.now() }))
      return
    }
    if (message.type === 'stop') {
      await this.callbacks.stop()
      this.invalidateSnapshot()
      return
    }
    // Every refusal of a prompt/interject carries the sender's clientId, so the phone can fail
    // and restore exactly that optimistic bubble. An ack is sent only after the callback
    // resolved without throwing: a rejected prompt (including a failed preempt) is never
    // followed by an "accepted" that would wipe the restored draft.
    const clientId = typeof message.clientId === 'string' ? message.clientId.slice(0, 100) : undefined
    const refuse = (text: string): void => {
      this.send(socket, JSON.stringify({ type: 'error', message: text, ...(clientId === undefined ? {} : { clientId }) }))
    }
    if (message.type !== 'prompt' && message.type !== 'interject') {
      refuse('不支持的消息类型。')
      return
    }
    if (typeof message.text !== 'string') {
      refuse('消息格式不正确。')
      return
    }
    const interject = message.type === 'interject'
    if (interject && this.callbacks.interject === undefined) {
      refuse('当前宿主不支持打断插入。')
      return
    }
    const text = message.text.trim()
    const ids = Array.isArray(message.attachments)
      ? message.attachments.filter((id): id is string => typeof id === 'string' && id !== '').slice(0, MOBILE_MAX_ATTACHMENTS)
      : []
    const attachments = ids.length === 0 ? [] : this.takeUploads(ids)
    if (attachments === undefined) {
      refuse('附件已经过期，请重新选一次。')
      return
    }
    if ((text === '' && attachments.length === 0) || text.length > MOBILE_MAX_PROMPT_CHARS) {
      refuse(`一句话最多 ${MOBILE_MAX_PROMPT_CHARS} 字。`)
      return
    }
    try {
      // Both take the same upload-id → MobileAttachment path. prompt is the normal send;
      // interject is the explicit "stop the running turn and take over with this" entry.
      // Both reject when the host did not really take the message (e.g. the old turn could
      // not be stopped, or the session refused the prompt).
      if (interject) await this.callbacks.interject?.(text, attachments)
      else await this.callbacks.prompt(text, attachments)
    } catch (error) {
      // The uploads stay pending: the phone can retry the same pick without re-picking a file.
      refuse(promptFailure(error))
      return
    }
    this.invalidateSnapshot()
    this.commitUploads(attachments)
    logMobile(`${interject ? 'interject' : 'prompt'} ${text.length} chars, ${attachments.length} attachments`)
    this.send(socket, JSON.stringify({
      type: 'accepted',
      ...(clientId === undefined ? {} : { clientId }),
    }))
  }

  private sendSnapshot(socket: LiveSocket): void {
    const snapshot = this.currentSnapshot()
    this.send(socket, JSON.stringify({
      type: 'hello',
      protocol: MOBILE_PROTOCOL_VERSION,
      name: this.callbacks.name(),
      ...snapshot,
    }))
    this.snapshotDelivered.set(socket, { version: this.snapshotVersion, at: Date.now() })
  }

  /** Reuse one snapshot build for the hello + immediate sync pair; never for stale state. */
  private currentSnapshot(): MobileSnapshot {
    const now = Date.now()
    if (this.snapshotCache !== undefined && now - this.snapshotCache.at <= MOBILE_SNAPSHOT_TTL_MS) {
      return this.snapshotCache.value
    }
    const value = this.callbacks.snapshot()
    this.snapshotCache = { at: now, value }
    return value
  }

  /** State moved on: drop the cached snapshot and stop coalescing syncs into the old hello. */
  private invalidateSnapshot(): void {
    this.snapshotVersion += 1
    this.snapshotCache = undefined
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
    const attachments = publicAttachments(record.attachments)
    return {
      type: 'block', key: record.key, kind: record.kind, text: record.text,
      running: record.running === true,
      ...(record.response === true ? { response: true } : {}),
      ...(record.interrupted === true ? { interrupted: true } : {}),
      ...(attachments === undefined ? {} : { attachments }),
    }
  }
  if (record.type === 'block-drop' && typeof record.key === 'string') {
    // 只有用户块撤回对手机有恢复草稿的意义；assistant/reasoning/tool 的流式清理撤回会把
    // 旧版手机端误判成「发送失败退回输入框」。helper 仍收全量 block-drop 清理 DOM。
    if (record.kind !== 'user' && record.kind !== undefined) return undefined
    return { type: 'block-drop', key: record.key }
  }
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

/** Attachment metadata a block may carry, reduced to the fields the phone knows how to use. */
function publicAttachments(value: unknown): MobileBlockAttachment[] | undefined {
  if (!Array.isArray(value)) return undefined
  const kept: MobileBlockAttachment[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    if ((record.kind !== 'image' && record.kind !== 'file') || typeof record.attachmentId !== 'string') continue
    kept.push({
      kind: record.kind,
      attachmentId: record.attachmentId.slice(0, 120),
      ...(typeof record.mediaType === 'string' ? { mediaType: record.mediaType.slice(0, 60) } : {}),
      ...(typeof record.width === 'number' ? { width: record.width } : {}),
      ...(typeof record.height === 'number' ? { height: record.height } : {}),
      ...(typeof record.name === 'string' ? { name: record.name.slice(0, 120) } : {}),
      ...(typeof record.bytes === 'number' ? { bytes: record.bytes } : {}),
    })
  }
  return kept.length === 0 ? undefined : kept
}

/** An upload's display name: the phone's filename without any directory part it may have sent. */
function uploadName(raw: string, mediaType: string): string {
  const leaf = basename(decodeFully(raw).replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f]/g, '').trim()
  if (leaf !== '' && leaf !== '.' && leaf !== '..') return leaf.slice(0, 120)
  return mediaType.startsWith('image/') ? `photo.${extensionOf(mediaType)}` : 'file'
}

/**
 * Some pickers percent-encode a filename twice; `URLSearchParams` already decodes once, so
 * this finishes the job instead of showing `%E5%8A%9F%E6%88%90.docx` to the user.
 */
function decodeFully(raw: string): string {
  let value = raw
  for (let round = 0; round < 3; round++) {
    if (!/%[0-9A-Fa-f]{2}/.test(value)) break
    let next: string
    try {
      next = decodeURIComponent(value)
    } catch {
      break
    }
    if (next === value) break
    value = next
  }
  return value
}

/** Extension-based guess, used only when the phone did not declare a usable content type. */
function mediaTypeOf(name: string): string {
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''
  const known: Record<string, string> = {
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
    pdf: 'application/pdf', zip: 'application/zip', txt: 'text/plain', md: 'text/markdown',
    csv: 'text/csv', json: 'application/json',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  }
  return known[extension] ?? 'application/octet-stream'
}

function extensionOf(mediaType: string): string {
  return mediaType === 'image/png' ? 'png' : mediaType === 'image/webp' ? 'webp' : mediaType === 'image/gif' ? 'gif' : 'jpg'
}

function isAllowedImage(mediaType: string): boolean {
  return (MOBILE_IMAGE_TYPES as readonly string[]).includes(mediaType)
}

/** Human label for a size limit; MiB keeps 24 MB from reading as 25 000 000 bytes. */
function bytesLabel(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))} MB`
}

/**
 * The three prompt failures a phone user can actually act on, spelled out. Everything else
 * keeps its own message, truncated so one bad turn cannot flood the banner.
 */
function promptFailure(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/does not support image/i.test(message)) return '当前模型看不了图片，先在电脑上换一个支持看图的模型。'
  if (/attachment-invalid/i.test(message)) return `附件没被接受：${message.slice(0, 200)}`
  return `发送失败：${message.slice(0, 200)}`
}
