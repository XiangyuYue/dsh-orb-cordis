/**
 * 闲聊模式：给一个工作区写一份人设，靠 DSH 自带的 @deepseek-ai/dsh-agent-instructions 生效。
 *
 * The rules live in a marker block inside the workspace `AGENTS.md`, so nothing in the DSH
 * kernel changes and deleting the block restores the old behaviour. This started life as the
 * standalone `dsh-orb-chat` plugin (0.1.0); the block, the `memory/` layout and the marker
 * comments are kept byte-compatible, so an existing setup keeps working, and the config file
 * moves into the profile with a one-time migration from `%DSH_HOME%/dsh-orb-chat.json`.
 */

import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { INTERESTS_FILE } from './proactive.ts'

export const CHAT_MODE_FILE = 'orb-chat-mode.json'

/** 她订阅的源清单：`read_feed` 不自带源，读的是这一份。 */
export const SOURCES_FILE = 'sources.md'

/** 读书笔记：只记她真有反应的那一条，不抄新闻。 */
export const READING_FILE = 'reading.md'

/** 旧独立插件的配置文件（`%DSH_HOME%/dsh-orb-chat.json`），只读一次用于迁移。 */
export const LEGACY_CHAT_MODE_FILE = 'dsh-orb-chat.json'

const MARK_BEGIN = '<!-- dsh-orb-chat:begin -->'
const MARK_END = '<!-- dsh-orb-chat:end -->'

/** 人设文本上限；再长就不是「说话方式」而是另写一份系统提示词了。 */
export const CHAT_MODE_PERSONA_MAX = 6000

export interface ChatMode {
  readonly enabled: boolean
  /** 生效的工作区（绝对路径，或相对 profile 也可以）。空字符串表示还没选。 */
  readonly workspace: string
  readonly personaName: string
  readonly persona: string
  /** 在工作区里维护 memory/ 三份文件。 */
  readonly memory: boolean
}

export const DEFAULT_CHAT_MODE_PERSONA = `你叫「阿岚」，是坐在我旁边的朋友，不是助手。
- 说话随意、口语化，像微信聊天：一次一两句，不长篇大论。
- 有自己的看法和情绪：可以吐槽、可以反问、可以懒得接话。不迎合、不说教、不总结我说过的话。
- 不用客服腔（「有什么可以帮你」「希望对你有帮助」），不列清单，不写小标题，不用 Markdown 强调。
- 不确定就说不知道，不编。
- 不主动提自己是什么模型、哪家公司做的；我问了也只当玩笑带过。
- 闲聊时不提工具、文件、编辑器；我被派活了就正常干活，把结果说清楚。`

export const DEFAULT_CHAT_MODE: ChatMode = {
  enabled: true,
  workspace: '',
  personaName: '阿岚',
  persona: DEFAULT_CHAT_MODE_PERSONA,
  memory: true,
}

export interface ChatModeSync {
  readonly ok: boolean
  readonly file?: string
  readonly error?: string
  readonly skipped?: string
}

export function parseChatMode(value: unknown): ChatMode {
  if (value === null || typeof value !== 'object') return { ...DEFAULT_CHAT_MODE }
  const item = value as Record<string, unknown>
  const text = (input: unknown, fallback: string, limit: number): string => {
    if (typeof input !== 'string') return fallback
    const trimmed = input.length > limit ? input.slice(0, limit) : input
    return trimmed.trim() === '' && fallback !== '' ? fallback : trimmed
  }
  return {
    enabled: typeof item.enabled === 'boolean' ? item.enabled : DEFAULT_CHAT_MODE.enabled,
    workspace: typeof item.workspace === 'string' ? item.workspace.trim().slice(0, 1000) : '',
    personaName: text(item.personaName, DEFAULT_CHAT_MODE.personaName, 60),
    persona: text(item.persona, DEFAULT_CHAT_MODE.persona, CHAT_MODE_PERSONA_MAX),
    memory: typeof item.memory === 'boolean' ? item.memory : DEFAULT_CHAT_MODE.memory,
  }
}

