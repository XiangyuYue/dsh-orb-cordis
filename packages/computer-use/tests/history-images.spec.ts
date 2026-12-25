import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore, { Session, validateSessionLog } from '@deepseek-ai/dsh-session-store'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { SessionId, SessionLogOffset, buildSessionHeader, checkSessionLog, type SessionEvent } from '@deepseek-ai/dsh-session'
import { createToolResultMessage, createUserMessage, projectOffloadedImages, type ToolCallId } from '@deepseek-ai/dsh-llm'
import {
  collectStaleToolImageTargets,
  DEFAULT_KEEP_LAST_TOOL_IMAGES,
  fallbackImageOffloadProjection,
  foldSessionStaleToolImages,
  foldStaleToolImages,
  HISTORY_IMAGE_PLACEHOLDER,
  installHistoryImageFolding,
  type SessionEventLike,
} from '../src/history-images.ts'

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
  }
  return value
}

let nextMsgId = 0
function toolMsg(images: number, extraText = 'ok'): Record<string, unknown> {
  const content: unknown[] = [{ type: 'text', text: extraText }]
  for (let i = 0; i < images; i++) {
    content.push({ type: 'image', attachment: { attachmentId: `att-${++nextMsgId}`, bytes: 100, width: 64, height: 64 } })
  }
  return {
    id: `msg-${nextMsgId}`,
    role: 'tool',
    source: { kind: 'tool', callId: `call-${nextMsgId}` },
    toolCallId: `call-${nextMsgId}`,
    content,
  }
}

function userMsg(images: number, kind = 'user'): Record<string, unknown> {
  const content: unknown[] = []
  for (let i = 0; i < images; i++) {
    content.push({ type: 'image', attachment: { attachmentId: `uatt-${++nextMsgId}`, bytes: 50, width: 32, height: 32 } })
  }
  return {
    id: `umsg-${nextMsgId}`,
    role: 'user',
    source: kind === 'user' ? { kind: 'user' } : { kind, form: 'notice', summary: 'screenshot' },
    content,
  }
}

