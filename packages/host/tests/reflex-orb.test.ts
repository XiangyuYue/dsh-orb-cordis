import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_VOICE_SETTINGS } from '@dsh-orb/voice/settings'
import {
  ReflexOrbBridge,
  type OrbHostHooks,
  type ReflexManagerLike,
  type ReflexManagerStatus,
  type ReflexOrbEvent,
  type ReflexRoute,
  type ReflexStartOptions,
  type ReflexRouteDecider,
} from '../src/reflex-bridge-orb.ts'
import { OrbRuntime, MEMORY_SNAPSHOT_SEPARATOR, stripMemorySnapshot, type OrbContext } from '../src/orb.ts'
import { ProfileStore } from '../src/preferences.ts'
import type { MobileAttachment } from '../src/mobile.ts'
import { VoiceController, type VoiceLink } from '../src/voice.ts'

const tempRoot = mkdtempSync(join(tmpdir(), 'orb-reflex-orb-test-'))
process.env.DSH_HOME = tempRoot
const runtimes: OrbRuntime[] = []
const voiceControllers: VoiceController[] = []

after(() => {
  for (const vc of voiceControllers) vc.close()
  for (const rt of runtimes) rt.halt()
  rmSync(tempRoot, { recursive: true, force: true })
})

interface CallRecord {
  method: string
  args: unknown[]
}

class FakeManager implements ReflexManagerLike {
  active = false
  paused = false
  running = false
  startCount = 0
  disposeCount = 0
  startTaskCalls: ReflexStartOptions[] = []
  partials: string[] = []
  finals: string[] = []
  stops: Array<string | undefined> = []
  pauses: boolean[] = []
  calls: CallRecord[] = []
  failStartTaskWith: Error | undefined
  failPartialWith: Error | undefined

  async start(): Promise<void> {
    this.startCount += 1
    this.running = true
    this.calls.push({ method: 'start', args: [] })
  }
  async startTask(options: ReflexStartOptions): Promise<void> {
    this.calls.push({ method: 'startTask', args: [options] })
    if (this.failStartTaskWith) throw this.failStartTaskWith
    this.startTaskCalls.push(options)
    this.active = true
    this.paused = false
  }
  async sendPartial(text: string): Promise<void> {
    this.partials.push(text)
    if (this.failPartialWith) throw this.failPartialWith
  }
  async sendFinal(text: string): Promise<void> {
    this.finals.push(text)
  }
  async stop(reason?: string): Promise<void> {
    this.stops.push(reason)
    this.active = false
    this.paused = false
  }
  async pause(paused: boolean): Promise<void> {
    this.pauses.push(paused)
    this.paused = paused
  }
  async status(): Promise<ReflexManagerStatus> {
    return this.snapshot()
  }
  snapshot(): ReflexManagerStatus {
    return {
      state: this.paused ? 'paused' : this.active ? 'running' : 'idle',
      running: this.running,
      taskActive: this.active,
      paused: this.paused,
      actionsDone: 0,
    }
  }
  isTaskActive(): boolean {
    return this.active
  }
  async dispose(): Promise<void> {
    this.disposeCount += 1
    this.active = false
    this.running = false
  }
}

class FakeHooks implements OrbHostHooks {
  mainTurnRunning = false
  ttsEnabled = true
  memoryDigest = '用户叫阿岚的主人，喜欢简洁直接的回答。'
  cancelMainTurnCount = 0
  speakCount = 0
  order: string[] = []
  userBubbles: string[] = []
  assistantPublished: string[] = []
  spoken: string[] = []
  notes: string[] = []
  updateKeys: string[] = []
  blocks = new Map<string, string>()
  private autoSeq = 0

  isMainTurnRunning(): boolean {
    return this.mainTurnRunning
  }
  async cancelMainTurn(): Promise<void> {
    this.cancelMainTurnCount += 1
    this.order.push('cancelMainTurn')
    this.mainTurnRunning = false
  }
  publishUser(text: string): void {
    this.userBubbles.push(text)
    this.blocks.set('user-' + this.userBubbles.length, text)
  }
  publishAssistant(text: string): void {
    this.assistantPublished.push(text)
    const key = 'auto-' + (++this.autoSeq)
    this.blocks.set(key, text)
  }
  updateAssistantBlock(blockKey: string, text: string): void {
    this.updateKeys.push(blockKey)
    this.blocks.set(blockKey, text)
  }
  speak(text: string): void {
    this.speakCount += 1
    this.spoken.push(text)
  }
  getMemoryDigest(): string {
    return this.memoryDigest
  }
  isVoiceTtsEnabled(): boolean {
    return this.ttsEnabled
  }
  recordMemoryNote(text: string): void {
    this.notes.push(text)
  }
}

/** 单测用确定性路由桩：只模拟契约形状，真实路由由后面的 reflex-router 集成块覆盖。 */
function stubRouter(text: string, opts: { reflexActive: boolean; enabled: boolean }): ReflexRoute {
  if (text.startsWith('任务:')) {
    return opts.enabled ? { kind: 'start', goal: text.slice(3).trim() } : { kind: 'normal' }
  }
  if (text === '停') return { kind: 'stop' }
  if (text === '暂停') return { kind: 'pause' }
  if (text === '继续') return { kind: 'resume' }
  if (opts.reflexActive && text.startsWith('改:')) {
    return { kind: 'forward', text: text.slice(2).trim(), partial: false }
  }
  return { kind: 'normal' }
}

