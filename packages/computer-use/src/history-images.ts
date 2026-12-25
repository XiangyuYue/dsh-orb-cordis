/**
 * Fold stale Computer Use screenshots out of future model requests through the
 * official `image/offload` session message-projection channel.
 *
 * DSH 0.3.0-rc.1 rules established from kernel sources:
 * - `agent/request` only tunes `LlmCallConfig` (provider/model/controls), never `messages`.
 * - `llm/stream` waterfall passes a closed-over `options` into `adapterStream`; `next`
 *   takes zero arguments, so outbound loop-built `messages` cannot be replaced there.
 * - Custom `session.append` events cannot carry `ignorable: true`, and persistence
 *   refuses to restore unknown non-ignorable event types. So we never invent one.
 * - The built-in `image/offload` message projection (registered globally by
 *   `dsh-base`'s `image-offload` plugin) rewrites only `deriveMessages()` snapshots
 *   to `{ ...block, offloaded: true }` on derived copies, leaving original durable
 *   `tool/result` / `user/message` events (and therefore user-visible transcripts)
 *   unchanged. Adapters (`pi-ai`, `deepseek`) skip `offloaded` attachments when
 *   reading/encoding request images and substitute `offloadedImageText` via
 *   `projectOffloadedImages` before serializing wire messages.
 *
 * @module @dsh-orb/computer-use/history-images
 */

import type { Context } from '@deepseek-ai/cordis'
import { isRestrictedOrbPreset } from './tool-allowlist.ts'
import { presetOf } from './screen-owner.ts'

/** Text that replaces an omitted stale screenshot in derived model history. */
export const HISTORY_IMAGE_PLACEHOLDER = '[更早截图已省略，请以最新截图为准]' as const

/** Default number of most recent retained tool screenshots kept visible to the model. */
export const DEFAULT_KEEP_LAST_TOOL_IMAGES = 2

/** One target entry of the official `image/offload` event payload. */
export interface ToolImageOffloadTarget {
  /** Current surface event sequence number (`user/message` or `tool/result`). */
  readonly seq: number
  /** Strictly increasing zero-based indexes among ALL `image` blocks in that message (including already-offloaded ones). */
  readonly imageIndexes: number[]
}

interface MessageLike {
  readonly role?: unknown
  readonly content?: unknown
  readonly source?: unknown
  readonly [key: string]: unknown
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function normalizeKeepLast(keepLast: number | undefined): number {
  if (keepLast === undefined) return DEFAULT_KEEP_LAST_TOOL_IMAGES
  if (!Number.isFinite(keepLast)) return DEFAULT_KEEP_LAST_TOOL_IMAGES
  return Math.max(0, Math.floor(keepLast))
}

/**
 * Whether image blocks of this message are eligible for stale-screenshot folding.
 * User-uploaded images (`source.kind === "user"`, or non-computer-use user messages)
 * are NEVER eligible.
 */
function isFoldableToolImageMessage(message: unknown): message is MessageLike {
  if (!isRecord(message)) return false
  const source = isRecord(message.source) ? message.source : undefined
  const kind = source?.kind
  if (kind === 'user') return false
  if (message.role === 'user') return kind === 'computer-use'
  if (message.role === 'tool' || kind === 'tool') return true
  return false
}

/**
 * Immutably replace stale tool screenshot `image` blocks with a short text placeholder.
 *
 * Definition of `keepLast` (default 2): across eligible tool/computer-use messages in
 * chronological order, count individual still-present `type === "image"` blocks;
 * keep the LAST `keepLast` of them as images and replace all earlier ones with
 * `{ type: "text", text: HISTORY_IMAGE_PLACEHOLDER }`. Images in user messages
 * (`source.kind === "user"`) and non-image blocks are never counted and never changed.
 *
 * Returns the exact input `messages` reference when nothing needs folding. Otherwise
 * returns a shallow-copied array sharing every unchanged message reference and
 * shallow-copying only modified messages and their `content` arrays. Never mutates
 * any input message or content array.
 */
export function foldStaleToolImages<T>(messages: readonly T[], keepLast = DEFAULT_KEEP_LAST_TOOL_IMAGES): readonly T[] {
  const limit = normalizeKeepLast(keepLast)
  const occurrences: Array<{ messageIndex: number; blockIndex: number }> = []
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]
    if (!isFoldableToolImageMessage(message) || !Array.isArray(message.content)) continue
    for (let j = 0; j < message.content.length; j++) {
      const block: unknown = message.content[j]
      if (isRecord(block) && block.type === 'image') occurrences.push({ messageIndex: i, blockIndex: j })
    }
  }
  if (occurrences.length <= limit) return messages

  const foldCount = occurrences.length - limit
  const foldByMessage = new Map<number, Set<number>>()
  for (let k = 0; k < foldCount; k++) {
    const entry = occurrences[k]
    if (entry === undefined) continue
    let set = foldByMessage.get(entry.messageIndex)
    if (set === undefined) {
      set = new Set()
      foldByMessage.set(entry.messageIndex, set)
    }
    set.add(entry.blockIndex)
  }

  return messages.map((message, messageIndex) => {
    const indexes = foldByMessage.get(messageIndex)
    if (indexes === undefined) return message
    const msg = message as MessageLike
    const content = msg.content as readonly unknown[]
    const nextContent = content.map((block, blockIndex) =>
      indexes.has(blockIndex) ? { type: 'text', text: HISTORY_IMAGE_PLACEHOLDER } : block,
    )
    return { ...msg, content: nextContent } as T
  })
}