function countUnoffloadedImages(messages: readonly unknown[]): number {
  let n = 0
  for (const m of messages) {
    if (!m || typeof m !== 'object') continue
    for (const b of (m as { content?: unknown[] }).content ?? []) {
      if (b && typeof b === 'object' && (b as { type?: string }).type === 'image' && (b as { offloaded?: boolean }).offloaded !== true) n++
    }
  }
  return n
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('foldStaleToolImages', () => {
  it('keeps only the last 2 tool screenshot images and replaces earlier ones with text', () => {
    const messages = deepFreeze(
      Array.from({ length: 5 }, (_, i) => toolMsg(1, `step ${i + 1}`)),
    )
    const out = foldStaleToolImages(messages)

    expect(out).not.toBe(messages)
    expect(out).toHaveLength(5)
    expect(countUnoffloadedImages(out)).toBe(2)
    for (let i = 0; i < 3; i++) {
      const m = out[i] as { id: string; content: Array<{ type: string; text?: string }> }
      expect(m.id).toBe((messages[i] as { id: string }).id)
      expect(m.content[0]).toBe((messages[i] as { content: unknown[] }).content[0])
      expect(m.content[1]).toEqual({ type: 'text', text: HISTORY_IMAGE_PLACEHOLDER })
      expect(m.content).not.toBe((messages[i] as { content: unknown[] }).content)
    }
    for (let i = 3; i < 5; i++) {
      expect(out[i]).toBe(messages[i])
    }
    expect(countUnoffloadedImages(messages)).toBe(5)
  })

  it('returns the exact same array reference when nothing needs folding', () => {
    const few = deepFreeze([toolMsg(1), toolMsg(1)])
    expect(foldStaleToolImages(few)).toBe(few)
    expect(foldStaleToolImages(few, DEFAULT_KEEP_LAST_TOOL_IMAGES)).toBe(few)
    const textOnly = deepFreeze([toolMsg(0), userMsg(2)])
    expect(foldStaleToolImages(textOnly)).toBe(textOnly)
    const empty: readonly unknown[] = deepFreeze([])
    expect(foldStaleToolImages(empty)).toBe(empty)
  })

  it('never folds or counts user-uploaded images, including interleaved ones', () => {
    const u1 = userMsg(1)
    const t1 = toolMsg(1)
    const u2 = userMsg(2)
    const t2 = toolMsg(1)
    const t3 = toolMsg(1)
    const t4 = toolMsg(1)
    const messages = deepFreeze([u1, t1, u2, t2, t3, t4])
    const out = foldStaleToolImages(messages)

    expect(out[0]).toBe(u1)
    expect(out[2]).toBe(u2)
    expect((out[1] as { content: unknown[] }).content[1]).toEqual({ type: 'text', text: HISTORY_IMAGE_PLACEHOLDER })
    expect((out[3] as { content: unknown[] }).content[1]).toEqual({ type: 'text', text: HISTORY_IMAGE_PLACEHOLDER })
    expect(out[4]).toBe(t3)
    expect(out[5]).toBe(t4)
    expect(countUnoffloadedImages(out)).toBe(5)
  })

  it('folds computer-use marked screenshot notices while leaving source.kind user untouched', () => {
    const notice = userMsg(1, 'computer-use')
    const human = userMsg(1, 'user')
    const msgs = deepFreeze([notice, toolMsg(1), human, toolMsg(1), toolMsg(1), toolMsg(1)])
    const out = foldStaleToolImages(msgs)
    expect((out[0] as { content: unknown[] }).content[0]).toEqual({ type: 'text', text: HISTORY_IMAGE_PLACEHOLDER })
    expect((out[1] as { content: unknown[] }).content[1]).toEqual({ type: 'text', text: HISTORY_IMAGE_PLACEHOLDER })
    expect(out[2]).toBe(human)
  })

  it('is idempotent and respects custom keepLast (1 and 0) and multi-image messages', () => {
    const msgs = deepFreeze([toolMsg(2), toolMsg(1), toolMsg(1)])
    const once = foldStaleToolImages(msgs, 2)
    expect(countUnoffloadedImages(once)).toBe(2)
    expect(foldStaleToolImages(once, 2)).toBe(once)
    expect(countUnoffloadedImages(foldStaleToolImages(msgs, 1))).toBe(1)
    expect(countUnoffloadedImages(foldStaleToolImages(msgs, 0))).toBe(0)
  })

  it('never touches assistant, system or developer messages even if they carry image blocks', () => {
    const assistant = deepFreeze({ id: 'a', role: 'assistant', source: { kind: 'model' }, content: [{ type: 'image', attachment: {} }] })
    const system = deepFreeze({ id: 's', role: 'system', source: { kind: 'system-prompt' }, content: [{ type: 'image', attachment: {} }] })
    const msgs = deepFreeze([assistant, system, toolMsg(1), toolMsg(1), toolMsg(1)])
    const out = foldStaleToolImages(msgs)
    expect(out[0]).toBe(assistant)
    expect(out[1]).toBe(system)
  })
})

describe('collectStaleToolImageTargets', () => {
  it('only targets current surface nodes and counts image indexes including already-offloaded ones', () => {
    const events: SessionEventLike[] = [
      { type: 'user/message', seq: 0, data: userMsg(1, 'user') },
      {
        type: 'tool/result',
        seq: 1,
        data: { message: { role: 'tool', source: { kind: 'tool' }, content: [
          { type: 'image', offloaded: true, attachment: {} },
          { type: 'text', text: 'mid' },
          { type: 'image', attachment: {} },
          { type: 'image', attachment: {} },
        ] } },
      },
      { type: 'tool/result', seq: 2, data: { message: toolMsg(1) } },
      { type: 'tool/result', seq: 3, data: { message: toolMsg(1) } },
      { type: 'tool/result', seq: 4, data: { message: toolMsg(2) } },
    ]
    const targets = collectStaleToolImageTargets({
      events,
      surfaceSeqs: [0, 1, 2, 3],
      deriveMessage: e => {
        const d = e.data as { message?: unknown }
        return d.message ?? e.data
      },
    }, 2)

    expect(targets).toEqual([{ seq: 1, imageIndexes: [1, 2] }])
  })

  it('never targets user-upload messages and filters non-surface user messages by computer-use source', () => {
    const events: SessionEventLike[] = [
      { type: 'user/message', seq: 0, data: userMsg(2, 'user') },
      { type: 'user/message', seq: 1, data: userMsg(1, 'computer-use') },
      { type: 'assistant/message', seq: 2, data: toolMsg(1) },
    ]
    const targets = collectStaleToolImageTargets({
      events,
      surfaceSeqs: [0, 1, 2],
      deriveMessage: e => e.data,
    }, 0)
    expect(targets).toEqual([{ seq: 1, imageIndexes: [0] }])
  })
})

describe('fallbackImageOffloadProjection', () => {
  it('preserves message identity and freezes projected copies without mutating originals', () => {
    const original = deepFreeze(toolMsg(2))
    const event = { type: 'tool/result', seq: 0, data: { message: original } }
    const out = fallbackImageOffloadProjection.project(
      { type: 'image/offload', data: { targets: [{ seq: 0, imageIndexes: [1] }] } },
      { nodes: [0], events: [event], baseSeq: 0, messages: new Map() },
    )
    const projected = out.get(0) as { id: string; content: Array<Record<string, unknown>> }
    expect(projected.id).toBe(original.id)
    expect(projected.content[1]).toBe(original.content[1])
    expect(projected.content[2]).not.toBe(original.content[2])
    expect(projected.content[2]!.offloaded).toBe(true)
    expect(original.content[2]).not.toHaveProperty('offloaded')
  })

  it('rejects duplicate seqs, non-surface seqs, non-increasing indexes and already-offloaded indexes', () => {
    const event = { type: 'tool/result', seq: 0, data: { message: toolMsg(2) } }
    const base = { nodes: [0], events: [event], baseSeq: 0, messages: new Map() }
    const run = (targets: unknown) => fallbackImageOffloadProjection.project(
      { type: 'image/offload', data: { targets } },
      base,
    )
    expect(() => run([])).toThrow()
    expect(() => run([{ seq: 0, imageIndexes: [0] }, { seq: 0, imageIndexes: [1] }])).toThrow(/duplicate/)
    expect(() => run([{ seq: 5, imageIndexes: [0] }])).toThrow(/surface node/)
    expect(() => run([{ seq: 0, imageIndexes: [1, 0] }])).toThrow(/increasing/)
    expect(() => run([{ seq: 0, imageIndexes: [5] }])).toThrow(/does not exist/)
  })
})

function makeFakeSession(preset = 'computer-use') {
  const log: Array<SessionEventLike & { data: any }> = []
  const surfaceNodes: number[] = []
  const projected = new Map<number, unknown>()
  const appendCalls: Array<{ type: string; data: any }> = []

  const messageOf = (e: SessionEventLike & { data: any }): unknown => {
    if (e.type === 'tool/result') return e.data.message
    return e.data
  }

  const session = {
    header: { agentPreset: preset as string | undefined },
    surface: { nodes: surfaceNodes as readonly number[] },
    async readEvents(): Promise<readonly SessionEventLike[]> {
      return log.slice()
    },
    deriveEventMessage(e: SessionEventLike) {
      return projected.get(e.seq) ?? messageOf(log[e.seq] as SessionEventLike & { data: any })
    },
    deriveMessages(): unknown[] {
      return surfaceNodes
        .map(seq => session.deriveEventMessage(log[seq] as SessionEventLike))
        .filter(m => m !== null)
    },
    append(type: string, data: any) {
      if (type !== 'image/offload') throw new Error('unexpected append type ' + type)
      appendCalls.push({ type, data })
      const updates = fallbackImageOffloadProjection.project(
        { type, data },
        {
          nodes: surfaceNodes.slice(),
          baseSeq: 0,
          get events() { return log },
          messages: projected,
        } as never,
      )
      const event = { type, seq: log.length, data }
      log.push(event as never)
      for (const [seq, msg] of updates) projected.set(seq, msg)
      return event
    },
    pushSurface(type: 'tool/result' | 'user/message', data: any) {
      const seq = log.length
      log.push({ type, seq, data })
      surfaceNodes.push(seq)
    },
    appendCalls,
    log,
  }
  return session
}

function makeFakeCtx(store: unknown) {
  const handlers = new Map<string, Array<(payload: unknown, next: () => Promise<unknown>) => Promise<unknown>>>()
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  const ctx = {
    get(name: string) { return name === 'sessions' ? store : undefined },
    on(name: string, fn: never) {
      const list = handlers.get(name) ?? []
      list.push(fn)
      handlers.set(name, list)
      return () => {}
    },
  }
  const firePreStep = async (payload: unknown, decision: unknown = { kind: 'continue', messages: [] }) => {
    let current: (() => Promise<unknown>) | undefined = async () => decision
    const list = (handlers.get('agent/pre-step') ?? []).slice().reverse()
    for (const fn of list) {
      const prev = current
      current = () => fn(payload, prev!)
    }
    return current()
  }
  return { ctx: ctx as never, handlers, firePreStep, errorSpy }
}

describe('installHistoryImageFolding', () => {
  it('folds stale computer-use tool screenshots via official image/offload without touching durable tool/result events or user uploads', async () => {
    const projection = { ...fallbackImageOffloadProjection }
    const store = { messageProjections: [projection], registerMessageProjection: vi.fn() }
    const { ctx, firePreStep, errorSpy } = makeFakeCtx(store)
    installHistoryImageFolding(ctx)

    expect(store.registerMessageProjection).not.toHaveBeenCalled()
    expect(errorSpy).toHaveBeenCalledWith('computer-use: history image folding active (keepLast=2)')

    const session = makeFakeSession('computer-use')
    session.pushSurface('user/message', userMsg(1, 'user'))
    for (let i = 0; i < 5; i++) session.pushSurface('tool/result', { message: toolMsg(1, `action ${i}`) })

    const decision = { kind: 'continue', messages: [{ marker: true }] }
    const returned = await firePreStep({ agent: { session }, signal: new AbortController().signal }, decision)
    expect(returned).toBe(decision)

    expect(session.appendCalls).toHaveLength(1)
    expect(session.appendCalls[0]).toEqual({
      type: 'image/offload',
      data: { targets: [{ seq: 1, imageIndexes: [0] }, { seq: 2, imageIndexes: [0] }, { seq: 3, imageIndexes: [0] }] },
    })

    const derived = session.deriveMessages()
    expect(countUnoffloadedImages(derived)).toBe(3)
    expect(countUnoffloadedImages([derived[0]])).toBe(1)

    for (const raw of session.log.filter(e => e.type === 'tool/result')) {
      expect(countUnoffloadedImages([raw.data.message])).toBe(1)
      for (const block of raw.data.message.content) expect(block).not.toHaveProperty('offloaded')
    }

    await firePreStep({ agent: { session }, signal: new AbortController().signal }, decision)
    expect(session.appendCalls).toHaveLength(1)

    session.pushSurface('tool/result', { message: toolMsg(1, 'action 5') })
    session.pushSurface('tool/result', { message: toolMsg(1, 'action 6') })
    await firePreStep({ agent: { session }, signal: new AbortController().signal }, decision)
    expect(session.appendCalls).toHaveLength(2)
    expect(session.appendCalls[1]!.data.targets).toEqual([
      { seq: 4, imageIndexes: [0] },
      { seq: 5, imageIndexes: [0] },
    ])
    expect(countUnoffloadedImages(session.deriveMessages())).toBe(3)
  })

  it('never folds sessions whose preset is not an orb restricted preset', async () => {
    const store = { messageProjections: [fallbackImageOffloadProjection] }
    const { ctx, firePreStep } = makeFakeCtx(store)
    installHistoryImageFolding(ctx)

    for (const preset of ['standard', 'chat', 'code', undefined]) {
      const session = makeFakeSession(preset as string)
      if (preset === undefined) session.header.agentPreset = undefined
      for (let i = 0; i < 5; i++) session.pushSurface('tool/result', { message: toolMsg(1) })
      const decision = { kind: 'continue' }
      const out = await firePreStep({ agent: { session }, signal: new AbortController().signal }, decision)
      expect(out).toBe(decision)
      expect(session.appendCalls).toHaveLength(0)
      expect(countUnoffloadedImages(session.deriveMessages())).toBe(5)
    }
  })

  it('registers the fallback projection via official store API only when image/offload is missing', async () => {
    const store: { messageProjections: unknown[]; registerMessageProjection: ReturnType<typeof vi.fn> } = {
      messageProjections: [],
      registerMessageProjection: vi.fn((p: unknown) => { store.messageProjections.push(p) }),
    }
    const { ctx, firePreStep } = makeFakeCtx(store)
    installHistoryImageFolding(ctx)
    expect(store.registerMessageProjection).toHaveBeenCalledTimes(1)

    const session = makeFakeSession('co-watch')
    for (let i = 0; i < 4; i++) session.pushSurface('tool/result', { message: toolMsg(1) })
    await firePreStep({ agent: { session }, signal: new AbortController().signal })
    expect(session.appendCalls).toHaveLength(1)
  })

  it('skips appending when signal is already aborted, and survives append validation conflicts without breaking turns', async () => {
    const store = { messageProjections: [fallbackImageOffloadProjection] }
    const { ctx, firePreStep } = makeFakeCtx(store)
    installHistoryImageFolding(ctx)

    const session = makeFakeSession('computer-use')
    for (let i = 0; i < 5; i++) session.pushSurface('tool/result', { message: toolMsg(1) })
    const ac = new AbortController()
    ac.abort()
    await firePreStep({ agent: { session }, signal: ac.signal })
    expect(session.appendCalls).toHaveLength(0)

    const origAppend = session.append
    ;(session as { append: unknown }).append = () => { throw new Error('surface node changed concurrently') }
    const decision = { kind: 'continue' }
    const out = await firePreStep({ agent: { session }, signal: new AbortController().signal }, decision)
    expect(out).toBe(decision)
    ;(session as { append: unknown }).append = origAppend
  })

  it('foldSessionStaleToolImages returns count of newly omitted images', async () => {
    const session = makeFakeSession('computer-use')
    for (let i = 0; i < 4; i++) session.pushSurface('tool/result', { message: toolMsg(1) })
    expect(await foldSessionStaleToolImages(session as never, 2)).toBe(2)
    expect(await foldSessionStaleToolImages(session as never, 2)).toBe(0)
  })

  it('does not throw when sessions service is missing or projection cannot be registered', () => {
    expect(() => installHistoryImageFolding({ get: () => undefined } as never)).not.toThrow()
    const store = { messageProjections: [], registerMessageProjection: undefined }
    expect(() => installHistoryImageFolding({ get: () => store, on: () => {} } as never)).not.toThrow()
  })
})

function makeRestoreSession(root: Context, data: unknown): any {
  return Session.fromData(data as never, { mode: 'restore', projections: root.sessions.messageProjections })
}

describe('real DSH SessionStore integration (image/offload end-to-end and reload replay)', () => {
  const roots: Context[] = []

  function imageRef(tag: string) {
    return { attachmentId: `sha256:${tag.padEnd(64, '0').slice(0, 64)}` as never, mediaType: 'image/jpeg' as const, bytes: 2048, width: 800, height: 600 }
  }

  function makeRealSession(root: Context, idText: string, preset: string) {
    const id = SessionId(idText)
    const header = buildSessionHeader(id, { agentPreset: preset })
    const checked = checkSessionLog(id, header, [], undefined, 'snapshot')
    const data = new ArraySessionData(checked, (root as unknown as { sessionData: never }).sessionData)
    const store = root.sessions
    const session = (store as unknown as { prepare(d: unknown, o: { mode: string }): any }).prepare(data, { mode: 'create' })
    store.enter(session)
    store.announce(session)
    return session
  }

  async function appendToolScreenshot(session: any, index: number) {
    const callId = `call-${index}` as ToolCallId
    session.append('tool/result', {
      turn: 1,
      step: index + 1,
      message: createToolResultMessage({
        callId,
        content: [{ type: 'text', text: `step ${index}` }, { type: 'image', attachment: imageRef(`tool-${index}`) }],
        isError: false,
      }),
    }, { surfaceOp: 'append' })
  }

  it('folds derived LLM messages via official image/offload on real Session while preserving durable log and surviving reload', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const root = new Context()
    roots.push(root)
    await root.plugin(PersistedSessionDataService)
    await root.plugin(SessionStore)
    // Mirrors dsh-base's globally mounted image-offload plugin registration.
    root.sessions.registerMessageProjection(fallbackImageOffloadProjection as never)

    // Mount installHistoryImageFolding inside a child plugin context like preset-scoped tool-computer-use.
    let installed = false
    await root.plugin((inner: Context) => {
      installHistoryImageFolding(inner)
      installed = true
    })
    expect(installed).toBe(true)

    const session = makeRealSession(root, 'session-cu-real-1', 'computer-use')
    session.append('user/message', createUserMessage({
      content: [{ type: 'image', attachment: imageRef('user-upload') }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    for (let i = 0; i < 6; i++) await appendToolScreenshot(session, i)

    const fakeAgent = { id: session.id, session } as never
    await root.waterfall('agent/pre-step' as never, { agent: fakeAgent, turn: 1, step: 7, signal: new AbortController().signal } as never, (async () => ({ kind: 'continue', messages: [] })) as never)

    const derived = session.deriveMessages()
    expect(derived).toHaveLength(7)
    // User upload image never marked offloaded.
    const userImg = derived[0]!.content.find(b => b.type === 'image') as { offloaded?: boolean }
    expect(userImg.offloaded).toBeUndefined()
    // First 4 tool images offloaded, last 2 retained.
    const toolDerived = derived.slice(1)
    for (let i = 0; i < 4; i++) {
      const img = toolDerived[i]!.content.find(b => b.type === 'image') as { offloaded?: boolean }
      expect(img.offloaded).toBe(true)
    }
    for (let i = 4; i < 6; i++) {
      const img = toolDerived[i]!.content.find(b => b.type === 'image') as { offloaded?: boolean }
      expect(img.offloaded).toBeUndefined()
    }

    // What pi-ai actually builds before serializing wire messages: projectOffloadedImages.
    const wireReady = projectOffloadedImages(derived, ref => `OMITTED(${String(ref.attachmentId).slice(7, 14)})`)
    const remainingImages = wireReady.flatMap(m => m.content).filter(b => b.type === 'image')
    const omittedTexts = wireReady.flatMap(m => m.content).filter(b => b.type === 'text' && b.text.startsWith('OMITTED('))
    expect(remainingImages).toHaveLength(3) // 1 user upload + 2 latest screenshots
    expect(omittedTexts).toHaveLength(4)

    // Durable events remain untouched: all 6 original tool/result events still carry full image blocks.
    const stored = await session.readEvents(0)
    const rawToolEvents = stored.filter(e => e.type === 'tool/result')
    expect(rawToolEvents).toHaveLength(6)
    for (const e of rawToolEvents) {
      if (e.type !== 'tool/result') throw new Error('unreachable')
      const imgs = e.data.message.content.filter(b => b.type === 'image')
      expect(imgs).toHaveLength(1)
      expect(imgs[0]).not.toHaveProperty('offloaded')
    }
    const offloadEvents = stored.filter(e => e.type === 'image/offload')
    expect(offloadEvents.length).toBeGreaterThan(0)

    // Official persistence validator accepts this log on restore with registered projection.
    expect(() => validateSessionLog(session.header, stored as readonly SessionEvent[], SessionLogOffset(0), undefined, root.sessions.messageProjections)).not.toThrow()

    // Full reload from serialized snapshot reproduces the exact same derived messages.
    const restoredChecked = checkSessionLog(session.header.id, session.header, structuredClone(stored) as SessionEvent[], SessionLogOffset(0), 'snapshot')
    const restoredData = new ArraySessionData(restoredChecked, (root as unknown as { sessionData: never }).sessionData)
    const restored = makeRestoreSession(root, restoredData)
    expect(restored.deriveMessages()).toEqual(derived)

    // Second real session with non-orb preset must never be folded.
    const normalSession = makeRealSession(root, 'session-standard-real-1', 'standard')
    for (let i = 0; i < 5; i++) await appendToolScreenshot(normalSession, i)
    await root.waterfall('agent/pre-step' as never, { agent: { id: normalSession.id, session: normalSession } as never, turn: 1, step: 6, signal: new AbortController().signal } as never, (async () => ({ kind: 'continue', messages: [] })) as never)
    const normalStored = await normalSession.readEvents(0)
    expect(normalStored.some(e => e.type === 'image/offload')).toBe(false)
    expect(countUnoffloadedImages(normalSession.deriveMessages())).toBe(5)
  })

  afterEach(async () => {
    while (roots.length > 0) {
      const r = roots.pop()
      if (r) await r.fiber.dispose()
    }
  })
})
