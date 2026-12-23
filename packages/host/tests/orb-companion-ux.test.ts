import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  OrbRuntime,
  STICKY_COMMENTARY_LIMIT,
  WATCH_REMARK_MAX_CHARS,
  isStickyCommentaryMessage,
  joinUserAndMemory,
  normalizeWatchRemark,
  shouldMarkResponse,
  stripMemorySnapshot,
  trimStickyKeys,
  type OrbContext,
} from '../src/orb.ts'
import { ProfileStore } from '../src/preferences.ts'

const home = mkdtempSync(join(tmpdir(), 'orb-companion-ux-'))
process.env.DSH_HOME = home
const runtimes: OrbRuntime[] = []
after(() => {
  for (const runtime of runtimes) runtime.halt()
  rmSync(home, { recursive: true, force: true })
})

interface FakeVoice {
  speakExternal(text: string): boolean
  noteAssistant(key: string, text: string): void
  tool(): void
  endTurn(): void
  clearSession(): void
  close(): void
}
interface FakeSocket { write(line: string): void; destroy(): void }
interface Internals {
  sessionId: string | undefined
  turnRunning: boolean
  blocks: Map<string, { key: string; kind: string; text: string; response?: boolean; running?: boolean }>
  voice: FakeVoice
  sockets: Set<FakeSocket>
  mobile: { publish(message: unknown): void } | undefined
  stickyCommentaryKeys: Set<string>
  stickyCommentaryOrder: string[]
  responseKeys: string[]
  publishWatchRemark(text: string): boolean
  onAssistant(data: unknown): void
  finishTurn(): void
  resetTranscript(): void
}

function boot() {
  const profile = mkdtempSync(join(home, 'profile-'))
  const store = new ProfileStore(profile)
  const ctx = {
    webServer: { port: 9, register: () => () => {} },
    connection: {},
    workspaceController: { async create() { return { workspace: { workspaceId: 'ws-ux' } } } },
    sessionController: {
      async create() { return { sessionId: 'session-unused' } },
      async resolveAgent() { return { error: { code: 'not-found' } } },
      async prompt() { return { accepted: true as const } },
      async list() { return { items: [] } },
      async selectModel() { return undefined },
      async cancel() { return undefined },
    },
    sessions: { get() { return undefined } },
    effect() {},
    get() { return undefined },
    provide() {},
    on() { return () => {} },
  }
  const runtime = new OrbRuntime(ctx as unknown as OrbContext, store, { startMonitor: () => undefined })
  runtimes.push(runtime)
  const internals = runtime as unknown as Internals
  const voiceCalls: string[] = []
  internals.voice = {
    speakExternal(text: string) { voiceCalls.push(`speak:${text}`); return true },
    noteAssistant(key: string) { voiceCalls.push(`note:${key}`) },
    tool() {},
    endTurn() {},
    clearSession() {},
    close() {},
  }
  return { runtime, internals, voiceCalls }
}

