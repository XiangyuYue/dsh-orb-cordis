import { common, wantConstant } from '@kit.AbilityKit'
import { KeyboardAvoidMode as UiKeyboardAvoidMode } from '@kit.ArkUI'
import { util } from '@kit.ArkTS'
import { BusinessError, pasteboard } from '@kit.BasicServicesKit'
import { fileIo, fileUri, picker } from '@kit.CoreFileKit'
import { ChatCacheStore, MAX_DRAFT_CHARS, MAX_OUTBOX_ITEMS, OutboxItem } from '../mobile/ChatCacheStore'
import { ConnectionStore } from '../mobile/ConnectionStore'
import { BlockAttachment, MobileBlock, OrbClient, ServerEvent, VoiceAudioClip } from '../mobile/OrbClient'
import { VoicePlayer } from '../mobile/VoicePlayer'
import { ThumbCache } from '../mobile/Attachments'
import { clearReplyNotification, notifyReply } from '../mobile/ReplyNotifier'
import { explainFailure } from '../mobile/Diagnose'
import { uploadAttachment } from '../mobile/Uploader'
import {
  PickedItem,
  pickDocuments,
  pickPhotos,
  readBytes,
  takePhoto,
  toJpeg
} from '../mobile/Media'

/** One attachment waiting in the composer; the bytes are read only when the message is sent. */
interface TrayItem {
  key: string
  name: string
  kind: string
  mediaType: string
  uri: string
  size: number
}

/** The local record behind one optimistic bubble, used for retry and block-drop recovery. */
interface OutgoingDraft {
  key: string
  clientId: string
  text: string
  tray: TrayItem[]
  mode: string
  serverKey: string
}

/** Palette: one near-black text colour, one gray surface, one indigo accent. */
const INK = '#101012'
const SUB = '#8A8D93'
const SURFACE = '#F4F4F6'
const SURFACE_DEEP = '#ECECEF'
const ACCENT = '#5B5FE8'
const ACCENT_SOFT = '#EEEEFD'
const DANGER = '#C2564A'
const ONLINE = '#3EA46B'

/**
 * What the attachment overlay is showing right now. `kind` is the whole state machine: `none`
 * means nothing is open, `loading` is the frame drawn before the bytes arrive, and the other
 * three are the finished states. Kept a plain object with a separate `previewOpen` flag rather
 * than `PreviewItem | undefined`, because an `@Builder` cannot declare locals and narrowing an
 * optional state field inside one is not something ArkTS will do.
 */
interface PreviewItem {
  kind: 'none' | 'loading' | 'image' | 'text' | 'other'
  title: string
  meta: string
  /** `file://` URI — the only thing Image() accepts. */
  uri: string
  /** Bare sandbox path. Saving and handing the file to another app both need this, not the URI. */
  path: string
  text: string
}

const EMPTY_PREVIEW: PreviewItem = { kind: 'none', title: '', meta: '', uri: '', path: '', text: '' }

/** Suffixes we can show as text. Everything else is only described, never half-rendered. */
const TEXT_SUFFIXES: string[] = [
  'log', 'txt', 'md', 'json', 'csv', 'tsv', 'xml', 'yml', 'yaml', 'ini', 'conf',
  'ts', 'js', 'py', 'sh', 'ps1', 'html', 'css'
]

/** How much of a text file the overlay reads; the head is enough to recognise a file. */
const TEXT_PREVIEW_LIMIT = 60000

@Entry
@Component
struct Index {
  @State private configured: boolean = false
  @State private endpoint: string = ''
  /** Optional second address: when the first one cannot be reached, the app tries this. */
  @State private fallback: string = ''
  @State private activeHost: string = ''
  @State private token: string = ''
  @State private name: string = '阿岚'
  @State private sessionId: string = ''
  @State private connection: string = '未连接'
  @State private connectionDetail: string = ''
  @State private lastFailure: string = ''
  @State private notice: string = ''
  @State private statusToast: string = ''
  @State private draft: string = ''
  @State private running: boolean = false
  @State private messages: MobileBlock[] = []
  @State private voiceEnabled: boolean = true
  @State private voicePlaying: boolean = false
  @State private tray: TrayItem[] = []
  @State private attachOpen: boolean = false
  @State private uploading: boolean = false
  @State private settingsOpen: boolean = false
  @State private outboxCount: number = 0
  @State private showJump: boolean = false
  /** Downloaded photo paths per attachment id; a new Map is assigned so the bubble redraws. */
  @State private thumbs: Map<string, string> = new Map()
  /** Attachment id → why its preview could not be fetched, so the bubble shows a reason. */
  @State private thumbErrors: Map<string, string> = new Map()
  /** Whether the attachment overlay is on screen; the flag and `preview` move together. */
  @State private previewOpen: boolean = false
  @State private preview: PreviewItem = EMPTY_PREVIEW
  @StorageLink('appForeground') @Watch('onForegroundChanged') appForeground: boolean = true
  private readonly scroller: Scroller = new Scroller()
  private connectionStore: ConnectionStore | null = null
  private cacheStore: ChatCacheStore | null = null
  /** One client owns the whole candidate race; its activeEndpoint feeds uploads and audio. */
  private client: OrbClient | null = null
  private voicePlayer: VoicePlayer | null = null
  private thumbCache: ThumbCache | null = null
  private outbox: OutboxItem[] = []
  private readonly outgoing: Map<string, OutgoingDraft> = new Map()
  private readonly serverOutgoing: Map<string, string> = new Map()
  /** clientId -> optimistic bubble key (and original text); oldest entries are evicted at 10. */
  private readonly pendingInterjects: Map<string, string> = new Map()
  /** Outcomes already applied once, so late error/block-drop frames cannot restore twice. */
  private readonly handledFailureClients: Set<string> = new Set()
  private readonly handledDropKeys: Set<string> = new Set()
  /** clientId -> server user keys known BEFORE its socket send. Never persisted across restart. */
  private readonly sendBaselines: Map<string, string[]> = new Map()
  private saveMessagesTimer: number = -1
  private saveDraftTimer: number = -1
  private statusTimer: number = -1
  private sessionSyncTimer: number = -1
  private lastStatusAt: number = 0
  private lastStatusText: string = ''
  private stickToBottom: boolean = true
  private firstShow: boolean = true
  private initialHelloHandled: boolean = false
  private flushingOutbox: boolean = false
  private diagnosing: boolean = false

  aboutToAppear(): void {
    // OFFSET (the default) slides the whole page up behind the keyboard, which hides the header and the
    // newest messages. RESIZE shrinks the page instead, so the list keeps its place above the input bar.
    this.getUIContext().setKeyboardAvoidMode(UiKeyboardAvoidMode.RESIZE)
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext
    this.connectionStore = new ConnectionStore(context)
    const saved = this.connectionStore.load()
    this.endpoint = saved.endpoint
    this.fallback = saved.fallback
    this.token = saved.token
    this.configured = saved.configured
    this.cacheStore = new ChatCacheStore(context)
    // Restore local memory BEFORE starting any network work: a cold launch in flight mode must
    // paint the last conversation immediately instead of waiting for a socket that may never open.
    this.outbox = this.cacheStore.loadOutbox()
    this.outboxCount = this.outbox.length
    const lastSession = this.cacheStore.getLastSessionId()
    this.sessionId = lastSession
    this.messages = this.withOutboxBlocks(this.cacheStore.loadMessages(lastSession), lastSession)
    this.draft = this.cacheStore.loadDraft(lastSession)
    const first = saved.endpoint.trim() !== '' ? saved.endpoint : saved.fallback
    this.voicePlayer = new VoicePlayer(context, first, saved.token, {
      onPlaying: (playing: boolean) => { this.voicePlaying = playing },
      onError: (message: string) => { this.notice = message }
    })
    this.thumbCache = new ThumbCache(context)
    if (saved.configured) this.connect()
  }

  onPageShow(): void {
    clearReplyNotification()
    if (this.firstShow) {
      this.firstShow = false
      if (this.messages.length > 0) {
        this.stickToBottom = true
        this.scrollToBottom(true)
      }
    }
    if (!this.configured) return
    if (this.client === null) {
      this.connect()
      return
    }
    if (!this.client.isConnected() && !this.client.isConnecting()) this.client.reconnectNow()
  }

  onForegroundChanged(): void {
    if (!this.appForeground) {
      this.flushLocalNow()
      return
    }
    if (this.configured && this.client !== null && !this.client.isConnected()) this.client.reconnectNow()
  }

  aboutToDisappear(): void {
    if (this.saveMessagesTimer >= 0) clearTimeout(this.saveMessagesTimer)
    if (this.saveDraftTimer >= 0) clearTimeout(this.saveDraftTimer)
    if (this.statusTimer >= 0) clearTimeout(this.statusTimer)
    if (this.sessionSyncTimer >= 0) clearTimeout(this.sessionSyncTimer)
    this.saveMessagesTimer = -1
    this.saveDraftTimer = -1
    this.statusTimer = -1
    this.sessionSyncTimer = -1
    this.flushLocalNow()
    this.client?.stop()
    this.voicePlayer?.destroy()
  }

  /** `example.com:8443` out of `https://example.com:8443/ws`, for the header subtitle. */
  private static hostOf(raw: string): string {
    let value = raw.trim()
    if (value.startsWith('https://')) value = value.substring(8)
    else if (value.startsWith('http://')) value = value.substring(7)
    else if (value.startsWith('wss://')) value = value.substring(6)
    else if (value.startsWith('ws://')) value = value.substring(5)
    while (value.endsWith('/')) value = value.substring(0, value.length - 1)
    if (value.endsWith('/ws')) value = value.substring(0, value.length - 3)
    return value
  }

  /** lastGood → primary → fallback, deduplicated; lastGood only wins when still configured. */
  private buildCandidates(): string[] {
    const list: string[] = []
    const primary = this.endpoint.trim()
    const fallback = this.fallback.trim()
    const lastGood = this.cacheStore === null ? '' : this.cacheStore.getLastGoodEndpoint()
    // Only prefer lastGood while it is still one of the configured addresses; a user who edits
    // the address must not keep racing an obsolete endpoint first.
    if (lastGood !== '' && (lastGood === primary || lastGood === fallback)) list.push(lastGood)
    for (const raw of [primary, fallback]) {
      if (raw !== '' && !list.includes(raw)) list.push(raw)
    }
    return list
  }

  private connect(): void {
    this.notice = ''
    this.lastFailure = ''
    this.connectionDetail = ''
    const candidates = this.buildCandidates()
    const token = this.token.trim()
    if (candidates.length === 0 || token === '') {
      this.connection = '未配置'
      return
    }
    if (this.client === null) {
      this.client = new OrbClient(candidates, token, {
        onEvent: (event: ServerEvent) => { this.handleEvent(event) },
        onState: (state: string, detail: string) => { this.onClientState(state, detail) }
      })
      this.client.start()
      return
    }
    this.client.stop()
    this.client.configure(candidates, token)
    this.client.start()
  }

