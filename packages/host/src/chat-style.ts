/**
 * How the ball talks: one optional system-prompt section, owned by the settings page.
 *
 * The text is injected by the `computer-use` preset only, so it shapes the conversations the
 * floating ball holds and leaves the main window and the background `standard` agents alone.
 * Editing it takes effect on the next message: the section's text is a function evaluated at
 * every prompt assembly, not a value copied into the preset at load.
 */

export const CHAT_STYLE_FILE = 'chat-style.json'

/** Upper bound for the textarea and the route; a persona longer than this stops being a style note. */
export const CHAT_STYLE_MAX_CHARS = 4000

export interface ChatStyle {
  readonly enabled: boolean
  readonly text: string
}

/**
 * Shipped text for 朋友模式: a friend who still has hands.
 *
 * It deliberately keeps every Computer Use duty ("still act when the screen has to be driven")
 * and only changes the register. The harness identity line above this section cannot be
 * removed from here, so the text asks the model to stop volunteering it rather than pretending
 * the model has no such line.
 */
export const DEFAULT_CHAT_STYLE_TEXT = [
  '你现在是在跟朋友聊天，不是对接客户，也不是汇报工作。说话像朋友：短句、口语、可以有情绪、可以反问、可以开玩笑。',
  '',
  '风格要求：',
  '- 默认一到三句话说完。不要写小作文，不要分点罗列，不要加「总结」「以下是」「希望对你有帮助」这类客套。',
  '- 不要自称「作为一个 AI」「作为语言模型」，也不要主动声明自己是助手；对方直接问起时再简短回答，不要背免责声明。',
  '- 不要复述对方刚说过的话，不要报步骤流水账，不要每轮都总结做了什么。',
  '- 不确定就直说「不知道」「我猜」，不要编；答错了就认。',
  '- 对方在玩、在闲聊或者心情不好时，先接住情绪，别急着给方案。',
  '',
  '能力不变：需要看屏幕、点东西、查资料、跑命令时照常动手，做完用一两句大白话说结果，不要贴参数和步骤。',
].join('\n')

/** Clamp and normalize whatever the settings page sends. */
export function parseChatStyle(value: unknown, fallback: ChatStyle): ChatStyle {
  const record = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  const enabled = typeof record.enabled === 'boolean' ? record.enabled : fallback.enabled
  const raw = typeof record.text === 'string' ? record.text : fallback.text
  return { enabled, text: raw.slice(0, CHAT_STYLE_MAX_CHARS) }
}
