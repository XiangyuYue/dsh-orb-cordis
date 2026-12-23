import { preferences } from '@kit.ArkData'
import { common } from '@kit.AbilityKit'
import { fileIo } from '@kit.CoreFileKit'
import { util } from '@kit.ArkTS'
import { BlockAttachment, MobileBlock } from './OrbClient'
import { migrateLegacyCloudUrl } from './CloudTls'

/** Stable id survives a cold restart; sending is persisted as failed so it is never auto-resent. */
export interface OutboxItem {
  key: string
  clientId: string
  sessionId: string
  text: string
  createdAt: number
  localState: string
}

export const MAX_DRAFT_CHARS: number = 20000
export const MAX_OUTBOX_ITEMS: number = 50

interface DraftRecord {
  sessionId: string
  draft: string
}

interface SessionFile {
  version: number
  sessionId: string
  updatedAt: number
  messages: MobileBlock[]
}

/**
 * Local transcript cache for cold/in-flight launches. The host stays authoritative. Transcripts
 * use one JSON file per session (tmp -> rename with a recoverable .bak); bounded drafts and the
 * at-most-50 pending prompts live in preferences. Bytes of photos/files never enter this cache.
 */
export class ChatCacheStore {
  private readonly store: preferences.Preferences
  private readonly filesDir: string
  private readonly drafts: Map<string, string> = new Map()

  constructor(context: common.UIAbilityContext) {
    this.store = preferences.getPreferencesSync(context, { name: 'alan_chat_cache' })
    this.filesDir = context.filesDir
    this.loadDrafts()
  }

  private loadDrafts(): void {
    try {
      const raw = this.store.getSync('drafts', '[]') as string
      const records = JSON.parse(raw) as DraftRecord[]
      if (!Array.isArray(records)) return
      for (const record of records) {
        if (typeof record.sessionId === 'string' && typeof record.draft === 'string') {
          this.drafts.set(this.draftKey(record.sessionId), record.draft.substring(0, MAX_DRAFT_CHARS))
        }
      }
    } catch (_) {
      // Damaged preferences must not prevent startup or discard a recoverable transcript.
    }
  }

  private persistDrafts(): void {
    const records: DraftRecord[] = []
    this.drafts.forEach((draft: string, sessionId: string) => {
      records.push({ sessionId: sessionId, draft: draft.substring(0, MAX_DRAFT_CHARS) })
    })
    try {
      this.store.putSync('drafts', JSON.stringify(records))
      this.store.flush().catch(() => {})
    } catch (_) {
      // Storage pressure must never take down the chat page; live input stays in memory.
    }
  }

  private draftKey(sessionId: string): string {
    return sessionId === '' ? '__new__' : sessionId
  }

  loadDraft(sessionId: string): string {
    const hit = this.drafts.get(this.draftKey(sessionId))
    return hit === undefined ? '' : hit.substring(0, MAX_DRAFT_CHARS)
  }

  saveDraft(sessionId: string, draft: string): void {
    const key = this.draftKey(sessionId)
    const bounded = draft.substring(0, MAX_DRAFT_CHARS)
    if (this.drafts.get(key) === bounded) return
    if (bounded === '') this.drafts.delete(key)
    else this.drafts.set(key, bounded)
    this.persistDrafts()
  }

  getLastGoodEndpoint(): string {
    try {
      const raw = (this.store.getSync('lastGoodEndpoint', '') as string).trim()
      const migrated = migrateLegacyCloudUrl(raw)
      if (migrated !== raw) {
        this.store.putSync('lastGoodEndpoint', migrated)
        this.store.flush().catch(() => {})
      }
      return migrated
    } catch (_) {
      return ''
    }
  }

  setLastGoodEndpoint(endpoint: string): void {
    try {
      this.store.putSync('lastGoodEndpoint', migrateLegacyCloudUrl(endpoint))
      this.store.flush().catch(() => {})
    } catch (_) {
      // Best-effort metadata only.
    }
  }

  getLastSessionId(): string {
    try {
      return this.store.getSync('lastSessionId', '') as string
    } catch (_) {
      return ''
    }
  }