  private onClientState(state: string, detail: string): void {
    if (state === '连接中') {
      this.connection = '连接中'
      this.activeHost = ''
      if (detail !== '') {
        this.connectionDetail = detail
        this.lastFailure = detail
      }
      return
    }
    if (state === '已连接') {
      this.connection = '已连接'
      this.connectionDetail = ''
      this.lastFailure = ''
      const active = this.client === null ? '' : this.client.activeEndpoint()
      this.activeHost = active === '' ? '' : Index.hostOf(active)
      if (active !== '') {
        this.cacheStore?.setLastGoodEndpoint(active)
        // Only the address that actually won the race is allowed to serve HTTP and audio.
        this.voicePlayer?.configure(active, this.token)
        this.thumbCache?.configure(active, this.token)
      }
      return
    }
    if (state === '连接失败' || state === '已断开') {
      this.connection = state
      this.activeHost = ''
      // No live turn is visible while disconnected; this also lets the user queue a normal
      // offline prompt instead of being stuck behind an interject button that cannot send.
      this.running = false
      if (detail !== '') {
        this.connectionDetail = detail
        this.lastFailure = detail
      }
      // The HTTP probe explains a bare socket failure asynchronously; it never blocks the race.
      void this.diagnose()
      return
    }
    if (state === '未配置' || state === '未连接') {
      this.connection = state
      this.activeHost = ''
      this.running = false
      if (detail !== '') this.connectionDetail = detail
      return
    }
    if (state === '发送失败') {
      this.markSendingFailed(`发送失败：${detail}`)
      return
    }
    if (state === '尚未连接') {
      this.notice = '尚未连接，稍后再试。'
      return
    }
    if (state === '消息异常') {
      this.notice = `消息异常：${detail}`
    }
  }

  /** Name the cause once the socket gave up; probe every candidate but stay off the race path. */
  private async diagnose(): Promise<void> {
    if (this.diagnosing) return
    const candidates = this.buildCandidates()
    if (candidates.length === 0) return
    this.diagnosing = true
    try {
      const lines: string[] = []
      for (const target of candidates) {
        if (this.client?.isConnected() === true) return
        const reason = await explainFailure(target, this.token)
        lines.push(`${Index.hostOf(target)}：${reason}`)
      }
      if (this.client?.isConnected() === true) return
      this.lastFailure = lines.join('；')
      if (this.connection === '连接失败' || this.connection === '已断开') this.connectionDetail = this.lastFailure
    } finally {
      this.diagnosing = false
    }
  }

  private schedulePersistMessages(): void {
    if (this.saveMessagesTimer >= 0) clearTimeout(this.saveMessagesTimer)
    this.saveMessagesTimer = setTimeout(() => {
      this.saveMessagesTimer = -1
      this.cacheStore?.saveMessages(this.sessionId, this.messages)
    }, 300)
  }

  private schedulePersistDraft(): void {
    if (this.saveDraftTimer >= 0) clearTimeout(this.saveDraftTimer)
    this.saveDraftTimer = setTimeout(() => {
      this.saveDraftTimer = -1
      this.cacheStore?.saveDraft(this.sessionId, this.draft)
    }, 300)
  }

  private persistOutbox(): void {
    let pending = 0
    for (const item of this.outbox) { if (item.localState !== 'failed') pending += 1 }
    this.outboxCount = pending
    this.cacheStore?.saveOutbox(this.outbox)
  }

  private flushLocalNow(): void {
    if (this.saveMessagesTimer >= 0) clearTimeout(this.saveMessagesTimer)
    if (this.saveDraftTimer >= 0) clearTimeout(this.saveDraftTimer)
    this.saveMessagesTimer = -1
    this.saveDraftTimer = -1
    this.cacheStore?.saveMessages(this.sessionId, this.messages)
    this.cacheStore?.saveDraft(this.sessionId, this.draft)
    this.cacheStore?.saveOutbox(this.outbox)
  }

  private onDraftChange(value: string): void {
    if (value.length > MAX_DRAFT_CHARS) {
      this.draft = value.substring(0, MAX_DRAFT_CHARS)
      this.notice = `单条草稿最多保留 ${MAX_DRAFT_CHARS} 字，超出部分已截断。`
    } else {
      this.draft = value
    }
    this.schedulePersistDraft()
  }

  private updateMessages(next: MobileBlock[]): void {
    this.messages = next
    this.schedulePersistMessages()
  }

  private makeLocalId(): string {
    return `local-${Date.now()}-${Math.floor(Math.random() * 1000000)}`
  }

  private outboxBlock(item: OutboxItem): MobileBlock {
    return {
      key: item.key,
      kind: 'user',
      text: item.text,
      running: false,
      localState: item.localState,
      localAt: item.createdAt
    }
  }

  private withOutboxBlocks(base: MobileBlock[], sessionId: string): MobileBlock[] {
    const list = base.slice()
    for (const item of this.outbox) {
      if (item.sessionId !== '' && item.sessionId !== sessionId) continue
      if (list.some((block: MobileBlock) => block.key === item.key)) continue
      list.push(this.outboxBlock(item))
    }
    return list
  }

  private removeOutboxByClient(clientId: string, bubbleKey: string = ''): void {
    const next = this.outbox.filter((item: OutboxItem) => item.clientId !== clientId && (bubbleKey === '' || item.key !== bubbleKey))
    if (next.length === this.outbox.length) return
    this.outbox = next
    this.persistOutbox()
  }

  private markOutboxFailed(clientId: string): boolean {
    const index = this.outbox.findIndex((item: OutboxItem) => item.clientId === clientId)
    if (index < 0 || this.outbox[index].localState === 'failed') return false
    const next = this.outbox.slice()
    const old = next[index]
    next[index] = {
      key: old.key, clientId: old.clientId, sessionId: old.sessionId,
      text: old.text, createdAt: old.createdAt, localState: 'failed'
    }
    this.outbox = next
    this.persistOutbox()
    return true
  }

  /** At 50 entries the oldest item not on a socket becomes a failed bubble (manual retry only). */
  private enqueueOutbox(text: string): boolean {
    let movedOldest = false
    if (this.outbox.length >= MAX_OUTBOX_ITEMS) {
      const oldestIndex = this.outbox.findIndex((item: OutboxItem) => item.localState !== 'sending')
      if (oldestIndex < 0) {
        this.notice = `待发队列已满（最多 ${MAX_OUTBOX_ITEMS} 条），消息正在发送中，当前草稿已保留，请稍后再试。`
        return false
      }
      const overflow = this.outbox[oldestIndex]
      const record = this.findOutgoingByClient(overflow.clientId)
      const bubbleKey = record !== undefined && record.serverKey !== '' ? record.serverKey : overflow.key
      const list = this.messages.slice()
      const bubbleIndex = list.findIndex((item: MobileBlock) => item.key === bubbleKey && item.kind === 'user')
      if (bubbleIndex >= 0) {
        if (list[bubbleIndex].localState !== 'failed') {
          list[bubbleIndex] = copyBlockWithState(list[bubbleIndex], 'failed', overflow.createdAt)
          this.updateMessages(list)
        }
      } else {
        list.push({
          key: overflow.key, kind: 'user', text: overflow.text, running: false,
          localState: 'failed', localAt: overflow.createdAt
        })
        this.updateMessages(list)
      }
      if (record !== undefined) {
        if (record.serverKey !== '') this.serverOutgoing.delete(record.serverKey)
        this.sendBaselines.delete(record.clientId)
        this.outgoing.delete(record.key)
      }
      this.pendingInterjects.delete(overflow.clientId)
      this.outbox = this.outbox.filter((item: OutboxItem) => item.clientId !== overflow.clientId)
      this.persistOutbox()
      movedOldest = true
    }
    const now = Date.now()
    const key = this.makeLocalId()
    const item: OutboxItem = {
      key: key, clientId: this.makeLocalId(), sessionId: this.sessionId,
      text: text, createdAt: now, localState: 'queued'
    }
    const next = this.outbox.slice()
    next.push(item)
    this.outbox = next
    this.persistOutbox()
    const block: MobileBlock = {
      key: key, kind: 'user', text: text, running: false, localState: 'queued', localAt: now
    }
    const list = this.messages.slice()
    list.push(block)
    this.updateMessages(list)
    this.notice = movedOldest
      ? `待发队列已满：最早一条已转为“未发出 · 点按重试”；新消息已存，共 ${this.outbox.length} 条待发`
      : `离线，已存 ${this.outbox.length} 条待发，连上自动发出`
    this.stickToBottom = true
    this.scrollToBottom(true)
    return true
  }

  private captureServerUserKeys(): string[] {
    const keys: string[] = []
    for (const item of this.messages) {
      if (item.kind === 'user' && item.localState === undefined && item.key !== '') keys.push(item.key)
    }
    return keys
  }

  private wasKnownBeforeSend(localKey: string, serverKey: string): boolean {
    const record = this.outgoing.get(localKey)
    if (record === undefined) return true
    const baseline = this.sendBaselines.get(record.clientId)
    // No snapshot means this client never authorised a send: never infer delivery from history.
    if (baseline === undefined) return true
    return baseline.includes(serverKey)
  }

  private findOutgoingByClient(clientId: string): OutgoingDraft | undefined {
    const direct = this.outgoing.get(clientId)
    if (direct !== undefined && direct.clientId === clientId) return direct
    let found: OutgoingDraft | undefined = undefined
    this.outgoing.forEach((record: OutgoingDraft) => {
      if (found === undefined && record.clientId === clientId) found = record
    })
    return found
  }

  /** Queued items are never sent twice; accepted/matched sends stay sending until ack or block. */
  private async flushOutbox(): Promise<void> {
    if (this.flushingOutbox) return
    this.flushingOutbox = true
    try {
      while (true) {
        const client = this.client
        if (client === null || !client.isConnected()) break
        const index = this.outbox.findIndex((item: OutboxItem) =>
          item.localState === 'queued' && (item.sessionId === '' || item.sessionId === this.sessionId))
        if (index < 0) break
        const queued = this.outbox[index]
        const sending: OutboxItem = {
          key: queued.key, clientId: queued.clientId, sessionId: queued.sessionId,
          text: queued.text, createdAt: queued.createdAt, localState: 'sending'
        }
        // Mark BEFORE entering OrbClient, so a synchronous hello/reentrant flush cannot select it again.
        const marked = this.outbox.slice()
        marked[index] = sending
        this.outbox = marked
        this.persistOutbox()
        const baseline = this.captureServerUserKeys()
        this.sendBaselines.set(sending.clientId, baseline)
        this.outgoing.set(sending.key, {
          key: sending.key, clientId: sending.clientId, text: sending.text,
          tray: [], mode: 'prompt', serverKey: ''
        })
        this.updateBlockState(sending.key, 'sending', Date.now())
        const sent = client.sendPrompt(sending.text, [], sending.clientId)
        if (!sent) {
          this.sendBaselines.delete(sending.clientId)
          let reverted = false
          const current = this.outbox.slice()
          for (let i = 0; i < current.length; i++) {
            const item = current[i]
            if (item.clientId === sending.clientId && item.localState === 'sending') {
              current[i] = {
                key: item.key, clientId: item.clientId, sessionId: item.sessionId,
                text: item.text, createdAt: item.createdAt, localState: 'queued'
              }
              reverted = true
              break
            }
          }
          if (reverted) {
            this.outbox = current
            this.persistOutbox()
            this.updateBlockState(sending.key, 'queued', sending.createdAt)
            const record = this.outgoing.get(sending.key)
            if (record !== undefined && record.clientId === sending.clientId) this.outgoing.delete(sending.key)
          }
          break
        }
        await delay(150)
      }
    } finally {
      this.flushingOutbox = false
    }
  }

  private matchesOutgoing(local: MobileBlock, serverText: string): boolean {
    if (local.text === serverText) return true
    const record = this.outgoing.get(local.key)
    if (record === undefined) return false
    if (record.text === serverText) return true
    if (record.text !== '' && serverText.startsWith(`${record.text}\n`)) return true
    if (record.text === '' && (serverText.startsWith('[图片] ') || serverText.startsWith('[文件] '))) return true
    return false
  }

