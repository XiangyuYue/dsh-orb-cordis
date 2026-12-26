/**
 * 阿岚与 MiniSkydive 实时反射引擎之间的宿主桥接层。
 *
 * 设计原则：
 * - 灵魂只有一个阿岚：本模块只做路由分发、进度/结果气泡、单声道语音播报和结果上下文回写。
 * - Python 引擎懒启动：只有真正下发桌面实时任务（start/forward）才会 spawn Python，平时零子进程。
 * - 不静态依赖 `./reflex/*`：默认通过动态 import 加载任务 A 的实现，测试用窄接口 stub 注入即可独立跑通。
 * - 用户 final 文本只走 `handleUserText` 一条路径；`onAsrPartial` 只转发非 final partial，绝不发 final。
 */

export interface ReflexStartOptions {
  goal: string
  memoryDigest?: string
  dryRun?: boolean
  allowedWindowTitles?: string[]
  maxDurationMs?: number
}

export interface ReflexManagerStatus {
  state: 'stopped' | 'starting' | 'idle' | 'running' | 'paused' | 'error'
  running: boolean
  taskActive: boolean
  paused: boolean
  pid?: number
  lastError?: string
  lastTtftMs?: number
  actionsDone: number
  startedAt?: number
}

export interface ReflexOrbEvent {
  type: 'task_started' | 'progress' | 'speech' | 'action' | 'task_finished' | 'state_changed' | 'error'
  text?: string
  summary?: string
  ttftMs?: number
  actionsDone?: number
  [key: string]: unknown
}

export type ReflexRoute =
  | { kind: 'normal' }
  | { kind: 'start'; goal: string }
  | { kind: 'stop' }
  | { kind: 'pause' }
  | { kind: 'resume' }
  | { kind: 'forward'; text: string; partial: boolean }

export interface SecureRegionRect {
  x: number
  y: number
  width: number
  height: number
}

export type SecureRegionsProvider = (hwnd: number) => Promise<Array<SecureRegionRect>>

/** 与任务 A `ReflexManager` 公共方法一一对应的结构窄接口（`ReflexManager` 实例天然可赋值）。 */
export interface ReflexManagerLike {
  start(): Promise<void>
  startTask(options: ReflexStartOptions): Promise<void>
  sendPartial(text: string): Promise<void>
  sendFinal(text: string): Promise<void>
  stop(reason?: string): Promise<void>
  pause(paused: boolean): Promise<void>
  status(): Promise<ReflexManagerStatus>
  snapshot(): ReflexManagerStatus
  isTaskActive(): boolean
  dispose(): Promise<void>
}

export type ReflexRouteDecider = (
  text: string,
  opts: { reflexActive: boolean; enabled: boolean; source?: string },
) => ReflexRoute | Promise<ReflexRoute>

/** 由 `orb.ts` 用箭头闭包实现的宿主适配接口，避免暴露 `OrbRuntime` 私有方法类型。 */
export interface OrbHostHooks {
  isMainTurnRunning(): boolean
  cancelMainTurn(): Promise<void>
  publishUser(text: string): void
  publishAssistant(text: string, opts?: { stream?: boolean }): void
  /** 用固定 blockKey 做 upsert（`block(key, 'assistant', text, false, 'set', ..., silent=true, forceResponse=true)`）。 */
  updateAssistantBlock?(blockKey: string, text: string): void
  /** 只播短句；宿主实现负责走 `speakExternal`（本身校验 TTS 队列开关与静音锁）。 */
  speak(text: string): void
  getMemoryDigest(): string
  isVoiceTtsEnabled(): boolean
  recordMemoryNote?(text: string): void
  secureRegionsProvider?: SecureRegionsProvider
}