describe('memory snapshot ordering and extraction', () => {
  const snapshot = [
    '[dsh-orb 记忆快照 · 插件注入，不是用户刚说的话]',
    '2026-12-20 晚上',
    '<!-- dsh-orb-memory:begin -->',
    '# 长期记忆',
    '- 旧任务：以前一起看视频',
    '[用户刚刚说] 记忆正文里的假标记',
    '<!-- dsh-orb-memory:end -->',
    '',
  ].join('\n')

  it('puts the real user words first and the memory snapshot after them', () => {
    const userText = '今晚陪我打镜牢吧'
    const full = joinUserAndMemory(userText, snapshot)
    assert.equal(full.startsWith(userText), true)
    assert.ok(full.indexOf(userText) < 60, 'user words are inside the first 60 chars')
    assert.ok(full.indexOf('<!-- dsh-orb-memory:begin -->') > full.indexOf(userText))
    assert.ok(full.includes('[以下为 dsh-orb 背景记忆，供参考，不是用户刚说的话]'))
    assert.equal(full.slice(0, userText.length), userText)
    assert.equal(joinUserAndMemory(userText, ''), userText, 'no snapshot: message is untouched')
  })

  it('round-trips a full prefixed message back to the clean user words only', () => {
    const userText = '今晚陪我打镜牢吧'
    const full = joinUserAndMemory(userText, snapshot)
    assert.equal(stripMemorySnapshot(full), userText)
    const digestLine = stripMemorySnapshot(full).replace(/\s+/g, ' ').trim()
    assert.equal(digestLine, userText)
    assert.equal(digestLine.includes('长期记忆'), false)
    assert.equal(digestLine.includes('旧任务'), false)
    assert.equal(digestLine.includes('dsh-orb-memory'), false)
  })

  it('keeps user text that itself mentions the legacy marker', () => {
    const userText = '他说[用户刚刚说]然后呢'
    assert.equal(stripMemorySnapshot(joinUserAndMemory(userText, snapshot)), userText)
  })

  it('still strips the legacy snapshot-first layout without cutting inside memory prose', () => {
    const legacy = [
      '[dsh-orb 记忆快照 · 插件注入，不是用户刚说的话]',
      'header',
      '<!-- dsh-orb-memory:begin -->',
      '记忆正文里也有 [用户刚刚说] 这几个字',
      '<!-- dsh-orb-memory:end -->',
      '',
      '[用户刚刚说]',
      '今晚陪我打镜牢吧',
    ].join('\n')
    assert.equal(stripMemorySnapshot(legacy), '今晚陪我打镜牢吧')
    const legacyPointer = '[dsh-orb 记忆快照 · 本次对话前面已经给过，内容没变]\n刚刚\n[用户刚刚说]\n继续打游戏'
    assert.equal(stripMemorySnapshot(legacyPointer), '继续打游戏')
  })

  it('leaves ordinary messages unchanged', () => {
    assert.equal(stripMemorySnapshot('普通的一句话'), '普通的一句话')
    assert.equal(stripMemorySnapshot(''), '')
    assert.equal(stripMemorySnapshot(joinUserAndMemory('', snapshot)), '')
  })
})

describe('watch remark normalization and visible bubbles', () => {
  it('collapses whitespace, drops empty remarks and caps the length', () => {
    assert.equal(normalizeWatchRemark('  哇，这里\n\n好险！  '), '哇，这里 好险！')
    assert.equal(normalizeWatchRemark('   \n\t '), undefined)
    assert.equal(normalizeWatchRemark(''), undefined)
    const long = normalizeWatchRemark('啊'.repeat(250))
    assert.equal(long?.length, WATCH_REMARK_MAX_CHARS)
  })

  it('publishes while the main turn is running: one forced-response bubble, one speakExternal, one helper frame', () => {
    const { internals, voiceCalls } = boot()
    internals.sessionId = 'session-ball'
    internals.turnRunning = true
    const frames: Record<string, unknown>[] = []
    internals.sockets.add({ write(line: string) { frames.push(JSON.parse(line) as Record<string, unknown>) }, destroy() {} })
    const mobileFrames: Record<string, unknown>[] = []
    internals.mobile = { publish(message: unknown) { mobileFrames.push(message as Record<string, unknown>) } }
    const ok = internals.publishWatchRemark('  哇，这里\n\n好险！  ')
    assert.equal(ok, true)
    const block = [...internals.blocks.values()].find((item) => item.key.startsWith('watch:'))
    assert.ok(block, 'watch block exists')
    assert.equal(block?.kind, 'assistant')
    assert.equal(block?.text, '哇，这里 好险！')
    assert.equal(block?.response, true, 'persistent response flag')
    assert.equal(block?.running, false)
    assert.deepEqual(voiceCalls.filter((call) => call.startsWith('speak:')), ['speak:哇，这里 好险！'])
    assert.equal(voiceCalls.some((call) => call.startsWith('note:')), false, 'block is silent; no duplicate TTS')
    const remark = frames.find((frame) => frame.type === 'watch-remark')
    assert.ok(remark, 'helper receives watch-remark frame')
    assert.equal(remark?.text, '哇，这里 好险！')
    assert.equal(typeof remark?.at, 'number')
    const mobileBlock = mobileFrames.find((frame) => frame.type === 'block' && String(frame.key).startsWith('watch:'))
    assert.ok(mobileBlock, 'mobile receives the watch bubble')
    assert.equal(mobileBlock?.response, true)
    assert.equal(mobileBlock?.text, '哇，这里 好险！')
    assert.equal(internals.publishWatchRemark('   '), false)
    const before = voiceCalls.length
    assert.equal(internals.publishWatchRemark('\n\t'), false)
    assert.equal(voiceCalls.length, before, 'empty remark never speaks')
  })
})

