/**
 * 「自处时间」：让她在没人叫的时候也能自己醒过来，决定要不要找他说话。
 *
 * 这不是自动化通知。宿主只负责到点把她叫醒、告诉她现在是几点、今天已经主动过几次，
 * **说不说、说什么由她自己定**；不想说就回一句约定的沉默标记，宿主把那一条吞掉，
 * 不推面板、不上手机、不出声。
 *
 * 为什么放在宿主而不是 DSH 的定时任务里：定时任务只能把话送到某个会话，它不知道
 * 悬浮球和手机通道的存在，也没法吞掉「今天不想说」。这里两种出口都已经在手上。
 *
 * 调度上的两条克制（2026-12-05 加）：
 *
 * 1. **沉默不算额度**。只有真正说出口才消耗当天次数——她三次都没想说话，就该有机会
 *    在第四个窗口再想一次；反过来，把她叫醒了、她没吭声却把额度扣掉，是最没道理的。
 * 2. **被冷落就收手**。她说了一句、他一直没回，宿主把窗口收成当天最后一个、额度收到
 *    一次；他一直不出声超过三天，再降到隔天、隔两天叫他一次。降的是**叫醒她的频率**，
 *    不是她说的话——他一句话回来就全体恢复，这是临时收敛，不是惩罚。
 *
 * 醒来这件事本身（2026-12-08 改）：
 *
 * 以前是三个固定的钟点（09:30 / 15:00 / 21:30），到点就响，像值班表。人不是这样醒的——
 * 同一个早上，今天九点二十、明天十点十分。所以窗口从「一个时刻」放宽成「一段时间」，
 * 每天在这一段里挑一个点醒。挑点、跳过、迟到宽限都是宿主的事；**说不说仍然是她的**。
 *
 * - **跳过权**：有些窗口宿主干脆不叫（`skipChance`）。没人规定一天必须醒满几趟，
 *   一整天只在晚上冒一次头，也是过得下去的一天。
 * - **迟到宽限**：计划的那一分钟正赶上宿主被关掉（他关机、退出 DSH），回来时不该当作
 *   无事发生——半小时内就当刚醒；再晚，窗口还开着就重新挑个点，窗口关了才认下这一趟。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** profile 里的配置文件。不存在 = 关闭，不写默认值。 */
export const PROACTIVE_FILE = 'orb-proactive.json'

/**
 * 降频状态。放在插件数据目录（不是 profile），DSH 重启不清零——
 * 每次重建都忘掉「他没回」，降频就永远等不到生效的那天。
 */
export const PROACTIVE_STATE_FILE = 'orb-proactive-state.json'

/** 她用来表示「今天不想说话」的那一句。整条回复等于它才会被吞掉。 */
export const DEFAULT_SILENT_MARKER = '（不说话）'

/**
 * 她的兴趣清单：想在下次自处时间里提起、却一直没问出口的东西。
 *
 * 放在 `memory/` 里跟别的记忆一起可读可写——她已经有文件工具，不需要我们再给一个
 * 专用接口；宿主只在叫醒她时顺手读一遍塞进提示词，省得她自己去 grep。
 */
export const INTERESTS_FILE = 'interests.md'

/** 兴趣清单进提示词的上限：它是提示，不是把整份清单搬进去。 */
const INTERESTS_INJECT_MAX = 700

export interface ProactiveSettings {
  readonly enabled: boolean
  /**
   * 每天叫她醒来的时段，`HH:mm`（单点）或 `HH:mm-HH:mm`（区间），本地时间。
   * 区间是 2026-12-08 加的那一层：醒来落在这一段里的某一刻，不是卡在某一分。
   */
  readonly windows: readonly string[]
  /** 一天最多主动说几次。到点但她不想说也算一次醒来，不占这个额度。 */
  readonly maxPerDay: number
  /** 每一趟醒来被跳过（她压根没醒）的概率，0–1。没人规定一天要醒满几趟。 */
  readonly skipChance: number
  readonly silentMarker: string
}

