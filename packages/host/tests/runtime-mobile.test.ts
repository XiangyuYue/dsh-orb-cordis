import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createConnection, type Socket } from 'node:net'
import { once } from 'node:events'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import WebSocket from 'ws'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { OrbRuntime, type OrbContext } from '../src/orb.ts'
import { ProfileStore } from '../src/preferences.ts'
import { writeMobileSettings } from '../src/mobile.ts'
import type { VoiceLink } from '../src/voice.ts'

const home = mkdtempSync(join(tmpdir(), 'orb-runtime-mobile-'))
process.env.DSH_HOME = home
mkdirSync(join(home, 'profile'), { recursive: true })
const runtimes: OrbRuntime[] = []
const roots: string[] = []

after(() => {
  for (const runtime of runtimes) {
    runtime.stopMobile()
    runtime.halt()
  }
  rmSync(home, { recursive: true, force: true })
})

interface EventRow {
  type: string
  seq: number
  data: unknown
}

interface PromptCall {
  sessionId?: string
  mode?: string
  content?: { type?: string; text?: string; mediaType?: string; data?: string; name?: string }[]
}

interface Harness {
  runtime: OrbRuntime
  store: ProfileStore
  profile: string
  workspace: string
  calls: { prompt: PromptCall[]; cancel: { sessionId?: string }[]; create: { sessionId?: string }[] }
  inject: (sessionId: string, row: EventRow) => void
  holdCancel: () => void
  releaseCancel: () => void
  failCancel: (error: Error) => void
  failPrompt: (error: Error) => void
}

/** Content-addressed attachment store stand-in: images in objects/, files in file-objects/. */
function fakeAttachmentStore() {
  const save = (root: string, data: Buffer): string => {
    const hex = createHash('sha256').update(data).digest('hex')
    const path = join(root, hex.slice(0, 2), hex)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
    return 'sha256:' + hex
  }
  return {
    async saveImage(input: { data: Uint8Array; mediaType: string; name?: string }) {
      const data = Buffer.from(input.data)
      return {
        attachmentId: save(join(dshHomePath('attachments', 'v1', 'objects')), data),
        mediaType: input.mediaType,
        bytes: data.length,
        width: 4,
        height: 3,
        ...(input.name === undefined ? {} : { name: input.name }),
      }
    },
    async saveFile(input: { data: Uint8Array; name?: string }) {
      const data = Buffer.from(input.data)
      return {
        attachmentId: save(join(dshHomePath('attachments', 'v1', 'file-objects')), data),
        name: input.name ?? 'file',
        bytes: data.length,
      }
    },
  }
}

/** A stand-in for the microphone child process: records every frame the voice controller sends. */
function fakeVoiceChild() {
  const sent: Record<string, unknown>[] = []
  let message: ((value: unknown) => void) | undefined
  const link: VoiceLink = {
    send(value) { sent.push(value as Record<string, unknown>) },
    close() {},
    onMessage(handler) { message = handler },
    onExit() {},
  }
  return {
    sent,
    link,
    emit(value: unknown) { message?.(value) },
    speaks() { return sent.filter((item) => item.type === 'speak') },
    listens() { return sent.filter((item) => item.type === 'listen') },
  }
}