  /** Snapshot merge: queued/failed are never matched; only a NEW user key may confirm sending. */
  private mergeSnapshot(server: MobileBlock[], base: MobileBlock[]): MobileBlock[] {
    const serverBlocks: MobileBlock[] = []
    for (const item of server) serverBlocks.push(copyBlock(item))
    const localOptimistic: MobileBlock[] = []
    const seen: Set<string> = new Set()
    for (const item of base) {
      if (item.localState === undefined || seen.has(item.key)) continue
      seen.add(item.key)
      if (item.localState === 'queued' && !this.outbox.some((entry: OutboxItem) => entry.key === item.key)) continue
      localOptimistic.push(item)
    }
    for (const item of this.outbox) {
      if (item.sessionId !== '' && item.sessionId !== this.sessionId) continue
      if (seen.has(item.key)) continue
      seen.add(item.key)
      localOptimistic.push(this.outboxBlock(item))
    }
    const kept: MobileBlock[] = []
    const used: Set<string> = new Set()
    for (const local of localOptimistic) {
      if (local.localState !== 'sending' && local.localState !== 'accepted') {
        // queued was never on a socket; failed needs explicit retry. Neither may be swallowed by history.
        kept.push(local)
        continue
      }
      let matchKey = ''
      for (let i = 0; i < serverBlocks.length; i++) {
        const candidate = serverBlocks[i]
        if (candidate.kind !== 'user' || used.has(candidate.key)) continue
        if (this.wasKnownBeforeSend(local.key, candidate.key)) continue
        if (this.matchesOutgoing(local, candidate.text)) {
          matchKey = candidate.key
          break
        }
      }
      const record = this.outgoing.get(local.key)
      if (matchKey !== '') {
        used.add(matchKey)
        if (record !== undefined) {
          record.serverKey = matchKey
          this.removeOutboxByClient(record.clientId)
          if (local.localState === 'accepted') {
            // Acked and now replaced by its durable block: no pending state remains.
            this.sendBaselines.delete(record.clientId)
            this.outgoing.delete(record.key)
          } else {
            this.serverOutgoing.set(matchKey, local.key)
          }
        }
        continue
      }
      let next = local
      if (local.localState === 'sending' && local.localAt !== undefined && Date.now() - local.localAt > 300000) {
        next = copyBlockWithState(local, 'failed', local.localAt)
        if (record !== undefined) {
          this.markOutboxFailed(record.clientId)
          this.sendBaselines.delete(record.clientId)
        }
      }
      kept.push(next)
    }
    return serverBlocks.concat(kept)
  }

  private handleEvent(event: ServerEvent): void {
    if (event.type === 'hello') {
      this.handleHello(event)
      return
    }
    if (event.type === 'accepted') {
      this.handleAccepted(event.clientId ?? '')
      return
    }
    if (event.type === 'block') {
      this.handleBlock(event)
      return
    }
    if (event.type === 'block-drop' && event.key) {
      this.handleBlockDrop(event.key)
      return
    }
    if (event.type === 'voice-audio' && event.seq !== undefined && event.id && event.url) {
      const clip: VoiceAudioClip = {
        seq: event.seq,
        id: event.id,
        url: event.url,
        mime: event.mime ?? 'audio/wav',
        sampleRate: event.sampleRate ?? 24000,
        durationMs: event.durationMs ?? 0,
        bytes: event.bytes ?? 0,
        createdAt: event.createdAt ?? Date.now(),
        key: event.key,
        text: event.text
      }
      this.voicePlayer?.enqueue(clip)
      return
    }
    if (event.type === 'voice-audio-stop') {
      this.voicePlayer?.stop()
      return
    }
    if (event.type === 'turn') {
      this.running = event.running === true
      return
    }
    if (event.type === 'session') {
      this.switchSession(event.sessionId ?? '')
      return
    }
    if (event.type === 'reset') {
      this.outgoing.clear()
      this.serverOutgoing.clear()
      this.pendingInterjects.clear()
      this.sendBaselines.clear()
      this.handledFailureClients.clear()
      this.handledDropKeys.clear()
      this.failOutboxSending()
      this.running = false
      this.updateMessages(this.withOutboxBlocks([], this.sessionId))
      return
    }
    if (event.type === 'status') {
      this.showStatus(event.text ?? '')
      return
    }
    if (event.type === 'error') {
      const message = event.message ?? '出错了，请重试。'
      this.markSendingFailed(message, event.clientId ?? '')
      return
    }
    if (event.type === 'pong') return
  }

  private handleHello(event: ServerEvent): void {
    if (event.protocol !== OrbClient.protocol) {
      this.notice = `手机和电脑的版本对不上（电脑 ${event.protocol ?? '?'} / 手机 ${OrbClient.protocol}），更新其中一边。`
      this.client?.stop()
      return
    }
    this.name = event.name ?? '阿岚'
    const nextSession = event.sessionId ?? ''
    let merged: MobileBlock[]
    if (nextSession !== this.sessionId) {
      // Never mix two sessions in one list: save the old draft/transcript, then load the new one.
      this.cacheStore?.saveMessages(this.sessionId, this.messages)
      this.cacheStore?.saveDraft(this.sessionId, this.draft)
      this.outgoing.clear()
      this.serverOutgoing.clear()
      this.pendingInterjects.clear()
      this.sendBaselines.clear()
      this.handledFailureClients.clear()
      this.handledDropKeys.clear()
      this.failOutboxSending()
      this.sessionId = nextSession
      this.cacheStore?.setLastSessionId(nextSession)
      const cached = this.cacheStore === null ? [] : this.cacheStore.loadMessages(nextSession)
      const base = this.withOutboxBlocks(cached, nextSession)
      this.draft = this.cacheStore === null ? '' : this.cacheStore.loadDraft(nextSession)
      merged = this.mergeSnapshot(event.messages ?? [], base)
    } else {
      this.cacheStore?.setLastSessionId(nextSession)
      merged = this.mergeSnapshot(event.messages ?? [], this.messages)
    }
    this.updateMessages(merged)
    this.running = event.running === true
    this.voicePlayer?.sync(event.audio ?? [])
    this.notice = ''
    if (!this.initialHelloHandled) {
      this.initialHelloHandled = true
      this.stickToBottom = true
      this.scrollToBottom(true)
    } else {
      this.scrollToBottom(false)
    }
    void this.flushOutbox()
  }

  private switchSession(nextSession: string): void {
    if (nextSession === this.sessionId) return
    this.cacheStore?.saveMessages(this.sessionId, this.messages)
    this.cacheStore?.saveDraft(this.sessionId, this.draft)
    this.sessionId = nextSession
    this.cacheStore?.setLastSessionId(nextSession)
    this.outgoing.clear()
    this.serverOutgoing.clear()
    this.pendingInterjects.clear()
    this.sendBaselines.clear()
    this.handledFailureClients.clear()
    this.handledDropKeys.clear()
    this.failOutboxSending()
    this.running = false
    this.draft = this.cacheStore === null ? '' : this.cacheStore.loadDraft(nextSession)
    const cached = this.cacheStore === null ? [] : this.cacheStore.loadMessages(nextSession)
    this.updateMessages(this.withOutboxBlocks(cached, nextSession))
    this.scrollToBottom(false)
    // Pull the new session's snapshot once; if the throttle blocks it, retry once after 2.1s.
    if (!(this.client?.sync() ?? false)) {
      if (this.sessionSyncTimer >= 0) clearTimeout(this.sessionSyncTimer)
      this.sessionSyncTimer = setTimeout(() => {
        this.sessionSyncTimer = -1
        this.client?.sync()
      }, 2100)
    }
  }

  private failOutboxSending(): void {
    let changed = false
    const next: OutboxItem[] = []
    for (const item of this.outbox) {
      if (item.localState === 'sending') {
        next.push({
          key: item.key, clientId: item.clientId, sessionId: item.sessionId,
          text: item.text, createdAt: item.createdAt, localState: 'failed'
        })
        changed = true
      } else {
        next.push(item)
      }
    }
    if (changed) {
      this.outbox = next
      this.persistOutbox()
    }
  }

  /** Ack removes the outbox entry and leaves a neutral placeholder for its durable block. */
  private handleAccepted(clientId: string): void {
    if (clientId === '' || this.handledFailureClients.has(clientId)) return
    let record = this.findOutgoingByClient(clientId)
    const index = this.outbox.findIndex((item: OutboxItem) => item.clientId === clientId)
    let bubbleKey = ''
    if (index >= 0) {
      const item = this.outbox[index]
      // Only an actually sent item can be accepted. Queued/failed items ignore late acks.
      if (item.localState !== 'sending') return
      bubbleKey = item.key
      this.removeOutboxByClient(clientId, item.key)
    } else {
      const pending = this.pendingInterjects.get(clientId)
      if (pending !== undefined) {
        bubbleKey = pending
        this.pendingInterjects.delete(clientId)
      }
    }
    if (record === undefined) record = this.outgoing.get(bubbleKey)
    if (record === undefined) return
    if (bubbleKey === '') bubbleKey = record.key
    if (this.handledFailureClients.has(bubbleKey)) return
    if (record.serverKey !== '') {
      // The durable block won the race; the ack only finishes bookkeeping. Keep the block intact.
      this.serverOutgoing.delete(record.serverKey)
      this.sendBaselines.delete(record.clientId)
      this.outgoing.delete(record.key)
      return
    }
    const list = this.messages.slice()
    const localIndex = list.findIndex((item: MobileBlock) => item.key === bubbleKey && item.localState !== undefined)
    if (localIndex >= 0 && list[localIndex].localState !== 'accepted') {
      const item = list[localIndex]
      list[localIndex] = copyBlockWithState(item, 'accepted', item.localAt === undefined ? Date.now() : item.localAt)
      this.updateMessages(list)
    }
    // The record, baseline and accepted placeholder remain until the NEW server block replaces
    // them. This keeps FIFO unambiguous when two identical texts are in flight and never clears
    // an unrelated draft typed while waiting.
  }

  private handleBlock(event: ServerEvent): void {
    if (!event.key || !event.kind || typeof event.text !== 'string') return
    const next: MobileBlock = {
      key: event.key,
      kind: event.kind,
      text: event.text,
      running: event.running === true,
      response: event.response,
      interrupted: event.interrupted,
      attachments: event.attachments
    }
    const list = this.messages.slice()
    let matchedLocalKey = ''
    let matchedAccepted = false
    if (next.kind === 'user') {
      for (let i = 0; i < list.length; i++) {
        const item = list[i]
        if (item.kind === 'user' && (item.localState === 'sending' || item.localState === 'accepted') &&
          !this.wasKnownBeforeSend(item.key, next.key) && this.matchesOutgoing(item, next.text)) {
          matchedLocalKey = item.key
          matchedAccepted = item.localState === 'accepted'
          list[i] = next
          break
        }
      }
    }
    if (matchedLocalKey !== '') {
      const record = this.outgoing.get(matchedLocalKey)
      if (record !== undefined) {
        record.serverKey = next.key
        this.removeOutboxByClient(record.clientId)
        if (matchedAccepted) {
          this.sendBaselines.delete(record.clientId)
          this.outgoing.delete(record.key)
        } else {
          this.serverOutgoing.set(next.key, matchedLocalKey)
        }
      } else if (!matchedAccepted) {
        this.serverOutgoing.set(next.key, matchedLocalKey)
      }
    } else {
      const index = list.findIndex((item: MobileBlock) => item.key === next.key)
      if (index >= 0) list[index] = next
      else list.push(next)
    }
    this.updateMessages(list)
    if (next.kind === 'assistant' && next.running === false && !this.appForeground) {
      notifyReply(this.name).catch(() => {})
    }
    this.scrollToBottom(false)
  }

