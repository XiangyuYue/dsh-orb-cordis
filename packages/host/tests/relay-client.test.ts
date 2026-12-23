import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import WebSocket, { WebSocketServer } from 'ws'
import { startCloudRelay, type CloudRelayHandle } from '../src/relay-client.ts'

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
const roots: string[] = []
const handles: CloudRelayHandle[] = []
const closers: (() => Promise<void> | void)[] = []

class Inbox {
  private readonly items: any[] = []
  private readonly waiters: { pred: (m: any) => boolean; resolve: (m: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }[] = []
  constructor(ws: WebSocket) {
    ws.on('message', (raw) => {
      let parsed: any
      try { parsed = JSON.parse(raw.toString()) } catch { return }
      const at = this.waiters.findIndex((w) => w.pred(parsed))
      if (at >= 0) {
        const [waiter] = this.waiters.splice(at, 1)
        clearTimeout(waiter.timer)
        waiter.resolve(parsed)
      } else this.items.push(parsed)
    })
    ws.on('close', () => { for (const w of this.waiters.splice(0)) { clearTimeout(w.timer); w.reject(new Error('socket closed while waiting')) } })
  }
  next(pred: (m: any) => boolean, timeoutMs = 4000): Promise<any> {
    const at = this.items.findIndex(pred)
    if (at >= 0) return Promise.resolve(this.items.splice(at, 1)[0])
    return new Promise((resolve, reject) => {
      const waiter = { pred, resolve, reject, timer: setTimeout(() => {
        const i = this.waiters.indexOf(waiter)
        if (i >= 0) this.waiters.splice(i, 1)
        reject(new Error('timed out waiting for relay-client message'))
      }, timeoutMs) }
      this.waiters.push(waiter)
    })
  }
}

async function waitUntil(check: () => boolean, timeoutMs = 3000): Promise<void> {
  const until = Date.now() + timeoutMs
  while (!check()) {
    if (Date.now() > until) throw new Error('condition was not reached in time')
    await new Promise((r) => setTimeout(r, 20))
  }
}

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'alan-relay-client-test-'))
  roots.push(root)
  return root
}

