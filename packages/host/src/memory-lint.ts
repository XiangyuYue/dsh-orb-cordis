/**
 * 记忆体检：把「她记的东西还对不对」变成一组确定性判据。
 *
 * 为什么要有它：`memory/` 的维护一半靠她自己（聊天时改），一半靠每天 04:19 的整理任务
 * （一个自由发挥的模型）。自由发挥的代价是——它可能把两天的同一件事写成两条、可能顺手
 * 编一个听着合理的数字、也可能把「0.6.3 还没发」这种会过期的话原样留着不标。
 *
 * 这里的判据全部是**确定性**的：只读文件、只做字面比对，不调模型。它不替你改记忆，
 * 只把「哪里可疑」列出来，交给整理任务和人去处置 —— 借的是灵枢「确定性裁决、
 * 编译者不得自证」那条思路，但只取了能在半天里落地的那几项。
 *
 * 用法（装好的插件里就有，路径固定）：
 *   node "<profile>/node_modules/dsh-orb/dist/host/memory-lint.js" "D:\dsh-home\dsh_orb"
 * 退出码：0 = 没有 ERROR；1 = 有 ERROR；2 = 参数不对。
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { basename, join } from 'node:path'

export type LintLevel = 'ERROR' | 'WARN' | 'INFO'

export interface LintFinding {
  readonly level: LintLevel
  readonly code: string
  readonly file: string
  /** 指向具体某一行时给出行号（1 开始）。 */
  readonly line?: number
  readonly message: string
}

export interface LintResult {
  readonly ok: boolean
  readonly workspace: string
  readonly findings: readonly LintFinding[]
  readonly counts: Readonly<Record<LintLevel, number>>
}

export interface LintOptions {
  /** 注入「现在」，方便测试固定时间。 */
  readonly now?: Date
}

/** 与 `chat-mode.ts` 的 `MEMORY_TOPIC_BUDGET` 同值（3600）：超了尾部会被截在提示词外。 */
const TOPIC_CHARS_MAX = 3600
/** 与 `chat-mode.ts` 的 `TOPIC_MAX_LINES` 同值：约 80 行该合并，而不是继续往后追加。 */
const TOPIC_LINES_MAX = 80
/** 与 `chat-mode.ts` 的 `MEMORY_SECTION_MAX['state.md']` 同值（1400）。 */
const STATE_CHARS_MAX = 1400

const TOPIC = 'MEMORY.md'
const STATE = 'state.md'
const PEOPLE = 'people.md'
const SHORT = 'short.md'
const DIARY = 'diary.md'
const READING = 'reading.md'

/**
 * 行尾的来源标注，`· 来源: 12-07 读到 kottke.org` / `（来源：他说过）`。
 *
 * 为什么要有它：记忆写得越像真的，越没法核。一条不留出处的「结论」，日后既分不清是
 * 他说的、她读到的，还是她自己编的——而这正好是她最容易滑进去的地方。
 */
const SOURCE_MARK = /(?:·|\u00b7|（|\()?\s*来源\s*[:：]\s*(.+?)\s*[）)]?$/

/** 出处里值得去流水里核对的那个词：域名优先，其次引号里的短句。 */
function sourceClue(trace: string): string {
  const url = /https?:\/\/([^/\s)]+)/.exec(trace)
  if (url) return (url[1] ?? '').replace(/^www\./, '')
  const quoted = /[「『"“]([^」』"”]{2,20})[」』"”]/.exec(trace)
  return quoted?.[1] ?? ''
}

/** 我们自己的注入标记混进正文，说明哪一步把提示词当成了记忆写回去。 */
const INJECTION_MARKS = /dsh-orb-memory:(begin|end)|dsh-orb 记忆快照|插件注入，不是用户刚说的话/
/** 绝对不记的东西：手机号 / 身份证 / 密钥 / 银行卡。命中了就是实打实的泄漏。 */
const FORBIDDEN: ReadonlyArray<readonly [string, RegExp]> = [
  ['手机号', /(?<!\d)1[3-9]\d{9}(?!\d)/],
  ['身份证', /(?<!\d)\d{6}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?!\d)/],
  ['密钥', /\bsk-[A-Za-z0-9_-]{16,}/],
  ['银行卡', /(?<!\d)\d{16,19}(?!\d)/],
]