  /**
   * A drop and its accompanying error race over two sockets. Remember both dimensions (server key
   * and clientId) and move the text exactly once: into an EMPTY draft, or keep ONE failed bubble
   * when the user has typed new content. Accepted/error never clear the new draft.
   */
  private handleBlockDrop(key: string): void {
    if (this.handledDropKeys.has(key)) return
    this.handledDropKeys.add(key)
    const mapped = this.serverOutgoing.get(key)
    let localKey = mapped === undefined ? key : mapped
    let record = this.outgoing.get(localKey)
    if (record === undefined) {
      const pending = this.pendingInterjects.get(key)
      if (pending !== undefined) {
        localKey = pending
        record = this.outgoing.get(localKey)
      }
    }
    if (record === undefined) {
      this.outgoing.forEach((candidate: OutgoingDraft) => {
        if (record === undefined && candidate.serverKey === key) record = candidate
      })
    }
    if (record !== undefined) {
      localKey = record.key
      this.handledFailureClients.add(record.clientId)
      this.pendingInterjects.delete(record.clientId)
      this.handledFailureClients.add(localKey)
    } else {
      this.handledFailureClients.add(localKey)
    }
    const list = this.messages.slice()
    let index = list.findIndex((item: MobileBlock) => item.key === key)
    if (index < 0) {
      index = list.findIndex((item: MobileBlock) => item.key === localKey && item.localState !== undefined)
    }
    let removed: MobileBlock | null = null
    if (index >= 0) removed = list[index]
    if (removed === null && record === undefined) return
    let restoreText = ''
    if (record !== undefined) restoreText = record.text
    else if (removed !== null && removed.kind === 'user') restoreText = visibleText(removed.text)
    const hasNewDraft = this.draft.trim() !== ''
    if (!hasNewDraft) {
      // The empty composer receives the only copy; remove both the durable/server block and any
      // optimistic placeholder carrying the same local key.
      let changed = false
      for (let i = list.length - 1; i >= 0; i--) {
        const item = list[i]
        if (item.key === key || (item.key === localKey && item.localState !== undefined)) {
          list.splice(i, 1)
          changed = true
        }
      }
      if (changed) this.updateMessages(list)
      if (restoreText !== '') {
        this.draft = restoreText
        this.schedulePersistDraft()
      }
      if (record !== undefined && record.tray.length > 0 && this.tray.length === 0) this.tray = record.tray.slice()
      this.notice = restoreText !== '' ? '发送未成功，文字已退回输入框。' : '发送未成功，附件已退回输入框。'
      const stalePending: string[] = []
      this.pendingInterjects.forEach((value: string, client: string) => { if (value === localKey) stalePending.push(client) })
      for (const client of stalePending) this.pendingInterjects.delete(client)
      if (record !== undefined) {
        this.serverOutgoing.delete(key)
        this.sendBaselines.delete(record.clientId)
        this.outgoing.delete(localKey)
        this.removeOutboxByClient(record.clientId, localKey)
      } else {
        this.outgoing.delete(localKey)
        this.removeOutboxByClient(localKey, localKey)
      }
      return
    }
    // There is already a new draft in the composer. Keep it untouched and turn the failed copy
    // into a retryable bubble; both texts are distinct user content, neither is duplicated.
    if (index >= 0 && removed !== null) {
      const at = removed.localAt === undefined ? Date.now() : removed.localAt
      list[index] = copyBlockWithState(removed, 'failed', at)
      this.updateMessages(list)
    } else if (record !== undefined) {
      this.failBubble(record.key)
    }
    if (record !== undefined) this.markOutboxFailed(record.clientId)
    this.notice = '发送未成功，现有草稿已保留；失败消息可单独重试。'
  }

  private failBubble(key: string): boolean {
    const list = this.messages.slice()
    for (let i = 0; i < list.length; i++) {
      const item = list[i]
      if (item.key === key && item.kind === 'user') {
        if (item.localState === 'failed') return false
        list[i] = copyBlockWithState(item, 'failed', item.localAt === undefined ? Date.now() : item.localAt)
        this.updateMessages(list)
        return true
      }
    }
    return false
  }

  /**
   * Error with clientId: keep the failed bubble as the single copy (no automatic draft restore),
   * and persist sending outbox entries as failed. A repeated error or one after block-drop is a
   * pure no-op apart from the notice. A later block-drop may still re-home this bubble to an
   * empty draft, but never twice (drop keys have their own handled set).
   */
  private markOneSendingFailed(clientId: string, detail: string): void {
    if (this.handledFailureClients.has(clientId)) {
      this.notice = detail
      return
    }
    this.handledFailureClients.add(clientId)
    const pendingLocal = this.pendingInterjects.get(clientId)
    if (pendingLocal !== undefined) this.pendingInterjects.delete(clientId)
    let record = this.findOutgoingByClient(clientId)
    if (record === undefined && pendingLocal !== undefined) record = this.outgoing.get(pendingLocal)
    const outIndex = this.outbox.findIndex((item: OutboxItem) => item.clientId === clientId)
    if (outIndex >= 0) {
      this.markOutboxFailed(clientId)
      this.handledFailureClients.add(this.outbox[outIndex].key)
    }
    let localKey = pendingLocal === undefined ? clientId : pendingLocal
    if (record !== undefined) localKey = record.key
    else if (outIndex >= 0) localKey = this.outbox[outIndex].key
    const targetKey = record !== undefined && record.serverKey !== '' ? record.serverKey : localKey
    this.failBubble(targetKey)
    if (record !== undefined) {
      this.handledFailureClients.add(record.clientId)
      this.sendBaselines.delete(record.clientId)
    }
    this.notice = detail
  }

  /** Legacy error frames without an id cannot correlate safely; fail visibly, never guess a draft. */
  private markSendingFailed(detail: string, clientId: string = ''): void {
    if (clientId !== '') {
      this.markOneSendingFailed(clientId, detail)
      return
    }
    let changed = false
    const next: MobileBlock[] = []
    for (const item of this.messages) {
      if (item.localState === 'sending') {
        next.push(copyBlockWithState(item, 'failed', item.localAt === undefined ? Date.now() : item.localAt))
        changed = true
      } else {
        next.push(item)
      }
    }
    if (changed) this.updateMessages(next)
    this.failOutboxSending()
    this.notice = detail
  }

  private showStatus(text: string): void {
    if (text === '') return
    const now = Date.now()
    if (text === this.lastStatusText && now - this.lastStatusAt < 1200) return
    this.lastStatusText = text
    this.lastStatusAt = now
    this.statusToast = text
    if (this.statusTimer >= 0) clearTimeout(this.statusTimer)
    this.statusTimer = setTimeout(() => {
      this.statusTimer = -1
      this.statusToast = ''
    }, 3500)
  }

  private localAttachments(tray: TrayItem[]): BlockAttachment[] {
    const out: BlockAttachment[] = []
    for (const item of tray) {
      const image = item.kind === 'image'
      const att: BlockAttachment = {
        kind: image ? 'image' : 'file',
        attachmentId: `local-${item.key}`,
        mediaType: image ? 'image/jpeg' : item.mediaType,
        name: image ? jpegName(item.name) : item.name,
        bytes: item.size,
        localUri: item.uri
      }
      out.push(att)
    }
    return out
  }

  /** One send path for both prompt and interject; interject is never queued offline. */
  private async sendDraft(mode: string): Promise<void> {
    if (this.uploading) return
    const text = this.draft.trim()
    const tray = this.tray.slice()
    if (text === '' && tray.length === 0) return
    const client = this.client
    const connected = client !== null && client.isConnected()
    if (mode === 'interject') {
      if (!connected) {
        this.notice = '未连接，打断未发出，文字已保留在输入框'
        return
      }
    } else if (!connected) {
      if (tray.length > 0) {
        this.notice = '离线时附件不能待发，已保留在输入框；联网后再发送。'
        return
      }
      if (!this.enqueueOutbox(text)) return
      this.draft = ''
      this.schedulePersistDraft()
      return
    }
    const now = Date.now()
    const key = this.makeLocalId()
    const localAtts = this.localAttachments(tray)
    const block: MobileBlock = {
      key: key,
      kind: 'user',
      text: attachmentBubble(text, localAtts),
      running: false,
      localState: 'sending',
      localAt: now
    }
    if (localAtts.length > 0) block.attachments = localAtts
    const list = this.messages.slice()
    list.push(block)
    this.updateMessages(list)
    const record: OutgoingDraft = {
      key: key, clientId: key, text: text, tray: tray, mode: mode, serverKey: ''
    }
    this.outgoing.set(key, record)
    this.draft = ''
    this.tray = []
    this.schedulePersistDraft()
    this.stickToBottom = true
    this.scrollToBottom(true)
    const ids: string[] = []
    if (tray.length > 0) {
      this.uploading = true
      try {
        for (let i = 0; i < tray.length; i++) {
          const item = tray[i]
          const live = this.client
          if (live === null || !live.isConnected()) throw new Error('连接已断开，附件没有发出')
          const endpoint = live.activeEndpoint()
          if (endpoint === '') throw new Error('当前没有可用的连接地址')
          this.notice = `正在上传 ${i + 1}/${tray.length}…`
          const raw = readBytes(item.uri)
          let data = raw
          let mediaType = item.mediaType
          let name = item.name
          if (item.kind === 'image') {
            data = await toJpeg(raw)
            mediaType = 'image/jpeg'
            name = jpegName(item.name)
          }
          const uploaded = await uploadAttachment(endpoint, this.token, data, name, mediaType)
          ids.push(uploaded.id)
        }
        this.notice = ''
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        this.uploading = false
        this.markSendingFailed(`附件没发出去：${message}`, key)
        return
      }
      this.uploading = false
    }
    const live = this.client
    if (live === null || !live.isConnected()) {
      this.markSendingFailed('发送失败：连接已断开，消息未发出。', key)
      return
    }
    if (mode === 'interject' && !this.pendingInterjects.has(key)) {
      if (this.pendingInterjects.size >= 10) {
        let oldest = ''
        this.pendingInterjects.forEach((value: string, pendingKey: string) => { if (oldest === '') oldest = pendingKey })
        if (oldest !== '') this.pendingInterjects.delete(oldest)
      }
      this.pendingInterjects.set(key, key)
    }
    // Snapshot only authoritative server keys known before this exact socket send.
    this.sendBaselines.set(key, this.captureServerUserKeys())
    const ok = mode === 'interject' ? live.sendInterject(text, ids, key) : live.sendPrompt(text, ids, key)
    if (!ok) this.markSendingFailed('发送失败：消息未发出。', key)
  }

  private stopTurn(): void {
    const client = this.client
    if (client === null || !client.isConnected()) {
      this.notice = '尚未连接，无法停止。'
      return
    }
    if (!client.stopTurn()) this.notice = '停止指令没有发出，请稍后再试。'
  }

