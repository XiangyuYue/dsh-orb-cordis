/**
 * Pure chat-state decisions and snapshot merges for Index.ets.
 * Deliberately free of ArkUI / @kit / .ets imports so Node tests can exercise the exact
 * production functions via typescript.transpileModule.
 */

export const SENDING_TIMEOUT_MS: number = 30000
export const DRAFT_ECHO_WINDOW_MS: number = 200
export const IMPORTANT_NOTICE_KEEP_MS: number = 8000
export const DRAFT_SESSION_KEEP_MS: number = 15000
export const MAX_DROPPED_CLIENTS: number = 50

export interface ChatBlockLike {
  key: string
  kind: string
  text: string
  localState?: string
  localAt?: number
}

export interface MergeOutboxLike {
  key: string
  clientId: string
  sessionId: string
  text: string
  createdAt: number
  localState: string
}

export type BlockDropKind = 'housekeeping-remove' | 'restore-draft' | 'keep-failed-bubble'

export interface BlockDropInput {
  key: string
  localKey: string
  clientId: string
  hasRecord: boolean
  recordText: string
  recordTrayCount: number
  blockFound: boolean
  blockKind: string
  /** Empty string means no localState (a durable/non-local block). */
  blockLocalState: string
  blockVisibleText: string
  draft: string
}

export interface BlockDropAction {
  kind: BlockDropKind
  removeExactKeyOnly: boolean
  removeLocalBubble: boolean
  keepFailedBubble: boolean
  restoreText: string
  restoreTray: boolean
  notice: string
  markClientDropped: boolean
  importantNotice: boolean
}

/**
 * Only locally tracked pending user sends count as failed sends. Assistant/reasoning temporary
 * blocks and unknown keys are pure housekeeping: remove exact key only, never touch draft/notice.
 */
export function decideBlockDropAction(input: BlockDropInput): BlockDropAction {
  const localOptimisticUser = input.blockFound && input.blockKind === 'user' && input.blockLocalState !== ''
  if (!input.hasRecord && !localOptimisticUser) {
    const housekeeping: BlockDropAction = {
      kind: 'housekeeping-remove',
      removeExactKeyOnly: true,
      removeLocalBubble: false,
      keepFailedBubble: false,
      restoreText: '',
      restoreTray: false,
      notice: '',
      markClientDropped: false,
      importantNotice: false
    }
    return housekeeping
  }
  const recordNonBlank = input.hasRecord && input.recordText.trim() !== ''
  const restoreText = recordNonBlank ? input.recordText : input.blockVisibleText
  const draftEmpty = input.draft.trim() === ''
  if (draftEmpty && restoreText !== '') {
    const restore: BlockDropAction = {
      kind: 'restore-draft',
      removeExactKeyOnly: false,
      removeLocalBubble: true,
      keepFailedBubble: false,
      restoreText: restoreText,
      restoreTray: input.hasRecord && input.recordTrayCount > 0,
      notice: '上一条消息未发出，文字已退回输入框',
      markClientDropped: true,
      importantNotice: true
    }
    return restore
  }
  const notice = draftEmpty
    ? '上一条消息未发出，点按失败气泡可重试'
    : '上一条消息未发出，已标为可点按重试；你当前草稿未改动'
  const keep: BlockDropAction = {
    kind: 'keep-failed-bubble',
    removeExactKeyOnly: false,
    removeLocalBubble: false,
    keepFailedBubble: true,
    restoreText: '',
    restoreTray: false,
    notice: notice,
    markClientDropped: true,
    importantNotice: true
  }
  return keep
}

/** Ignore TextArea one-way binding echoes right after code rewrote the draft. */
export function shouldIgnoreDraftEcho(
  value: string,
  currentDraft: string,
  prevProgrammatic: string,
  msSinceProgrammatic: number,
  windowMs: number = DRAFT_ECHO_WINDOW_MS
): boolean {
  if (value === currentDraft) return true
  if (msSinceProgrammatic >= 0 && msSinceProgrammatic < windowMs && value === prevProgrammatic) return true
  return false
}

export function shouldPreserveRecentDraft(
  currentDraft: string,
  loadedDraft: string,
  msSinceDraftActivity: number,
  windowMs: number = DRAFT_SESSION_KEEP_MS
): boolean {
  if (loadedDraft.trim() !== '') return false
  if (currentDraft.trim() === '') return false
  return msSinceDraftActivity >= 0 && msSinceDraftActivity < windowMs
}

export function shouldClearNoticeOnHello(
  notice: string,
  lastImportantNoticeAt: number,
  now: number,
  windowMs: number = IMPORTANT_NOTICE_KEEP_MS
): boolean {
  if (notice === '') return true
  if (notice.startsWith('正在同步')) return true
  return now - lastImportantNoticeAt >= windowMs
}

export function formatFailureNotice(detail: string): string {
  const trimmed = detail.trim()
  if (trimmed === '') return '消息未发出，点按失败气泡可重试'
  if (trimmed.includes('未发出') || trimmed.includes('未成功') || trimmed.includes('失败') || trimmed.includes('不能')) {
    return trimmed
  }
  return '消息未发出：' + trimmed
}