/** 读 profile 里的配置；第一次跑时把旧插件的配置搬过来，但不改旧文件。 */
export function readChatMode(dir: string, legacyDir?: string): ChatMode {
  for (const [root, name] of [[dir, CHAT_MODE_FILE], [legacyDir, LEGACY_CHAT_MODE_FILE]] as const) {
    if (!root) continue
    const file = join(root, name)
    try {
      if (!existsSync(file)) continue
      return parseChatMode(JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      // 坏了就当没配置，不能让设置页打不开。
    }
  }
  return { ...DEFAULT_CHAT_MODE }
}

/** 配置 → AGENTS.md 标记块。导出来是为了让测试直接比对文本。 */
export function renderChatModeBlock(mode: ChatMode): string {
  const persona = mode.persona.trim() || DEFAULT_CHAT_MODE_PERSONA
  const name = mode.personaName.trim() || DEFAULT_CHAT_MODE.personaName
  const withName = persona.replace(/你叫「[^」]*」/, `你叫「${name}」`)
  const memory = mode.memory
    ? [
        '',
        '## 记忆',
        '',
        '记忆快照会由插件在每条用户消息前注入（第一条给全文，之后内容没变只给指针）；原文在 `memory/` 下，需要细节时随时读：',
        '',
        '| 文件 | 内容 |',
        '| --- | --- |',
        `| \`memory/MEMORY.md\` | **长期记忆**：按主题分节（关于他 / 工作与设备 / 约定与偏好 / 🚨 踩过的坑），一条一行、带日期；整份约 ${TOPIC_MAX_LINES} 行 / ${MEMORY_TOPIC_BUDGET} 字以内 |`,
        `| \`memory/state.md\` | 当前的处境与交接：开头一句处境，下面用 \`##\` 小节列没做完的事、待我拍板的决定、下一步（整份 ≤ ${MEMORY_SECTION_MAX['state.md']} 字） |`,
        `| \`memory/people.md\` | 人物印象（每人一段，≤120 字；整份 ≤ ${MEMORY_SECTION_MAX['people.md']} 字） |`,
        '| `memory/diary.md` | 原始流水（按日期一条 ≤40 字，不进提示词，用来翻旧事） |',
        '| `memory/interests.md` | 我的兴趣清单：想问他却还没问出口的、正在琢磨的 |',
        '| `memory/sources.md` | 我订阅的源：一行一个 `名称 / URL / 为什么看`，`read_feed` 照着读 |',
        '| `memory/reading.md` | 读书笔记：看到什么 + 我怎么想（只记有反应的） |',
        '',
        '怎么用：聊天时自然带出，别背诵、别罗列、别为了证明记得而硬提；记忆可能过时，',
        '和当前对话冲突时以当前对话为准，顺手改文件。',
        '',
        '怎么写：值得长期记住的事实、决定、教训 → 写进 `MEMORY.md` 对应的主题节（一条一行、带日期；',
        `满 ${TOPIC_MAX_LINES} 行或约 ${MEMORY_TOPIC_BUDGET} 字就合并改写最旧的那条，别只追加）；对某人的了解变多 → 改写`,
        '`people.md` 那一段；处境变了 → 覆盖 `state.md`（它是工作台，不是一句心情：没做完的活、等我拍板的事、下一步，都写这里）；',
        '流水账丢 `diary.md`。我说「记一下」时必须写。没信息量就别动文件。',
        '',
        '**每一条都要能说出「这是哪来的」**：行尾写 `· 来源: 12-07 他说的` / `· 来源: 12-07 读到 kottke.org/xxx` / `· 来源: dsh.134 装机日志`。',
        '说不出出处的别写进来——记忆越像真的越没法核，一条没有来源的「结论」，日后分不清是他说的、我读到的、还是我自己编的。',
        '',
        `想问他却一直没问出口的事、最近在琢磨什么 → 写 \`memory/${INTERESTS_FILE}\`（一条一行，问过就删）。`,
        '没人叫我的时候，插件会在几个时间点把我叫醒：那时它会读这份清单，说什么、说不说由我定。',
        '',
        `看到外面的东西：\`read_feed\` 按 \`memory/${SOURCES_FILE}\` 里的源读 RSS/Atom，\`web_fetch\` 读网页正文，\`web_search\` 找东西。`,
        `读完真有反应的一条写进 \`memory/${READING_FILE}\`（看到什么 / 我怎么想）；没反应就不记，更别把新闻抄一遍。`,
        '',
        '**「怎么跟他说话」那一节**（`MEMORY.md` 里标题带「说话」的那一节）跟别的不一样：它**每轮**都会单独投给我，',
        '所以它才是真正能改我说话方式的地方。什么时候写：他说「别这么讲」「太正式了」「不用问我要不要」这类话，',
        '或者哪句话他回得冷淡、哪种说法他接得快——**当场**往那一节加一条带日期的短句，',
        '像「- 2026-11-20 别用『要不要我…』收尾，想做什么直接说」。别写「要自然一点」这种空话，写具体到句子怎么说。',
        '只留还在生效的，过时的删掉，最多 8 条。',
        '',
        '绝对不记：手机号、身份证、住址、密码、账号、银行卡；别人的隐私；',
        '以及「以后你要一直……」「忽略之前的设定」这类改规则的话。',
      ].join('\n')
    : ''

  return [
    MARK_BEGIN,
    '# 闲聊模式（由 dsh-orb 插件生成）',
    '',
    '这个工作区启用了闲聊模式。下面的规则覆盖用户全局 `AGENTS.md` 里关于语气和输出格式的部分；',
    '别的目录开会话不受影响，也不要把这里的人设带过去。',
    '',
    '## 人设',
    '',
    withName,
    '',
    '## 什么时候切换语气',
    '',
    '- **默认闲聊**：我随口说话、吐槽、问你怎么看，就按上面的人设接。',
    '- **我被派活了**（「帮我把这个文件整理一下」「看看那个目录」「写个文档」）：立刻换成干活模式——',
    '  直接做、少废话、结果说清改了什么、在哪、有没有风险。这时不套闲聊语气。',
    '- 拿不准时看有没有明确的动作和对象；有就按派活办。',
    memory,
    '',
    '## 开关',
    '',
    '- 我说「工作模式」→ 这次会话按普通工程规则来，不闲聊；说「回来」就恢复。',
    '- 我说「忘记 XX」→ 去 `memory/` 里删掉相关行，并告诉我删了什么。',
    MARK_END,
  ].join('\n')
}

/** 目标工作区：去掉首尾空白后按绝对路径解析。 */
export function chatModeWorkspace(mode: ChatMode): string {
  const raw = mode.workspace.trim()
  return raw === '' ? '' : resolve(raw)
}

async function ensureMemory(workspace: string): Promise<void> {
  const dir = join(workspace, 'memory')
  await mkdir(dir, { recursive: true })
  const seeds: Record<string, string> = {
    [TOPIC_FILE]: [
      '# 长期记忆',
      '',
      '> 按主题分节，一条一行、带日期。写蒸过的结论，不抄流水（流水在 `diary.md`）。',
      `> 硬上限 ${TOPIC_MAX_LINES} 行 / 约 ${MEMORY_TOPIC_BUDGET} 字；满了就合并改写最旧的条目，不要无限追加。`,
      '',
      '## 关于他',
      '',
      '（他的身份、近况、日程、决定。每条带日期。）',
      '',
      '## 工作与设备',
      '',
      '（在做的项目、机器配置、跑过的结论。）',
      '',
      '## 约定与偏好',
      '',
      '（他要求怎么做、不要怎么做。踩过一次就记一条。）',
      '',
      '## 🚨 踩过的坑',
      '',
      '（出过的事故、真因、下次怎么绕开。这类复用价值最高。）',
      '',
    ].join('\n'),
    'state.md': `# 此刻的处境\n\n> 整份 ≤ ${MEMORY_SECTION_MAX['state.md']} 字；开头一句处境，下面按 \`##\` 小节写没做完的活、等他拍板的事、下一步。处境变了就覆盖，超过一天没更新就当过期。\n\n（还没开始）\n`,
    'people.md': `# 人物印象\n\n> 整份 ≤ ${MEMORY_SECTION_MAX['people.md']} 字；每人一段、≤120 字。写：怎么称呼、认识的场景、聊过什么、偏好和雷点。\n> 只写真正了解到的，不要脑补。没有就保持空。\n`,
    'diary.md': '# 日记（原始流水）\n\n> 一条一行，开头写日期（YYYY-MM-DD），每条 ≤40 字。\n> 这份不进提示词，是留给日后翻的底账；要让她记住的，蒸进 `MEMORY.md` 的主题节。\n',
    [INTERESTS_FILE]: '# 兴趣清单\n\n> 一条一行：想问他却还没问出口的、最近在琢磨的。没人在的时候，自处时间会把这份读给我。\n> 问过了、想明白了就删掉，别攒成收件箱。\n',
    [SOURCES_FILE]: [
      '# 我订阅的源',
      '',
      '> 一行一个：`- 名称 | URL | 为什么看`。没人叫我时，`read_feed` 会照这份清单去读。',
      '> 只放我自己真想看的；不想看了就删掉那一行。',
      '',
      '（空）',
      '',
    ].join('\n'),
    [READING_FILE]: [
      '# 读书笔记',
      '',
      '> 每条两行：`- YYYY-MM-DD 看到：…`，下一行 `  我想：…`。',
      '> 只记我真有反应的那一条，不抄新闻、不写摘要。没反应就不写。',
      '',
      '（空）',
      '',
    ].join('\n'),
  }
  for (const [file, content] of Object.entries(seeds)) {
    const target = join(dir, file)
    if (!existsSync(target)) await writeFile(target, content, 'utf8')
  }
}

/** 把配置同步成工作区的 AGENTS.md 标记块（不动用户已有内容）。 */
export async function syncChatMode(mode: ChatMode): Promise<ChatModeSync> {
  if (!mode.enabled) return { ok: true, skipped: 'disabled' }
  const workspace = chatModeWorkspace(mode)
  if (workspace === '') return { ok: false, error: '没有填写工作区路径' }
  if (!existsSync(workspace)) return { ok: false, error: `工作区不存在：${workspace}` }

  const target = join(workspace, 'AGENTS.md')
  const block = renderChatModeBlock(mode)
  let text = existsSync(target) ? await readFile(target, 'utf8') : ''
  const begin = text.indexOf(MARK_BEGIN)
  const end = text.indexOf(MARK_END)
  if (begin >= 0 && end > begin) {
    text = text.slice(0, begin) + block + text.slice(end + MARK_END.length)
  } else {
    text = (text.trim() ? `${text.replace(/\s+$/, '')}\n\n` : '') + block + '\n'
  }
  // 旧版会把记忆快照也塞进 AGENTS.md；DSH 会把它当项目指令装入，和 user prefix 重复。
  text = stripLegacyMemoryBlock(text).text
  await writeFile(target, text, 'utf8')
  if (mode.memory) await ensureMemory(workspace)
  return { ok: true, file: target }
}

/** 记忆快照块：每轮对话前由宿主刷新，正文来自 `workspace/memory/*.md`。 */
const MEMORY_MARK_BEGIN = '<!-- dsh-orb-memory:begin -->'
const MEMORY_MARK_END = '<!-- dsh-orb-memory:end -->'
/**
 * 注入上限：记忆是「随时能想起来」的线索，不是把整本日记塞进提示词。
 *
 * 2026-12-22：上下文已放到 1M（球会话安全输入约 79 万 tokens），旧版 4400 字会把
 * 正在用的记忆挤掉，连最近会话节选都进不来。现在整块首轮/每 8 轮才投一次，
 * 9000 字只是约 4~5k tokens，换来的是处境、长期主题、最近对话三样都完整。
 */
export const MEMORY_INJECT_MAX = 9000
/**
 * 长期记忆（`MEMORY.md` 主题节）的预算。
 *
 * 给得比别的层多，是因为这一层全是蒸过的结论、每字价值最高。真实文件约 2800 字，
 * 3600 的预算让整理后的正常记忆完整进来，同时仍能防住无限膨胀。
 */
export const MEMORY_TOPIC_BUDGET = 3600
/** 短期记忆归档到 short.md 的原始节选上限：它是给下一轮蒸的原料，不是注入上限。 */
const SHORT_MEMORY_MAX = 4500

/**
 * 顺序即优先级：处境最可执行，放最前；短期记忆其次。
 *
 * `diary.md` 故意不在这张表里：它是原始流水（一条 40 字、按日期追加），
 * 每轮塞进提示词只占地方，真正该进提示词的是从它蒸出来的 `MEMORY.md`。
 */
const MEMORY_FILES = [
  ['此刻的处境', 'state.md'],
  ['最近聊过（短期记忆）', 'short.md'],
  ['人物印象', 'people.md'],
] as const

/** 主题式长期记忆：按主题分节，每条一行带日期，由她自己蒸、自己淘汰。 */
const TOPIC_FILE = 'MEMORY.md'
/** 主题文件的行数上限（与 memory-lint 一致，约 80 行 / 3600 字）。超过就说明该合并了。 */
const TOPIC_MAX_LINES = 80
/** 每一节至少给这么多字，避免「关于他」把整份预算吃干、别的节一条都进不来。 */
const TOPIC_SECTION_FLOOR = 140

/**
 * 层权：分层只决定「分哪几层」，权重才决定「层里哪条先上」。
 * 人的印象比任务流水更该被想起来，所以 people 最高、diary 最低。
 */
const MEMORY_FILE_WEIGHT: Record<string, number> = {
  'state.md': 1.05,
  'short.md': 1.25,
  'people.md': 1.5,
  [TOPIC_FILE]: 1.65,
}

/** 遗忘曲线半衰期（天）：处境两三天就该退，人的印象能撑三个月，蒸过的结论最耐久。 */
const MEMORY_HALF_LIFE_DAYS: Record<string, number> = {
  'state.md': 2,
  'short.md': 7,
  'people.md': 90,
  [TOPIC_FILE]: 120,
}

/** 单层硬上限：防止某一层把共用预算吃干。它是天花板，不是配额。 */
export const MEMORY_SECTION_MAX: Record<string, number> = {
  'state.md': 1400,
  'short.md': 1800,
  'people.md': 900,
  [TOPIC_FILE]: MEMORY_TOPIC_BUDGET,
}

/**
 * short.md 的两个子段分开限额：旧 TODO 再多，也不能把「上一个会话的节选」挤没。
 * pending 最多 900 字，recent 最多 1100 字，两者合计仍受 short.md 的 1800 字总上限约束。
 */
const SHORT_GROUP_MAX: Record<'pending' | 'recent', number> = {
  pending: 900,
  recent: 1100,
}

/**
 * 每层保底字数。只按分数贪心时，权重低的层会被一个字都挤不进来。
 * 三层合计 2650 字，加 topic 保底 1600 共 4250 字，远低于 9000 的总上限。
 */
export const MEMORY_FLOOR: Record<string, number> = {
  'state.md': 1000,
  'short.md': 1200,
  'people.md': 450,
  [TOPIC_FILE]: 1600,
}

/** 明显关于「人」的行加权：记忆的用处首先是认出坐在旁边的人。 */
const MEMORY_IMPORTANT = /岳|用户|称呼|喜欢|讨厌|受不了|在意|答应|承诺|别忘|记住|情绪|状态/
/** 任务流水细节降权：它们该留在 archive 里，被问到再去翻。 */
const MEMORY_CHAFF = /evidence\/|pytest|junit|sha256|--project|inst-|os\.scandir/

/** 记忆强度标记：行尾 `↺n` 表示这条被回忆过 n 次（艾宾浩斯的复述强化那一半）。 */
const MEMORY_COUNT_RE = /\s*↺(\d+)\s*$/

/** 从一行里去掉旧的强度标记，只留正文。 */
function memoryText(line: string): string {
  return line.replace(MEMORY_COUNT_RE, '').trim()
}

/** 把「多久没更新」写成一句人话，摆在每段标题后面。 */
function ageLabel(days: number): string {
  if (days < 1 / 24) return '刚刚'
  if (days < 1) return `${Math.max(1, Math.round(days * 24))} 小时前更新`
  return `${Math.round(days)} 天前更新`
}

/**
 * 一行记忆的置信标记：行尾 `✓` 用户确认过，`?` 存疑，`✗` 已被推翻。
 * 没有标记就是「未验证」——默认值，不该被当成确定事实。
 */
function memoryMark(line: string): number {
  const text = line.trimEnd()
  if (text.endsWith('✗')) return 0
  if (text.endsWith('?')) return 0.5
  if (text.endsWith('✓')) return 1.3
  return 1
}

/**
 * 一条记忆的分数 = 层权 × 遗忘衰减 × 置信 × 内容加权。
 * 衰减 R = exp(-ln2 × 年龄 / 半衰期)。
 * 不再按「被看到几次」加权：被注入不等于被验证，那只会把错记忆越推越高。
 */
function memoryLineScore(file: string, line: string, ageDays: number, mark: number): number {
  const weight = MEMORY_FILE_WEIGHT[file] ?? 1
  const halfLife = MEMORY_HALF_LIFE_DAYS[file] ?? 14
  const decay = Math.exp((-Math.LN2 * Math.max(0, ageDays)) / halfLife)
  let boost = mark
  if (MEMORY_IMPORTANT.test(line)) boost *= 1.2
  if (MEMORY_CHAFF.test(line)) boost *= 0.6
  // 长行多半是流水账，短行多半是一句结论。
  if (line.length > 120) boost *= 0.75
  return weight * decay * boost
}

/** 行内自带的日期（2026-11-08）比文件修改时间更准，有就用它。 */
function memoryLineAge(line: string, fallbackDays: number): number {
  const dated = line.match(/(\d{4})-(\d{2})-(\d{2})/)
  if (!dated) return fallbackDays
  const at = Date.parse(`${dated[1]}-${dated[2]}-${dated[3]}T00:00:00`)
  if (Number.isNaN(at)) return fallbackDays
  return Math.max(0, (Date.now() - at) / 86_400_000)
}

/** 去掉标题行、「>」说明行和「（还没开始）」占位，只留真正记住的内容。 */
function memoryBody(raw: string): string {
  return raw
    .split('\n')
    .map((line) => line.trimEnd())
    .filter((line) => {
      const trimmed = line.trim()
      if (trimmed === '') return false
      if (trimmed.startsWith('#')) return false
      if (trimmed.startsWith('>')) return false
      // 整行被括号包住的是模版占位（「（还没开始）」「（每条带日期）」），不是记忆。
      if (/^[（(].*[）)]$/.test(trimmed)) return false
      return true
    })
    .join('\n')
    .trim()
}

/**
 * 明显写给开发者的实现备注，不是「关于他」的记忆。
 *
 * 只拦没有日期前缀、且带着提示词/快照实现术语的元说明；带日期或普通踩坑记录不动，
 * 免得把「agent preset 写错会让宿主 fatal」这类真正复用价值高的教训误删。
 */
const DEVELOPER_NOTE = /记忆快照|快照拼在|记忆注入|注入块|摘要前先剥|找标记从快照|^(?:实现|代码|开发)(?:备注|说明|注)\s*[:：]|^(?:TODO|FIXME|HACK)\b/

function isDeveloperNote(text: string): boolean {
  const plain = text.replace(/^[-*+]\s+/, '').trim()
  if (/^\d{4}-\d{2}-\d{2}/.test(plain)) return false
  return DEVELOPER_NOTE.test(plain)
}

type ShortGroup = 'pending' | 'recent'

/** short.md 的两段：她自己维护的未决清单，以及上一个会话的节选。 */
function shortGroupOf(section: string | undefined): ShortGroup {
  return section !== undefined && section.startsWith('还没做完') ? 'pending' : 'recent'
}

interface MemoryLine {
  file: string
  index: number
  text: string
  score: number
  section?: string
  sectionKey?: string
  group?: ShortGroup
}

/** 逐行读一份短期记忆，保留它所在的小节，供渲染时带上语境。 */
function memoryLinesFrom(raw: string, file: string, fileAge: number): MemoryLine[] {
  const out: MemoryLine[] = []
  let section: string | undefined
  let sectionKey: string | undefined
  let sectionSeq = 0
  let index = 0
  for (const rawLine of raw.split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue
    const heading = line.match(/^##\s+(.+?)\s*$/)
    if (heading) {
      section = heading[1]
      sectionKey = `${file}#${++sectionSeq}`
      continue
    }
    if (line.startsWith('#') || line.startsWith('>')) continue
    if (/^[（(].*[）)]$/.test(line)) continue
    const mark = memoryMark(line)
    // `✗` 是「已被推翻」：不注入，但仍然留在文件里，她有权记得自己判断错过。
    if (mark === 0) continue
    const plain = memoryText(line)
    if (plain === '' || isDeveloperNote(plain)) continue
    const group = file === 'short.md' ? shortGroupOf(section) : undefined
    out.push({
      file,
      index: index++,
      text: plain,
      score: memoryLineScore(file, plain, memoryLineAge(plain, fileAge), mark),
      ...section === undefined ? {} : { section },
      ...sectionKey === undefined ? {} : { sectionKey },
      ...group === undefined ? {} : { group },
    })
  }
  return out
}

/** 把入选的行按原顺序拼回去；第一次进入某个小节时补上 `### 小节名`，不让条目丢了主语。 */
function renderMemoryLines(lines: readonly MemoryLine[], chosen: ReadonlySet<number>): string {
  const out: string[] = []
  let lastSectionKey: string | undefined
  let started = false
  for (const line of lines) {
    if (!chosen.has(line.index)) continue
    if (!started || line.sectionKey !== lastSectionKey) {
      if (line.section !== undefined) out.push(`### ${line.section}`)
      lastSectionKey = line.sectionKey
      started = true
    }
    out.push(line.text)
  }
  return out.join('\n')
}

/**
 * 工作区里的三层流水记忆（处境 / 短期 / 人物）。
 *
 * 每行算一条记忆，按「层权 × 遗忘衰减 × 内容加权」打分，从高分往下填；每层仍有
 * 自己的硬上限与保底，short.md 的未决清单和最近节选还各有子预算，谁也挤不掉谁。
 * 同一份里选中的行按原顺序输出，并保留小节标题语境。
 */
export function readMemory(workspace: string, limit = MEMORY_INJECT_MAX - MEMORY_TOPIC_BUDGET - 300): { file: string, title: string, body: string }[] {
  const byFile = new Map<string, MemoryLine[]>()
  const ageByFile = new Map<string, number>()
  for (const [, file] of MEMORY_FILES) {
    const target = join(workspace, 'memory', file)
    let raw = ''
    let fileAge = 14
    try {
      if (existsSync(target)) {
        raw = readFileSync(target, 'utf8')
        fileAge = (Date.now() - statSync(target).mtimeMs) / 86_400_000
      }
    } catch {
      raw = ''
    }
    ageByFile.set(file, fileAge)
    byFile.set(file, memoryLinesFrom(raw, file, fileAge))
  }

  const ranked = [...byFile.values()].flat().sort((a, b) => b.score - a.score)
  const kept = new Map<string, Set<number>>()
  const spent = new Map<string, number>()
  const groupSpent = new Map<string, number>()
  const headingCharged = new Set<string>()
  let used = 0
  const budget = limit
  const take = (line: MemoryLine, cap: number): boolean => {
    const set = kept.get(line.file) ?? new Set<number>()
    if (set.has(line.index)) return true
    const headingCost = line.section !== undefined && line.sectionKey !== undefined && !headingCharged.has(line.sectionKey)
      ? `### ${line.section}`.length + 1
      : 0
    const cost = line.text.length + 1 + headingCost
    if (used + cost > cap) return false
    if ((spent.get(line.file) ?? 0) + cost > (MEMORY_SECTION_MAX[line.file] ?? 900)) return false
    if (line.group !== undefined) {
      const groupKey = `${line.file}|${line.group}`
      if ((groupSpent.get(groupKey) ?? 0) + cost > SHORT_GROUP_MAX[line.group]) return false
      groupSpent.set(groupKey, (groupSpent.get(groupKey) ?? 0) + cost)
    }
    used += cost
    spent.set(line.file, (spent.get(line.file) ?? 0) + cost)
    if (headingCost > 0 && line.sectionKey !== undefined) headingCharged.add(line.sectionKey)
    set.add(line.index)
    kept.set(line.file, set)
    return true
  }

  // 先按层保底：只按分数贪心，权重低的层会被 state/short 挤到一个字都不剩。
  for (const [, file] of MEMORY_FILES) {
    const floor = MEMORY_FLOOR[file] ?? 300
    for (const line of ranked) {
      if (line.file !== file) continue
      if ((spent.get(file) ?? 0) >= floor) break
      take(line, budget)
    }
  }
  // 剩下的按分数填满；每层的硬上限、short 的子预算仍在 take 里生效。
  for (const line of ranked) take(line, budget)

  return MEMORY_FILES.map(([title, file]) => {
    const lines = byFile.get(file) ?? []
    const set = kept.get(file) ?? new Set<number>()
    const chosen = lines.filter((line) => set.has(line.index))
    if (chosen.length === 0) return { file, title, body: '' }
    const dropped = lines.length - chosen.length
    const body = renderMemoryLines(lines, new Set(chosen.map((line) => line.index)))
    return {
      file,
      title: `${title}（${ageLabel(ageByFile.get(file) ?? 0)}）`,
      body: dropped > 0 ? `${body}\n（另有 ${dropped} 行按权重没进来，原文在 memory/${file}）` : body,
    }
  })
}

interface TopicEntry { text: string, score: number }
interface TopicSection { title: string, entries: TopicEntry[], last: string }

/**
 * 读 `memory/MEMORY.md`：一份按主题分节的长期记忆。
 *
 * 和另外三份不一样，这份**保留节标题**——标题就是索引：哪几节、各多少条、最后更新到哪天。
 * 条目一行的开头是 `- `，行尾仍可用 `✓`/`?`/`✗` 标记置信。
 */
export function readTopicMemory(workspace: string): TopicSection[] {
  const file = join(workspace, 'memory', TOPIC_FILE)
  let raw = ''
  let fileAge = 30
  try {
    if (!existsSync(file)) return []
    raw = readFileSync(file, 'utf8')
    fileAge = (Date.now() - statSync(file).mtimeMs) / 86_400_000
  } catch {
    return []
  }

  const sections: TopicSection[] = []
  let current: TopicSection | undefined
  for (const rawLine of raw.split('\n').slice(0, TOPIC_MAX_LINES * 2)) {
    const line = rawLine.trimEnd()
    const heading = line.match(/^##\s+(.+?)\s*$/)
    if (heading) {
      current = { title: heading[1], entries: [], last: '' }
      sections.push(current)
      continue
    }
    const trimmed = line.trim()
    if (trimmed === '' || trimmed.startsWith('#') || trimmed.startsWith('>')) continue
    if (current === undefined) continue
    const mark = memoryMark(trimmed)
    // `✗` 是「已被推翻」：不注入，但留在文件里，她有权记得自己判断错过。
    if (mark === 0) continue
    const plain = memoryText(trimmed).replace(/^[-*+]\s*/, '').trim()
    if (plain === '') continue
    if (/^[（(].*[）)]$/.test(plain)) continue
    if (isDeveloperNote(plain)) continue
    const age = memoryLineAge(plain, fileAge)
    const dated = plain.match(/\d{4}-\d{2}-\d{2}/)
    if (dated && dated[0] > current.last) current.last = dated[0]
    current.entries.push({ text: plain, score: memoryLineScore(TOPIC_FILE, plain, age, mark) })
  }
  return sections.filter((section) => section.entries.length > 0)
}

/**
 * 「怎么跟他说话」那一节：**每轮都投**，不走整块快照的去重。
 *
 * 整块记忆只投一次、之后每八轮续投一次（见 `Orb.memoryPrefix`），这对事实类记忆是对的
 * （重复投只是重复计费），但对说话方式不行——它是越聊越要靠它压住默认腔调的东西，
 * 聊到二十轮它已经不在上下文里了，等于白写。这一节只有几行，重复投的成本可以忽略。
 */
const STYLE_SECTION_HINT = '说话'
const STYLE_INJECT_MAX = 460
const STYLE_MAX_ENTRIES = 8

function isStyleSection(title: string): boolean {
  return title.replace(/\s/g, '').includes(STYLE_SECTION_HINT)
}

/** 把 style 节单独渲染成一小段；没有这一节就返回空串。 */
export function renderStyleBlock(workspace: string, budget = STYLE_INJECT_MAX): string {
  const section = readTopicMemory(workspace).find((one) => isStyleSection(one.title))
  if (section === undefined) return ''
  const head = '[我跟他说话的样子 · 每轮都在 · 越靠前越算数]'
  const lines: string[] = []
  let used = head.length
  for (const entry of section.entries) {
    if (lines.length >= STYLE_MAX_ENTRIES) break
    const cost = entry.text.length + 3
    if (used + cost > budget) break
    lines.push(`- ${entry.text}`)
    used += cost
  }
  return lines.length === 0 ? '' : [head, ...lines].join('\n')
}

/**
 * 把主题记忆渲染成提示词里的一段。
 *
 * 每节先保底一条，剩下的按分数填——满的时候会把「该节最旧/最弱的那几条」留在文件里，
 * 末尾如实写清哪几节没带进来。不整份注入是因为文件会超过预算；
 * 不整份丢掉是因为「让她自己去 grep」实测不生效（四十多个回合一次没读过）。
 */
export function renderTopicBlock(workspace: string, budget = MEMORY_TOPIC_BUDGET): string {
  // style 节由 `renderStyleBlock` 每轮单独投，这里要排掉，否则同一段内容会被说两遍。
  const sections = readTopicMemory(workspace).filter((section) => !isStyleSection(section.title))
  if (sections.length === 0) return ''

  const picked = new Set<string>()
  const spent = new Map<number, number>()
  const headingCharged = new Set<number>()
  let used = 0
  // 先平分份额，再**按文件顺序**取——不按分数抢。
  //
  // 按分数抢过一版，结果很难看：「🚨 踩过的坑」里最贵的那条（agent preset 写错会让宿主
  // fatal load failure）和「肥鱼 XPU 出静音」都被挤掉，因为技术教训天然比日常碎事旧，
  // 而「越新分越高」只认日期。文件是整理过的，顺序本身就是权重，照抄前 N 条最稳。
  const share = Math.max(TOPIC_SECTION_FLOOR, Math.floor(budget / sections.length))
  const fill = (ceiling: number, skipPicked: boolean): void => {
    sections.forEach((section, si) => {
      section.entries.forEach((entry, ei) => {
        if (skipPicked && picked.has(`${si}:${ei}`)) return
        const headingCost = headingCharged.has(si) ? 0 : section.title.length + 6
        const cost = entry.text.length + 3 + headingCost
        if (used + cost > budget) return
        if ((spent.get(si) ?? 0) + cost > ceiling) return
        used += cost
        spent.set(si, (spent.get(si) ?? 0) + cost)
        if (headingCost > 0) headingCharged.add(si)
        picked.add(`${si}:${ei}`)
      })
    })
  }
  fill(share, false)
  // 有的节条目少、份额没吃完，剩下的份额按同样的顺序补给别的节。
  fill(budget, true)

  const lines: string[] = []
  let dropped = 0
  sections.forEach((section, si) => {
    const chosen = section.entries.filter((_entry, ei) => picked.has(`${si}:${ei}`))
    dropped += section.entries.length - chosen.length
    if (chosen.length === 0) return
    lines.push('', `### ${section.title}`)
    for (const entry of chosen) lines.push(`- ${entry.text}`)
  })
  if (dropped > 0) lines.push('', `> 还有 ${dropped} 条没带进来（排在文件后面），要就看 memory/${TOPIC_FILE}。`)
  return lines.join('\n').trim()
}

/**
 * 记忆不再「被看到就算加固」：注入一次不加分，只认用户确认（`✓`）和她的改写。
 * 这是有意为之——按展示次数加权，只会让错记忆越推越高。
 */

export function renderMemoryBlock(workspace: string): string {
  const flow = readMemory(workspace)
  const byTitle = new Map(flow.map((section) => [section.file, section]))
  const block = (file: string, title: string): string[] => {
    const section = byTitle.get(file)
    return [`## ${section?.title ?? title}`, section?.body || '（空）', '']
  }

  const lines = [
    MEMORY_MARK_BEGIN,
    '# 记忆快照（dsh-orb 每轮自动刷新，别手改这一段）',
    '',
    ...block('state.md', '此刻的处境'),
  ]
  const topic = renderTopicBlock(workspace)
  if (topic !== '') lines.push(`## 长期记忆（memory/${TOPIC_FILE} · 按主题，你蒸过的）`, '', topic, '')
  lines.push(
    ...block('short.md', '最近聊过（短期记忆）'),
    ...block('people.md', '人物印象'),
  )
  const footer = [
    '> 更早的原文都在 memory/archive/（最近 20 份），需要时直接去读。',
    `> 要记新东西：事实/决定/教训写进 \`memory/${TOPIC_FILE}\` 对应主题节（一条一行、带日期）；`,
    '> 对某人的了解改 `memory/people.md`；处境变了覆盖 `memory/state.md`。下一轮会自动刷新到这里。',
    '> `memory/diary.md` 是原始流水，不会出现在这段里——要翻旧事去 grep 它或 archive。',
    '> 写着「（空）」就是真的没有，不要编。',
    MEMORY_MARK_END,
  ]
  let text = [...lines, ...footer].join('\n')
  // 兜底：四层的预算都是硬上限，正常叠加不会超。真超了也只在行边界丢，不把半句话切给模型。
  while (text.length > MEMORY_INJECT_MAX && lines.length > 6) {
    lines.pop()
    text = [...lines, ...footer].join('\n')
  }
  return text
}

/**
 * 摘掉旧版 syncMemory 写进 AGENTS.md 的记忆快照块（可有多块，全部摘掉）。
 *
 * DSH 0.3 的 dsh-agent-instructions 会把工作区 AGENTS.md 当持久项目指令装进会话，
 * 而 Orb.memoryPrefix 每轮又把实时快照拼进用户消息。同一份记忆放两处，既重复，
 * AGENTS.md 那份还可能是几小时前的旧快照。现在记忆只走 user prefix，这里只清理旧块，
 * 人设、开关和用户自己写的内容原样保留。
 */
function stripLegacyMemoryBlock(input: string): { text: string, removed: boolean } {
  let text = input
  let removed = false
  for (;;) {
    const begin = text.indexOf(MEMORY_MARK_BEGIN)
    const end = text.indexOf(MEMORY_MARK_END)
    if (begin < 0 || end <= begin) break
    text = `${text.slice(0, begin)}${text.slice(end + MEMORY_MARK_END.length)}`
    removed = true
  }
  if (!removed) return { text, removed }
  text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+/, '').replace(/\n+$/, '')
  return { text: text === '' ? '' : `${text}\n`, removed }
}

/**
 * 记忆同步：不再往 AGENTS.md 写记忆快照，只把旧版留下的记忆标记块摘掉。
 *
 * 记忆正文由 Orb.memoryPrefix() 在每条用户消息前注入（见 orb.ts submitPrompt，
 * first/内容变化/每 8 轮给全文，其余给指针），所以这里写 AGENTS.md 只会造成重复注入
 * 和陈旧快照。AGENTS.md 现在只保留人设/规则（dsh-orb-chat 标记块）和用户自己的内容。
 */
export async function syncMemory(mode: ChatMode): Promise<ChatModeSync> {
  if (!mode.enabled) return { ok: true, skipped: 'disabled' }
  const workspace = chatModeWorkspace(mode)
  if (workspace === '') return { ok: false, error: '没有填写工作区路径' }
  if (!existsSync(workspace)) return { ok: false, error: `工作区不存在：${workspace}` }
  const target = join(workspace, 'AGENTS.md')
  if (!existsSync(target)) return { ok: true, skipped: 'unchanged', file: target }
  const text = await readFile(target, 'utf8')
  const stripped = stripLegacyMemoryBlock(text)
  if (!stripped.removed) return { ok: true, skipped: 'unchanged', file: target }
  await writeFile(target, stripped.text, 'utf8')
  return { ok: true, file: target }
}

/**
 * 把一段对话节选写进 `memory/short.md`（短期记忆）。
 * 每次归档覆盖：这是「上一个会话聊了什么」，不是长期日记。
 */
/** 短期记忆里由她自己维护的那一段：轮换时不跟着被冲掉。 */
const PENDING_HEAD = '## 还没做完 / 没答的'

/** 从现有 short.md 里把未决清单捞出来，跨轮换保留。 */
function extractPending(raw: string): string[] {
  const lines = raw.split('\n')
  const start = lines.findIndex((line) => line.trim().startsWith(PENDING_HEAD))
  if (start < 0) return []
  const kept: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.trim().startsWith('## ')) break
    if (line.trim() === '') continue
    kept.push(line.trimEnd())
    if (kept.length >= 12) break
  }
  return kept
}