  private async retryBlock(item: MobileBlock): Promise<void> {
    if (item.localState !== 'failed' || this.uploading) return
    // A persisted outbox item keeps its bubble key but MUST get a fresh clientId on explicit retry.
    let outIndex = this.outbox.findIndex((entry: OutboxItem) => entry.key === item.key && entry.localState === 'failed')
    if (outIndex < 0) {
      const mappedLocal = this.serverOutgoing.get(item.key)
      if (mappedLocal !== undefined) {
        outIndex = this.outbox.findIndex((entry: OutboxItem) => entry.key === mappedLocal && entry.localState === 'failed')
      }
    }
    if (outIndex >= 0) {
      const old = this.outbox[outIndex]
      const now = Date.now()
      const retried: OutboxItem = {
        key: old.key, clientId: this.makeLocalId(), sessionId: old.sessionId,
        text: old.text, createdAt: now, localState: 'queued'
      }
      const next = this.outbox.slice()
      next[outIndex] = retried
      this.outbox = next
      this.persistOutbox()
      const oldRecord = this.outgoing.get(old.key)
      if (oldRecord !== undefined) {
        if (oldRecord.serverKey !== '') this.serverOutgoing.delete(oldRecord.serverKey)
        this.sendBaselines.delete(oldRecord.clientId)
        this.outgoing.delete(old.key)
      }
      this.sendBaselines.delete(old.clientId)
      this.handledFailureClients.delete(old.key)
      this.pendingInterjects.delete(old.clientId)
      const list = this.messages.slice()
      const failedIndex = list.findIndex((entry: MobileBlock) => entry.key === item.key && entry.localState === 'failed')
      if (failedIndex >= 0) {
        // Outbox items are text-only; normalise a failed server-key bubble back to the outbox key.
        list[failedIndex] = {
          key: old.key, kind: 'user', text: old.text, running: false, localState: 'queued', localAt: now
        }
        this.updateMessages(list)
      } else {
        this.updateBlockState(old.key, 'queued', now)
      }
      if (this.client?.isConnected() !== true) this.notice = '已重新排队，连接后发送。'
      await this.flushOutbox()
      return
    }
    let record = this.outgoing.get(item.key)
    let recordKey = item.key
    if (record === undefined) {
      // A server block may carry the failure while the original local record keeps attachments.
      const localKey = this.serverOutgoing.get(item.key)
      if (localKey !== undefined) {
        record = this.outgoing.get(localKey)
        if (record !== undefined) recordKey = localKey
      }
    }
    let text = visibleText(item.text)
    let tray: TrayItem[] = []
    let mode = 'prompt'
    if (record !== undefined) {
      text = record.text
      tray = record.tray.slice()
      mode = record.mode
    } else if (item.attachments !== undefined && item.attachments.length > 0) {
      this.notice = '附件需要重新选择，文字已放回输入框。'
    }
    if (text === '' && tray.length === 0) {
      this.notice = '这条消息没有可重试的内容。'
      return
    }
    if (this.draft.trim() !== '' && this.draft.trim() !== text) {
      this.notice = '输入框里有新内容，先处理再重试。'
      return
    }
    this.draft = text
    if (tray.length > 0) this.tray = tray
    this.removeMessage(item.key)
    this.outgoing.delete(recordKey)
    if (this.serverOutgoing.get(item.key) !== undefined) this.serverOutgoing.delete(item.key)
    this.schedulePersistDraft()
    // sendDraft allocates a fresh bubble key / clientId, so a late failure of the previous try
    // cannot mark this retry failed. Failed interjects also come back here and are never auto-sent.
    await this.sendDraft(mode)
  }

  private removeMessage(key: string): void {
    this.updateMessages(this.messages.filter((item: MobileBlock) => item.key !== key))
  }

  private updateBlockState(key: string, state: string, at: number): void {
    const list = this.messages.slice()
    const index = list.findIndex((item: MobileBlock) => item.key === key)
    if (index < 0) return
    list[index] = copyBlockWithState(list[index], state, at)
    this.updateMessages(list)
  }

  private manualSync(): void {
    const client = this.client
    if (client === null || !client.isConnected()) {
      this.notice = '尚未连接，无法同步。'
      return
    }
    this.notice = client.sync() ? '正在同步…' : '同步太频繁，稍后再试。'
  }

  private saveAndConnect(): void {
    const endpoint = this.endpoint.trim()
    const fallback = this.fallback.trim()
    const token = this.token.trim()
    if ((endpoint === '' && fallback === '') || token === '') {
      this.notice = '请填写电脑地址和配对令牌。'
      return
    }
    this.endpoint = endpoint
    this.fallback = fallback
    this.token = token
    this.connectionStore?.save(endpoint, fallback, token)
    this.configured = true
    this.settingsOpen = false
    this.connect()
  }

  private copyText(text: string): void {
    if (text === '') return
    try {
      const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, text)
      pasteboard.getSystemPasteboard().setData(data).then(() => {
        this.notice = '已复制'
      }).catch((error: BusinessError) => {
        this.notice = `复制失败：${error.message}`
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.notice = `复制失败：${message}`
    }
  }

  private pillLabel(): string {
    if (this.connection === '已连接') return '已连接'
    if (this.connection === '连接中') return '连接中…'
    return '未连接'
  }

  private statusColor(): string {
    if (this.connection === '已连接') return ONLINE
    if (this.connection === '连接中') return '#D9A63C'
    return '#C4C4C9'
  }

  private static hostOfEndpoint(raw: string): string {
    return Index.hostOf(raw)
  }

  private addToTray(items: PickedItem[]): void {
    const tray = this.tray.slice()
    for (const item of items) {
      if (tray.some((existing: TrayItem) => existing.key === item.key)) continue
      tray.push({
        key: item.key,
        name: item.name,
        kind: item.kind,
        mediaType: item.mediaType,
        uri: item.uri,
        size: item.bytes
      })
    }
    this.tray = tray
  }

  private async choosePhotos(): Promise<void> {
    this.attachOpen = false
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext
      this.addToTray(await pickPhotos(context))
    } catch (error) {
      this.notice = `没能打开相册：${error instanceof Error ? error.message : String(error)}`
    }
  }

