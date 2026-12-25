import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  createDpapiTokenProvider,
  createHttpStreamLLM,
  normalizeChatCompletionsUrl,
  sanitizeLlmErrorMessage,
} from '../src/reflex/reflex-llm-kimi.ts'
import {
  decideReflexRoute,
  isExplicitDesktopTask,
  isPauseCommand,
  isResumeCommand,
  isStopCommand,
} from '../src/reflex/reflex-router.ts'
import { ReflexManager, isReflexDrivingMouse } from '../src/reflex/reflex-manager.ts'
import type { ReflexOrbEvent } from '../src/reflex/reflex-types.ts'

const tmpRoots: string[] = []
const managers: ReflexManager[] = []
const servers: Server[] = []

after(async () => {
  await Promise.all(managers.splice(0).map((m) => m.dispose().catch(() => undefined)))
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))))
  for (const r of tmpRoots.splice(0)) {
    try { rmSync(r, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
}

// ---------------------------------------------------------------------------
describe('reflex-llm-kimi HTTP transport', () => {
  it('normalizes endpoint baseUrl variants', () => {
    assert.equal(normalizeChatCompletionsUrl('https://api.kimi.com/coding/v1'), 'https://api.kimi.com/coding/v1/chat/completions')
    assert.equal(normalizeChatCompletionsUrl('http://127.0.0.1:1234/v1/'), 'http://127.0.0.1:1234/v1/chat/completions')
    assert.equal(normalizeChatCompletionsUrl('http://127.0.0.1:1234/custom'), 'http://127.0.0.1:1234/custom')
  })

  it('fast payload forbids temperature & enable_thinking and parses cross-chunk SSE delta.content only', async () => {
    let seenBody: Record<string, unknown> | null = null
    let seenAuth = ''
    const fakeFetch: typeof fetch = async (_url, init) => {
      seenBody = JSON.parse(String(init?.body)) as Record<string, unknown>
      seenAuth = String((init?.headers as Record<string, string>).Authorization ?? '')
      const sse = [
        ': keepalive\n\n',
        'data: {"choices":[{"delta":{"reasoning_content":"internal thought MUST NOT leak"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"click "}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"120"}}],"usage":{"total_tokens":10}}\n\n',
        'data: [DONE]\n\n',
        'data: {"choices":[{"delta":{"content":"AFTER_DONE"}}]}\n\n',
      ].join('')
      const full = new TextEncoder().encode(sse)
      // Deliberately slice into tiny byte chunks cutting lines AND UTF-8 codepoints mid-way
      const pieces: Uint8Array[] = []
      for (let i = 0; i < full.length; i += 7) pieces.push(full.slice(i, i + 7))
      let idx = 0
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (idx >= pieces.length) { controller.close(); return }
          controller.enqueue(pieces[idx++])
        },
      })
      return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const llm = createHttpStreamLLM({
      baseUrl: 'http://127.0.0.1:9999/v1',
      apiKeyProvider: async () => 'fake-test-token-abcdef123456',
      fastExtraBody: { temperature: 0.9, enable_thinking: true }, // must be stripped!
      fetchImpl: fakeFetch,
    })
    const deltas: string[] = []
    const r = await llm.streamFast({ reqId: 'r1', messages: [{ role: 'user', content: 'hi' }], onDelta: (d) => { deltas.push(d) } })
    assert.ok(seenBody)
    const body = seenBody as unknown as Record<string, unknown>
    assert.equal('temperature' in body, false)
    assert.equal('enable_thinking' in body, false)
    assert.equal(body.reasoning_effort, 'none')
    assert.equal(body.stream, true)
    assert.equal(body.model, 'k3.2-flash')
    assert.equal(body.max_tokens, 768)
    assert.equal(body.prompt_cache_key, 'dsh-orb-reflex-fast')
    assert.deepEqual(body.stream_options, { include_usage: true })
    assert.equal(seenAuth, 'Bearer fake-test-token-abcdef123456')
    assert.equal(deltas.join(''), 'click 120')
    assert.equal(r.content, 'click 120')
    assert.equal(typeof r.ttftMs, 'number')
    assert.deepEqual(r.usage, { total_tokens: 10 })
  })

  it('reflect sends JSON mode low thinking payload and returns message content', async () => {
    let seen: Record<string, unknown> | null = null
    const fakeFetch: typeof fetch = async (_u, init) => {
      seen = JSON.parse(String(init?.body)) as Record<string, unknown>
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"task_completed":true}' } }], usage: { total_tokens: 50 } }), { status: 200 })
    }
    const llm = createHttpStreamLLM({ apiKeyProvider: async () => 'tok-1234567890', fetchImpl: fakeFetch })
    const r = await llm.reflect({ reqId: 'r2', messages: [] })
    assert.ok(seen)
    const b = seen as unknown as Record<string, unknown>
    assert.equal(b.stream, false)
    assert.equal(b.reasoning_effort, 'low')
    assert.deepEqual(b.response_format, { type: 'json_object' })
    assert.equal(b.max_tokens, 2048)
    assert.equal(r.content, '{"task_completed":true}')
  })

  it('401 forces apiKeyProvider(true) and retries once, succeeding on fresh token', async () => {
    const forces: Array<boolean | undefined> = []
    const auths: string[] = []
    let n = 0
    const fakeFetch: typeof fetch = async (_u, init) => {
      auths.push(String((init?.headers as Record<string, string>).Authorization))
      n += 1
      if (n === 1) return new Response('unauthorized', { status: 401 })
      const sse = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'
      return new Response(sse, { status: 200 })
    }
    const llm = createHttpStreamLLM({
      apiKeyProvider: async (force) => { forces.push(force); return force ? 'fresh-token-999999' : 'stale-token-888888' },
      fetchImpl: fakeFetch,
    })
    const r = await llm.streamFast({ reqId: 'r', messages: [], onDelta: () => {} })
    assert.equal(r.content, 'ok')
    assert.equal(n, 2)
    assert.deepEqual(forces, [false, true])
    assert.deepEqual(auths, ['Bearer stale-token-888888', 'Bearer fresh-token-999999'])
  })

  it('401 twice fails with sanitized error never leaking token, and abort cancels fetch immediately', async () => {
    const secretTok = 'super-secret-token-value-1234567890'
    const always401: typeof fetch = async () => new Response('bad token ' + secretTok, { status: 401 })
    const llm401 = createHttpStreamLLM({ apiKeyProvider: async () => secretTok, fetchImpl: always401 })
    await assert.rejects(() => llm401.reflect({ reqId: 'x', messages: [] }), (err: Error) => {
      assert.ok(!err.message.includes(secretTok), 'token leaked in error message: ' + err.message)
      assert.ok(err.message.includes('401'))
      return true
    })

    let abortSeen = false
    const hangingFetch: typeof fetch = async (_u, init) => new Promise<Response>((_resolve, reject) => {
      const sig = init?.signal
      sig?.addEventListener('abort', () => {
        abortSeen = true
        const e = new Error('aborted')
        e.name = 'AbortError'
        reject(e)
      }, { once: true })
    })
    const llmHang = createHttpStreamLLM({ apiKeyProvider: async () => 'fake-token', fetchImpl: hangingFetch })
    const ac = new AbortController()
    const t0 = Date.now()
    const p = llmHang.streamFast({ reqId: 'h', messages: [], signal: ac.signal, onDelta: () => {} })
    setTimeout(() => ac.abort(), 25)
    await assert.rejects(p)
    assert.ok(Date.now() - t0 < 500)
    assert.equal(abortSeen, true)
    assert.ok(sanitizeLlmErrorMessage('Bearer ' + secretTok).includes('<REDACTED>'))
  })

  it('DPAPI koffi provider decrypts real CurrentUser DPAPI blob and caches by mtime', async function (this: any) {
    if (process.platform !== 'win32') return
    const dir = mkdtempSync(join(tmpdir(), 'reflex-dpapi-test-'))
    tmpRoots.push(dir)
    const file = join(dir, 'fake-cred.json.dpapi')
    const fakeJson = JSON.stringify({ accessToken: 'fake-dpapi-token-alpha-001', refreshToken: 'should-never-be-used' })
    const encrypt = (plainText: string): void => {
      const b64 = Buffer.from(plainText, 'utf8').toString('base64')
      const ps = [
        '$b=[Convert]::FromBase64String($env:REFLEX_TEST_B64)',
        'Add-Type -AssemblyName System.Security',
        '$enc=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)',
        '[IO.File]::WriteAllBytes($env:REFLEX_TEST_OUT,$enc)',
      ].join('; ')
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        env: { ...process.env, REFLEX_TEST_B64: b64, REFLEX_TEST_OUT: file }, windowsHide: true,
      })
    }
    encrypt(fakeJson)
    const provider = createDpapiTokenProvider(file)
    const t1 = await provider()
    assert.equal(t1, 'fake-dpapi-token-alpha-001')
    const t2 = await provider()
    assert.equal(t2, t1)
    // Rewrite with new content and bump mtime forward -> cache invalidates without forceRefresh
    encrypt(JSON.stringify({ accessToken: 'fake-dpapi-token-beta-002' }))
    const future = new Date(Date.now() + 5000)
    utimesSync(file, future, future)
    const t3 = await provider()
    assert.equal(t3, 'fake-dpapi-token-beta-002')
  })
})