/** Structural view of one session event used for target selection. */
export interface SessionEventLike {
  readonly type: string
  readonly seq: number
  readonly data?: unknown
}

/** Input to pure session target selection. */
export interface StaleToolImageSelectionInput {
  readonly events: readonly SessionEventLike[]
  /** Current model-visible surface node sequences (`session.surface.nodes`). */
  readonly surfaceSeqs: readonly number[]
  /** Session projection of one event (applies already-committed `image/offload` marks). */
  readonly deriveMessage: (event: SessionEventLike) => unknown
}

/**
 * Compute official `image/offload` targets that omit all but the last `keepLast`
 * still-retained tool screenshot occurrences on the current surface.
 *
 * Index contract matches official `imageOffloadProjection`: `imageIndexes` counts
 * every `image` block in the message (including ones already marked `offloaded`),
 * while only `block.offloaded !== true` occurrences are candidates for omission.
 * Only current surface `user/message` (computer-use source only) and `tool/result`
 * nodes are eligible; user uploads are never targeted.
 */
export function collectStaleToolImageTargets(
  input: StaleToolImageSelectionInput,
  keepLast = DEFAULT_KEEP_LAST_TOOL_IMAGES,
): ToolImageOffloadTarget[] {
  const limit = normalizeKeepLast(keepLast)
  const nodes = new Set(input.surfaceSeqs)
  const ordered = input.events
    .filter(event => Number.isSafeInteger(event.seq) && nodes.has(event.seq))
    .slice()
    .sort((a, b) => a.seq - b.seq)

  const retained: Array<{ seq: number; imageIndex: number }> = []
  for (const event of ordered) {
    const data = isRecord(event.data) ? event.data : undefined
    if (event.type === 'user/message') {
      const src = data !== undefined && isRecord(data.source) ? data.source : undefined
      if (src?.kind !== 'computer-use') continue
    } else if (event.type === 'tool/result') {
      const rawMsg = data !== undefined && isRecord(data.message) ? data.message : undefined
      const src = rawMsg !== undefined && isRecord(rawMsg.source) ? rawMsg.source : undefined
      if (src?.kind === 'user') continue
    } else {
      continue
    }

    const derived = input.deriveMessage(event)
    if (!isRecord(derived) || !Array.isArray(derived.content)) continue
    let imageIndex = 0
    for (const block of derived.content) {
      if (isRecord(block) && block.type === 'image') {
        if (block.offloaded !== true) retained.push({ seq: event.seq, imageIndex })
        imageIndex++
      }
    }
  }

  const foldCount = Math.max(0, retained.length - limit)
  const bySeq = new Map<number, number[]>()
  for (let i = 0; i < foldCount; i++) {
    const item = retained[i]
    if (item === undefined) continue
    let list = bySeq.get(item.seq)
    if (list === undefined) {
      list = []
      bySeq.set(item.seq, list)
    }
    list.push(item.imageIndex)
  }
  const targets: ToolImageOffloadTarget[] = []
  for (const [seq, imageIndexes] of bySeq) {
    if (imageIndexes.length > 0) targets.push({ seq, imageIndexes })
  }
  return targets
}

function isCanonicalIndex(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0)
}

function deepFreezeValue<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreezeValue((value as Record<string, unknown>)[key])
    }
  }
  return value
}

