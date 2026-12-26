/**
 * Host-side lifecycle & stdio protocol manager for the Python MiniSkydive reflex bridge.
 * Owns child process supervision, LLM request proxying (Kimi by default), password-mask region
 * queries, mouse-mutex global flag, crash backoff, and prompt non-blocking task dispatch.
 */
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, basename, join, delimiter, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { StringDecoder } from 'node:string_decoder'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import {
  createDpapiTokenProvider,
  createHttpStreamLLM,
  loadKoffi,
  sanitizeLlmErrorMessage,
  type HttpStreamLLM,
  type KimiTokenProvider,
} from './reflex-llm-kimi.ts'

export { createDpapiTokenProvider, loadKoffi } from './reflex-llm-kimi.ts'
import type {
  ReflexManagerStatus,
  ReflexOrbEvent,
  ReflexOrbEventType,
  ReflexStartOptions,
  ReflexState,
} from './reflex-types.ts'

export type { ReflexStartOptions, ReflexManagerStatus, ReflexOrbEvent } from './reflex-types.ts'

export interface SecureRegionRect {
  x: number
  y: number
  width: number
  height: number
}

export interface ReflexManagerOptions {
  bridgePath?: string
  venvPython?: string
  dryRunDefault?: boolean
  secureRegionsProvider?: (hwnd: number, signal?: AbortSignal) => Promise<SecureRegionRect[]>
  onEvent?: (event: ReflexOrbEvent) => void
  tokenProvider?: KimiTokenProvider
  // Optional transport overrides (used by tests with a local fake server; defaults to Kimi).
  baseUrl?: string
  model?: string
  fastMaxTokens?: number
  reflectMaxTokens?: number
  timeoutMs?: number
  fetchImpl?: typeof fetch
  fastExtraBody?: Record<string, unknown>
  reflectExtraBody?: Record<string, unknown>
}

// Module-level set of managers with an active task so parallel instances never clear each other's mutex.
const mouseMutexHolders = new Set<ReflexManager>()
// Shared UIA secure_regions hook published by computer-use's capture-privacy.ts on the same globalThis.
const GLOBAL_SECURE_REGIONS_HOOK = '__dshOrbQuerySecureRegions'

function setGlobalMouseMutex(active: boolean): void {
  ;(globalThis as unknown as { __dshOrbReflexMouseActive?: boolean }).__dshOrbReflexMouseActive = active
}

export function isReflexDrivingMouse(): boolean {
  return Boolean((globalThis as unknown as { __dshOrbReflexMouseActive?: boolean }).__dshOrbReflexMouseActive)
}

function sanitizeStderrLine(line: string): string {
  return sanitizeLlmErrorMessage(line)
}

/** Read the current foreground window handle via user32!GetForegroundWindow (never 0 unless none). */
function queryForegroundHwnd(): number {
  if (process.platform !== 'win32') return 0
  try {
    const koffi = loadKoffi() as { load(path: string): { func(signature: string): (...args: unknown[]) => unknown } } | null
    if (!koffi) return 0
    const user32 = koffi.load('user32.dll')
    const getForeground = user32.func('void * __stdcall GetForegroundWindow()')
    const raw = getForeground()
    let n = 0
    if (typeof raw === 'bigint') n = Number(raw)
    else if (typeof raw === 'number') n = raw
    else if (raw !== null && raw !== undefined) {
      try { n = Number((raw as { valueOf?: () => unknown }).valueOf?.() ?? raw) } catch { n = 0 }
    }
    return Number.isSafeInteger(n) && n > 0 ? n : 0
  } catch {
    return 0
  }
}

/**
 * Resolve effective Python executable for a venv.
 * On Windows, `D:\dsh-home` carries a Low Mandatory Level directory label inherited by exe files placed
 * inside it (e.g. venv/Scripts/python.exe), which makes Windows launch them at Low IL (4096) and blocks
 * SendInput/UIPI against normal Medium IL (8192) desktop apps. Running the venv's base interpreter from
 * `pyvenv.cfg` `home` with `<venv>/Lib/site-packages` on PYTHONPATH keeps all locked venv packages while
 * retaining the base binary's Medium IL — without touching any ACLs in `dsh-home`.
 */
