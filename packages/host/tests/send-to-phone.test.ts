/**
 * `send_to_phone` 的宿主干路：读文件、卡上限、进附件库、发一条带附件的 assistant 块。
 *
 * 断言看的是手机真正会收到的两样东西——`hello` 快照里的消息形状，和 `GET /attachment/<id>`
 * 的字节。用真网关而不是直接读内部 Map，是因为「重连之后卡片还在」正是这次要保的东西。
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { once } from 'node:events'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { OrbRuntime, type OrbContext } from '../src/orb.ts'
import { ProfileStore } from '../src/preferences.ts'
import { MOBILE_MAX_UPLOAD_BYTES, writeMobileSettings } from '../src/mobile.ts'

const home = mkdtempSync(join(tmpdir(), 'orb-phone-'))
// 附件库和助手目录都按 DSH_HOME 落盘；本文件不跟别的用例共用 home（各跑各的文件）。
process.env.DSH_HOME = home

const runtimes: OrbRuntime[] = []
const roots: string[] = []
const objectsRoot = dshHomePath('attachments', 'v1', 'objects')
/** 文件桶：`saveFile` 真正落盘的地方，和图片桶是两个目录——宿主两处都得找。 */
const fileObjectsRoot = dshHomePath('attachments', 'v1', 'file-objects')

after(() => {
  for (const runtime of runtimes) {
    runtime.stopMobile()
    runtime.halt()
  }
  for (const root of roots) rmSync(root, { recursive: true, force: true })
  rmSync(home, { recursive: true, force: true })
})

/** 官方附件库最小替身：内容寻址落盘，`readAttachment` 按同一个 id 就能读回来。 */
function fakeAttachmentStore() {
  const save = (root: string, data: Buffer): string => {
    const hex = createHash('sha256').update(data).digest('hex')
    const path = join(root, hex.slice(0, 2), hex)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
    return `sha256:${hex}`
  }
  return {
    async saveImage(input: { data: Uint8Array; mediaType: string; name?: string }) {
      const data = Buffer.from(input.data)
      return {
        attachmentId: save(objectsRoot, data),
        mediaType: input.mediaType,
        bytes: data.length,
        width: 4,
        height: 3,
        ...(input.name === undefined ? {} : { name: input.name }),
      }
    },
    async saveFile(input: { data: Uint8Array; name?: string }) {
      const data = Buffer.from(input.data)
      return { attachmentId: save(fileObjectsRoot, data), name: input.name ?? 'file', bytes: data.length }
    },
  }
}

async function boot() {
  const profile = mkdtempSync(join(home, 'profile-'))
  roots.push(profile)
  const workspace = mkdtempSync(join(home, 'workspace-'))
  roots.push(workspace)
  writeFileSync(join(profile, 'orb-workspace.json'), JSON.stringify({ path: workspace }))
  const store = new ProfileStore(profile)
  const attachments = fakeAttachmentStore()
  const ctx = {
    webServer: { port: 9, register: () => () => {} },
    connection: { authenticatedUrl: (base: string) => base },
    workspaceController: { async create() { return { workspace: { workspaceId: 'ws-orb' } } } },
    sessionController: {
      async create() { return { sessionId: 'session-one' } },
      async resolveAgent() { return { agent: {} } },
      async prompt() { return { accepted: true as const } },
      async list() { return { items: [] } },
      async selectModel() { return undefined },
      async cancel() { return undefined },
      modelCatalog: () => ({ groups: [] }),
    },
    sessions: { get: () => undefined },
    effect() {},
    get(name: string) {
      return name === 'attachments' ? attachments : undefined
    },
    provide() {},
    on() { return () => {} },
  }
  const runtime = new OrbRuntime(ctx as unknown as OrbContext, store, { startMonitor: () => undefined })
  runtimes.push(runtime)
  return { runtime, workspace, profile }
}

async function nextJson(socket: WebSocket): Promise<Record<string, unknown>> {
  const [data] = await once(socket, 'message', { signal: AbortSignal.timeout(2500) }) as [Buffer]
  return JSON.parse(data.toString()) as Record<string, unknown>
}

/**
 * 起真网关。端口写死 0 会让宿主挑一个随机端口，而 `startMobile()` 不把它交回来，
 * 所以这里自己扫几个空闲端口；被占就换一个，别让用例跟着机器状态红。
 */
async function startPhone(runtime: OrbRuntime, profile: string): Promise<number> {
  let lastError: unknown
  for (let port = 17411; port <= 17420; port += 1) {
    writeMobileSettings(profile, { enabled: true, host: '127.0.0.1', port, token: 'phone-test-token' })
    try {
      await runtime.startMobile()
      return port
    } catch (error) {
      lastError = error
    }
  }
  throw new Error(`no free phone port: ${String(lastError)}`)
}

async function connectPhone(port: number): Promise<{ socket: WebSocket; hello: Record<string, unknown> }> {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
    headers: { authorization: 'Bearer phone-test-token' },
  })
  const hello = await nextJson(socket)
  assert.equal(hello.type, 'hello')
  return { socket, hello }
}

async function closePhone(socket: WebSocket): Promise<void> {
  if (socket.readyState === WebSocket.CLOSED) return
  const closed = once(socket, 'close')
  socket.close()
  await closed
}

/** The assistant message one snapshot carries for a sent file. */
function sentMessage(messages: unknown): Record<string, unknown> {
  assert.ok(Array.isArray(messages))
  const found = (messages as Record<string, unknown>[])
    .find((item) => item.kind === 'assistant' && Array.isArray(item.attachments))
  assert.ok(found, 'the snapshot kept the assistant attachment block')
  return found
}