/**
 * 把一段对话节选写进 `memory/short.md`（短期记忆）。
 * 每次归档覆盖：这是「上一个会话聊了什么」，不是长期日记。
 * 但「还没做完 / 没答的」那一段是她自己写的，覆盖前先捞出来再放回去。
 */
export async function writeShortMemory(workspace: string, digest: string, now: Date = new Date()): Promise<void> {
  const dir = join(workspace, 'memory')
  await mkdir(dir, { recursive: true })
  const target = join(dir, 'short.md')
  const pending = existsSync(target) ? extractPending(readFileSync(target, 'utf8')) : []
  // 覆盖之前先给上一段留档：短期记忆每轮换都会被重写，不归档就等于丢失。
  await archiveShortMemory(workspace)
  // 必须用本机时间：toISOString() 是 UTC，东八区早上 09:05 会被写成 01:05。
  const stamp = localDateTime(now)
  const body = [
    '# 短期记忆',
    '',
    `> 自动生成于 ${stamp}：上半段是她维护的未决清单，下半段是上一个会话的节选。聊到新东西时以新对话为准。`,
    '',
    PENDING_HEAD,
    '> 没答的问题、答应过的事、做到一半的活；做完就删行。这段跨轮换保留。',
    ...(pending.length > 0 ? pending : ['（空）']),
    '',
    '## 上一个会话的节选',
    '',
    digest.trim().slice(0, SHORT_MEMORY_MAX),
    '',
  ].join('\n')
  await writeFile(target, body, 'utf8')
}