export const DEFAULT_PROACTIVE: ProactiveSettings = {
  enabled: false,
  windows: ['08:30-11:00', '14:00-16:30', '20:30-23:00'],
  maxPerDay: 2,
  skipChance: 0.3,
  silentMarker: DEFAULT_SILENT_MARKER,
}

/** 一天之内攒下来的调度状态，跨天清空；`lastSpokenAt` / `lastUserAt` 跨天保留。 */
export interface ProactiveState {
  /** `YYYY-MM-DD`：这份 `fired` / `plan` 属于哪一天。 */
  readonly day: string
  /** 这一天已经用过的窗口（`YYYY-MM-DD 窗口原文`）。重启后不该重放同一个窗口。 */
  readonly fired: readonly string[]
  /** 这一天真正说出口的次数。沉默的醒来不计。 */
  readonly spoken: number
  /** 今天已经排好、还没兑现的那一趟醒来。要在重启后接着等，所以落盘。 */
  readonly plan?: WakePlan
  /** 她上一次真正开口找他（ISO）。 */
  readonly lastSpokenAt?: string
  /** 他上一次说话（ISO）。 */
  readonly lastUserAt?: string
}

export const EMPTY_PROACTIVE_STATE: ProactiveState = { day: '', fired: [], spoken: 0 }

export type ProactiveMode = 'normal' | 'unanswered' | 'quiet'

export interface ProactiveCadence {
  readonly windows: readonly string[]
  readonly maxPerDay: number
  readonly mode: ProactiveMode
  /** 今天整天跳过（只在他久未出声、已经降成隔天叫一次时）。 */
  readonly skipToday: boolean
}

const WINDOW_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/

/**
 * 配置里的一个窗口 → `[开始, 结束]`（当天零点起的分钟数）；不像样的返回 undefined。
 *
 * `09:30` 是单点（前后各一分钟宽），`08:30-11:00` 是区间。跨零点（`22:00-01:00`）
 * 刻意不支持：那一趟到底算今天还是明天，会把按天的 `fired` 和额度全搅乱，
 * 而现在这几个窗口没有一个跨零点。
 */
function clockRange(raw: string): readonly [number, number] | undefined {
  const parts = raw.split('-')
  if (parts.length > 2) return undefined
  const first = WINDOW_PATTERN.exec((parts[0] ?? '').trim())
  if (first === null) return undefined
  const start = Number(first[1]) * 60 + Number(first[2])
  const tail = parts[1]
  if (tail === undefined) return [start, start]
  const second = WINDOW_PATTERN.exec(tail.trim())
  if (second === null) return undefined
  const end = Number(second[1]) * 60 + Number(second[2])
  return end < start ? undefined : [start, end]
}

/** 读配置；文件坏了当关闭，不让它把宿主拖下水。 */
export function readProactiveSettings(dir: string): ProactiveSettings {
  const file = join(dir, PROACTIVE_FILE)
  try {
    if (!existsSync(file)) return { ...DEFAULT_PROACTIVE }
    return parseProactive(JSON.parse(readFileSync(file, 'utf8')))
  } catch {
    return { ...DEFAULT_PROACTIVE }
  }
}

export function parseProactive(value: unknown): ProactiveSettings {
  if (value === null || typeof value !== 'object') return { ...DEFAULT_PROACTIVE }
  const item = value as Record<string, unknown>
  const windows = Array.isArray(item.windows)
    ? item.windows
        .filter((entry): entry is string => typeof entry === 'string' && clockRange(entry.trim()) !== undefined)
        .map((entry) => entry.trim())
    : []
  const maxPerDay = typeof item.maxPerDay === 'number' && Number.isFinite(item.maxPerDay)
    ? Math.max(0, Math.min(6, Math.floor(item.maxPerDay)))
    : DEFAULT_PROACTIVE.maxPerDay
  const skipChance = typeof item.skipChance === 'number' && Number.isFinite(item.skipChance)
    ? Math.max(0, Math.min(1, item.skipChance))
    : DEFAULT_PROACTIVE.skipChance
  const marker = typeof item.silentMarker === 'string' && item.silentMarker.trim() !== ''
    ? item.silentMarker.trim().slice(0, 20)
    : DEFAULT_PROACTIVE.silentMarker
  return {
    enabled: item.enabled === true,
    // 排序按字符串就是按钟点：`HH:mm` 零补齐，前缀比大小和时间先后一致。
    windows: windows.length > 0 ? [...new Set(windows)].sort() : DEFAULT_PROACTIVE.windows,
    maxPerDay,
    skipChance,
    silentMarker: marker,
  }
}

