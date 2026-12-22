import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import WebSocket from 'ws'
import { MobileAudioOutbox } from '../src/mobile-audio.ts'
import {
  MobileGateway,
  readMobileSettings,
  writeMobileSettings,
  type MobileAttachment,
  type MobileSnapshot,
} from '../src/mobile.ts'

const roots: string[] = []
const gateways: MobileGateway[] = []
const outboxes: MobileAudioOutbox[] = []

after(async () => {
  await Promise.all(gateways.map((gateway) => gateway.stop()))
  for (const outbox of outboxes) outbox.stop()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

async function nextJson(socket: WebSocket): Promise<Record<string, unknown>> {
  const [data] = await once(socket, 'message', { signal: AbortSignal.timeout(2500) }) as [Buffer]
  return JSON.parse(data.toString()) as Record<string, unknown>
}

const PHOTO_ID = `sha256:${'a'.repeat(64)}`

async function boot(options: { interject?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orb-mobile-'))
  roots.push(root)
  const settings = { enabled: true, host: '127.0.0.1', port: 0, token: 'phone-test-token' }
  writeMobileSettings(root, settings)
  const prompts: string[] = []
  const attachments: MobileAttachment[][] = []
  const interjects: { text: string; attachments: MobileAttachment[] }[] = []
  let stops = 0
  let snapshotCalls = 0
  let snapshot: MobileSnapshot = {
    sessionId: 'session-one',
    running: false,
    messages: [{ key: 'user:old', kind: 'user', text: '之前的话', running: false }],
  }
  const audio = new MobileAudioOutbox(join(root, 'outbox'))
  audio.start()
  outboxes.push(audio)
  const callbacks = {
    name: () => '阿岚',
    snapshot: () => {
      snapshotCalls += 1
      return snapshot
    },
    prompt: async (text: string, sent: readonly MobileAttachment[]) => {
      prompts.push(text)
      attachments.push([...sent])
      snapshot = { ...snapshot, messages: [...snapshot.messages, { key: `user:${text}`, kind: 'user', text, running: false }] }
    },
    stop: async () => { stops++ },
    readAttachment: (attachmentId: string) => attachmentId === PHOTO_ID
      ? { mediaType: 'image/jpeg', data: Buffer.from([0xff, 0xd8, 0xff]) }
      : undefined,
    ...(options.interject === false ? {} : {
      interject: async (text: string, sent: readonly MobileAttachment[]) => {
        interjects.push({ text, attachments: [...sent] })
        snapshot = { ...snapshot, messages: [...snapshot.messages, { key: `user:${text}`, kind: 'user', text, running: false }] }
      },
    }),
  }
  const gateway = new MobileGateway(callbacks, audio)
  gateways.push(gateway)
  const endpoint = await gateway.start(readMobileSettings(root))
  assert(endpoint)
  const url = `ws://127.0.0.1:${endpoint.port}/ws`
  return {
    root, gateway, audio, endpoint, prompts, url,
    getStops: () => stops,
    getAttachments: () => attachments,
    getInterjects: () => interjects,
    getSnapshotCalls: () => snapshotCalls,
    setSnapshot: (next: MobileSnapshot) => { snapshot = next },
  }
}

/** Let any coalesced frames arrive (or prove that none did). */
function settle(ms = 60): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe('mobile gateway', () => {
  it('creates a token only for an explicitly enabled gateway and fails closed on broken JSON', () => {
    const root = mkdtempSync(join(tmpdir(), 'orb-mobile-settings-'))
    roots.push(root)
    assert.equal(readMobileSettings(root).enabled, false)
    writeMobileSettings(root, { enabled: true, host: '127.0.0.1', port: 0, token: '' })
    const created = readMobileSettings(root)
    assert.equal(created.enabled, true)
    assert(created.token.length >= 40)
    assert.equal(readMobileSettings(root).token, created.token)
    writeFileSync(join(root, 'orb-mobile.json'), '{broken')
    assert.equal(readMobileSettings(root).enabled, false)
  })

  it('serves a minimal health response and rejects a bad token before upgrade', async () => {
    const { endpoint, url } = await boot()
    const health = await fetch(`http://127.0.0.1:${endpoint.port}/health`)
    assert.equal(health.status, 200)
    assert.deepEqual(await health.json(), { ok: true, protocol: 3 })
    const socket = new WebSocket(`${url}?token=wrong`)
    const [error] = await once(socket, 'error', { signal: AbortSignal.timeout(2500) }) as [Error]
    assert.match(error.message, /401/)
  })

  it('restores history, streams whole blocks, accepts prompts and stops a turn', async () => {
    const { gateway, url, prompts, getStops } = await boot()
    const socket = new WebSocket(url, { headers: { authorization: 'Bearer phone-test-token' } })
    const helloPromise = nextJson(socket)
    const hello = await helloPromise
    assert.equal(hello.type, 'hello')
    assert.equal(hello.name, '阿岚')
    assert.equal(hello.sessionId, 'session-one')
    assert.deepEqual(hello.messages, [{ key: 'user:old', kind: 'user', text: '之前的话', running: false }])

    const blockPromise = nextJson(socket)
    gateway.publish({ type: 'block', key: 'a:1', kind: 'assistant', text: '我在。', running: true, detail: { args: 'never-send-this' } })
    assert.deepEqual(await blockPromise, { type: 'block', key: 'a:1', kind: 'assistant', text: '我在。', running: true })

    const statusPromise = nextJson(socket)
    gateway.publish({ type: 'block', key: 'tool:1', kind: 'tool', text: 'pwsh', running: true, detail: { args: 'secret' } })
    gateway.publish({ type: 'status', text: '桌面端状态' })
    assert.deepEqual(await statusPromise, { type: 'status', text: '桌面端状态' })

    const acceptedPromise = nextJson(socket)
    socket.send(JSON.stringify({ type: 'prompt', text: '  从手机说  ', clientId: 'local-1' }))
    assert.deepEqual(await acceptedPromise, { type: 'accepted', clientId: 'local-1' })
    assert.deepEqual(prompts, ['从手机说'])

    const syncPromise = nextJson(socket)
    socket.send(JSON.stringify({ type: 'sync' }))
    const synced = await syncPromise
    assert.equal((synced.messages as unknown[]).length, 2)

    const pongPromise = nextJson(socket)
    socket.send(JSON.stringify({ type: 'stop' }))
    socket.send(JSON.stringify({ type: 'ping' }))
    assert.equal((await pongPromise).type, 'pong')
    assert.equal(getStops(), 1)

    const errorPromise = nextJson(socket)
    socket.send(JSON.stringify({ type: 'prompt', text: 'x'.repeat(8001) }))
    assert.equal((await errorPromise).type, 'error')
    assert.equal(prompts.length, 1)
    socket.close()
  })

  it('stores an upload, refuses a bad image, and retires the id only after acceptance', async () => {
    const { endpoint, url, getAttachments } = await boot()
    const socket = new WebSocket(url, { headers: { authorization: 'Bearer phone-test-token' } })
    await nextJson(socket)
    const uploadUrl = `http://127.0.0.1:${endpoint.port}/upload`
    const bytes = [0x50, 0x4b, 0x03, 0x04, 1, 2, 3]

    assert.equal((await fetch(`${uploadUrl}?name=x.txt`, { method: 'POST', body: 'x' })).status, 401)

    const stored = await fetch(`${uploadUrl}?name=${encodeURIComponent('周报.xlsx')}`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer phone-test-token',
        'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      },
      body: Uint8Array.from(bytes),
    })
    assert.equal(stored.status, 200)
    const receipt = await stored.json() as { id: string; kind: string; name: string; bytes: number }
    assert.equal(receipt.kind, 'file')
    assert.equal(receipt.name, '周报.xlsx')
    assert.equal(receipt.bytes, bytes.length)

    const heic = await fetch(`${uploadUrl}?name=IMG_0001.heic`, {
      method: 'POST',
      headers: { authorization: 'Bearer phone-test-token', 'content-type': 'image/heic' },
      body: Uint8Array.from([1, 2, 3]),
    })
    assert.equal(heic.status, 415)

    const accepted = nextJson(socket)
    socket.send(JSON.stringify({ type: 'prompt', text: '', attachments: [receipt.id] }))
    assert.deepEqual(await accepted, { type: 'accepted' })
    const sent = getAttachments()[0]
    assert.equal(sent.length, 1)
    assert.equal(sent[0].name, '周报.xlsx')
    assert.deepEqual([...sent[0].data], bytes)

    // A consumed id is gone: replaying it must not send the same bytes twice.
    const replay = nextJson(socket)
    socket.send(JSON.stringify({ type: 'prompt', text: '再发一次', attachments: [receipt.id] }))
    assert.equal((await replay).type, 'error')
    socket.close()
  })

  it('passes attachment metadata to the phone and serves the photo bytes by id', async () => {
    const { gateway, endpoint, url } = await boot()
    const socket = new WebSocket(url, { headers: { authorization: 'Bearer phone-test-token' } })
    await nextJson(socket)

    const blockPromise = nextJson(socket)
    gateway.publish({
      type: 'block', key: 'user:9', kind: 'user', text: '[图片] a.jpg', running: false,
      attachments: [
        { kind: 'image', attachmentId: PHOTO_ID, mediaType: 'image/jpeg', width: 10, height: 20, name: 'a.jpg', bytes: 3 },
        { kind: 'bogus', attachmentId: 'nope' },
      ],
    })
    const event = await blockPromise
    assert.deepEqual(event.attachments, [
      { kind: 'image', attachmentId: PHOTO_ID, mediaType: 'image/jpeg', width: 10, height: 20, name: 'a.jpg', bytes: 3 },
    ])

    const base = `http://127.0.0.1:${endpoint.port}`
    assert.equal((await fetch(`${base}/attachment/${encodeURIComponent(PHOTO_ID)}`)).status, 401)
    const photo = await fetch(`${base}/attachment/${encodeURIComponent(PHOTO_ID)}`, {
      headers: { authorization: 'Bearer phone-test-token' },
    })
    assert.equal(photo.status, 200)
    assert.equal(photo.headers.get('content-type'), 'image/jpeg')
    assert.deepEqual([...Buffer.from(await photo.arrayBuffer())], [0xff, 0xd8, 0xff])
    const missing = await fetch(`${base}/attachment/${encodeURIComponent(`sha256:${'b'.repeat(64)}`)}`, {
      headers: { authorization: 'Bearer phone-test-token' },
    })
    assert.equal(missing.status, 404)
    socket.close()
  })

  it('publishes audio metadata and serves WAV only with the pairing token', async () => {
    const { gateway, audio, endpoint, url } = await boot()
    const socket = new WebSocket(url, { headers: { authorization: 'Bearer phone-test-token' } })
    await nextJson(socket)
    const clip = audio.write({ id: 'v1', text: '收到。', rate: 24000, frames: 2, pcm: Buffer.from([1, 0, 2, 0]).toString('base64') })
    assert(clip)
    const eventPromise = nextJson(socket)
    gateway.publishAudio(clip)
    const event = await eventPromise
    assert.equal(event.type, 'voice-audio')
    assert.equal(event.url, '/audio/1.wav')
    assert.equal(event.text, '收到。')

    const audioUrl = `http://127.0.0.1:${endpoint.port}${clip.url}`
    assert.equal((await fetch(audioUrl)).status, 401)
    const response = await fetch(audioUrl, { headers: { authorization: 'Bearer phone-test-token' } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'audio/wav')
    const bytes = Buffer.from(await response.arrayBuffer())
    assert.equal(bytes.toString('ascii', 0, 4), 'RIFF')
    assert.equal(bytes.length, clip.bytes)
    socket.close()
  })

  it('interjects with attachments as a distinct command and retires its uploads', async () => {
    const { endpoint, url, prompts, getAttachments, getInterjects } = await boot()
    const socket = new WebSocket(url, { headers: { authorization: 'Bearer phone-test-token' } })
    await nextJson(socket)
    const uploadUrl = `http://127.0.0.1:${endpoint.port}/upload?name=note.txt`
    const stored = await fetch(uploadUrl, {
      method: 'POST',
      headers: { authorization: 'Bearer phone-test-token', 'content-type': 'text/plain' },
      body: '打断用附件',
    })
    const receipt = await stored.json() as { id: string }
    const accepted = nextJson(socket)
    socket.send(JSON.stringify({ type: 'interject', text: '先看这个', attachments: [receipt.id], clientId: 'interject-1' }))
    assert.deepEqual(await accepted, { type: 'accepted', clientId: 'interject-1' })
    assert.equal(getInterjects().length, 1)
    assert.equal(getInterjects()[0].text, '先看这个')
    assert.equal(getInterjects()[0].attachments[0].name, 'note.txt')
    assert.equal(getInterjects()[0].attachments[0].data.toString('utf8'), '打断用附件')
    assert.equal(prompts.length, 0, 'interject never falls back to the normal prompt callback')
    assert.equal(getAttachments().length, 0)

    // The id was spent: resending it is refused, not silently sent without bytes.
    const replay = nextJson(socket)
    socket.send(JSON.stringify({ type: 'interject', text: '再来一次', attachments: [receipt.id] }))
    assert.equal((await replay).type, 'error')
    socket.close()
  })

  it('accepts attachment-only and length-limited interjects, and reports a host without interject', async () => {
    const { endpoint, url, getInterjects } = await boot()
    const socket = new WebSocket(url, { headers: { authorization: 'Bearer phone-test-token' } })
    await nextJson(socket)
    const stored = await fetch(`http://127.0.0.1:${endpoint.port}/upload?name=a.png`, {
      method: 'POST',
      headers: { authorization: 'Bearer phone-test-token', 'content-type': 'image/png' },
      body: Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 1]),
    })
    const receipt = await stored.json() as { id: string }
    const accepted = nextJson(socket)
    socket.send(JSON.stringify({ type: 'interject', text: '', attachments: [receipt.id] }))
    assert.deepEqual(await accepted, { type: 'accepted' })
    assert.equal(getInterjects()[0].attachments[0].kind, 'image')

    const tooLong = nextJson(socket)
    socket.send(JSON.stringify({ type: 'interject', text: 'x'.repeat(8001) }))
    const longError = await tooLong
    assert.equal(longError.type, 'error')
    assert.match(String(longError.message), /8000/)
    const empty = nextJson(socket)
    socket.send(JSON.stringify({ type: 'interject', text: '   ' }))
    assert.equal((await empty).type, 'error')
    socket.close()

    const legacy = await boot({ interject: false })
    const legacySocket = new WebSocket(legacy.url, { headers: { authorization: 'Bearer phone-test-token' } })
    await nextJson(legacySocket)
    const refused = nextJson(legacySocket)
    legacySocket.send(JSON.stringify({ type: 'interject', text: '打断' }))
    const error = await refused
    assert.equal(error.type, 'error')
    assert.match(String(error.message), /不支持打断插入/)
    assert.equal(legacy.getInterjects().length, 0)
    legacySocket.close()
  })

  it('answers ping immediately and coalesces the immediate sync into the hello snapshot', async () => {
    const { gateway, url, getSnapshotCalls, setSnapshot } = await boot()
    const socket = new WebSocket(url, { headers: { authorization: 'Bearer phone-test-token' } })
    const hello = await nextJson(socket)
    assert.equal(hello.type, 'hello')
    assert.equal(getSnapshotCalls(), 1)

    // The app sends sync on open. Right after the connect hello that is the same state.
    socket.send(JSON.stringify({ type: 'sync' }))
    socket.send(JSON.stringify({ type: 'sync' }))
    await settle(80)
    assert.equal(getSnapshotCalls(), 1, 'the duplicate syncs must not rebuild the snapshot')

    const pongPromise = nextJson(socket)
    socket.send(JSON.stringify({ type: 'ping' }))
    const pong = await pongPromise
    assert.equal(pong.type, 'pong')
    assert.equal(typeof pong.at, 'number')
    assert.equal(getSnapshotCalls(), 1, 'ping never builds a snapshot')

    // Once state moves on, sync must answer with the fresh snapshot even inside the window.
    setSnapshot({ sessionId: 'session-two', running: false, messages: [] })
    const eventPromise = nextJson(socket)
    gateway.publish({ type: 'session', sessionId: 'session-two' })
    assert.equal((await eventPromise).type, 'session')

    const freshPromise = nextJson(socket)
    socket.send(JSON.stringify({ type: 'sync' }))
    const fresh = await freshPromise
    assert.equal(fresh.type, 'hello')
    assert.equal(fresh.sessionId, 'session-two')
    assert.equal(fresh.protocol, 3)
    assert.equal(getSnapshotCalls(), 2)

    // Once the cache window expires an unchanged snapshot is rebuilt (still correct).
    setSnapshot({ sessionId: 'session-three', running: false, messages: [] })
    await settle(1050)
    const laterPromise = nextJson(socket)
    socket.send(JSON.stringify({ type: 'sync' }))
    const later = await laterPromise
    assert.equal(later.sessionId, 'session-three')
    assert.equal(getSnapshotCalls(), 3)
    socket.close()
  })
})