function makeBridge(extra?: {
  manager?: FakeManager
  hooks?: FakeHooks
  now?: () => number
  decideRoute?: ReflexRouteDecider
  enabled?: boolean
}) {
  const manager = extra?.manager ?? new FakeManager()
  const hooks = extra?.hooks ?? new FakeHooks()
  const bridge = new ReflexOrbBridge({
    manager,
    decideRoute: extra?.decideRoute ?? stubRouter,
    ...(extra?.now ? { now: extra.now } : {}),
    ...(extra?.enabled !== undefined ? { enabled: extra.enabled } : {}),
    hooks,
  })
  return { bridge, manager, hooks }
}

describe('ReflexOrbBridge 路由分发与主会话解耦', () => {
  it('显式任务：先停主会话旧 turn，发唯一 user 气泡与 ack，立即 handled 并调用 startTask（带记忆与 dryRun:false）', async () => {
    const order: string[] = []
    const manager = new FakeManager()
    const origStartTask = manager.startTask.bind(manager)
    manager.startTask = async (opts) => { order.push('startTask'); return origStartTask(opts) }
    const hooks = new FakeHooks()
    hooks.mainTurnRunning = true
    const origCancel = hooks.cancelMainTurn.bind(hooks)
    hooks.cancelMainTurn = async () => { order.push('cancelMainTurn'); return origCancel() }
    const { bridge } = makeBridge({ manager, hooks })

    const res = await bridge.handleUserText('任务:打开记事本并输入周报标题', 'ball')
    assert.equal(res.handled, true)
    assert.ok(res.message && res.message.includes('好，屏幕交给我'))
    assert.deepEqual(order, ['cancelMainTurn', 'startTask'], '必须先停主会话旧回合再 startTask')
    assert.equal(manager.startCount, 1, '首次任务懒启动 manager.start()')
    assert.equal(manager.startTaskCalls.length, 1)
    const call = manager.startTaskCalls[0]
    assert.equal(call.goal, '打开记事本并输入周报标题')
    assert.equal(call.memoryDigest, hooks.memoryDigest, '记忆摘要通过 memoryDigest 字段透传')
    assert.equal(call.dryRun, false)
    assert.equal(call.maxDurationMs, 10 * 60 * 1000)
    assert.deepEqual(hooks.userBubbles, ['任务:打开记事本并输入周报标题'], 'user 气泡只由 bridge 发一条')
    assert.equal(hooks.assistantPublished.length, 1)
    assert.ok(hooks.spoken.includes('好，我来操作，随时喊停'))
    assert.equal(bridge.lastGoal, '打开记事本并输入周报标题')
  })

  it('主会话空闲时不调用 cancelMainTurn；TTS 开关关闭时 ack 只上屏不播报', async () => {
    const hooks = new FakeHooks()
    hooks.ttsEnabled = false
    const { bridge, manager } = makeBridge({ hooks })
    const res = await bridge.handleUserText('任务:把桌面截图整理到文件夹', 'ball')
    assert.equal(res.handled, true)
    assert.equal(hooks.cancelMainTurnCount, 0)
    assert.equal(manager.startTaskCalls.length, 1)
    assert.equal(hooks.spoken.length, 0)
    assert.equal(hooks.assistantPublished.length, 1)
  })

  it('引擎懒启动：未触发 start 前绝不 ensureStarted/manager.start；普通闲聊交回主会话（边干边聊）', async () => {
    const { bridge, manager, hooks } = makeBridge()
    assert.equal(manager.startCount, 0)
    const idleChat = await bridge.handleUserText('今天天气怎么样', 'ball')
    assert.deepEqual(idleChat, { handled: false })
    assert.equal(manager.startCount, 0, '闲聊绝不拉起 Python/manager')

    await bridge.handleUserText('任务:打开浏览器查资料', 'ball')
    assert.equal(manager.active, true)
    manager.calls = []

    for (const chat of ['你觉得刚才那个 boss 难不难', '还要多久', '今天晚饭吃什么']) {
      const r = await bridge.handleUserText(chat, 'ball')
      assert.deepEqual(r, { handled: false }, '引擎活跃时闲聊不拦截: ' + chat)
    }
    assert.equal(manager.stops.length, 0)
    assert.equal(manager.finals.length, 0)
    assert.equal(manager.startTaskCalls.length, 1)
    assert.equal(manager.active, true, '闲聊不能误停引擎')
    assert.equal(hooks.userBubbles.length, 1, 'normal 分支 bridge 不发 user 气泡（留给主流程发）')
  })

  it('stop / pause / resume 短命令直接操作引擎并确认；长句不误触发 stop', async () => {
    const { bridge, manager } = makeBridge()
    await bridge.handleUserText('任务:整理桌面文件', 'ball')
    manager.active = true

    const s = await bridge.handleUserText('停', 'ball')
    assert.equal(s.handled, true)
    assert.deepEqual(manager.stops, ['user_stop'], '取消原因必须是 user_stop')
    assert.equal(s.message, '停啦，鼠标已经松开，我先不动。')

    manager.active = true
    const p = await bridge.handleUserText('暂停', 'ball')
    assert.equal(p.handled, true)
    assert.deepEqual(manager.pauses, [true])
    assert.equal(manager.paused, true)

    const r = await bridge.handleUserText('继续', 'ball')
    assert.equal(r.handled, true)
    assert.deepEqual(manager.pauses, [true, false])
    assert.equal(manager.paused, false)

    const longStop = await bridge.handleUserText('停下来帮我写个方案', 'ball')
    assert.deepEqual(longStop, { handled: false })
    assert.equal(manager.stops.length, 1, '长句不调用 manager.stop')
  })

  it('forward 改向指令发给引擎 sendFinal，只上屏短提示不 TTS', async () => {
    const { bridge, manager, hooks } = makeBridge()
    await bridge.handleUserText('任务:填表', 'ball')
    hooks.spoken = []
    hooks.assistantPublished = []
    const f = await bridge.handleUserText('改:先别点提交，点旁边的保存草稿', 'ball')
    assert.equal(f.handled, true)
    assert.equal(f.message, '已转达')
    assert.deepEqual(manager.finals, ['先别点提交，点旁边的保存草稿'])
    assert.equal(manager.startTaskCalls.length, 1, 'forward 不新开任务')
    assert.equal(hooks.assistantPublished.length, 1)
    assert.ok(hooks.assistantPublished[0].includes('先别点提交'))
    assert.equal(hooks.spoken.length, 0, 'forward 不语音打扰')
  })

  it('startTask 抛错：返回 handled:true 不崩主链路，气泡脱敏且不泄露 Bearer/token', async () => {
    const manager = new FakeManager()
    manager.failStartTaskWith = new Error('HTTP 401 unauthorized Bearer sk-live-1234567890abcdef TOKEN=abcdef1234567890abcdef1234567890')
    const { bridge, hooks } = makeBridge({ manager })
    const res = await bridge.handleUserText('任务:打开记事本', 'ball')
    assert.equal(res.handled, true)
    assert.ok(res.message && res.message.startsWith('反射引擎没能启动：'))
    const allText = hooks.assistantPublished.join('\n')
    assert.ok(!allText.includes('sk-live-1234567890abcdef'), 'API key 必须脱敏')
    assert.ok(!allText.includes('abcdef1234567890abcdef1234567890'), '长 hex token 必须脱敏')
    assert.equal(bridge.activeTaskGoal, '', '启动失败后清空 activeTaskGoal')
  })

  it('DSH_ORB_REFLEX_DISABLE=1 环境变量透传 enabled=false 给路由并可被 setter 覆盖', async () => {
    const seen: boolean[] = []
    const decider: ReflexRouteDecider = (_t, opts) => {
      seen.push(opts.enabled)
      return { kind: 'normal' }
    }
    const { bridge } = makeBridge({ decideRoute: decider })
    process.env.DSH_ORB_REFLEX_DISABLE = '1'
    try {
      await bridge.handleUserText('任务:测试', 'ball')
      assert.deepEqual(seen, [false])
    } finally {
      delete process.env.DSH_ORB_REFLEX_DISABLE
    }
    bridge.setEnabled(false)
    await bridge.handleUserText('任务:测试', 'ball')
    assert.deepEqual(seen, [false, false])
  })
})

