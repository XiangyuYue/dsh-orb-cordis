/**
 * Pluggable HTTP dual-mode vision LLM transport for the reflex bridge,
 * with a Kimi Code (`k3.2-flash`) default preset and DPAPI credential caching.
 *
 * Fast mode  (System 1): stream=true, reasoning_effort='none', NO temperature / enable_thinking.
 * Reflect    (System 2): stream=false, reasoning_effort='low', response_format=json_object.
 * Credentials are read-only from DSH's DPAPI store (mtime-cached); NEVER calls refresh_token.
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

export type KimiTokenProvider = (forceRefresh?: boolean) => Promise<string>

const DEFAULT_BASE_URL = 'https://api.kimi.com/coding/v1/chat/completions'
const DEFAULT_MODEL = 'k3.2-flash'
const DEFAULT_FAST_PROMPT_CACHE_KEY = 'dsh-orb-reflex-fast'

// ---------------------------------------------------------------------------
// Error & secret sanitization
// ---------------------------------------------------------------------------

export function sanitizeLlmErrorMessage(input: unknown, extraSecrets: Array<string | undefined> = []): string {
  let s = input instanceof Error ? input.message : String(input ?? 'unknown error')
  for (const sec of extraSecrets) {
    if (typeof sec === 'string' && sec.length >= 6) s = s.split(sec).join('<REDACTED>')
  }
  s = s.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer <REDACTED>')
  s = s.replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{5,}/g, '<REDACTED_JWT>')
  s = s.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, '<REDACTED_KEY>')
  // Long opaque token-like strings (32+ chars of token alphabet) never belong in error messages.
  s = s.replace(/\b[A-Za-z0-9_-]{40,}\b/g, '<REDACTED_LONG>')
  if (s.length > 500) s = s.slice(0, 500) + '...[truncated]'
  return s
}

// ---------------------------------------------------------------------------
// DPAPI decryption: koffi (fast path, verified healthy) + PowerShell DPAPI fallback
// ---------------------------------------------------------------------------

interface KoffiBlob {
  cbData: number
  pbData: unknown
}

interface DpapiFuncs {
  unprotect(cipher: Buffer): Buffer
}

export type KoffiLoader = () => any

let cachedKoffi: any | null = null
let cachedDpapiFuncs: DpapiFuncs | null = null
let testKoffiLoader: KoffiLoader | null = null
let preferPowerShellDpapi = false

/**
 * Verify a koffi module is actually usable (JS and native addon versions match).
 * A broken packaged copy can `require` fine yet throw "Mismatched native Koffi modules"
 * the moment `load`/`struct`/`func` touches native code.
 */
function probeKoffiUsable(k: any): boolean {
  if (!k || typeof k.load !== 'function' || typeof k.struct !== 'function') return false
  try {
    k.struct('DSH_ORB_KOFFI_PROBE_' + Math.random().toString(36).slice(2, 12), { cbData: 'uint32', pbData: 'uint8 *' })
    const crypt32 = k.load('crypt32.dll')
    if (!crypt32) return false
    const kernel32 = k.load('kernel32.dll')
    const getLastError = kernel32.func('uint32 __stdcall GetLastError()')
    getLastError()
    return true
  } catch {
    return false
  }
}

/**
 * Shared koffi loader: external `DSH_ORB_KOFFI_DIR` copy first (never locks native images inside
 * the installed package), then local resolution, then `<DSH_HOME>/dsh-orb/native/koffi-*` copies.
 * Returns `null` when every candidate fails (callers fall back or skip best-effort features).
 */
export function loadKoffi(): any {
  if (testKoffiLoader) {
    try {
      return testKoffiLoader() ?? null
    } catch {
      return null
    }
  }
  if (cachedKoffi) return cachedKoffi
  if (process.platform !== 'win32') return null

  const dir = process.env.DSH_ORB_KOFFI_DIR
  if (typeof dir === 'string' && dir !== '') {
    try {
      const k = createRequire(join(dir, 'index.js'))('koffi')
      if (probeKoffiUsable(k)) {
        cachedKoffi = k
        return k
      }
    } catch {
      // fall through to local package resolution
    }
  }

  try {
    const k = createRequire(import.meta.url)('koffi')
    if (probeKoffiUsable(k)) {
      cachedKoffi = k
      return k
    }
  } catch {
    // fall through to dsh-home native copies
  }

  try {
    const nativeRoot = dshHomePath('dsh-orb', 'native')
    if (existsSync(nativeRoot)) {
      const names = readdirSync(nativeRoot, { withFileTypes: true })
        .filter((e) => e.isDirectory() && e.name.startsWith('koffi-'))
        .map((e) => e.name)
        .sort()
        .reverse()
      for (const name of names) {
        const sub = join(nativeRoot, name)
        try {
          if (!existsSync(join(sub, 'node_modules', 'koffi'))) continue
          const k = createRequire(join(sub, 'index.js'))('koffi')
          if (probeKoffiUsable(k)) {
            cachedKoffi = k
            return k
          }
        } catch {
          // try next koffi-* directory
        }
      }
    }
  } catch {
    // ignore directory scan errors
  }

  return null
}