function readText(file: string): string {
  try {
    return existsSync(file) ? readFileSync(file, 'utf8') : ''
  } catch {
    return ''
  }
}

/** 字数按「去掉空白」算，和 `chat-mode.ts` 的预算口径一致。 */
function charCount(text: string): number {
  return text.replace(/\s/g, '').length
}

function numberedLines(text: string): Array<{ line: number; text: string }> {
  return text
    .split('\n')
    .map((value, index) => ({ line: index + 1, text: value }))
    .filter((item) => item.text.trim() !== '')
}

/** 条目行：非标题、非引用、非表格。 */
function isEntry(line: string): boolean {
  const trimmed = line.trim()
  return trimmed.startsWith('- ') && trimmed.length > 12
}

function bigrams(text: string): Set<string> {
  const flat = text.replace(/[\s\p{P}\p{S}]/gu, '')
  const set = new Set<string>()
  for (let index = 0; index + 1 < flat.length; index++) set.add(flat.slice(index, index + 2))
  return set
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const item of a) if (b.has(item)) shared += 1
  return shared / (a.size + b.size - shared)
}

/** 行首日期（YYYY-MM-DD）。没写日期就没有时效可判。 */
function dateOf(line: string): string {
  // 一行里常常串着好几个日期（「2026-11-10/17/19/22 发版」），取**最后一个**：
  // 那才是这条记录最新的口径，拿第一个会把刚更新过的条目误判成很旧。
  const matches = [...line.matchAll(/(\d{4}-\d{2}-\d{2})/g)]
  return matches.length > 0 ? matches[matches.length - 1][1] : ''
}

function daysBetween(from: string, to: Date): number {
  const start = new Date(`${from}T00:00:00`)
  if (Number.isNaN(start.getTime())) return Number.POSITIVE_INFINITY
  return Math.floor((to.getTime() - start.getTime()) / 86_400_000)
}

/** 这条记忆里值得去原文核对一下的字面 token：版本号、提交号。 */
function claimTokens(line: string): string[] {
  const out: string[] = []
  for (const match of line.matchAll(/(?:v|dsh\.)?\d+\.\d+(?:\.\d+)?/g)) {
    const token = match[0].replace(/^v/, '')
    if (token.length >= 3) out.push(token)
  }
  for (const match of line.matchAll(/\b[0-9a-f]{7,40}\b/g)) {
    if (!/^\d+$/.test(match[0])) out.push(match[0])
  }
  return [...new Set(out)]
}

