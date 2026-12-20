/**
 * Host-owned continuous co-watching.
 *
 * The observer is a separate, tool-restricted `co-watch` Session. The host owns the
 * clock, so silence or an invalid model reply never ends the watch. Only a strict
 * `SAY:` reply backed by an observed `screen_watch` call may reach the ball. Ordinary
 * observer text, screenshots, tool cards and failures never enter the main Session.
 */

export const CO_WATCH_PRESET = 'co-watch'
export const CO_WATCH_PROMPT = [
  '这是宿主发起的下一次陪看观察，不是用户的新对话。',
  '必须调用一次 screen_watch({seconds:12, quality:"low"}) 看当前屏幕。',
  '没有值得告诉用户的新情况，只输出 SILENT。',
  '确有重要变化或值得一起吐槽的内容，只输出一行 SAY: 后面接一两句口语（最多120字）。',
  '不要输出阶段总结，不要描述工具调用过程，不要执行其他动作。',
].join('\n')

export interface CoWatchBridge {
  create(agentPreset: string): Promise<string>
  cursor(sessionId: string): Promise<number>
  prompt(sessionId: string, text: string, signal: AbortSignal): Promise<void>
  wait(sessionId: string, afterSeq: number, timeoutMs: number, signal: AbortSignal): Promise<unknown>
  cancel(sessionId: string): Promise<void>
}

export interface CoWatchScheduler {
  set(callback: () => void, delayMs: number): unknown
  clear(handle: unknown): void
}

export interface CoWatchLimits {
  maxDurationMs: number
  maxCycles: number
  maxSessionCycles: number
  maxRemarks: number
  remarkCooldownMs: number
  waitTimeoutMs: number
}

export interface CoWatchStatus {
  active: boolean
  paused: boolean
  cycles: number
  remarks: number
  remainingMs: number
}

export type CoWatchObservation =
  | { kind: 'silent' }
  | { kind: 'say'; text: string }
  | { kind: 'invalid' }

/** Fail closed if the observer cannot be reduced to its single read-only tool. */
export function restrictCoWatchAgentTools(agent: unknown): void {
  const record = asRecord(agent)
  const ctx = asRecord(record?.ctx)
  const tools = asRecord(ctx?.tools)
  if (!tools || typeof tools.getAll !== 'function' || typeof tools.restrict !== 'function') {
    throw new Error('陪看观察器没有可限制的工具表')
  }
  const visible = (tools.getAll(agent) as readonly { name?: unknown }[])
    .map(entry => entry.name)
    .filter((name): name is string => typeof name === 'string')
  if (!visible.includes('screen_watch')) throw new Error('陪看观察器缺少 screen_watch')
  if (visible.every(name => name === 'screen_watch')) return
  const allowed = visible.filter(name => name === 'screen_watch')
  try {
    tools.restrict({ allow: allowed })
  } catch {
    tools.restrict({ deny: visible.filter(name => name !== 'screen_watch') })
  }
}

const DEFAULT_LIMITS: CoWatchLimits = {
  maxDurationMs: 2 * 60 * 60 * 1000,
  maxCycles: 240,
  maxSessionCycles: 8,
  maxRemarks: 30,
  remarkCooldownMs: 15_000,
  waitTimeoutMs: 45_000,
}