export interface ReflexBridgeDeps {
  /** 注入的 manager（测试或高级调用方）。缺省时首次需要才动态 import `ReflexManager` 创建。 */
  manager?: ReflexManagerLike
  /** 自定义默认 manager 工厂（默认 `new ReflexManager({ onEvent, dryRunDefault: false })`）。 */
  managerFactory?: (opts: {
    onEvent: (event: ReflexOrbEvent) => void
    dryRunDefault: boolean
    secureRegionsProvider?: SecureRegionsProvider
  }) => ReflexManagerLike | Promise<ReflexManagerLike>
  /** 注入的路由函数；缺省动态 import `./reflex/reflex-router.ts` 的 `decideReflexRoute`。 */
  decideRoute?: ReflexRouteDecider
  /** 测试时钟；默认 `Date.now`。 */
  now?: () => number
  /** 默认 true；环境变量 `DSH_ORB_REFLEX_DISABLE=1` 可临时强制关闭。 */
  enabled?: boolean
  /** 单个反射任务最长运行时间，默认 10 分钟。 */
  maxDurationMs?: number
  /** `start` 与 `startTask` 的总超时，默认 15s。 */
  startTimeoutMs?: number
  hooks?: OrbHostHooks
}

export interface ReflexHandleResult {
  handled: boolean
  message?: string
}

const PARTIAL_MIN_CHARS = 4
const PARTIAL_THROTTLE_MS = 300
const SPEECH_TTS_INTERVAL_MS = 2_000
const SAME_SPEECH_DEDUPE_MS = 10_000
const ERROR_TTS_COOLDOWN_MS = 15_000
const DEFAULT_MAX_DURATION_MS = 10 * 60 * 1000
const DEFAULT_START_TIMEOUT_MS = 15_000
const COMMAND_TIMEOUT_MS = 8_000
const MAX_MEMORY_DIGEST_CHARS = 1_500
const MAX_RESULT_CHARS = 300

function withTimeout<T>(work: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(label + '超时（' + Math.round(ms / 1000) + ' 秒未响应）'))
    }, ms)
    if (typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref()
    work.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

/** 压成一行并截断，保证气泡/播报短小而口语化。 */
export function clipInline(text: string, maxChars: number): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= maxChars ? flat : flat.slice(0, Math.max(1, maxChars - 1)).trimEnd() + '…'
}

/** 脱敏错误摘要：绝不把 Bearer/token/key 样式字符串写进气泡、日志或播报。 */
export function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : String(error)
  const scrubbed = raw
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer ***')
    .replace(/(?:token|secret|password|api[_-]?key|authorization)\s*[:=]\s*[^\s,;]+/gi, (m) => m.replace(/[:=].*$/, '=***'))
    .replace(/\b(sk|ak|api[_-]?key)[-_][A-Za-z0-9_-]{8,}\b/gi, '$1-***')
    .replace(/[A-Za-z0-9_-]{32,}/g, '***')
  return clipInline(scrubbed || '未知错误', 160)
}

function defaultStatus(): ReflexManagerStatus {
  return { state: 'stopped', running: false, taskActive: false, paused: false, actionsDone: 0 }
}

export class ReflexOrbBridge {
  public enabled: boolean
  public activeTaskGoal = ''
  public lastGoal = ''
  public lastForwardedPartial = ''
  public forwardedPartialText = ''
  public lastPartialAt = Number.NEGATIVE_INFINITY
  public eventCounter = 0
  /** 最近 3 条引擎结果摘要（每条 ≤300 字），供查看与调试。 */
  public readonly recentResults: string[] = []

  private readonly deps: ReflexBridgeDeps
  private readonly hooks: OrbHostHooks
  private readonly now: () => number
  private readonly maxDurationMs: number
  private readonly startTimeoutMs: number

  private managerInstance: ReflexManagerLike | undefined
  private managerStartPromise: Promise<void> | undefined
  private routerPromise: Promise<ReflexRouteDecider> | undefined

  private taskStartSeq = 0
  private progressBlockKey: string | undefined
  private actionsDoneCount = 0
  private lastTtftMs: number | undefined
  private taskClosed = false
  private lastBlockText = new Map<string, string>()

  private lastSpeechAt = Number.NEGATIVE_INFINITY
  private lastSpokenText = ''
  private lastErrorSpeakAt = Number.NEGATIVE_INFINITY
  private unreadResults: string[] = []
  private disposed = false
  private disposePromise: Promise<void> | undefined