/** 'danger' -> DANGER, 'warning' -> amber, 'info' -> textSecondary(). */
export function noticeTone(notice: string): string {
  if (notice === '') return 'info'
  if (notice.includes('未成功') || notice.includes('发送失败') || notice.includes('失败') ||
    notice.includes('错误') || notice.includes('无法') || notice.includes('异常')) {
    return 'danger'
  }
  if (notice.includes('未发出') || notice.includes('不能')) return 'warning'
  return 'info'
}

/** Local user bubbles still in flight and therefore never safe to drop on session/hello churn. */
export function collectInflightBlocks<T extends ChatBlockLike>(messages: T[]): T[] {
  const out: T[] = []
  for (const item of messages) {
    if (item.kind !== 'user') continue
    if (item.localState === 'sending' || item.localState === 'accepted' || item.localState === 'queued') {
      out.push(item)
    }
  }
  return out
}

/** Append inflight bubbles missing from base by exact key. */
export function mergeInflightIntoBase<T extends ChatBlockLike>(base: T[], inflight: T[]): T[] {
  const merged: T[] = base.slice()
  const seen: Set<string> = new Set()
  for (const item of merged) seen.add(item.key)
  for (const item of inflight) {
    if (seen.has(item.key)) continue
    seen.add(item.key)
    merged.push(item)
  }
  return merged
}

export interface DisconnectPlan {
  hadSending: boolean
  failedOutboxClientIds: string[]
  failedBubbleKeys: string[]
}

/** Mark unacknowledged sending items failed (manual retry only, never auto-resent). */
export function planDisconnectConvergence<O extends MergeOutboxLike, T extends ChatBlockLike>(
  outbox: O[],
  messages: T[]
): DisconnectPlan {
  const ids: string[] = []
  const keys: string[] = []
  for (const item of outbox) {
    if (item.localState === 'sending') {
      ids.push(item.clientId)
      keys.push(item.key)
    }
  }
  for (const item of messages) {
    if (item.localState === 'sending' && !keys.includes(item.key)) {
      keys.push(item.key)
    }
  }
  const plan: DisconnectPlan = {
    hadSending: ids.length > 0 || keys.length > 0,
    failedOutboxClientIds: ids,
    failedBubbleKeys: keys
  }
  return plan
}

export interface MergeSnapshotHooks<T extends ChatBlockLike, O extends MergeOutboxLike> {
  copyServer: (item: T) => T
  copyWithState: (item: T, state: string, at: number) => T
  fromOutbox: (item: O) => T
  hasOutboxKey: (key: string) => boolean
  wasKnownBeforeSend: (localKey: string, serverKey: string) => boolean
  matchesOutgoing: (local: T, serverText: string) => boolean
  onMatched: (local: T, matchKey: string) => void
  onTimeout: (local: T) => void
}

export interface MergeSnapshotResult<T extends ChatBlockLike> {
  blocks: T[]
  timedOutCount: number
}

/**
 * Snapshot merge: server blocks win by key; queued/failed bubbles are never matched against
 * history; only sending/accepted bubbles may be confirmed by a NEW server user key. Unmatched
 * sending bubbles are kept until SENDING_TIMEOUT_MS (30s), then become failed and retryable.
 */
export function mergeSnapshotBlocks<T extends ChatBlockLike, O extends MergeOutboxLike>(
  server: T[],
  base: T[],
  outbox: O[],
  sessionId: string,
  now: number,
  timeoutMs: number,
  hooks: MergeSnapshotHooks<T, O>
): MergeSnapshotResult<T> {
  const serverBlocks: T[] = []
  for (const item of server) serverBlocks.push(hooks.copyServer(item))
  const localOptimistic: T[] = []
  const seen: Set<string> = new Set()
  for (const item of base) {
    if (item.localState === undefined || seen.has(item.key)) continue
    seen.add(item.key)
    if (item.localState === 'queued' && !hooks.hasOutboxKey(item.key)) continue
    localOptimistic.push(item)
  }
  for (const item of outbox) {
    if (item.sessionId !== '' && item.sessionId !== sessionId) continue
    if (seen.has(item.key)) continue
    seen.add(item.key)
    localOptimistic.push(hooks.fromOutbox(item))
  }
  const kept: T[] = []
  const used: Set<string> = new Set()
  let timedOutCount = 0
  for (const local of localOptimistic) {
    if (local.localState !== 'sending' && local.localState !== 'accepted') {
      kept.push(local)
      continue
    }
    let matchKey = ''
    for (const candidate of serverBlocks) {
      if (candidate.kind !== 'user' || used.has(candidate.key)) continue
      if (hooks.wasKnownBeforeSend(local.key, candidate.key)) continue
      if (hooks.matchesOutgoing(local, candidate.text)) {
        matchKey = candidate.key
        break
      }
    }
    if (matchKey !== '') {
      used.add(matchKey)
      hooks.onMatched(local, matchKey)
      continue
    }
    let next = local
    if (local.localState === 'sending' && local.localAt !== undefined && now - local.localAt > timeoutMs) {
      next = hooks.copyWithState(local, 'failed', local.localAt)
      timedOutCount += 1
      hooks.onTimeout(local)
    }
    kept.push(next)
  }
  const result: MergeSnapshotResult<T> = {
    blocks: serverBlocks.concat(kept),
    timedOutCount: timedOutCount
  }
  return result
}