/** Test-only hook to simulate missing or mismatched koffi; pass null to restore production behavior. */
export function __setKoffiLoaderForTest(fn: KoffiLoader | null): void {
  testKoffiLoader = fn
  cachedKoffi = null
  cachedDpapiFuncs = null
  preferPowerShellDpapi = false
}

function getDpapiFuncs(koffi: any): DpapiFuncs {
  if (cachedDpapiFuncs) return cachedDpapiFuncs
  if (process.platform !== 'win32') throw new Error('DPAPI credential provider is only supported on Windows')
  const structName = 'DSH_ORB_DPAPI_DATA_BLOB'
  koffi.struct(structName, { cbData: 'uint32', pbData: 'uint8 *' })
  const crypt32 = koffi.load('crypt32.dll')
  const kernel32 = koffi.load('kernel32.dll')
  const unprotectFn = crypt32.func(
    'int __stdcall CryptUnprotectData(' + structName + ' *pDataIn, void *ppszDataDescr, void *pOptionalEntropy, void *pvReserved, void *pPromptStruct, uint32 dwFlags, void *pDataOut)',
  )
  const localFree = kernel32.func('void * __stdcall LocalFree(void *hMem)')

  cachedDpapiFuncs = {
    unprotect(cipher: Buffer): Buffer {
      const inBlob: KoffiBlob = { cbData: cipher.length, pbData: cipher }
      const outPtr = koffi.alloc(structName, 1)
      const ok = unprotectFn(inBlob, null, null, null, null, 1, outPtr)
      if (!ok) throw new Error('CryptUnprotectData failed (HRESULT non-zero)')
      const outBlob = koffi.decode(outPtr, structName) as KoffiBlob
      if (!outBlob.cbData || !outBlob.pbData) {
        if (outBlob.pbData) localFree(outBlob.pbData)
        throw new Error('CryptUnprotectData returned empty payload')
      }
      const plain = Buffer.from(koffi.view(outBlob.pbData, outBlob.cbData))
      try {
        return Buffer.from(plain) // independent copy
      } finally {
        plain.fill(0)
        localFree(outBlob.pbData)
      }
    },
  }
  return cachedDpapiFuncs
}

// Pure ASCII script; ciphertext/plaintext travel ONLY over stdin/stdout binary streams,
// never command-line arguments, never temp files, and outputs are never logged.
const PS_DPAPI_SCRIPT = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $ms=New-Object System.IO.MemoryStream; [Console]::OpenStandardInput().CopyTo($ms); $b=[Security.Cryptography.ProtectedData]::Unprotect($ms.ToArray(),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); $s=[Console]::OpenStandardOutput(); $s.Write($b,0,$b.Length); $s.Flush()"