  setLastSessionId(sessionId: string): void {
    try {
      this.store.putSync('lastSessionId', sessionId)
      this.store.flush().catch(() => {})
    } catch (_) {
      // Best-effort metadata only.
    }
  }

  /** Legacy entries have no state: they were queued. Interrupted sends restore as retryable. */
  loadOutbox(): OutboxItem[] {
    const items: OutboxItem[] = []
    try {
      const raw = this.store.getSync('outbox', '[]') as string
      const parsed = JSON.parse(raw) as OutboxItem[]
      if (!Array.isArray(parsed)) return items
      for (const item of parsed) {
        if (items.length >= MAX_OUTBOX_ITEMS) break
        if (typeof item.key !== 'string' || item.key === '' || typeof item.text !== 'string' || item.text.trim() === '') continue
        const state = typeof item.localState === 'string' ? item.localState : 'queued'
        const clientId = typeof item.clientId === 'string' && item.clientId !== '' ? item.clientId : item.key
        items.push({
          key: item.key,
          clientId: clientId,
          sessionId: typeof item.sessionId === 'string' ? item.sessionId : '',
          text: item.text,
          createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
          localState: state === 'sending' || state === 'failed' ? 'failed' : 'queued'
        })
      }
    } catch (_) {
      // A corrupt queue is ignored; the user can always send again.
    }
    return items
  }

  /** Persist the crash-safe view: in-flight items become failed, never silently replayable. */
  saveOutbox(items: OutboxItem[]): void {
    const durable: OutboxItem[] = []
    for (const item of items) {
      if (durable.length >= MAX_OUTBOX_ITEMS) break
      durable.push({
        key: item.key,
        clientId: item.clientId,
        sessionId: item.sessionId,
        text: item.text,
        createdAt: item.createdAt,
        localState: item.localState === 'queued' ? 'queued' : 'failed'
      })
    }
    try {
      this.store.putSync('outbox', JSON.stringify(durable))
      this.store.flush().catch(() => {})
    } catch (_) {
      // Best-effort persistence only; the in-memory queue and cached bubble remain.
    }
  }

  private sessionPath(sessionId: string): string {
    let safe = sessionId.replace(/[^A-Za-z0-9_-]/g, '_')
    if (safe === '') safe = 'default'
    if (safe.length > 80) safe = safe.substring(0, 80)
    return `${this.filesDir}/alan-chat-${safe}.json`
  }

  private readSession(path: string): MobileBlock[] | null {
    try {
      if (!fileIo.accessSync(path)) return null
      const raw = fileIo.readTextSync(path)
      const parsed = JSON.parse(raw) as SessionFile
      if (parsed === null || parsed === undefined || !Array.isArray(parsed.messages)) return null
      const messages: MobileBlock[] = []
      for (const item of parsed.messages) {
        if (item === null || item === undefined) continue
        if (typeof item.key !== 'string' || typeof item.text !== 'string') continue
        const kind = typeof item.kind === 'string' ? item.kind : 'assistant'
        const block: MobileBlock = { key: item.key, kind: kind, text: item.text, running: false }
        if (item.response === true) block.response = true
        if (item.interrupted === true) block.interrupted = true
        if (item.localState === 'failed') block.localState = 'failed'
        if (typeof item.localAt === 'number') block.localAt = item.localAt
        const attachments = sanitizeAttachments(item.attachments)
        if (attachments !== undefined) block.attachments = attachments
        messages.push(block)
      }
      return messages.slice(-200)
    } catch (_) {
      return null
    }
  }

  /** Target first, then the previous committed backup if the target is missing or corrupt. */
  loadMessages(sessionId: string): MobileBlock[] {
    const path = this.sessionPath(sessionId)
    const primary = this.readSession(path)
    if (primary !== null) return primary
    const backup = this.readSession(`${path}.bak`)
    return backup === null ? [] : backup
  }

