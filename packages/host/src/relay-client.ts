/**
 * PC-side cloud relay client. It dials the VPS /pc-link outbound, then opens
 * one loopback WS to the existing mobile gateway and tunnels JSON both ways.
 * HTTP requests from the phone are proxied to the loopback mobile gateway too.
 */
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import WebSocket from 'ws'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

const MAX_WS_PAYLOAD = 64 * 1024 * 1024
const HTTP_CHUNK_BYTES = 256 * 1024
const HTTP_TIMEOUT_MS = 30_000
const HEARTBEAT_MS = 20_000
const RECONNECT_MS = [1000, 2000, 4000, 8000, 10_000] as const
const LOCAL_RETRY_MS = [1000, 2000, 5000, 10_000] as const
const MAX_QUEUE = 50
const QUEUE_TIMEOUT_MS = 12_000

export interface CloudRelayConfig {
  enabled?: boolean
  wsUrl?: string
  serverUrl?: string
  pcToken?: string
  caPath?: string
}

export interface AvatarSetMessage {
  kind: 'preset' | 'custom'
  id?: string
  dataBase64?: string
  mime?: string
  version?: number
}

export interface AvatarStateMessage {
  meta: { kind: 'preset' | 'custom' | 'default'; id?: string; version?: number }
  mime?: string
  dataBase64?: string
  ackVersion?: number
  lookup?: boolean
}

export interface CloudRelayOptions {
  configPath?: string
  caPath?: string
  localMobileUrl?: string
  localToken?: string
  applyBallStyle?: (patch: unknown) => void
  onAvatarChanged?: () => void | Promise<void>
  onAvatarSet?: (msg: AvatarSetMessage) => void | Promise<void>
  getAvatarState?: (requestedPresetId?: string) => AvatarStateMessage | Promise<AvatarStateMessage>
  log?: (msg: string) => void
}

export interface CloudRelayHandle {
  close(): void
  status(): { connected: boolean }
}

interface QueuedPipeMessage {
  data: Record<string, unknown>
  timer: ReturnType<typeof setTimeout>
}

interface PendingHttpRequest {
  method: 'GET' | 'POST'
  path: string
  contentType?: string
  chunks: Buffer[]
  bytes: number
  controller: AbortController
  timer?: ReturnType<typeof setTimeout>
}

function noop(log: (msg: string) => void, message: string): CloudRelayHandle {
  log('dsh-orb: cloud relay ' + message)
  return { close() {}, status() { return { connected: false } } }
}