function unprotectWithPowerShell(cipher: Buffer): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let child: ReturnType<typeof spawn>
    try {
      child = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', PS_DPAPI_SCRIPT], {
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (err) {
      reject(new Error('PowerShell DPAPI spawn failed: ' + sanitizeLlmErrorMessage(err)))
      return
    }
    const outStream = child.stdout
    const errStream = child.stderr
    const inStream = child.stdin
    if (!outStream || !errStream || !inStream) {
      try { child.kill() } catch { /* ignore */ }
      reject(new Error('PowerShell DPAPI unprotect failed (stdio unavailable)'))
      return
    }
    const outChunks: Buffer[] = []
    let errText = ''
    let settled = false
    const finish = (err: Error | null, buf?: Buffer): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(buf as Buffer)
    }
    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish(new Error('PowerShell DPAPI unprotect failed (timeout)'))
    }, 10_000)
    outStream.on('data', (chunk: Buffer | string) => {
      outChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    })
    errStream.on('data', (chunk: Buffer | string) => {
      if (errText.length < 200) errText += chunk.toString('utf8')
    })
    child.on('error', (err) => {
      finish(new Error('PowerShell DPAPI unprotect failed (spawn error: ' + sanitizeLlmErrorMessage(err).slice(0, 80) + ')'))
    })
    child.on('close', (code) => {
      if (code !== 0) {
        const detail = sanitizeLlmErrorMessage(errText.trim()).slice(0, 80)
        finish(new Error('PowerShell DPAPI unprotect failed (exit code ' + String(code) + ')' + (detail ? ': ' + detail : '')))
        return
      }
      const out = Buffer.concat(outChunks)
      for (const c of outChunks) c.fill(0)
      if (out.length === 0) {
        out.fill(0)
        finish(new Error('PowerShell DPAPI unprotect failed (exit code 0, empty output)'))
        return
      }
      finish(null, out)
    })
    inStream.on('error', () => { /* EPIPE handled via close exit code */ })
    inStream.end(cipher)
  })
}