  constructor(deps: ReflexBridgeDeps, hooks?: OrbHostHooks) {
    const resolvedHooks = hooks ?? deps.hooks
    if (!resolvedHooks) throw new Error('ReflexOrbBridge requires OrbHostHooks')
    this.deps = deps
    this.hooks = resolvedHooks
    this.enabled = deps.enabled ?? true
    this.now = deps.now ?? (() => Date.now())
    this.maxDurationMs = deps.maxDurationMs ?? DEFAULT_MAX_DURATION_MS
    this.startTimeoutMs = deps.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS
    if (deps.manager) this.managerInstance = deps.manager
  }

  /** 异步工厂（不 spawn Python，Python 只在真正 start/forward 时懒启动）。 */
  static async create(deps: ReflexBridgeDeps, hooks?: OrbHostHooks): Promise<ReflexOrbBridge> {
    return new ReflexOrbBridge(deps, hooks)
  }

  setEnabled(enabled: boolean): void {
    this.enabled = enabled
  }

  isEnabled(): boolean {
    return this.enabled && process.env.DSH_ORB_REFLEX_DISABLE !== '1' && !this.disposed
  }

  /** 懒创建并启动底层 ReflexManager（幂等，并发共享同一个启动 Promise）。 */
  async ensureStarted(): Promise<void> {
    if (this.disposed) throw new Error('反射桥已销毁')
    const manager = await this.ensureManager()
    if (!this.managerStartPromise) {
      this.managerStartPromise = Promise.resolve()
        .then(() => manager.start())
        .catch((error: unknown) => {
          this.managerStartPromise = undefined
          throw error
        })
    }
    await this.managerStartPromise
  }

  private async ensureManager(): Promise<ReflexManagerLike> {
    if (this.managerInstance) return this.managerInstance
    if (this.deps.manager) {
      this.managerInstance = this.deps.manager
      return this.managerInstance
    }
    const secureRegions = this.hooks.secureRegionsProvider
    const opts = {
      onEvent: (event: ReflexOrbEvent) => { this.handleEngineEvent(event) },
      dryRunDefault: false,
      ...(secureRegions ? { secureRegionsProvider: secureRegions } : {}),
    }
    if (this.deps.managerFactory) {
      this.managerInstance = await this.deps.managerFactory(opts)
      return this.managerInstance
    }
    const mod = await import('./reflex/reflex-manager.ts')
    const Ctor = mod.ReflexManager as unknown as new (options: typeof opts) => ReflexManagerLike
    this.managerInstance = new Ctor(opts)
    return this.managerInstance
  }

  /** 已创建的 manager（绝不为了 stop/pause/dispose 而临时 spawn 一个新引擎）。 */
  private existingManager(): ReflexManagerLike | undefined {
    return this.managerInstance ?? this.deps.manager
  }

  private async getDecider(): Promise<ReflexRouteDecider> {
    if (this.deps.decideRoute) return this.deps.decideRoute
    if (!this.routerPromise) {
      this.routerPromise = import('./reflex/reflex-router.ts')
        .then((mod) => mod.decideReflexRoute as unknown as ReflexRouteDecider)
        .catch((error: unknown) => {
          this.routerPromise = undefined
          throw error
        })
    }
    return await this.routerPromise
  }

  snapshot(): ReflexManagerStatus {
    try {
      return this.existingManager()?.snapshot() ?? defaultStatus()
    } catch {
      return defaultStatus()
    }
  }

  isActive(): boolean {
    try {
      const manager = this.existingManager()
      if (!manager) return false
      return Boolean(manager.isTaskActive()) || manager.snapshot()?.taskActive === true
    } catch {
      return false
    }
  }

  isPaused(): boolean {
    return this.snapshot().paused === true
  }

  /**
   * 用户最终文本统一入口（`onPrompt`、`interjectCommand` 调用）。
   * 返回 `handled: false` 时调用方必须继续走原主 LLM 流程——这就是引擎干活时主会话照常聊天的关键。
   */
  async handleUserText(text: string, source: string): Promise<ReflexHandleResult> {
    if (this.disposed) return { handled: false }
    const trimmed = text.trim()
    if (!trimmed) return { handled: false }

    let decision: ReflexRoute
    try {
      const decide = await this.getDecider()
      decision = await decide(trimmed, {
        reflexActive: this.isActive(),
        enabled: this.isEnabled(),
        source,
      })
    } catch (error) {
      console.error(`dsh-orb: reflex router unavailable: ${safeErrorMessage(error)}`)
      return { handled: false }
    }

    if (!decision || decision.kind === 'normal') return { handled: false }
    switch (decision.kind) {
      case 'start': return await this.handleStart(decision.goal, trimmed)
      case 'stop': return await this.handleStop()
      case 'pause': return await this.handlePause(true)
      case 'resume': return await this.handlePause(false)
      case 'forward': return await this.handleForward(decision.text)
      default: return { handled: false }
    }
  }