export function resolveReflexPython(venvPythonPath: string): { executable: string; sitePackages?: string } {
  if (process.platform !== 'win32') return { executable: venvPythonPath }
  const scriptsDir = dirname(venvPythonPath)
  const venvDir = dirname(scriptsDir)
  const cfgPath = join(venvDir, 'pyvenv.cfg')
  if (!existsSync(cfgPath)) return { executable: venvPythonPath }
  const sitePackages = join(venvDir, 'Lib', 'site-packages')
  if (!existsSync(sitePackages)) return { executable: venvPythonPath }
  try {
    const cfg = readFileSync(cfgPath, 'utf8')
    let home = ''
    let execField = ''
    for (const raw of cfg.split(/\r?\n/)) {
      const idx = raw.indexOf('=')
      if (idx === -1) continue
      const k = raw.slice(0, idx).trim().toLowerCase()
      const v = raw.slice(idx + 1).trim()
      if (k === 'home') home = v
      else if (k === 'executable') execField = v
    }
    const candidates = [
      home ? join(home, 'python.exe') : '',
      execField && execField.toLowerCase().endsWith('.exe') && existsSync(execField) ? execField : '',
    ].filter(Boolean)
    for (const c of candidates) {
      if (existsSync(c) && resolvePath(c) !== resolvePath(venvPythonPath)) {
        return { executable: c, sitePackages }
      }
    }
  } catch {
    // fall back to direct venv executable
  }
  return { executable: venvPythonPath }
}
export function resolveReflexBridgePath(explicit?: string): string {
  const candidates: string[] = []
  const push = (p: string | undefined): void => {
    if (p && !candidates.includes(p)) candidates.push(p)
  }
  push(explicit)
  push(process.env.DSH_ORB_REFLEX_BRIDGE)
  // Source or unbundled lib/<sub>/ module location (src/reflex or lib/reflex): ../../reflex-engine
  push(fileURLToPath(new URL('../../reflex-engine/bridge.py', import.meta.url)))
  // Bundled lib/index.js or dist/host/index.js: ../reflex-engine/bridge.py
  push(fileURLToPath(new URL('../reflex-engine/bridge.py', import.meta.url)))
  // Additional layouts (package root / dist variations)
  push(fileURLToPath(new URL('../../dist/reflex-engine/bridge.py', import.meta.url)))
  push(fileURLToPath(new URL('../../../reflex-engine/bridge.py', import.meta.url)))
  push(fileURLToPath(new URL('../../../packages/host/reflex-engine/bridge.py', import.meta.url)))
  push(fileURLToPath(new URL('./reflex-engine/bridge.py', import.meta.url)))

  for (const c of candidates) {
    if (existsSync(c)) return resolvePath(c)
  }
  throw new Error('Reflex bridge.py not found. Checked candidates:\n' + candidates.join('\n'))
}

interface PendingCommand {
  resolve: (reply: Record<string, unknown>) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
  gen: number
}

export class ReflexManager {
  private readonly opts: ReflexManagerOptions
  private readonly dryRunDefault: boolean
  private readonly secureRegionsProvider?: (hwnd: number, signal?: AbortSignal) => Promise<SecureRegionRect[]>
  private readonly tokenProvider: KimiTokenProvider

  private child: ChildProcessWithoutNullStreams | null = null
  private childGen = 0
  private ready = false
  private starting: Promise<void> | null = null
  private disposed = false
  private intentionalStop = false
  private crashTimes: number[] = []
  private lastCrashHandledGen = -1

  private cmdSeq = 0
  private pending = new Map<string, PendingCommand>()
  private llmAborts = new Map<string, AbortController>()
  private stderrTail: string[] = []
  private stdoutDecoder: StringDecoder | null = null
  private stdoutBuf = ''
  private stderrDecoder: StringDecoder | null = null

  private llmClient: HttpStreamLLM | null = null

  private state: ReflexState = 'stopped'
  private taskActive = false
  private paused = false
  private lastError: string | undefined
  private lastTtftMs: number | undefined
  private actionsDone = 0
  private startedAt: number | undefined

  constructor(opts: ReflexManagerOptions) {
    this.opts = { ...opts }
    this.dryRunDefault = opts.dryRunDefault ?? true
    this.secureRegionsProvider = opts.secureRegionsProvider
    this.tokenProvider = opts.tokenProvider ?? createDpapiTokenProvider()
  }

  /** Shared verified koffi loader and DPAPI factory exposed on the bundled chunk for diagnostics/tests. */
  static readonly loadKoffi = loadKoffi
  static readonly createDpapiTokenProvider = createDpapiTokenProvider

  private getLlm(): HttpStreamLLM {
    if (!this.llmClient) {
      const o: Parameters<typeof createHttpStreamLLM>[0] = {
        apiKeyProvider: (force?: boolean) => this.tokenProvider(force),
      }
      if (this.opts.baseUrl !== undefined) o.baseUrl = this.opts.baseUrl
      if (this.opts.model !== undefined) o.model = this.opts.model
      if (this.opts.fastMaxTokens !== undefined) o.fastMaxTokens = this.opts.fastMaxTokens
      if (this.opts.reflectMaxTokens !== undefined) o.reflectMaxTokens = this.opts.reflectMaxTokens
      if (this.opts.timeoutMs !== undefined) o.timeoutMs = this.opts.timeoutMs
      if (this.opts.fetchImpl !== undefined) o.fetchImpl = this.opts.fetchImpl
      if (this.opts.fastExtraBody !== undefined) o.fastExtraBody = this.opts.fastExtraBody
      if (this.opts.reflectExtraBody !== undefined) o.reflectExtraBody = this.opts.reflectExtraBody
      this.llmClient = createHttpStreamLLM(o)
    }
    return this.llmClient
  }