async function unprotectDpapi(cipher: Buffer): Promise<Buffer> {
  if (process.platform !== 'win32') throw new Error('DPAPI credential provider is only supported on Windows')
  const order: Array<'koffi' | 'ps'> = preferPowerShellDpapi ? ['ps', 'koffi'] : ['koffi', 'ps']
  let lastErr: unknown = null
  for (const backend of order) {
    try {
      if (backend === 'koffi') {
        const k = loadKoffi()
        if (!k) throw new Error('koffi unavailable')
        return getDpapiFuncs(k).unprotect(cipher)
      }
      const plain = await unprotectWithPowerShell(cipher)
      preferPowerShellDpapi = true
      return plain
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error('DPAPI unprotect failed')
}

export function createDpapiTokenProvider(filePath?: string): KimiTokenProvider {
  const target = filePath ?? dshHomePath('storages', 'kimi-code-credentials.json.dpapi')
  let cache: { mtimeMs: number; size: number; token: string } | null = null

  return async (forceRefresh?: boolean): Promise<string> => {
    let st: ReturnType<typeof statSync>
    try {
      st = statSync(target)
    } catch {
      throw new Error('Kimi DPAPI credential file not found')
    }
    if (!forceRefresh && cache && cache.mtimeMs === st.mtimeMs && cache.size === st.size) {
      return cache.token
    }
    let cipher: Buffer | null = null
    let plain: Buffer | null = null
    try {
      cipher = readFileSync(target)
      plain = await unprotectDpapi(cipher)
      const obj = JSON.parse(plain.toString('utf8')) as Record<string, unknown>
      const raw = obj.accessToken ?? obj.access_token ?? ''
      const token = typeof raw === 'string' ? raw.trim() : ''
      if (!token) throw new Error('accessToken field missing in credentials JSON')
      cache = { mtimeMs: st.mtimeMs, size: st.size, token }
      return token
    } catch (err) {
      const msg = sanitizeLlmErrorMessage(err)
      throw new Error('Failed to load Kimi credentials: ' + msg)
    } finally {
      if (plain) plain.fill(0)
      if (cipher) cipher.fill(0)
    }
  }
}

export const createKimiTokenProvider = createDpapiTokenProvider

// ---------------------------------------------------------------------------
// Pluggable HTTP dual-mode transport
// ---------------------------------------------------------------------------

export interface HttpStreamLLMOptions {
  baseUrl?: string
  model?: string
  apiKeyProvider: KimiTokenProvider
  fastExtraBody?: Record<string, unknown>
  reflectExtraBody?: Record<string, unknown>
  fastMaxTokens?: number
  reflectMaxTokens?: number
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

export interface StreamFastResult {
  content: string
  ttftMs: number | null
  elapsedMs: number
  usage: Record<string, unknown>
}

export interface ReflectResult {
  content: string
  ttftMs: number | null
  elapsedMs: number
  usage: Record<string, unknown>
}

export interface HttpStreamLLM {
  streamFast(args: {
    reqId: string
    messages: unknown[]
    signal?: AbortSignal
    onDelta: (delta: string) => void | Promise<void>
  }): Promise<StreamFastResult>
  reflect(args: {
    reqId: string
    messages: unknown[]
    signal?: AbortSignal
  }): Promise<ReflectResult>
}

class HttpStatusError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.name = 'HttpStatusError'
    this.status = status
  }
}

export function normalizeChatCompletionsUrl(baseUrl?: string): string {
  const raw = (baseUrl ?? DEFAULT_BASE_URL).trim()
  const b = raw.replace(/\/+$/, '')
  if (b.endsWith('/chat/completions')) return b
  if (b.endsWith('/v1')) return b + '/chat/completions'
  return b
}

export function createHttpStreamLLM(opts: HttpStreamLLMOptions): HttpStreamLLM {
  const url = normalizeChatCompletionsUrl(opts.baseUrl)
  const model = opts.model?.trim() || DEFAULT_MODEL
  const fastMaxTokens = opts.fastMaxTokens ?? 768
  const reflectMaxTokens = opts.reflectMaxTokens ?? 2048
  const timeoutMs = opts.timeoutMs ?? 60_000
  const doFetch = opts.fetchImpl ?? globalThis.fetch.bind(globalThis)

  function buildFastBody(messages: unknown[]): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model,
      messages,
      stream: true,
      reasoning_effort: 'none',
      max_tokens: fastMaxTokens,
      stream_options: { include_usage: true },
      prompt_cache_key: DEFAULT_FAST_PROMPT_CACHE_KEY,
      ...(opts.fastExtraBody ?? {}),
    }
    // Hard safety: never send sampling temperature or enable_thinking to Kimi fast mode.
    delete body.temperature
    delete body.enable_thinking
    return body
  }

  function buildReflectBody(messages: unknown[]): Record<string, unknown> {
    return {
      model,
      messages,
      stream: false,
      reasoning_effort: 'low',
      response_format: { type: 'json_object' },
      max_tokens: reflectMaxTokens,
      ...(opts.reflectExtraBody ?? {}),
    }
  }

  async function withSignal<T>(external: AbortSignal | undefined, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (external?.aborted) {
      const e = new Error('LLM request aborted')
      e.name = 'AbortError'
      throw e
    }
    const ac = new AbortController()
    const timer = setTimeout(() => {
      const err = new Error('LLM request timed out after ' + timeoutMs + 'ms')
      err.name = 'TimeoutError'
      try { ac.abort(err) } catch { ac.abort() }
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    const onExternalAbort = (): void => {
      try { ac.abort() } catch { /* ignore */ }
    }
    if (external) external.addEventListener('abort', onExternalAbort, { once: true })
    try {
      return await fn(ac.signal)
    } finally {
      clearTimeout(timer)
      if (external) external.removeEventListener('abort', onExternalAbort)
    }
  }

  async function fetchRaw(body: Record<string, unknown>, token: string, external: AbortSignal | undefined, consume: (res: Response, signal: AbortSignal) => Promise<any>, signalOut?: { signal: AbortSignal }): Promise<any> {
    return withSignal(external, async (sig) => {
      if (signalOut) signalOut.signal = sig
      const res = await doFetch(url, {
        method: 'POST',
        headers: {
          'Authorization': 'Bearer ' + token,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
        signal: sig,
      })
      if (!res.ok) {
        let snippet = ''
        try {
          snippet = (await res.text()).slice(0, 800)
        } catch { /* ignore body read failure */ }
        throw new HttpStatusError(res.status, 'HTTP ' + res.status + (snippet ? ': ' + sanitizeLlmErrorMessage(snippet, [token]) : ''))
      }
      return consume(res, sig)
    })
  }

  async function runWith401Retry<T>(
    body: Record<string, unknown>,
    external: AbortSignal | undefined,
    consume: (res: Response, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    let token = await opts.apiKeyProvider(false)
    try {
      return await fetchRaw(body, token, external, consume)
    } catch (err) {
      if (err instanceof HttpStatusError && err.status === 401 && !external?.aborted) {
        token = await opts.apiKeyProvider(true)
        try {
          return await fetchRaw(body, token, external, consume)
        } catch (err2) {
          throw new Error(sanitizeLlmErrorMessage(err2, [token]))
        }
      }
      if (external?.aborted || (err as { name?: string } | null)?.name === 'AbortError') {
        const e = new Error('LLM request aborted')
        e.name = 'AbortError'
        throw e
      }
      throw new Error(sanitizeLlmErrorMessage(err, [token]))
    }
  }

  function consumeFast(res: Response, sig: AbortSignal, onDelta: (delta: string) => void | Promise<void>, t0: number) {
    return (async (): Promise<StreamFastResult> => {
      if (!res.body) throw new Error('LLM stream response has no body')
      const reader = res.body.getReader()
      const decoder = new TextDecoder('utf-8')
      let buf = ''
      let full = ''
      let ttftMs: number | null = null
      let usage: Record<string, unknown> = {}
      let done = false

      const handleLine = async (rawLine: string): Promise<void> => {
        let line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
        if (!line.trim() || line.startsWith(':')) return
        if (line.startsWith('data:')) line = line.slice(5).trimStart()
        if (!line) return
        if (line === '[DONE]') {
          done = true
          return
        }
        let obj: Record<string, unknown>
        try {
          obj = JSON.parse(line) as Record<string, unknown>
        } catch {
          // Ignore non-JSON keepalive lines
          return
        }
        if (obj.error && typeof obj.error === 'object') {
          const em = (obj.error as Record<string, unknown>).message
          throw new Error('LLM stream error: ' + sanitizeLlmErrorMessage(em ?? 'upstream error'))
        }
        if (obj.usage && typeof obj.usage === 'object') {
          usage = obj.usage as Record<string, unknown>
        }
        const choices = Array.isArray(obj.choices) ? obj.choices : []
        for (const c of choices) {
          if (!c || typeof c !== 'object') continue
          const delta = (c as Record<string, unknown>).delta as Record<string, unknown> | undefined
          const content = delta && typeof delta === 'object' ? delta.content : undefined
          // Forward ONLY non-empty string delta.content (ignore reasoning_content).
          if (typeof content === 'string' && content.length > 0) {
            if (ttftMs === null) ttftMs = Math.max(0, Math.round(performance.now() - t0))
            full += content
            await onDelta(content)
          }
        }
      }

      try {
        while (!done) {
          const chunk = await reader.read()
          if (chunk.done) break
          if (sig.aborted) {
            const e = new Error('LLM request aborted')
            e.name = 'AbortError'
            throw e
          }
          buf += decoder.decode(chunk.value, { stream: true })
          let nl = buf.indexOf('\n')
          while (nl !== -1 && !done) {
            const line = buf.slice(0, nl)
            buf = buf.slice(nl + 1)
            await handleLine(line)
            nl = buf.indexOf('\n')
          }
          if (done) {
            try { await reader.cancel() } catch { /* ignore */ }
            break
          }
        }
        if (!done && buf.trim()) {
          buf += decoder.decode()
          await handleLine(buf)
        }
      } catch (err) {
        try { await reader.cancel() } catch { /* ignore */ }
        throw err
      } finally {
        try { reader.releaseLock() } catch { /* ignore */ }
      }
      return {
        content: full,
        ttftMs,
        elapsedMs: Math.max(0, Math.round(performance.now() - t0)),
        usage,
      }
    })()
  }

  async function consumeReflect(res: Response, t0: number): Promise<ReflectResult> {
    const text = await res.text()
    let obj: Record<string, unknown>
    try {
      obj = JSON.parse(text) as Record<string, unknown>
    } catch {
      throw new Error('Reflect LLM returned non-JSON HTTP body: ' + sanitizeLlmErrorMessage(text.slice(0, 200)))
    }
    const choices = Array.isArray(obj.choices) ? obj.choices : []
    const first = choices[0] as Record<string, unknown> | undefined
    const msg = first?.message as Record<string, unknown> | undefined
    const content = msg && typeof msg.content === 'string' ? msg.content : ''
    if (!content) throw new Error('Reflect LLM response missing choices[0].message.content')
    const usage = obj.usage && typeof obj.usage === 'object' ? (obj.usage as Record<string, unknown>) : {}
    const elapsedMs = Math.max(0, Math.round(performance.now() - t0))
    return { content, ttftMs: elapsedMs, elapsedMs, usage }
  }

  return {
    streamFast: async ({ messages, signal, onDelta }) => {
      const t0 = performance.now()
      return runWith401Retry(buildFastBody(messages), signal, (res, sig) => consumeFast(res, sig, onDelta, t0))
    },
    reflect: async ({ messages, signal }) => {
      const t0 = performance.now()
      return runWith401Retry(buildReflectBody(messages), signal, (res) => consumeReflect(res, t0))
    },
  }
}

export const createHttpDualModeTransport = createHttpStreamLLM
