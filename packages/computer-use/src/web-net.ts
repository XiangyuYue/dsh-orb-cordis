/**
 * 只读抓取的共用底层：SSRF 防护、超时、重定向、体积上限、60 秒内存缓存。
 *
 * 只服务 `read_feed`。网页正文交给官方的 `web_fetch`（`@deepseek-ai/dsh-tool-web`），
 * 这里不复制一份网页抽取。
 *
 * 几个刻意的取舍：
 *
 * ① **零第三方依赖**：`node:http` / `node:https` 直接发请求，不给宿主多背一个包。
 *
 * ② **重定向自己跟**：项目里每次跳转都要重新过一遍 SSRF 检查——`http://public/ → http://127.0.0.1/`
 *    这种绕过，只有让 302 停下来重新判才防得住。最多跟 3 次。
 *
 * ③ **抓取函数可注入**：`request` 是参数，测试传假的，一行都不联网。
 *
 * ④ **缓存按原始 URL 记 60 秒**：她一轮里常把同一个源读两遍。缓存只放内存、只在进程内，
 *    不落盘；超过 64 条按写入顺序淘汰最旧的。
 */

import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

/** 写死在 UA 里：对方网管看日志时能认出这是谁。 */
export const USER_AGENT = 'dsh-orb/0.2.0 (+personal assistant)'

/** 一次抓取的总预算（秒数是规格，写进错误文案）。 */
export const FETCH_TIMEOUT_MS = 15_000

/** 允许跟随的跳转次数。 */
export const MAX_REDIRECTS = 3

/** 同一个 URL 的缓存寿命。 */
export const CACHE_TTL_MS = 60_000

const MAX_CACHE_ENTRIES = 64

const TIMEOUT_MARK = 'dsh-orb-timeout'

/** 一次底层请求的结果。跳转时 `body` 为空、`location` 有值。 */
export interface RawResponse {
  readonly status: number
  readonly location?: string
  readonly body: string
  readonly truncated: boolean
}

export interface RawRequestInit {
  /** 这次请求允许花的毫秒数（总预算里剩下多少）。 */
  readonly timeoutMs: number
  /** 响应体上限，超了就截断并标 `truncated`。 */
  readonly maxBytes: number
}

/** 底层请求函数；测试用它替换成假实现。 */
export type RawRequest = (url: URL, init: RawRequestInit) => Promise<RawResponse>

export type UrlCheck =
  | { readonly ok: true, readonly url: URL }
  | { readonly ok: false, readonly error: string }

export interface FetchedText {
  readonly ok: true
  /** 跟随跳转之后的最终地址。 */
  readonly url: string
  readonly status: number
  readonly body: string
  readonly truncated: boolean
  readonly cached: boolean
}

export type FetchTextResult = FetchedText | { readonly ok: false, readonly error: string }

export interface FetcherDeps {
  /** 换掉真实网络；测试注入假函数。 */
  readonly request?: RawRequest
  /** 换掉时钟；测试用它跨过 60 秒缓存。 */
  readonly now?: () => number
}

interface CacheEntry {
  readonly at: number
  readonly url: string
  readonly status: number
  readonly body: string
  readonly truncated: boolean
  /** 写进缓存时用的上限，决定截断的 body 能不能满足更大的上限。 */
  readonly cappedAt: number
}

/**
 * 本机 / 内网主机名判定。返回中文原因，空串表示可以抓。
 *
 * 只看**解析后的主机名字面**，不做 DNS 解析：域名解析到内网 IP 的 rebinding 这种极端情况
 * 不在这一层挡（报告里已写明）。列表按任务书：localhost、127/8、::1、10/8、172.16–31/12、
 * 192.168/16、169.254/16、.local、.internal。
 */