  private resolveSecureRegionsProvider(): ((hwnd: number, signal?: AbortSignal) => Promise<SecureRegionRect[]>) | undefined {
    if (this.secureRegionsProvider) {
      const custom = this.secureRegionsProvider
      return (hwnd: number, signal?: AbortSignal): Promise<SecureRegionRect[]> => custom(hwnd, signal)
    }
    const shared = (globalThis as unknown as Record<string, unknown>)[GLOBAL_SECURE_REGIONS_HOOK]
    if (typeof shared !== 'function') return undefined
    return async (hwnd: number, signal?: AbortSignal): Promise<SecureRegionRect[]> => {
      const rects = await (shared as (h: number, s?: AbortSignal) => Promise<readonly SecureRegionRect[]>)(hwnd, signal)
      return Array.isArray(rects)
        ? rects.map((r) => ({ x: r.x, y: r.y, width: r.width, height: r.height }))
        : []
    }
  }

  private warmSecureRegionsProvider(): void {
    const provider = this.resolveSecureRegionsProvider()
    if (!provider) return
    // Never call provider(0): a desktop-wide UIA FindAll takes 1.6~3.9s cold and monopolizes the serial UIA queue.
    // Warm ONLY the current foreground window subtree (~35ms warm) with a 1200ms AbortSignal budget so stale
    // requests never linger in the UIA queue. Best-effort, fire-and-forget, never blocks start.
    void Promise.resolve().then(async () => {
      let fgHwnd = 0
      try {
        fgHwnd = queryForegroundHwnd()
      } catch {
        return
      }
      if (fgHwnd <= 0) return
      const ctrl = new AbortController()
      const timer = setTimeout(() => {
        try { ctrl.abort() } catch { /* ignore */ }
      }, 1200)
      if (typeof timer.unref === 'function') timer.unref()
      try {
        await provider(fgHwnd, ctrl.signal)
      } catch {
        // Best-effort warm-up: per-frame secure_regions requests and bridge Gate 2.5 handle verification.
      } finally {
        clearTimeout(timer)
      }
    }).catch(() => { /* never reject */ })
  }

  private isChildAlive(c: ChildProcessWithoutNullStreams | null = this.child): c is ChildProcessWithoutNullStreams {
    return Boolean(c && c.exitCode === null && c.signalCode === null)
  }

  private isBridgeReady(): boolean {
    return Boolean(this.isChildAlive(this.child) && this.ready)
  }

  private syncMutex(): void {
    if (this.taskActive && !this.disposed) mouseMutexHolders.add(this)
    else mouseMutexHolders.delete(this)
    setGlobalMouseMutex(mouseMutexHolders.size > 0)
  }

  private safeEmit(ev: ReflexOrbEvent): void {
    if (!this.opts.onEvent) return
    try {
      this.opts.onEvent(ev)
    } catch (err) {
      console.error('[dsh-orb reflex] onEvent callback error:', sanitizeStderrLine(String(err)))
    }
  }

  async start(): Promise<void> {
    if (this.disposed) throw new Error('ReflexManager has been disposed')
    if (this.isBridgeReady()) return
    if (this.starting) return this.starting
    this.starting = this.doStart().finally(() => {
      this.starting = null
    })
    return this.starting
  }

  private pruneCrashes(): void {
    const cutoff = Date.now() - 60_000
    this.crashTimes = this.crashTimes.filter((t) => t >= cutoff)
  }

