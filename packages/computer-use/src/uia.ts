/**
 * Orb Windows UI Automation client + argument helpers.
 *
 * The heavy lifting lives in `uia-script.ts` (a PowerShell 5.1 child process). This module
 * only spawns it lazily, serializes requests, enforces timeouts, and turns responses into
 * model-facing text. No native module is loaded into the Electron host.
 */

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { UIA_HELPER_SCRIPT } from './uia-script.ts'

export interface UiaWindowInfo {
  hwnd: number
  title: string
  process: string
  active: boolean
  type?: string
}

export interface UiaScreenRegion {
  x: number
  y: number
  width: number
  height: number
}

export interface UiaResponse {
  ok: boolean
  id?: number
  code?: string
  error?: string
  text?: string
  windows?: UiaWindowInfo[]
  hwnd?: number
  printed?: number
  visited?: number
  truncated?: boolean
  done?: string
  ref?: string
  element?: string
  refreshed?: boolean
  window?: number
  note?: string
  cancelled?: boolean
  completionUnknown?: boolean
  regions?: UiaScreenRegion[]
}

export interface UiaClientOptions {
  powershellPath?: string
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 15000

function powershellExe(): string {
  const root = process.env.SystemRoot ?? process.env.windir ?? 'C:\\Windows'
  return join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
}

export class UiaClient {
  private child: ChildProcessWithoutNullStreams | null = null
  private buffer = ''
  private stderrTail = ''
  private pending: {
    id: number
    resolve: (value: UiaResponse) => void
    reject: (error: Error) => void
    timer: ReturnType<typeof setTimeout>
    cleanup: () => void
  } | null = null
  private seq = 0
  private queue: Promise<unknown> = Promise.resolve()
  private scriptPath: string | null = null

  constructor(private readonly options: UiaClientOptions = {}) {}

  /** Resolve the helper script on disk (temp dir, content-addressed so edits never reuse a stale copy). */
  scriptFile(): string {
    if (this.scriptPath !== null) return this.scriptPath
    const dir = join(tmpdir(), 'dsh-orb-uia')
    mkdirSync(dir, { recursive: true })
    const hash = createHash('sha1').update(UIA_HELPER_SCRIPT).digest('hex').slice(0, 12)
    const file = join(dir, `helper-${hash}.ps1`)
    if (!existsSync(file)) writeFileSync(file, '\uFEFF' + UIA_HELPER_SCRIPT, 'utf8')
    this.scriptPath = file
    return file
  }