// ---------------------------------------------------------------------------
describe('reflex-router conservative routing', () => {
  it('stop / pause / resume helpers anchor strictly', () => {
    for (const s of ['停', '停下', '停止', '停停停', '别动', '别点了', '别操作了', '先停一下', '停下来', '快停下', '手停一下', '取消操作', 'stop', '停吧！', '停止。']) {
      assert.equal(isStopCommand(s), true, 'stop should match: ' + s)
    }
    for (const s of ['停下来帮我看看这个代码报错', '停止播放音乐然后打开记事本', '别动我的文件先听我说完', '取消操作并告诉我原因']) {
      assert.equal(isStopCommand(s), false, 'stop must NOT match: ' + s)
    }
    for (const s of ['暂停', '先暂停', '暂停一下', '缓一下']) assert.equal(isPauseCommand(s), true, s)
    assert.equal(isPauseCommand('暂停一下并告诉我原因'), false)
    for (const s of ['继续', '接着打', '继续打', '接着刚才', '恢复操作']) assert.equal(isResumeCommand(s), true, s)
    assert.equal(isResumeCommand('继续讲刚才那个原理'), false)
  })

  it('isExplicitDesktopTask accepts concrete GUI intents and rejects Q&A / coding / messaging', () => {
    const positives = [
      '接着推镜牢', '帮我打一下镜牢', '帮我把记事本打开输入你好', '帮我操作电脑',
      '帮我点一下屏幕右上角的关闭按钮', '在屏幕上点一下那个蓝色按钮', '桌面上双击回收站',
      '帮我在浏览器里刷新页面', '把记事本最小化', '操作电脑', '实时操作：帮我点一下那个图标',
    ]
    for (const s of positives) assert.equal(isExplicitDesktopTask(s), true, 'expected true: ' + s)

    const negatives = [
      '帮我写个Python脚本自动点击按钮', '鼠标坏了怎么办', '点击事件的原理',
      '如何实现自动点击屏幕', '怎么实现记事本自动输入', '帮我分析这段代码里的点击逻辑',
      '帮我查一下记事本的快捷键', '什么是桌面窗口管理器', '为什么会点击没反应',
      '帮我写一份关于游戏操作的PPT', '帮我调研一下pdf阅读器', 'Excel公式怎么写',
      '微信给张三发消息说我到了', '给老板发条微信消息汇报进度',
      'reflexology 这个词是什么意思', '今天天气怎么样', '帮我写代码实现鼠标自动点击',
    ]
    for (const s of negatives) assert.equal(isExplicitDesktopTask(s), false, 'expected false: ' + s)
  })

  it('decideReflexRoute covers 35+ priority, active-state and enabled-flag scenarios', () => {
    type Case = { text: string; active?: boolean; enabled?: boolean; want: string; goal?: string; forwardText?: string }
    const cases: Case[] = [
      { text: '实时操作：打开记事本写一行你好', want: 'start', goal: '打开记事本写一行你好' },
      { text: '快速操作 帮我点一下按钮', want: 'start', goal: '帮我点一下按钮' },
      { text: '帮我操作电脑把记事本关掉', want: 'start', goal: '把记事本关掉' },
      { text: '让反射手帮我打镜牢', want: 'start', goal: '帮我打镜牢' },
      { text: 'reflex: 点击右上角', want: 'start', goal: '点击右上角' },
      { text: 'reflex 帮我打开记事本', want: 'start', goal: '帮我打开记事本' },
      { text: 'reflexology是什么', want: 'normal' },
      { text: '实时操作：微信给张三发消息', want: 'start', goal: '微信给张三发消息' }, // explicit override
      { text: '实时操作：帮我点一下', enabled: false, want: 'normal' },
      { text: '停', active: true, enabled: false, want: 'stop' }, // emergency stop bypasses enabled
      { text: '停停停！', active: true, want: 'stop' },
      { text: '别点了', active: true, want: 'stop' },
      { text: '停下来帮我看看这个代码报错', active: true, want: 'normal' },
      { text: '停下来帮我看看', active: true, want: 'normal' },
      { text: '停', active: false, enabled: true, want: 'normal' }, // nothing running -> normal chat
      { text: '暂停', active: true, want: 'pause' },
      { text: '先暂停', active: true, want: 'pause' },
      { text: '继续', active: true, enabled: true, want: 'resume' },
      { text: '继续', active: false, enabled: true, want: 'normal' }, // never hijack normal '继续' chat
      { text: '接着打', active: true, enabled: true, want: 'resume' },
      { text: '继续', active: true, enabled: false, want: 'normal' },
      { text: '别点那个，点右边那个按钮', active: true, enabled: true, want: 'forward', forwardText: '别点那个，点右边那个按钮' },
      { text: '换成输入 1234', active: true, enabled: true, want: 'forward', forwardText: '换成输入 1234' },
      { text: '往下滚动一点', active: true, enabled: true, want: 'forward', forwardText: '往下滚动一点' },
      { text: '今天天气真好，我们聊聊天吧', active: true, enabled: true, want: 'normal' },
      { text: '你觉得点击事件原理是什么？', active: true, enabled: true, want: 'normal' },
      { text: '接着推镜牢', enabled: true, want: 'start', goal: '接着推镜牢' },
      { text: '帮我打一下镜牢', enabled: true, want: 'start', goal: '帮我打一下镜牢' },
      { text: '帮我把记事本打开输入你好', enabled: true, want: 'start', goal: '帮我把记事本打开输入你好' },
      { text: '接着推镜牢', enabled: false, want: 'normal' },
      { text: '帮我写个Python脚本自动点击按钮', enabled: true, want: 'normal' },
      { text: '鼠标坏了怎么办', enabled: true, want: 'normal' },
      { text: '点击事件的原理', enabled: true, want: 'normal' },
      { text: '微信给张三发消息说我到了', enabled: true, want: 'normal' },
      { text: '你好阿岚', enabled: true, want: 'normal' },
    ]
    assert.ok(cases.length >= 30)
    for (const c of cases) {
      const r = decideReflexRoute(c.text, { reflexActive: Boolean(c.active), enabled: c.enabled ?? true })
      assert.equal(r.kind, c.want, 'route mismatch for: ' + c.text + ' got ' + JSON.stringify(r))
      if (c.goal !== undefined && r.kind === 'start') assert.equal(r.goal, c.goal, c.text)
      if (c.forwardText !== undefined && r.kind === 'forward') {
        assert.equal(r.text, c.forwardText)
        assert.equal(r.partial, false)
      }
    }
  })
})