  private async shootPhoto(): Promise<void> {
    this.attachOpen = false
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext
      const item = await takePhoto(context)
      if (item !== null) this.addToTray([item])
    } catch (error) {
      // Backing out of the camera is a normal answer, not a failure worth a banner.
      const code = (error as BusinessError).code
      if (code === 801 || code === 13900042) return
      this.notice = `没能打开相机：${error instanceof Error ? error.message : String(error)}`
    }
  }

  private async chooseFiles(): Promise<void> {
    this.attachOpen = false
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext
      this.addToTray(await pickDocuments(context))
    } catch (error) {
      this.notice = `没能打开文件：${error instanceof Error ? error.message : String(error)}`
    }
  }

  private scrollToBottom(force: boolean = false): void {
    if (!force && !this.stickToBottom) return
    this.showJump = false
    setTimeout((): void => {
      this.scroller.scrollEdge(Edge.Bottom)
    }, 30)
  }

  private jumpToBottom(): void {
    this.stickToBottom = true
    this.showJump = false
    this.scroller.scrollEdge(Edge.Bottom)
  }

  @Builder
  SetupPage() {
    Column() {
      Blank()
      Column({ space: 10 }) {
        Stack() {
          Text('岚')
            .fontSize(30)
            .fontColor(Color.White)
            .fontWeight(FontWeight.Medium)
        }
          .width(72)
          .height(72)
          .borderRadius(24)
          .linearGradient({ angle: 135, colors: [[ACCENT, 0], ['#8A6BF0', 1]] })
          .shadow({ radius: 18, color: '#335B5FE8', offsetY: 8 })
        Text('把阿岚带在身边')
          .fontSize(24)
          .fontWeight(FontWeight.Medium)
          .fontColor(INK)
          .margin({ top: 22 })
        Text('聊天和记忆都留在你的电脑里\n手机只负责把话送到她那里')
          .fontSize(13)
          .fontColor(SUB)
          .textAlign(TextAlign.Center)
          .lineHeight(21)
      }
      Blank()
      Column({ space: 10 }) {
        TextInput({ text: this.endpoint, placeholder: '电脑地址，例如 192.168.1.100:17381' })
          .height(52)
          .fontSize(15)
          .fontColor(INK)
          .placeholderColor(SUB)
          .backgroundColor(SURFACE)
          .borderRadius(16)
          .padding({ left: 16, right: 16 })
          .onChange((value: string) => { this.endpoint = value })
        TextInput({ text: this.fallback, placeholder: '备用地址（可留空），例如 https://域名' })
          .height(52)
          .fontSize(15)
          .fontColor(INK)
          .placeholderColor(SUB)
          .backgroundColor(SURFACE)
          .borderRadius(16)
          .padding({ left: 16, right: 16 })
          .onChange((value: string) => { this.fallback = value })
        TextInput({ text: this.token, placeholder: '配对令牌' })
          .type(InputType.Password)
          .height(52)
          .fontSize(15)
          .fontColor(INK)
          .placeholderColor(SUB)
          .backgroundColor(SURFACE)
          .borderRadius(16)
          .padding({ left: 16, right: 16 })
          .onChange((value: string) => { this.token = value })
        Button('连接')
          .width('100%')
          .height(50)
          .borderRadius(16)
          .fontSize(16)
          .fontWeight(FontWeight.Medium)
          .backgroundColor(INK)
          .fontColor(Color.White)
          .enabled((this.endpoint.trim() !== '' || this.fallback.trim() !== '') && this.token.trim() !== '')
          .onClick(() => { this.saveAndConnect() })
      }
        .width('100%')
        .margin({ bottom: 10 })
      Text('第一行填常用地址；人在外面时把它填成公网域名，家里填局域网 IP。')
        .fontSize(11)
        .fontColor(SUB)
        .textAlign(TextAlign.Center)
        .lineHeight(18)
        .margin({ bottom: 8 })
    }
      .width('100%')
      .height('100%')
      .padding({ left: 26, right: 26, top: 24, bottom: 24 })
  }

  @Builder
  StatusDot() {
    Circle()
      .width(6)
      .height(6)
      .fill(this.connection === '已连接' ? ONLINE : this.connection === '连接中' ? '#D9A63C' : '#C4C4C9')
      .margin({ right: 5 })
  }

  @Builder
  Header() {
    Row() {
      Stack() {
        Text(this.name.substring(0, 1))
          .fontSize(16)
          .fontColor(Color.White)
          .fontWeight(FontWeight.Medium)
      }
        .width(36)
        .height(36)
        .borderRadius(12)
        .linearGradient({ angle: 135, colors: [[ACCENT, 0], ['#8A6BF0', 1]] })
      Column({ space: 2 }) {
        Text(this.name)
          .fontSize(17)
          .fontWeight(FontWeight.Medium)
          .fontColor(INK)
        Text(this.connection === '已连接' && this.activeHost !== '' ? this.activeHost : '手机与电脑里的同一个阿岚')
          .fontSize(11)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .fontColor(SUB)
      }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
        .margin({ left: 10 })
      if (this.voicePlaying) {
        Text('播报中')
          .fontSize(11)
          .fontColor(ACCENT)
          .padding({ left: 8, right: 8, top: 4, bottom: 4 })
          .backgroundColor(ACCENT_SOFT)
          .borderRadius(9)
          .margin({ right: 5 })
      }
      Text(this.voiceEnabled ? '语音' : '静音')
        .fontSize(12)
        .fontColor(this.voiceEnabled ? INK : SUB)
        .padding({ left: 8, right: 8, top: 6, bottom: 6 })
        .backgroundColor(this.voiceEnabled ? SURFACE : Color.Transparent)
        .borderRadius(10)
        .onClick(() => {
          this.voiceEnabled = !this.voiceEnabled
          this.voicePlayer?.setEnabled(this.voiceEnabled)
        })
      // The status pill is both a live indicator and the reconnect/settings entry point.
      Row({ space: 5 }) {
        this.StatusDot()
        Text(this.pillLabel())
          .fontSize(12)
          .fontColor(this.connection === '已连接' ? ONLINE : this.connection === '连接中' ? '#A27716' : SUB)
      }
        .padding({ left: 9, right: 10, top: 6, bottom: 6 })
        .backgroundColor(this.connection === '已连接' ? '#EAF7EF' : SURFACE)
        .borderRadius(12)
        .margin({ left: 4 })
        .onClick(() => {
          if (this.configured && this.client !== null && !this.client.isConnected()) this.client.reconnectNow()
          this.settingsOpen = true
        })
    }
      .width('100%')
      .height(60)
      .padding({ left: 16, right: 12 })
  }

  /** Connection settings moved off the chat page into one compact sheet. */
  @Builder
  SettingsOverlay() {
    Stack({ alignContent: Alignment.Center }) {
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor('#66000000')
        .onClick(() => { this.settingsOpen = false })
      Column({ space: 10 }) {
        Row() {
          Text('连接设置')
            .fontSize(19)
            .fontWeight(FontWeight.Medium)
            .fontColor(INK)
          Blank()
          Text('关闭')
            .fontSize(13)
            .fontColor(SUB)
            .padding({ left: 10, right: 4, top: 4, bottom: 4 })
            .onClick(() => { this.settingsOpen = false })
        }
          .width('100%')
        Text(`当前状态：${this.pillLabel()}${this.activeHost === '' ? '' : ` · ${this.activeHost}`}`)
          .width('100%')
          .fontSize(12)
          .fontColor(SUB)
        Text(this.buildCandidates().length === 0 ? '还没有填写电脑地址。' : `候选地址：${this.buildCandidates().join('  →  ')}`)
          .width('100%')
          .fontSize(11)
          .lineHeight(17)
          .fontColor(SUB)
        if (this.lastFailure !== '' || this.connectionDetail !== '') {
          Text(`上次原因：${this.lastFailure !== '' ? this.lastFailure : this.connectionDetail}`)
            .width('100%')
            .fontSize(11)
            .lineHeight(17)
            .fontColor(DANGER)
        }
        TextInput({ text: this.endpoint, placeholder: '主地址，例如 192.168.1.100:17381' })
          .height(48)
          .fontSize(14)
          .fontColor(INK)
          .placeholderColor(SUB)
          .backgroundColor(SURFACE)
          .borderRadius(14)
          .padding({ left: 14, right: 14 })
          .onChange((value: string) => { this.endpoint = value })
        TextInput({ text: this.fallback, placeholder: '备用地址（可留空），例如 https://域名' })
          .height(48)
          .fontSize(14)
          .fontColor(INK)
          .placeholderColor(SUB)
          .backgroundColor(SURFACE)
          .borderRadius(14)
          .padding({ left: 14, right: 14 })
          .onChange((value: string) => { this.fallback = value })
        TextInput({ text: this.token, placeholder: '配对令牌' })
          .type(InputType.Password)
          .height(48)
          .fontSize(14)
          .fontColor(INK)
          .placeholderColor(SUB)
          .backgroundColor(SURFACE)
          .borderRadius(14)
          .padding({ left: 14, right: 14 })
          .onChange((value: string) => { this.token = value })
        Button('保存并连接')
          .width('100%')
          .height(46)
          .borderRadius(15)
          .fontSize(15)
          .fontWeight(FontWeight.Medium)
          .backgroundColor(INK)
          .fontColor(Color.White)
          .enabled((this.endpoint.trim() !== '' || this.fallback.trim() !== '') && this.token.trim() !== '')
          .onClick(() => { this.saveAndConnect() })
        Row({ space: 8 }) {
          Button(this.connection === '已连接' ? '连接正常' : '立即重连')
            .layoutWeight(1)
            .height(42)
            .borderRadius(14)
            .fontSize(13)
            .backgroundColor(SURFACE)
            .fontColor(INK)
            .enabled(this.connection !== '已连接')
            .onClick(() => { if (this.connection !== '已连接') this.client?.reconnectNow() })
          Button('手动同步')
            .layoutWeight(1)
            .height(42)
            .borderRadius(14)
            .fontSize(13)
            .backgroundColor(SURFACE)
            .fontColor(INK)
            .onClick(() => { this.manualSync() })
        }
          .width('100%')
        if (this.notice !== '') {
          Text(this.notice)
            .width('100%')
            .fontSize(11)
            .lineHeight(17)
            .fontColor(SUB)
        }
      }
        .width('92%')
        .padding(18)
        .backgroundColor(Color.White)
        .borderRadius(22)
    }
      .width('100%')
      .height('100%')
  }

  /** A sent photo: drawn from the host's copy, so it survives a reconnect and a restart. */
  @Builder
  PhotoCard(att: BlockAttachment) {
    Stack() {
      if (att.localUri !== undefined && att.localUri !== '') {
        Image(att.localUri)
          .width(200)
          .height(photoHeightOf(att))
          .objectFit(ImageFit.Cover)
          .borderRadius(16)
          .backgroundColor(SURFACE)
      } else if (this.thumbPath(att.attachmentId) !== '') {
        Image(this.thumbPath(att.attachmentId))
          .width(200)
          .height(photoHeightOf(att))
          .objectFit(ImageFit.Cover)
          .borderRadius(16)
          .backgroundColor(SURFACE)
      } else if (this.thumbErrors.has(att.attachmentId)) {
        // Never leave a silent grey box: name the picture and say the preview failed.
        Column({ space: 4 }) {
          Text(att.name === undefined ? '图片' : att.name)
            .fontSize(12)
            .fontColor(INK)
            .maxLines(2)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
          Text('预览没取回来')
            .fontSize(10)
            .fontColor(SUB)
        }
          .width(200)
          .constraintSize({ minHeight: 72 })
          .padding(10)
          .backgroundColor(SURFACE)
          .borderRadius(16)
          .alignItems(HorizontalAlign.Start)
      } else {
        Stack() {
          LoadingProgress()
            .width(20)
            .height(20)
            .color('#C0C0C8')
        }
          .width(200)
          .height(photoHeightOf(att))
          .backgroundColor(SURFACE_DEEP)
          .borderRadius(16)
      }
    }
      .onAppear(() => { void this.loadThumb(att) })
      // The thumbnail loads on its own; this is what makes the card a way to open the picture.
      .onClick(() => { void this.openAttachment(att) })
  }

  /** A sent document: name, extension and size. Nothing to preview, so it stays a chip. */
  @Builder
  FileCard(att: BlockAttachment) {
    Row({ space: 10 }) {
      Text(extensionOf(attachmentName(att)))
        .width(38)
        .height(38)
        .textAlign(TextAlign.Center)
        .fontSize(10)
        .fontWeight(FontWeight.Medium)
        .fontColor(INK)
        .backgroundColor(Color.White)
        .borderRadius(10)
      Column({ space: 2 }) {
        Text(attachmentName(att))
          .fontSize(13)
          .fontColor(INK)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
        Text(sizeLabel(att.bytes === undefined ? 0 : att.bytes))
          .fontSize(10)
          .fontColor(SUB)
      }
        .alignItems(HorizontalAlign.Start)
    }
      .padding({ left: 8, right: 14, top: 8, bottom: 8 })
      .backgroundColor(SURFACE)
      .borderRadius(14)
      .constraintSize({ maxWidth: 240 })
      // A file card has nothing to render inline, so tapping it is the only way in.
      .onClick(() => { void this.openAttachment(att) })
  }

  private thumbPath(attachmentId: string): string {
    const hit = this.thumbs.get(attachmentId)
    return hit === undefined ? '' : hit
  }

  private async loadThumb(att: BlockAttachment): Promise<void> {
    if (att.localUri !== undefined || att.attachmentId.startsWith('local-')) return
    const cache = this.thumbCache
    if (cache === null || this.thumbs.has(att.attachmentId) || this.thumbErrors.has(att.attachmentId)) return
    try {
      const path = await cache.ensure(att.attachmentId, att.mediaType === undefined ? 'image/jpeg' : att.mediaType)
      const next = new Map<string, string>()
      this.thumbs.forEach((value: string, key: string) => { next.set(key, value) })
      next.set(att.attachmentId, path)
      this.thumbs = next
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const next = new Map<string, string>()
      this.thumbErrors.forEach((value: string, key: string) => { next.set(key, value) })
      next.set(att.attachmentId, message)
      this.thumbErrors = next
      this.notice = `图片预览没取回来：${message}`
    }
  }

  /**
   * Open one attachment in the overlay. The bytes live on the computer, so the frame is drawn
   * as `loading` with the file's own name before the request starts — a tap that shows nothing
   * for two seconds reads as a broken card, not a slow one.
   *
   * A failure closes the overlay and says why in the page's own notice line. Swallowing it
   * would leave the user tapping a card that never explains itself.
   */
  private async openAttachment(att: BlockAttachment): Promise<void> {
    const title = attachmentName(att)
    const meta = sizeLabel(att.bytes === undefined ? 0 : att.bytes)
    if (att.localUri !== undefined && att.localUri !== '') {
      this.preview = { kind: 'image', title: title, meta: meta, uri: att.localUri, path: '', text: '' }
      this.previewOpen = true
      return
    }
    this.preview = { kind: 'loading', title: title, meta: meta, uri: '', path: '', text: '' }
    this.previewOpen = true
    const cache = this.thumbCache
    if (cache === null) {
      this.closePreview()
      this.notice = '附件缓存还没准备好，稍后再点一次'
      return
    }
    try {
      const path = await cache.ensureFile(
        att.attachmentId,
        att.mediaType === undefined ? '' : att.mediaType,
        title
      )
      const uri = fileUri.getUriFromPath(path)
      if (att.kind === 'image') {
        this.preview = { kind: 'image', title: title, meta: meta, uri: uri, path: path, text: '' }
        return
      }
      if (isTextLike(title)) {
        this.preview = {
          kind: 'text',
          title: title,
          meta: meta,
          uri: uri,
          path: path,
          text: readTextHead(path, TEXT_PREVIEW_LIMIT)
        }
        return
      }
      // Honest degradation: the file IS here, the phone simply has no viewer for this format.
      // Its bytes are on disk and the overlay offers both "save" and "open with another app".
      this.preview = {
        kind: 'other',
        title: title,
        meta: meta,
        uri: uri,
        path: path,
        text: '这种格式手机里没有内置预览，文件已经下载到本机缓存'
      }
    } catch (error) {
      this.closePreview()
      const message = error instanceof Error ? error.message : String(error)
      this.notice = `打不开这个附件：${message}`
    }
  }

  /**
   * Copy the open attachment wherever the system save dialog points. No `copyFile`: the target
   * is a picker URI, not necessarily a path this process may hand to a path-based API, so the
   * bytes are copied by hand in 64 KiB blocks.
   *
   * A cancelled dialog returns an empty array and is not an error — saying "保存失败" because
   * the user changed their mind would be wrong.
   */
  private async savePreview(): Promise<void> {
    const title = this.preview.title
    const path = this.preview.path
    if (path === '') {
      this.notice = '文件还没取回来，稍后再试'
      return
    }
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext
      const documentPicker = new picker.DocumentViewPicker(context)
      const targets = await documentPicker.save({ newFileNames: [title] })
      if (targets.length === 0) return
      copyTo(path, targets[0])
      this.notice = `已保存到手机：${title}`
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.notice = `保存失败：${message}`
    }
  }

  /**
   * Hand the file to whatever app claims it. The sandbox URI is only readable by the receiver
   * because of FLAG_AUTH_READ_URI_PERMISSION; without the flag the file opens as "not found".
   *
   * Failing here must not spoil the save path: a phone with no PDF reader is a normal phone,
   * and it still gets a real message instead of a dead button.
   */
  private async openWithOther(): Promise<void> {
    const path = this.preview.path
    if (path === '') {
      this.notice = '文件还没取回来，稍后再试'
      return
    }
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext
      await context.startAbility({
        action: 'ohos.want.action.viewData',
        uri: fileUri.getUriFromPath(path),
        type: mimeOf(this.preview.title),
        flags: wantConstant.Flags.FLAG_AUTH_READ_URI_PERMISSION
      })
    } catch (_) {
      this.notice = '手机上没有能打开这种文件的应用，可以先保存'
    }
  }

  private closePreview(): void {
    this.previewOpen = false
    // Reset the content too, so a stale image cannot flash behind the next `loading` frame.
    this.preview = { kind: 'none', title: '', meta: '', uri: '', path: '', text: '' }
  }

  /** One capsule style for every overlay action, so the row never grows a second look. */
  @Builder
  PreviewAction(label: string, run: () => void) {
    Text(label)
      .fontSize(12)
      .fontColor(Color.White)
      .padding({ left: 10, right: 10, top: 6, bottom: 6 })
      .backgroundColor('#33FFFFFF')
      .borderRadius(14)
      .onClick(run)
  }

  /** The one overlay for all three kinds; `preview.kind` picks the body. */
  @Builder
  PreviewOverlay() {
    Stack({ alignContent: Alignment.Center }) {
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor('#E6000000')
        .onClick(() => { this.closePreview() })
      Column({ space: 10 }) {
        Row({ space: 8 }) {
          Column({ space: 2 }) {
            Text(this.preview.title)
              .fontSize(14)
              .fontColor(Color.White)
              .maxLines(1)
              .textOverflow({ overflow: TextOverflow.Ellipsis })
            if (this.preview.meta !== '') {
              Text(this.preview.meta)
                .fontSize(10)
                .fontColor('#AAFFFFFF')
            }
          }
            .alignItems(HorizontalAlign.Start)
            .layoutWeight(1)
          this.PreviewAction('保存', () => { void this.savePreview() })
          if (this.preview.kind === 'other') {
            this.PreviewAction('其他应用', () => { void this.openWithOther() })
          }
          this.PreviewAction('关闭', () => { this.closePreview() })
        }
          .width('100%')
        if (this.preview.kind === 'image') {
          Image(this.preview.uri)
            .width('100%')
            .layoutWeight(1)
            .objectFit(ImageFit.Contain)
            .borderRadius(10)
        } else if (this.preview.kind === 'text') {
          Scroll() {
            Text(this.preview.text)
              .width('100%')
              .fontSize(12)
              .lineHeight(18)
              .fontColor('#EEEEF0')
              .textAlign(TextAlign.Start)
          }
            .width('100%')
            .layoutWeight(1)
            .scrollBar(BarState.Auto)
        } else if (this.preview.kind === 'other') {
          Column({ space: 10 }) {
            Text(this.preview.text)
              .fontSize(13)
              .lineHeight(20)
              .fontColor('#DDDDE0')
              .textAlign(TextAlign.Center)
            Text(this.preview.meta)
              .fontSize(11)
              .fontColor(SUB)
          }
            .width('100%')
            .layoutWeight(1)
            .justifyContent(FlexAlign.Center)
        } else {
          Column({ space: 10 }) {
            LoadingProgress()
              .width(24)
              .height(24)
              .color('#C0C0C8')
            Text('正在取回文件…')
              .fontSize(12)
              .fontColor('#AAAAAA')
          }
            .width('100%')
            .layoutWeight(1)
            .justifyContent(FlexAlign.Center)
        }
      }
        .width('92%')
        .height('86%')
        .padding(16)
        .borderRadius(18)
        .backgroundColor('#141418')
    }
      .width('100%')
      .height('100%')
  }

  @Builder
  MessageRow(item: MobileBlock) {
    if (item.kind === 'notice') {
      Text(item.text)
        .width('100%')
        .textAlign(TextAlign.Center)
        .fontSize(11)
        .fontColor(SUB)
        .margin({ top: 6, bottom: 6 })
    } else if (item.kind === 'user') {
      Row() {
        Blank()
        Column({ space: 5 }) {
          if (item.attachments !== undefined && item.attachments.length > 0) {
            ForEach(item.attachments, (att: BlockAttachment) => {
              if (att.kind === 'image') {
                this.PhotoCard(att)
              } else {
                this.FileCard(att)
              }
            }, (att: BlockAttachment) => att.attachmentId)
          }
          if (bubbleText(item) !== '') {
            Text(bubbleText(item))
              .maxLines(200)
              .fontSize(15)
              .lineHeight(23)
              .fontColor(INK)
              .copyOption(CopyOptions.LocalDevice)
              .padding({ left: 14, right: 14, top: 10, bottom: 10 })
              .backgroundColor(SURFACE)
              .borderRadius(18)
              .gesture(LongPressGesture().onAction(() => { this.copyText(bubbleText(item)) }))
          }
          if (item.localState === 'sending') {
            Text('发送中…')
              .fontSize(10)
              .fontColor(SUB)
          } else if (item.localState === 'queued') {
            Text('待发送')
              .fontSize(10)
              .fontColor(ACCENT)
          } else if (item.localState === 'failed') {
            Text('未发出 · 点按重试')
              .fontSize(11)
              .fontColor(DANGER)
              .padding({ top: 1, bottom: 2 })
              .onClick(() => { void this.retryBlock(item) })
          }
        }
          .alignItems(HorizontalAlign.End)
          .constraintSize({ maxWidth: '82%' })
      }
        .width('100%')
        .justifyContent(FlexAlign.End)
        .margin({ top: 6, bottom: 6 })
    } else {
      Row({ space: 8 }) {
        Stack() {
          Text(this.name.substring(0, 1))
            .fontSize(12)
            .fontColor(Color.White)
        }
          .width(26)
          .height(26)
          .borderRadius(9)
          .linearGradient({ angle: 135, colors: [[ACCENT, 0], ['#8A6BF0', 1]] })
          .margin({ top: 2 })
        Column({ space: 6 }) {
          if (item.attachments !== undefined && item.attachments.length > 0) {
            ForEach(item.attachments, (att: BlockAttachment) => {
              if (att.kind === 'image') {
                this.PhotoCard(att)
              } else {
                this.FileCard(att)
              }
            }, (att: BlockAttachment) => att.attachmentId)
          }
          if (bubbleText(item) !== '' || item.running === true) {
            Text(bubbleText(item) === '' && item.running ? '……' : bubbleText(item))
              .maxLines(2000)
              .fontSize(15)
              .lineHeight(24)
              .fontColor(INK)
              .copyOption(CopyOptions.LocalDevice)
              .gesture(LongPressGesture().onAction(() => { this.copyText(bubbleText(item)) }))
          }
          if (item.interrupted === true) {
            Text('已停止')
              .fontSize(11)
              .fontColor(SUB)
          }
        }
          .alignItems(HorizontalAlign.Start)
          .layoutWeight(1)
      }
        .width('100%')
        .alignItems(VerticalAlign.Top)
        .margin({ top: 10, bottom: 10 })
    }
  }

  @Builder
  Welcome() {
    Column({ space: 8 }) {
      Text('你好，我是阿岚')
        .fontSize(26)
        .fontWeight(FontWeight.Medium)
        .fontColor(INK)
      Text('文字、图片、文件都可以发过来。')
        .fontSize(13)
        .fontColor(SUB)
      Row({ space: 8 }) {
        this.Suggestion('今天有什么安排？')
        this.Suggestion('帮我看看这张图')
      }
        .margin({ top: 18 })
    }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
      .margin({ top: 96 })
  }

  @Builder
  Suggestion(label: string) {
    Text(label)
      .fontSize(12)
      .fontColor(SUB)
      .padding({ left: 12, right: 12, top: 8, bottom: 8 })
      .backgroundColor(SURFACE)
      .borderRadius(12)
      .onClick(() => { this.onDraftChange(label) })
  }

  @Builder
  TrayItemCard(item: TrayItem) {
    Stack({ alignContent: Alignment.TopEnd }) {
      if (item.kind === 'image') {
        Image(item.uri)
          .width(62)
          .height(62)
          .borderRadius(14)
          .objectFit(ImageFit.Cover)
          .backgroundColor(SURFACE_DEEP)
      } else {
        Column({ space: 2 }) {
          Text(extensionOf(item.name))
            .fontSize(11)
            .fontWeight(FontWeight.Medium)
            .fontColor(INK)
          Text(sizeLabel(item.size))
            .fontSize(9)
            .fontColor(SUB)
        }
          .width(62)
          .height(62)
          .justifyContent(FlexAlign.Center)
          .backgroundColor(SURFACE)
          .borderRadius(14)
      }
      Text('×')
        .fontSize(13)
        .fontColor(Color.White)
        .width(18)
        .height(18)
        .textAlign(TextAlign.Center)
        .backgroundColor('#66000000')
        .borderRadius(9)
        .margin({ top: 2, right: 2 })
        .onClick(() => {
          this.tray = this.tray.filter((existing: TrayItem) => existing.key !== item.key)
        })
    }
      .width(62)
      .height(62)
  }

  @Builder
  AttachMenu() {
    Column() {
      this.AttachEntry('相册', '从手机相册里选图片', (): void => { void this.choosePhotos() })
      Divider().color('#F0F0F2').margin({ left: 14, right: 14 })
      this.AttachEntry('拍照', '用相机拍一张', (): void => { void this.shootPhoto() })
      Divider().color('#F0F0F2').margin({ left: 14, right: 14 })
      this.AttachEntry('文件', 'zip、Word、Excel、PPT 都行', (): void => { void this.chooseFiles() })
    }
      .width('100%')
      .backgroundColor(Color.White)
      .borderRadius(18)
      .shadow({ radius: 24, color: '#1A000000', offsetY: 6 })
      .margin({ bottom: 8 })
  }

  @Builder
  AttachEntry(title: string, hint: string, run: () => void) {
    Row() {
      Column({ space: 2 }) {
        Text(title)
          .fontSize(14)
          .fontColor(INK)
        Text(hint)
          .fontSize(11)
          .fontColor(SUB)
      }
        .alignItems(HorizontalAlign.Start)
        .layoutWeight(1)
      Text('›')
        .fontSize(18)
        .fontColor('#C4C4C9')
    }
      .width('100%')
      .padding({ left: 16, right: 16, top: 12, bottom: 12 })
      .onClick(run)
  }

  @Builder
  Composer() {
    Column({ space: 8 }) {
      if (this.attachOpen) {
        this.AttachMenu()
      }
      if (this.tray.length > 0) {
        List({ space: 8 }) {
          ForEach(this.tray, (item: TrayItem) => {
            ListItem() {
              this.TrayItemCard(item)
            }
          }, (item: TrayItem) => item.key)
        }
          .listDirection(Axis.Horizontal)
          .height(62)
          .width('100%')
          .scrollBar(BarState.Off)
      }
      Column({ space: 2 }) {
        TextArea({ text: this.draft, placeholder: this.running ? '输入要打断插入的新指令…' : '和阿岚说点什么…' })
          .width('100%')
          .constraintSize({ minHeight: 44, maxHeight: 132 })
          .fontSize(15)
          .fontColor(INK)
          .placeholderColor(SUB)
          .backgroundColor(Color.Transparent)
          .padding({ left: 12, right: 12, top: 10, bottom: 4 })
          .onChange((value: string) => { this.onDraftChange(value) })
          .onFocus(() => {
            if (this.stickToBottom) setTimeout((): void => { this.scroller.scrollEdge(Edge.Bottom) }, 350)
          })
        Row({ space: 8 }) {
          Stack() {
            Text('+')
              .fontSize(22)
              .fontColor(INK)
              .fontWeight(FontWeight.Regular)
          }
            .width(34)
            .height(34)
            .borderRadius(17)
            .backgroundColor(Color.White)
            .onClick(() => { this.attachOpen = !this.attachOpen })
          if (this.tray.length > 0) {
            Text(`${this.tray.length} 个附件`)
              .fontSize(11)
              .fontColor(SUB)
          }
          if (this.outboxCount > 0) {
            Text(`待发 ${this.outboxCount}`)
              .fontSize(10)
              .fontColor(ACCENT)
          }
          Blank()
          if (this.running) {
            Text(this.uploading ? '发送中…' : '打断插入')
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .fontColor(Color.White)
              .padding({ left: 14, right: 14, top: 9, bottom: 9 })
              .backgroundColor(this.canInterject() ? ACCENT : '#D3D3D8')
              .borderRadius(16)
              .onClick(() => { void this.sendDraft('interject') })
            Text('■ 停止')
              .fontSize(12)
              .fontColor(INK)
              .padding({ left: 12, right: 12, top: 9, bottom: 9 })
              .backgroundColor(Color.White)
              .borderRadius(16)
              .onClick(() => { this.stopTurn() })
          } else {
            Stack() {
              if (this.uploading) {
                LoadingProgress()
                  .width(18)
                  .height(18)
                  .color(Color.White)
              } else {
                Text('↑')
                  .fontSize(19)
                  .fontWeight(FontWeight.Medium)
                  .fontColor(Color.White)
              }
            }
              .width(34)
              .height(34)
              .borderRadius(17)
              .backgroundColor(this.canSend() ? INK : '#D3D3D8')
              .onClick(() => { void this.sendDraft('prompt') })
          }
        }
          .width('100%')
          .padding({ left: 8, right: 8, bottom: 6 })
      }
        .backgroundColor(SURFACE)
        .borderRadius(24)
        .padding({ left: 4, right: 4, top: 4 })
    }
      .width('100%')
      .padding({ left: 12, right: 12, top: 4, bottom: 10 })
  }

  private canSend(): boolean {
    return !this.uploading && !this.running && (this.draft.trim() !== '' || this.tray.length > 0)
  }

  private canInterject(): boolean {
    return !this.uploading && (this.draft.trim() !== '' || this.tray.length > 0)
  }

  @Builder
  ChatPage() {
    Column() {
      this.Header()
      if (this.statusToast !== '') {
        Text(this.statusToast)
          .width('100%')
          .maxLines(2)
          .fontSize(11)
          .lineHeight(17)
          .fontColor(ACCENT)
          .textAlign(TextAlign.Center)
          .padding({ left: 18, right: 18, top: 6, bottom: 6 })
          .backgroundColor(ACCENT_SOFT)
      }
      Stack({ alignContent: Alignment.Bottom }) {
        List({ scroller: this.scroller }) {
          if (this.messages.length === 0) {
            ListItem() {
              this.Welcome()
            }
          }
          ForEach(this.messages, (item: MobileBlock) => {
            ListItem() {
              this.MessageRow(item)
            }
          }, (item: MobileBlock) => `${item.key}:${item.text.length}:${item.running ? 1 : 0}:${item.localState === undefined ? '' : item.localState}:${item.interrupted === true ? 1 : 0}`)
          ListItem() {
            Column().height(12)
          }
        }
          .width('100%')
          .height('100%')
          .scrollBar(BarState.Off)
          .padding({ left: 16, right: 16 })
          .onScrollIndex((_start: number, end: number, _center: number) => {
            const atBottom = this.messages.length === 0 || end >= this.messages.length - 1
            this.stickToBottom = atBottom
            this.showJump = !atBottom && this.messages.length > 2
          })
          .onReachEnd(() => {
            this.stickToBottom = true
            this.showJump = false
          })
        if (this.showJump) {
          Text('↓ 回到底部')
            .fontSize(11)
            .fontColor(ACCENT)
            .padding({ left: 12, right: 12, top: 7, bottom: 7 })
            .backgroundColor(Color.White)
            .borderRadius(15)
            .shadow({ radius: 12, color: '#22000000', offsetY: 3 })
            .margin({ bottom: 10 })
            .onClick(() => { this.jumpToBottom() })
        }
      }
        .layoutWeight(1)
        .width('100%')
      if (this.notice !== '') {
        Text(this.notice)
          .width('100%')
          .maxLines(3)
          .fontSize(11)
          .lineHeight(17)
          .fontColor(this.notice.startsWith('已保存') || this.notice.startsWith('已复制') || this.notice.startsWith('离线') || this.notice.startsWith('正在同步') ? SUB : DANGER)
          .padding({ left: 20, right: 20, top: 4, bottom: 6 })
      }
      this.Composer()
    }
      .width('100%')
      .height('100%')
  }

  build() {
    Stack() {
      Column() {
        if (this.configured) {
          this.ChatPage()
        } else {
          this.SetupPage()
        }
      }
        .width('100%')
        .height('100%')
        .backgroundColor(Color.White)
      if (this.previewOpen) {
        this.PreviewOverlay()
      }
      if (this.settingsOpen) {
        this.SettingsOverlay()
      }
    }
      .width('100%')
      .height('100%')
  }
}