const systemScheduler: CoWatchScheduler = {
  set(callback, delayMs) {
    const timer = setTimeout(callback, delayMs)
    timer.unref?.()
    return timer
  },
  clear(handle) { clearTimeout(handle as ReturnType<typeof setTimeout>) },
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

function contentParts(value: unknown): unknown[] {
  if (Array.isArray(value)) return value
  return typeof value === 'string' ? [{ type: 'text', text: value }] : []
}

/** Parse settled output only; stream chunks and ordinary prose are not publishable. */
export function parseCoWatchObservation(value: unknown): CoWatchObservation {
  const output = asRecord(value)
  const nested = asRecord(output?.output)
  const records = Array.isArray(output?.records)
    ? output.records
    : Array.isArray(nested?.records) ? nested.records : []
  const assistantTexts: string[] = []
  let sawScreenWatch = false
  for (const row of records) {
    const record = asRecord(row)
    const event = asRecord(record?.event) ?? record
    if (!event) continue
    const data = asRecord(event.data)
    const eventType = typeof event.type === 'string' ? event.type : ''
    if (eventType === 'tool/call' && data?.name === 'screen_watch') sawScreenWatch = true
    if (eventType !== 'assistant/message' && eventType !== 'assistant/attempt') continue
    const message = asRecord(data?.message)
    const texts: string[] = []
    for (const rawPart of contentParts(message?.content)) {
      const part = asRecord(rawPart)
      if (!part) continue
      const name = typeof part.name === 'string' ? part.name : ''
      if ((part.type === 'tool-call' || part.type === 'tool_use') && name === 'screen_watch') {
        sawScreenWatch = true
      }
      if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) texts.push(part.text.trim())
    }
    if (texts.length > 0) assistantTexts.push(texts.join('\n').trim())
  }
  if (!sawScreenWatch || assistantTexts.length === 0) return { kind: 'invalid' }
  const finalText = assistantTexts.at(-1)?.trim() ?? ''
  if (finalText === 'SILENT') return { kind: 'silent' }
  const match = /^SAY\s*[:：]\s*([\s\S]+)$/.exec(finalText)
  if (!match) return { kind: 'invalid' }
  const text = (match[1] ?? '').replace(/\s+/g, ' ').trim()
  if (!text || text.length > 180) return { kind: 'invalid' }
  return { kind: 'say', text }
}

export class CoWatchController {
  private active = false
  private paused = false
  private epoch = 0
  private cycles = 0
  private remarks = 0
  private cyclesInSession = 0
  private consecutiveErrors = 0
  private startedAt = 0
  private lastRemarkAt = 0
  private observerId: string | undefined
  private timer: unknown
  private inFlight: Promise<void> | undefined
  private inFlightAbort: AbortController | undefined
  private readonly limits: CoWatchLimits
  private readonly now: () => number
  private readonly scheduler: CoWatchScheduler

  constructor(private readonly options: {
    bridge: CoWatchBridge
    isUserBusy(): boolean
    publish(text: string): boolean
    onStatus?(text: string): void
    log?(text: string): void
    now?(): number
    scheduler?: CoWatchScheduler
    limits?: Partial<CoWatchLimits>
  }) {
    this.now = options.now ?? Date.now
    this.scheduler = options.scheduler ?? systemScheduler
    this.limits = { ...DEFAULT_LIMITS, ...options.limits }
  }

  status(): CoWatchStatus {
    const elapsed = this.active ? this.now() - this.startedAt : 0
    return {
      active: this.active,
      paused: this.paused,
      cycles: this.cycles,
      remarks: this.remarks,
      remainingMs: this.active ? Math.max(0, this.limits.maxDurationMs - elapsed) : 0,
    }
  }

  start(): CoWatchStatus {
    if (this.active) return this.status()
    this.active = true
    this.paused = false
    this.epoch += 1
    this.cycles = 0
    this.remarks = 0
    this.cyclesInSession = 0
    this.consecutiveErrors = 0
    this.lastRemarkAt = 0
    this.startedAt = this.now()
    this.kick(0)
    return this.status()
  }

  /** Explicit stop ends the session. It is safe while the main Orb turn is idle. */
  stop(): void {
    if (!this.active && this.observerId === undefined) return
    this.active = false
    this.paused = false
    this.epoch += 1
    this.invalidateObserver()
  }

  /** A user command pauses observation immediately; late output cannot cross this epoch. */
  yieldForUser(): void {
    if (!this.active || this.paused) return
    this.paused = true
    this.epoch += 1
    this.invalidateObserver()
  }

  resume(): void {
    if (!this.active || !this.paused) return
    this.paused = false
    this.epoch += 1
    this.kick(250)
  }

  /** Tests and hosts can await the currently in-flight inspection, not a queued timer. */
  async whenSettled(): Promise<void> {
    await this.inFlight
  }