  private async handleStart(goal: string, originalText: string): Promise<ReflexHandleResult> {
    const cleanGoal = goal.trim()
    if (!cleanGoal) return { handled: false }

    // 引擎接手鼠标前先停掉主会话正在跑的 turn（老 act_batch 可能还在点鼠标）。
    try {
      if (this.hooks.isMainTurnRunning()) {
        await withTimeout(this.hooks.cancelMainTurn(), 10_000, '停止主会话旧回合')
      }
    } catch (error) {
      console.error(`dsh-orb: reflex pre-start cancelMainTurn failed: ${safeErrorMessage(error)}`)
    }

    // user 气泡统一由 bridge 发（orb.ts 在 handled=true 时不再重复发）。
    this.hooks.publishUser(originalText)

    this.lastGoal = cleanGoal
    this.activeTaskGoal = cleanGoal
    this.taskClosed = false
    this.taskStartSeq += 1
    this.progressBlockKey = 'reflex-status-' + this.taskStartSeq
    this.actionsDoneCount = 0
    this.lastTtftMs = undefined
    this.lastForwardedPartial = ''
    this.forwardedPartialText = ''
    this.lastPartialAt = Number.NEGATIVE_INFINITY

    let memoryDigest = ''
    try {
      memoryDigest = (this.hooks.getMemoryDigest() || '').slice(0, MAX_MEMORY_DIGEST_CHARS)
    } catch {
      memoryDigest = ''
    }

    try {
      await withTimeout((async () => {
        await this.ensureStarted()
        const manager = this.existingManager()
        if (!manager) throw new Error('ReflexManager 未就绪')
        await manager.startTask({
          goal: cleanGoal,
          memoryDigest,
          dryRun: false,
          maxDurationMs: this.maxDurationMs,
        })
      })(), this.startTimeoutMs, '实时反射引擎启动')
    } catch (error) {
      this.activeTaskGoal = ''
      const msg = '反射引擎没能启动：' + safeErrorMessage(error)
      this.hooks.publishAssistant(msg)
      this.safeSpeak('反射引擎没启动起来')
      return { handled: true, message: msg }
    }

    const ack = '好，屏幕交给我，我去操作「' + clipInline(cleanGoal, 20) + '」，你随时可以跟我说话或者喊停。'
    this.hooks.publishAssistant(ack)
    this.safeSpeak('好，我来操作，随时喊停')
    return { handled: true, message: ack }
  }

  private async handleStop(): Promise<ReflexHandleResult> {
    const manager = this.existingManager()
    if (manager) {
      try {
        await withTimeout(manager.stop('user_stop'), COMMAND_TIMEOUT_MS, '停止实时操作')
      } catch (error) {
        console.error(`dsh-orb: reflex stop failed: ${safeErrorMessage(error)}`)
      }
    }
    this.activeTaskGoal = ''
    this.taskClosed = true
    const ack = '停啦，鼠标已经松开，我先不动。'
    if (this.progressBlockKey) {
      this.updateOrCreateAssistantBlock(this.progressBlockKey, '⏹ 已停止 · 鼠标已松开')
    }
    this.hooks.publishAssistant(ack)
    this.safeSpeak('停了')
    return { handled: true, message: ack }
  }