export function blockedHostReason(hostname: string): string {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.+$/, '')
  if (host === '') return '地址里没有主机名'
  if (host === 'localhost' || host.endsWith('.localhost')) return '本机地址'
  if (host.endsWith('.local') || host.endsWith('.internal')) return '本地域名'

  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (v4 !== null) {
    const a = Number(v4[1])
    const b = Number(v4[2])
    if (!Number.isFinite(a) || !Number.isFinite(b)) return ''
    if (a === 0 || a === 127) return '本机地址'
    if (a === 10) return '内网地址'
    if (a === 172 && b >= 16 && b <= 31) return '内网地址'
    if (a === 192 && b === 168) return '内网地址'
    if (a === 169 && b === 254) return '链路本地地址'
    return ''
  }

  if (host === '::1' || host === '0:0:0:0:0:0:0:1') return '本机地址'
  if (host === '::' || host === '0:0:0:0:0:0:0:0') return '本机地址'
  // IPv4 映射地址（[::ffff:7f00:1] 之类）一律不认，省得逐段拆。
  if (host.startsWith('::ffff:')) return 'IPv4 映射地址'
  if (/^f[cd][0-9a-f]{0,2}:/.test(host)) return '内网地址'
  if (/^fe[89ab][0-9a-f]?:/.test(host)) return '链路本地地址'
  return ''
}

/** 协议与主机检查。任何一次跳转都要重新过这一关。 */
export function checkUrl(raw: string): UrlCheck {
  const text = raw.trim()
  if (text === '') return { ok: false, error: '链接不能为空' }
  let url: URL
  try {
    url = new URL(text)
  } catch {
    return { ok: false, error: `链接格式不对：${text.slice(0, 120)}` }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: `只允许 http/https 链接，收到的是 ${url.protocol.replace(':', '')}` }
  }
  const reason = blockedHostReason(url.hostname)
  if (reason !== '') {
    return { ok: false, error: `拒绝访问${reason}（SSRF 防护，只读公网）：${url.hostname}` }
  }
  return { ok: true, url }
}

/**
 * 造一个带缓存的抓取器。
 *
 * 返回的 `cache` 只给测试看命中与否，业务方不该改它。
 */
export function createFetcher(deps: FetcherDeps = {}): {
  fetchText: (raw: string, maxBytes: number) => Promise<FetchTextResult>
  cache: Map<string, CacheEntry>
  clearCache: () => void
} {
  const send = deps.request ?? requestOnce
  const now = deps.now ?? ((): number => Date.now())
  const cache = new Map<string, CacheEntry>()

  async function fetchText(raw: string, maxBytes: number): Promise<FetchTextResult> {
    const checked = checkUrl(raw)
    if (!checked.ok) return checked

    const key = checked.url.toString()
    const startedAt = now()
    const hit = cache.get(key)
    if (hit !== undefined && startedAt - hit.at < CACHE_TTL_MS) {
      const coversCap = !hit.truncated || hit.cappedAt >= maxBytes
      if (coversCap) {
        return {
          ok: true,
          url: hit.url,
          status: hit.status,
          body: hit.body,
          truncated: hit.truncated,
          cached: true,
        }
      }
    }

    const deadline = startedAt + FETCH_TIMEOUT_MS
    let current = checked.url
    let redirects = 0
    try {
      for (;;) {
        const remaining = deadline - now()
        if (remaining <= 0) return { ok: false, error: `抓取超时（${FETCH_TIMEOUT_MS / 1000} 秒）` }
        const response = await send(current, { timeoutMs: remaining, maxBytes })
        if (response.status >= 300 && response.status < 400) {
          const location = response.location?.trim() ?? ''
          if (location === '') return { ok: false, error: `跳转缺少 Location（HTTP ${response.status}）` }
          if (redirects >= MAX_REDIRECTS) {
            return { ok: false, error: `跳转超过 ${MAX_REDIRECTS} 次，放弃` }
          }
          redirects += 1
          let next: URL
          try {
            next = new URL(location, current)
          } catch {
            return { ok: false, error: '跳转地址格式不对' }
          }
          const recheck = checkUrl(next.toString())
          if (!recheck.ok) return { ok: false, error: `跳转被拒绝：${recheck.error}` }
          current = recheck.url
          continue
        }
        if (response.status < 200 || response.status >= 300) {
          return { ok: false, error: `服务器返回 HTTP ${response.status}` }
        }
        const entry: CacheEntry = {
          at: now(),
          url: current.toString(),
          status: response.status,
          body: response.body,
          truncated: response.truncated,
          cappedAt: maxBytes,
        }
        if (!cache.has(key) && cache.size >= MAX_CACHE_ENTRIES) {
          const oldest = cache.keys().next()
          if (!oldest.done) cache.delete(oldest.value)
        }
        cache.set(key, entry)
        return {
          ok: true,
          url: entry.url,
          status: entry.status,
          body: entry.body,
          truncated: entry.truncated,
          cached: false,
        }
      }
    } catch (error) {
      // 日志只留 URL 和状态，正文永远不进日志。
      console.warn(`dsh-orb: read_feed fetch failed url=${current.toString()} status=error`)
      return { ok: false, error: describeFetchError(error) }
    }
  }

  return { fetchText, cache, clearCache: () => cache.clear() }
}

