import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import WebSocket from 'ws'
import { MobileAudioOutbox } from '../src/mobile-audio.ts'
import { MobileGateway, readMobileSettings, writeMobileSettings } from '../src/mobile.ts'

const roots: string[] = []
const gateways: MobileGateway[] = []
const outboxes: MobileAudioOutbox[] = []
const sockets: WebSocket[] = []

after(async () => {
  for (const socket of sockets) socket.terminate()
  await Promise.all(gateways.map((gateway) => gateway.stop()))
  for (const outbox of outboxes) outbox.stop()
  for (const root of roots) rmSync(root, { recursive: true, force: true })
})

async function bootGateway() {
  const root = mkdtempSync(join(tmpdir(), 'orb-mobile-drop-'))
  roots.push(root)
  writeMobileSettings(root, { enabled: true, host: '127.0.0.1', port: 0, token: 'drop-test-token' })
  const audio = new MobileAudioOutbox(join(root, 'outbox'))
  audio.start()
  outboxes.push(audio)
  const gateway = new MobileGateway({
    name: () => '阿岚',
    snapshot: () => ({ sessionId: 'session-one', running: false, messages: [] }),
    prompt: async () => {},
    stop: async () => {},
    readAttachment: () => undefined,
  }, audio)
  gateways.push(gateway)
  const endpoint = await gateway.start(readMobileSettings(root))
  assert(endpoint)
  const socket = new WebSocket(`ws://127.0.0.1:${endpoint.port}/ws`, {
    headers: { authorization: 'Bearer drop-test-token' },
  })
  sockets.push(socket)
  const frames: Record<string, unknown>[] = []
  socket.on('message', (data: Buffer) => { frames.push(JSON.parse(data.toString()) as Record<string, unknown>) })
  await once(socket, 'open', { signal: AbortSignal.timeout(2500) })
  const deadline = Date.now() + 2000
  while (!frames.some((frame) => frame.type === 'hello')) {
    if (Date.now() > deadline) throw new Error('timed out waiting for hello')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  const settle = (ms = 150) => new Promise((resolve) => setTimeout(resolve, ms))
  return { gateway, frames, settle }
}

describe('mobile block-drop hygiene', () => {
  it('forwards only user block-drop (or legacy kindless drop) and keeps wire keys clean', async () => {
    const { gateway, frames, settle } = await bootGateway()
    gateway.publish({ type: 'block', kind: 'user', key: 'u1', text: 'hi', running: false })
    gateway.publish({ type: 'block-drop', key: 'u1', kind: 'user' })
    gateway.publish({ type: 'block-drop', key: 'u-legacy' })

    gateway.publish({ type: 'block', kind: 'assistant', key: 'b:1:2:0', text: 'streaming', running: true })
    gateway.publish({ type: 'block-drop', key: 'b:1:2:0', kind: 'assistant' })
    gateway.publish({ type: 'block-drop', key: 'tool:drop-1', kind: 'tool' })
    gateway.publish({ type: 'block-drop', key: 'r:1:0:0', kind: 'reasoning' })

    await settle(200)
    const drops = frames.filter((frame) => frame.type === 'block-drop')
    assert.deepEqual(drops.map((frame) => frame.key), ['u1', 'u-legacy'])
    for (const drop of drops) assert.deepEqual(Object.keys(drop).sort(), ['key', 'type'])
  })
})