  private start(): void {
    const script = this.scriptFile()
    const exe = this.options.powershellPath ?? process.env.DSH_ORB_UIA_POWERSHELL ?? powershellExe()
    const child = spawn(
      exe,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'Bypass', '-File', script],
      { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
    )
    this.child = child
    this.buffer = ''
    this.stderrTail = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (this.child === child) this.onStdout(chunk)
    })
    child.stderr.on('data', (chunk: string) => {
      if (this.child === child) this.stderrTail = (this.stderrTail + chunk).slice(-2000)
    })
    child.stdin.on('error', () => {
      // EPIPE after the helper died; the exit handler reports the real cause.
    })
    child.on('error', (error: Error) => {
      if (this.child !== child) return
      this.child = null
      this.fail(new Error(`uia helper failed to start: ${error.message}`))
    })
    child.on('exit', (code, signal) => {
      if (this.child !== child) return
      this.child = null
      const tail = this.stderrTail.trim()
      this.fail(new Error(`uia helper exited (code=${String(code)}, signal=${String(signal)})${tail === '' ? '' : `: ${tail}`}`))
    })
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line !== '') this.handleLine(line)
      index = this.buffer.indexOf('\n')
    }
  }

  private handleLine(line: string): void {
    let parsed: UiaResponse
    try {
      parsed = JSON.parse(line) as UiaResponse
    } catch {
      // Not protocol output; keep it for diagnostics only.
      this.stderrTail = (this.stderrTail + '\n' + line).slice(-2000)
      return
    }
    const pending = this.pending
    if (pending === null) return
    if (typeof parsed.id === 'number' && parsed.id !== 0 && parsed.id !== pending.id) return
    clearTimeout(pending.timer)
    pending.cleanup()
    this.pending = null
    pending.resolve(parsed)
  }

  private fail(error: Error): void {
    const pending = this.pending
    if (pending === null) return
    clearTimeout(pending.timer)
    pending.cleanup()
    this.pending = null
    pending.reject(error)
  }

  /** Kill the helper (next request starts a fresh one). */
  dispose(): void {
    const child = this.child
    this.child = null
    if (child !== null) {
      try { child.kill() } catch { /* already gone */ }
    }
    this.fail(new Error('uia helper disposed'))
  }

  /** Queue one request; never runs two requests concurrently. */
  request(method: string, params: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<UiaResponse> {
    const run = async (): Promise<UiaResponse> => {
      if (signal?.aborted) return abortedUiaResponse()
      if (process.platform !== 'win32') {
        return { ok: false, code: 'unsupported', error: 'ui_tree / ui_act 目前只支持 Windows。' }
      }
      // Reject stray bytes from any previous crashed process before starting a new one.
      try {
        return await this.send(method, params, timeoutMs ?? this.options.timeoutMs ?? DEFAULT_TIMEOUT_MS, signal)
      } finally {
        // Nothing to clean up on success; failures already reset `child`.
      }
    }
    const next = this.queue.then(run, run)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  private send(method: string, params: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<UiaResponse> {
    if (signal?.aborted) return Promise.resolve(abortedUiaResponse())
    if (this.child === null) {
      if (this.pending !== null) {
        clearTimeout(this.pending.timer)
        const stale = this.pending
        this.pending = null
        stale.reject(new Error('uia helper restarted'))
      }
      this.start()
    }
    const child = this.child
    if (child === null) return Promise.reject(new Error('uia helper is not running'))
    const id = ++this.seq
    const payload = Buffer.from(JSON.stringify({ id, method, params }), 'utf8').toString('base64')
    return new Promise<UiaResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending === null || this.pending.id !== id) return
        const pending = this.pending
        this.pending = null
        pending.cleanup()
        // A hung UIA call can block the helper indefinitely: kill it and let the next call respawn.
        const hung = this.child
        this.child = null
        if (hung !== null) {
          try { hung.kill() } catch { /* already gone */ }
        }
        pending.reject(new Error(`ui_tree/ui_act 等待 ${timeoutMs} ms 无响应，已重启 UIA 助手。目标窗口可能卡住了；稍后重试或改用截图。`))
      }, timeoutMs)
      const onAbort = (): void => {
        if (this.pending?.id !== id) return
        const pending = this.pending
        this.pending = null
        pending.cleanup()
        // A COM call cannot be interrupted reliably. Kill the helper to prevent later
        // requests, but tell the model the target may already have changed.
        const current = this.child
        this.child = null
        if (current !== null) {
          try { current.kill() } catch { /* already gone */ }
        }
        resolve(abortedUiaResponse())
      }
      const cleanup = (): void => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
      }
      this.pending = { id, resolve, reject, timer, cleanup }
      signal?.addEventListener('abort', onAbort, { once: true })
      try {
        child.stdin.write(payload + '\n')
      } catch (error) {
        cleanup()
        this.pending = null
        reject(error instanceof Error ? error : new Error(String(error)))
      }
    })
  }
}

function abortedUiaResponse(): UiaResponse {
  return {
    ok: false,
    code: 'aborted',
    cancelled: true,
    completionUnknown: true,
    error: '这次 UIA 请求已取消。底层动作可能已经完成，不能据此判断目标未改变；请重新读取窗口状态。',
  }
}

let shared: UiaClient | null = null

/** Host-wide lazily spawned helper. */
export function getUiaClient(): UiaClient {
  if (shared === null) shared = new UiaClient()
  return shared
}