/** What is left of a bubble once the `[图片] …` / `[文件] …` labels are drawn as media. */
function visibleText(text: string): string {
  const kept: string[] = []
  for (const line of text.split('\n')) {
    if (line.startsWith('[图片] ') || line.startsWith('[文件] ')) continue
    kept.push(line)
  }
  return kept.join('\n').trim()
}

/** The text one bubble shows. Labels are hidden only when the media that replaces them is there. */
function bubbleText(item: MobileBlock): string {
  const hasMedia = item.attachments !== undefined && item.attachments.length > 0
  return hasMedia ? visibleText(item.text) : item.text
}

function copyBlock(item: MobileBlock): MobileBlock {
  const next: MobileBlock = { key: item.key, kind: item.kind, text: item.text, running: item.running }
  if (item.response === true) next.response = true
  if (item.interrupted === true) next.interrupted = true
  if (item.attachments !== undefined) next.attachments = item.attachments
  return next
}

function copyBlockWithState(item: MobileBlock, state: string, at: number): MobileBlock {
  const next: MobileBlock = { key: item.key, kind: item.kind, text: item.text, running: item.running }
  if (item.response === true) next.response = true
  if (item.interrupted === true) next.interrupted = true
  if (item.attachments !== undefined) next.attachments = item.attachments
  next.localState = state
  next.localAt = at
  return next
}

