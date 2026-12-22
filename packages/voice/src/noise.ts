/**
 * 最终转写噪声过滤：在产生用户回合、语音插话或日记之前统一收口。
 *
 * 目的：环境里的键盘声、咳嗽、手机外放回声被 VAD 录成一小段、云端 ASR 又「听」出
 * 一两个字时，不能把它当成新的指令。真正的停止词、退下口令、唤醒/插话关键词
 * 永远走快速通道，不受最短时长和能量门槛影响。
 */

import { isBackchannel, isDismiss, isExplicitStop, isInterject, normalizeUtterance } from './dismiss.ts'

/** 最短有效语音时长的出厂值（毫秒）。原实现硬编码 250ms，对微声响过于宽松。 */
export const DEFAULT_MIN_SPEECH_MS = 500
/** 原始 PCM RMS 的出厂下限（约 -42 dBFS）。 */
export const DEFAULT_MIN_SPEECH_RMS = 0.008
/** 无播报态直接插话所需的最少有效字符数（去掉语气词与标点后）。 */
export const MIN_INSTRUCTION_CHARS = 3

/**
 * 单独的纯语气/填充词。整句只由这些词（可重复）组成时按噪声丢弃。
 * 注意「好的」「嗯」「对」等既有 backchannel 先由 isBackchannel 识别，仍交给宿主走
 * 原有附和逻辑（不打断播报），这里不抢它的路。
 * 「算了」表达真实意图（算了/不弄了），不是语气词，已从本表移除并列入短指令保护。
 */
const FILLER_WORDS = [
  '嗯哼', '哎呀', '哎哟', '嗯嗯', '啊啊', '哦哦', '噢噢', '呃呃',
  '那个', '这个', '然后', '就是', '好吧', '行吧',
  '嗯', '啊', '哦', '噢', '呃', '额', '唉', '哎', '诶', '欸', '唔', '喔', '呀', '哈', '嘿', '喂', '嘛', '呐', '呢', '吧', '吗', '哇', '哟', '了', '的',
]

/** 句首/句尾可以剥掉的语气词（只剥这些，避免把「了解」的「了」当语气词）。 */
const LEADING_FILLERS = [
  '嗯哼', '哎呀', '哎哟', '嗯嗯', '啊啊', '哦哦', '噢噢', '呃呃',
  '那个', '这个', '然后', '就是', '嗯', '啊', '哦', '噢', '呃', '额', '唉', '哎', '诶', '欸', '唔', '喔', '呀', '哈', '嘿', '喂',
]

/**
 * 受保护的短指令显式清单：常见两字/三字真实指令不因「无播报态直接插话」的字符下限、
 * 也不因环境微噪的时长/能量门槛被误杀。它与动作前缀、情绪搭配规则共同组成唯一保护判定。
 */
const SHORT_INSTRUCTIONS = new Set([
  // 高频两字/三字指令
  '开灯', '关灯', '暂停', '继续', '退出', '关机', '重启', '别放', '往下', '往上',
  '点开', '放大', '缩小', '好了', '重来', '停一下', '静音', '回车', '确定', '取消',
  '返回', '刷新', '保存', '关闭', '打开', '删除', '全选', '复制', '粘贴', '截图',
  '截屏', '锁屏', '播放', '下一首', '上一首', '挂断', '接听', '翻页', '算了',
  // 既有短指令
  '开始', '发送', '确认', '搜索', '前进', '后退', '换行', '全屏',
])

/** 对秘书说的短情绪表达：用户是在倾诉/打招呼，不是环境噪声，必须被接住。 */
const SHORT_EMOTIONS = new Set([
  '好烦', '开心', '好耶', '难过', '想你', '我累了', '心累', '崩溃', '焦虑', '委屈',
  '郁闷', '生气', '无聊', '好累', '饿了',
])

/** 「好 + 常见情绪/感受」的两三字口语（好烦/好困/好难过/好难受…）。 */
const GOOD_EMOTION_RE = /^好(?:烦|累|困|饿|气|疼|痛|热|冷|想|怕|难|懵|慌|急|惨|苦|痒|开心|难过|伤心|高兴|郁闷|委屈|无聊|焦虑|紧张|害怕|恶心|想哭|想睡|难受|舒服|棒|爽|耶|烦死|累死)$/u

/** 常见动作动词首字：2~6 个汉字且以它们开头，视为短指令（开灯/查天气/发过去/转人工）。 */
const ACTION_VERB_PREFIXES = new Set([
  '开', '关', '打', '点', '按', '放', '停', '退', '上', '下', '往', '回', '刷', '保', '复', '粘', '截', '播', '切', '滚', '缩', '删', '选', '换', '调', '查', '找', '读', '写', '发', '转', '静',
])

const SHORT_ACTION_RE = /^[\u4e00-\u9fff]{2,6}$/u

/**
 * 唯一保护判定：noiseReason 与 isSubstantiveInstruction 共用。
 * 只覆盖「短真实意图」本身；纯语气词/附和由调用方先排除，不会被本函数放行。
 */
export function isProtectedShortUtterance(text: string): boolean {
  const clean = normalizeUtterance(text)
  if (!clean) return false
  if (SHORT_INSTRUCTIONS.has(clean) || SHORT_EMOTIONS.has(clean) || GOOD_EMOTION_RE.test(clean)) return true
  return SHORT_ACTION_RE.test(clean) && ACTION_VERB_PREFIXES.has(clean[0] ?? '')
}