/**
 * Spec-compatible fallback interpreter for the built-in `image/offload` event, used
 * only when the composition did not already mount `dsh-base`'s `image-offload` plugin.
 * Mirrors official `imageOffloadProjection`: validates atomically, preserves message
 * identity (`id` and unchanged fields), and marks selected images `offloaded: true`.
 */
export const fallbackImageOffloadProjection = {
  type: 'image/offload',
  project(
    event: { type: string; data: unknown },
    context: {
      nodes: readonly number[]
      events: readonly unknown[]
      baseSeq: number
      messages: ReadonlyMap<number, unknown>
    },
  ): ReadonlyMap<number, unknown> {
    const data = event.data
    if (!isRecord(data) || Object.keys(data).length !== 1 || !Array.isArray(data.targets) || data.targets.length === 0) {
      throw new Error('image/offload: data must contain a nonempty targets array')
    }
    const result = new Map<number, unknown>()
    const nodes = new Set(context.nodes)
    for (const rawTarget of data.targets) {
      if (!isRecord(rawTarget) || Object.keys(rawTarget).length !== 2 || !isCanonicalIndex(rawTarget.seq) || !Array.isArray(rawTarget.imageIndexes) || rawTarget.imageIndexes.length === 0) {
        throw new Error('image/offload: each target must contain a seq and nonempty imageIndexes')
      }
      const seq = rawTarget.seq
      if (result.has(seq)) throw new Error(`image/offload: duplicate target seq ${seq}`)
      if (!nodes.has(seq)) throw new Error(`image/offload: target seq ${seq} is not a current surface node`)
      const rawSource = context.events[seq - context.baseSeq]
      const sourceType = isRecord(rawSource) ? rawSource.type : undefined
      if (sourceType !== 'user/message' && sourceType !== 'tool/result') {
        throw new Error(`image/offload: target seq ${seq} must be user/message or tool/result`)
      }
      let previous = -1
      for (const index of rawTarget.imageIndexes) {
        if (!isCanonicalIndex(index) || index <= previous) {
          throw new Error('image/offload: imageIndexes must be strictly increasing non-negative safe integers')
        }
        previous = index
      }

      const projectedPrev = context.messages.get(seq)
      const fallbackMessage = sourceType === 'user/message'
        ? (isRecord(rawSource) ? rawSource.data : undefined)
        : (isRecord(rawSource) && isRecord(rawSource.data) ? rawSource.data.message : undefined)
      const message = projectedPrev !== undefined ? projectedPrev : fallbackMessage
      if (!isRecord(message) || !Array.isArray(message.content)) throw new Error(`image/offload: missing message at seq ${seq}`)

      const indexes: number[] = rawTarget.imageIndexes
      let imageIndex = 0
      let selected = 0
      let changed = false
      const nextContent = message.content.map((block: unknown) => {
        if (!isRecord(block) || block.type !== 'image') return block
        const current = imageIndex
        imageIndex++
        if (current === indexes[selected]) {
          if (block.offloaded === true) throw new Error(`image/offload: image index ${current} is already offloaded`)
          selected++
          changed = true
          return { ...block, offloaded: true }
        }
        return block
      })
      if (selected !== indexes.length) throw new Error(`image/offload: image index ${String(indexes[selected])} does not exist`)
      result.set(seq, deepFreezeValue({ ...message, content: changed ? nextContent : message.content }))
    }
    return result
  },
}

/** Minimal structural view of `ctx.sessions` (`SessionStore`). */
interface SessionStoreLike {
  readonly messageProjections?: readonly { readonly type: string }[]
  registerMessageProjection?(projection: unknown): unknown
}

interface SessionLike {
  readonly surface?: { readonly nodes?: readonly number[] }
  readEvents?(fromSeq?: number, toSeqExclusive?: number): Promise<readonly SessionEventLike[]>
  snapshotEvents?(fromSeq?: number, toSeqExclusive?: number): readonly SessionEventLike[]
  deriveEventMessage?(event: SessionEventLike): unknown
  append?: (type: string, data: unknown) => unknown
}

function ensureOffloadProjection(store: SessionStoreLike): boolean {
  const registered = Array.isArray(store.messageProjections)
    ? store.messageProjections.some(item => item !== undefined && item.type === 'image/offload')
    : false
  if (registered) return true
  if (typeof store.registerMessageProjection !== 'function') return false
  try {
    store.registerMessageProjection(fallbackImageOffloadProjection)
    return true
  } catch {
    return Array.isArray(store.messageProjections)
      && store.messageProjections.some(item => item !== undefined && item.type === 'image/offload')
  }
}