export function lintMemory(workspace: string, options: LintOptions = {}): LintResult {
  const now = options.now ?? new Date()
  const memory = join(workspace, 'memory')
  const findings: LintFinding[] = []
  const add = (level: LintLevel, code: string, file: string, message: string, line?: number): void => {
    findings.push({ level, code, file, message, ...(line === undefined ? {} : { line }) })
  }

  const topic = readText(join(memory, TOPIC))
  const state = readText(join(memory, STATE))
  const people = readText(join(memory, PEOPLE))
  const short = readText(join(memory, SHORT))
  const diary = readText(join(memory, DIARY))

  // 1) 该在的都在。MEMORY/state/people 缺了，注入面就少一层；short/diary 缺了还能重建。
  for (const [file, text, level] of [
    [TOPIC, topic, 'ERROR'],
    [STATE, state, 'ERROR'],
    [PEOPLE, people, 'WARN'],
    [SHORT, short, 'INFO'],
    [DIARY, diary, 'WARN'],
  ] as const) {
    if (text === '') add(level, 'file-missing', file, `memory/${file} 不存在或为空`)
  }

  // 2) 尺寸。这几个数字不是审美，是「超了就装不进提示词」。
  if (charCount(topic) > TOPIC_CHARS_MAX) {
    add('WARN', 'topic-budget', TOPIC, `${charCount(topic)} 字 > ${TOPIC_CHARS_MAX}，尾部的条会被截在提示词外`)
  }
  // 行数按「去掉结尾空行」算：`split('\n')` 会把文件末尾那个换行当成一行，白多数一行。
  const topicLines = topic === '' ? 0 : topic.replace(/\n+$/, '').split('\n').length
  if (topicLines > TOPIC_LINES_MAX) {
    add('WARN', 'topic-lines', TOPIC, `${topicLines} 行 > ${TOPIC_LINES_MAX}，该合并改写而不是继续追加`)
  }
  if (charCount(state) > STATE_CHARS_MAX) {
    add('WARN', 'state-budget', STATE, `${charCount(state)} 字 > ${STATE_CHARS_MAX}`)
  }

  // 3) 注入垃圾：哪一步把提示词或会话节选当成记忆写回去了。
  for (const [file, text] of [[TOPIC, topic], [STATE, state], [PEOPLE, people]] as const) {
    for (const { line, text: row } of numberedLines(text)) {
      if (INJECTION_MARKS.test(row)) {
        add('ERROR', 'injected-text', file, `正文里混进了插件注入标记：${row.trim().slice(0, 40)}`, line)
      }
    }
  }
  for (const [file, text] of [[SHORT, short], [DIARY, diary]] as const) {
    // short.md 的「上一个会话的节选」本来就该带说话人标签（旧：我/你，新：他/阿岚）；
    // 只有节选之外的正文或日记里混进标签，才说明是会话节选泄漏。
    let inDigest = false
    for (const { line, text: row } of numberedLines(text)) {
      const trimmed = row.trim()
      if (trimmed.startsWith('## ')) inDigest = file === SHORT && trimmed.includes('节选')
      if (inDigest) continue
      if (INJECTION_MARKS.test(row) || /^(?:[我你]|他|阿岚)：/.test(trimmed)) {
        add('WARN', 'digest-leak', file, `像是会话节选而不是流水：${trimmed.slice(0, 40)}`, line)
      }
    }
  }

  // 4) 绝对不记的东西。这里一旦命中就是真泄漏，不进 WARN。
  for (const [file, text] of [[TOPIC, topic], [STATE, state], [PEOPLE, people], [SHORT, short], [DIARY, diary]] as const) {
    for (const { line, text: row } of numberedLines(text)) {
      for (const [label, pattern] of FORBIDDEN) {
        if (pattern.test(row)) add('ERROR', 'forbidden-secret', file, `出现${label}，属于绝对不记的内容`, line)
      }
    }
  }

  // 5) 重复：同一件事写了两条，占预算还容易互相矛盾。
  const entries = numberedLines(topic).filter((item) => isEntry(item.text))
  // bigram 只算一次：文件顶到上百行时，边对比边重建是平方级的浪费。
  const grams = entries.map((item) => bigrams(item.text))
  for (let a = 0; a < entries.length; a++) {
    for (let b = a + 1; b < entries.length; b++) {
      const ratio = jaccard(grams[a], grams[b])
      if (ratio >= 0.75) {
        add(
          'WARN',
          'duplicate',
          TOPIC,
          `和第 ${entries[a].line} 行几乎同义（相似度 ${ratio.toFixed(2)}），该合并`,
          entries[b].line,
        )
      }
    }
  }

  // 6) 编造嫌疑：新写进来的条目里，版本号 / 提交号必须能在日记或归档里找到出处。
  const sources = [
    diary,
    ...(() => {
      const archive = join(memory, 'archive')
      try {
        return readdirSync(archive)
          .filter((name) => name.endsWith('.md'))
          .slice(-20)
          .map((name) => readText(join(archive, name)))
      } catch {
        return []
      }
    })(),
  ].join('\n')
  for (const { line, text: row } of entries) {
    const day = dateOf(row)
    if (day === '' || daysBetween(day, now) > 3) continue
    const missing = claimTokens(row).filter((token) => !sources.includes(token))
    if (missing.length > 0) {
      add('WARN', 'unsourced-token', TOPIC, `这些字面在日记和归档里查不到：${missing.join('、')}（可能是编的）`, line)
    }
  }

  // 7) 会过期的话：写着「还没发 / 已备好」的老条目，隔一周就该核对一次。
  for (const { line, text: row } of entries) {
    if (!/(未发|已备好|已准备|还没发|待发布)/.test(row)) continue
    const day = dateOf(row)
    if (day === '' || daysBetween(day, now) < 7) continue
    add('WARN', 'stale-claim', TOPIC, `${day} 的「未发/已备好」到现在 ${daysBetween(day, now)} 天了，核对一下再留`, line)
  }

  // 8) 来源：最近写进来的条目要能说清「这是哪来的」。
  //    老条目不动（改了也追不回出处），只要求新写的带一个。
  const reading = readText(join(memory, READING))
  const traceable = `${sources}\n${reading}`
  let unsourced = 0
  let recent = 0
  for (const { line, text: row } of entries) {
    const day = dateOf(row)
    if (day === '' || daysBetween(day, now) > 3) continue
    recent += 1
    const mark = SOURCE_MARK.exec(row)
    const trace = (mark?.[1] ?? '').trim()
    if (trace === '') {
      unsourced += 1
      continue
    }
    const clue = sourceClue(trace)
    if (clue !== '' && !traceable.includes(clue)) {
      add('WARN', 'source-untraceable', TOPIC, `来源「${trace.slice(0, 30)}」在日记/读书笔记/归档里找不到对应痕迹`, line)
    }
  }
  if (unsourced > 0) {
    add('WARN', 'source-missing', TOPIC, `最近 ${recent} 条里有 ${unsourced} 条没写来源（行尾补 \`· 来源: …\`）`)
  }

  const counts = { ERROR: 0, WARN: 0, INFO: 0 }
  for (const item of findings) counts[item.level] += 1
  return { ok: counts.ERROR === 0, workspace, findings, counts }
}