after(async () => {
  for (const h of handles) { try { h.close() } catch { /* ignore */ } }
  for (const close of closers) { try { await close() } catch { /* ignore */ } }
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('startCloudRelay', () => {
  it('is a quiet no-op when the config is missing, disabled, or has no token', async () => {
    const root = tempRoot()
    const logs: string[] = []
    const missing = startCloudRelay({ configPath: join(root, 'missing.json'), log: (m) => logs.push(m) })
    assert.deepEqual(missing.status(), { connected: false })
    missing.close()
    writeFileSync(join(root, 'disabled.json'), JSON.stringify({ enabled: false, pcToken: 'secret' }))
    const disabled = startCloudRelay({ configPath: join(root, 'disabled.json'), log: (m) => logs.push(m) })
    assert.deepEqual(disabled.status(), { connected: false }); disabled.close()
    writeFileSync(join(root, 'empty.json'), JSON.stringify({ enabled: true, pcToken: '' }))
    const empty = startCloudRelay({ configPath: join(root, 'empty.json'), log: (m) => logs.push(m) })
    assert.deepEqual(empty.status(), { connected: false }); empty.close()
    assert.equal(logs.length, 3)
    assert.ok(logs.every((line) => /offline/.test(line)))
  })

  it('muxes the local mobile WS, proxies chunked HTTP, applies avatar/style messages, reconnects and cleans up on close', async () => {
    const root = tempRoot()
    // Fake VPS /pc-link.
    const upstreamWss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    closers.push(async () => {
      for (const c of upstreamWss.clients) c.terminate()
      await new Promise<void>((r) => upstreamWss.close(() => r()))
    })
    await once(upstreamWss, 'listening')
    const upPort = (upstreamWss.address() as any).port
    const upstreamConnections: { ws: WebSocket; inbox: Inbox; auth?: string }[] = []
    upstreamWss.on('connection', (ws, req) => {
      upstreamConnections.push({ ws, inbox: new Inbox(ws), auth: req.headers.authorization })
    })

    // Fake local mobile gateway: WS /ws and HTTP share one port.
    const httpRequests: { method?: string; url?: string; headers: any; body: Buffer }[] = []
    const localServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = []
      req.on('data', (c: Buffer) => chunks.push(c))
      req.on('end', () => {
        const body = Buffer.concat(chunks)
        httpRequests.push({ method: req.method, url: req.url, headers: req.headers, body })
        if (req.url?.startsWith('/attachment/big')) {
          const big = Buffer.alloc(600 * 1024, 0x78)
          res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': big.length })
          res.end(big)
          return
        }
        const text = JSON.stringify({ ok: true, url: req.url, body: body.toString(), auth: req.headers.authorization })
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) })
        res.end(text)
      })
    })
    const localWss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 * 1024 })
    localServer.on('upgrade', (req, socket, head) => {
      if (req.url !== '/ws' || req.headers.authorization !== 'Bearer local-secret') {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
        socket.destroy()
        return
      }
      localWss.handleUpgrade(req, socket, head, (client) => localWss.emit('connection', client, req))
    })
    const localConnections: { ws: WebSocket; inbox: Inbox }[] = []
    localWss.on('connection', (ws) => {
      const inbox = new Inbox(ws)
      localConnections.push({ ws, inbox })
      ws.send(JSON.stringify({ type: 'hello', protocol: 3, sessionId: 'local-session', running: false, messages: [], audio: [] }))
    })
    await new Promise<void>((r) => localServer.listen(0, '127.0.0.1', () => r()))
    const localPort = (localServer.address() as any).port
    closers.push(async () => {
      for (const c of localWss.clients) c.terminate()
      localWss.close()
      await new Promise<void>((r) => localServer.close(() => r()))
    })

    const configPath = join(root, 'cloud-relay.json')
    writeFileSync(configPath, JSON.stringify({
      enabled: true, serverUrl: 'http://127.0.0.1:' + upPort, wsUrl: 'ws://127.0.0.1:' + upPort + '/pc-link',
      pcToken: 'pc-secret', caPath: join(root, 'not-needed-for-ws.pem'),
    }))
    const logs: string[] = []
    const stylePatches: unknown[] = []
    const avatarSets: any[] = []
    let avatarRefreshes = 0
    const handle = startCloudRelay({
      configPath,
      localMobileUrl: 'ws://127.0.0.1:' + localPort + '/ws',
      localToken: 'local-secret',
      log: (m) => logs.push(m),
      applyBallStyle: (patch) => { stylePatches.push(patch) },
      onAvatarChanged: () => { avatarRefreshes += 1 },
      onAvatarSet: (msg) => { avatarSets.push(msg) },
      getAvatarState: () => ({ meta: { kind: 'preset', id: 'heart', version: 12 }, mime: 'image/gif', dataBase64: GIF.toString('base64') }),
    })
    handles.push(handle)

    await waitUntil(() => upstreamConnections.length === 1)
    const up = upstreamConnections[0]
    assert.equal(up.auth, 'Bearer pc-secret')
    // The client pushes the PC avatar on link open.
    const initialAvatar = await up.inbox.next((m) => m.type === 'avatar-state')
    assert.equal(initialAvatar.meta.kind, 'preset'); assert.equal(initialAvatar.dataBase64, GIF.toString('base64'))
    await waitUntil(() => handle.status().connected)

    up.ws.send(JSON.stringify({ type: 'pipe-open' }))
    await up.inbox.next((m) => m.type === 'pipe-open-ok')
    await waitUntil(() => localConnections.length === 1)
    const local = localConnections[0]
    assert.equal(local.ws.readyState === WebSocket.OPEN, true)
    const localHello = await up.inbox.next((m) => m.type === 'pipe-msg' && m.data.type === 'hello')
    assert.equal(localHello.data.sessionId, 'local-session')

    up.ws.send(JSON.stringify({ type: 'pipe-msg', data: { type: 'prompt', text: '你好', clientId: 'p1' } }))
    const prompt = await local.inbox.next((m) => m.type === 'prompt')
    assert.equal(prompt.text, '你好'); assert.equal(prompt.clientId, 'p1')
    local.ws.send(JSON.stringify({ type: 'accepted', clientId: 'p1' }))
    const accepted = await up.inbox.next((m) => m.type === 'pipe-msg' && m.data.type === 'accepted')
    assert.equal(accepted.data.clientId, 'p1')
    local.ws.send(JSON.stringify({ type: 'block', key: 'a1', kind: 'assistant', text: '收到', running: false }))
    assert.equal((await up.inbox.next((m) => m.type === 'pipe-msg' && m.data.type === 'block')).data.key, 'a1')

    up.ws.send(JSON.stringify({ type: 'ball-style-set', patch: { palette: 'ocean', panelOpacity: 0.9 } }))
    await waitUntil(() => stylePatches.length === 1)
    assert.deepEqual(stylePatches[0], { palette: 'ocean', panelOpacity: 0.9 })

    up.ws.send(JSON.stringify({ type: 'avatar-set', kind: 'preset', id: 'heart', version: 12 }))
    const ack = await up.inbox.next((m) => m.type === 'avatar-state' && m.ackVersion === 12)
    assert.equal(ack.meta.id, 'heart')
    assert.equal(avatarSets.length, 1); assert.equal(avatarSets[0].kind, 'preset'); assert.equal(avatarRefreshes, 1)

    // Chunked upload: start/chunk/end -> local POST /upload -> chunked response.
    up.ws.send(JSON.stringify({ type: 'http-req-start', reqId: 'u1', method: 'POST', path: '/upload?name=a.txt', contentType: 'text/plain' }))
    up.ws.send(JSON.stringify({ type: 'http-req-chunk', reqId: 'u1', dataBase64: Buffer.from('upload-hello').toString('base64') }))
    up.ws.send(JSON.stringify({ type: 'http-req-end', reqId: 'u1' }))
    const resStart = await up.inbox.next((m) => m.type === 'http-res-start' && m.reqId === 'u1')
    assert.equal(resStart.status, 200); assert.match(resStart.contentType, /application\/json/)
    let uploadResponse = Buffer.alloc(0)
    for (;;) {
      const m = await up.inbox.next((x) => x.reqId === 'u1' && (x.type === 'http-res-chunk' || x.type === 'http-res-end'))
      if (m.type === 'http-res-end') break
      uploadResponse = Buffer.concat([uploadResponse, Buffer.from(m.dataBase64, 'base64')])
    }
    const uploadEcho = JSON.parse(uploadResponse.toString())
    assert.equal(uploadEcho.url, '/upload?name=a.txt'); assert.equal(uploadEcho.body, 'upload-hello'); assert.equal(uploadEcho.auth, 'Bearer local-secret')
    assert.equal(httpRequests[0].headers['content-type'], 'text/plain')

    // Single http-req GET -> large response arrives in bounded chunks.
    up.ws.send(JSON.stringify({ type: 'http-req', reqId: 'g1', method: 'GET', path: '/attachment/big' }))
    const bigStart = await up.inbox.next((m) => m.type === 'http-res-start' && m.reqId === 'g1')
    assert.equal(bigStart.status, 200); assert.equal(bigStart.contentType, 'application/octet-stream')
    let bigResponse = Buffer.alloc(0)
    let bigChunks = 0
    for (;;) {
      const m = await up.inbox.next((x) => x.reqId === 'g1' && (x.type === 'http-res-chunk' || x.type === 'http-res-end'))
      if (m.type === 'http-res-end') break
      const chunk = Buffer.from(m.dataBase64, 'base64')
      assert.ok(chunk.length <= 256 * 1024)
      bigResponse = Buffer.concat([bigResponse, chunk]); bigChunks += 1
    }
    assert.equal(bigResponse.length, 600 * 1024); assert.ok(bigChunks >= 3)

    // Upstream drop -> bounded reconnect -> close leaves no more connections.
    const secondConnection = once(upstreamWss, 'connection', { signal: AbortSignal.timeout(3500) })
    up.ws.close()
    const [secondWs] = await secondConnection as [WebSocket]
    await waitUntil(() => handle.status().connected)
    assert.equal(upstreamConnections.length, 2)
    await waitUntil(() => localConnections[0].ws.readyState === WebSocket.CLOSED, 2000)
    handle.close()
    const countAfterClose = upstreamConnections.length
    await new Promise((r) => setTimeout(r, 1400))
    assert.equal(upstreamConnections.length, countAfterClose)
    assert.deepEqual(handle.status(), { connected: false })
    try { secondWs.terminate() } catch { /* ignore */ }
    assert.ok(logs.some((line) => /connected/.test(line)))
  })
})
