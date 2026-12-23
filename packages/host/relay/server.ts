/**
 * Alan cloud relay bridge.
 * A zero-dependency (single bundled file) Node service that persists the latest
 * mobile snapshot and tunnels the existing mobile gateway protocol over /pc-link.
 */
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname, join, resolve } from 'node:path'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'

export const BRIDGE_PROTOCOL = 3
export const BRIDGE_DEFAULT_PORT = 17390
const MAX_MESSAGES = 300
const MAX_STORED_MESSAGES = 1000
const MAX_SESSIONS = 20
const MAX_UPLOAD_BYTES = 24 * 1024 * 1024
const MAX_AVATAR_BYTES = 4 * 1024 * 1024
const MAX_WS_PAYLOAD = 64 * 1024 * 1024
const MAX_CACHE_BYTES = 256 * 1024 * 1024
const HTTP_CHUNK_BYTES = 256 * 1024
const HTTP_TIMEOUT_MS = 25_000
const HEARTBEAT_MS = 20_000
const AVATAR_PRESETS = ['point', 'rice', 'heart', 'cheer', 'cheeks', 'smile'] as const
type PresetId = typeof AVATAR_PRESETS[number]

export interface BridgeConfig {
  port?: number
  clientToken: string
  pcToken: string
  dataDir: string
  avatarsDir?: string
  cacheMaxBytes?: number
  httpTimeoutMs?: number
  heartbeatMs?: number
}

interface BridgeOptions extends BridgeConfig {
  host?: string
}

interface StoredSession {
  messages: Record<string, unknown>[]
  running: boolean
}

interface StoredHistory {
  version: 1
  activeSessionId: string | null
  sessions: Record<string, StoredSession>
  order: string[]
}

interface AvatarMeta {
  kind: 'preset' | 'custom' | 'default'
  id?: PresetId
  mime?: string
  version: number
}

interface PendingHttp {
  res: ServerResponse
  timer: ReturnType<typeof setTimeout>
  status?: number
  contentType?: string
  chunks: Buffer[]
  bytes: number
  cacheKey?: string
  cacheable: boolean
  method: 'GET' | 'POST'
  path: string
}

interface CachedResponse {
  status: number
  contentType: string
  body: Buffer
}

interface LiveSocket extends WebSocket {
  alive?: boolean
}

interface BridgeRuntime {
  port: number
  close(): Promise<void>
}

function tokensMatch(given: string, expected: string): boolean {
  const left = Buffer.from(given)
  const right = Buffer.from(expected)
  return left.length === right.length && left.length > 0 && timingSafeEqual(left, right)
}

function bearer(req: IncomingMessage): string {
  const value = req.headers.authorization ?? ''
  return value.startsWith('Bearer ') ? value.slice(7).trim() : ''
}

function sniffImage(bytes: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif' | undefined {
  if (bytes.length >= 6 && bytes.subarray(0, 4).toString('latin1') === 'GIF8' && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return 'image/gif'
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('latin1') === 'RIFF' && bytes.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return undefined
}

function isPresetId(value: unknown): value is PresetId {
  return typeof value === 'string' && (AVATAR_PRESETS as readonly string[]).includes(value)
}

function safeText(value: unknown, max: number): string | undefined {
  return typeof value === 'string' ? value.slice(0, max) : undefined
}

/** Keep only the mobile-visible fields; never persist bytes or unknown host state. */
function normalizeBlock(raw: unknown): Record<string, unknown> | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const item = raw as Record<string, unknown>
  if (typeof item.key !== 'string' || typeof item.text !== 'string') return undefined
  if (item.kind !== 'user' && item.kind !== 'assistant') return undefined
  const block: Record<string, unknown> = {
    key: item.key.slice(0, 200), kind: item.kind, text: item.text.slice(0, 100_000), running: item.running === true,
  }
  if (item.response === true) block.response = true
  if (item.interrupted === true) block.interrupted = true
  if (Array.isArray(item.attachments)) {
    const attachments: Record<string, unknown>[] = []
    for (const rawAttachment of item.attachments.slice(0, 32)) {
      if (typeof rawAttachment !== 'object' || rawAttachment === null) continue
      const a = rawAttachment as Record<string, unknown>
      if ((a.kind !== 'image' && a.kind !== 'file') || typeof a.attachmentId !== 'string') continue
      const kept: Record<string, unknown> = { kind: a.kind, attachmentId: a.attachmentId.slice(0, 160) }
      for (const field of ['mediaType', 'name'] as const) if (typeof a[field] === 'string') kept[field] = (a[field] as string).slice(0, 160)
      for (const field of ['width', 'height', 'bytes'] as const) if (typeof a[field] === 'number' && Number.isFinite(a[field] as number)) kept[field] = a[field]
      attachments.push(kept)
    }
    if (attachments.length > 0) block.attachments = attachments
  }
  return block
}