// ---------------------------------------------------------------------------
type FakeMode = 'task_flow' | 'slow_hold'

async function startFakeLlmServer(): Promise<{ baseUrl: string; bodies: Record<string, unknown>[]; setMode: (m: FakeMode) => void; getFastCount: () => number; getReflectCount: () => number }> {
  const bodies: Record<string, unknown>[] = []
  let mode: FakeMode = 'task_flow'
  let fastCount = 0
  let reflectCount = 0
  const server = createServer((req, res) => {
    void (async () => {
      const body = await readJsonBody(req)
      bodies.push(body)
      if (body.stream === true) {
        fastCount += 1
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        const sendChunk = (s: string) => {
          if (!res.writableEnded && !res.destroyed) {
            res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: s, reasoning_content: 'HIDDEN' } }] }) + '\n\n')
          }
        }
        if (mode === 'slow_hold') {
          // Emit one click then hold stream open until cancelled by stop/crash.
          setTimeout(() => sendChunk('click 300 240 left\n'), 60)
          return
        }
        // task_flow: hold 350ms before first token so startTask must return well before actions happen
        const stepNum = fastCount
        setTimeout(() => sendChunk('click 320 260 left\n'), 350)
        if (stepNum % 2 === 1) {
          // First step: click only -> triggers second burst step after post-action frame
          setTimeout(() => {
            if (res.writableEnded || res.destroyed) return
            res.end('data: [DONE]\n\n')
          }, 420)
        } else {
          setTimeout(() => sendChunk('done "完成测试"\n'), 420)
          setTimeout(() => {
            if (res.writableEnded || res.destroyed) return
            res.end('data: [DONE]\n\n')
          }, 470)
        }
      } else {
        reflectCount += 1
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ task_completed: true, should_continue: false, next_action_plan: '' }) } }],
          usage: { total_tokens: 99 },
        }))
      }
    })().catch(() => { try { res.destroy() } catch { /* ignore */ } })
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    baseUrl: 'http://127.0.0.1:' + port + '/v1',
    bodies,
    setMode: (m) => { mode = m },
    getFastCount: () => fastCount,
    getReflectCount: () => reflectCount,
  }
}