export function startCloudRelay(options: CloudRelayOptions = {}): CloudRelayHandle {
  const log = options.log ?? ((message: string) => { console.error(message) })
  const configPath = options.configPath ?? dshHomePath('dsh-orb', 'cloud-relay.json')
  let config: CloudRelayConfig
  try {
    if (!existsSync(configPath)) return noop(log, 'not configured (no cloud-relay.json); staying offline')
    config = JSON.parse(readFileSync(configPath, 'utf8')) as CloudRelayConfig
  } catch {
    return noop(log, 'configuration is unreadable; staying offline')
  }
  if (config === null || typeof config !== 'object' || config.enabled === false) return noop(log, 'disabled in configuration; staying offline')
  const pcToken = typeof config.pcToken === 'string' ? config.pcToken.trim() : ''
  if (pcToken === '') return noop(log, 'not configured (empty pcToken); staying offline')
  const wsUrl = typeof config.wsUrl === 'string' && config.wsUrl.trim() !== '' ? config.wsUrl.trim() : 'wss://124.220.25.171/pc-link'
  const secure = /^wss:\/\//i.test(wsUrl)
  const caPath = options.caPath ?? (typeof config.caPath === 'string' && config.caPath.trim() !== '' ? config.caPath.trim() : join(dirname(configPath), 'relay-ca.pem'))
  let ca: string | undefined
  if (secure) {
    try { ca = readFileSync(caPath, 'utf8') } catch { return noop(log, 'CA certificate is unreadable; staying offline') }
  }
  const localMobileUrl = options.localMobileUrl ?? 'ws://127.0.0.1:17381/ws'
  const localToken = options.localToken ?? ''
  let localHttpBase: string
  try {
    const parsed = new URL(localMobileUrl)
    parsed.protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:'
    localHttpBase = parsed.origin
  } catch { return noop(log, 'local mobile URL is invalid; staying offline') }

  let closed = false
  let upstream: WebSocket | undefined
  let upstreamConnected = false
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectAttempt = 0
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let upstreamAlive = true

  let local: WebSocket | undefined
  let localOpen = false
  let pipeWanted = false
  let localRetryTimer: ReturnType<typeof setTimeout> | undefined
  let localRetryAttempt = 0
  const queued: QueuedPipeMessage[] = []
  const pendingHttp = new Map<string, PendingHttpRequest>()

  const upstreamSend = (value: unknown): boolean => {
    if (!upstream || upstream.readyState !== WebSocket.OPEN) return false
    try { upstream.send(JSON.stringify(value)); return true } catch { return false }
  }
  const queueError = (data: Record<string, unknown>, message: string): void => {
    const clientId = typeof data.clientId === 'string' ? data.clientId : undefined
    upstreamSend({ type: 'pipe-msg', data: { type: 'error', message, ...(clientId === undefined ? {} : { clientId }) } })
  }
  const clearQueue = (message?: string): void => {
    while (queued.length > 0) {
      const item = queued.shift()
      if (!item) break
      clearTimeout(item.timer)
      if (message !== undefined) queueError(item.data, message)
    }
  }
  const abortAllHttp = (): void => {
    for (const pending of pendingHttp.values()) {
      if (pending.timer) clearTimeout(pending.timer)
      pending.controller.abort()
    }
    pendingHttp.clear()
  }
  const closeLocal = (code = 1000, reason = 'relay closed'): void => {
    if (localRetryTimer) { clearTimeout(localRetryTimer); localRetryTimer = undefined }
    localOpen = false
    const socket = local
    local = undefined
    if (socket) { try { socket.close(code, reason) } catch { /* already gone */ } }
  }
  const sendAvatarState = async (requestedPresetId?: string, ackVersion?: number, lookup = false): Promise<void> => {
    if (!options.getAvatarState) return
    try {
      const state = await options.getAvatarState(requestedPresetId)
      upstreamSend({
        type: 'avatar-state', ...state,
        ...(ackVersion === undefined ? {} : { ackVersion }),
        ...(lookup ? { lookup: true } : {}),
      })
    } catch (error) {
      log('dsh-orb: cloud relay avatar state failed: ' + (error instanceof Error ? error.message : String(error)))
    }
  }

  const connectLocal = (): void => {
    if (closed || !upstreamConnected || !pipeWanted || local !== undefined) return
    if (localRetryTimer) { clearTimeout(localRetryTimer); localRetryTimer = undefined }
    const socket = new WebSocket(localMobileUrl, {
      headers: { Authorization: 'Bearer ' + localToken },
      handshakeTimeout: 8000,
      maxPayload: MAX_WS_PAYLOAD,
    })
    local = socket
    let opened = false
    socket.on('open', () => {
      if (local !== socket) return
      opened = true
      localOpen = true
      localRetryAttempt = 0
      upstreamSend({ type: 'pipe-open-ok' })
      while (queued.length > 0 && socket.readyState === WebSocket.OPEN) {
        const item = queued.shift()
        if (!item) break
        clearTimeout(item.timer)
        try { socket.send(JSON.stringify(item.data)) } catch { queueError(item.data, '电脑移动网关发送失败，请重试') }
      }
    })
    socket.on('message', (raw: Buffer | string) => {
      if (local !== socket) return
      try {
        const parsed = JSON.parse(raw.toString()) as unknown
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
        upstreamSend({ type: 'pipe-msg', data: parsed })
      } catch { /* ignore non-JSON from a broken local peer */ }
    })
    const lost = (): void => {
      if (local !== socket) return
      local = undefined
      localOpen = false
      if (!opened) { /* error path also emits close */ }
      upstreamSend({ type: 'pipe-closed' })
      if (closed || !upstreamConnected || !pipeWanted) return
      // A single bounded retry chain, never a tight loop. Upstream pipe-open can also trigger it.
      const delay = LOCAL_RETRY_MS[Math.min(localRetryAttempt, LOCAL_RETRY_MS.length - 1)]
      localRetryAttempt += 1
      if (localRetryTimer) clearTimeout(localRetryTimer)
      localRetryTimer = setTimeout(() => { localRetryTimer = undefined; connectLocal() }, delay)
      localRetryTimer.unref?.()
    }
    socket.on('close', lost)
    socket.on('error', (error: Error) => {
      if (local === socket) log('dsh-orb: cloud relay local gateway error: ' + error.message)
    })
  }

  const handlePipeMessage = (data: unknown): void => {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return
    const record = data as Record<string, unknown>
    if (local && local.readyState === WebSocket.OPEN) {
      try { local.send(JSON.stringify(record)); return } catch { /* fall through to queue */ }
    }
    if (queued.length >= MAX_QUEUE) {
      const dropped = queued.shift()
      if (dropped) { clearTimeout(dropped.timer); queueError(dropped.data, '电脑移动网关未就绪，请稍后重试') }
    }
    const timer = setTimeout(() => {
      const at = queued.findIndex((item) => item.timer === timer)
      if (at < 0) return
      const [item] = queued.splice(at, 1)
      if (item) queueError(item.data, '电脑移动网关连接超时，请重试')
    }, QUEUE_TIMEOUT_MS)
    timer.unref?.()
    queued.push({ data: record, timer })
    // If the upstream requested a pipe, connectLocal is already running/retrying; a late
    // prompt can also kick a fresh attempt without waiting for the next backoff tick.
    if (pipeWanted) connectLocal()
  }

  const finishHttp = async (reqId: string, pending: PendingHttpRequest): Promise<void> => {
    try {
      const body = pending.method === 'POST' ? Buffer.concat(pending.chunks) : undefined
      const headers: Record<string, string> = { Authorization: 'Bearer ' + localToken }
      if (pending.contentType !== undefined && pending.contentType !== '') headers['content-type'] = pending.contentType
      const response = await fetch(localHttpBase + pending.path, {
        method: pending.method,
        headers,
        ...(body === undefined ? {} : { body }),
        signal: pending.controller.signal,
      })
      const contentType = response.headers.get('content-type') ?? 'application/octet-stream'
      const bytes = Buffer.from(await response.arrayBuffer())
      if (closed || pendingHttp.get(reqId) !== pending) return
      upstreamSend({ type: 'http-res-start', reqId, status: response.status, contentType })
      for (let offset = 0; offset < bytes.length; offset += HTTP_CHUNK_BYTES) {
        if (!upstreamSend({ type: 'http-res-chunk', reqId, dataBase64: bytes.subarray(offset, offset + HTTP_CHUNK_BYTES).toString('base64') })) return
      }
      upstreamSend({ type: 'http-res-end', reqId })
    } catch (error) {
      if (!closed && pendingHttp.get(reqId) === pending) {
        upstreamSend({ type: 'http-res-error', reqId, message: error instanceof Error ? error.message : '本地网关请求失败' })
      }
    } finally {
      if (pending.timer) clearTimeout(pending.timer)
      if (pendingHttp.get(reqId) === pending) pendingHttp.delete(reqId)
    }
  }

  const handleHttpStart = (message: Record<string, unknown>, initialBody?: Buffer, single = false): void => {
    const reqId = typeof message.reqId === 'string' ? message.reqId : ''
    const method = message.method === 'POST' ? 'POST' : 'GET'
    const path = typeof message.path === 'string' && message.path.startsWith('/') ? message.path : undefined
    if (reqId === '' || path === undefined) return
    const old = pendingHttp.get(reqId)
    if (old) { if (old.timer) clearTimeout(old.timer); old.controller.abort() }
    const pending: PendingHttpRequest = {
      method, path,
      ...(typeof message.contentType === 'string' ? { contentType: message.contentType } : {}),
      chunks: initialBody ? [initialBody] : [], bytes: initialBody?.length ?? 0,
      controller: new AbortController(),
    }
    pendingHttp.set(reqId, pending)
    if (single) { void finishHttp(reqId, pending); return }
    pending.timer = setTimeout(() => {
      if (pendingHttp.get(reqId) !== pending) return
      pending.controller.abort()
      pendingHttp.delete(reqId)
      upstreamSend({ type: 'http-res-error', reqId, message: '本地网关请求超时' })
    }, HTTP_TIMEOUT_MS)
    pending.timer.unref?.()
  }

  const handleMessage = (raw: Buffer | string): void => {
    let message: Record<string, unknown>
    try {
      const parsed = JSON.parse(raw.toString()) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return
      message = parsed as Record<string, unknown>
    } catch { return }
    switch (message.type) {
      case 'pipe-open':
        pipeWanted = true
        localRetryAttempt = 0
        if (local && local.readyState === WebSocket.OPEN) upstreamSend({ type: 'pipe-open-ok' })
        else connectLocal()
        break
      case 'pipe-msg': handlePipeMessage(message.data); break
      case 'pipe-close':
        pipeWanted = false
        clearQueue('电脑移动网关已断开，请稍后重试')
        closeLocal()
        break
      case 'http-req': {
        const body = typeof message.bodyBase64 === 'string' ? Buffer.from(message.bodyBase64, 'base64') : undefined
        handleHttpStart(message, body, true)
        break
      }
      case 'http-req-start': handleHttpStart(message); break
      case 'http-req-chunk': {
        const reqId = typeof message.reqId === 'string' ? message.reqId : ''
        const pending = pendingHttp.get(reqId)
        if (pending && typeof message.dataBase64 === 'string') {
          const chunk = Buffer.from(message.dataBase64, 'base64')
          pending.bytes += chunk.length
          if (pending.bytes > 24 * 1024 * 1024 + 1024 * 1024) {
            if (pending.timer) clearTimeout(pending.timer)
            pendingHttp.delete(reqId)
            upstreamSend({ type: 'http-res-error', reqId, message: '上传过大' })
            break
          }
          pending.chunks.push(chunk)
        }
        break
      }
      case 'http-req-end': {
        const reqId = typeof message.reqId === 'string' ? message.reqId : ''
        const pending = pendingHttp.get(reqId)
        if (pending) void finishHttp(reqId, pending)
        break
      }
      case 'http-cancel': {
        const reqId = typeof message.reqId === 'string' ? message.reqId : ''
        const pending = pendingHttp.get(reqId)
        if (pending) { if (pending.timer) clearTimeout(pending.timer); pendingHttp.delete(reqId); pending.controller.abort() }
        break
      }
      case 'avatar-set': {
        const msg = message as unknown as AvatarSetMessage
        if (!options.onAvatarSet) break
        void Promise.resolve(options.onAvatarSet(msg)).then(async () => {
          if (options.onAvatarChanged) await options.onAvatarChanged()
          await sendAvatarState(undefined, typeof msg.version === 'number' ? msg.version : undefined)
        }).catch((error: unknown) => {
          log('dsh-orb: cloud relay avatar update failed: ' + (error instanceof Error ? error.message : String(error)))
        })
        break
      }
      case 'avatar-get': {
        const requested = typeof message.id === 'string' ? message.id : undefined
        void sendAvatarState(requested, undefined, requested !== undefined)
        break
      }
      case 'ball-style-set': {
        try { options.applyBallStyle?.(message.patch) } catch (error) {
          log('dsh-orb: cloud relay ball style failed: ' + (error instanceof Error ? error.message : String(error)))
        }
        break
      }
      default: break
    }
  }

  let handle: CloudRelayHandle

  const scheduleReconnect = (): void => {
    if (closed || reconnectTimer) return
    const delay = RECONNECT_MS[Math.min(reconnectAttempt, RECONNECT_MS.length - 1)]
    reconnectAttempt += 1
    reconnectTimer = setTimeout(() => { reconnectTimer = undefined; connectUpstream() }, delay)
    reconnectTimer.unref?.()
  }

  const connectUpstream = (): void => {
    if (closed) return
    if (heartbeat) { clearInterval(heartbeat); heartbeat = undefined }
    let socket: WebSocket
    try {
      socket = new WebSocket(wsUrl, {
        headers: { Authorization: 'Bearer ' + pcToken },
        handshakeTimeout: 8000,
        maxPayload: MAX_WS_PAYLOAD,
        ...(secure ? { ca } : {}),
      })
    } catch (error) {
      log('dsh-orb: cloud relay connect failed: ' + (error instanceof Error ? error.message : String(error)))
      scheduleReconnect()
      return
    }
    upstream = socket
    upstreamConnected = false
    upstreamAlive = true
    socket.on('open', () => {
      if (closed || upstream !== socket) { try { socket.close() } catch { /* ignore */ } return }
      upstreamConnected = true
      reconnectAttempt = 0
      upstreamAlive = true
      log('dsh-orb: cloud relay connected')
      heartbeat = setInterval(() => {
        if (upstream !== socket || socket.readyState !== WebSocket.OPEN) return
        if (!upstreamAlive) { try { socket.terminate() } catch { /* close handler reconnects */ } return }
        upstreamAlive = false
        try { socket.ping() } catch { /* close handler reconnects */ }
      }, HEARTBEAT_MS)
      heartbeat.unref?.()
      // PC owns the canonical avatar bytes; push them so the VPS can serve offline.
      void sendAvatarState()
    })
    socket.on('pong', () => { if (upstream === socket) upstreamAlive = true })
    socket.on('message', (raw: Buffer | string) => { if (upstream === socket) handleMessage(raw) })
    socket.on('error', (error: Error) => {
      if (upstream === socket) log('dsh-orb: cloud relay link error: ' + error.message)
    })
    socket.on('close', () => {
      if (upstream !== socket) return
      const wasConnected = upstreamConnected
      upstream = undefined
      upstreamConnected = false
      if (heartbeat) { clearInterval(heartbeat); heartbeat = undefined }
      pipeWanted = false
      clearQueue('电脑云桥接已断开，请稍后重试')
      abortAllHttp()
      closeLocal()
      if (wasConnected) log('dsh-orb: cloud relay disconnected; reconnecting')
      scheduleReconnect()
    })
  }

  handle = {
    close(): void {
      if (closed) return
      closed = true
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = undefined }
      if (heartbeat) { clearInterval(heartbeat); heartbeat = undefined }
      clearQueue()
      abortAllHttp()
      pipeWanted = false
      closeLocal()
      const socket = upstream
      upstream = undefined
      upstreamConnected = false
      if (socket) { try { socket.terminate() } catch { /* already gone */ } }
    },
    status(): { connected: boolean } { return { connected: upstreamConnected } },
  }
  connectUpstream()
  return handle
}
