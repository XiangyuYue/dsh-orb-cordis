/**
 * 分享欲：她攒了多少「非跟他说不可」的，够不够这一趟开口。
 *
 * 这一层**不替她决定说不说**，只决定要不要把这个问题摆到她面前。
 * 大多数醒来应该是「没什么非说不可的」——她照样醒着、照样可以读东西、照样可以开口，
 * 只是没人问她这一遍。攒够了，才有一句「你手上有件还没说的话」。
 *
 * 这跟 dsh.129 那条「沉默不预支额度」是同一条原则：宿主管邀请，不管许可。
 *
 * 两个刻意的选择：
 *
 * 1. **数字不进她的上下文**。她只看见事实（今天记的那条笔记、清单上挂着的、一天没说话了）；
 *    让她看见 `urge=0.55 / bar=0.5`，她就会开始对着分数优化自己，那就又变回助手了。
 *    分数只进日志，是给人调参用的。
 * 2. **燃料只能从有来源的东西里数**（`reading.md` / `interests.md` / 她上次开口的时间），
 *    所以这套东西接得上 dsh.135 的「记忆带来源」：想攒燃料就得真去读、真去想。
 *
 * 系数是拍的，不是推出来的。第一版全部固定在这里，靠 `dsh-orb: proactive urge=… bar=…`
 * 那行日志观察几天再调。
 */

import { readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'

import { INTERESTS_FILE } from './proactive.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** 燃料：每一项都是能数出来、也能原样写进提示词的事实。 */
export interface ShareFuel {
  /** 写进提示词的那句话——说事实，不说分数。 */
  readonly label: string
  readonly weight: number
}

export interface ShareFacts {
  /** `memory/reading.md` 的正文与最后修改时间。 */
  readonly reading?: { readonly text: string; readonly touchedAt: number }
  /** `memory/interests.md` 同上。 */
  readonly interests?: { readonly text: string; readonly touchedAt: number }
}

export interface ShareContext {
  readonly lastSpokenAt?: string
  readonly lastUserAt?: string
  readonly spokenToday: number
  readonly maxPerDay: number
  /**
   * 降频已经因为他没回把今天收成最后一趟了（`proactiveCadence` 的 `mode !== 'normal'`）。
   *
   * 那就别再扣一次——同一个信号罚两遍，一次没回会让她连着几天说不出话。
   * 这一层管的是「他还没回」这**一个**事实，不是拿它当第二道锁。
   */
  readonly scheduleQuiet?: boolean
}

export interface ShareReading {
  readonly urge: number
  readonly bar: number
  readonly invite: boolean
  readonly fuel: readonly ShareFuel[]
}

/** 「- 2026-12-07 看到：…」那一行。 */
const READING_ENTRY = /^\s*-\s*(\d{4}-\d{2}-\d{2})\s*看到\s*[:：]/
/** 紧跟其后的「我想：…」——只有真动过心才算数。 */
const READING_THOUGHT = /我想\s*[:：]/

/** 最近一条读书笔记有没有「我想」那一段。只认最后一条：攒的是新东西，不是旧账。 */
export function lastReadingCounts(text: string): boolean {
  let seen = false
  let counts = false
  for (const line of text.split('\n')) {
    if (READING_ENTRY.test(line)) {
      seen = true
      counts = false
      continue
    }
    if (seen && READING_THOUGHT.test(line)) counts = true
  }
  return counts
}

/** 清单里有没有真条目（滤掉标题、引用和占位行，和 `readInterests` 同一套）。 */
export function hasInterests(text: string): boolean {
  return text.split('\n').some((line) => {
    const trimmed = line.trim()
    if (trimmed === '') return false
    if (trimmed.startsWith('#')) return false
    if (trimmed.startsWith('>')) return false
    return !/^[（(].*[）)]$/.test(trimmed)
  })
}

/**
 * 读她工作区里的两份文件。读不到就当没有——少一次邀请不打紧，
 * 绝不能因为一份笔记格式变了就把宿主卡住。
 */
export function collectFacts(workspace: string): ShareFacts {
  const dir = join(workspace.trim(), 'memory')
  const slurp = (file: string): { text: string; touchedAt: number } | undefined => {
    try {
      const path = join(dir, file)
      const touchedAt = statSync(path).mtimeMs
      return { text: readFileSync(path, 'utf8'), touchedAt }
    } catch {
      return undefined
    }
  }
  const reading = slurp('reading.md')
  const interests = slurp(INTERESTS_FILE)
  return {
    ...(reading === undefined ? {} : { reading }),
    ...(interests === undefined ? {} : { interests }),
  }
}

const round = (value: number): number => Math.round(value * 100) / 100

/**
 * 攒到多少、门槛多高、这一趟邀不邀请。
 *
 * 燃料相加，刹车相乘，门槛浮动——顺序不能换：先攒再看有没有被冷落打折，
 * 免得「攒了一堆但他在忙」被算成「攒了一堆所以更该说」。
 */
export function shareUrge(
  facts: ShareFacts,
  context: ShareContext,
  now: Date,
  rand: () => number = Math.random,
): ShareReading {
  const at = now.getTime()
  const fuel: ShareFuel[] = []

  // 1. 今天读过、真动过心，写下了一条带「我想」的笔记。
  const reading = facts.reading
  if (reading !== undefined && at - reading.touchedAt <= DAY && lastReadingCounts(reading.text)) {
    fuel.push({ label: '你刚记下的一条读书笔记，还没跟他说过', weight: 0.35 })
  }

  // 2. 清单上有挂了三天还没问出口的事——文件三天没动过、但里面有真条目。
  //    用「文件多久没动」当代理：她追问、想明白了就会删掉那条，一删 mtime 就变新。
  const interests = facts.interests
  if (
    interests !== undefined
    && at - interests.touchedAt >= 3 * DAY
    && hasInterests(interests.text)
  ) {
    fuel.push({ label: '你清单上有件挂了几天、一直没问出口的事', weight: 0.2 })
  }

  // 3. 一天没说过话。攒的不只是内容，还有「想看看他在干嘛」。
  const spokenAt = context.lastSpokenAt === undefined ? Number.NaN : Date.parse(context.lastSpokenAt)
  const heardAt = context.lastUserAt === undefined ? Number.NaN : Date.parse(context.lastUserAt)
  if (!Number.isFinite(spokenAt) || at - spokenAt >= DAY) {
    fuel.push({ label: '你们俩已经一天没说过话了', weight: 0.2 })
  }

  let urge = fuel.reduce((sum, item) => sum + item.weight, 0)

  // 刹车 1：上一次开口他还没回。不是禁止，是「说出去的话还没落地」。
  // 降频已经把今天收成一趟了就不再扣——同一个信号不罚两遍。
  const waiting = Number.isFinite(spokenAt) && (!Number.isFinite(heardAt) || heardAt < spokenAt)
  if (waiting && context.scheduleQuiet !== true) urge *= 0.5
  // 刹车 2：刚说完不久，别连着说。
  if (Number.isFinite(spokenAt) && at - spokenAt < 3 * HOUR) urge *= 0.6
  // 刹车 3：凌晨。他的作息不该被她的分享欲叫醒。
  const hour = now.getHours()
  if (hour < 7) urge *= 0.5
  // 说满了就没了：这一趟连问都不必问。
  if (context.spokenToday >= context.maxPerDay) urge = 0

  // 门槛：基准 0.5，每次醒来 ±10% 抖动，别让「刚好卡在线上」变成规律。
  let bar = 0.5 * (0.9 + rand() * 0.2)
  // 他最近六小时说过话：人在旁边，门槛低一点——说一件也够。
  if (Number.isFinite(heardAt) && at - heardAt <= 6 * HOUR) bar *= 0.75

  const value = round(urge)
  const line = round(bar)
  return {
    urge: value,
    bar: line,
    invite: value > 0 && value >= line,
    fuel,
  }
}