describe('ReflexOrbBridge ASR partial 旁路（只发 partial，绝不发 final）', () => {
  it('非活跃 / 暂停 / 少于 4 字均不转发；去重与 300ms 节流生效；sendPartial 拒绝也不抛异常', async () => {
    let clock = 10_000
    const { bridge, manager } = makeBridge({ now: () => clock })

    bridge.onAsrPartial('帮我打开记事本')
    assert.equal(manager.partials.length, 0, '任务未活跃不转发')

    await bridge.handleUserText('任务:整理文件', 'ball')
    manager.active = true
    manager.paused = true
    bridge.onAsrPartial('帮我打开记事本')
    assert.equal(manager.partials.length, 0, '暂停时不转发')

    manager.paused = false
    bridge.onAsrPartial('打开')
    bridge.onAsrPartial('abc')
    assert.equal(manager.partials.length, 0, '小于 4 字不转发')

    bridge.onAsrPartial('帮我打开记事本')
    assert.deepEqual(manager.partials, ['帮我打开记事本'])

    clock += 50
    bridge.onAsrPartial('帮我打开记事本')
    assert.equal(manager.partials.length, 1, '相同文本去重')

    clock += 50
    bridge.onAsrPartial('帮我打开记事本并输入')
    assert.equal(manager.partials.length, 1, '300ms 节流窗口内不重复发')

    clock += 300
    bridge.onAsrPartial('帮我打开记事本并输入标题')
    assert.deepEqual(manager.partials, ['帮我打开记事本', '帮我打开记事本并输入标题'])

    clock += 400
    manager.failPartialWith = new Error('pipe closed')
    assert.doesNotThrow(() => bridge.onAsrPartial('再帮我点一下确定按钮'))
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(manager.finals.length, 0, 'partial 回调绝不调用 sendFinal')
  })
})