/** 人读的报告。整理任务把这段原文贴给它自己看，比让它自己数更可靠。 */
export function renderLint(result: LintResult): string {
  const head = `记忆体检 · ${result.workspace}`
  const stat = `${result.counts.ERROR} ERROR / ${result.counts.WARN} WARN / ${result.counts.INFO} INFO`
  const lines = [head, stat, '']
  if (result.findings.length === 0) {
    lines.push('没有发现问题。')
    return lines.join('\n')
  }
  for (const level of ['ERROR', 'WARN', 'INFO'] as const) {
    const group = result.findings.filter((item) => item.level === level)
    if (group.length === 0) continue
    lines.push(`## ${level}`)
    for (const item of group) {
      const where = item.line === undefined ? item.file : `${item.file}:${item.line}`
      lines.push(`- ${where} [${item.code}] ${item.message}`)
    }
    lines.push('')
  }
  lines.push(
    result.ok
      ? '没有 ERROR：可以按 WARN 逐条决定改不改。'
      : '有 ERROR：先修 ERROR 再谈整理；记忆里混进注入标记或敏感信息比记漏更糟。',
  )
  return lines.join('\n')
}

// ---- CLI（装好的插件里：node dist/host/memory-lint.js <工作区>）------------------

const entry = process.argv[1] ? basename(process.argv[1]) : ''
// 用精确名单而不是 `startsWith('memory-lint')`：那样单独跑 memory-lint.test.ts 时，
// argv[1] 也以它开头，CLI 会抢在测试之前执行并 exit(2)——表现成「测试文件一跑就打印用法」。
if (entry === 'memory-lint.js' || entry === 'memory-lint.mjs' || entry === 'memory-lint.ts') {
  const target = process.argv[2]
  if (target === undefined || target === '') {
    console.error('用法: node memory-lint.js <工作区路径>')
    process.exit(2)
  }
  const result = lintMemory(target)
  console.log(renderLint(result))
  if (process.argv.includes('--json')) console.log(JSON.stringify(result.findings, null, 2))
  process.exit(result.ok ? 0 : 1)
}
