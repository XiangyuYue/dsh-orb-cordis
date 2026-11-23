import { readFileSync } from 'node:fs'
/**
 * Tavily 搜索工具：给悬浮球一个能真正用起来的网页搜索。
 *
 * 为什么不用 DSH 自带的 `dsh-web-search-deepseek`：那个插件说的是 DeepSeek 的「messages」协议
 * （`baseURL + /messages`、头部鉴权），而 Tavily 是 `POST /search` + 请求体里的 `api_key`，
 * 协议不兼容，指过去只会 404/401。这里按 Tavily 自己的协议实现。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'tool-tavily-search'

export const inject = ['tools']

export const TOOL_NAME = 'tavily_search'

const ENDPOINT = 'https://api.tavily.com/search'

const DESCRIPTION = 'Search the web and get titles, URLs and snippets. '
  + 'Use it for anything current: news, prices, docs, releases, or when the user asks you to look something up. '
  + 'Returns at most max_results entries, each with a short content snippet.'

interface SearchArgs {
  readonly query?: unknown
  readonly max_results?: unknown
  readonly topic?: unknown
}

export function apply(ctx: { tools: { register(tool: unknown): void } }): void {
  ctx.tools.register(defineTool({
    name: TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      query: {
        type: 'string',
        required: true,
        description: 'What to search for. Keep it short; natural language is fine.',
      },
      max_results: {
        type: 'number',
        description: 'How many results to return, 1-10. Defaults to 5.',
      },
      topic: {
        type: 'string',
        description: 'Optional Tavily topic hint: "general" (default) or "news".',
      },
    },
    output: {
      render(_args: unknown, value: any) {
        if (value?.ok !== true) return [{ type: 'text' as const, text: `搜索失败：${String(value?.error ?? 'unknown')}` }]
        const items = Array.isArray(value.results) ? value.results : []
        if (items.length === 0) return [{ type: 'text' as const, text: '没有搜索结果。' }]
        return [{
          type: 'text' as const,
          text: items.map((item: any, index: number) => `${index + 1}. ${item.title}\n${item.url}\n${item.snippet}`).join('\n\n'),
        }]
      },
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          error: { type: 'string' },
          results: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                title: { type: 'string' },
                url: { type: 'string' },
                snippet: { type: 'string' },
              },
            },
          },
        },
      },
    },
    async execute(args: SearchArgs) {
const key = (process.env.TAVILY_API_KEY ?? '').trim() || readSavedKey()
      if (key === '') {
        return { ok: false, error: 'TAVILY_API_KEY 未配置；在启动 DSH 的环境变量里设置它再重启。' }
      }
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      if (query === '') return { ok: false, error: 'query 不能为空' }
      const max = Math.min(10, Math.max(1, Math.round(Number(args.max_results) || 5)))
      const topic = args.topic === 'news' ? 'news' : 'general'
      try {
        const response = await fetch(ENDPOINT, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ api_key: key, query, max_results: max, topic, include_answer: false }),
          signal: AbortSignal.timeout(20_000),
        })
        const body = await response.text()
        if (!response.ok) return { ok: false, error: `Tavily HTTP ${response.status}: ${body.slice(0, 300)}` }
        const data = JSON.parse(body) as { results?: { title?: unknown, url?: unknown, content?: unknown }[] }
        const results = (data.results ?? []).slice(0, max).map((item) => ({
          title: String(item.title ?? ''),
          url: String(item.url ?? ''),
          snippet: String(item.content ?? '').slice(0, 400),
        }))
        return { ok: true, results }
      } catch (error) {
        return { ok: false, error: `Tavily 请求失败: ${(error as Error).message}` }
      }
    },
  }))
}

/** 设置页把 key 存在 profile 里；环境变量优先，便于临时覆盖。 */
function readSavedKey(): string {
  try {
    const home = process.env.DSH_HOME ?? 'D:/dsh-home'
    const file = `${home}/profiles/desktop/orb-tavily.json`
    // PowerShell 的 Set-Content 会写 BOM，JSON.parse 会因此失败。
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw) as { apiKey?: unknown }
    return typeof parsed.apiKey === 'string' ? parsed.apiKey.trim() : ''
  } catch {
    return ''
  }
}