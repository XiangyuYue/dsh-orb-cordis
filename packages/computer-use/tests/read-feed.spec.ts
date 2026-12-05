import { describe, expect, it } from 'vitest'
import type { RawRequest, RawRequestInit, RawResponse } from '../src/web-net.ts'
import { checkUrl, createFetcher } from '../src/web-net.ts'
import type { ReadFeedDeps } from '../src/read-feed.ts'
import { apply, parseFeed, plainText, TOOL_NAME } from '../src/read-feed.ts'

const RSS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>例子源</title>
    <link>https://example.com/</link>
    <item>
      <title><![CDATA[第一篇 标题 & 符号]]></title>
      <link>https://example.com/one</link>
      <description><![CDATA[<p>第一段&amp;内容</p><script>alert(1)</script>]]></description>
      <pubDate>Fri, 05 Dec 2026 21:30:00 +0800</pubDate>
    </item>
    <item>
      <title>第二篇</title>
      <guid>https://example.com/two</guid>
      <description>没有 link 的时候退回 guid。</description>
    </item>
  </channel>
</rss>`

const ATOM = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom 源</title>
  <link rel="self" href="https://example.com/feed.xml"/>
  <entry>
    <title>条目一</title>
    <link rel="self" href="https://example.com/self"/>
    <link rel="alternate" href="https://example.com/a"/>
    <summary type="html">&lt;b&gt;摘要&lt;/b&gt; 内容</summary>
    <updated>2026-12-05T21:30:00Z</updated>
  </entry>
  <entry>
    <title>条目二</title>
    <link href="https://example.com/b"/>
    <content>正文内容</content>
  </entry>
</feed>`

function fakeRequest(
  handler: (url: URL, init: RawRequestInit) => RawResponse | Promise<RawResponse>,
): { request: RawRequest, calls: URL[] } {
  const calls: URL[] = []
  const request: RawRequest = async (url, init) => {
    calls.push(url)
    return handler(url, init)
  }
  return { request, calls }
}

function mount(deps: ReadFeedDeps = {}): any {
  let tool: unknown
  apply({ tools: { register(candidate) { tool = candidate } } }, deps)
  return tool
}

describe('read_feed parsing', () => {
  it('parses RSS 2.0 items into title, link, summary and date', () => {
    const feed = parseFeed(RSS)
    expect(feed.title).toBe('例子源')
    expect(feed.items).toHaveLength(2)

    const first = feed.items[0]!
    expect(first.title).toBe('第一篇 标题 & 符号')
    expect(first.link).toBe('https://example.com/one')
    // CDATA 里的 HTML 和 script 都要剥掉，实体要解回来。
    expect(first.summary).toBe('第一段&内容')
    expect(first.published).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/)

    const second = feed.items[1]!
    expect(second.summary).toBe('没有 link 的时候退回 guid。')
    expect(second.link).toBe('https://example.com/two')
  })

  it('parses Atom entries and prefers rel="alternate" links', () => {
    const feed = parseFeed(ATOM)
    expect(feed.title).toBe('Atom 源')
    expect(feed.items).toHaveLength(2)

    const first = feed.items[0]!
    expect(first.link).toBe('https://example.com/a')
    expect(first.summary).toBe('摘要 内容')
    expect(first.published).toMatch(/^\d{2}-\d{2} \d{2}:\d{2}$/)

    const second = feed.items[1]!
    expect(second.link).toBe('https://example.com/b')
    expect(second.summary).toBe('正文内容')
  })

  it('strips markup, decodes entities and clamps the summary to 120 characters', () => {
    expect(plainText('<div>正文<script>var x = 1</script><style>.a{}</style>尾巴</div>'))
      .toBe('正文 尾巴')
    expect(plainText('&amp; &lt; &gt; &quot; &#39; &#x27; &nbsp; 完'))
      .toBe('& < > " \' \' 完')

    const long = parseFeed(`<rss><channel><title>长</title><item><title>长标题</title><description>${'很'.repeat(200)}</description></item></channel></rss>`)
    const summary = long.items[0]!.summary
    expect([...summary]).toHaveLength(120)
    expect(summary.endsWith('…')).toBe(true)
  })

  it('does not mistake a web page for a feed', async () => {
    const tool = mount({
      request: async () => ({ status: 200, body: '<!doctype html><html><title>页面</title></html>', truncated: false }),
    })
    const value = await tool.execute({ url: 'https://example.com/page' }, {})
    expect(value.ok).toBe(false)
    expect(value.error).toMatch(/web_fetch/)
  })
})