/** Mirror the host's attachment label lines so the optimistic bubble matches its echo exactly. */
function attachmentBubble(text: string, attachments: BlockAttachment[]): string {
  if (attachments.length === 0) return text
  const labels: string[] = []
  for (const att of attachments) {
    const name = att.name === undefined ? '附件' : att.name
    labels.push(`${att.kind === 'image' ? '[图片]' : '[文件]'} ${name}`)
  }
  return text === '' ? labels.join('\n') : `${text}\n${labels.join('\n')}`
}

function jpegName(name: string): string {
  return `${name.replace(/\.[^.]+$/, '')}.jpg`
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve: () => void) => {
    setTimeout(() => { resolve() }, ms)
  })
}

/** Fixed width, height follows the real aspect ratio so a portrait photo is not cropped. */
function photoHeightOf(att: BlockAttachment): number {
  const width = att.width === undefined ? 0 : att.width
  const height = att.height === undefined ? 0 : att.height
  if (width <= 0 || height <= 0) return 150
  return Math.max(110, Math.min(300, Math.round(200 * (height / width))))
}

function attachmentName(att: BlockAttachment): string {
  const raw = att.name === undefined ? '' : att.name
  if (raw === '') return '文件'
  if (!/%[0-9A-Fa-f]{2}/.test(raw)) return raw
  let value = raw
  for (let round = 0; round < 3; round++) {
    if (!/%[0-9A-Fa-f]{2}/.test(value)) break
    const cleaned = value.replace(/%[0-9A-Fa-f]{0,1}$/, '')
    let next = cleaned
    try {
      next = decodeURIComponent(cleaned)
    } catch (_) {
      break
    }
    if (next === value) break
    value = next
  }
  return value
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot < 0 || dot === name.length - 1) return 'FILE'
  const extension = name.substring(dot + 1).toUpperCase()
  return extension.length > 5 ? 'FILE' : extension
}

function isTextLike(name: string): boolean {
  const dot = name.lastIndexOf('.')
  if (dot < 0 || dot === name.length - 1) return false
  return TEXT_SUFFIXES.includes(name.substring(dot + 1).toLowerCase())
}

function readTextHead(path: string, limit: number): string {
  const head = new ArrayBuffer(limit)
  let read = 0
  let truncated = false
  const file = fileIo.openSync(path, fileIo.OpenMode.READ_ONLY)
  try {
    const size = fileIo.statSync(file.fd).size
    truncated = size > limit
    if (size > 0) read = fileIo.readSync(file.fd, head)
  } finally {
    fileIo.closeSync(file)
  }
  const decoder = util.TextDecoder.create('utf-8')
  const text = decoder.decodeToString(new Uint8Array(head, 0, read))
  if (truncated) return `${text}\n\n…（文件较大，这里只显示前 ${limit} 字节）`
  return text
}

const COPY_CHUNK = 65536

function copyTo(source: string, target: string): void {
  const input = fileIo.openSync(source, fileIo.OpenMode.READ_ONLY)
  try {
    const output = fileIo.openSync(target, fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC)
    try {
      const chunk = new ArrayBuffer(COPY_CHUNK)
      let read = fileIo.readSync(input.fd, chunk)
      while (read > 0) {
        fileIo.writeSync(output.fd, read === COPY_CHUNK ? chunk : chunk.slice(0, read))
        read = fileIo.readSync(input.fd, chunk)
      }
    } finally {
      fileIo.closeSync(output)
    }
  } finally {
    fileIo.closeSync(input)
  }
}

function mimeOf(name: string): string {
  const dot = name.lastIndexOf('.')
  if (dot < 0 || dot === name.length - 1) return '*/*'
  const suffix = name.substring(dot + 1).toLowerCase()
  if (suffix === 'pdf') return 'application/pdf'
  if (suffix === 'zip') return 'application/zip'
  if (suffix === 'doc') return 'application/msword'
  if (suffix === 'docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  if (suffix === 'xls') return 'application/vnd.ms-excel'
  if (suffix === 'xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  if (suffix === 'ppt') return 'application/vnd.ms-powerpoint'
  if (suffix === 'pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  if (suffix === 'txt') return 'text/plain'
  if (suffix === 'md') return 'text/markdown'
  if (suffix === 'json') return 'application/json'
  if (suffix === 'mp3') return 'audio/mpeg'
  if (suffix === 'm4a') return 'audio/mp4'
  if (suffix === 'mp4') return 'video/mp4'
  return '*/*'
}

function sizeLabel(bytes: number): string {
  if (bytes <= 0) return '—'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