/** Drop the shared helper (tests / plugin teardown). */
export function resetUiaClient(): void {
  shared?.dispose()
  shared = null
}

/** Selector accepted by `ui_tree.window`: a decimal/hex handle or a title/process substring. */
export type WindowSelector = { kind: 'hwnd'; hwnd: number } | { kind: 'text'; text: string } | { kind: 'none' }

export function parseWindowSelector(value: unknown): WindowSelector {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const hwnd = Math.trunc(value)
    return hwnd > 0 ? { kind: 'hwnd', hwnd } : { kind: 'none' }
  }
  if (typeof value === 'string') {
    const text = value.trim()
    if (text === '') return { kind: 'none' }
    if (/^0x[0-9a-f]+$/i.test(text)) {
      const hwnd = Number.parseInt(text.slice(2), 16)
      return hwnd > 0 ? { kind: 'hwnd', hwnd } : { kind: 'none' }
    }
    if (/^\d+$/.test(text)) {
      const hwnd = Number(text)
      return hwnd > 0 ? { kind: 'hwnd', hwnd } : { kind: 'none' }
    }
    return { kind: 'text', text }
  }
  return { kind: 'none' }
}

export type WindowResolution = { ok: true; hwnd: number; window: UiaWindowInfo } | { ok: false; error: string }

/** Resolve a selector against the live window list. Pure: easy to unit test. */
export function resolveWindow(windows: UiaWindowInfo[], selector: WindowSelector): WindowResolution {
  if (selector.kind === 'hwnd') {
    const found = windows.find(w => w.hwnd === selector.hwnd)
    if (found === undefined) {
      return { ok: false, error: `没有 hwnd=${selector.hwnd} 的可见窗口。不带参数调用 ui_tree 看当前列表。` }
    }
    return { ok: true, hwnd: found.hwnd, window: found }
  }
  if (selector.kind === 'text') {
    const needle = selector.text.toLowerCase()
    const matches = windows.filter((w) => {
      const title = (w.title ?? '').toLowerCase()
      const proc = (w.process ?? '').toLowerCase()
      return title.includes(needle) || proc.includes(needle)
    })
    if (matches.length === 0) {
      return { ok: false, error: `没有标题或进程名包含「${selector.text}」的可见窗口。不带参数调用 ui_tree 看当前列表。` }
    }
    const exact = matches.find(w => (w.title ?? '').toLowerCase() === needle)
    const picked = matches.find(w => w.active) ?? exact ?? matches[0]!
    return { ok: true, hwnd: picked.hwnd, window: picked }
  }
  return { ok: false, error: '未指定窗口' }
}

/** Turn any UIA response into model-facing text. */
export function renderUiaResponse(response: UiaResponse): string {
  if (response.ok !== true) {
    const code = response.code !== undefined && response.code !== '' ? `（${response.code}）` : ''
    return `失败${code}：${response.error ?? '未知错误'}`
  }
  const text = typeof response.text === 'string' ? response.text : ''
  if (response.done === undefined) {
    return text === '' ? '（空）' : text
  }
  const done = response.done
  const labels: Record<string, string> = {
    invoked: '已触发',
    default_action: '已执行默认动作',
    toggled: '已切换开关',
    selected: '已选中',
    expand_collapse: '已展开/收起',
    focused: '已聚焦',
    value_set: '已写入内容',
    expanded: '已展开',
    collapsed: '已收起',
    scrolled_into_view: '已滚动到可见位置',
    range_set: '已设置数值',
  }
  const head = `ui_act ${labels[done] ?? done}：${response.element ?? ''}`
  const note = typeof response.note === 'string' && response.note !== '' ? response.note : ''
  if (response.refreshed === true && text !== '') {
    return `${head}。${note === '' ? '\n' : note + '\n'}${text}`
  }
  if (note !== '') return `${head}。${note}`
  return `${head}。`
}