function describeFetchError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (message.includes(TIMEOUT_MARK) || /timed? ?out/i.test(message)) {
    return `抓取超时（${FETCH_TIMEOUT_MS / 1000} 秒）`
  }
  if (/ENOTFOUND|EAI_AGAIN/.test(message)) return '域名解析失败，检查网址有没有写错'
  if (/ECONNREFUSED/.test(message)) return '对方拒绝连接'
  if (/ECONNRESET|socket hang up/i.test(message)) return '连接被对方断开'
  if (/certificate|CERT_/i.test(message)) return 'HTTPS 证书有问题'
  return `抓取失败：${message.slice(0, 120)}`
}

/** 一次 GET，不跟跳转（跳转由 {@link createFetcher} 落地后重判）。 */
function requestOnce(url: URL, init: RawRequestInit): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const send = url.protocol === 'https:' ? httpsRequest : httpRequest
    let settled = false
    const finish = (value: RawResponse): void => {
      if (settled) return
      settled = true
      resolve(value)
    }
    const fail = (error: unknown): void => {
      if (settled) return
      settled = true
      reject(error instanceof Error ? error : new Error(String(error)))
    }
    const req = send(url, {
      method: 'GET',
      headers: {
        'user-agent': USER_AGENT,
        accept: 'application/rss+xml, application/atom+xml, application/xml;q=0.9, text/xml;q=0.9, */*;q=0.8',
        'accept-encoding': 'identity',
      },
    }, (res) => {
      const status = res.statusCode ?? 0
      const charset = charsetFromContentType(String(res.headers['content-type'] ?? ''))
      const location = typeof res.headers.location === 'string' ? res.headers.location : ''
      if (status >= 300 && status < 400) {
        res.resume()
        if (location === '') finish({ status, body: '', truncated: false })
        else finish({ status, location, body: '', truncated: false })
        return
      }
      const chunks: Buffer[] = []
      let size = 0
      let truncated = false
      const done = (): void => {
        finish({ status, body: decodeBody(chunks, charset), truncated })
      }
      res.on('data', (chunk: Buffer) => {
        if (settled) return
        const room = init.maxBytes - size
        if (room <= 0) {
          truncated = true
          res.destroy()
          done()
          return
        }
        if (chunk.length > room) {
          chunks.push(chunk.subarray(0, room))
          size += room
          truncated = true
          res.destroy()
          done()
          return
        }
        chunks.push(chunk)
        size += chunk.length
      })
      res.on('end', done)
      res.on('error', fail)
    })
    req.setTimeout(init.timeoutMs, () => req.destroy(new Error(TIMEOUT_MARK)))
    req.on('error', fail)
    req.end()
  })
}

function charsetFromContentType(contentType: string): string {
  const match = /charset\s*=\s*["']?([\w-]+)/i.exec(contentType)
  return match?.[1] ?? ''
}

/** 先认头部 charset，没有就嗅 XML 声明，最后按 UTF-8。 */
function decodeBody(chunks: Buffer[], charset: string): string {
  const buffer = Buffer.concat(chunks)
  const label = normalizeCharset(charset !== '' ? charset : sniffCharset(buffer))
  try {
    return new TextDecoder(label).decode(buffer)
  } catch {
    return buffer.toString('utf8')
  }
}

function sniffCharset(buffer: Buffer): string {
  const head = buffer.subarray(0, 256).toString('latin1')
  const match = /<\?xml[^>]*encoding\s*=\s*["']([\w-]+)["']/i.exec(head)
  return match?.[1] ?? ''
}

function normalizeCharset(label: string): string {
  const lower = label.trim().toLowerCase()
  if (lower === '' || lower === 'utf8' || lower === 'utf-8' || lower === 'ascii') return 'utf-8'
  if (lower === 'gb2312' || lower === 'gbk') return 'gb18030'
  if (lower === 'latin1' || lower === 'iso-8859-1') return 'windows-1252'
  return lower
}
