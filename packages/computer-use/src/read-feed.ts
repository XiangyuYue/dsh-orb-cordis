/**
 * read_feed —— 把 RSS / Atom 读成一份很短的清单。
 *
 * 为什么不是「抓网页」：网页正文由官方 `web_fetch`（`@deepseek-ai/dsh-tool-web`）负责，
 * 不重复造。但 `web_fetch` 把 RSS 原样丢回来就是一大坨 XML——几百个标签、几十条旧闻，
 * 既贵又容易让模型看岔。这里只回「标题 — 一句话摘要 — 链接」，让她一眼扫完。
 *
 * 解析刻意用正则和字符串切分：喂进来的都是自家订阅的源，不值得为它引一个 XML 解析器
 * （宿主每多一个依赖，出包和升级就多一处会坏的地方）。
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { RawRequest } from './web-net.ts'
import { createFetcher } from './web-net.ts'

export const name = 'tool-read-feed'

export const inject = ['tools']

export const TOOL_NAME = 'read_feed'

export const DESCRIPTION = 'Read an RSS/Atom feed and list recent items: title, short summary, link.'

/** feed 响应体上限 2 MB；超了截断，解析尽量继续。 */
export const MAX_FEED_BYTES = 2 * 1024 * 1024

/** 摘要上限（字）。 */
const SUMMARY_MAX = 120

/** 整份清单上限（字），避免一轮里为了一个源烧掉几千 token。 */
const LIST_MAX = 2000

const DEFAULT_COUNT = 5

export interface FeedItem {
  readonly title: string
  readonly link: string
  readonly summary: string
  /** 本地时间的 `MM-DD HH:mm`；解析不了就给原始字符串。 */
  readonly published: string
}

export interface ParsedFeed {
  readonly title: string
  readonly items: FeedItem[]
}

export interface ReadFeedDeps {
  /** 底层 GET；测试传假的，永不联网。 */
  readonly request?: RawRequest
  readonly now?: () => number
}

interface FeedArgs {
  readonly url?: unknown
  readonly count?: unknown
}

export function apply(
  ctx: { tools: { register(tool: unknown): void } },
  deps: ReadFeedDeps = {},
): void {
  const fetcher = createFetcher(deps)
  ctx.tools.register(defineTool({
    name: TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      url: {
        type: 'string',
        required: true,
        description: 'RSS or Atom feed URL. Must be a public http(s) address.',
      },
      count: {
        type: 'number',
        description: 'How many items to list, 1-10. Defaults to 5.',
      },
    },
    output: {
      render(_args: unknown, value: any) {
        if (value?.ok !== true) {
          return [{ type: 'text' as const, text: `这个源读不了：${String(value?.error ?? '未知原因')}` }]
        }
        const items: FeedItem[] = Array.isArray(value.items) ? value.items : []
        if (items.length === 0) {
          return [{ type: 'text' as const, text: '这个源现在没有条目。' }]
        }
        const lines: string[] = []
        let used = 0
        let listed = 0
        for (const item of items) {
          const title = String(item.title ?? '').trim() || '（无标题）'
          const stamp = String(item.published ?? '').trim()
          const summary = String(item.summary ?? '').trim()
          const link = String(item.link ?? '').trim()
          const head = stamp === '' ? `${listed + 1}. ${title}` : `${listed + 1}. ${title}（${stamp}）`
          const line = [head, summary, link].filter((part) => part !== '').join(' — ')
          if (used + line.length + 1 > LIST_MAX) break
          lines.push(line)
          used += line.length + 1
          listed += 1
        }
        const tail: string[] = []
        if (value.truncated === true) tail.push('（源文件超过 2 MB，只读了前 2 MB）')
        const more = items.length - listed + (Number(value.more) || 0)
        if (more > 0) tail.push(`（还有 ${more} 条没列；要更多就把 count 调大）`)
        return [{ type: 'text' as const, text: [...lines, ...tail].join('\n') }]
      },
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          error: { type: 'string' },
          title: { type: 'string' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                title: { type: 'string' },
                link: { type: 'string' },
                summary: { type: 'string' },
                published: { type: 'string' },
              },
            },
          },
          more: { type: 'number' },
          truncated: { type: 'boolean' },
        },
      },
    },
    async execute(args: FeedArgs) {
      const url = typeof args.url === 'string' ? args.url.trim() : ''
      if (url === '') return { ok: false, error: 'url 不能为空' }
      const count = Math.min(10, Math.max(1, Math.round(Number(args.count) || DEFAULT_COUNT)))

      const got = await fetcher.fetchText(url, MAX_FEED_BYTES)
      if (got.ok !== true) return { ok: false, error: got.error }

      const head = got.body.slice(0, 8192)
      if (/<html[\s>]/i.test(head) && !/<(rss|feed)\b/i.test(head)) {
        return { ok: false, error: '这个地址返回的是网页，不是 RSS/Atom；读网页请用 web_fetch' }
      }
      if (!/<(rss|feed|rdf:RDF)\b/i.test(head)) {
        return { ok: false, error: '这个地址不像是 RSS/Atom（没找到 <rss> / <feed>）' }
      }

      const parsed = parseFeed(got.body)
      if (parsed.items.length === 0) {
        return { ok: false, error: 'RSS/Atom 里没有条目（可能是空 feed）' }
      }
      return {
        ok: true,
        title: parsed.title,
        items: parsed.items.slice(0, count),
        more: Math.max(0, parsed.items.length - count),
        truncated: got.truncated,
      }
    },
  }))
}

