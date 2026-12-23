import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import WebSocket from 'ws'
import { startBridge, type BridgeConfig } from '../relay/server.ts'

const GIF = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==', 'base64')
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAFgwJ/lK3G7wAAAABJRU5ErkJggg==', 'base64')
const roots: string[] = []
const bridges: { close(): Promise<void> }[] = []
const sockets: WebSocket[] = []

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
  next(pred: (m: any) => boolean, timeoutMs = 3000): Promise<any> {
    const at = this.items.findIndex(pred)
    if (at >= 0) return Promise.resolve(this.items.splice(at, 1)[0])
    return new Promise((resolve, reject) => {
      const waiter = { pred, resolve, reject, timer: setTimeout(() => {
        const i = this.waiters.indexOf(waiter)
        if (i >= 0) this.waiters.splice(i, 1)
        reject(new Error('timed out waiting for bridge message'))
      }, timeoutMs) }
      this.waiters.push(waiter)
    })
  }
}

async function dial(url: string, token?: string): Promise<{ ws: WebSocket; inbox: Inbox }> {
  const ws = new WebSocket(url, token === undefined ? {} : { headers: { Authorization: 'Bearer ' + token } })
  const inbox = new Inbox(ws)
  sockets.push(ws)
  await once(ws, 'open')
  return { ws, inbox }
}
async function rejected(url: string, token: string): Promise<number | undefined> {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, { headers: { Authorization: 'Bearer ' + token } })
    ws.on('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode) })
    ws.on('error', () => { resolve(undefined) })
  })
}
async function closeSocket(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return
  ws.close()
  await Promise.race([once(ws, 'close'), new Promise((r) => setTimeout(r, 300))])
  if (ws.readyState !== WebSocket.CLOSED) ws.terminate()
}

async function boot(extra: Partial<BridgeConfig> = {}): Promise<{ base: string; wsBase: string; dataDir: string; port: number; bridge: { close(): Promise<void> } }> {
  const root = mkdtempSync(join(tmpdir(), 'alan-bridge-test-'))
  roots.push(root)
  const avatarsDir = join(root, 'avatars')
  mkdirSync(avatarsDir, { recursive: true })
  for (const id of ['point', 'rice', 'heart', 'cheer', 'cheeks', 'smile']) writeFileSync(join(avatarsDir, id + '.gif'), GIF)
  const dataDir = join(root, 'data')
  const bridge = await startBridge({ port: 0, host: '127.0.0.1', clientToken: 'client-secret', pcToken: 'pc-secret', dataDir, avatarsDir, heartbeatMs: 60_000, httpTimeoutMs: 2000, ...extra })
  bridges.push(bridge)
  return { base: 'http://127.0.0.1:' + bridge.port, wsBase: 'ws://127.0.0.1:' + bridge.port, dataDir, port: bridge.port, bridge }
}

async function connectPc(wsBase: string): Promise<{ ws: WebSocket; inbox: Inbox }> {
  const pc = await dial(wsBase + '/pc-link', 'pc-secret')
  await pc.inbox.next((m) => m.type === 'pipe-open')
  return pc
}
async function pcHttp(pc: { ws: WebSocket; inbox: Inbox }, status: number, contentType: string, body: Buffer): Promise<any> {
  const start = await pc.inbox.next((m) => m.type === 'http-req-start')
  let received = Buffer.alloc(0)
  for (;;) {
    const m = await pc.inbox.next((x) => x.reqId === start.reqId && (x.type === 'http-req-chunk' || x.type === 'http-req-end'))
    if (m.type === 'http-req-end') break
    received = Buffer.concat([received, Buffer.from(m.dataBase64, 'base64')])
  }
  pc.ws.send(JSON.stringify({ type: 'http-res-start', reqId: start.reqId, status, contentType }))
  pc.ws.send(JSON.stringify({ type: 'http-res-chunk', reqId: start.reqId, dataBase64: body.toString('base64') }))
  pc.ws.send(JSON.stringify({ type: 'http-res-end', reqId: start.reqId }))
  return { start, received }
}