/** Fold one session's stale tool images once; returns number of image occurrences newly omitted. */
export async function foldSessionStaleToolImages(
  session: SessionLike,
  keepLast = DEFAULT_KEEP_LAST_TOOL_IMAGES,
  signal?: AbortSignal,
): Promise<number> {
  if (typeof session.deriveEventMessage !== 'function' || typeof session.append !== 'function') return 0
  if (!Array.isArray(session.surface?.nodes)) return 0
  const limit = normalizeKeepLast(keepLast)

  let events: readonly SessionEventLike[]
  if (typeof session.readEvents === 'function') events = await session.readEvents(0)
  else if (typeof session.snapshotEvents === 'function') events = session.snapshotEvents(0)
  else return 0
  if (signal?.aborted) return 0

  const nodes = session.surface.nodes
  const targets = collectStaleToolImageTargets({
    events,
    surfaceSeqs: nodes,
    deriveMessage: event => session.deriveEventMessage!(event),
  }, limit)
  if (targets.length === 0 || signal?.aborted) return 0

  // Official Session.append validates atomically via the registered imageOffloadProjection
  // before mutating the log (throws if any seq left the surface or index is stale).
  ;(session.append as (type: string, data: { targets: ToolImageOffloadTarget[] }) => unknown)('image/offload', { targets })
  return targets.reduce((sum, target) => sum + target.imageIndexes.length, 0)
}

export interface InstallHistoryImageFoldingOptions {
  /** How many of the newest retained tool screenshots to keep visible (default 2). */
  readonly keepLast?: number
}

type PreStepHandler = (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>

/**
 * Wire official `image/offload` message-projection folding for Computer Use / restricted
 * orb agents (`isRestrictedOrbPreset(presetOf(agent))`) only. Main-window chats with other
 * presets are untouched. Runs at `agent/pre-step` (outside session append publication,
 * before `session.deriveMessages()` builds the LLM request). Never mutates session
 * prototypes, private fields, or persisted `tool/result` / user messages.
 */
export function installHistoryImageFolding(
  ctx: Context,
  options: InstallHistoryImageFoldingOptions = {},
): void {
  const keepLast = normalizeKeepLast(options.keepLast)
  let wired = false

  const wire = (store: SessionStoreLike | undefined, hostCtx: Context): void => {
    if (wired || store === undefined || store === null) return
    if (!ensureOffloadProjection(store)) {
      console.error('computer-use: history image folding skipped (image/offload projection unavailable)')
      return
    }
    wired = true
    const handler: PreStepHandler = async (payload, next) => {
      const decision = await next()
      try {
        const p = isRecord(payload) ? payload : undefined
        const agent = p?.agent
        if (agent === undefined || !isRestrictedOrbPreset(presetOf(agent))) return decision
        const signal = p?.signal instanceof AbortSignal ? p.signal : undefined
        if (signal?.aborted) return decision
        const session = (agent as { session?: SessionLike }).session
        if (session === undefined) return decision
        await foldSessionStaleToolImages(session, keepLast, signal)
      } catch (error: unknown) {
        console.error(`computer-use: history image folding skipped one step: ${error instanceof Error ? error.message : String(error)}`)
      }
      return decision
    }
    hostCtx.on('agent/pre-step', handler as never)
    console.error(`computer-use: history image folding active (keepLast=${String(keepLast)})`)
  }

  try {
    const immediate = typeof ctx.get === 'function'
      ? (ctx.get('sessions') as SessionStoreLike | undefined)
      : undefined
    if (immediate !== undefined && immediate !== null) {
      wire(immediate, ctx)
      return
    }
    if (typeof (ctx as { inject?: unknown }).inject === 'function') {
      ;(ctx as unknown as { inject: (deps: string[], cb: (c: Context) => void) => unknown })
        .inject(['sessions'], (sctx: Context) => {
          const store = typeof sctx.get === 'function' ? (sctx.get('sessions') as SessionStoreLike | undefined) : undefined
          wire(store, sctx)
        })
    }
  } catch (error: unknown) {
    console.error(`computer-use: history image folding failed to install: ${error instanceof Error ? error.message : String(error)}`)
  }
}