/** 容错解析：同时认 RSS 2.0 的 `<item>` 和 Atom 的 `<entry>`。 */
export function parseFeed(xml: string): ParsedFeed {
  const text = String(xml ?? '')
  const kind: 'rss' | 'atom' = /<item\b/i.test(text) ? 'rss' : /<entry\b/i.test(text) ? 'atom' : 'rss'
  const blocks = matchBlocks(text, kind)
  const title = clampText(collapse(plainText(tagContent(text, 'title'))), 160)
  const items: FeedItem[] = []
  for (const block of blocks) {
    const rawTitle = collapse(plainText(tagContent(block, 'title')))
    const itemTitle = clampText(rawTitle || '（无标题）', 160)
    const link = kind === 'atom' ? atomLink(block) : rssLink(block)
    const summary = summaryOf(block, kind, rawTitle)
    const published = itemDate(block)
    if (rawTitle === '' && link === '' && summary === '') continue
    items.push({ title: itemTitle, link, summary, published })
  }
  return { title: title || '未命名 feed', items }
}

function matchBlocks(text: string, kind: 'rss' | 'atom'): string[] {
  const tag = kind === 'atom' ? 'entry' : 'item'
  const closed = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)</${tag}\\s*>`, 'gi')
  const blocks = [...text.matchAll(closed)].map((match) => match[1] ?? '')
  if (blocks.length > 0) return blocks
  // 没有闭合标签的脏 feed：按开标签切，尽量抢救出几条。
  const opener = new RegExp(`<${tag}\\b[^>]*>`, 'i')
  return text
    .split(opener)
    .slice(1)
    .map((part) => part.split(new RegExp(`</${tag}\\s*>|<${tag}\\b`, 'i'))[0] ?? '')
    .filter((part) => part.trim() !== '')
}

function tagContent(block: string, tag: string): string {
  const escaped = escapeRegExp(tag)
  const pattern = new RegExp(`<${escaped}\\b[^>]*>([\\s\\S]*?)</${escaped}\\s*>`, 'i')
  return pattern.exec(block)?.[1] ?? ''
}

function rssLink(block: string): string {
  const direct = tagContent(block, 'link').trim()
  if (/^https?:\/\//i.test(direct)) return direct
  const href = attrValue(tagContent(block, 'link'), 'href')
  if (href !== '') return href
  const attrHref = firstLinkHref(block)
  if (attrHref !== '') return attrHref
  const guid = tagContent(block, 'guid').trim()
  if (/^https?:\/\//i.test(guid)) return guid
  return ''
}

/** Atom：优先 rel="alternate"（或没写 rel 的），没有就退回任意 href。 */
function atomLink(block: string): string {
  const links = [...block.matchAll(/<link\b([^>]*)\/?>/gi)]
  let fallback = ''
  for (const match of links) {
    const attrs = match[1] ?? ''
    const href = attrValue(attrs, 'href')
    if (href === '') continue
    const rel = attrValue(attrs, 'rel').toLowerCase()
    if (rel === '' || rel === 'alternate') return href
    if (fallback === '') fallback = href
  }
  const id = tagContent(block, 'id').trim()
  if (/^https?:\/\//i.test(id)) return id
  return fallback
}

function firstLinkHref(block: string): string {
  for (const match of block.matchAll(/<link\b([^>]*)\/?>/gi)) {
    const href = attrValue(match[1] ?? '', 'href')
    if (href !== '') return href
  }
  return ''
}

function attrValue(source: string, attribute: string): string {
  const pattern = new RegExp(`(?:^|\\s)${escapeRegExp(attribute)}\\s*=\\s*("([^"]*)"|'([^']*)')`, 'i')
  const match = pattern.exec(source)
  return match?.[2] ?? match?.[3] ?? ''
}