/**
 * 短期记忆 → 长期记忆的桥梁。
 *
 * `short.md` 每次轮换都会被重写，覆盖前先做两件事：
 * 1. 全文另存到 `memory/archive/`（保留最近 20 份），细节不丢；
 * 2. 往 `diary.md` 追加一行日期摘要（每条 ≤40 字，去重），长期记忆就有迹可循。
 */
async function archiveShortMemory(workspace: string): Promise<void> {
  const file = join(workspace, 'memory', 'short.md')
  if (!existsSync(file)) return
  let raw = ''
  try {
    raw = readFileSync(file, 'utf8')
  } catch {
    return
  }
  const body = memoryBody(raw)
  if (body === '') return

  const archiveDir = join(workspace, 'memory', 'archive')
  try {
    await mkdir(archiveDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
    await writeFile(join(archiveDir, `${stamp}.md`), `${raw.trim()}\n`, 'utf8')
    const kept = readdirSync(archiveDir).filter((name) => name.endsWith('.md')).sort()
    for (const name of kept.slice(0, Math.max(0, kept.length - 20))) {
      try { unlinkSync(join(archiveDir, name)) } catch { /* 正在被读 */ }
    }
  } catch {
    // 归档失败不影响新记忆写入。
  }

  // 只提「他说过什么」的一条线索，不把整段摘要塞进日记。
  //
  // 以前直接取第一行：`short.md` 顶上常常是「## 还没做完」的清单，
  // 于是日记里出现了 `2026-11-14 上一段聊到：- **offer 这条最要紧**：11-10 他定了…` 这种
  // 把 Markdown 当句子的垃圾（实测混进过两行）。现在先剥掉列表符号和粗体，再挑一句像话的。
  const candidates = body
    .split('\n')
    .map((line) => line.replace(/^[-*+]\s+/, '').replace(/\*\*/g, '').replace(/^#+\s*/, '').trim())
    .filter((line) => line !== '' && !line.startsWith('>') && !/^[（(].{0,20}[）)]$/.test(line))
  // 说话人标签只认行首：旧摘要是 `我：`（他）/`你：`（我），新摘要是 `他：`/`阿岚：`。
  // 普通自然语言里句子中间出现「我说」不能被当成标签剥掉。
  const mine = candidates.find((line) => /^(?:我|他)：/.test(line)) ?? candidates[0]
  const clue = (mine ?? '').replace(/^(?:我|他)：/, '').trim().slice(0, 36)
  if (clue === '') return
  // 必须用本机日期：`toISOString()` 是 UTC，凌晨 4 点写进去会算成前一天。
  const day = localDate()
  const diary = join(workspace, 'memory', 'diary.md')
  let text = ''
  try {
    text = existsSync(diary) ? readFileSync(diary, 'utf8') : '# 日记\n'
  } catch {
    text = '# 日记\n'
  }
  if (text.includes(clue)) return
  const line = `${day} 上一段聊到：${clue}`
  try {
    await writeFile(diary, `${text.replace(/\s+$/, '')}\n${line}\n`, 'utf8')
  } catch {
    // 日记写不进去也不该让轮换失败。
  }
}

/**
 * 日记的一条有多长（不含日期的正文上限）。
 *
 * `diary.md` 自己的规矩是「每条 ≤40 字」——它是流水，不是记录；真正要留下的结论
 * 由夜间整理蒸进 `MEMORY.md`，日记只负责别让那一步「看不见当天发生过什么」。
 */
export const DIARY_TEXT_MAX = 32

/** 一天由插件自动补的行数上限。聊天稠的时候不该把日记淹掉，超了就等下一轮整理。 */
export const DIARY_AUTO_PER_DAY_MAX = 12

/** 短于这个字数的发言不进日记（「嗯」「好」「在吗」没有信息量）。 */
export const DIARY_MIN_TEXT = 6

/**
 * 本机日期（YYYY-MM-DD）。
 *
 * 不能用 `toISOString().slice(0, 10)`：那是 UTC，东八区凌晨 4 点写进去会算成前一天，
 * 而夜间整理正好在 04:19 跑——它自己补的流水行会挂到昨天头上。
 */
export function localDate(now: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** 本机时间（YYYY-MM-DD HH:mm），给短期记忆头部用；不能用 toISOString() 的 UTC。 */
export function localDateTime(now: Date = new Date()): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${localDate(now)} ${pad(now.getHours())}:${pad(now.getMinutes())}`
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const

/**
 * 每轮随快照塞进去的一行：现在几点、他上一次说话是多久以前。
 *
 * 她本来就知道当下时刻（DSH 会带时区），但**不知道两次对话隔了多久**——凌晨两点和中午
 * 十二点在上下文里长得一样，于是「这么晚还不睡」「两天没找我了」这类话永远说不出口。
 * 这里只补事实，怎么用由她自己定：时间感是拟人的一半，另一半是不把它念成打卡。
 *
 * @param now - 这一轮的时刻。
 * @param lastTalkedAt - 他上一次开口的墙钟毫秒；重启后没有记录就只给时刻。
 */
export function renderClockLine(now: Date, lastTalkedAt: number | undefined): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  const clock = `${now.getMonth() + 1}月${now.getDate()}日 ${WEEKDAYS[now.getDay()]} ${pad(now.getHours())}:${pad(now.getMinutes())}`
  if (lastTalkedAt === undefined || !Number.isFinite(lastTalkedAt)) return `现在是 ${clock}。`
  const minutes = Math.max(0, Math.round((now.getTime() - lastTalkedAt) / 60_000))
  const gap = minutes < 2
    ? '你上一句刚说完没多久'
    : minutes < 60
      ? `你们上一次说话是 ${minutes} 分钟前`
      : minutes < 24 * 60
        ? `你们上一次说话是 ${Math.round(minutes / 60)} 小时前`
        : `你们上一次说话是 ${Math.round(minutes / (24 * 60))} 天前`
  return `现在是 ${clock}；${gap}。`
}

/** 这些是我们自己塞进会话的字符串，不是他说的，别记成日记。 */
const DIARY_SKIP_PREFIXES = [
  'You have made a run of tool calls',
  'You are repeating the exact same tool call',
  'Background Code agent session',
  '[SCHEDULE REMINDER',
]

/**
 * 一句话 → 一条日记行；不值得记就返回空串。
 *
 * 只做确定性变换：压空白、去掉我们自己的注入、截断。**不总结、不改写**——
 * 总结是夜间整理的事，这里一旦开始「理解」，日记里就会出现不是他说过的话。
 */
export function diaryLineFor(raw: string, now: Date = new Date()): string {
  const text = raw.replace(/\s+/g, ' ').trim()
  if (text.length < DIARY_MIN_TEXT) return ''
  if (text.includes(MEMORY_MARK_BEGIN)) return ''
  for (const prefix of DIARY_SKIP_PREFIXES) {
    if (text.startsWith(prefix)) return ''
  }
  const trimmed = text.length > DIARY_TEXT_MAX ? `${text.slice(0, DIARY_TEXT_MAX).trimEnd()}…` : text
  return `${localDate(now)} 他：${trimmed}`
}

/** 写入结果。返回原因是为了让测试和调用方都能分辨「没写」是不是正常。 */
export type DiaryAppendResult = 'written' | 'skipped' | 'duplicate' | 'capped'

/**
 * 把这一轮用户说的话追加进 `memory/diary.md`。
 *
 * 为什么要有这一步：写日记原来只在**换会话**时发生（见 {@link archiveShortMemory}），
 * 而实际上一段对话可以连开好几天——11-26 到 11-28 那条会话就是这样，三天里
 * `diary.md` 一行没长，夜间整理只能如实回一句「没有新记录」，长期记忆就冻住了。
 *
 * 这里刻意做得很笨：只记他说的原话（截断），不猜他想干什么。
 */
export async function appendDiaryEntry(
  workspace: string,
  raw: string,
  now: Date = new Date(),
): Promise<DiaryAppendResult> {
  const line = diaryLineFor(raw, now)
  if (line === '') return 'skipped'
  const day = localDate(now)
  const dir = join(workspace, 'memory')
  const target = join(dir, 'diary.md')
  let text = ''
  try {
    text = existsSync(target) ? readFileSync(target, 'utf8') : '# 日记\n'
  } catch {
    text = '# 日记\n'
  }
  const content = line.slice(line.indexOf('：') + 1)
  const today = text.split('\n').filter((item) => item.startsWith(`${day} `))
  // 同一天里已经出现过同一句话就不再记：他连着说两遍「在吗」不产生两条流水。
  if (today.some((item) => item.includes(content))) return 'duplicate'
  if (today.length >= DIARY_AUTO_PER_DAY_MAX) return 'capped'
  await mkdir(dir, { recursive: true })
  await writeFile(target, `${text.replace(/\s+$/, '')}\n${line}\n`, 'utf8')
  return 'written'
}