describe('ReflexOrbBridge 引擎事件、单声道播报与结果记忆回写', () => {
  it('progress/action 合并到同一个进度块 key upsert 不刷屏、不 TTS；展示步数与 TTFT', async () => {
    const { bridge, hooks } = makeBridge()
    await bridge.handleUserText('任务:批量重命名文件', 'ball')
    hooks.assistantPublished = []
    hooks.spoken = []

    bridge.handleEngineEvent({ type: 'task_started' })
    for (let i = 1; i <= 8; i++) {
      bridge.handleEngineEvent({ type: i % 2 === 0 ? 'progress' : 'action', actionsDone: i, ttftMs: 820 })
    }
    assert.equal(hooks.updateKeys.length > 0, true)
    const uniqueProgressKeys = new Set(hooks.updateKeys.filter((k) => k.startsWith('reflex-status-')))
    assert.equal(uniqueProgressKeys.size, 1, '整个任务所有进度只用一个 block key')
    assert.equal(hooks.assistantPublished.length, 0, 'progress/action 不新建独立气泡')
    const key = [...uniqueProgressKeys][0]
    assert.ok(hooks.blocks.get(key)!.includes('已执行 8 步'))
    assert.ok(hooks.blocks.get(key)!.includes('0.8s'))
    assert.equal(hooks.spoken.length, 0, '进度绝不每步 TTS')
  })

  it('speech：气泡照发，TTS 尊重开关、2s 节流与同句去重、截断 ≤80 字', async () => {
    let clock = 100_000
    const { bridge, hooks } = makeBridge({ now: () => clock })

    hooks.ttsEnabled = false
    bridge.handleEngineEvent({ type: 'speech', text: '第一句要播报但开关关着' })
    assert.equal(hooks.spoken.length, 0, 'TTS 关闭时不播报')
    assert.equal(hooks.assistantPublished.length, 1, 'TTS 关闭时气泡照发')

    hooks.ttsEnabled = true
    bridge.handleEngineEvent({ type: 'speech', text: '需要你确认一下保存位置' })
    assert.deepEqual(hooks.spoken, ['需要你确认一下保存位置'], '第一句开关打开后立即可播')

    clock += 300
    bridge.handleEngineEvent({ type: 'speech', text: '第二句隔太近不连珠炮' })
    assert.equal(hooks.spoken.length, 1, '2 秒内第二条不念')
    assert.equal(hooks.assistantPublished.length, 3, '第二条气泡照发')

    clock += 2_000
    bridge.handleEngineEvent({ type: 'speech', text: '需要你确认一下保存位置' })
    assert.equal(hooks.spoken.length, 1, '相同文本 10 秒内去重不再念')

    clock += 200
    const longText = '请确认'.repeat(40)
    bridge.handleEngineEvent({ type: 'speech', text: longText })
    assert.equal(hooks.spoken.length, 2, '超过 2 秒的新文本可播')
    assert.ok(hooks.spoken[1].length <= 80, '单条播报截断到 ≤80 字')
  })

  it('task_finished：完成气泡含 summary 与步数；结果摘要只注入下一次主模型背景一次且可留存', () => {
    const { bridge, hooks } = makeBridge()
    bridge.activeTaskGoal = '打开记事本写周报'
    bridge.lastGoal = '打开记事本写周报'
    bridge.handleEngineEvent({ type: 'task_started' })
    bridge.handleEngineEvent({ type: 'action', actionsDone: 3 })
    bridge.handleEngineEvent({ type: 'task_finished', summary: '已写好周报并保存到桌面 report.txt', actionsDone: 5 })

    const allBubbles = [...hooks.blocks.values()].join('\n')
    assert.ok(allBubbles.includes('已写好周报并保存到桌面 report.txt'), '完成气泡包含 summary')
    assert.ok(allBubbles.includes('共执行 5 步'), '完成气泡包含步数')
    assert.ok(bridge.peekRecentResults().some((r) => r.includes('report.txt')))
    assert.ok(hooks.notes.some((r) => r.includes('report.txt')), 'recordMemoryNote 钩子收到结果摘要')

    const note = bridge.drainModelContextNote()
    assert.ok(note.includes('report.txt'))
    assert.ok(note.includes('不是用户刚说的话'))
    assert.equal(bridge.drainModelContextNote(), '', 'drainModelContextNote 消费一次后未读清空，不重复注入')
    assert.ok(bridge.peekRecentResults().some((r) => r.includes('report.txt')), 'recentResults 仍保留最近结果')

    // 完成后迟到的 progress 不应覆盖完成总结
    bridge.handleEngineEvent({ type: 'progress', actionsDone: 99 })
    assert.ok(allBubbles.includes('已写好周报并保存到桌面 report.txt'))
  })

  it('error：发脱敏失败气泡、写入结果上下文供主会话解释原因、短播报受开关与冷却约束', () => {
    let clock = 50_000
    const { bridge, hooks } = makeBridge({ now: () => clock })
    bridge.activeTaskGoal = '点击导出按钮'
    bridge.handleEngineEvent({ type: 'error', text: '前台窗口不在白名单，已停止 Bearer secretToken123456789012345' })
    const texts = [...hooks.blocks.values()].join('\n')
    assert.ok(texts.includes('实时操作停下来了'))
    assert.ok(texts.includes('前台窗口不在白名单'))
    assert.ok(!texts.includes('secretToken123456789012345'))
    assert.ok(hooks.spoken.includes('操作中途停下来了'))
    const note = bridge.drainModelContextNote()
    assert.ok(note.includes('出错停止'))
    clock += 100
    bridge.handleEngineEvent({ type: 'error', text: '连续错误' })
    assert.equal(hooks.spoken.length, 1, '连续错误 TTS 冷却期内不重复播报')
  })

  it('dispose 幂等：并发/重复调用只 dispose manager 一次；未创建 manager 时不凭空创建', async () => {
    const { bridge, manager } = makeBridge()
    await Promise.all([bridge.dispose(), bridge.dispose()])
    await bridge.dispose()
    assert.equal(manager.disposeCount, 1)
    assert.equal((await bridge.handleUserText('任务:再跑一次', 'ball')).handled, false)
    bridge.onAsrPartial('这句也不该再发出去')
    assert.equal(manager.partials.length, 0)

    let factoryCalls = 0
    const lazyBridge = new ReflexOrbBridge({
      managerFactory: () => { factoryCalls += 1; return new FakeManager() },
      decideRoute: stubRouter,
      hooks: new FakeHooks(),
    })
    await lazyBridge.dispose()
    assert.equal(factoryCalls, 0, '从未启动过引擎时 dispose 绝不拉起 manager/Python')
  })
})

