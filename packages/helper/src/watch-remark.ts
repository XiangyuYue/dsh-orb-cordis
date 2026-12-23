/** Watch-along remarks: the host's short live lines are shown beside the collapsed ball. */

export interface WatchRemark {
  readonly text: string
  /** When the helper received the line (Date.now()). */
  readonly at: number
}

export interface RemarkRect { readonly x: number; readonly y: number; readonly width: number; readonly height: number }

/** Host lines are already short; this is only a defensive cap against oversized frames. */
export const WATCH_REMARK_MAX_TEXT = 200
/** A reloaded ball page replays the last line only while it still feels current. */
export const WATCH_REMARK_REPLAY_MS = 15_000
/** The bubble stays for 8.5 seconds unless the pointer is resting on it. */
export const WATCH_REMARK_VISIBLE_MS = 8_500
/** A separate transparent window: the collapsed 96x96 ball window cannot fit a 240px bubble. */
export const WATCH_REMARK_WINDOW = { width: 272, height: 120 } as const
/** Gap between the remark window edge and the ball window edge. */
export const WATCH_REMARK_GAP = 4

/** Accept only a non-empty string and cap it by code points so emoji are never split. */
export function readWatchRemarkText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  return Array.from(trimmed).slice(0, WATCH_REMARK_MAX_TEXT).join('')
}

export function recentWatchRemark(remark: WatchRemark | undefined, now: number, ttl = WATCH_REMARK_REPLAY_MS): WatchRemark | undefined {
  if (remark === undefined) return undefined
  const age = now - remark.at
  return age >= 0 && age < ttl ? remark : undefined
}

/** Place the remark window above the ball, below it when the screen top is too close, and keep it on the work area. */
export function watchRemarkWindowBounds(ball: RemarkRect, workArea: RemarkRect): RemarkRect {
  const { width, height } = WATCH_REMARK_WINDOW
  const centered = ball.x + ball.width / 2 - width / 2
  const x = Math.max(workArea.x, Math.min(centered, workArea.x + workArea.width - width))
  const above = ball.y - WATCH_REMARK_GAP - height
  const below = ball.y + ball.height + WATCH_REMARK_GAP
  const maxY = workArea.y + workArea.height - height
  const preferred = above >= workArea.y ? above : below
  const y = Math.max(workArea.y, Math.min(preferred, maxY))
  return { x: Math.round(x), y: Math.round(y), width, height }
}