  private async handlePause(paused: boolean): Promise<ReflexHandleResult> {
    const manager = this.existingManager()
    if (manager) {
      try {
        await withTimeout(manager.pause(paused), COMMAND_TIMEOUT_MS, paused ? '暂停实时操作' : '继续实时操作')
      } catch (error) {
        const msg = (paused ? '暂停' : '继续') + '指令没送到引擎：' + safeErrorMessage(error)
        this.hooks.publishAssistant(msg)
        return { handled: true, message: msg }
      }
    }
    const ack = paused ? '先暂停在这儿了，你说继续我就接着干。' : '好，接着来。'
    this.hooks.publishAssistant(ack)
    this.safeSpeak(paused ? '暂停了' : '继续')
    return { handled: true, message: ack }
  }

  private async handleForward(text: string): Promise<ReflexHandleResult> {
    const clean = text.trim()
    if (!clean) return { handled: false }
    try {
      const manager = this.existingManager() ?? await this.ensureManager()
      await withTimeout(manager.sendFinal(clean), COMMAND_TIMEOUT_MS, '转达调整指令')
    } catch (error) {
      const msg = '调整指令没送到：' + safeErrorMessage(error)
      this.hooks.publishAssistant(msg)
      return { handled: true, message: msg }
    }
    this.lastForwardedPartial = ''
    this.forwardedPartialText = ''
    // 只上屏不 TTS：避免每句改向都插播语音打断节奏。
    this.hooks.publishAssistant('收到，按你说的调整：' + clipInline(clean, 60))
    return { handled: true, message: '已转达' }
  }

  /**
   * ASR 非 final partial 钩子：只转发给引擎 `sendPartial`，绝不调 `sendFinal`。
   * final 统一由 `onPrompt` / `interjectCommand` → `handleUserText` 走唯一路径，防止同一句发两次。
   */
  onAsrPartial(text: string): void {
    try {
      if (this.disposed || !this.isActive() || this.isPaused()) return
      const trimmed = text.trim()
      if (trimmed.length < PARTIAL_MIN_CHARS) return
      const now = this.now()
      if (now - this.lastPartialAt < PARTIAL_THROTTLE_MS) return
      if (trimmed === this.lastForwardedPartial) return
      this.lastPartialAt = now
      this.lastForwardedPartial = trimmed
      this.forwardedPartialText = trimmed
      const manager = this.existingManager()
      if (!manager) return
      void manager.sendPartial(trimmed).catch(() => {})
    } catch {
      // partial 是高频旁路，任何异常都静默吞掉，绝不影响语音识别与打断。
    }
  }