function upsertBlocks(existing: Record<string, unknown>[], incoming: Record<string, unknown>[]): Record<string, unknown>[] {
  const result = existing.slice()
  const index = new Map(result.map((item, i) => [item.key as string, i]))
  for (const item of incoming) {
    const key = item.key as string
    const at = index.get(key)
    if (at === undefined) {
      index.set(key, result.length)
      result.push(item)
    } else {
      result[at] = { ...result[at], ...item }
    }
  }
  return result
}

function writeAtomic(file: string, data: Buffer | string): void {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = file + '.' + process.pid + '.' + Math.random().toString(36).slice(2) + '.tmp'
  writeFileSync(temporary, data)
  renameSync(temporary, file)
}

export async function startBridge(options: BridgeOptions): Promise<BridgeRuntime> {
  if (!options.clientToken || !options.pcToken) throw new Error('clientToken and pcToken are required')
  const dataDir = resolve(options.dataDir)
  const avatarsDir = resolve(options.avatarsDir ?? join(dirname(dataDir), 'avatars'))
  const cacheDir = join(dataDir, 'cache')
  const historyFile = join(dataDir, 'history.json')
  const avatarMetaFile = join(dataDir, 'avatar-meta.json')
  const avatarImageFile = join(dataDir, 'avatar-image')
  const cacheMaxBytes = options.cacheMaxBytes ?? MAX_CACHE_BYTES
  const httpTimeoutMs = options.httpTimeoutMs ?? HTTP_TIMEOUT_MS
  const heartbeatMs = options.heartbeatMs ?? HEARTBEAT_MS
  mkdirSync(cacheDir, { recursive: true })
  mkdirSync(avatarsDir, { recursive: true })

  let history: StoredHistory = { version: 1, activeSessionId: null, sessions: {}, order: [] }
  try {
    const parsed = JSON.parse(readFileSync(historyFile, 'utf8')) as Partial<StoredHistory>
    if (parsed && typeof parsed === 'object' && parsed.sessions && typeof parsed.sessions === 'object') {
      const sessions: Record<string, StoredSession> = {}
      for (const [id, value] of Object.entries(parsed.sessions)) {
        if (!value || !Array.isArray(value.messages)) continue
        const messages = value.messages.map(normalizeBlock).filter((v): v is Record<string, unknown> => v !== undefined).slice(-MAX_STORED_MESSAGES)
        sessions[id] = { messages, running: value.running === true }
      }
      history = {
        version: 1,
        activeSessionId: typeof parsed.activeSessionId === 'string' ? parsed.activeSessionId : null,
        sessions,
        order: Array.isArray(parsed.order) ? parsed.order.filter((id): id is string => typeof id === 'string' && id in sessions).slice(-MAX_SESSIONS) : Object.keys(sessions).slice(-MAX_SESSIONS),
      }
    }
  } catch { /* first boot or unreadable cache: start with an empty snapshot */ }

  let historyTimer: ReturnType<typeof setTimeout> | undefined
  const persistHistory = (): void => {
    try {
      writeAtomic(historyFile, JSON.stringify(history))
    } catch (error) {
      console.error('alan-bridge: history write failed: ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  const scheduleHistory = (): void => {
    if (historyTimer) clearTimeout(historyTimer)
    historyTimer = setTimeout(() => { historyTimer = undefined; persistHistory() }, 500)
    historyTimer.unref?.()
  }

  const currentBucket = (): StoredSession => {
    const id = history.activeSessionId ?? ''
    if (!history.sessions[id]) history.sessions[id] = { messages: [], running: false }
    if (!history.order.includes(id)) history.order.push(id)
    while (history.order.length > MAX_SESSIONS) {
      const oldest = history.order.shift()
      if (oldest !== undefined && oldest !== id) delete history.sessions[oldest]
    }
    return history.sessions[id]
  }
  const cachedHello = (): Record<string, unknown> => {
    const bucket = history.sessions[history.activeSessionId ?? ''] ?? { messages: [], running: false }
    return {
      type: 'hello', protocol: BRIDGE_PROTOCOL, sessionId: history.activeSessionId,
      running: pcOnline ? bucket.running : false, messages: bucket.messages.slice(-MAX_MESSAGES),
      audio: [], bridge: true, pcOnline,
    }
  }

  let avatarMeta: AvatarMeta = { kind: 'preset', id: 'point', version: 0 }
  try {
    const parsed = JSON.parse(readFileSync(avatarMetaFile, 'utf8')) as Partial<AvatarMeta>
    if (parsed && (parsed.kind === 'preset' || parsed.kind === 'custom' || parsed.kind === 'default') && typeof parsed.version === 'number') {
      avatarMeta = {
        kind: parsed.kind,
        ...(isPresetId(parsed.id) ? { id: parsed.id } : {}),
        ...(typeof parsed.mime === 'string' ? { mime: parsed.mime } : {}),
        version: Math.trunc(parsed.version),
      }
    }
  } catch { /* default avatar */ }

  const saveAvatarMeta = (): void => {
    try { writeAtomic(avatarMetaFile, JSON.stringify(avatarMeta)) } catch (error) {
      console.error('alan-bridge: avatar meta write failed: ' + (error instanceof Error ? error.message : String(error)))
    }
  }
  const setAvatarMeta = (next: AvatarMeta): void => {
    avatarMeta = next
    saveAvatarMeta()
  }

  const apps = new Set<LiveSocket>()
  let pc: LiveSocket | undefined
  let pcOnline = false
  let startedAt = Date.now()
  const pendingHttp = new Map<string, PendingHttp>()
  const avatarWaiters = new Set<(meta: AvatarMeta) => void>()
  let pendingAvatarSet: Record<string, unknown> | undefined
  let awaitingAvatarVersion: number | undefined

  const sendJson = (socket: WebSocket | undefined, value: unknown): boolean => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false
    if (socket.bufferedAmount > 16 * 1024 * 1024) { socket.terminate(); return false }
    try { socket.send(JSON.stringify(value)); return true } catch { return false }
  }
  const broadcast = (value: unknown): void => {
    for (const app of apps) sendJson(app, value)
  }
  const reply = (res: ServerResponse, status: number, body: unknown): void => {
    if (res.headersSent) return
    const text = JSON.stringify(body)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' })
    res.end(text)
  }
  const pcSend = (value: unknown): boolean => sendJson(pcOnline ? pc : undefined, value)

  const cacheFile = (key: string): { data: string; meta: string } => ({ data: join(cacheDir, key), meta: join(cacheDir, key + '.json') })
  const touchCache = (data: string): void => {
    try { const now = new Date(); utimesSync(data, now, now) } catch { /* best effort */ }
  }
  const pruneCache = (): void => {
    try {
      const entries = readdirSync(cacheDir).filter((name) => !name.endsWith('.json') && !name.endsWith('.tmp'))
      const rows = entries.map((name) => {
        const full = join(cacheDir, name)
        try { return { full, size: statSync(full).size, mtime: statSync(full).mtimeMs } } catch { return { full, size: 0, mtime: 0 } }
      }).sort((a, b) => a.mtime - b.mtime)
      let total = rows.reduce((sum, row) => sum + row.size, 0)
      for (const row of rows) {
        if (total <= cacheMaxBytes) break
        try { unlinkSync(row.full); unlinkSync(row.full + '.json') } catch { /* another reader may have removed it */ }
        total -= row.size
      }
    } catch { /* cache is optional */ }
  }
  const writeCache = (key: string, value: CachedResponse): void => {
    try {
      const files = cacheFile(key)
      writeAtomic(files.data, value.body)
      writeAtomic(files.meta, JSON.stringify({ status: value.status, contentType: value.contentType }))
      pruneCache()
    } catch { /* a cache write must never fail the request */ }
  }
  const readCache = (key: string): CachedResponse | undefined => {
    try {
      const files = cacheFile(key)
      const meta = JSON.parse(readFileSync(files.meta, 'utf8')) as { status?: number; contentType?: string }
      if (meta.status !== 200 || typeof meta.contentType !== 'string') return undefined
      const body = readFileSync(files.data)
      if (body.length === 0) return undefined
      touchCache(files.data)
      return { status: 200, contentType: meta.contentType, body }
    } catch { return undefined }
  }
  const pathCacheKey = (path: string): string => createHash('sha256').update(path).digest('hex')

  const cachedHelloPayload = (): Record<string, unknown> => cachedHello()
  const pushCachedHello = (): void => { broadcast(cachedHelloPayload()) }

  const readPresetBytes = (id: PresetId): Buffer | undefined => {
    try { return readFileSync(join(avatarsDir, id + '.gif')) } catch { return undefined }
  }

  const applyPcHello = (data: Record<string, unknown>): void => {
    const sessionId = typeof data.sessionId === 'string' ? data.sessionId : null
    const messages = Array.isArray(data.messages)
      ? data.messages.map(normalizeBlock).filter((v): v is Record<string, unknown> => v !== undefined).slice(-MAX_STORED_MESSAGES)
      : []
    if (sessionId !== null) {
      history.activeSessionId = sessionId
      if (!history.order.includes(sessionId)) history.order.push(sessionId)
      while (history.order.length > MAX_SESSIONS) {
        const oldest = history.order.shift()
        if (oldest !== undefined && oldest !== sessionId) delete history.sessions[oldest]
      }
      const existing = history.sessions[sessionId]
      const merged = existing ? upsertBlocks(existing.messages, messages) : messages
      const incomingKeys = new Set(messages.map((item) => item.key as string))
      // A hello is the PC's authoritative current snapshot. Keep only blocks it still contains,
      // while retaining the old fields of blocks that remain (upsert semantics).
      history.sessions[sessionId] = { messages: merged.filter((item) => incomingKeys.has(item.key as string)).slice(-MAX_STORED_MESSAGES), running: data.running === true }
    } else {
      history.activeSessionId = null
    }
    scheduleHistory()
  }

  const applyPcEvent = (raw: unknown): void => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return
    const data = raw as Record<string, unknown>
    switch (data.type) {
      case 'hello': applyPcHello(data); break
      case 'block': {
        const block = normalizeBlock(data)
        if (block) {
          const bucket = currentBucket()
          const next = upsertBlocks(bucket.messages, [block])
          bucket.messages = next.slice(-MAX_STORED_MESSAGES)
          scheduleHistory()
        }
        break
      }
      case 'block-drop': {
        if (typeof data.key === 'string') {
          const bucket = currentBucket()
          bucket.messages = bucket.messages.filter((item) => item.key !== data.key)
          scheduleHistory()
        }
        break
      }
      case 'session': {
        if (typeof data.sessionId === 'string') {
          history.activeSessionId = data.sessionId
          if (!history.sessions[data.sessionId]) history.sessions[data.sessionId] = { messages: [], running: false }
          if (!history.order.includes(data.sessionId)) history.order.push(data.sessionId)
          while (history.order.length > MAX_SESSIONS) {
            const oldest = history.order.shift()
            if (oldest !== undefined && oldest !== data.sessionId) delete history.sessions[oldest]
          }
          scheduleHistory()
        }
        break
      }
      case 'turn': {
        const bucket = currentBucket()
        bucket.running = data.running === true
        scheduleHistory()
        break
      }
      case 'reset': {
        const bucket = currentBucket()
        bucket.messages = []
        scheduleHistory()
        break
      }
    }
  }

  const finishHttp = (reqId: string, ok: boolean, errorText = '电脑连接中断，请重试'): void => {
    const pending = pendingHttp.get(reqId)
    if (!pending) return
    pendingHttp.delete(reqId)
    clearTimeout(pending.timer)
    if (!ok) {
      reply(pending.res, 502, { ok: false, error: errorText })
      return
    }
    const body = Buffer.concat(pending.chunks)
    const status = pending.status ?? 502
    const contentType = pending.contentType ?? 'application/octet-stream'
    if (pending.cacheable && status === 200 && body.length > 0 && pending.cacheKey) {
      writeCache(pending.cacheKey, { status, contentType, body })
    }
    if (!pending.res.headersSent) {
      pending.res.writeHead(status, {
        'content-type': contentType, 'content-length': body.length,
        'cache-control': pending.method === 'GET' ? 'private, max-age=86400' : 'no-store',
        'x-content-type-options': 'nosniff',
      })
      pending.res.end(body)
    }
  }

  const handlePcMessage = (raw: Buffer | string): void => {
    let message: Record<string, unknown>
    try {
      const parsed = JSON.parse(raw.toString()) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
      message = parsed as Record<string, unknown>
    } catch { return }
    if (message.type === 'pipe-msg') {
      const data = message.data
      applyPcEvent(data)
      if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
        const record = data as Record<string, unknown>
        broadcast(record.type === 'hello' ? { ...record, pcOnline: true, bridge: true } : record)
      }
      return
    }
    if (message.type === 'pipe-open-ok') {
      pcSend({ type: 'pipe-msg', data: { type: 'sync' } })
      return
    }
    if (message.type === 'http-res-start') {
      const pending = typeof message.reqId === 'string' ? pendingHttp.get(message.reqId) : undefined
      if (!pending) return
      pending.status = typeof message.status === 'number' ? message.status : 502
      pending.contentType = typeof message.contentType === 'string' && message.contentType !== '' ? message.contentType : 'application/octet-stream'
      return
    }
    if (message.type === 'http-res-chunk') {
      const pending = typeof message.reqId === 'string' ? pendingHttp.get(message.reqId) : undefined
      if (!pending || typeof message.dataBase64 !== 'string') return
      const chunk = Buffer.from(message.dataBase64, 'base64')
      pending.bytes += chunk.length
      if (pending.bytes > MAX_UPLOAD_BYTES + 1024 * 1024) { finishHttp(message.reqId as string, false, '响应过大'); pcSend({ type: 'http-cancel', reqId: message.reqId }); return }
      pending.chunks.push(chunk)
      return
    }
    if (message.type === 'http-res-end') {
      if (typeof message.reqId === 'string') finishHttp(message.reqId, true)
      return
    }
    if (message.type === 'http-res-error') {
      if (typeof message.reqId === 'string') finishHttp(message.reqId, false, typeof message.message === 'string' ? message.message : undefined)
      return
    }
    if (message.type === 'avatar-state') {
      if (message.lookup === true) {
        for (const resolveWaiter of avatarWaiters) resolveWaiter(avatarMeta)
        avatarWaiters.clear()
        return
      }
      const rawMeta = message.meta
      if (typeof rawMeta !== 'object' || rawMeta === null) return
      const meta = rawMeta as Record<string, unknown>
      if (meta.kind !== 'preset' && meta.kind !== 'custom' && meta.kind !== 'default') return
      const ackVersion = typeof message.ackVersion === 'number' ? Math.trunc(message.ackVersion) : undefined
      if (awaitingAvatarVersion !== undefined) {
        if (ackVersion !== awaitingAvatarVersion) return
        awaitingAvatarVersion = undefined
        pendingAvatarSet = undefined
      }
      let bytes: Buffer | undefined
      if (typeof message.dataBase64 === 'string' && message.dataBase64.length > 0) {
        bytes = Buffer.from(message.dataBase64, 'base64')
        if (bytes.length > MAX_AVATAR_BYTES) return
      }
      const mime = sniffImage(bytes ?? Buffer.alloc(0)) ?? (typeof message.mime === 'string' && /^image\/(png|jpeg|webp|gif)$/.test(message.mime) ? message.mime : undefined)
      if (meta.kind === 'custom' && (!bytes || !mime)) return
      const nextVersion = typeof meta.version === 'number' && Number.isFinite(meta.version) ? Math.trunc(meta.version) : avatarMeta.version
      const id = isPresetId(meta.id) ? meta.id : undefined
      if (meta.kind === 'preset' && !id) return
      if (bytes && mime) writeAtomic(avatarImageFile, bytes)
      setAvatarMeta({ kind: meta.kind, ...(id ? { id } : {}), ...(mime ? { mime } : {}), version: nextVersion })
      for (const resolveWaiter of avatarWaiters) resolveWaiter(avatarMeta)
      avatarWaiters.clear()
      broadcast({ type: 'avatar-changed', kind: avatarMeta.kind, ...(avatarMeta.id ? { id: avatarMeta.id } : {}), version: avatarMeta.version, pcOnline })
      return
    }
  }

  const onPcConnection = (socket: LiveSocket): void => {
    if (pc && pc !== socket) {
      const old = pc
      pc = undefined
      try { old.close(1000, 'replaced by a newer pc link') } catch { /* already gone */ }
      setTimeout(() => { try { old.terminate() } catch { /* ignore */ } }, 500).unref?.()
    }
    pc = socket
    pcOnline = true
    socket.alive = true
    console.error('alan-bridge: pc link connected')
    broadcast({ type: 'bridge-status', pcOnline: true })
    pushCachedHello()
    pcSend({ type: 'pipe-open' })
    if (pendingAvatarSet) {
      awaitingAvatarVersion = typeof pendingAvatarSet.version === 'number' ? pendingAvatarSet.version : undefined
      pcSend(pendingAvatarSet)
    }
    socket.on('pong', () => { socket.alive = true })
    socket.on('message', (data: Buffer | string) => { if (pc === socket) handlePcMessage(data) })
    socket.on('close', () => {
      if (pc !== socket) return
      pc = undefined
      pcOnline = false
      awaitingAvatarVersion = undefined
      console.error('alan-bridge: pc link closed')
      for (const reqId of [...pendingHttp.keys()]) finishHttp(reqId, false)
      broadcast({ type: 'bridge-status', pcOnline: false })
    })
    socket.on('error', () => { try { socket.terminate() } catch { /* ignore */ } })
  }

  const forwardToPc = (data: Record<string, unknown>): boolean => pcSend({ type: 'pipe-msg', data })
  const requestHttp = (req: IncomingMessage, res: ServerResponse, path: string, method: 'GET' | 'POST', body: Buffer, cacheKey?: string): void => {
    if (!pcOnline || !pc) {
      if (method === 'POST') reply(res, 503, { ok: false, error: '电脑离线，暂时不能上传附件' })
      else res.writeHead(404).end()
      return
    }
    const reqId = randomUUID()
    const pending: PendingHttp = {
      res, timer: setTimeout(() => {
        if (!pendingHttp.has(reqId)) return
        finishHttp(reqId, false, '电脑响应超时，请重试')
        pcSend({ type: 'http-cancel', reqId })
      }, httpTimeoutMs), status: undefined, contentType: undefined, chunks: [], bytes: 0, cacheKey, cacheable: method === 'GET', method, path,
    }
    pending.timer.unref?.()
    pendingHttp.set(reqId, pending)
    if (!pcSend({ type: 'http-req-start', reqId, method, path, ...(req.headers['content-type'] ? { contentType: String(req.headers['content-type']) } : {}) })) {
      finishHttp(reqId, false)
      return
    }
    for (let offset = 0; offset < body.length; offset += HTTP_CHUNK_BYTES) {
      if (!pcSend({ type: 'http-req-chunk', reqId, dataBase64: body.subarray(offset, offset + HTTP_CHUNK_BYTES).toString('base64') })) { finishHttp(reqId, false); return }
    }
    if (!pcSend({ type: 'http-req-end', reqId })) finishHttp(reqId, false)
  }

  const authorizedClient = (req: IncomingMessage, url: URL): boolean => {
    const header = bearer(req)
    const given = header !== '' ? header : (url.searchParams.get('token') ?? '')
    return tokensMatch(given, options.clientToken)
  }
  const cleanForwardPath = (url: URL): string => {
    const copy = new URLSearchParams(url.searchParams)
    copy.delete('token')
    const search = copy.toString()
    return url.pathname + (search === '' ? '' : '?' + search)
  }
  const readBody = (req: IncomingMessage, limit: number): Promise<Buffer | undefined> => new Promise((resolvePromise) => {
    const chunks: Buffer[] = []
    let size = 0
    let done = false
    const finish = (value: Buffer | undefined): void => { if (!done) { done = true; resolvePromise(value) } }
    req.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > limit) { finish(undefined); req.resume(); return }
      chunks.push(chunk)
    })
    req.on('end', () => finish(Buffer.concat(chunks)))
    req.on('error', () => finish(undefined))
  })

  const handleAvatarImage = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const requestedId = url.searchParams.get('id') ?? url.searchParams.get('preset')
    const requestedPreset = requestedId !== null ? (isPresetId(requestedId) ? requestedId : undefined) : undefined
    if (requestedId !== null && !requestedPreset) { reply(res, 400, { ok: false, error: 'invalid-preset' }); return }
    const presetId = requestedPreset ?? (avatarMeta.kind === 'preset' ? avatarMeta.id : avatarMeta.kind === 'default' ? 'point' : undefined)
    if (presetId) {
      const preset = readPresetBytes(presetId)
      if (preset) { res.writeHead(200, { 'content-type': 'image/gif', 'content-length': preset.length, 'cache-control': 'no-cache' }); res.end(preset); return }
    }
    const fromDisk = (): boolean => {
      try {
        const bytes = readFileSync(avatarImageFile)
        if (bytes.length === 0) return false
        const mime = sniffImage(bytes) ?? avatarMeta.mime ?? 'application/octet-stream'
        res.writeHead(200, { 'content-type': mime, 'content-length': bytes.length, 'cache-control': 'no-cache' })
        res.end(bytes)
        return true
      } catch { return false }
    }
    if (!requestedPreset && fromDisk()) return
    if (pcOnline && pc) {
      await new Promise<void>((resolvePromise) => {
        let settled = false
        const finish = (): void => { if (!settled) { settled = true; avatarWaiters.delete(onState); clearTimeout(timer); resolvePromise() } }
        const onState = (): void => finish()
        avatarWaiters.add(onState)
        const timer = setTimeout(finish, Math.min(httpTimeoutMs, 4000)); timer.unref?.()
        pcSend({ type: 'avatar-get', ...(requestedPreset ? { id: requestedPreset } : {}) })
      })
      if (presetId) {
        const preset = readPresetBytes(presetId)
        if (preset) { res.writeHead(200, { 'content-type': 'image/gif', 'content-length': preset.length, 'cache-control': 'no-cache' }); res.end(preset); return }
      }
      if (!requestedPreset && fromDisk()) return
    }
    res.writeHead(404).end()
  }

  const handleHttp = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname
    if (req.method === 'GET' && path === '/health') {
      reply(res, 200, { ok: true, protocol: BRIDGE_PROTOCOL, bridge: true, pcOnline, uptimeMs: Date.now() - startedAt })
      return
    }
    if (!authorizedClient(req, url)) {
      if (path === '/upload' || path === '/ball-style' || path.startsWith('/attachment/') || path.startsWith('/audio/') || path.startsWith('/avatar')) {
        reply(res, 401, { ok: false, error: 'unauthorized' })
      } else res.writeHead(404).end()
      return
    }
    if (req.method === 'GET' && path === '/avatar') {
      reply(res, 200, { ok: true, kind: avatarMeta.kind, ...(avatarMeta.id ? { id: avatarMeta.id } : {}), version: avatarMeta.version, pcOnline })
      return
    }
    if (req.method === 'GET' && path === '/avatar/image') {
      await handleAvatarImage(req, res, url)
      return
    }
    if (req.method === 'POST' && path === '/avatar') {
      const declared = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
      if (declared === 'application/json') {
        const body = await readBody(req, 64 * 1024)
        if (body === undefined) { reply(res, 413, { ok: false, error: 'too-large' }); return }
        let parsed: Record<string, unknown>
        try { parsed = JSON.parse(body.toString()) as Record<string, unknown> } catch { reply(res, 400, { ok: false, error: 'invalid-json' }); return }
        if (!parsed || parsed.kind !== 'preset' || !isPresetId(parsed.id)) { reply(res, 400, { ok: false, error: 'invalid-preset' }); return }
        const id = parsed.id
        const bytes = readPresetBytes(id)
        if (!bytes) { reply(res, 404, { ok: false, error: 'preset-file-missing' }); return }
        const mime = sniffImage(bytes) ?? 'image/gif'
        const version = avatarMeta.version + 1
        writeAtomic(avatarImageFile, bytes)
        setAvatarMeta({ kind: 'preset', id, mime, version })
        const avatarSet = { type: 'avatar-set', kind: 'preset', id, mime, version }
        if (pcOnline && pcSend(avatarSet)) { pendingAvatarSet = avatarSet; awaitingAvatarVersion = version } else { pendingAvatarSet = avatarSet; awaitingAvatarVersion = undefined }
        broadcast({ type: 'avatar-changed', kind: 'preset', id, version, pcOnline })
        reply(res, 200, { ok: true, kind: 'preset', id, version, pcOnline })
        return
      }
      if (declared === 'image/png' || declared === 'image/jpeg' || declared === 'image/webp' || declared === 'image/gif') {
        const body = await readBody(req, MAX_AVATAR_BYTES)
        if (body === undefined) { reply(res, 413, { ok: false, error: 'too-large' }); return }
        const sniffed = sniffImage(body)
        if (!sniffed) { reply(res, 400, { ok: false, error: 'invalid-image' }); return }
        const normalizedDeclared = declared === 'image/jpg' ? 'image/jpeg' : declared
        if (normalizedDeclared !== sniffed) { reply(res, 400, { ok: false, error: 'mime-mismatch' }); return }
        const version = avatarMeta.version + 1
        writeAtomic(avatarImageFile, body)
        setAvatarMeta({ kind: 'custom', mime: sniffed, version })
        const avatarSet = { type: 'avatar-set', kind: 'custom', dataBase64: body.toString('base64'), mime: sniffed, version }
        if (pcOnline && pcSend(avatarSet)) { pendingAvatarSet = avatarSet; awaitingAvatarVersion = version } else { pendingAvatarSet = avatarSet; awaitingAvatarVersion = undefined }
        broadcast({ type: 'avatar-changed', kind: 'custom', version, pcOnline })
        reply(res, 200, { ok: true, kind: 'custom', version, pcOnline })
        return
      }
      reply(res, 415, { ok: false, error: 'unsupported-media-type' })
      return
    }
    if (req.method === 'POST' && path === '/ball-style') {
      const body = await readBody(req, 16 * 1024)
      if (body === undefined) { reply(res, 413, { ok: false, error: 'too-large' }); return }
      let parsed: unknown
      try { parsed = JSON.parse(body.toString('utf8')) } catch { reply(res, 400, { ok: false, error: 'invalid-json' }); return }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) { reply(res, 400, { ok: false, error: 'invalid-patch' }); return }
      const input = parsed as Record<string, unknown>
      const patch: Record<string, unknown> = {}
      for (const key of ['palette', 'panelOpacity', 'fontScale']) {
        if (Object.prototype.hasOwnProperty.call(input, key)) patch[key] = input[key]
      }
      if (!pcOnline || !pc || !pcSend({ type: 'ball-style-set', patch })) {
        reply(res, 200, { ok: false, pcOnline: false, error: 'pc-offline' })
        return
      }
      reply(res, 200, { ok: true, pcOnline: true })
      return
    }
    if (req.method === 'POST' && path === '/upload') {
      const body = await readBody(req, MAX_UPLOAD_BYTES)
      if (body === undefined) { reply(res, 413, { ok: false, error: '上传文件过大' }); return }
      requestHttp(req, res, cleanForwardPath(url), 'POST', body)
      return
    }
    if (req.method === 'GET' && (path.startsWith('/attachment/') || /^\/audio\/\d+\.wav$/.test(path))) {
      const forwardPath = cleanForwardPath(url)
      const cacheKey = pathCacheKey(path)
      const hit = readCache(cacheKey)
      if (hit) {
        res.writeHead(hit.status, { 'content-type': hit.contentType, 'content-length': hit.body.length, 'cache-control': 'private, max-age=86400', 'x-content-type-options': 'nosniff' })
        res.end(hit.body)
        return
      }
      requestHttp(req, res, forwardPath, 'GET', Buffer.alloc(0), cacheKey)
      return
    }
    res.writeHead(404).end()
  }

  const server: Server = createServer((req, res) => {
    void handleHttp(req, res).catch((error: unknown) => {
      console.error('alan-bridge: http handler failed: ' + (error instanceof Error ? error.message : String(error)))
      if (!res.headersSent) reply(res, 500, { ok: false, error: 'internal-error' }); else res.end()
    })
  })
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD })

  const handleAppSocket = (socket: LiveSocket): void => {
    socket.alive = true
    apps.add(socket)
    sendJson(socket, cachedHello())
    socket.on('pong', () => { socket.alive = true })
    socket.on('close', () => { apps.delete(socket) })
    socket.on('error', () => { apps.delete(socket); try { socket.terminate() } catch { /* ignore */ } })
    socket.on('message', (raw: Buffer | string, isBinary: boolean) => {
      if (isBinary) { socket.close(1003, 'json-only'); return }
      let message: Record<string, unknown>
      try {
        const parsed = JSON.parse(raw.toString()) as unknown
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) throw new Error('invalid')
        message = parsed as Record<string, unknown>
      } catch { sendJson(socket, { type: 'error', message: '消息格式不正确。' }); return }
      const clientId = typeof message.clientId === 'string' ? message.clientId.slice(0, 100) : undefined
      if (message.type === 'ping') { sendJson(socket, { type: 'pong', at: Date.now() }); return }
      if (message.type === 'sync') {
        sendJson(socket, cachedHello())
        if (pcOnline) forwardToPc({ type: 'sync' })
        return
      }
      if (message.type === 'prompt' || message.type === 'interject' || message.type === 'stop') {
        if (pcOnline && pc) {
          forwardToPc({ ...message, type: message.type })
          return
        }
        const text = message.type === 'prompt'
          ? '电脑暂时离线，文字消息请等电脑上线自动发出'
          : message.type === 'interject' ? '电脑暂时离线，打断需电脑在线' : '电脑暂时离线，停止需电脑在线'
        sendJson(socket, { type: 'error', message: text, ...(clientId === undefined ? {} : { clientId }) })
        return
      }
      sendJson(socket, { type: 'error', message: '不支持的消息类型。', ...(clientId === undefined ? {} : { clientId }) })
    })
  }

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const isApp = url.pathname === '/ws'
    const isPc = url.pathname === '/pc-link'
    let ok = false
    if (isApp) {
      const header = bearer(req)
      const given = header !== '' ? header : (url.searchParams.get('token') ?? '')
      ok = tokensMatch(given, options.clientToken)
    } else if (isPc) ok = tokensMatch(bearer(req), options.pcToken)
    if (!ok) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
      socket.destroy()
      return
    }
    wss.handleUpgrade(req, socket, head, (client) => {
      const live = client as LiveSocket
      if (isPc) onPcConnection(live); else handleAppSocket(live)
    })
  })

  const heartbeat = setInterval(() => {
    for (const socket of [...apps, ...(pc ? [pc] : [])]) {
      if (socket.alive === false) { try { socket.terminate() } catch { /* ignore */ } continue }
      socket.alive = false
      try { socket.ping() } catch { /* close handler cleans up */ }
    }
  }, heartbeatMs)
  heartbeat.unref?.()

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const onError = (error: Error): void => rejectPromise(error)
    server.once('error', onError)
    server.listen(options.port ?? BRIDGE_DEFAULT_PORT, options.host ?? '127.0.0.1', () => {
      server.off('error', onError)
      resolvePromise()
    })
  }).catch((error: unknown) => {
    clearInterval(heartbeat)
    wss.close()
    throw error
  })
  const address = server.address()
  const port = typeof address === 'object' && address !== null ? address.port : (options.port ?? BRIDGE_DEFAULT_PORT)

  const close = async (): Promise<void> => {
    clearInterval(heartbeat)
    if (historyTimer) { clearTimeout(historyTimer); historyTimer = undefined }
    for (const reqId of [...pendingHttp.keys()]) finishHttp(reqId, false)
    for (const app of apps) { try { app.terminate() } catch { /* ignore */ } }
    apps.clear()
    if (pc) { try { pc.terminate() } catch { /* ignore */ } pc = undefined }
    pcOnline = false
    persistHistory()
    wss.close()
    server.closeIdleConnections?.()
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()))
  }

  return { port, close }
}
