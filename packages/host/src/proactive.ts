/**
 * 「自处时间」：让她在没人叫的时候也能自己醒过来，决定要不要找他说话。
 *
 * 这不是自动化通知。宿主只负责到点把她叫醒、告诉她现在是几点、今天已经主动过几次，
 * **说不说、说什么由她自己定**；不想说就回一句约定的沉默标记，宿主把那一条吞掉，
 * 不推面板、不上手机、不出声。
 *
 * 为什么放在宿主而不是 DSH 的定时任务里：定时任务只能把话送到某个会话，它不知道
 * 悬浮球和手机通道的存在，也没法吞掉「今天不想说」。这里两种出口都已经在手上。
 */

import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

/** profile 里的配置文件。不存在 = 关闭，不写默认值。 */
export const PROACTIVE_FILE = 'orb-proactive.json'

/** 她用来表示「今天不想说话」的那一句。整条回复等于它才会被吞掉。 */
export const DEFAULT_SILENT_MARKER = '（不说话）'

export interface ProactiveSettings {
  readonly enabled: boolean
  /** 每天叫她醒来的时间点，`HH:mm`，本地时间。 */
  readonly windows: readonly string[]
  /** 一天最多主动说几次。到点但她不想说也算一次醒来，不占这个额度。 */
  readonly maxPerDay: number
  readonly silentMarker: string
}

export const DEFAULT_PROACTIVE: ProactiveSettings = {
  enabled: false,
  windows: ['09:30', '15:00', '21:30'],
  maxPerDay: 2,
  silentMarker: DEFAULT_SILENT_MARKER,
}

const WINDOW_PATTERN = /^([01]\d|2[0-3]):([0-5]\d)$/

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
        .filter((entry): entry is string => typeof entry === 'string' && WINDOW_PATTERN.test(entry.trim()))
        .map((entry) => entry.trim())
    : []
  const maxPerDay = typeof item.maxPerDay === 'number' && Number.isFinite(item.maxPerDay)
    ? Math.max(0, Math.min(6, Math.floor(item.maxPerDay)))
    : DEFAULT_PROACTIVE.maxPerDay
  const marker = typeof item.silentMarker === 'string' && item.silentMarker.trim() !== ''
    ? item.silentMarker.trim().slice(0, 20)
    : DEFAULT_PROACTIVE.silentMarker
  return {
    enabled: item.enabled === true,
    windows: windows.length > 0 ? [...new Set(windows)].sort() : DEFAULT_PROACTIVE.windows,
    maxPerDay,
    silentMarker: marker,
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

/**
 * 现在该不该叫她醒来。返回命中的时间窗（`HH:mm`），没有就返回 undefined。
 *
 * 窗口给一分钟宽：定时器是 30 秒一跳，错过这一分钟就等下一个窗口，不做补发——
 * 补发的「早上好」出现在晚上比不出现更糟。
 */
export function dueWindow(
  now: Date,
  windows: readonly string[],
  fired: ReadonlySet<string>,
): string | undefined {
  const clock = localClock(now)
  for (const window of windows) {
    if (window !== clock) continue
    if (fired.has(`${localDay(now)} ${window}`)) continue
    return window
  }
  return undefined
}

/** 整条回复就是那句沉默标记（允许带标点空白），算「不想说」。 */
export function isSilentReply(text: string, marker: string): boolean {
  const flat = text.replace(/[\s，。、,.!！?？~～]/g, '')
  const target = marker.replace(/[\s，。、,.!！?？~～]/g, '')
  return target !== '' && flat === target
}

/**
 * 叫她醒来时说的那段话。
 *
 * 刻意不写「请主动联系用户」这种指令——那会变成又一个客服话术。这里只交代事实：
 * 几点了、今天说过几次、memory 在哪，剩下的让她自己决定。
 */
export function renderProactivePrompt(
  settings: ProactiveSettings,
  now: Date,
  spokenToday: number,
): string {
  const clock = localClock(now)
  const left = Math.max(0, settings.maxPerDay - spokenToday)
  return [
    `[自处时间 · 不是他发的]`,
    `现在是 ${clock}。他可能在忙，也可能在等你。`,
    '',
    '先看一眼 `memory/`：有没有没说完的事、你最近在琢磨什么、有没有想问他却一直没问的。',
    '想找他说话就直接说一句——别说「定时」「提醒」「主动问候」这类字眼，也别用客服腔。',
    `今天你已经主动找过他 ${spokenToday} 次，还剩 ${left} 次；他上次要是没回，就别追着说第二遍。`,
    `不想说，就只回一句：${settings.silentMarker}`,
    '',
    '这一句会直接送到他的手机和悬浮球上，所以先想清楚值不值得打扰他。',
  ].join('\n')
}