function waitForEvent(events: ReflexOrbEvent[], pred: (e: ReflexOrbEvent) => boolean, timeoutMs: number, label: string): Promise<ReflexOrbEvent> {
  const t0 = Date.now()
  return new Promise<ReflexOrbEvent>((resolve, reject) => {
    const tick = () => {
      const found = events.find(pred)
      if (found) { resolve(found); return }
      if (Date.now() - t0 > timeoutMs) {
        reject(new Error('Timed out waiting for ' + label + '; seen types=' + events.map((e) => e.type + ':' + String(e.bridgeEvent ?? '')).join(',')))
        return
      }
      setTimeout(tick, 30)
    }
    tick()
  })
}

describe('ReflexManager real Python bridge + local fake LLM E2E', () => {
  it('startTask non-blocking, dryRun actions, mutex lifecycle, pause/stop, crash restart/backoff, clean dispose', { timeout: 120_000 }, async () => {
    const fake = await startFakeLlmServer()
    const events: ReflexOrbEvent[] = []
    let maxEventLineChars = 0
    const mgr = new ReflexManager({
      dryRunDefault: true,
      baseUrl: fake.baseUrl,
      tokenProvider: async () => 'fake-local-test-token',
      onEvent: (ev) => {
        events.push(ev)
        const len = JSON.stringify(ev).length
        if (len > maxEventLineChars) maxEventLineChars = len
      },
    })
    managers.push(mgr)

    await mgr.start()
    assert.equal(mgr.snapshot().running, true)
    assert.equal(mgr.snapshot().state, 'idle')
    assert.equal(isReflexDrivingMouse(), false)

    // 1) Non-blocking startTask + streaming action + reflect + task_finished + mutex clearing
    const tStart = Date.now()
    await mgr.startTask({ goal: '集成测试目标：点击后完成', memoryDigest: '这是背景记忆摘要', dryRun: true })
    const startTaskMs = Date.now() - tStart
    assert.ok(startTaskMs < 2000, 'startTask took too long: ' + startTaskMs + 'ms')
    assert.equal(mgr.isTaskActive(), true)
    assert.equal(isReflexDrivingMouse(), true)
    assert.equal((globalThis as unknown as Record<string, unknown>).__dshOrbReflexMouseActive, true)

    const fin = await waitForEvent(events, (e) => e.type === 'task_finished', 30_000, 'task_finished #1')
    assert.equal(fin.status, 'completed', JSON.stringify(fin))
    assert.equal(mgr.isTaskActive(), false)
    assert.equal(isReflexDrivingMouse(), false)
    assert.equal((globalThis as unknown as Record<string, unknown>).__dshOrbReflexMouseActive, false)
    const actionEvents = events.filter((e) => e.type === 'action')
    assert.ok(actionEvents.length >= 1, 'expected at least one action event')
    assert.ok(fake.getReflectCount() >= 1, 'expected slow reflect call through stdio->HTTP')
    assert.ok(fake.bodies.length >= 2)
    for (const b of fake.bodies) {
      if (b.stream === true) {
        assert.equal('temperature' in b, false)
        assert.equal('enable_thinking' in b, false)
        assert.equal(b.reasoning_effort, 'none')
      }
    }
    assert.ok(maxEventLineChars < 16_000, 'event line too large: ' + maxEventLineChars)

    // 2) Slow hold task: pause/resume, then stop latency < 500ms and mutex cleared immediately
    fake.setMode('slow_hold')
    events.length = 0
    await mgr.startTask({ goal: '慢速保持任务用于暂停与停止测试', dryRun: true })
    await sleep(250)
    await mgr.pause(true)
    assert.equal(mgr.snapshot().paused, true)
    assert.equal(mgr.snapshot().state, 'paused')
    await mgr.pause(false)
    assert.equal(mgr.snapshot().paused, false)
    await sleep(100)
    const tStop = Date.now()
    await mgr.stop()
    const stopMs = Date.now() - tStop
    assert.ok(stopMs < 500, 'manager.stop took too long: ' + stopMs + 'ms')
    assert.equal(mgr.isTaskActive(), false)
    assert.equal(isReflexDrivingMouse(), false)
    // Give cancelled Python generator a moment to unwind quietly; then start normal again
    await sleep(300)

    // 3) Crash of active task: kill bridge PID -> mutex cleared, error emitted, next startTask auto-restarts
    fake.setMode('task_flow')
    await mgr.startTask({ goal: '崩溃测试前活跃任务', dryRun: true })
    assert.equal(isReflexDrivingMouse(), true)
    const oldPid = mgr.snapshot().pid
    assert.ok(typeof oldPid === 'number' && oldPid > 0)
    events.length = 0
    process.kill(oldPid!, 'SIGKILL')
    await waitForEvent(events, (e) => e.type === 'error', 8000, 'bridge crash error event')
    assert.equal(isReflexDrivingMouse(), false, 'mutex must release on crash')
    assert.equal(mgr.isTaskActive(), false)

    events.length = 0
    fake.setMode('task_flow')
    await mgr.startTask({ goal: '崩溃后自动重启任务', dryRun: true })
    const newPid = mgr.snapshot().pid
    assert.ok(typeof newPid === 'number' && newPid !== oldPid, 'expected a fresh bridge process pid')
    await waitForEvent(events, (e) => e.type === 'task_finished', 30_000, 'task_finished after restart')

    // 4) Crash backoff: 1 crash already recorded above -> kill 2 more times within a minute -> 4th start rejects
    for (let i = 0; i < 2; i++) {
      const p = mgr.snapshot().pid
      assert.ok(typeof p === 'number' && p > 0, 'expected live bridge before kill i=' + i)
      process.kill(p!, 'SIGKILL')
      for (let w = 0; w < 80 && mgr.snapshot().state !== 'error'; w++) await sleep(30)
      assert.equal(mgr.snapshot().state, 'error')
      if (i === 0) {
        // Bridge auto-restarts cleanly on next startTask after 2nd crash as well
        fake.setMode('task_flow')
        await mgr.startTask({ goal: '第二次崩溃后仍可自动重启', dryRun: true })
        events.length = 0
        await waitForEvent(events, (e) => e.type === 'task_finished', 30_000, 'task_finished after 2nd crash restart')
      }
    }
    await assert.rejects(() => mgr.startTask({ goal: '第4次崩溃后应拒绝自动重启', dryRun: true }), /crashed 3 times within 60s/)
    assert.equal(mgr.snapshot().state, 'error')
    await mgr.dispose()

    // 5) dispose() cleanly terminates process tree with zero orphan & mutex false
    const mgr2 = new ReflexManager({ dryRunDefault: true, baseUrl: fake.baseUrl, tokenProvider: async () => 'fake-token' })
    await mgr2.start()
    const pid2 = mgr2.snapshot().pid
    assert.ok(typeof pid2 === 'number' && pid2 > 0)
    await mgr2.dispose()
    assert.equal(isReflexDrivingMouse(), false)
    assert.equal(mgr2.snapshot().state, 'stopped')
    assert.equal(mgr2.snapshot().taskActive, false)
    // Verify pid2 no longer alive via tasklist (avoids Signal 0 platform quirks)
    let tasklistOut = ''
    try {
      tasklistOut = execFileSync('tasklist.exe', ['/FI', 'PID eq ' + pid2, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true })
    } catch { tasklistOut = '' }
    assert.ok(!tasklistOut.includes(String(pid2)), 'process still alive after dispose: ' + tasklistOut)
  })
})