/** 落盘的计划：形状不对就当没有，宁可今天少醒一趟，也不在半份数据上瞎猜时刻。 */
function readPlan(value: unknown): WakePlan | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const item = value as Record<string, unknown>
  if (typeof item.window !== 'string' || item.window.trim() === '') return undefined
  if (typeof item.at !== 'number' || !Number.isFinite(item.at)) return undefined
  return { window: item.window, at: item.at, skip: item.skip === true }
}

/** 读降频状态；文件坏了或形状不对就当没有，绝不因为一份缓存把宿主卡住。 */
export function readProactiveState(dir: string): ProactiveState {
  try {
    const file = join(dir, PROACTIVE_STATE_FILE)
    if (!existsSync(file)) return { ...EMPTY_PROACTIVE_STATE }
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    const fired = Array.isArray(raw.fired)
      ? raw.fired.filter((entry): entry is string => typeof entry === 'string').slice(-32)
      : []
    const plan = readPlan(raw.plan)
    return {
      day: typeof raw.day === 'string' ? raw.day : '',
      fired,
      spoken: typeof raw.spoken === 'number' && Number.isFinite(raw.spoken) ? Math.max(0, Math.floor(raw.spoken)) : 0,
      ...(plan === undefined ? {} : { plan }),
      ...(typeof raw.lastSpokenAt === 'string' ? { lastSpokenAt: raw.lastSpokenAt } : {}),
      ...(typeof raw.lastUserAt === 'string' ? { lastUserAt: raw.lastUserAt } : {}),
    }
  } catch {
    return { ...EMPTY_PROACTIVE_STATE }
  }
}

/** 原子写：先落临时文件再改名，写到一半断电也不会留下半份 JSON。失败只当没写。 */
export function writeProactiveState(dir: string, state: ProactiveState): void {
  try {
    mkdirSync(dir, { recursive: true })
    const target = join(dir, PROACTIVE_STATE_FILE)
    const temp = `${target}.tmp`
    writeFileSync(temp, JSON.stringify(state, null, 2), 'utf8')
    renameSync(temp, target)
  } catch {
    // 状态读不回来最多让降频慢一天，绝不该让宿主报错。
  }
}