  /** Preallocate nothing and trust no single-call full write: loop until every UTF-8 byte lands. */
  private writeComplete(path: string, content: string): void {
    const bytes: Uint8Array = util.TextEncoder.create('utf-8').encodeInto(content)
    const file = fileIo.openSync(path, fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC)
    try {
      let written = 0
      while (written < bytes.length) {
        const remaining = bytes.length - written
        const start = bytes.byteOffset + written
        const chunk = bytes.buffer.slice(start, start + remaining) as ArrayBuffer
        const count = fileIo.writeSync(file.fd, chunk, { offset: written, length: remaining })
        if (count <= 0) throw new Error('chat cache write made no progress')
        written += count
      }
    } finally {
      fileIo.closeSync(file)
    }
  }

  /** Never unlink the only good transcript. If replacement fails, restore the renamed backup. */
  private replaceWithBackup(tmp: string, path: string, backup: string): void {
    try {
      try { fileIo.unlinkSync(backup) } catch (_) { /* no stale backup */ }
      fileIo.renameSync(tmp, path)
      try { fileIo.unlinkSync(backup) } catch (_) { /* no backup after direct rename */ }
      return
    } catch (_) {
      // Preserve the error below if the existing target cannot be moved aside.
    }
    let hadExisting = false
    try { hadExisting = fileIo.accessSync(path) } catch (_) { hadExisting = false }
    if (hadExisting) {
      // If this fails (permissions/disk), throw without unlinking the original target.
      fileIo.renameSync(path, backup)
    }
    try {
      fileIo.renameSync(tmp, path)
    } catch (error) {
      if (hadExisting) {
        try { fileIo.renameSync(backup, path) } catch (_) { /* backup remains for next load */ }
      }
      throw error as Error
    }
    if (hadExisting) {
      try { fileIo.unlinkSync(backup) } catch (_) { /* backup cleanup is best effort */ }
    }
  }

  saveMessages(sessionId: string, messages: MobileBlock[]): void {
    const path = this.sessionPath(sessionId)
    const tmp = `${path}.tmp`
    try {
      const cached: MobileBlock[] = []
      for (const item of messages) {
        // queued never left the phone; accepted is awaiting its authoritative block. Persisting
        // either as a normal block could resurrect a duplicate on cold launch. Only failed
        // placeholders are durable, and they always require explicit retry.
        if (item.localState === 'queued' || item.localState === 'accepted') continue
        const block: MobileBlock = { key: item.key, kind: item.kind, text: item.text, running: false }
        if (item.response === true) block.response = true
        if (item.interrupted === true) block.interrupted = true
        if (item.localState === 'sending' || item.localState === 'failed') block.localState = 'failed'
        if (typeof item.localAt === 'number') block.localAt = item.localAt
        const attachments = sanitizeAttachments(item.attachments)
        if (attachments !== undefined) block.attachments = attachments
        cached.push(block)
      }
      const file: SessionFile = {
        version: 1,
        sessionId: sessionId,
        updatedAt: Date.now(),
        messages: cached.slice(-200)
      }
      const content = JSON.stringify(file)
      this.writeComplete(tmp, content)
      this.replaceWithBackup(tmp, path, `${path}.bak`)
    } catch (_) {
      try { fileIo.unlinkSync(tmp) } catch (_) { /* nothing to clean */ }
      // Cache persistence is an optimisation; the live conversation must continue.
    }
  }
}

/** Keep only durable metadata: no local picker URI, no image bytes, no base64 audio. */
function sanitizeAttachments(source: BlockAttachment[] | undefined): BlockAttachment[] | undefined {
  if (source === undefined || !Array.isArray(source) || source.length === 0) return undefined
  const out: BlockAttachment[] = []
  for (const att of source) {
    if (att === null || att === undefined) continue
    if (typeof att.attachmentId !== 'string' || att.attachmentId === '') continue
    if (att.attachmentId.startsWith('local-')) continue
    const next: BlockAttachment = {
      kind: typeof att.kind === 'string' ? att.kind : 'file',
      attachmentId: att.attachmentId
    }
    if (typeof att.mediaType === 'string') next.mediaType = att.mediaType
    if (typeof att.width === 'number') next.width = att.width
    if (typeof att.height === 'number') next.height = att.height
    if (typeof att.name === 'string') next.name = att.name
    if (typeof att.bytes === 'number') next.bytes = att.bytes
    out.push(next)
  }
  return out.length === 0 ? undefined : out
}