const SORTED_FILLERS = [...FILLER_WORDS].sort((left, right) => right.length - left.length)
const SORTED_LEADING = [...LEADING_FILLERS].sort((left, right) => right.length - left.length)

export type UtteranceNoiseReason = 'empty' | 'filler' | 'short' | 'weak'

export interface UtteranceNoiseOptions {
  /** 这一段里声学关键词（唤醒词/插话词）命中过。 */
  readonly keyword?: boolean
  readonly wakeWords?: readonly string[]
  readonly interjectKeyword?: string
  readonly dismissPhrases?: readonly string[]
  /** 原始 VAD 语音段的时长（毫秒，不含 pre-roll/补头）。 */
  readonly speechMs?: number
  /** 原始 VAD 语音段的 RMS（0–1）。 */
  readonly speechRms?: number
  readonly minSpeechMs?: number
  readonly minSpeechRms?: number
  /**
   * 文本来自已唤醒/command 路径，或是剥掉唤醒前缀后的剩余部分。
   * 只跳过针对环境微噪的 speechMs/minSpeechRms 声学门槛；empty、纯语气词、附和与
   * 无意义单字仍要过滤（不会像 keyword 那样整段豁免，例如「阿岚啊」剥出「啊」仍被拒）。
   */
  readonly fromWake?: boolean
}

/** 去掉标点/空白后，整句是否只是语气词的重复。 */
export function isPureFiller(text: string): boolean {
  let rest = normalizeUtterance(text)
  if (!rest) return false
  while (rest.length > 0) {
    const word = SORTED_FILLERS.find((item) => rest.startsWith(item))
    if (word === undefined) return false
    rest = rest.slice(word.length)
  }
  return true
}

/**
 * 无播报态直接插话的「实质指令」门槛：去掉标点、空白与句首语气词后至少 3 个字符，
 * 或命中常见双字短指令。纯附和/纯语气词永远不算指令。
 */
export function isSubstantiveInstruction(text: string): boolean {
  const raw = text.trim()
  const clean = normalizeUtterance(raw)
  if (!clean) return false
  if (isBackchannel(raw)) return false
  if (isPureFiller(raw)) return false
  if (isProtectedShortUtterance(clean)) return true
  let rest = clean
  let changed = true
  while (changed && rest.length > 0) {
    changed = false
    for (const word of SORTED_LEADING) {
      if (rest.startsWith(word) && rest.length > word.length) {
        rest = rest.slice(word.length)
        changed = true
        break
      }
    }
  }
  if (rest.length === 0) return false
  if (isProtectedShortUtterance(rest)) return true
  return rest.length >= MIN_INSTRUCTION_CHARS
}

/**
 * 返回 undefined 表示可以继续处理；否则是应当丢弃的原因。
 *
 * 顺序：空白/纯标点 → 受保护意图（关键词、停止词、退下、插话词、唤醒词）→ 附和/纯语气词
 * → 受保护短指令/短情绪（豁免环境微噪的时长与能量门槛）→ 过短语音 → 能量过低 → 单字碎片。
 * fromWake 只跳过声学门槛，文本层仍先拒绝纯语气词：剥唤醒前缀后的「啊/哦」仍是 filler。
 */
export function noiseReason(text: string, options: UtteranceNoiseOptions = {}): UtteranceNoiseReason | undefined {
  const raw = text.trim()
  const clean = normalizeUtterance(raw)
  if (!clean) return 'empty'
  if (options.keyword === true) return undefined
  const wakeWords = options.wakeWords ?? []
  if (isExplicitStop(raw, wakeWords)) return undefined
  if (options.dismissPhrases !== undefined && options.dismissPhrases.length > 0 && isDismiss(raw, options.dismissPhrases)) return undefined
  if (options.interjectKeyword !== undefined && options.interjectKeyword.trim() !== '' && isInterject(raw, options.interjectKeyword)) return undefined
  if (wakeWords.some((word) => {
    const normalized = normalizeUtterance(word)
    return normalized.length > 0 && clean.includes(normalized)
  })) return undefined
  if (options.fromWake === true) {
    // 已唤醒后的剩余文本：不再是环境微噪候选，但纯语气词优先于 backchannel
    // （否则「阿岚哦」剥出的「哦」会借既有的「哦/噢」附和通道溜成指令）。
    if (isPureFiller(raw)) return 'filler'
    if (isBackchannel(raw)) return undefined
  } else {
    if (isBackchannel(raw)) return undefined
    if (isPureFiller(raw)) return 'filler'
  }
  if (isProtectedShortUtterance(clean)) return undefined
  if (options.fromWake !== true) {
    const minSpeechMs = options.minSpeechMs ?? DEFAULT_MIN_SPEECH_MS
    if (options.speechMs !== undefined && Number.isFinite(options.speechMs) && options.speechMs < minSpeechMs) return 'short'
    const minSpeechRms = options.minSpeechRms ?? DEFAULT_MIN_SPEECH_RMS
    if (options.speechRms !== undefined && Number.isFinite(options.speechRms) && options.speechRms < minSpeechRms) return 'weak'
  }
  if (clean.length < 2) return 'short'
  return undefined
}