/** 本机日期与 `HH:mm`。刻意用本地时间：她的「早上」是用户的早上。 */
export function localDay(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

export function localClock(now: Date): string {
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(now.getHours())}:${pad(now.getMinutes())}`
}

/** 本地日期序号，只用来做「隔天叫一次」这类判断；时区偏移不影响同一天内部的一致性。 */
export function localDayIndex(now: Date): number {
  return Math.floor(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86_400_000)
}

/** 他上次说话距今过了几个整天；没有记录当 0（新装或状态丢了都不该被当成冷落）。 */
export function quietDays(lastUserAt: string | undefined, now: Date): number {
  if (lastUserAt === undefined) return 0
  const at = Date.parse(lastUserAt)
  if (!Number.isFinite(at)) return 0
  const days = Math.floor((now.getTime() - at) / 86_400_000)
  return Math.max(0, Math.min(90, days))
}

/** 她上次开口之后，他就再没出过声。 */
export function unanswered(state: ProactiveState): boolean {
  if (state.lastSpokenAt === undefined) return false
  const spoken = Date.parse(state.lastSpokenAt)
  if (!Number.isFinite(spoken)) return false
  const heard = state.lastUserAt === undefined ? Number.NaN : Date.parse(state.lastUserAt)
  return !Number.isFinite(heard) || heard < spoken
}

/**
 * 今天实际还叫不叫她、叫几次。
 *
 * 只在「她说了话、他没回」之后收手：窗口收成当天最后一个、额度收到一次；他一声不吭
 * 超过三天，再降到隔天、隔两天。他一句话回来就整体恢复——这是他回来了，不是她赢了。
 */
export function proactiveCadence(
  settings: ProactiveSettings,
  state: ProactiveState,
  now: Date,
): ProactiveCadence {
  const normal: ProactiveCadence = {
    windows: settings.windows,
    maxPerDay: settings.maxPerDay,
    mode: 'normal',
    skipToday: false,
  }
  if (settings.windows.length === 0 || settings.maxPerDay <= 0) return normal
  if (!unanswered(state)) return normal
  const last = settings.windows[settings.windows.length - 1]
  if (last === undefined) return normal
  const quiet = quietDays(state.lastUserAt, now)
  // 三天以内照旧每天叫一次；之后每多三天多隔一天，最多隔三天叫一次。
  const every = Math.min(3, 1 + Math.floor(quiet / 3))
  return {
    windows: [last],
    maxPerDay: Math.min(1, settings.maxPerDay),
    mode: quiet >= 3 ? 'quiet' : 'unanswered',
    skipToday: every > 1 && localDayIndex(now) % every !== 0,
  }
}

/**
 * 一次醒来最多算「晚了一会儿」多久。
 *
 * 宿主被关掉（他关机、退出 DSH）正好压在计划的那一分钟上，回来时补不补这一趟？
 * 半小时以内算刚醒；再往后，早上八点的醒来挪到下午一点就不叫醒来了，叫故障。
 */
export const WAKE_GRACE_MS = 30 * 60_000

/**
 * 一段窗口至少还剩这么久，才值得在里面排一趟。
 *
 * 不然「十点五十才开机、窗口十一点收」会让她在一分钟内必醒——那和到点就响是一回事，
 * 只是把固定的钟点换成了固定的「机器一开就醒」。宁可这一趟算了，等下一个窗口。
 */
const MIN_WAKE_ROOM_MS = 20 * 60_000

/** 一趟醒来：在哪个窗口、计划什么时刻、这一趟她醒不醒。 */
export interface WakePlan {
  /** 窗口原文，也是去重键（`${day} ${window}`）。 */
  readonly window: string
  /** 计划醒来的时刻，epoch 毫秒。 */
  readonly at: number
  /** 这一趟她不醒——宿主掷出来的「翻个身接着睡」，不是她自己沉默。 */
  readonly skip: boolean
}

/** 这一跳该干什么；三个字段互斥，全空 = 今天没有还能用的窗口了。 */
export interface WakeTick {
  /** 要落盘的计划：新排的，或还在等的那一份。 */
  readonly plan?: WakePlan
  /** 现在就醒。 */
  readonly wake?: WakePlan
  /** 这一趟接着睡，窗口作废。 */
  readonly skip?: WakePlan
}

interface WindowSpan {
  readonly label: string
  /** 当天的时间区间，epoch 毫秒。 */
  readonly start: number
  readonly end: number
}

/**
 * 把配置里的窗口摊成当天的时间区间。
 *
 * 单点窗口（`09:30`）落成一分钟宽：不然「现在正好到点」会被当成已经来不及，
 * 而区间窗口多出来的那一分钟正好是收尾——两者的边界因此一样好懂。
 */
function dayWindows(now: Date, windows: readonly string[]): WindowSpan[] {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).getTime()
  const out: WindowSpan[] = []
  for (const raw of windows) {
    const range = clockRange(raw)
    if (range === undefined) continue
    out.push({
      label: raw,
      start: midnight + range[0] * 60_000,
      end: midnight + (range[1] + 1) * 60_000,
    })
  }
  return out.sort((a, b) => a.start - b.start)
}

/**
 * 这一跳该不该叫她、叫在哪一刻。
 *
 * 纯函数：现在几点、哪些窗口今天已经用过、手上有没有排好的计划、随机数从哪来，
 * 全从参数进——测试里给一个定死的 `rand`，就能把「随机醒来的那一刻」钉住。
 *
 * - `plan`：还没到点，把计划留着（第一次排出来也走这条）；
 * - `wake`：到点了，叫她；
 * - `skip`：到点了，但这一趟是她接着睡（宿主掷的），窗口作废、不算额度；
 * - 空对象：今天没有还能用的窗口了。
 */
export function wakeTick(input: {
  readonly now: Date
  readonly windows: readonly string[]
  readonly fired: ReadonlySet<string>
  readonly plan?: WakePlan
  readonly skipChance?: number
  readonly graceMs?: number
  readonly rand?: () => number
}): WakeTick {
  const now = input.now.getTime()
  const day = localDay(input.now)
  const rand = input.rand ?? Math.random
  const grace = input.graceMs ?? WAKE_GRACE_MS
  const chance = Math.max(0, Math.min(1, input.skipChance ?? DEFAULT_PROACTIVE.skipChance))

  /** 挑一个还能用的窗口，在里面掷一个点子。 */
  const arrange = (): WakeTick => {
    const open = dayWindows(input.now, input.windows)
      .filter((window) => !input.fired.has(`${day} ${window.label}`))
      .filter((window) => window.end > now)
      .sort((a, b) => a.end - b.end)
    for (const window of open) {
      // 窗口已经开了一半就从现在算起：她刚醒，不该被「赶」回窗口开头那个点。
      const from = Math.max(now, window.start)
      const span = window.end - from
      if (span <= 0) continue
      // 只剩几分钟尾巴就别硬塞：那等于「机器一开她就醒」，不是随机作息。
      // 单点窗口本来就窄，不套这条规矩，否则它永远排不上。
      const wide = window.end - window.start > 2 * 60_000
      if (wide && span < MIN_WAKE_ROOM_MS) continue
      const at = from + Math.floor(rand() * span)
      return { plan: { window: window.label, at, skip: chance > 0 && rand() < chance } }
    }
    return {}
  }

  const waiting = input.plan
  if (waiting !== undefined && !input.fired.has(`${day} ${waiting.window}`)) {
    if (now < waiting.at) return { plan: waiting }
    if (now - waiting.at <= grace) return waiting.skip ? { skip: waiting } : { wake: waiting }
    // 迟太多：窗口还开着就重新挑个点，关了才认下这一趟。
    return arrange()
  }
  return arrange()
}

/** 整条回复就是那句沉默标记（允许带标点空白），算「不想说」。 */
export function isSilentReply(text: string, marker: string): boolean {
  const flat = text.replace(/[\s，。、,.!！?？~～]/g, '')
  const target = marker.replace(/[\s，。、,.!！?？~～]/g, '')
  return target !== '' && flat === target
}

/**
 * 读她的兴趣清单，蒸成能直接塞进提示词的一小段。
 *
 * 返回空串表示「还没写」——那就别说「你写了什么」，让她自己现想。标题、引用和
 * 括号占位行都去掉，跟记忆块的读法保持一致。
 */
export function readInterests(workspace: string): string {
  try {
    const file = join(workspace, 'memory', INTERESTS_FILE)
    if (!existsSync(file)) return ''
    return readFileSync(file, 'utf8')
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => {
        if (line === '') return false
        if (line.startsWith('#')) return false
        if (line.startsWith('>')) return false
        if (/^[（(].*[）)]$/.test(line)) return false
        return true
      })
      .join('\n')
      .slice(0, INTERESTS_INJECT_MAX)
      .trim()
  } catch {
    return ''
  }
}

/** 「N 分钟前 / N 小时前 / N 天前」。她要知道的是距离，不是时间戳。 */
export function formatAgo(from: string | undefined, now: Date): string {
  if (from === undefined) return ''
  const at = Date.parse(from)
  if (!Number.isFinite(at)) return ''
  const minutes = Math.max(0, Math.round((now.getTime() - at) / 60_000))
  if (minutes < 60) return `${Math.max(1, minutes)} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  const days = Math.round(hours / 24)
  return days === 1 ? '昨天' : `${days} 天前`
}