describe('read_feed safety', () => {
  const blocked: [string, RegExp][] = [
    ['http://127.0.0.1/x', /本机/],
    ['http://192.168.1.2/x', /内网/],
    ['file:///C:/x', /http/],
    ['http://localhost:8080/', /本机/],
    ['http://[::1]/x', /本机/],
    ['http://10.1.2.3/', /内网/],
    ['http://172.20.0.1/', /内网/],
    ['http://169.254.1.1/', /链路/],
    ['http://printer.local/x', /本地/],
    ['http://intranet.internal/x', /本地/],
  ]

  it.each(blocked)('refuses %s before any request is sent', async (url, reason) => {
    const { request, calls } = fakeRequest(() => ({ status: 200, body: RSS, truncated: false }))
    const tool = mount({ request })
    const value = await tool.execute({ url }, {})
    expect(value.ok).toBe(false)
    expect(String(value.error)).toMatch(reason)
    expect(calls).toHaveLength(0)
  })

  it('still allows public addresses, including the 172.16/12 boundary', () => {
    expect(checkUrl('https://example.com/feed').ok).toBe(true)
    expect(checkUrl('http://172.32.0.1/feed').ok).toBe(true)
    expect(checkUrl('http://172.31.255.255/feed').ok).toBe(false)
  })
})

describe('read_feed fetching', () => {
  it('caches one URL for 60 seconds and refetches after it expires', async () => {
    let clock = 1_000_000
    const { request, calls } = fakeRequest(() => ({ status: 200, body: 'body', truncated: false }))
    const fetcher = createFetcher({ request, now: () => clock })

    const first = await fetcher.fetchText('https://example.com/feed', 1024)
    const second = await fetcher.fetchText('https://example.com/feed', 1024)
    expect(first.ok && first.cached).toBe(false)
    expect(second.ok && second.cached).toBe(true)
    expect(calls).toHaveLength(1)

    clock += 60_000
    const third = await fetcher.fetchText('https://example.com/feed', 1024)
    expect(third.ok && third.cached).toBe(false)
    expect(calls).toHaveLength(2)
  })

  it('follows redirects but re-checks every hop for SSRF', async () => {
    const { request, calls } = fakeRequest((url) => {
      if (url.hostname === 'feeds.example') {
        return { status: 302, location: 'https://cdn.example/feed.xml', body: '', truncated: false }
      }
      return { status: 200, body: 'ok', truncated: false }
    })
    const fetcher = createFetcher({ request })
    const followed = await fetcher.fetchText('https://feeds.example/rss', 1024)
    expect(followed.ok).toBe(true)
    expect(followed.ok && followed.url).toBe('https://cdn.example/feed.xml')
    expect(calls).toHaveLength(2)

    const redirectedToLocal = createFetcher({
      request: fakeRequest(() => ({ status: 302, location: 'http://127.0.0.1/secret', body: '', truncated: false })).request,
    })
    const refused = await redirectedToLocal.fetchText('https://feeds.example/rss', 1024)
    expect(refused.ok).toBe(false)
    expect(!refused.ok && refused.error).toMatch(/跳转被拒绝/)
  })

  it('gives up after three redirects', async () => {
    const { request, calls } = fakeRequest((url) => ({
      status: 302,
      location: `https://loop.example/${url.pathname.slice(1)}x`,
      body: '',
      truncated: false,
    }))
    const fetcher = createFetcher({ request })
    const result = await fetcher.fetchText('https://loop.example/0', 1024)
    expect(result.ok).toBe(false)
    expect(!result.ok && result.error).toMatch(/跳过 3 次|超过 3 次/)
    expect(calls).toHaveLength(4)
  })

  it('lists a compact digest with a hard character budget', async () => {
    const tool = mount({ request: async () => ({ status: 200, body: RSS, truncated: false }) })
    const value = await tool.execute({ url: 'https://example.com/rss', count: 1 }, {})
    expect(value.ok).toBe(true)
    expect(value.items).toHaveLength(1)
    expect(value.more).toBe(1)
    expect(tool.name).toBe(TOOL_NAME)

    const rendered = tool.output.render({ url: 'https://example.com/rss', count: 1 }, value)
    const text = rendered[0]!.text
    expect(text).toContain('第一篇 标题 & 符号')
    expect(text).toContain('https://example.com/one')
    expect(text).toContain('还有 1 条没列')
    expect(text.length).toBeLessThanOrEqual(2000)
  })
})