/** 一条 assistant 消息里唯一的附件，顺手断言它带的都是手机画卡片要的字段。 */
function onlyAttachment(message: Record<string, unknown> | undefined): Record<string, unknown> {
  assert.ok(message, 'the assistant block is in the transcript')
  const list = message.attachments as Record<string, unknown>[]
  assert.equal(list.length, 1)
  return list[0] as Record<string, unknown>
}

/** 一份带真 PNG 文件头的字节：`readAttachment` 是按头选 content-type 的。 */
function pngBytes(padding: number): Buffer {
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(padding, 0x2a)])
}

describe('send_to_phone', () => {
  it('refuses a path that does not exist, and a directory, without throwing', async () => {
    const { runtime, workspace } = await boot()
    const missing = await runtime.sendToPhone({ path: join(workspace, 'nope.pdf') })
    assert.equal(missing.ok, false)
    assert.match(String(missing.error), /找不到这个文件/)
    assert.equal(missing.sent, undefined)

    const dir = await runtime.sendToPhone({ path: workspace })
    assert.equal(dir.ok, false)
    assert.match(String(dir.error), /是个目录/)
  })

  it('refuses a file past the phone size ceiling instead of truncating it', async () => {
    const { runtime, workspace } = await boot()
    const big = join(workspace, 'big.zip')
    writeFileSync(big, Buffer.alloc(MOBILE_MAX_UPLOAD_BYTES + 1, 0x30))
    const result = await runtime.sendToPhone({ path: big })
    assert.equal(result.ok, false)
    assert.match(String(result.error), /文件太大/)
  })

  it('sends a picture live, with its attachment, and serves the bytes back', async () => {
    const { runtime, workspace, profile } = await boot()
    const photo = join(workspace, '截图.png')
    const bytes = pngBytes(64)
    writeFileSync(photo, bytes)

    const port = await startPhone(runtime, profile)
    const { socket } = await connectPhone(port)

    const live = nextJson(socket)
    assert.deepEqual(await runtime.sendToPhone({ path: photo, caption: '这是截图' }), { ok: true, sent: true })
    const event = await live
    assert.equal(event.type, 'block')
    assert.equal(event.kind, 'assistant')
    assert.equal(event.text, '这是截图')
    const attachment = onlyAttachment(event)
    assert.equal(attachment.kind, 'image')
    assert.equal(attachment.mediaType, 'image/png')
    assert.equal(attachment.width, 4)
    assert.equal(attachment.height, 3)
    assert.equal(attachment.name, '截图.png')

    const response = await fetch(
      `http://127.0.0.1:${port}/attachment/${encodeURIComponent(String(attachment.attachmentId))}`,
      { headers: { authorization: 'Bearer phone-test-token' } },
    )
    assert.equal(response.status, 200)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes)
    await closePhone(socket)
  })

  it('keeps the picture in the snapshot when no phone is connected at send time', async () => {
    const { runtime, workspace, profile } = await boot()
    const photo = join(workspace, 'late.png')
    writeFileSync(photo, pngBytes(8))
    // 手机不在线：这一次也必须算成功，并从快照里补看。
    assert.deepEqual(await runtime.sendToPhone({ path: photo }), { ok: true, sent: true })

    const port = await startPhone(runtime, profile)
    const { socket, hello } = await connectPhone(port)
    // `hello` 就是重连时手机拿到的整段历史：这一条必须还在，而且仍然带附件。
    const sent = sentMessage(hello.messages)
    const attachment = onlyAttachment(sent)
    assert.equal(attachment.kind, 'image')
    assert.equal(attachment.name, 'late.png')
    // 没有 caption 时文本只是标签，手机画卡片时会把它藏掉，但块本身必须非空。
    assert.match(String(sent.text), /^\[图片\] late\.png$/)
    await closePhone(socket)
  })

  it('sends a document as a file, resolving a relative path inside her workspace', async () => {
    const { runtime, workspace, profile } = await boot()
    mkdirSync(join(workspace, 'inbox'), { recursive: true })
    const body = Buffer.from('%PDF-1.7 not really a report')
    writeFileSync(join(workspace, 'inbox', '报表.xlsx'), body)
    assert.deepEqual(
      await runtime.sendToPhone({ path: 'inbox/报表.xlsx', caption: '这是报表' }),
      { ok: true, sent: true },
    )
    const hex = createHash('sha256').update(body).digest('hex')
    // 真实附件库把文件放 `file-objects/`、图片放 `objects/`；替身必须照这个形状落盘，
    // 否则「按 id 读回来」这一步的回归在这里永远是绿的（2026-12-06 真机 404 就这么漏的）。
    assert.ok(existsSync(join(fileObjectsRoot, hex.slice(0, 2), hex)), 'the bytes live in the file bucket')

    const port = await startPhone(runtime, profile)
    const { socket, hello } = await connectPhone(port)
    const sent = sentMessage(hello.messages)
    assert.equal(sent.text, '这是报表')
    const attachment = onlyAttachment(sent)
    assert.equal(attachment.kind, 'file')
    assert.equal(attachment.name, '报表.xlsx')
    assert.equal(attachment.bytes, body.length)

    // 手机上点开卡片走的就是这一条：只查 `objects/` 的老实现在这里 404。
    const response = await fetch(
      `http://127.0.0.1:${port}/attachment/${encodeURIComponent(String(attachment.attachmentId))}`,
      { headers: { authorization: 'Bearer phone-test-token' } },
    )
    assert.equal(response.status, 200)
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), body)
    await closePhone(socket)
  })
})