  private async doStart(): Promise<void> {
    if (this.disposed) throw new Error('ReflexManager has been disposed')
    this.pruneCrashes()
    if (this.crashTimes.length >= 3) {
      const msg = 'Reflex bridge crashed ' + this.crashTimes.length + ' times within 60s; automatic restart suspended'
      this.lastError = msg
      this.state = 'error'
      throw new Error(msg)
    }

    // Clean up any previous dead child reference
    if (this.child) {
      try { if (this.isChildAlive(this.child)) this.child.kill() } catch { /* ignore */ }
      this.child = null
      this.ready = false
    }

    const bridgePath = resolveReflexBridgePath(this.opts.bridgePath)
    const vendorDir = resolvePath(dirname(bridgePath), 'vendor')
    const venvPython = this.opts.venvPython || process.env.DSH_ORB_REFLEX_PYTHON || dshHomePath('dsh-orb', 'reflex', 'venv', 'Scripts', 'python.exe')
    const resolvedPy = resolveReflexPython(venvPython)
    const pythonExe = resolvedPy.executable
    if (!existsSync(pythonExe)) {
      this.state = 'error'
      throw new Error('Reflex Python venv executable not found: ' + venvPython)
    }

    const existingPythonPath = process.env.PYTHONPATH ?? ''
    const pyParts = [vendorDir]
    if (resolvedPy.sitePackages) pyParts.push(resolvedPy.sitePackages)
    if (existingPythonPath) pyParts.push(existingPythonPath)
    const pythonPath = pyParts.join(delimiter)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONPATH: pythonPath,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUNBUFFERED: '1',
      PYTHONDONTWRITEBYTECODE: '1',
      DSH_ORB_REFLEX_DRY_RUN: this.dryRunDefault ? '1' : '0',
      DSH_ORB_REFLEX_RUNS_DIR: process.env.DSH_ORB_REFLEX_RUNS_DIR || dshHomePath('dsh-orb', 'reflex', 'runs'),
    }

    this.state = 'starting'
    this.taskActive = false
    this.paused = false
    this.syncMutex()

    this.warmSecureRegionsProvider()

    let child: ChildProcessWithoutNullStreams
    try {
      child = spawn(pythonExe, ['-u', bridgePath], {
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      }) as ChildProcessWithoutNullStreams
    } catch (err) {
      this.state = 'error'
      throw new Error('Failed to spawn reflex Python bridge: ' + sanitizeLlmErrorMessage(err))
    }

    this.child = child
    const gen = ++this.childGen
    this.ready = false
    this.intentionalStop = false
    this.stdoutDecoder = new StringDecoder('utf8')
    this.stdoutBuf = ''
    this.stderrDecoder = new StringDecoder('utf8')

    // Never allow stream error events to become uncaughtException on host.
    child.stdin.on('error', () => { /* ignore pipe close errors */ })
    child.stdout.on('error', () => { /* ignore */ })
    child.stderr.on('error', () => { /* ignore */ })

    child.stderr.on('data', (chunk: Buffer) => {
      if (this.childGen !== gen) return
      try {
        const s = (this.stderrDecoder?.write(chunk) ?? '')
        for (const raw of s.split(/\r?\n/)) {
          if (!raw.trim()) continue
          this.stderrTail.push(sanitizeStderrLine(raw).slice(0, 300))
          if (this.stderrTail.length > 50) this.stderrTail.shift()
          if (process.env.DSH_ORB_REFLEX_DEBUG === '1') {
            console.error('[dsh-orb reflex py]', sanitizeStderrLine(raw).slice(0, 300))
          }
        }
      } catch { /* ignore */ }
    })

    child.stdout.on('data', (chunk: Buffer) => {
      if (this.childGen !== gen) return
      try {
        this.stdoutBuf += this.stdoutDecoder ? this.stdoutDecoder.write(chunk) : chunk.toString('utf8')
      } catch {
        this.stdoutBuf = ''
        return
      }
      if (this.stdoutBuf.length > 2_000_000 && !this.stdoutBuf.includes('\n')) {
        this.stdoutBuf = ''
        this.safeEmit({ type: 'error', text: '反射桥协议行超过 2MB，已丢弃异常缓冲' })
        return
      }
      let idx = this.stdoutBuf.indexOf('\n')
      while (idx !== -1) {
        let line = this.stdoutBuf.slice(0, idx)
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (line.trim()) this.handleProtocolLine(line, gen)
        idx = this.stdoutBuf.indexOf('\n')
      }
      if (this.stdoutBuf.length > 2_000_000) this.stdoutBuf = ''
    })

    child.on('error', (err: Error) => {
      if (this.childGen !== gen) return
      this.handleChildGone(child, gen, 'spawn error: ' + sanitizeLlmErrorMessage(err), true)
    })
    child.on('exit', (code: number | null, signal: NodeJS.Signals | null) => {
      if (this.childGen !== gen) return
      this.handleChildGone(child, gen, 'exit code=' + String(code) + ' signal=' + String(signal), false)
    })