  private valid(epoch: number): boolean {
    return this.active && !this.paused && this.epoch === epoch
  }

  private invalidateObserver(): void {
    if (this.timer !== undefined) {
      this.scheduler.clear(this.timer)
      this.timer = undefined
    }
    this.inFlightAbort?.abort(new Error('陪看已让给用户'))
    this.inFlightAbort = undefined
    const id = this.observerId
    this.observerId = undefined
    this.cyclesInSession = 0
    if (id !== undefined) {
      void this.options.bridge.cancel(id).catch((error: unknown) => {
        this.options.log?.(`co-watch cancel failed: ${messageOf(error)}`)
      })
    }
  }

  private kick(delayMs: number): void {
    if (!this.active || this.paused || this.timer !== undefined) return
    const epoch = this.epoch
    this.timer = this.scheduler.set(() => {
      this.timer = undefined
      this.inFlight = this.runCycle(epoch)
      const flight = this.inFlight
      void flight.finally(() => {
        if (this.inFlight === flight) this.inFlight = undefined
      })
    }, delayMs)
  }

  private async runCycle(epoch: number): Promise<void> {
    if (!this.valid(epoch)) return
    if (this.options.isUserBusy()) {
      this.kick(750)
      return
    }
    const status = this.status()
    if (status.cycles >= this.limits.maxCycles || status.remainingMs <= 0) {
      this.stop()
      this.options.onStatus?.('陪看到达本轮预算，已经停下；重新开始会重置预算。')
      return
    }
    this.cycles += 1
    let delayMs = 500
    let controller: AbortController | undefined
    try {
      if (this.observerId === undefined || this.cyclesInSession >= this.limits.maxSessionCycles) {
        if (this.observerId !== undefined) {
          await this.options.bridge.cancel(this.observerId).catch(() => undefined)
          this.observerId = undefined
        }
        this.observerId = await this.options.bridge.create(CO_WATCH_PRESET)
        this.cyclesInSession = 0
      }
      const sessionId = this.observerId
      if (sessionId === undefined) throw new Error('陪看观察会话没有建立')
      controller = new AbortController()
      this.inFlightAbort = controller
      const cursor = await this.options.bridge.cursor(sessionId)
      if (!this.valid(epoch)) return
      await this.options.bridge.prompt(sessionId, CO_WATCH_PROMPT, controller.signal)
      this.cyclesInSession += 1
      const result = await this.options.bridge.wait(sessionId, cursor, this.limits.waitTimeoutMs, controller.signal)
      const completion = asRecord(result)
      const reason = completion?.reason
      const waitState = asRecord(completion?.state)
      if ((reason !== undefined && reason !== 'idle') || waitState?.running === true) {
        await this.options.bridge.cancel(sessionId).catch(() => undefined)
        if (this.observerId === sessionId) this.observerId = undefined
        this.cyclesInSession = 0
        throw new Error(`观察未正常收尾（${String(reason ?? 'running')}），已取消`)
      }
      if (!this.valid(epoch) || this.options.isUserBusy()) return
      const observation = parseCoWatchObservation(result)
      const now = this.now()
      const cooled = now - this.lastRemarkAt >= this.limits.remarkCooldownMs
      if (observation.kind === 'say' && cooled && this.remarks < this.limits.maxRemarks) {
        if (this.options.publish(observation.text)) {
          this.remarks += 1
          this.lastRemarkAt = now
        }
      }
      this.consecutiveErrors = 0
    } catch (error) {
      if (!this.valid(epoch) || controller?.signal.aborted === true) return
      this.consecutiveErrors += 1
      delayMs = Math.min(30_000, 1000 * 2 ** Math.min(this.consecutiveErrors, 5))
      this.options.log?.(`co-watch inspection failed (${this.consecutiveErrors}): ${messageOf(error)}`)
    } finally {
      if (this.inFlightAbort === controller) this.inFlightAbort = undefined
      if (this.valid(epoch)) this.kick(delayMs)
    }
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