after(async () => {
  for (const s of sockets) { try { s.terminate() } catch { /* ignore */ } }
  for (const b of bridges) { try { await b.close() } catch { /* ignore */ } }
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

describe('alan-bridge', () => {
  it('health is public; auth is required; offline app gets cached hello, local pong, sync and clear offline errors', async () => {
    const env = await boot()
    const health = await fetch(env.base + '/health')
    assert.equal(health.status, 200)
    const healthBody: any = await health.json()
    assert.equal(healthBody.ok, true); assert.equal(healthBody.protocol, 3); assert.equal(healthBody.bridge, true); assert.equal(healthBody.pcOnline, false)
    assert.equal((await fetch(env.base + '/avatar')).status, 401)
    assert.equal((await fetch(env.base + '/avatar', { headers: { Authorization: 'Bearer wrong' } })).status, 401)
    assert.equal(await rejected(env.wsBase + '/ws', 'wrong'), 401)
    assert.equal(await rejected(env.wsBase + '/pc-link', 'client-secret'), 401)

    const app = await dial(env.wsBase + '/ws?token=client-secret')
    const hello = await app.inbox.next((m) => m.type === 'hello')
    assert.equal(hello.bridge, true); assert.equal(hello.pcOnline, false); assert.equal(hello.running, false); assert.deepEqual(hello.messages, []); assert.deepEqual(hello.audio, [])
    app.ws.send(JSON.stringify({ type: 'ping' }))
    const pong = await app.inbox.next((m) => m.type === 'pong')
    assert.equal(typeof pong.at, 'number')
    app.ws.send(JSON.stringify({ type: 'sync' }))
    const sync = await app.inbox.next((m) => m.type === 'hello')
    assert.equal(sync.pcOnline, false); assert.equal(sync.bridge, true)
    app.ws.send(JSON.stringify({ type: 'prompt', text: 'hello', clientId: 'c1' }))
    const error = await app.inbox.next((m) => m.type === 'error')
    assert.equal(error.clientId, 'c1'); assert.match(error.message, /离线/)
    app.ws.send(JSON.stringify({ type: 'interject', text: 'wait', clientId: 'c2' }))
    assert.match((await app.inbox.next((m) => m.type === 'error')).message, /离线/)
    app.ws.send(JSON.stringify({ type: 'stop' }))
    assert.match((await app.inbox.next((m) => m.type === 'error')).message, /离线/)
  })

  it('muxes prompt/interject/stop/sync, broadcasts PC snapshots/blocks, survives PC disconnect and bridge restart from disk', async () => {
    const env = await boot()
    const app = await dial(env.wsBase + '/ws', 'client-secret')
    await app.inbox.next((m) => m.type === 'hello')
    const statusOn = app.inbox.next((m) => m.type === 'bridge-status' && m.pcOnline === true)
    const pc = await connectPc(env.wsBase)
    await statusOn
    await app.inbox.next((m) => m.type === 'hello') // cached hello on PC connect
    pc.ws.send(JSON.stringify({ type: 'pipe-msg', data: { type: 'hello', protocol: 3, sessionId: 's1', running: true, messages: [
      { key: 'u1', kind: 'user', text: '你好', running: false },
      { key: 'a1', kind: 'assistant', text: '在', running: true },
    ], audio: [] } }))
    const upstreamHello = await app.inbox.next((m) => m.type === 'hello' && m.sessionId === 's1')
    assert.equal(upstreamHello.pcOnline, true); assert.equal(upstreamHello.bridge, true); assert.equal(upstreamHello.messages.length, 2); assert.equal(upstreamHello.running, true)

    pc.ws.send(JSON.stringify({ type: 'pipe-msg', data: { type: 'block', key: 'a1', kind: 'assistant', text: '在的', running: false, attachments: [{ kind: 'image', attachmentId: 'att1', mediaType: 'image/png' }] } }))
    const block = await app.inbox.next((m) => m.type === 'block' && m.key === 'a1')
    assert.equal(block.text, '在的'); assert.equal(block.attachments[0].attachmentId, 'att1')
    pc.ws.send(JSON.stringify({ type: 'pipe-msg', data: { type: 'accepted', clientId: 'c9' } }))
    assert.equal((await app.inbox.next((m) => m.type === 'accepted')).clientId, 'c9')

    for (const [message, expected] of [
      [{ type: 'prompt', text: '去吃饭', clientId: 'p1' }, 'prompt'],
      [{ type: 'interject', text: '换个话题', clientId: 'p2' }, 'interject'],
      [{ type: 'stop' }, 'stop'],
      [{ type: 'sync' }, 'sync'],
    ] as const) {
      app.ws.send(JSON.stringify(message))
      const forwarded = await pc.inbox.next((m) => m.type === 'pipe-msg' && m.data.type === expected)
      assert.equal(forwarded.data.type, expected)
      if ('text' in message) assert.equal(forwarded.data.text, message.text)
    }
    app.ws.send(JSON.stringify({ type: 'ping' }))
    await app.inbox.next((m) => m.type === 'pong')
    assert.equal(await pc.inbox.next((m) => m.type === 'pipe-msg' && m.data.type === 'pong', 150).then(() => false, () => true), true)

    pc.ws.send(JSON.stringify({ type: 'pipe-msg', data: { type: 'block-drop', key: 'u1' } }))
    await app.inbox.next((m) => m.type === 'block-drop' && m.key === 'u1')
    pc.ws.send(JSON.stringify({ type: 'pipe-msg', data: { type: 'turn', running: false } }))
    await app.inbox.next((m) => m.type === 'turn' && m.running === false)

    const statusOff = app.inbox.next((m) => m.type === 'bridge-status' && m.pcOnline === false)
    await closeSocket(pc.ws)
    await statusOff
    app.ws.send(JSON.stringify({ type: 'sync' }))
    const offline = await app.inbox.next((m) => m.type === 'hello' && m.pcOnline === false)
    assert.deepEqual(offline.messages.map((m: any) => m.key), ['a1']); assert.equal(offline.messages[0].text, '在的'); assert.equal(offline.running, false)
    await closeSocket(app.ws)
    await env.bridge.close()
    const bridge2 = await startBridge({ port: env.port, host: '127.0.0.1', clientToken: 'client-secret', pcToken: 'pc-secret', dataDir: env.dataDir, avatarsDir: join(env.dataDir, '..', 'avatars'), heartbeatMs: 60_000 })
    bridges.push(bridge2)
    const app2 = await dial(env.wsBase + '/ws', 'client-secret')
    const restored = await app2.inbox.next((m) => m.type === 'hello')
    assert.equal(restored.pcOnline, false); assert.equal(restored.sessionId, 's1'); assert.deepEqual(restored.messages.map((m: any) => m.key), ['a1']); assert.equal(restored.messages[0].text, '在的')
  })

  it('tunnels uploads and cached GETs, keeps history media available offline, and returns clear offline codes', async () => {
    const env = await boot()
    const pc = await connectPc(env.wsBase)
    const uploadPromise = fetch(env.base + '/upload?name=a.txt&token=client-secret', { method: 'POST', headers: { Authorization: 'Bearer client-secret', 'content-type': 'text/plain' }, body: 'upload-body' })
    const req = await pcHttp(pc, 200, 'application/json', Buffer.from(JSON.stringify({ id: 'att1', name: 'a.txt' })))
    assert.equal(req.start.path, '/upload?name=a.txt'); assert.equal(req.start.method, 'POST'); assert.equal(req.start.contentType, 'text/plain'); assert.equal(req.received.toString(), 'upload-body')
    const upload = await uploadPromise
    assert.equal(upload.status, 200); assert.deepEqual(await upload.json(), { id: 'att1', name: 'a.txt' })

    const attachmentPromise = fetch(env.base + '/attachment/att1', { headers: { Authorization: 'Bearer client-secret' } })
    const got = await pcHttp(pc, 200, 'image/png', PNG)
    assert.equal(got.start.path, '/attachment/att1'); assert.equal(got.start.method, 'GET')
    const attachment = await attachmentPromise
    assert.equal(attachment.status, 200); assert.equal(attachment.headers.get('content-type'), 'image/png'); assert.deepEqual(Buffer.from(await attachment.arrayBuffer()), PNG)

    const audioPromise = fetch(env.base + '/audio/7.wav?token=client-secret')
    const audioReq = await pcHttp(pc, 200, 'audio/wav', Buffer.from('RIFFwav'))
    assert.equal(audioReq.start.path, '/audio/7.wav')
    assert.equal((await audioPromise).status, 200)

    await closeSocket(pc.ws)
    const cached = await fetch(env.base + '/attachment/att1', { headers: { Authorization: 'Bearer client-secret' } })
    assert.equal(cached.status, 200); assert.equal(cached.headers.get('content-type'), 'image/png'); assert.deepEqual(Buffer.from(await cached.arrayBuffer()), PNG)
    const cachedAudio = await fetch(env.base + '/audio/7.wav?token=client-secret')
    assert.equal(cachedAudio.status, 200); assert.equal(await cachedAudio.text(), 'RIFFwav')
    assert.equal((await fetch(env.base + '/attachment/missing', { headers: { Authorization: 'Bearer client-secret' } })).status, 404)
    const offlineUpload = await fetch(env.base + '/upload?name=b.txt', { method: 'POST', headers: { Authorization: 'Bearer client-secret', 'content-type': 'text/plain' }, body: 'x' })
    assert.equal(offlineUpload.status, 503); assert.equal((await offlineUpload.json()).ok, false)
  })

  it('serves presets, applies server avatar updates, broadcasts them, syncs with PC, and queues offline updates', async () => {
    const env = await boot()
    const app = await dial(env.wsBase + '/ws', 'client-secret')
    await app.inbox.next((m) => m.type === 'hello')
    const pc = await connectPc(env.wsBase)
    pc.ws.send(JSON.stringify({ type: 'avatar-state', meta: { kind: 'preset', id: 'point', version: 5 }, mime: 'image/gif', dataBase64: GIF.toString('base64') }))
    const initialChanged = await app.inbox.next((m) => m.type === 'avatar-changed')
    assert.equal(initialChanged.version, 5); assert.equal(initialChanged.id, 'point')

    const changedPreset = app.inbox.next((m) => m.type === 'avatar-changed' && m.kind === 'preset' && m.id === 'heart')
    const presetResponse = await fetch(env.base + '/avatar', { method: 'POST', headers: { Authorization: 'Bearer client-secret', 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'preset', id: 'heart' }) })
    assert.equal(presetResponse.status, 200)
    const preset = await presetResponse.json() as any
    assert.equal(preset.kind, 'preset'); assert.equal(preset.id, 'heart'); assert.equal(preset.version, 6); assert.equal(preset.pcOnline, true)
    assert.equal((await changedPreset).version, 6)
    const setPreset = await pc.inbox.next((m) => m.type === 'avatar-set')
    assert.equal(setPreset.kind, 'preset'); assert.equal(setPreset.id, 'heart'); assert.equal(setPreset.version, 6)
    const img = await fetch(env.base + '/avatar/image', { headers: { Authorization: 'Bearer client-secret' } })
    assert.equal(img.status, 200); assert.equal(img.headers.get('content-type'), 'image/gif'); assert.deepEqual(Buffer.from(await img.arrayBuffer()), GIF)
    assert.deepEqual(Buffer.from(await (await fetch(env.base + '/avatar/image?id=smile', { headers: { Authorization: 'Bearer client-secret' } })).arrayBuffer()), GIF)
    const presetAlias = await fetch(env.base + '/avatar/image?preset=cheer', { headers: { Authorization: 'Bearer client-secret' } })
    assert.equal(presetAlias.status, 200); assert.equal(presetAlias.headers.get('content-type'), 'image/gif'); assert.deepEqual(Buffer.from(await presetAlias.arrayBuffer()), GIF)
    const meta = await (await fetch(env.base + '/avatar', { headers: { Authorization: 'Bearer client-secret' } })).json() as any
    assert.equal(meta.kind, 'preset'); assert.equal(meta.id, 'heart'); assert.equal(meta.version, 6); assert.equal(meta.pcOnline, true)
    pc.ws.send(JSON.stringify({ type: 'avatar-state', meta: { kind: 'preset', id: 'heart', version: 6 }, mime: 'image/gif', dataBase64: GIF.toString('base64'), ackVersion: 6 }))
    await app.inbox.next((m) => m.type === 'avatar-changed' && m.version === 6)

    const changedCustom = app.inbox.next((m) => m.type === 'avatar-changed' && m.kind === 'custom')
    const customResponse = await fetch(env.base + '/avatar', { method: 'POST', headers: { Authorization: 'Bearer client-secret', 'content-type': 'image/png' }, body: PNG })
    assert.equal(customResponse.status, 200)
    const custom = await customResponse.json() as any
    assert.equal(custom.kind, 'custom'); assert.equal(custom.version, 7)
    await changedCustom
    const setCustom = await pc.inbox.next((m) => m.type === 'avatar-set' && m.kind === 'custom')
    assert.deepEqual(Buffer.from(setCustom.dataBase64, 'base64'), PNG)
    const customImg = await fetch(env.base + '/avatar/image', { headers: { Authorization: 'Bearer client-secret' } })
    assert.equal(customImg.headers.get('content-type'), 'image/png'); assert.deepEqual(Buffer.from(await customImg.arrayBuffer()), PNG)
    assert.equal((await fetch(env.base + '/avatar', { method: 'POST', headers: { Authorization: 'Bearer client-secret', 'content-type': 'image/png' }, body: Buffer.from('not an image') })).status, 400)
    assert.equal((await fetch(env.base + '/avatar', { method: 'POST', headers: { Authorization: 'Bearer client-secret', 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'preset', id: '../x' }) })).status, 400)

    const pcOffline = app.inbox.next((m) => m.type === 'bridge-status' && m.pcOnline === false)
    await closeSocket(pc.ws)
    await pcOffline
    const changedOffline = app.inbox.next((m) => m.type === 'avatar-changed' && m.kind === 'preset' && m.id === 'smile')
    const offline = await fetch(env.base + '/avatar', { method: 'POST', headers: { Authorization: 'Bearer client-secret', 'content-type': 'application/json' }, body: JSON.stringify({ kind: 'preset', id: 'smile' }) })
    assert.equal(offline.status, 200)
    const offlineBody = await offline.json() as any
    assert.equal(offlineBody.pcOnline, false); assert.equal(offlineBody.version, 8)
    await changedOffline
    const offlineImg = await fetch(env.base + '/avatar/image', { headers: { Authorization: 'Bearer client-secret' } })
    assert.equal(offlineImg.status, 200); assert.deepEqual(Buffer.from(await offlineImg.arrayBuffer()), GIF)

    const pc2 = await connectPc(env.wsBase)
    const pendingSet = await pc2.inbox.next((m) => m.type === 'avatar-set')
    assert.equal(pendingSet.kind, 'preset'); assert.equal(pendingSet.id, 'smile'); assert.equal(pendingSet.version, 8)
  })

  it('forwards ball-style patches while PC is online and reports offline or bad requests clearly', async () => {
    const env = await boot()
    const post = (body: string, token?: string) => fetch(env.base + '/ball-style', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token === undefined ? {} : { Authorization: 'Bearer ' + token }) },
      body,
    })
    assert.equal((await post('{"palette":"ocean"}')).status, 401)
    const offline = await post('{"palette":"ocean","panelOpacity":0.9,"fontScale":1.1,"ignored":true}', 'client-secret')
    assert.equal(offline.status, 200)
    assert.deepEqual(await offline.json(), { ok: false, pcOnline: false, error: 'pc-offline' })
    assert.equal((await post('{not-json', 'client-secret')).status, 400)
    assert.equal((await post('[]', 'client-secret')).status, 400)
    assert.equal((await post('{"palette":"' + 'x'.repeat(17 * 1024) + '"}', 'client-secret')).status, 413)

    const pc = await connectPc(env.wsBase)
    const delivered = pc.inbox.next((m) => m.type === 'ball-style-set')
    const online = await post('{"palette":"ocean","panelOpacity":0.9,"fontScale":1.1,"ignored":true}', 'client-secret')
    assert.equal(online.status, 200)
    assert.deepEqual(await online.json(), { ok: true, pcOnline: true })
    const set = await delivered
    assert.deepEqual(set.patch, { palette: 'ocean', panelOpacity: 0.9, fontScale: 1.1 })
  })
})