describe('OrbRuntime 薄钩子集成（真实 ensureReflexBridge 闭包 + FakeManager 底层注入）', () => {
  interface RuntimeInternals {
    onPrompt(text: string, attachments: readonly MobileAttachment[], source: 'ball' | 'mobile'): Promise<{ ok: boolean; message?: string }>
    ensureReflexBridge(): ReflexOrbBridge
    reflexBridge: ReflexOrbBridge | undefined
    turnRunning: boolean
    sessionId: string | undefined
    modelApply: Promise<void>
    blocks: Map<string, { key: string; kind: string; text: string; silent?: boolean }>
    voice: { speakExternal(text: string): boolean; noteAssistant(key: string, text: string): void }
  }

  function bootRuntime() {
    const profile = mkdtempSync(join(tempRoot, 'profile-'))
    const store = new ProfileStore(profile)
    const prompts: Array<{ sessionId?: string; content?: Array<{ type: string; text?: string }> }> = []
    const cancels: Array<{ sessionId?: string }> = []
    const sessions = new Map<string, { events: unknown[]; header: { cwd: string; agentPreset: string } }>()
    sessions.set('session-1', { events: [], header: { cwd: profile, agentPreset: 'computer-use' } })

    const fakeVoiceLink: VoiceLink = {
      send: () => {},
      close: () => {},
      onMessage: () => {},
      onExit: () => {},
    }

    const ctx = {
      webServer: { port: 9, register: () => () => {} },
      connection: { admit: () => ({ peer: {} }), isAuthenticated: () => true, authenticatedUrl: (b: string) => b },
      workspaceController: {
        async create() { return { workspace: { workspaceId: 'ws-orb' } } },
      },
      sessionController: {
        async create() {
          const id = 'session-' + (sessions.size + 1)
          sessions.set(id, { events: [], header: { cwd: profile, agentPreset: 'computer-use' } })
          return { sessionId: id }
        },
        async resolveAgent(sessionId: string) {
          if (!sessions.has(sessionId)) return { error: { code: 'session/not-found', sessionId } }
          return { agent: { session: { id: sessionId } } }
        },
        async prompt(request: { sessionId?: string; content?: Array<{ type: string; text?: string }> }) {
          prompts.push(request)
          return { accepted: true as const }
        },
        async cancel(request: { sessionId?: string }) {
          cancels.push(request)
        },
        async list() { return { items: [] } },
        async selectModel() {},
      },
      modelController: {
        catalog: async () => ({ groups: [{ id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-v4', name: 'V4' }] }] }),
      },
      sessions: {
        get(id: string) {
          const row = sessions.get(id)
          return row ? { snapshotEvents: () => row.events, header: row.header } : undefined
        },
      },
      agentDefaultModel: {
        currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-v4' }),
        async saveSelection() {},
      },
      effect() {},
      get(name: string) {
        if (name === 'sessions') return ctx.sessions
        if (name === 'permissionPresets') return { set() {} }
        return undefined
      },
      provide() {},
      on() { return () => {} },
    }
    const runtime = new OrbRuntime(ctx as unknown as OrbContext, store, {
      startMonitor: () => undefined,
      voiceLink: () => fakeVoiceLink,
    })
    runtimes.push(runtime)
    const internals = runtime as unknown as RuntimeInternals
    return { runtime, internals, prompts, cancels, store }
  }

  /** 通过真实 ensureReflexBridge() 拿到 orb.ts 自己写的闭包，只替换底层 manager 与 route 桩。 */
  function wireRealBridge(runtime: OrbRuntime, internals: RuntimeInternals, manager: FakeManager, hooksOpts?: { tts?: boolean }) {
    const bridge = internals.ensureReflexBridge()
    const spokenExternal: string[] = []
    const noteAssistantCalls: string[] = []
    internals.voice.speakExternal = (text: string) => { spokenExternal.push(text); return true }
    internals.voice.noteAssistant = (_key: string, text: string) => { noteAssistantCalls.push(text) }
    const bInternals = bridge as unknown as {
      managerInstance?: ReflexManagerLike
      deps: { decideRoute?: ReflexRouteDecider }
      hooks: { isVoiceTtsEnabled(): boolean; getMemoryDigest(): string }
    }
    bInternals.managerInstance = manager
    bInternals.deps.decideRoute = stubRouter
    bInternals.hooks.isVoiceTtsEnabled = () => hooksOpts?.tts ?? true
    bInternals.hooks.getMemoryDigest = () => '记忆背景：主人最近在赶周报'
    return { bridge, spokenExternal, noteAssistantCalls }
  }

  it('构造 OrbRuntime 不创建桥不 spawn；onPrompt 显式任务走真实 hooks：先取消主 turn、唯一 user 气泡、不进主 LLM、不双声道', async () => {
    const manager = new FakeManager()
    const { runtime, internals, prompts, cancels } = bootRuntime()
    assert.equal(internals.reflexBridge, undefined, '构造后未用前 reflexBridge 为 undefined（懒创建）')
    const { spokenExternal, noteAssistantCalls } = wireRealBridge(runtime, internals, manager)

    internals.sessionId = 'session-1'
    internals.turnRunning = true
    internals.modelApply = Promise.resolve()

    const outcome = await internals.onPrompt('任务:打开记事本并输入“hello”', [], 'ball')
    assert.equal(outcome.ok, true)
    assert.equal(prompts.length, 0, '拦截后绝不进入 sessionController.prompt 主 LLM 回合')
    assert.equal(manager.startTaskCalls.length, 1)
    assert.equal(manager.startTaskCalls[0].memoryDigest, '记忆背景：主人最近在赶周报', 'orb.ts getMemoryDigest 闭包生效')
    assert.equal(cancels.length, 1, 'orb.ts cancelMainTurn 闭包调用 sessionController.cancel 停掉旧主 turn')
    assert.equal(internals.turnRunning, false, '旧主 turn 已关闭')

    const userBlocks = [...internals.blocks.values()].filter((b) => b.kind === 'user')
    assert.equal(userBlocks.length, 1, 'orb.ts 在 handled=true 时不重复发 user 气泡')
    assert.equal(userBlocks[0].text, '任务:打开记事本并输入“hello”')
    const assistantBlocks = [...internals.blocks.values()].filter((b) => b.kind === 'assistant')
    assert.ok(assistantBlocks.some((b) => b.text.includes('好，屏幕交给我')))
    assert.equal(noteAssistantCalls.length, 0, '所有 reflex 气泡均 silent=true，不触发 voice.noteAssistant 二次播报')
    assert.deepEqual(spokenExternal, ['好，我来操作，随时喊停'], '语音只走 speakExternal 单声道短句')
  })

  it('引擎活跃时 onPrompt 闲聊走主 LLM 不被 abort；带附件绕过；task_finished 结果进模型背景而用户气泡干净', async () => {
    const manager = new FakeManager()
    const { runtime, internals, prompts, cancels } = bootRuntime()
    const { bridge } = wireRealBridge(runtime, internals, manager)
    internals.sessionId = 'session-1'
    internals.modelApply = Promise.resolve()

    await internals.onPrompt('任务:打开浏览器搜索资料', [], 'ball')
    assert.equal(manager.active, true)
    assert.equal(prompts.length, 0)

    const chatOutcome = await internals.onPrompt('你觉得刚才那个 boss 难不难', [], 'mobile')
    assert.equal(chatOutcome.ok, true)
    assert.equal(prompts.length, 1, '闲聊进入主会话 sessionController.prompt')
    assert.equal(manager.active, true, '闲聊不停止后台引擎')
    assert.equal(manager.stops.length, 0)
    assert.equal(manager.finals.length, 0)
    assert.equal(cancels.length, 0, '闲聊不被当成抢占打断')
    const chatUserBlocks = [...internals.blocks.values()].filter((b) => b.kind === 'user')
    assert.ok(chatUserBlocks.some((b) => b.text === '你觉得刚才那个 boss 难不难'))

    internals.turnRunning = false
    bridge.handleEngineEvent({ type: 'task_finished', summary: '已找到 3 篇关于 boss 机制的攻略并打开了第一篇', actionsDone: 7 })

    const askOutcome = await internals.onPrompt('刚才做到哪了？', [], 'ball')
    assert.equal(askOutcome.ok, true)
    assert.equal(prompts.length, 2)
    const modelText = prompts[1].content?.[0]?.text ?? ''
    assert.ok(modelText.startsWith('刚才做到哪了？'), '模型输入仍以用户真实原话开头')
    assert.ok(modelText.includes(MEMORY_SNAPSHOT_SEPARATOR), '结果背景走记忆分隔符通道')
    assert.ok(modelText.includes('已找到 3 篇关于 boss 机制的攻略并打开了第一篇'), '主模型拿到了引擎刚完成的摘要')
    assert.equal(stripMemorySnapshot(modelText), '刚才做到哪了？', 'stripMemorySnapshot 可完整剥掉背景段')
    const latestUserBlock = [...internals.blocks.values()].filter((b) => b.kind === 'user').pop()
    assert.equal(latestUserBlock?.text, '刚才做到哪了？', '用户气泡不包含注入的背景')

    internals.turnRunning = false
    await internals.onPrompt('嗯嗯知道了', [], 'ball')
    const nextModelText = prompts[2].content?.[0]?.text ?? ''
    assert.ok(!nextModelText.includes('已找到 3 篇关于 boss 机制的攻略并打开了第一篇'), '同一段结果不重复注入')

    internals.turnRunning = false
    const beforeStart = manager.startTaskCalls.length
    const img: MobileAttachment = { kind: 'image', name: 'shot.png', mediaType: 'image/png', data: Buffer.from('fake-png') } as unknown as MobileAttachment
    const imgOutcome = await internals.onPrompt('任务:看图操作', [img], 'ball')
    assert.equal(imgOutcome.ok, true)
    assert.equal(manager.startTaskCalls.length, beforeStart, '带附件请求不触发 startTask')
  })

  it('interjectFromMobile 插话入口停止 reflex；halt 通过真实闭包 dispose 引擎一次', async () => {
    const manager = new FakeManager()
    const { runtime, internals, prompts } = bootRuntime()
    wireRealBridge(runtime, internals, manager)
    internals.sessionId = 'session-1'
    await internals.onPrompt('任务:持续监控屏幕', [], 'ball')
    assert.equal(manager.active, true)

    await runtime.interjectFromMobile('停', [])
    assert.deepEqual(manager.stops, ['user_stop'], '手机插话“停”直接停止引擎')
    assert.equal(prompts.length, 0, '插话“停”不进入主 LLM')

    manager.active = true
    runtime.halt()
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(manager.disposeCount, 1, 'halt() 调用 bridge.dispose() -> manager.dispose()')
    runtime.halt()
    await new Promise((r) => setTimeout(r, 5))
    assert.equal(manager.disposeCount, 1, '重复 halt 不重复 dispose')
  })
})

describe('voice.ts 最小 onPartialText 回调', () => {
  it('收到 partial 时触发 onPartialText，不影响原 deferPartialStop / 识别路径；不抛异常', () => {
    const partials: string[] = []
    const link: VoiceLink = { send: () => {}, close: () => {}, onMessage: () => {}, onExit: () => {} }
    const vc = new VoiceController({
      settings: () => ({ ...DEFAULT_VOICE_SETTINGS, micEnabled: true, voiceEnabled: true, ttsEnabled: false }),
      presence: () => ({ wake: true, asr: true, tts: false }),
      now: () => 1000,
      send: () => {},
      open: () => link,
      onPartialText: (text) => {
        partials.push(text)
        if (text === 'boom') throw new Error('listener threw on purpose')
      },
    })
    voiceControllers.push(vc)
    const onChild = (vc as unknown as { onChild(message: unknown): void }).onChild.bind(vc)
    assert.doesNotThrow(() => onChild({ type: 'partial', text: '帮我打开记事', speechId: 'sp-1' }))
    assert.deepEqual(partials, ['帮我打开记事'])
    assert.doesNotThrow(() => onChild({ type: 'partial', text: 'boom', speechId: 'sp-1' }))
    assert.deepEqual(partials, ['帮我打开记事', 'boom'], '回调抛异常被吞掉，不影响后续 partial')
  })
})

describe('真实 reflex-router.ts + ReflexOrbBridge 默认动态路由集成', () => {
  it('防误触发负面用例：帮我写个自动点击脚本 / 鼠标坏了 / 点击事件原理 绝不 start（走默认真实路由）', async () => {
    const mod = await import('../src/reflex/reflex-router.ts')
    for (const text of ['帮我写个自动点击脚本', '鼠标坏了', '点击事件原理']) {
      assert.equal(mod.isExplicitDesktopTask(text), false, 'isExplicitDesktopTask 应为 false: ' + text)
      const decision = mod.decideReflexRoute(text, { reflexActive: false, enabled: true, source: 'ball' })
      assert.equal(decision.kind, 'normal', '不应路由为 start: ' + text)
      const activeDecision = mod.decideReflexRoute(text, { reflexActive: true, enabled: true, source: 'ball' })
      assert.notEqual(activeDecision.kind, 'start', '活跃时也不应把问答重开成新任务: ' + text)

      // 不传 decideRoute：直接验证 bridge 默认动态 import 真实 router 的路径
      const manager = new FakeManager()
      const hooks = new FakeHooks()
      const bridge = new ReflexOrbBridge({ manager, hooks: hooks as OrbHostHooks })
      const r = await bridge.handleUserText(text, 'ball')
      assert.deepEqual(r, { handled: false })
      assert.equal(manager.startTaskCalls.length, 0)
      assert.equal(manager.startCount, 0, '绝不 spawn 引擎')
    }
  })

  it('真实路由：活跃时闲聊（boss 难不难 / 还要多久）为 normal；长句“停下来帮我写个方案”不是 stop', async () => {
    const mod = await import('../src/reflex/reflex-router.ts')
    for (const text of ['你觉得刚才那个 boss 难不难', '还要多久']) {
      const decision = mod.decideReflexRoute(text, { reflexActive: true, enabled: true, source: 'ball' })
      assert.equal(decision.kind, 'normal', '闲聊应为 normal: ' + text)
      const manager = new FakeManager()
      manager.active = true
      const bridge = new ReflexOrbBridge({ manager, hooks: new FakeHooks() })
      const r = await bridge.handleUserText(text, 'ball')
      assert.deepEqual(r, { handled: false })
      assert.equal(manager.stops.length, 0)
      assert.equal(manager.finals.length, 0)
    }
    assert.equal(mod.isStopCommand('停下来帮我写个方案'), false)
    const longDecision = mod.decideReflexRoute('停下来帮我写个方案', { reflexActive: true, enabled: true, source: 'ball' })
    assert.notEqual(longDecision.kind, 'stop')
  })

  it('真实路由 + 默认动态 import：显式桌面任务走 startTask，短停/暂停/继续直接驱动引擎', async () => {
    const mod = await import('../src/reflex/reflex-router.ts')
    const startCandidates = [
      '打开记事本并输入一段测试文字',
      '帮我在电脑上打开记事本并输入你好',
      '用鼠标打开记事本，点击输入框并输入你好',
      '实时操作：打开记事本并输入你好',
      '操作电脑：打开记事本并输入你好',
      '桌面操作：打开记事本并输入你好',
      '阿岚操作：打开记事本并输入你好',
      '电脑操作：打开记事本并输入你好',
      '实时模式：打开记事本并输入你好',
      '电脑模式：打开记事本并输入你好',
      '实时操作电脑：打开记事本并输入你好',
      '反射模式：打开记事本并输入你好',
      '帮我实时操作电脑打开记事本并输入你好',
    ]
    let startText: string | undefined
    for (const candidate of startCandidates) {
      const d = mod.decideReflexRoute(candidate, { reflexActive: false, enabled: true, source: 'ball' })
      if (d.kind === 'start') { startText = candidate; break }
    }
    assert.ok(startText !== undefined, '候选集中至少一句显式桌面任务被真实路由识别为 start')
    {
      const manager = new FakeManager()
      const hooks = new FakeHooks()
      hooks.mainTurnRunning = true
      const bridge = new ReflexOrbBridge({ manager, hooks })
      const r = await bridge.handleUserText(startText as string, 'ball')
      assert.equal(r.handled, true)
      assert.equal(manager.startTaskCalls.length, 1)
      assert.equal(manager.startTaskCalls[0].dryRun, false)
      assert.equal(typeof manager.startTaskCalls[0].memoryDigest, 'string')
      assert.equal(hooks.cancelMainTurnCount, 1)
      assert.equal(hooks.userBubbles.length, 1)
    }

    const stopCandidate = ['停', '停下', '停止', '停下来', '别点了'].find((t) => mod.isStopCommand(t))
    assert.ok(stopCandidate !== undefined, '至少一个常见短停止词被 isStopCommand 识别')
    {
      const manager = new FakeManager()
      manager.active = true
      const bridge = new ReflexOrbBridge({ manager, hooks: new FakeHooks() })
      const r = await bridge.handleUserText(stopCandidate as string, 'ball')
      assert.equal(r.handled, true)
      assert.deepEqual(manager.stops, ['user_stop'])
    }

    const pauseCandidate = ['暂停', '先暂停', '暂停一下', '先停一下'].find((t) => mod.isPauseCommand(t))
    assert.ok(pauseCandidate !== undefined, '至少一个短暂停词被 isPauseCommand 识别')
    {
      const manager = new FakeManager()
      manager.active = true
      const bridge = new ReflexOrbBridge({ manager, hooks: new FakeHooks() })
      const r = await bridge.handleUserText(pauseCandidate as string, 'ball')
      assert.equal(r.handled, true)
      assert.deepEqual(manager.pauses, [true])
    }

    const resumeCandidate = ['继续', '接着来', '接着干', '继续操作'].find((t) => mod.isResumeCommand(t))
    assert.ok(resumeCandidate !== undefined, '至少一个短继续词被 isResumeCommand 识别')
    {
      const manager = new FakeManager()
      manager.active = true
      manager.paused = true
      const bridge = new ReflexOrbBridge({ manager, hooks: new FakeHooks() })
      const r = await bridge.handleUserText(resumeCandidate as string, 'ball')
      assert.equal(r.handled, true)
      assert.deepEqual(manager.pauses, [false])
    }
  })
})

describe('task_finished 按 status 区分气泡、TTS 与 stderr 日志', () => {
  it('Test D: completed 显示 ✅ 并短播报去重；cancelled 显示 ⏹ 不重复 TTS；error/timeout 显示 ⚠️ 无 ✅ 且记 stderr', () => {
    let clock = 1_000_000
    const origErr = console.error
    const errLines: string[] = []
    console.error = (...args: unknown[]) => { errLines.push(args.map((a) => String(a)).join(' ')) }
    try {
      const { bridge, hooks } = makeBridge({ now: () => clock })
      hooks.ttsEnabled = true
      bridge.activeTaskGoal = '打镜牢'
      bridge.lastGoal = '打镜牢'

      // 1) completed with TTS enabled: ✅ bubble, <=60 char TTS, dedupe against following identical speech
      bridge.handleEngineEvent({ type: 'task_started' })
      bridge.handleEngineEvent({ type: 'task_finished', status: 'completed', summary: '已帮你把镜牢日常清完了', actionsDone: 12 })
      const b1 = [...hooks.blocks.values()][0] ?? ''
      assert.ok(b1.startsWith('✅'), 'completed bubble starts with ✅: ' + b1)
      assert.ok(!b1.includes('⚠️'))
      assert.equal(hooks.spoken.length, 1, 'completed speaks once')
      assert.ok(hooks.spoken[0]!.length <= 60)
      bridge.handleEngineEvent({ type: 'speech', text: '已帮你把镜牢日常清完了' })
      assert.equal(hooks.spoken.length, 1, 'identical speech right after completed is deduped')
      assert.ok(bridge.peekRecentResults().some((r) => r.includes('已帮你把镜牢日常清完了')))

      // 2) completed with TTS disabled: ✅ bubble, no TTS
      clock += 60_000
      hooks.ttsEnabled = false
      bridge.activeTaskGoal = '关弹窗'
      bridge.handleEngineEvent({ type: 'task_finished', status: 'completed', summary: '弹窗已关' })
      assert.ok([...hooks.blocks.values()].some((b) => b.startsWith('✅') && b.includes('弹窗已关')))
      assert.equal(hooks.spoken.length, 1, 'TTS disabled => no new speech on completed')

      // 3) error: ⚠️ bubble with no ✅, one sanitized console.error line, short Chinese TTS, throttle on repeat
      clock += 60_000
      hooks.ttsEnabled = true
      bridge.activeTaskGoal = '打镜牢'
      bridge.handleEngineEvent({
        type: 'task_finished',
        status: 'error',
        summary: 'Fast LLM stream error: Failed to load Kimi credentials: Mismatched native Koffi modules Bearer skSecretToken1234567890abcdef',
      })
      const errBubbles = [...hooks.blocks.values()].filter((b) => b.startsWith('⚠️ 实时操作没完成：'))
      assert.equal(errBubbles.length, 1, 'error bubble written')
      assert.ok(!errBubbles[0]!.includes('✅'), 'failure bubble must never contain ✅')
      assert.equal(errLines.length, 1, 'console.error called once for error task_finished')
      assert.ok(errLines[0]!.includes('status=error'))
      assert.ok(!errLines[0]!.includes('skSecretToken1234567890abcdef'), 'stderr log is sanitized')
      assert.equal(hooks.spoken.length, 2, 'error triggers short TTS')
      assert.ok(hooks.spoken[1]!.length <= 60)
      assert.ok(hooks.spoken[1]!.includes('没完成'))
      assert.ok(!hooks.spoken[1]!.includes('Mismatched'), 'TTS does not read raw English technical stack')

      // Immediate second failure within cooldown: still logs & updates bubble, but throttles TTS.
      clock += 1_000
      bridge.activeTaskGoal = '打镜牢'
      bridge.handleEngineEvent({ type: 'task_finished', status: 'timeout', summary: '超时停止' })
      assert.equal(errLines.length, 2)
      assert.equal(hooks.spoken.length, 2, 'error TTS throttled inside cooldown')

      // 4) cancelled: ⏹ bubble and no extra TTS
      clock += 60_000
      bridge.activeTaskGoal = '打镜牢'
      bridge.handleEngineEvent({ type: 'task_finished', status: 'cancelled', summary: '已手动停止', actionsDone: 3 })
      assert.ok([...hooks.blocks.values()].some((b) => b.startsWith('⏹ 实时操作已停止') && b.includes('已手动停止')))
      assert.equal(hooks.spoken.length, 2, 'cancelled never repeats TTS')
    } finally {
      console.error = origErr
    }
  })
})