  /** 引擎 `onEvent` 回调入口：气泡 upsert、受控 TTS 与结果上下文回写。 */
  handleEngineEvent(event: ReflexOrbEvent): void {
    try {
      if (this.disposed || !event) return
      this.eventCounter += 1
      switch (event.type) {
        case 'task_started': {
          this.taskClosed = false
          this.actionsDoneCount = typeof event.actionsDone === 'number' ? event.actionsDone : 0
          const label = this.activeTaskGoal || event.text || event.summary || this.lastGoal || '桌面任务'
          this.updateOrCreateAssistantBlock(
            this.ensureProgressKey(),
            '⚡ 开始操作：' + clipInline(label, 60) + '（说“停”随时终止）',
          )
          return
        }
        case 'progress':
        case 'action': {
          // 任务已结束后的迟到事件不复活进度气泡。
          if (this.taskClosed && !this.isActive()) return
          if (typeof event.ttftMs === 'number' && Number.isFinite(event.ttftMs)) this.lastTtftMs = event.ttftMs
          if (typeof event.actionsDone === 'number' && Number.isFinite(event.actionsDone)) {
            this.actionsDoneCount = event.actionsDone
          } else if (event.type === 'action') {
            this.actionsDoneCount += 1
          }
          const ttftPart = this.lastTtftMs !== undefined
            ? '，上次首字 ' + (this.lastTtftMs / 1000).toFixed(1) + 's'
            : ''
          this.updateOrCreateAssistantBlock(
            this.ensureProgressKey(),
            '⚡ 操作中（已执行 ' + this.actionsDoneCount + ' 步' + ttftPart + '）· 说“停”随时终止',
          )
          return
        }
        case 'speech': {
          const text = (event.text ?? event.summary ?? '').trim()
          if (!text) return
          // 引擎明确想说的话：气泡照发；语音尊重 TTS 开关并做 ≥2s 间隔与去重节流。
          this.hooks.publishAssistant(text)
          if (!this.voiceEnabled()) return
          const now = this.now()
          if (now - this.lastSpeechAt < SPEECH_TTS_INTERVAL_MS) return
          if (text === this.lastSpokenText && now - this.lastSpeechAt < SAME_SPEECH_DEDUPE_MS) return
          this.lastSpeechAt = now
          this.lastSpokenText = text
          this.safeSpeak(text)
          return
        }
        case 'task_finished': {
          const summary = (event.summary || event.text || '任务已结束').trim()
          const safeSummary = safeErrorMessage(summary)
          const steps = typeof event.actionsDone === 'number' ? event.actionsDone : this.actionsDoneCount
          const goalLabel = clipInline(this.activeTaskGoal || this.lastGoal || '桌面操作', 40)
          const stRaw = (event as Record<string, unknown>).status
          const status = typeof stRaw === 'string' ? stRaw : 'completed'
          this.taskClosed = true
          if (status === 'completed') {
            const finalBubble = '✅ 操作完成：' + clipInline(summary, 240) + '（目标：' + goalLabel + '，共执行 ' + steps + ' 步）'
            this.updateOrCreateAssistantBlock(this.ensureProgressKey(), finalBubble)
            const resultLine = ('实时操作「' + goalLabel + '」结束：' + summary + '（共执行 ' + steps + ' 步）').slice(0, MAX_RESULT_CHARS)
            this.recordResult(resultLine)
            if (this.voiceEnabled()) {
              const now = this.now()
              const speakText = clipInline(summary, 60)
              const isDup = speakText === this.lastSpokenText && now - this.lastSpeechAt < SAME_SPEECH_DEDUPE_MS
              if (speakText && !isDup && (now - this.lastSpeechAt >= SPEECH_TTS_INTERVAL_MS || summary !== this.lastSpokenText)) {
                this.lastSpeechAt = now
                this.lastSpokenText = speakText
                this.safeSpeak(speakText)
              }
            }
          } else if (status === 'cancelled') {
            const finalBubble = '⏹ 实时操作已停止：' + clipInline(summary, 120) + '（目标：' + goalLabel + '）'
            this.updateOrCreateAssistantBlock(this.ensureProgressKey(), finalBubble)
            const resultLine = ('实时操作「' + goalLabel + '」已停止：' + summary + '（共执行 ' + steps + ' 步）').slice(0, MAX_RESULT_CHARS)
            this.recordResult(resultLine)
          } else {
            const finalBubble = '⚠️ 实时操作没完成：' + clipInline(safeSummary, 200) + '（目标：' + goalLabel + '）'
            this.updateOrCreateAssistantBlock(this.ensureProgressKey(), finalBubble)
            console.error('[dsh-orb reflex] task_finished status=' + status + ' summary=' + safeSummary.slice(0, 200))
            const resultLine = ('实时操作「' + goalLabel + '」未完成（' + status + '）：' + safeSummary.slice(0, 200)).slice(0, MAX_RESULT_CHARS)
            this.recordResult(resultLine)
            const now = this.now()
            if (this.voiceEnabled() && now - this.lastErrorSpeakAt >= ERROR_TTS_COOLDOWN_MS) {
              this.lastErrorSpeakAt = now
              this.lastSpeechAt = now
              const cnRun = summary.match(/[\u4e00-\u9fa5][\u4e00-\u9fa5\uff0c\u3001\u3002\uff1a\uff1b\d]{0,38}/)?.[0] ?? ''
              const speakText = ('这次操作没完成，' + (cnRun || '具体原因显示在球上了')).slice(0, 60)
              this.lastSpokenText = speakText
              this.safeSpeak(speakText)
            }
          }
          this.activeTaskGoal = ''
          return
        }
        case 'error': {
          const rawErr = event.text || event.summary || (typeof event.error === 'string' ? event.error : '') || '未知错误'
          const errText = safeErrorMessage(rawErr)
          const goalLabel = clipInline(this.activeTaskGoal || this.lastGoal || '桌面操作', 40)
          this.taskClosed = true
          const errBubble = '⚠️ 实时操作停下来了：' + errText
          if (this.progressBlockKey) {
            this.updateOrCreateAssistantBlock(this.progressBlockKey, errBubble)
          } else {
            this.hooks.publishAssistant(errBubble)
          }
          this.recordResult(('实时操作「' + goalLabel + '」中途出错停止：' + errText).slice(0, MAX_RESULT_CHARS))
          const now = this.now()
          if (this.voiceEnabled() && now - this.lastErrorSpeakAt >= ERROR_TTS_COOLDOWN_MS) {
            this.lastErrorSpeakAt = now
            this.lastSpeechAt = now
            this.safeSpeak('操作中途停下来了')
          }
          this.activeTaskGoal = ''
          return
        }
        case 'state_changed':
        default:
          return
      }
    } catch (error) {
      console.error(`dsh-orb: reflex onEvent failed: ${safeErrorMessage(error)}`)
    }
  }