function summaryOf(block: string, kind: 'rss' | 'atom', title: string): string {
  const candidates = kind === 'atom'
    ? ['summary', 'content']
    : ['description', 'content:encoded', 'summary', 'content']
  for (const tag of candidates) {
    const plain = collapse(plainText(tagContent(block, tag)))
    if (plain === '') continue
    if (plain === title) continue
    return clampText(plain, SUMMARY_MAX)
  }
  return ''
}

function itemDate(block: string): string {
  for (const tag of ['pubDate', 'published', 'updated', 'dc:date']) {
    const raw = collapse(plainText(tagContent(block, tag)))
    if (raw === '') continue
    const at = Date.parse(raw)
    if (Number.isFinite(at)) return formatStamp(at)
    return clampText(raw, 40)
  }
  return ''
}

function formatStamp(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 剥脚本、样式、标签，解实体，压空白。 */
export function plainText(input: string): string {
  // 两遍：先剥真标签，解完实体再剥一遍——Atom 的 summary 常把 HTML 转义了一遍。
  return collapse(stripMarkup(decodeEntities(stripMarkup(String(input ?? '')))))
}

function stripMarkup(input: string): string {
  return input
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // 只认真正的标签（`<` 后跟字母或斜杠）。正文里的「a < b」不能被吃掉。
    .replace(/<\/?[a-z][^>]*>/gi, ' ')
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  hellip: '…',
  mdash: '—',
  ndash: '–',
  rsquo: '’',
  lsquo: '‘',
  ldquo: '“',
  rdquo: '”',
}

/** 常见 HTML/XML 实体；认不出的原样留着，别把正文吃掉。 */
export function decodeEntities(input: string): string {
  return input.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (whole, body: string) => {
    const key = body.toLowerCase()
    if (key.startsWith('#x')) {
      const code = Number.parseInt(key.slice(2), 16)
      return Number.isFinite(code) ? fromCodePoint(code, whole) : whole
    }
    if (key.startsWith('#')) {
      const code = Number.parseInt(key.slice(1), 10)
      return Number.isFinite(code) ? fromCodePoint(code, whole) : whole
    }
    return NAMED_ENTITIES[key] ?? whole
  })
}

function fromCodePoint(code: number, fallback: string): string {
  try {
    return String.fromCodePoint(code)
  } catch {
    return fallback
  }
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function clampText(text: string, limit: number): string {
  const chars = [...text]
  if (chars.length <= limit) return text
  return `${chars.slice(0, limit - 1).join('')}…`
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