    try {
      const hello = await this.sendCommandOn(child, { cmd: 'hello' }, 20_000)
      if (!hello.ok || !hello.ready) {
        throw new Error('Reflex bridge hello handshake failed: ' + sanitizeLlmErrorMessage(hello.error ?? 'not ready'))
      }
      if (this.disposed || this.child !== child || child.exitCode !== null) {
        throw new Error('Reflex bridge exited during startup handshake')
      }
      this.ready = true
      this.state = this.taskActive ? 'running' : 'idle'
      this.lastError = undefined
      this.syncMutex()
    } catch (err) {
      if (this.child === child) {
        this.child = null
        this.ready = false
      }
      if (this.isChildAlive(child)) {
        try { child.kill() } catch { /* ignore */ }
      }
      if (!this.disposed) {
        this.state = 'error'
        this.lastError = sanitizeLlmErrorMessage(err)
      }
      throw err
    }
  }

  private handleChildGone(child: ChildProcessWithoutNullStreams, gen: number, reason: string, fromErrorEvent: boolean): void {
    if (fromErrorEvent && child.exitCode === null && this.isChildAlive(child)) {
      // 'error' emitted on running process (rare); still treat as fatal for our pipe session
    }
    if (this.child === child) {
      this.child = null
      this.ready = false
    }
    // Reject all pending commands for this generation
    for (const [id, p] of this.pending) {
      if (p.gen === gen) {
        clearTimeout(p.timer)
        this.pending.delete(id)
        p.reject(new Error('Reflex bridge process exited: ' + reason))
      }
    }
    for (const ac of this.llmAborts.values()) {
      try { ac.abort() } catch { /* ignore */ }
    }
    this.llmAborts.clear()

    const hadTask = this.taskActive
    this.taskActive = false
    this.paused = false
    this.syncMutex()

    if (this.disposed || this.intentionalStop) {
      this.state = 'stopped'
      return
    }

    if (this.lastCrashHandledGen === gen) return
    this.lastCrashHandledGen = gen
    const now = Date.now()
    this.crashTimes.push(now)
    this.pruneCrashes()
    this.state = 'error'
    const stderrHint = this.stderrTail.slice(-3).join(' | ').slice(0, 300)
    this.lastError = 'Reflex bridge exited unexpectedly (' + reason + ')' + (stderrHint ? ' — ' + stderrHint : '')
    this.lastError = sanitizeLlmErrorMessage(this.lastError)
    this.safeEmit({ type: 'error', text: this.lastError, summary: this.lastError, codeHint: reason, hadActiveTask: hadTask })
  }

  private handleProtocolLine(line: string, gen: number): void {
    let msg: Record<string, unknown>
    try {
      const parsed = JSON.parse(line) as unknown
      if (!parsed || typeof parsed !== 'object') return
      msg = parsed as Record<string, unknown>
    } catch {
      return
    }
    if (gen !== this.childGen) return
    const type = msg.type

    if (type === 'reply') {
      const id = String(msg.id ?? '')
      const p = this.pending.get(id)
      if (!p) return
      this.pending.delete(id)
      clearTimeout(p.timer)
      if (msg.ok === false) {
        p.reject(new Error(sanitizeLlmErrorMessage(msg.error ?? 'bridge command failed')))
      } else {
        p.resolve(msg)
      }
      return
    }

    if (type === 'llm_request') {
      void this.handleLlmRequest(msg, gen).catch((err) => {
        console.error('[dsh-orb reflex] llm_request handler error:', sanitizeLlmErrorMessage(err))
      })
      return
    }

    if (type === 'llm_cancel') {
      const reqId = String(msg.reqId ?? '')
      const ac = this.llmAborts.get(reqId)
      if (ac) {
        try { ac.abort() } catch { /* ignore */ }
        this.llmAborts.delete(reqId)
      }
      return
    }

    if (type === 'secure_regions') {
      void this.handleSecureRegions(msg, gen)
      return
    }

    if (type === 'event') {
      this.handleBridgeEvent(msg)
      return
    }
  }

  private async handleLlmRequest(msg: Record<string, unknown>, gen: number): Promise<void> {
    const reqId = String(msg.reqId ?? '')
    if (!reqId) return
    const mode = msg.mode === 'reflect' ? 'reflect' : 'fast'
    const messages = Array.isArray(msg.messages) ? msg.messages : []
    const ac = new AbortController()
    // If a duplicate reqId ever arrives, abort previous one.
    const prev = this.llmAborts.get(reqId)
    if (prev) { try { prev.abort() } catch { /* ignore */ } }
    this.llmAborts.set(reqId, ac)

    try {
      if (mode === 'reflect') {
        const r = await this.getLlm().reflect({ reqId, messages, signal: ac.signal })
        if (this.childGen !== gen) return
        if (typeof r.ttftMs === 'number') this.lastTtftMs = r.ttftMs
        this.writeToChild({ type: 'llm_done', reqId, content: r.content, usage: r.usage, ...(r.ttftMs !== null ? { ttftMs: r.ttftMs } : {}), elapsedMs: r.elapsedMs })
      } else {
        const r = await this.getLlm().streamFast({
          reqId,
          messages,
          signal: ac.signal,
          onDelta: (delta) => {
            if (this.childGen !== gen || ac.signal.aborted) return
            this.writeToChild({ type: 'llm_chunk', reqId, delta })
          },
        })
        if (this.childGen !== gen) return
        if (typeof r.ttftMs === 'number') this.lastTtftMs = r.ttftMs
        this.writeToChild({
          type: 'llm_done',
          reqId,
          usage: r.usage,
          ...(r.ttftMs !== null ? { ttftMs: r.ttftMs } : {}),
          elapsedMs: r.elapsedMs,
        })
      }
    } catch (err) {
      if (this.childGen !== gen) return
      const msgText = (err as { name?: string } | null)?.name === 'AbortError'
        ? 'cancelled'
        : sanitizeLlmErrorMessage(err, [])
      this.writeToChild({ type: 'llm_error', reqId, error: msgText || 'LLM request failed' })
    } finally {
      if (this.llmAborts.get(reqId) === ac) this.llmAborts.delete(reqId)
    }
  }

  private async handleSecureRegions(msg: Record<string, unknown>, gen: number): Promise<void> {
    const reqId = String(msg.req_id ?? msg.reqId ?? '')
    if (!reqId) return
    const hwnd = typeof msg.hwnd === 'number' && Number.isFinite(msg.hwnd) ? msg.hwnd : 0
    const provider = this.resolveSecureRegionsProvider()
    if (!provider) {
      // Fail closed when no mask provider is available: never let Python encode unmasked pixels.
      if (gen === this.childGen) {
        this.writeToChild({ type: 'secure_regions_reply', req_id: reqId, error: 'secure_regions provider unavailable' })
      }
      return
    }
    const ctrl = new AbortController()
    try {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeoutPromise = new Promise<never>((_, reject) => {
        // 1500ms stays strictly below bridge.py's 1800ms frame mask timeout, and aborts the UIA request
        // so queued items are skipped (signal.aborted) or running ones cancelled instead of piling up.
        timer = setTimeout(() => {
          try { ctrl.abort() } catch { /* ignore */ }
          reject(new Error('secureRegionsProvider timeout'))
        }, 1500)
        if (typeof timer.unref === 'function') timer.unref()
      })
      let rects: SecureRegionRect[]
      try {
        rects = await Promise.race([provider(hwnd, ctrl.signal), timeoutPromise])
      } finally {
        if (timer) clearTimeout(timer)
      }
      if (gen !== this.childGen) return
      const clean = Array.isArray(rects)
        ? rects
          .filter((r) => r && Number.isFinite(r.x) && Number.isFinite(r.y) && Number.isFinite(r.width) && Number.isFinite(r.height) && r.width > 0 && r.height > 0)
          .slice(0, 200)
          .map((r) => ({ x: r.x, y: r.y, width: r.width, height: r.height }))
        : []
      this.writeToChild({ type: 'secure_regions_reply', req_id: reqId, regions: clean })
    } catch {
      // Fail closed at Python bridge (it refuses to encode unmasked pixels on error).
      if (gen === this.childGen) {
        this.writeToChild({ type: 'secure_regions_reply', req_id: reqId, error: 'secure_regions provider failed or timed out' })
      }
    }
  }

  private handleBridgeEvent(msg: Record<string, unknown>): void {
    const bridgeKind = String(msg.event ?? '')
    const out: ReflexOrbEvent = { type: 'progress' }
    for (const [k, v] of Object.entries(msg)) {
      if (k === 'type') continue
      if (k === 'event') continue
      out[k] = v
    }
    out.bridgeEvent = bridgeKind

    switch (bridgeKind) {
      case 'task_started':
        out.type = 'task_started'
        this.taskActive = true
        this.paused = false
        this.state = 'running'
        this.startedAt = this.startedAt ?? Date.now()
        break
      case 'speech':
        out.type = 'speech'
        break
      case 'action':
        out.type = 'action'
        this.actionsDone += 1
        break
      case 'task_finished':
        out.type = 'task_finished'
        this.taskActive = false
        this.paused = false
        this.state = 'idle'
        if (typeof msg.actionsDone === 'number') this.actionsDone = msg.actionsDone
        if (typeof msg.ttftMs === 'number') this.lastTtftMs = msg.ttftMs
        if (typeof msg.summary === 'string' && msg.summary) out.summary = msg.summary
        break
      case 'state_changed':
        out.type = 'state_changed'
        if (msg.taskActive === false) {
          this.taskActive = false
          this.paused = false
        }
        break
      case 'error':
        out.type = 'error'
        if (typeof out.text === 'string') this.lastError = sanitizeLlmErrorMessage(out.text)
        break
      case 'security_blocked':
        out.type = 'error'
        this.lastError = '前台窗口不在反射手白名单内，已安全拒绝并停止任务'
        out.summary = out.summary ?? this.lastError
        break
      case 'esc_emergency_stop':
        out.type = 'state_changed'
        this.taskActive = false
        this.paused = false
        break
      case 'progress':
      case 'action_error':
      case 'security_mask_fail_closed':
      default:
        out.type = 'progress'
        if (bridgeKind === 'security_mask_fail_closed' && !out.summary) {
          out.summary = '密码框安全区域确认超时，画面已用安全占位保护'
        }
        break
    }
    if (out.text !== undefined) out.text = String(out.text)
    if (out.summary !== undefined) out.summary = String(out.summary)
    this.syncMutex()
    this.safeEmit(out)
  }

  private writeToChild(obj: Record<string, unknown>): boolean {
    const c = this.child
    if (!c || !this.isChildAlive(c)) return false
    const stdin = c.stdin
    if (!stdin || stdin.writableEnded || stdin.destroyed) return false
    try {
      let line: string
      try { line = JSON.stringify(obj) } catch { return false }
      stdin.write(line + '\n', 'utf8', () => { /* errors swallowed by stdin error listener */ })
      return true
    } catch {
      return false
    }
  }

  private sendCommandOn(child: ChildProcessWithoutNullStreams, payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    const gen = this.childGen
    const id = 'm' + String(++this.cmdSeq)
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      if (child.stdin.writableEnded || child.stdin.destroyed || child.exitCode !== null) {
        reject(new Error('Reflex bridge stdin is not writable'))
        return
      }
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error('Reflex bridge command timed out after ' + timeoutMs + 'ms: ' + String(payload.cmd ?? '')))
        }
      }, timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      this.pending.set(id, { resolve, reject, timer, gen })
      try {
        child.stdin.write(JSON.stringify({ id, ...payload }) + '\n', 'utf8', (err) => {
          if (err) {
            const p = this.pending.get(id)
            if (p) {
              this.pending.delete(id)
              clearTimeout(p.timer)
              p.reject(new Error(sanitizeLlmErrorMessage(err)))
            }
          }
        })
      } catch (err) {
        const p = this.pending.get(id)
        if (p) {
          this.pending.delete(id)
          clearTimeout(p.timer)
        }
        reject(new Error(sanitizeLlmErrorMessage(err)))
      }
    })
  }

  private async sendCmd(payload: Record<string, unknown>, timeoutMs: number): Promise<Record<string, unknown>> {
    if (!this.isBridgeReady() || !this.child) throw new Error('Reflex bridge is not running')
    return this.sendCommandOn(this.child, payload, timeoutMs)
  }

  async startTask(options: ReflexStartOptions): Promise<void> {
    if (this.disposed) throw new Error('ReflexManager has been disposed')
    const goal = String(options?.goal ?? '').trim()
    if (!goal) throw new Error('Reflex startTask requires a non-empty goal')
    await this.start()
    const dryRun = options.dryRun ?? this.dryRunDefault
    const payload: Record<string, unknown> = { cmd: 'start', goal, dryRun }
    if (options.memoryDigest !== undefined) payload.memoryDigest = options.memoryDigest
    if (options.allowedWindowTitles !== undefined) payload.allowedWindowTitles = options.allowedWindowTitles
    if (options.maxDurationMs !== undefined) payload.maxDurationMs = options.maxDurationMs
    const reply = await this.sendCmd(payload, 15_000)
    if (reply.accepted !== true) {
      throw new Error('Reflex bridge did not accept task: ' + sanitizeLlmErrorMessage(reply.error ?? 'unknown'))
    }
    this.taskActive = true
    this.paused = false
    this.state = 'running'
    this.startedAt = Date.now()
    this.actionsDone = 0
    this.syncMutex()
  }

  async sendPartial(text: string): Promise<void> {
    try {
      await this.sendPartialWithReply(text)
    } catch (err) {
      this.lastError = sanitizeLlmErrorMessage(err)
    }
  }

  /** Send a partial command and return the bridge's structured reply (e.g. status='deferred_while_running'). */
  async sendPartialWithReply(text: string): Promise<Record<string, unknown>> {
    const t = String(text ?? '').trim()
    if (!t || this.disposed) return { ok: false, status: 'skipped' }
    if (!this.isBridgeReady()) return { ok: false, status: 'not_ready' }
    return this.sendCmd({ cmd: 'partial', text: t }, 10_000)
  }

  async sendFinal(text: string): Promise<void> {
    const t = String(text ?? '').trim()
    if (!t || this.disposed) return
    try {
      await this.start()
      const r = await this.sendCmd({ cmd: 'final', text: t }, 15_000)
      if (r.accepted) {
        this.taskActive = true
        this.paused = false
        this.state = 'running'
        this.startedAt = Date.now()
        this.syncMutex()
      }
    } catch (err) {
      this.lastError = sanitizeLlmErrorMessage(err)
      this.safeEmit({ type: 'error', text: this.lastError, summary: this.lastError })
    }
  }

  async stop(reason?: string): Promise<void> {
    const r = reason && reason.trim() ? reason.trim() : 'user_stop'
    try {
      if (this.isBridgeReady()) {
        await this.sendCmd({ cmd: 'stop', reason: r }, 5_000)
      }
    } catch (err) {
      this.lastError = sanitizeLlmErrorMessage(err)
    } finally {
      for (const ac of this.llmAborts.values()) {
        try { ac.abort() } catch { /* ignore */ }
      }
      this.llmAborts.clear()
      this.taskActive = false
      this.paused = false
      if (!this.disposed) this.state = this.isBridgeReady() ? 'stopped' : this.state
      this.syncMutex()
    }
  }

  async pause(paused: boolean): Promise<void> {
    if (this.disposed) return
    try {
      if (this.isBridgeReady()) {
        await this.sendCmd({ cmd: 'pause', paused: Boolean(paused) }, 5_000)
        this.paused = Boolean(paused)
        if (this.paused && this.taskActive) this.state = 'paused'
        else if (!this.paused && this.taskActive) this.state = 'running'
      }
    } catch (err) {
      this.lastError = sanitizeLlmErrorMessage(err)
    }
  }

  async status(): Promise<ReflexManagerStatus> {
    if (!this.disposed && this.isBridgeReady()) {
      try {
        const r = await this.sendCmd({ cmd: 'status' }, 3_000)
        if (typeof r.taskActive === 'boolean') {
          this.taskActive = r.taskActive
          if (!this.taskActive && this.state === 'running') this.state = 'idle'
        }
        if (typeof r.paused === 'boolean') this.paused = r.paused
        if (typeof r.actionsDone === 'number') this.actionsDone = r.actionsDone
        if (typeof r.lastTtftMs === 'number') this.lastTtftMs = r.lastTtftMs
        this.syncMutex()
      } catch {
        // fall back to local snapshot
      }
    }
    return this.snapshot()
  }

  snapshot(): ReflexManagerStatus {
    const pid = this.isChildAlive(this.child) ? this.child?.pid : undefined
    const out: ReflexManagerStatus = {
      state: this.state,
      running: this.isBridgeReady(),
      taskActive: this.taskActive,
      paused: this.paused,
      actionsDone: this.actionsDone,
    }
    if (pid !== undefined) out.pid = pid
    if (this.lastError !== undefined) out.lastError = this.lastError
    if (this.lastTtftMs !== undefined) out.lastTtftMs = this.lastTtftMs
    if (this.startedAt !== undefined) out.startedAt = this.startedAt
    return out
  }

  isTaskActive(): boolean {
    return this.taskActive
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      this.syncMutex()
      return
    }
    this.disposed = true
    this.intentionalStop = true
    this.childGen += 1 // invalidate pending protocol/LLM handlers immediately

    for (const ac of this.llmAborts.values()) {
      try { ac.abort() } catch { /* ignore */ }
    }
    this.llmAborts.clear()
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new Error('ReflexManager disposed'))
      this.pending.delete(id)
    }

    const child = this.child
    const pid = child?.pid
    if (child && this.isChildAlive(child)) {
      // 1) Try graceful shutdown command via our own writer (bypass gen check)
      try {
        if (!child.stdin.writableEnded && !child.stdin.destroyed) {
          child.stdin.write(JSON.stringify({ id: 'dispose-shutdown-' + Date.now(), cmd: 'shutdown' }) + '\n', 'utf8')
        }
      } catch { /* ignore */ }

      // 2) Wait up to 1.5s for graceful exit, otherwise kill
      const exitedGracefully = await this.waitForExit(child, 1500)
      if (!exitedGracefully && this.isChildAlive(child)) {
        try { child.kill() } catch { /* ignore */ }
        const exitedAfterKill = await this.waitForExit(child, 800)
        if (!exitedAfterKill && typeof pid === 'number' && pid > 0 && process.platform === 'win32') {
          // Windows last-resort: kill ONLY our own spawned Python process tree by recorded PID.
          await new Promise<void>((resolve) => {
            try {
              execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true, timeout: 2000 }, () => resolve())
            } catch {
              resolve()
            }
          })
        }
      }
    }

    if (this.child === child) this.child = null
    this.ready = false
    this.taskActive = false
    this.paused = false
    this.state = 'stopped'
    this.syncMutex()
  }

  private waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
    return new Promise<boolean>((resolve) => {
      let settled = false
      const finish = (ok: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.removeListener('exit', onExit)
        resolve(ok)
      }
      const onExit = (): void => finish(true)
      const timer = setTimeout(() => finish(child.exitCode !== null || child.signalCode !== null), timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()
      child.once('exit', onExit)
    })
  }
}