describe('sticky mid-turn commentary', () => {
  it('detects text alongside tool calls only', () => {
    assert.equal(isStickyCommentaryMessage([{ type: 'text', text: '我先点开设置' }, { type: 'tool-call', name: 'click' }]), true)
    assert.equal(isStickyCommentaryMessage([{ type: 'text', text: '  ' }, { type: 'tool-call', name: 'click' }]), false)
    assert.equal(isStickyCommentaryMessage([{ type: 'text', text: '只有回答' }]), false)
    assert.equal(isStickyCommentaryMessage([{ type: 'tool-call', name: 'click' }]), false)
    assert.equal(isStickyCommentaryMessage([{ type: 'text', text: 'x' }, { type: 'tool_use', name: 'click' }]), true)
  })

  it('marks response for responseKeys, sticky keys or forced bubbles only', () => {
    const sticky = new Set(['sticky-1'])
    assert.equal(shouldMarkResponse('final', ['final'], sticky, false), true)
    assert.equal(shouldMarkResponse('sticky-1', [], sticky, false), true)
    assert.equal(shouldMarkResponse('watch:1', [], sticky, true), true)
    assert.equal(shouldMarkResponse('ordinary', [], sticky, false), false)
    assert.equal(shouldMarkResponse('sticky-1', [], new Set(), false), false)
  })

  it('keeps at most 40 sticky keys and evicts the oldest', () => {
    const keys = new Set<string>()
    const order: string[] = []
    for (let i = 0; i <= STICKY_COMMENTARY_LIMIT; i += 1) { keys.add(`k${i}`); order.push(`k${i}`) }
    const evicted = trimStickyKeys(order, keys)
    assert.deepEqual(evicted, ['k0'])
    assert.equal(keys.has('k0'), false)
    assert.equal(order.length, STICKY_COMMENTARY_LIMIT)
    assert.equal(order[0], 'k1')
    assert.equal(STICKY_COMMENTARY_LIMIT, 40)
  })

  it('keeps mid-turn commentary response:true after the next assistant message demotes the previous answer', () => {
    const { internals } = boot()
    internals.sessionId = 'session-ball'
    internals.turnRunning = true
    internals.onAssistant({
      turn: 1, step: 0,
      message: { content: [{ type: 'text', text: '我先点开设置面板。' }, { type: 'tool-call', name: 'click', id: 'call-1' }] },
    })
    const commentaryKey = 'b:1:0:0'
    assert.equal(internals.stickyCommentaryKeys.has(commentaryKey), true)
    assert.equal(internals.blocks.get(commentaryKey)?.response, true)
    // Next assistant message: the previous answer is demoted, but sticky commentary stays visible.
    internals.onAssistant({ turn: 1, step: 1, message: { content: [{ type: 'text', text: '已经点好了。' }] } })
    assert.equal(internals.blocks.get(commentaryKey)?.response, true, 'commentary is not folded away')
    const finalKey = 'b:1:1:0'
    assert.deepEqual(internals.responseKeys, [finalKey])
    internals.finishTurn()
    assert.equal(internals.blocks.get(finalKey)?.response, true, 'final answer keeps its response flag')
    assert.equal(internals.blocks.get(commentaryKey)?.response, true, 'commentary survives turn end')
    internals.resetTranscript()
    assert.equal(internals.stickyCommentaryKeys.size, 0)
    assert.equal(internals.stickyCommentaryOrder.length, 0)
    assert.equal(internals.blocks.size, 0)
  })
})