  /**
   * 取出尚未交给主会话模型的引擎结果摘要背景（消费型，取一次即清空未读）。
   * 由 `orb.ts` 拼进 `submitPrompt` 的 `snapshotBlock`（`joinUserAndMemory` 尾部），
   * 因此：① 主 LLM 能在 session 历史里自然看到并回答“刚才做到哪了”；
   * ② `stripMemorySnapshot` 会把整段从 UI 用户气泡/日记/历史预览里剥掉，用户气泡始终干净。
   */
  drainModelContextNote(): string {
    if (this.unreadResults.length === 0) return ''
    const items = this.unreadResults.splice(0, this.unreadResults.length)
    const lines = items.slice(-3).map((line) => '- ' + line)
    return [
      '[dsh-orb 实时反射手后台回报 · 插件注入，不是用户刚说的话]',
      '以下是桌面实时操作引擎刚结束的进展/结果。用户问“刚才做到哪了/结果如何/为什么停了”时据此如实回答，不用重新查工具：',
      ...lines,
    ].join('\n')
  }

  /** 非消费地查看最近结果摘要（测试与诊断用）。 */
  peekRecentResults(): string[] {
    return [...this.recentResults]
  }

  private recordResult(line: string): void {
    this.recentResults.push(line)
    while (this.recentResults.length > 3) this.recentResults.shift()
    this.unreadResults.push(line)
    while (this.unreadResults.length > 5) this.unreadResults.shift()
    try {
      this.hooks.recordMemoryNote?.(line)
    } catch {
      // 可选的记忆钩子失败不影响主流程。
    }
  }

  private ensureProgressKey(): string {
    if (!this.progressBlockKey) {
      this.taskStartSeq += 1
      this.progressBlockKey = 'reflex-status-' + this.taskStartSeq
    }
    return this.progressBlockKey
  }

  /** 同 key 幂等 upsert，文本未变不重复下发。 */
  updateOrCreateAssistantBlock(blockKey: string, text: string): void {
    if (this.lastBlockText.get(blockKey) === text) return
    this.lastBlockText.set(blockKey, text)
    if (this.lastBlockText.size > 20) {
      const oldest = this.lastBlockText.keys().next().value
      if (oldest !== undefined) this.lastBlockText.delete(oldest)
    }
    if (this.hooks.updateAssistantBlock) {
      this.hooks.updateAssistantBlock(blockKey, text)
    } else {
      this.hooks.publishAssistant(text)
    }
  }

  private voiceEnabled(): boolean {
    try {
      return this.hooks.isVoiceTtsEnabled()
    } catch {
      return false
    }
  }

  private safeSpeak(text: string): void {
    try {
      if (!this.voiceEnabled()) return
      const short = clipInline(text, 80)
      if (short) this.hooks.speak(short)
    } catch {
      // 语音播报失败不能影响引擎控制链路。
    }
  }

  /** 幂等销毁：只清理已创建的 manager，绝不为了 dispose 新拉起 Python。 */
  async dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    this.activeTaskGoal = ''
    this.unreadResults = []
    this.disposePromise = (async () => {
      const manager = this.existingManager()
      if (manager) {
        try {
          await manager.dispose()
        } catch (error) {
          console.error(`dsh-orb: reflex manager dispose failed: ${safeErrorMessage(error)}`)
        }
      }
    })()
    return this.disposePromise
  }
}
