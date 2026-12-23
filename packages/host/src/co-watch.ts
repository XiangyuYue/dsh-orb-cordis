/**
 * Host-owned continuous co-watching.
 *
 * The observer is a separate, tool-restricted `co-watch` Session. The host owns the
 * clock, so silence or an invalid model reply never ends the watch. Only a `SAY:` reply
 * (or a short natural spoken line) backed by an observed `screen_watch` call may reach the ball.
 * Ordinary observer text, screenshots, tool cards and failures never enter the main Session.
 */

export const CO_WATCH_PRESET = 'co-watch'
export const CO_WATCH_PROMPT = [
  '这是宿主发起的下一次陪看观察（你在陪用户看视频或看他玩游戏）。',
  '必须调用一次 screen_watch({seconds:8, quality:"low"}) 看当前屏幕变化。',
  '像朋友坐在旁边看片/看打游戏：遇到精彩、搞笑、下饭、翻车、高能、卡关或明显剧情变化，就简短接一句话；画面平淡没新意思就安静。',
  '没有值得说的只输出一行 SILENT；想说的话只输出一行 SAY: 一句简短口语（控制在 60 字以内，别用 Markdown，别自称在看屏幕，别描述工具调用）。',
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
  invalid: number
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
  maxDurationMs: 4 * 60 * 60 * 1000,
  maxCycles: 1200,
  maxSessionCycles: 32,
  maxRemarks: 200,
  remarkCooldownMs: 18_000,
  waitTimeoutMs: 45_000,
}

/** Idle time after which a stale pause heals on its own. */
const PAUSED_RESUME_AFTER_MS = 2500
/** A paused controller only arms this cheap liveness tick; it never calls the model. */
const PAUSED_POLL_MS = 1000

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

interface SettledAssistantOutput {
  sawScreenWatch: boolean
  finalText: string
}

/** Read the settled observer output without interpreting it. */
function readAssistantOutput(value: unknown): SettledAssistantOutput {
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
  return { sawScreenWatch, finalText: assistantTexts.at(-1) ?? '' }
}

/** Strip presentation wrappers the model adds around an otherwise valid marker. */
function cleanObservationText(raw: string): string {
  let text = raw.trim()
  if (text.startsWith('```')) {
    const firstBreak = text.indexOf('\n')
    if (firstBreak !== -1) text = text.slice(firstBreak + 1)
    if (text.endsWith('```')) text = text.slice(0, -3)
    text = text.trim()
  }
  // Fences, inline code and bold wrappers are presentation, never part of a remark.
  text = text.replace(/`+/g, '').replace(/\*\*/g, '')
  if (text.startsWith('__') && text.endsWith('__') && text.length > 4) text = text.slice(2, -2)
  const pairs: Record<string, string> = { '「': '」', '『': '』', '“': '”', '‘': '’', '"': '"', "'": "'" }
  for (let pass = 0; pass < 8; pass += 1) {
    text = text.trim()
    const closing = pairs[text[0] ?? '']
    if (closing !== undefined && text.length >= 2 && text.endsWith(closing)) {
      text = text.slice(1, -closing.length).trim()
      continue
    }
    break
  }
  return text.trim()
}

/** Parse settled output only; stream chunks and ordinary prose are not publishable. */
export function parseCoWatchObservation(value: unknown): CoWatchObservation {
  const { sawScreenWatch, finalText: raw } = readAssistantOutput(value)
  if (!sawScreenWatch || !raw.trim()) return { kind: 'invalid' }
  const finalText = cleanObservationText(raw)
  if (!finalText) return { kind: 'invalid' }
  if (/^SILENT\b[\s.。!！~～]*$/i.test(finalText)) return { kind: 'silent' }
  if (finalText.length <= 20 && /SILENT/i.test(finalText)) {
    // Parentheses, separators and punctuation around SILENT are not a remark.
    const remainder = finalText.replace(/SILENT/gi, '').replace(/[\s.。!！~～…、,，:：;；()（）\[\]【】<>《》「」『』“”‘’"'`*_\-—–]/g, '')
    if (remainder.length === 0) return { kind: 'silent' }
  }
  const bracketed = /^[【\[]\s*SAY\s*[】\]]\s*([\s\S]*)$/i.exec(finalText)
  const marker = bracketed ?? /^SAY(?![A-Za-z])\s*([\s\S]*)$/i.exec(finalText)
  if (marker) {
    // Consume an explicit separator once; never let the optional prefix swallow it as speech.
    let body = (marker[1] ?? '').trimStart()
    if (/^[:：\-–—]/.test(body)) body = body.slice(1).trimStart()
    if (!body) return { kind: 'invalid' }
    let text = cleanObservationText(body).replace(/\s+/g, ' ').trim()
    if (!text) return { kind: 'invalid' }
    if (text.length > 140) text = text.slice(0, 120).trim()
    return text ? { kind: 'say', text } : { kind: 'invalid' }
  }
  // Forgot the marker: accept one short, plain spoken line only when a real watch happened.
  // A malformed/empty marker (SAY:, SAY alone, SILENT plus extra words) never becomes speech.
  if (/SILENT|^[【\[]?\s*SAY(?![A-Za-z])/i.test(finalText)) return { kind: 'invalid' }
  if (/[\r\n]\s*(?:[-*•·]\s+|\d+[.)、]\s+)/.test(finalText)) return { kind: 'invalid' }
  const plain = finalText.replace(/\s+/g, ' ').trim()
  if (!plain || Array.from(plain).length > 45) return { kind: 'invalid' }
  if (/^抱歉/.test(plain)) return { kind: 'invalid' }
  if (/工具|调用|screen_watch|截图显示|无法看到|作为\s*AI|AI\s*助手|语言模型|无法(?:查看|观察)|不能(?:看到|查看|观察)/i.test(plain)) return { kind: 'invalid' }
  return { kind: 'say', text: plain }
}