function boot(options: {
  voiceLink?: () => VoiceLink
  voicePresence?: () => { wake: boolean; asr: boolean; tts: boolean }
} = {}): Harness {
  const profile = mkdtempSync(join(home, 'profile-'))
  roots.push(profile)
  const workspace = mkdtempSync(join(home, 'workspace-'))
  roots.push(workspace)
  writeFileSync(join(profile, 'orb-workspace.json'), JSON.stringify({ path: workspace }))
  const store = new ProfileStore(profile)
  const calls: Harness['calls'] = { prompt: [], cancel: [], create: [] }
  const sessions = new Map<string, { events: EventRow[]; header: { cwd: string; agentPreset: string } }>()
  let created = 0
  let cancelGate: Promise<void> | undefined
  let releaseCancel = () => {}
  let cancelError: Error | undefined
  let promptError: Error | undefined
  const attachments = fakeAttachmentStore()
  const ctx = {
    webServer: { port: 9, register: () => () => {} },
    connection: { authenticatedUrl: (base: string) => base + '/?token=secret', admit: () => ({ peer: {} }) },
    workspaceController: { async create() { return { workspace: { workspaceId: 'ws-orb' } } } },
    sessionController: {
      async create() {
        created += 1
        const sessionId = 'session-' + String(created)
        calls.create.push({ sessionId })
        sessions.set(sessionId, { events: [], header: { cwd: workspace, agentPreset: 'computer-use' } })
        return { sessionId }
      },
      async resolveAgent(sessionId: string) {
        if (!sessions.has(sessionId)) sessions.set(sessionId, { events: [], header: { cwd: workspace, agentPreset: 'computer-use' } })
        return { agent: { session: { id: sessionId } } }
      },
      async prompt(request: PromptCall) {
        calls.prompt.push(request)
        if (promptError !== undefined) throw promptError
        return { accepted: true as const }
      },
      async list() { return { items: [] } },
      async selectModel() { return undefined },
      async cancel(request: { sessionId?: string }) {
        calls.cancel.push(request)
        if (cancelGate !== undefined) await cancelGate
        if (cancelError !== undefined) throw cancelError
      },
    },
    modelController: {
      catalog: async () => ({
        groups: [{ id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-v4', name: 'V4' }] }],
      }),
    },
    sessions: {
      get(id: string) {
        const row = sessions.get(id)
        if (!row) return undefined
        return { snapshotEvents: () => row.events, header: row.header }
      },
    },
    agentDefaultModel: {
      currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-v4' }),
      async saveSelection() {},
    },
    effect() {},
    get(name: string) {
      return name === 'attachments' ? attachments : undefined
    },
    provide() {},
    on() { return () => {} },
  }
  const runtime = new OrbRuntime(ctx as unknown as OrbContext, store, {
    startMonitor: () => undefined,
    ...(options.voiceLink === undefined ? {} : { voiceLink: options.voiceLink }),
    ...(options.voicePresence === undefined ? {} : { voicePresence: options.voicePresence }),
  })
  runtime.attachQuestions()
  runtimes.push(runtime)
  return {
    runtime, store, profile, workspace, calls,
    inject(sessionId, row) {
      const stored = sessions.get(sessionId)
      if (!stored) throw new Error('unknown session ' + sessionId)
      stored.events.push(row)
    },
    holdCancel() { cancelGate = new Promise((resolve) => { releaseCancel = resolve }) },
    releaseCancel() { releaseCancel() },
    failCancel(error: Error) { cancelError = error },
    failPrompt(error: Error) { promptError = error },
  }
}

async function waitFor(predicate: () => boolean, timeout = 5000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeout) throw new Error('timed out waiting for condition')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

function settle(ms = 80): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function connectHelper(runtime: OrbRuntime) {
  const bound = await runtime.bind()
  const socket: Socket = createConnection({ host: '127.0.0.1', port: bound.port })
  const messages: Record<string, unknown>[] = []
  let buffer = ''
  socket.setEncoding('utf8')
  socket.on('data', (chunk: string) => {
    buffer += chunk
    const parts = buffer.split('\n')
    buffer = parts.pop() ?? ''
    for (const part of parts) {
      if (!part.trim()) continue
      const message = JSON.parse(part) as Record<string, unknown>
      messages.push(message)
      if (typeof message.type === 'string' && message.type.startsWith('overlay-') && typeof message.id === 'string') {
        socket.write(JSON.stringify({ type: 'overlay-ack', id: message.id }) + '\n')
      }
    }
  })
  await once(socket, 'connect')
  socket.write(JSON.stringify({ type: 'hello', token: bound.token }) + '\n')
  await waitFor(() => messages.some((message) => message.type === 'chrome'))
  return {
    socket, messages,
    send(message: unknown) { socket.write(JSON.stringify(message) + '\n') },
    close() { socket.destroy() },
  }
}

async function startPhone(runtime: OrbRuntime, profile: string): Promise<number> {
  let lastError: unknown
  for (let port = 17531; port <= 17560; port += 1) {
    writeMobileSettings(profile, { enabled: true, host: '127.0.0.1', port, token: 'phone-test-token' })
    try {
      await runtime.startMobile()
      return port
    } catch (error) {
      lastError = error
    }
  }
  throw new Error('no free phone port: ' + String(lastError))
}

async function connectPhone(port: number) {
  const socket = new WebSocket('ws://127.0.0.1:' + String(port) + '/ws', {
    headers: { authorization: 'Bearer phone-test-token' },
  })
  const frames: Record<string, unknown>[] = []
  socket.on('message', (data: Buffer) => { frames.push(JSON.parse(data.toString()) as Record<string, unknown>) })
  await waitFor(() => frames.some((frame) => frame.type === 'hello'))
  return {
    socket, frames,
    send(message: unknown) { socket.send(JSON.stringify(message)) },
    async close() {
      if (socket.readyState === WebSocket.CLOSED) return
      const closed = once(socket, 'close')
      socket.close()
      await closed
    },
  }
}

function blocksOf(messages: Record<string, unknown>[], kind: string, text: string): Record<string, unknown>[] {
  return messages.filter((message) => message.type === 'block' && message.kind === kind
    && typeof message.text === 'string' && message.text.includes(text))
}

describe('host orb + mobile gateway', { concurrency: 1 }, () => {
  it('mirrors a phone turn to the helper and phone exactly once, replays it, and keeps notices off the phone', async () => {
    const h = boot()
    const helper = await connectHelper(h.runtime)
    const port = await startPhone(h.runtime, h.profile)
    const phone = await connectPhone(port)
    try {
      const helperMark = helper.messages.length
      phone.send({ type: 'prompt', text: '手机上问一句', clientId: 'c1' })
      await waitFor(() => h.calls.prompt.length === 1)
      const sessionId = h.calls.prompt[0].sessionId
      assert.ok(sessionId)
      assert.equal(h.calls.prompt[0].content?.[0]?.text, '手机上问一句')

      await waitFor(() => blocksOf(helper.messages.slice(helperMark), 'user', '手机上问一句').length > 0)
      await waitFor(() => blocksOf(phone.frames, 'user', '手机上问一句').length > 0)
      assert.equal(blocksOf(helper.messages.slice(helperMark), 'user', '手机上问一句').length, 1)
      assert.equal(blocksOf(phone.frames, 'user', '手机上问一句').length, 1)

      // The phone gets exactly one accepted ack and never the same block twice.
      await waitFor(() => phone.frames.some((frame) => frame.type === 'accepted' && frame.clientId === 'c1'))
      assert.equal(phone.frames.filter((frame) => frame.type === 'accepted').length, 1)
      await waitFor(() => helper.messages.slice(helperMark).some((message) => message.type === 'session' && message.sessionId === sessionId))
      await waitFor(() => phone.frames.some((frame) => frame.type === 'session' && frame.sessionId === sessionId))
      await waitFor(() => helper.messages.slice(helperMark).some((message) => message.type === 'turn' && message.running === true))
      await waitFor(() => phone.frames.some((frame) => frame.type === 'turn' && frame.running === true))

      // Streaming/settled assistant output of the phone turn reaches both sides once.
      h.inject(sessionId, {
        type: 'assistant/message', seq: 1,
        data: { turn: 1, step: 0, interrupted: true, message: { content: [{ type: 'text', text: '手机回合的回复' }] } },
      })
      await waitFor(() => blocksOf(helper.messages.slice(helperMark), 'assistant', '手机回合的回复').length === 1)
      await waitFor(() => blocksOf(phone.frames, 'assistant', '手机回合的回复').length === 1)

      // Status frames are part of the mirrored conversation.
      ;(h.runtime as unknown as { status(text: string): void }).status('手机回合的状态')
      await waitFor(() => helper.messages.slice(helperMark).some((message) => message.type === 'status' && message.text === '手机回合的状态'))
      await waitFor(() => phone.frames.some((frame) => frame.type === 'status' && frame.text === '手机回合的状态'))

      // User block-drop is mirrored to the phone; non-user (assistant/tool/reasoning)
      // housekeeping block-drop still goes to the helper DOM but never to the phone.
      const internals = h.runtime as unknown as { block: (...args: unknown[]) => void; dropBlock: (key: string) => void }
      internals.block('temp:drop', 'assistant', '马上删掉', false, 'set')
      await waitFor(() => helper.messages.some((message) => message.type === 'block' && message.key === 'temp:drop'))
      internals.dropBlock('temp:drop')
      await waitFor(() => helper.messages.slice(helperMark).some((message) => message.type === 'block-drop' && message.key === 'temp:drop'))
      const userDropKey = 'user:drop-check'
      internals.block(userDropKey, 'user', '待撤回的用户消息', false, 'set')
      await waitFor(() => phone.frames.some((frame) => frame.type === 'block' && frame.key === userDropKey))
      internals.dropBlock(userDropKey)
      await waitFor(() => phone.frames.some((frame) => frame.type === 'block-drop' && frame.key === userDropKey))
      await settle(120)
      assert.equal(phone.frames.some((frame) => frame.type === 'block-drop' && frame.key === 'temp:drop'), false)

      // A completion notice is a desktop-only card: helper yes, phone never.
      h.inject(sessionId, {
        type: 'user/message', seq: 2,
        data: { source: { kind: 'computer-use' }, content: [{ type: 'text', text: 'Background Code agent session abc finished. 已完成。' }] },
      })
      await waitFor(() => helper.messages.slice(helperMark).some((message) => message.type === 'block' && message.kind === 'notice' && typeof message.text === 'string' && message.text.includes('已完成')))
      await settle(120)
      assert.equal(phone.frames.some((frame) => frame.type === 'block' && frame.kind === 'notice'), false)

      // The turn ends on both sides.
      h.inject(sessionId, { type: 'turn/end', seq: 3, data: { turn: 1 } })
      await waitFor(() => helper.messages.slice(helperMark).some((message) => message.type === 'turn' && message.running === false))
      await waitFor(() => phone.frames.some((frame) => frame.type === 'turn' && frame.running === false))
      const helperEnd = helper.messages.slice(helperMark).filter((message) => message.type === 'turn' && message.running === false).at(-1)
      const phoneEnd = phone.frames.filter((frame) => frame.type === 'turn' && frame.running === false).at(-1)
      assert.equal(helperEnd?.interrupted, true, 'the interrupted turn flag reaches the helper')
      assert.equal(phoneEnd?.interrupted, true, 'the interrupted turn flag reaches the phone')

      // A helper reconnect replays the blocks of the mobile turn (with the attachments view slot).
      const second = await connectHelper(h.runtime)
      try {
        await waitFor(() => blocksOf(second.messages, 'user', '手机上问一句').length > 0)
        assert.equal(blocksOf(second.messages, 'user', '手机上问一句').length, 1)
        assert.equal(blocksOf(second.messages, 'assistant', '手机回合的回复').length, 1)
        assert.ok(second.messages.some((message) => message.type === 'block' && message.kind === 'notice'))
      } finally {
        second.close()
      }
    } finally {
      await phone.close()
      helper.close()
      h.runtime.stopMobile()
      h.runtime.halt()
    }
  })

  it('keeps queued mobile/ball sources on their own turns and never mutes the PC speaker for a ball turn', async () => {
    const h = boot()
    const helper = await connectHelper(h.runtime)
    const port = await startPhone(h.runtime, h.profile)
    const phone = await connectPhone(port)
    const internals = h.runtime as unknown as {
      turnSource: string
      voice: { silent: boolean }
      broadcast(message: unknown): void
      status(text: string): void
    }
    try {
      helper.send({ type: 'prompt', text: '桌面先问' })
      await waitFor(() => h.calls.prompt.length === 1)
      const sessionId = h.calls.prompt[0].sessionId
      assert.ok(sessionId)
      assert.equal(internals.turnSource, 'ball')
      assert.equal(internals.voice.silent, false)

      // Phone command arrives while the ball turn is still running: queued, old source stays.
      phone.send({ type: 'prompt', text: '手机插一句' })
      await waitFor(() => h.calls.cancel.length === 1)
      assert.equal(internals.turnSource, 'ball')
      assert.equal(internals.voice.silent, false)

      const mark = helper.messages.length
      h.inject(sessionId, {
        type: 'assistant/message', seq: 1,
        data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: '桌面旧回合尾巴' }] } },
      })
      await waitFor(() => blocksOf(helper.messages.slice(mark), 'assistant', '桌面旧回合尾巴').length === 1)
      await waitFor(() => blocksOf(phone.frames, 'assistant', '桌面旧回合尾巴').length === 1)
      assert.equal(internals.turnSource, 'ball')
      assert.equal(internals.voice.silent, false)

      // The old turn ends; only now does the queued mobile command become the running turn.
      h.inject(sessionId, { type: 'turn/end', seq: 2, data: { turn: 1 } })
      await waitFor(() => h.calls.prompt.length === 2)
      assert.equal(h.calls.prompt[1].content?.[0]?.text, '手机插一句')
      assert.equal(internals.turnSource, 'mobile')
      assert.equal(internals.voice.silent, true)
      await waitFor(() => blocksOf(helper.messages, 'user', '手机插一句').length === 1)
      await waitFor(() => blocksOf(phone.frames, 'user', '手机插一句').length === 1)

      // Voice UI frames stay off the helper during a phone turn; a status still goes through.
      const quietMark = helper.messages.length
      internals.broadcast({ type: 'voice-hold', hold: true })
      // Frames that make the helper expand its own panel stay desktop-local on phone turns.
      internals.broadcast({ type: 'question', id: 'q-phone', questions: [] })
      internals.broadcast({ type: 'agents', items: [] })
      internals.status('手机回合的状态')
      await waitFor(() => helper.messages.slice(quietMark).some((message) => message.type === 'status' && message.text === '手机回合的状态'))
      await settle(60)
      assert.equal(helper.messages.slice(quietMark).some((message) => message.type === 'voice-hold'), false)
      assert.equal(helper.messages.slice(quietMark).some((message) => message.type === 'question'), false)
      assert.equal(helper.messages.slice(quietMark).some((message) => message.type === 'agents'), false)

      // A ball command arrives while the mobile turn runs: that old mobile turn stays silent.
      h.inject(sessionId, {
        type: 'assistant/message', seq: 3,
        data: { turn: 2, step: 0, message: { content: [{ type: 'text', text: '手机旧回合尾巴' }] } },
      })
      await waitFor(() => blocksOf(helper.messages.slice(quietMark), 'assistant', '手机旧回合尾巴').length === 1)
      assert.equal(internals.turnSource, 'mobile')
      assert.equal(internals.voice.silent, true)

      helper.send({ type: 'prompt', text: '桌面接话' })
      await waitFor(() => h.calls.cancel.length === 2)
      assert.equal(internals.turnSource, 'mobile')
      assert.equal(internals.voice.silent, true, 'queueing a ball command must not unmute the still-running mobile turn')

      h.inject(sessionId, { type: 'turn/end', seq: 4, data: { turn: 2 } })
      await waitFor(() => h.calls.prompt.length === 3)
      assert.equal(h.calls.prompt[2].content?.[0]?.text, '桌面接话')
      assert.equal(internals.turnSource, 'ball')
      assert.equal(internals.voice.silent, false)

      const afterMark = helper.messages.length
      internals.broadcast({ type: 'voice-hold', hold: false })
      await waitFor(() => helper.messages.slice(afterMark).some((message) => message.type === 'voice-hold' && message.hold === false))
    } finally {
      await phone.close()
      helper.close()
      h.runtime.stopMobile()
      h.runtime.halt()
    }
  })

  it('sends helper base64 attachments through prepareAttachments into image parts, the inbox, and the block view', async () => {
    const h = boot()
    const helper = await connectHelper(h.runtime)
    try {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
      const report = Buffer.from('report-bytes-v1')
      const mark = helper.messages.length
      helper.send({
        type: 'prompt', text: '看这两个',
        attachments: [
          { kind: 'image', name: 'pic.png', mediaType: 'image/png', dataBase64: png.toString('base64') },
          { kind: 'file', name: 'report.pdf', mediaType: 'application/pdf', dataBase64: report.toString('base64') },
        ],
      })
      await waitFor(() => h.calls.prompt.length === 1)
      const content = h.calls.prompt[0].content ?? []
      assert.equal(content[0]?.text, '看这两个')
      const imagePart = content.find((part) => part.type === 'image')
      assert.ok(imagePart, 'the image rides the model image channel')
      assert.equal(imagePart.mediaType, 'image/png')
      assert.equal(imagePart.data, png.toString('base64'))
      assert.equal(imagePart.name, 'pic.png')
      const filePart = content.find((part) => part.type === 'text' && typeof part.text === 'string' && part.text.includes('[文件] report.pdf'))
      assert.ok(filePart, 'the file is named in plain text with its readable inbox path')
      assert.match(String(filePart.text), /已存到/)
      const inbox = join(h.workspace, 'inbox', 'report.pdf')
      assert.equal(existsSync(inbox), true)
      assert.deepEqual(readFileSync(inbox), report)

      const block = blocksOf(helper.messages.slice(mark), 'user', '看这两个')[0]
      assert.ok(block, 'the helper gets the user bubble')
      assert.equal(String(block.text).includes('[图片] pic.png'), true)
      assert.equal(String(block.text).includes('[文件] report.pdf'), true)
      const attachments = block.attachments as Record<string, unknown>[]
      assert.equal(attachments.length, 2)
      assert.equal(attachments[0].kind, 'image')
      assert.equal(attachments[0].name, 'pic.png')
      assert.equal(attachments[0].mediaType, 'image/png')
      assert.equal(attachments[0].width, 4)
      assert.equal(attachments[0].height, 3)
      assert.equal(attachments[0].bytes, png.length)
      assert.match(String(attachments[0].attachmentId), /^sha256:[a-f0-9]{64}$/)
      assert.equal(attachments[1].kind, 'file')
      assert.equal(attachments[1].name, 'report.pdf')
      assert.equal(attachments[1].bytes, report.length)
      assert.match(String(attachments[1].attachmentId), /^sha256:[a-f0-9]{64}$/)
      assert.equal(JSON.stringify(block).includes('dataBase64'), false, 'bytes never come back to the helper')
      const snapshot = (h.runtime as unknown as { mobileSnapshot(): { messages: { kind: string; text: string; attachments?: unknown[] }[] } }).mobileSnapshot()
      const snapMessage = snapshot.messages.find((message) => message.kind === 'user' && message.text.includes('看这两个'))
      assert.ok(snapMessage, 'the snapshot keeps the user bubble')
      assert.equal(snapMessage.attachments?.length, 2, 'a later phone reconnect also gets the attachment view')

      // Reconnect replay carries the same attachment view.
      const second = await connectHelper(h.runtime)
      try {
        await waitFor(() => blocksOf(second.messages, 'user', '看这两个').length === 1)
        const replayed = blocksOf(second.messages, 'user', '看这两个')[0]
        assert.equal((replayed.attachments as unknown[]).length, 2)
      } finally {
        second.close()
      }
    } finally {
      helper.close()
      h.runtime.stopMobile()
      h.runtime.halt()
    }
  })

  it('accepts empty text with attachments and refuses every invalid attachment with a status, never a turn', async () => {
    const h = boot()
    const helper = await connectHelper(h.runtime)
    try {
      const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9])
      helper.send({
        type: 'prompt', text: '',
        attachments: [{ kind: 'image', name: 'only.png', mediaType: 'image/png', dataBase64: png.toString('base64') }],
      })
      await waitFor(() => h.calls.prompt.length === 1)
      const content = h.calls.prompt[0].content ?? []
      assert.equal(content[0]?.text, '')
      assert.ok(content.some((part) => part.type === 'image'))

      const expectRefusal = async (attachments: unknown, fragment: string, timeout = 5000): Promise<void> => {
        const mark = helper.messages.length
        const before = h.calls.prompt.length
        helper.send({ type: 'prompt', text: '坏附件', attachments })
        await waitFor(() => helper.messages.slice(mark).some((message) => message.type === 'status'
          && typeof message.text === 'string' && message.text.startsWith('附件未发送：')), timeout)
        const status = helper.messages.slice(mark).find((message) => message.type === 'status') as { text: string }
        assert.equal(status.text.includes(fragment), true, status.text + ' should mention ' + fragment)
        await settle(60)
        assert.equal(h.calls.prompt.length, before, 'an invalid attachment never starts a turn')
      }

      const one = (overrides: Record<string, unknown>) => [{ kind: 'file', name: 'a.txt', mediaType: 'text/plain', dataBase64: 'AQ==', ...overrides }]
      await expectRefusal(Array.from({ length: 10 }, (_, i) => ({ kind: 'file', name: 'a' + String(i) + '.txt', dataBase64: 'AQ==' })), '一次最多带 9 个附件')
      await expectRefusal(one({ kind: 'link' }), '类型不受支持')
      await expectRefusal(one({ name: '   ' }), '缺少文件名')
      await expectRefusal(one({ name: 'x'.repeat(201) + '.txt' }), '文件名太长')
      await expectRefusal(one({ dataBase64: '' }), '是空的')
      await expectRefusal(one({ dataBase64: '***' }), '不是有效的 base64')
      await expectRefusal('not-an-array', '附件格式不正确')
      const longMark = helper.messages.length
      const promptsBeforeLong = h.calls.prompt.length
      helper.send({ type: 'prompt', text: 'x'.repeat(8001) })
      await waitFor(() => helper.messages.slice(longMark).some((message) => message.type === 'status'
        && typeof message.text === 'string' && message.text.startsWith('消息未发送：') && message.text.includes('8000')))
      await settle(60)
      assert.equal(h.calls.prompt.length, promptsBeforeLong, 'an over-long helper prompt never starts a turn')
      // More than 24 MiB decoded: refused on the decoded size without starting a turn.
      const huge = Buffer.alloc(24 * 1024 * 1024 + 1, 0x61)
      await expectRefusal(one({ dataBase64: huge.toString('base64') }), '超过 24.0 MB', 60000)
    } finally {
      helper.close()
      h.runtime.stopMobile()
      h.runtime.halt()
    }
  })

  it('handles set-mic through the voice controller, broadcasts mic-state + voice-mode, and reports them on accept', async () => {
    const h = boot()
    const helper = await connectHelper(h.runtime)
    const internals = h.runtime as unknown as { voice: { micEnabled(): boolean; listenMode(): string }; applyVoiceSettings(): void }
    try {
      const micAtConnect = helper.messages.find((message) => message.type === 'mic-state')
      assert.ok(micAtConnect, 'accept sends the initial mic-state')
      assert.equal(micAtConnect.enabled, true, 'micEnabled defaults to true')
      const voiceModeIndex = helper.messages.findIndex((message) => message.type === 'voice-mode')
      const micStateIndex = helper.messages.findIndex((message) => message.type === 'mic-state')
      assert.ok(voiceModeIndex >= 0 && micStateIndex > voiceModeIndex, 'accept sends voice-mode then mic-state')

      let mark = helper.messages.length
      helper.send({ type: 'set-mic', enabled: false })
      await waitFor(() => helper.messages.slice(mark).some((message) => message.type === 'mic-state' && message.enabled === false))
      await waitFor(() => helper.messages.slice(mark).some((message) => message.type === 'voice-mode' && message.mode === 'off'))
      assert.equal(internals.voice.micEnabled(), false)
      assert.equal(h.store.voice().micEnabled, false, 'the switch is persisted to the same voice settings file')
      assert.equal(internals.voice.listenMode(), 'off')

      mark = helper.messages.length
      helper.send({ type: 'set-mic', enabled: true })
      await waitFor(() => helper.messages.slice(mark).some((message) => message.type === 'mic-state' && message.enabled === true))
      await waitFor(() => helper.messages.slice(mark).some((message) => message.type === 'voice-mode'))
      assert.equal(internals.voice.micEnabled(), true)
      assert.equal(h.store.voice().micEnabled, true)

      // set-voice re-publishes both states even when only the master switch changes.
      internals.applyVoiceSettings = () => {}
      const voiceBefore = h.store.voice().voiceEnabled
      mark = helper.messages.length
      helper.send({ type: 'set-voice', enabled: !voiceBefore })
      await waitFor(() => helper.messages.slice(mark).some((message) => message.type === 'mic-state'))
      await waitFor(() => helper.messages.slice(mark).some((message) => message.type === 'voice-mode'))
      assert.equal(h.store.voice().voiceEnabled, !voiceBefore)
    } finally {
      helper.close()
      h.runtime.stopMobile()
      h.runtime.halt()
    }
  })

  it('takes over a running turn with a mobile interject as a new mobile turn', async () => {
    const h = boot()
    const helper = await connectHelper(h.runtime)
    const port = await startPhone(h.runtime, h.profile)
    const phone = await connectPhone(port)
    const internals = h.runtime as unknown as { turnSource: string; voice: { silent: boolean } }
    try {
      helper.send({ type: 'prompt', text: '正在跑的旧任务' })
      await waitFor(() => h.calls.prompt.length === 1)
      const sessionId = h.calls.prompt[0].sessionId
      assert.ok(sessionId)
      assert.equal(internals.turnSource, 'ball')

      const helperMark = helper.messages.length
      const phoneMark = phone.frames.length
      phone.send({ type: 'interject', text: '打断并换成这个', clientId: 'ij-1' })
      await waitFor(() => h.calls.cancel.length === 1)
      assert.equal(h.calls.cancel[0]?.sessionId, sessionId)
      assert.equal(h.calls.prompt.length, 1, 'the old turn must end before the interjection starts')
      assert.equal(internals.turnSource, 'ball', 'the queued interjection does not rewrite the old turn source')
      assert.equal(internals.voice.silent, false)

      await waitFor(() => blocksOf(helper.messages.slice(helperMark), 'user', '打断并换成这个').length === 1)
      await waitFor(() => blocksOf(phone.frames.slice(phoneMark), 'user', '打断并换成这个').length === 1)
      await waitFor(() => phone.frames.slice(phoneMark).some((frame) => frame.type === 'accepted' && frame.clientId === 'ij-1'))
      assert.equal(phone.frames.slice(phoneMark).filter((frame) => frame.type === 'accepted').length, 1)

      h.inject(sessionId, { type: 'turn/end', seq: 1, data: { turn: 1 } })
      await waitFor(() => h.calls.prompt.length === 2)
      assert.equal(h.calls.prompt[1].content?.[0]?.text, '打断并换成这个')
      assert.equal(internals.turnSource, 'mobile')
      assert.equal(internals.voice.silent, true, 'the interjection takes over as a phone turn, so the PC stays silent')
      assert.equal(h.calls.prompt.some((call) => call.mode === 'steer'), false)
      await waitFor(() => phone.frames.slice(phoneMark).filter((frame) => frame.type === 'turn' && frame.running === true).length >= 1)
      await waitFor(() => helper.messages.slice(helperMark).filter((message) => message.type === 'turn' && message.running === true).length >= 1)
    } finally {
      await phone.close()
      helper.close()
      h.runtime.stopMobile()
      h.runtime.halt()
    }
  })

  it('drops the mobile interjection bubble and explains the failure when the old turn cannot be stopped', async () => {
    const h = boot()
    const helper = await connectHelper(h.runtime)
    const port = await startPhone(h.runtime, h.profile)
    const phone = await connectPhone(port)
    const internals = h.runtime as unknown as { turnSource: string; voice: { silent: boolean }; pendingPrompt: unknown; turnRunning: boolean }
    try {
      helper.send({ type: 'prompt', text: '停不下来的旧任务' })
      await waitFor(() => h.calls.prompt.length === 1)
      const sessionId = h.calls.prompt[0].sessionId
      assert.ok(sessionId)
      h.failCancel(new Error('cancel refused'))
      const helperMark = helper.messages.length
      const phoneMark = phone.frames.length

      phone.send({ type: 'interject', text: '这次打断不了', clientId: 'ij-fail' })
      await waitFor(() => h.calls.cancel.length === 1)
      await waitFor(() => helper.messages.slice(helperMark).some((message) => message.type === 'status' && message.text === 'cancel refused'))
      await waitFor(() => phone.frames.slice(phoneMark).some((frame) => frame.type === 'status' && frame.text === 'cancel refused'))
      // The failure reaches the phone as an error carrying the same clientId, so the app can
      // fail/restore exactly that optimistic bubble; no "accepted" may follow the block-drop.
      await waitFor(() => phone.frames.slice(phoneMark).some((frame) => frame.type === 'error'
        && frame.clientId === 'ij-fail' && typeof frame.message === 'string' && frame.message.includes('cancel refused')))

      const bubble = blocksOf(helper.messages.slice(helperMark), 'user', '这次打断不了')[0]
      assert.ok(bubble, 'the optimistic bubble appears before the failure is known')
      const key = String(bubble.key)
      await waitFor(() => helper.messages.slice(helperMark).some((message) => message.type === 'block-drop' && message.key === key))
      await waitFor(() => phone.frames.slice(phoneMark).some((frame) => frame.type === 'block-drop' && frame.key === key))
      assert.equal(h.calls.prompt.length, 1, 'a failed interjection never starts a turn')
      assert.equal(internals.pendingPrompt, undefined, 'no queued command survives the failed cancel')
      assert.equal(internals.turnRunning, true, 'the original turn is still the one running')
      assert.equal(internals.turnSource, 'ball', 'the still-running turn keeps its original source')
      assert.equal(internals.voice.silent, false)

      // Ending the original turn must not magically start the discarded interjection.
      h.inject(sessionId, { type: 'turn/end', seq: 1, data: { turn: 1 } })
      await waitFor(() => helper.messages.slice(helperMark).some((message) => message.type === 'turn' && message.running === false))
      await waitFor(() => phone.frames.slice(phoneMark).some((frame) => frame.type === 'turn' && frame.running === false))
      await settle(120)
      assert.equal(h.calls.prompt.length, 1)
      assert.equal(internals.turnRunning, false)
      assert.equal(internals.pendingPrompt, undefined)
      assert.equal(phone.frames.slice(phoneMark).some((frame) => frame.type === 'accepted'), false,
        'a failed interjection is never acknowledged as accepted')
      assert.equal(phone.frames.slice(phoneMark).filter((frame) => frame.type === 'error').length, 1,
        'exactly one error frame carries the failed interjection')
    } finally {
      await phone.close()
      helper.close()
      h.runtime.stopMobile()
      h.runtime.halt()
    }
  })

  it('answers a refused mobile prompt with error + status carrying its clientId and never accepted', async () => {
    const h = boot()
    const helper = await connectHelper(h.runtime)
    const port = await startPhone(h.runtime, h.profile)
    const phone = await connectPhone(port)
    const internals = h.runtime as unknown as { turnRunning: boolean }
    try {
      h.failPrompt(new Error('session refused'))
      const phoneMark = phone.frames.length
      phone.send({ type: 'prompt', text: '这次会话不收', clientId: 'p-fail' })
      await waitFor(() => phone.frames.slice(phoneMark).some((frame) => frame.type === 'error'
        && frame.clientId === 'p-fail' && typeof frame.message === 'string' && frame.message.includes('session refused')))
      await waitFor(() => phone.frames.slice(phoneMark).some((frame) => frame.type === 'status' && frame.text === 'session refused'))
      // The refused prompt's user bubble is dropped again, so the app can restore the draft.
      const bubble = phone.frames.slice(phoneMark).find((frame) => frame.type === 'block' && frame.kind === 'user')
      assert.ok(bubble, 'the optimistic bubble was published before admission')
      await waitFor(() => phone.frames.slice(phoneMark).some((frame) => frame.type === 'block-drop' && frame.key === bubble.key))
      await waitFor(() => helper.messages.some((message) => message.type === 'block-drop' && message.key === bubble.key))
      await settle(120)
      assert.equal(phone.frames.slice(phoneMark).some((frame) => frame.type === 'accepted'), false,
        'a prompt the session refused is never acknowledged as accepted')
      assert.equal(internals.turnRunning, false, 'the failed turn is closed again')
    } finally {
      await phone.close()
      helper.close()
      h.runtime.stopMobile()
      h.runtime.halt()
    }
  })

  it('rotates before publishing the user bubble so prompts and interjections land in the new session', async () => {
    const h = boot()
    const helper = await connectHelper(h.runtime)
    const port = await startPhone(h.runtime, h.profile)
    const phone = await connectPhone(port)
    const internals = h.runtime as unknown as {
      contextTokens: number
      sessionId?: string
      blockOrder: string[]
      blocks: Map<string, { kind: string; text: string }>
      onPrompt(text: string, attachments?: readonly unknown[], source?: string): Promise<{ ok: boolean }>
      interjectCommand(text: string, attachments: readonly unknown[], source: string, context: Record<string, never>): Promise<{ ok: boolean }>
    }
    try {
      // sessionFile lives in shared DSH_HOME across tests in this file: remove it so the
      // first prompt mints a fresh session instead of adopting an earlier test's saved id.
      rmSync(dshHomePath('dsh-orb', 'floating-session.json'), { force: true })
      h.store.setChatMode({ ...h.store.chatMode(), enabled: true, memory: true, workspace: h.workspace })
      const first = await internals.onPrompt('第一句铺垫', [], 'mobile')
      assert.equal(first.ok, true)
      await waitFor(() => h.calls.prompt.length === 1)
      const oldSessionId = h.calls.prompt[0].sessionId
      assert.ok(oldSessionId)
      const createsBefore = h.calls.create.length

      // Over ROTATE_TOKENS (128_000): rotation must complete BEFORE this.block('user').
      internals.contextTokens = 130_000
      phone.send({ type: 'prompt', text: '轮换时发的用户消息', clientId: 'rot-user-1' })
      await waitFor(() => h.calls.prompt.length === 2)
      assert.equal(h.calls.create.length, createsBefore + 1, 'a user message rotates at most once')
      const newSessionId = h.calls.prompt[1].sessionId
      assert.ok(newSessionId && newSessionId !== oldSessionId, 'prompt is admitted to the rotated session')

      const userBlock = [...internals.blocks.entries()].find(([, b]) => b.kind === 'user' && b.text.includes('轮换时发的用户消息'))
      assert.ok(userBlock, 'user bubble survives rotation in current blocks')
      assert.ok(internals.blockOrder.includes(userBlock[0]), 'user bubble key is in rotated session blockOrder')

      await waitFor(() => phone.frames.some((f) => f.type === 'block' && f.key === userBlock?.[0]))
      await settle(150)
      assert.equal(phone.frames.some((f) => f.type === 'block-drop' && f.key === userBlock?.[0]), false, 'rotated user bubble is never dropped')

      internals.contextTokens = 130_000
      const createsBeforeInterject = h.calls.create.length
      const ij = await internals.interjectCommand('轮换时的插话', [], 'ball', {})
      assert.equal(ij.ok, true)
      assert.equal(h.calls.create.length, createsBeforeInterject + 1, 'interjection rotates at most once')
      const ijBlock = [...internals.blocks.entries()].find(([, b]) => b.kind === 'user' && b.text.includes('轮换时的插话'))
      assert.ok(ijBlock && internals.blockOrder.includes(ijBlock[0]), 'interjection bubble survives in new session blockOrder')
      assert.ok(internals.sessionId && internals.sessionId !== newSessionId && h.calls.prompt.at(-1)?.sessionId === internals.sessionId, 'interjection lands on its own rotated session')
    } finally {
      await phone.close()
      helper.close()
      h.runtime.stopMobile()
      h.runtime.halt()
    }
  })

  it('keeps a real phone turn silent on the PC speaker and off the PC mic, then restores wake and desktop interjection', async () => {
    const child = fakeVoiceChild()
    const h = boot({ voiceLink: () => child.link, voicePresence: () => ({ wake: true, asr: true, tts: true }) })
    const helper = await connectHelper(h.runtime)
    const port = await startPhone(h.runtime, h.profile)
    const phone = await connectPhone(port)
    const internals = h.runtime as unknown as {
      voice: { start(initial?: { agentBusy?: boolean; questionOpen?: boolean }): void; listenMode(): string; silent: boolean }
    }
    try {
      // A fresh profile starts with the voice stack switched off.
      h.store.setVoice({ ...h.store.voice(), voiceEnabled: true })
      internals.voice.start({ agentBusy: false, questionOpen: false })
      child.emit({ type: 'mic', open: true, aec: true })
      await waitFor(() => internals.voice.listenMode() === 'wake')
      assert.equal(child.listens().at(-1)?.mode, 'wake')

      // A phone turn: setSilent(true) right before beginTurn must survive beginTurn for the
      // whole turn — every speak frame is silent, and the PC mic is never armed.
      phone.send({ type: 'prompt', text: '手机上问一句', clientId: 'v-phone' })
      await waitFor(() => h.calls.prompt.length === 1)
      const sessionId = h.calls.prompt[0].sessionId
      assert.ok(sessionId)
      assert.equal(internals.voice.silent, true)
      assert.equal(internals.voice.listenMode(), 'off')
      assert.equal(child.listens().at(-1)?.mode, 'off')
      assert.equal(child.listens().at(-1)?.device, false)

      h.inject(sessionId, {
        type: 'assistant/message', seq: 1,
        data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: '手机回合的回复。' }] } },
      })
      await waitFor(() => child.speaks().some((item) => typeof item.text === 'string' && item.text.includes('手机回合的回复')))
      const phoneSpeak = child.speaks().find((item) => typeof item.text === 'string' && item.text.includes('手机回合的回复'))
      assert.equal(phoneSpeak?.silent, true, 'the phone turn is synthesized but muted on the PC speaker')
      assert.equal(internals.voice.listenMode(), 'off')

      // Ambient speech / barge-in on the PC must not become an interjection into the phone turn.
      const cancelsBefore = h.calls.cancel.length
      child.emit({ type: 'utterance', text: '换个角色继续打', mode: 'interject', speechId: 's-phone', speechMs: 900, speechRms: 0.05 })
      child.emit({ type: 'barge-in', reason: 'vad', speechId: 'phone-noise' })
      await settle(80)
      assert.equal(h.calls.cancel.length, cancelsBefore)
      assert.equal(internals.voice.listenMode(), 'off')

      // End the turn: the mirrored closing line still holds listening off until it drains.
      h.inject(sessionId, { type: 'turn/end', seq: 2, data: { turn: 1 } })
      await waitFor(() => phone.frames.some((frame) => frame.type === 'turn' && frame.running === false))
      assert.equal(internals.voice.listenMode(), 'off', 'the silent mirror tail still suppresses the PC mic')
      const ended = new Set<unknown>()
      await waitFor(() => {
        for (const speak of child.speaks()) {
          if (ended.has(speak.id)) continue
          ended.add(speak.id)
          assert.equal(speak.silent, true, 'every speak of the phone turn stays muted')
          child.emit({ type: 'playback', id: speak.id, phase: 'end' })
        }
        return internals.voice.listenMode() === 'wake'
      })
      assert.equal(child.listens().at(-1)?.mode, 'wake', 'idle wake is restored after the phone turn drains')

      // A desktop (ball) turn: not silent, listening in interject, and spoken interjection works.
      helper.send({ type: 'prompt', text: '桌面问一句' })
      await waitFor(() => h.calls.prompt.length === 2)
      assert.equal(internals.voice.silent, false)
      assert.equal(internals.voice.listenMode(), 'interject')
      assert.equal(child.listens().at(-1)?.mode, 'interject')
      h.inject(sessionId, {
        type: 'assistant/message', seq: 3,
        data: { turn: 2, step: 0, message: { content: [{ type: 'text', text: '桌面回合的回复。' }] } },
      })
      await waitFor(() => child.speaks().some((item) => typeof item.text === 'string' && item.text.includes('桌面回合的回复')))
      const desktopSpeak = child.speaks().find((item) => typeof item.text === 'string' && item.text.includes('桌面回合的回复'))
      assert.equal(desktopSpeak?.silent, undefined, 'the desktop turn plays on the PC speaker')
      const cancels = h.calls.cancel.length
      // While the reply is still playing, the acoustic keyword is what marks it as an interjection.
      child.emit({ type: 'utterance', text: '大肥鱼，换个角色继续打', mode: 'interject', speechId: 's-desktop', speechMs: 900, speechRms: 0.05 })
      await waitFor(() => h.calls.cancel.length === cancels + 1)
    } finally {
      await phone.close()
      helper.close()
      h.runtime.stopMobile()
      h.runtime.halt()
    }
  })

  it('labels recentDigest as 他/阿岚 and reinjects the full memory block after compaction/end', async () => {
    const h = boot()
    const helper = await connectHelper(h.runtime)
    try {
      helper.send({ type: 'prompt', text: '先说一句' })
      await waitFor(() => h.calls.prompt.length === 1)
      const sessionId = h.calls.prompt[0].sessionId
      assert.ok(sessionId)

      h.inject(sessionId, { type: 'user/message', seq: 1, data: { source: { kind: 'user' }, content: [{ type: 'text', text: '今天吃面' }] } })
      h.inject(sessionId, { type: 'assistant/message', seq: 2, data: { turn: 1, step: 0, message: { content: [{ type: 'text', text: '好，吃面。' }] } } })
      await waitFor(() => blocksOf(helper.messages, 'assistant', '好，吃面。').length === 1)
      const digest = (h.runtime as unknown as { recentDigest(): string }).recentDigest()
      assert.equal(digest, '他：今天吃面\n阿岚：好，吃面。')
      assert.equal(digest.includes('我：'), false)
      assert.equal(digest.includes('你：'), false)

      // Memory enabled on a scratch workspace with one unmistakable fact.
      mkdirSync(join(h.workspace, 'memory'), { recursive: true })
      writeFileSync(join(h.workspace, 'memory', 'people.md'), '# 人物印象\n\nCOMPACTION_TOKEN_123 他叫老岳。\n')
      h.store.setChatMode({ ...h.store.chatMode(), enabled: true, memory: true, workspace: h.workspace })
      const internals = h.runtime as unknown as { memoryPrefix(): string; lastMemoryInjected: string }
      const first = internals.memoryPrefix()
      assert.match(first, /^\[dsh-orb 记忆快照 · 插件注入/)
      assert.equal(first.includes('COMPACTION_TOKEN_123'), true)
      assert.ok(internals.lastMemoryInjected.length > 0)
      const second = internals.memoryPrefix()
      assert.match(second, /^\[dsh-orb 记忆快照 · 本次对话前面已经给过/)

      // Real @deepseek-ai/dsh-compaction-basic lifecycle: it appends `compaction/start` and
      // then `compaction/end` with { compactionId, turn }. Only the closing event means the
      // earlier messages (and the injected memory block) were summarised away.
      h.inject(sessionId, { type: 'compaction/start', seq: 3, data: { compactionId: 'cmp-1', turn: 1 } })
      await settle(120)
      assert.ok(internals.lastMemoryInjected.length > 0, 'the opening marker alone does not reset the fingerprint')
      h.inject(sessionId, { type: 'compaction/end', seq: 4, data: { compactionId: 'cmp-1', turn: 1 } })
      await waitFor(() => internals.lastMemoryInjected === '')
      const third = internals.memoryPrefix()
      assert.match(third, /^\[dsh-orb 记忆快照 · 插件注入/)
      assert.equal(third.includes('COMPACTION_TOKEN_123'), true)
    } finally {
      helper.close()
      h.runtime.stopMobile()
      h.runtime.halt()
    }
  })
})