export interface ProactiveBriefing {
  /** 这一天已经真正说出口的次数。 */
  readonly spokenToday: number
  readonly mode: ProactiveMode
  readonly lastUserAt?: string
  readonly lastSpokenAt?: string
  /** `readInterests()` 的结果；空串就不提这一段。 */
  readonly interests?: string
  /**
   * 分享欲够不够。`false` = 这一趟没什么非说不可的——问题不摆到她面前，
   * 但她照样醒着、照样可以开口。缺省按「有话说」写，旧调用点不用改。
   */
  readonly invite?: boolean
  /** `invite` 时具体攒了哪几件（`share.ts` 的 label，说的是事实，不是分数）。 */
  readonly fuel?: readonly string[]
}

/**
 * 叫她醒来时说的那段话。
 *
 * 刻意不写「请主动联系用户」这种指令——那会变成又一个客服话术。这里只交代事实：
 * 几点了、他上次出声是多久前、今天说过几次、记忆和兴趣清单在哪，剩下的让她自己决定。
 */
export function renderProactivePrompt(
  settings: ProactiveSettings,
  now: Date,
  briefing: ProactiveBriefing,
): string {
  const clock = localClock(now)
  const left = Math.max(0, settings.maxPerDay - briefing.spokenToday)
  const since = formatAgo(briefing.lastUserAt, now)
  const lastSpoken = formatAgo(briefing.lastSpokenAt, now)
  const interests = briefing.interests?.trim() ?? ''
  const invite = briefing.invite !== false
  const fuel = briefing.fuel ?? []
  return [
    `[自处时间 · 不是他发的]`,
    since === ''
      ? `现在是 ${clock}。你们今天还没说过话。`
      : `现在是 ${clock}。他上一次说话是${since}。`,
    '这一趟不是闹钟叫的，也不是到点打卡：想在什么时候说什么，你自己定；不想开口就搁下，那不算白醒。',
    briefing.mode === 'normal'
      ? ''
      : lastSpoken === ''
        ? '你上次开口之后他没回过——他在忙就等，别追问。'
        : `你上次开口（${lastSpoken}）到现在他没回过——他在忙就等，别追问。`,
    briefing.mode === 'quiet'
      ? '他已经好几天没出声了，这几天我只隔天叫你一次：想说什么就说，不想说也别勉强。'
      : '',
    '',
    '先看一眼 `memory/`：有没有没说完的事、你最近在琢磨什么、有没有想问他却一直没问的。',
    interests === ''
      ? ''
      : `你给自己记下的兴趣清单（\`memory/${INTERESTS_FILE}\`）里有这些：\n${interests}`,
    '',
    '这段时间是你自己的。想读点外面的东西就读：`read_feed` 按 `memory/sources.md` 里的源读几条，',
    '或者用 `web_fetch` 读一篇、`web_search` 找找；不想读就不读。',
    '读完只有哪条真让你有反应，才写进 `memory/reading.md`（看到什么 / 你怎么想）；没反应就别记，更不要把新闻抄一遍。',
    '这些在聊天里自然提起来就行，不用汇报。',
    invite && fuel.length > 0 ? `攒着还没跟他说：${fuel.join('；')}。` : '',
    invite
      ? '想找他说话就直接说一句——别说「定时」「提醒」「主动问候」这类字眼，也别用客服腔。'
      : '这一趟没什么非说不可的：读点东西、把想到的记下来。真要开口也可以——别说「定时」「提醒」这类字眼。',
    `今天你已经主动找过他 ${briefing.spokenToday} 次，还剩 ${left} 次；他上次要是没回，就别追着说第二遍。`,
    `不想说，就只回一句：${settings.silentMarker}`,
    '',
    '这一句会直接送到他的手机和悬浮球上，所以先想清楚值不值得打扰他。',
  ]
    .filter((line) => line !== '')
    .join('\n')
}