/** Short, redacted tail of an unparseable reply for rate-limited diagnostics only. */
function invalidSample(value: unknown): string {
  const raw = readAssistantOutput(value).finalText
  const safe = raw
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{8,}\b/g, '[redacted]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{8,}\b/g, '[redacted]')
    .replace(/\bxox[baprs]-[A-Za-z0-9-]{8,}\b/gi, '[redacted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .replace(/\b(api[_-]?key|access[_-]?token|token|secret|password|passwd)\b\s*[:=：]\s*\S+/gi, '$1=[redacted]')
    .replace(/(密钥|密码)\s*[:：=]\s*\S+/g, '$1=[redacted]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[email]')
    .replace(/\s+/g, ' ')
    .trim()
  return Array.from(safe).slice(0, 60).join('') || '(empty)'
}

export class CoWatchController {
  private active = false
  private paused = false
  private epoch = 0
  private cycles = 0
  private remarks = 0
  private cyclesInSession = 0
  private consecutiveErrors = 0
  private invalidCount = 0
  private startedAt = 0
  private lastRemarkAt = 0
  private pausedIdleSince: number | undefined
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
    onSessionCreated?: (sessionId: string) => void
    onSessionClosed?: (sessionId: string) => void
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
      invalid: this.invalidCount,
    }
  }

  start(): CoWatchStatus {
    if (this.active) return this.status()
    this.clearTimer()
    this.active = true
    this.paused = false
    this.pausedIdleSince = undefined
    this.epoch += 1
    this.cycles = 0
    this.remarks = 0
    this.invalidCount = 0
    this.cyclesInSession = 0
    this.consecutiveErrors = 0
    this.lastRemarkAt = 0
    this.startedAt = this.now()
    this.kick(0)
    return this.status()
  }

  /** Explicit stop ends the session. It is safe while the main Orb turn is idle. */
  stop(): void {
    if (!this.active && this.observerId === undefined) {
      this.clearTimer()
      return
    }
    this.active = false
    this.paused = false
    this.pausedIdleSince = undefined
    this.epoch += 1
    this.invalidateObserver()
  }

  /** A user command pauses observation immediately; late output cannot cross this epoch. */
  yieldForUser(): void {
    if (!this.active || this.paused) return
    this.paused = true
    this.pausedIdleSince = undefined
    this.epoch += 1
    this.invalidateObserver()
    // Cheap liveness only: never creates a session or calls the model while paused.
    this.kick(PAUSED_POLL_MS)
  }

  resume(): void {
    if (!this.active || !this.paused) return
    // Drop the paused liveness tick before arming the real next inspection.
    this.clearTimer()
    this.paused = false
    this.pausedIdleSince = undefined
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

  private clearTimer(): void {
    if (this.timer === undefined) return
    this.scheduler.clear(this.timer)
    this.timer = undefined
  }

  private notifyCreated(sessionId: string): void {
    try {
      this.options.onSessionCreated?.(sessionId)
    } catch (error) {
      this.options.log?.(`co-watch onSessionCreated failed: ${messageOf(error)}`)
    }
  }

  private notifyClosed(sessionId: string): void {
    try {
      this.options.onSessionClosed?.(sessionId)
    } catch (error) {
      this.options.log?.(`co-watch onSessionClosed failed: ${messageOf(error)}`)
    }
  }

  /** Forget the current observer exactly once and report its session as closed. */
  private discardObserver(): string | undefined {
    const id = this.observerId
    this.observerId = undefined
    this.cyclesInSession = 0
    if (id !== undefined) this.notifyClosed(id)
    return id
  }

  private async cancelQuietly(sessionId: string): Promise<void> {
    try {
      await this.options.bridge.cancel(sessionId)
    } catch (error) {
      this.options.log?.(`co-watch cancel failed: ${messageOf(error)}`)
    }
  }

  private invalidateObserver(): void {
    this.clearTimer()
    this.inFlightAbort?.abort(new Error('陪看已让给用户'))
    this.inFlightAbort = undefined
    const id = this.discardObserver()
    if (id !== undefined) void this.cancelQuietly(id)
  }

  private kick(delayMs: number): void {
    if (!this.active || this.timer !== undefined) return
    // While paused only the dedicated liveness tick may be armed.
    if (this.paused && delayMs !== PAUSED_POLL_MS) return
    const epoch = this.epoch
    this.timer = this.scheduler.set(() => {
      this.timer = undefined
      if (!this.active) return
      if (this.paused) {
        // Deliberately does not touch inFlight: the aborted inspection may still settle.
        void this.runCycle(epoch)
        return
      }
      this.inFlight = this.runCycle(epoch)
      const flight = this.inFlight
      void flight.finally(() => {
        if (this.inFlight === flight) this.inFlight = undefined
      })
    }, delayMs)
  }

  private async runCycle(epoch: number): Promise<void> {
    if (!this.active) return
    if (this.paused) {
      if (this.epoch !== epoch) return
      const now = this.now()
      if (this.options.isUserBusy()) {
        this.pausedIdleSince = undefined
      } else {
        if (this.pausedIdleSince === undefined) this.pausedIdleSince = now
        if (now - this.pausedIdleSince >= PAUSED_RESUME_AFTER_MS) {
          this.resume()
          return
        }
      }
      this.kick(PAUSED_POLL_MS)
      return
    }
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
          const previous = this.discardObserver()
          if (previous !== undefined) await this.cancelQuietly(previous)
        }
        const created = await this.options.bridge.create(CO_WATCH_PRESET)
        if (!this.active) {
          // stop() happened while create() was pending; the new session must not leak.
          this.notifyCreated(created)
          this.notifyClosed(created)
          await this.cancelQuietly(created)
          return
        }
        this.observerId = created
        this.cyclesInSession = 0
        this.notifyCreated(created)
        if (!this.valid(epoch)) {
          // A pause/stop during create is reported as a closed pair. If a re-entrant
          // callback already discarded it, it has been closed and cancelled there.
          if (this.observerId === created) {
            this.discardObserver()
            await this.cancelQuietly(created)
          }
          return
        }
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
        if (this.observerId === sessionId) this.discardObserver()
        await this.cancelQuietly(sessionId)
        throw new Error(`观察未正常收尾（${String(reason ?? 'running')}），已取消`)
      }
      if (!this.valid(epoch) || this.options.isUserBusy()) return
      const observation = parseCoWatchObservation(result)
      const now = this.now()
      const cooled = now - this.lastRemarkAt >= this.limits.remarkCooldownMs
      if (observation.kind === 'invalid') {
        this.invalidCount += 1
        if (this.invalidCount <= 3 || this.invalidCount % 10 === 0) {
          this.options.log?.(`co-watch invalid observation #${this.invalidCount} (no SAY/SILENT parsed; sample=${invalidSample(result)})`)
        }
      } else {
        if (observation.kind === 'say' && cooled && this.remarks < this.limits.maxRemarks) {
          if (this.options.publish(observation.text)) {
            this.remarks += 1
            this.lastRemarkAt = now
          }
        }
      }
      // A settled inspection (even an unparseable model reply) is not a transport error.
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
