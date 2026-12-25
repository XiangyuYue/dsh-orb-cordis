import { common, wantConstant } from '@kit.AbilityKit'
import { KeyboardAvoidMode as UiKeyboardAvoidMode } from '@kit.ArkUI'
import { util } from '@kit.ArkTS'
import { BusinessError, pasteboard } from '@kit.BasicServicesKit'
import { http } from '@kit.NetworkKit'
import { preferences } from '@kit.ArkData'
import { fileIo, fileUri, picker } from '@kit.CoreFileKit'
import { ChatCacheStore, MAX_DRAFT_CHARS, MAX_OUTBOX_ITEMS, OutboxItem } from '../mobile/ChatCacheStore'
import { ConnectionStore } from '../mobile/ConnectionStore'
import { BlockAttachment, MobileBlock, OrbClient, ServerEvent, VoiceAudioClip } from '../mobile/OrbClient'
import { VoicePlayer } from '../mobile/VoicePlayer'
import { ThumbCache } from '../mobile/Attachments'
import { clearReplyNotification, notifyReply } from '../mobile/ReplyNotifier'
import { explainFailure } from '../mobile/Diagnose'
import { uploadAttachment } from '../mobile/Uploader'
import { AvatarStore, AvatarView, AVATAR_PRESET_IDS } from '../mobile/AvatarStore'
import { ChatLook, ChatLookStore } from '../mobile/ChatLookStore'
import { VoiceInputController } from '../mobile/VoiceInputController'
import {
  BlockDropInput,
  MergeSnapshotHooks,
  MergeSnapshotResult,
  MAX_DROPPED_CLIENTS,
  SENDING_TIMEOUT_MS,
  collectInflightBlocks,
  decideBlockDropAction,
  formatFailureNotice,
  mergeInflightIntoBase,
  mergeSnapshotBlocks,
  noticeTone,
  planDisconnectConvergence,
  shouldClearNoticeOnHello,
  shouldIgnoreDraftEcho,
  shouldPreserveRecentDraft
} from '../mobile/ChatMergeLogic'
import { CLOUD_HTTP_BASE, caPathFor } from '../mobile/CloudTls'
import { publishWidgetData, refreshAllForms } from '../entryformability/EntryFormAbility'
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
const OCR_BUSY = '#D9A63C'
const DEFAULT_CHAT_LOOK: ChatLook = { themeMode: 'light', bubbleColor: 'blue', wallpaperPath: '', wallpaperAlpha: 0.16 }
const CHAT_THEME_MODES: string[] = ['light', 'dark', 'system']
const CHAT_BUBBLE_COLORS: string[] = ['blue', 'black', 'green', 'orange', 'purple']
const CHAT_WALLPAPER_ALPHAS: number[] = [0.10, 0.16, 0.25]
const BALL_PALETTES: string[] = ['default', 'ocean', 'sakura', 'mint', 'amber', 'lavender']
const BALL_OPACITIES: number[] = [0.75, 0.88, 1]
const BALL_FONT_SCALES: number[] = [0.9, 1, 1.15]

interface BallStylePatch {
  palette?: string
  panelOpacity?: number
  fontScale?: number
}

interface BallStyleResponse {
  ok?: boolean
  pcOnline?: boolean
  error?: string
}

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
  /** true only while the winning socket is a relay and the home computer is absent. */
  @State private pcOnline: boolean = true
  @State private bridgeMode: boolean = false
  @State private avatarView: AvatarView = { uri: '', kind: '', presetId: '', version: 0 }
  @State private avatarOpen: boolean = false
  @State private avatarBusy: boolean = false
  @State private presetUris: string[] = ['', '', '', '', '', '']
  @State private chatLook: ChatLook = DEFAULT_CHAT_LOOK
  @State private voiceDirect: boolean = false
  @State private voiceActive: boolean = false
  @State private voiceState: string = 'idle'
  @State private voiceDetail: string = ''
  @State private lookHint: string = ''
  @State private ballPalette: string = 'default'
  @State private ballOpacity: number = 1
  @State private ballFontScale: number = 1
  @State private ballBusy: boolean = false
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
  private avatarStore: AvatarStore | null = null
  private chatLookStore: ChatLookStore | null = null
  private voice: VoiceInputController | null = null
  private voicePref: preferences.Preferences | null = null
  private preVoiceDraft: string = ''
  private voiceDetailTimer: number = -1
  private avatarRefreshTimer: number = -1
  private avatarRefreshing: boolean = false
  private avatarRefreshAgain: boolean = false
  private widgetTimer: number = -1
  /** The SDK's system-dark query is not wired yet; 'system' follows light as the safe default. */
  private readonly systemDark: boolean = false
  private outbox: OutboxItem[] = []
  private readonly outgoing: Map<string, OutgoingDraft> = new Map()
  private readonly serverOutgoing: Map<string, string> = new Map()
  /** clientId -> optimistic bubble key (and original text); oldest entries are evicted at 10. */
  private readonly pendingInterjects: Map<string, string> = new Map()
  /** Outcomes already applied once, so late error/block-drop frames cannot restore twice. */
  private readonly handledFailureClients: Set<string> = new Set()
  private readonly handledDropKeys: Set<string> = new Set()
  /** Ids/keys whose block-drop already restored or failed-marked the bubble; next error is swallowed once. */
  private readonly droppedRestoredClients: Set<string> = new Set()
  private droppedRestoredOrder: string[] = []
  private lastDraftProgrammaticAt: number = 0
  private lastDraftBeforeProgrammatic: string = ''
  private draftDirtyAt: number = 0
  private lastImportantNoticeAt: number = 0
  private voiceGen: number = 0
  private voiceSentGen: number = -1
  private lastVoiceTextAt: number = 0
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
    this.setDraftProgrammatic(this.cacheStore.loadDraft(lastSession), false)
    const first = saved.endpoint.trim() !== '' ? saved.endpoint : saved.fallback
    this.voicePlayer = new VoicePlayer(context, first, saved.token, {
      onPlaying: (playing: boolean) => { this.voicePlaying = playing },
      onError: (message: string) => { this.notice = message }
    })
    this.thumbCache = new ThumbCache(context)
    this.chatLookStore = new ChatLookStore(context)
    this.chatLook = this.chatLookStore.load()
    this.avatarStore = new AvatarStore(context, (): string => this.token)
    this.avatarView = this.avatarStore.loadCached()
    void this.refreshAvatar()
    this.voicePref = preferences.getPreferencesSync(context, { name: 'alan_settings' })
    try { this.voiceDirect = this.voicePref.getSync('alan_voice_direct', false) === true } catch (_) { this.voiceDirect = false }
    this.voice = new VoiceInputController(context, {
      onStateChange: (state: string, detail: string): void => { this.onVoiceState(state, detail) },
      onPartial: (text: string): void => { this.onVoiceText(text, false) },
      onFinal: (text: string): void => { this.onVoiceText(text, true) }
    })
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
    this.scheduleWidgetUpdate()
  }

  onForegroundChanged(): void {
    if (!this.appForeground) {
      this.cancelVoice()
      this.flushLocalNow()
      return
    }
    if (this.configured && this.client !== null && !this.client.isConnected()) this.client.reconnectNow()
    if (this.configured) {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext
      refreshAllForms(context)
      this.scheduleWidgetUpdate()
    }
  }

  aboutToDisappear(): void {
    if (this.saveMessagesTimer >= 0) clearTimeout(this.saveMessagesTimer)
    if (this.saveDraftTimer >= 0) clearTimeout(this.saveDraftTimer)
    if (this.statusTimer >= 0) clearTimeout(this.statusTimer)
    if (this.sessionSyncTimer >= 0) clearTimeout(this.sessionSyncTimer)
    if (this.widgetTimer >= 0) clearTimeout(this.widgetTimer)
    if (this.voiceDetailTimer >= 0) clearTimeout(this.voiceDetailTimer)
    if (this.avatarRefreshTimer >= 0) clearTimeout(this.avatarRefreshTimer)
    this.saveMessagesTimer = -1
    this.saveDraftTimer = -1
    this.statusTimer = -1
    this.sessionSyncTimer = -1
    this.widgetTimer = -1
    this.voiceDetailTimer = -1
    this.avatarRefreshTimer = -1
    this.voice?.cancel()
    this.voice?.release()
    this.voiceActive = false
    if (this.configured) this.publishWidgetNow()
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

  /** lastGood → primary → fallback → cloud, deduplicated. The saved LAN address stays first. */
  private buildCandidates(): string[] {
    const configured: string[] = []
    const primary = this.endpoint.trim()
    const fallback = this.fallback.trim()
    const cloud = CLOUD_HTTP_BASE.trim()
    for (const raw of [primary, fallback, cloud]) {
      if (raw !== '' && !configured.includes(raw)) configured.push(raw)
    }
    const lastGood = this.cacheStore === null ? '' : this.cacheStore.getLastGoodEndpoint()
    // Only prefer lastGood while it is still one of the configured addresses; editing an address
    // must not keep racing an obsolete endpoint first.
    const list: string[] = []
    if (lastGood !== '' && configured.includes(lastGood)) list.push(lastGood)
    for (const raw of configured) {
      if (!list.includes(raw)) list.push(raw)
    }
    return list
  }

  private connect(): void {
    this.notice = ''
    this.lastFailure = ''
    this.connectionDetail = ''
    const candidates = this.buildCandidates()
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext
    const token = this.token.trim()
    if (candidates.length === 0 || token === '') {
      this.connection = '未配置'
      return
    }
    if (this.client === null) {
      this.client = new OrbClient(candidates, token, {
        onEvent: (event: ServerEvent) => { this.handleEvent(event) },
        onState: (state: string, detail: string) => { this.onClientState(state, detail) },
        onPcOnline: (online: boolean, bridge: boolean) => { this.onPcAvailability(online, bridge) }
      }, context)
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
      this.scheduleWidgetUpdate()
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
      this.pcOnline = true
      this.bridgeMode = false
      this.scheduleWidgetUpdate()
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
      this.scheduleWidgetUpdate()
      // No live turn is visible while disconnected; this also lets the user queue a normal
      // offline prompt instead of being stuck behind an interject button that cannot send.
      this.running = false
      if (detail !== '') {
        this.connectionDetail = detail
        this.lastFailure = detail
      }
      this.handleDisconnectInflight()
      // The HTTP probe explains a bare socket failure asynchronously; it never blocks the race.
      void this.diagnose()
      return
    }
    if (state === '未配置' || state === '未连接') {
      this.connection = state
      this.activeHost = ''
      this.scheduleWidgetUpdate()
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

  private onPcAvailability(online: boolean, bridge: boolean): void {
    this.pcOnline = online
    this.bridgeMode = bridge
    if (online) void this.flushOutbox()
    this.scheduleWidgetUpdate()
  }

  private hint(message: string): void {
    this.notice = message
    this.lookHint = message
    this.showStatus(message)
  }

  private async refreshAvatar(): Promise<void> {
    const store = this.avatarStore
    if (store === null) return
    if (this.avatarRefreshing) { this.avatarRefreshAgain = true; return }
    this.avatarRefreshing = true
    try {
      const view = await store.refresh()
      if (view.uri !== '' || view.kind !== '') this.avatarView = view
    } catch (_) {
      // Keep the cached avatar on any background refresh failure.
    } finally {
      this.avatarRefreshing = false
      if (this.avatarRefreshAgain) { this.avatarRefreshAgain = false; void this.refreshAvatar() }
    }
  }

  private scheduleAvatarRefresh(): void {
    if (this.avatarRefreshTimer >= 0) clearTimeout(this.avatarRefreshTimer)
    this.avatarRefreshTimer = setTimeout(() => {
      this.avatarRefreshTimer = -1
      void this.refreshAvatar()
    }, 350)
  }

  private openAvatarPicker(): void {
    this.avatarOpen = true
    this.lookHint = ''
    this.presetUris = ['', '', '', '', '', '']
    void this.loadPresetUris()
    void this.refreshAvatar()
  }

  private async loadPresetUris(): Promise<void> {
    const store = this.avatarStore
    if (store === null) return
    const next: string[] = []
    for (const id of AVATAR_PRESET_IDS) {
      let uri = ''
      try { uri = await store.fetchPresetUri(id) } catch (_) { uri = '' }
      next.push(uri)
    }
    this.presetUris = next
  }

  private async chooseAvatarPreset(id: string): Promise<void> {
    const store = this.avatarStore
    if (store === null || this.avatarBusy) return
    this.avatarBusy = true
    try {
      const view = await store.selectPreset(id)
      this.avatarView = view
      this.hint('已更换阿岚头像')
    } catch (error) {
      this.hint('更换头像失败：' + (error instanceof Error ? error.message : String(error)))
    } finally { this.avatarBusy = false }
  }

  private async chooseAvatarImage(): Promise<void> {
    const store = this.avatarStore
    if (store === null || this.avatarBusy) return
    this.avatarBusy = true
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext
      const picked = await pickPhotos(context)
      if (picked.length === 0) return
      const raw = readBytes(picked[0].uri)
      const jpeg = await toJpeg(raw)
      const view = await store.uploadCustomImage(new Uint8Array(jpeg), 'image/jpeg')
      this.avatarView = view
      this.avatarOpen = false
      this.hint('已上传自定义头像')
    } catch (error) {
      let message = error instanceof Error ? error.message : String(error)
      if (message.indexOf('4MB') >= 0 || message.indexOf('4MiB') >= 0) message = '图片过大，请选择小于 4MB 的图片'
      this.hint('上传头像失败：' + message)
    } finally { this.avatarBusy = false }
  }

  private onVoiceState(state: string, detail: string): void {
    this.voiceState = state
    this.voiceActive = state === 'starting' || state === 'listening' || state === 'finishing'
    if (state === 'error') {
      let message = detail === '' ? '语音识别失败，请重试' : detail
      if (message.indexOf('权限') >= 0 || message.indexOf('麦克风') >= 0) {
        message = message + '；请到系统设置开启阿岚的麦克风权限'
      }
      this.voiceDetail = message
      this.notice = message
      this.showStatus(message)
      if (this.voiceDetailTimer >= 0) clearTimeout(this.voiceDetailTimer)
      this.voiceDetailTimer = setTimeout(() => {
        this.voiceDetailTimer = -1
        this.voiceDetail = ''
      }, 5000)
      return
    }
    if (state === 'idle') {
      if (this.voiceDetailTimer < 0) this.voiceDetail = ''
      return
    }
    if (this.voiceDetailTimer >= 0) { clearTimeout(this.voiceDetailTimer); this.voiceDetailTimer = -1 }
    this.voiceDetail = detail
  }

  private setDraftFromVoice(value: string): void {
    this.setDraftProgrammatic(value, false)
  }

  private onVoiceText(text: string, finalText: boolean): void {
    // Once this voice segment has been sent, late partial/final callbacks must never overwrite draft.
    if (this.voiceSentGen === this.voiceGen) return
    const joined = joinVoiceText(this.preVoiceDraft, text)
    if (joined === '') return
    this.lastVoiceTextAt = Date.now()
    this.setDraftFromVoice(joined)
    if (finalText && this.voiceDirect && joined.trim() !== '') {
      const mode = this.running && this.pcOnline !== false ? 'interject' : 'prompt'
      void this.sendDraft(mode, true)
    } else if (finalText) {
      this.notice = '语音已识别填入输入框，确认后点发送'
    }
  }

  private toggleMic(): void {
    const voice = this.voice
    if (voice === null) return
    if (voice.isActive()) { voice.finish(); return }
    this.voiceGen += 1
    this.preVoiceDraft = this.draft
    this.voiceDetail = ''
    if (this.voiceDetailTimer >= 0) { clearTimeout(this.voiceDetailTimer); this.voiceDetailTimer = -1 }
    this.voiceState = 'starting'
    this.voiceActive = true
    void voice.start().then((ok: boolean): void => {
      if (ok) return
      let message = this.voiceDetail === '' ? '无法启动语音输入，请到系统设置开启阿岚的麦克风权限' : this.voiceDetail
      if (message.indexOf('系统设置') < 0 && (message.indexOf('权限') >= 0 || message.indexOf('麦克风') >= 0)) {
        message = message + '；请到系统设置开启阿岚的麦克风权限'
      }
      this.voiceDetail = message
      this.notice = message
      this.showStatus(message)
    })
  }

  private cancelVoice(): void {
    // Invalidate any late callbacks of the cancelled segment until the next toggleMic starts a new gen.
    this.voiceSentGen = this.voiceGen
    this.voice?.cancel()
    this.voiceActive = false
    this.voiceState = 'idle'
    if (this.voiceDetailTimer >= 0) clearTimeout(this.voiceDetailTimer)
    this.voiceDetailTimer = -1
    this.voiceDetail = ''
  }

  private setVoiceDirect(value: boolean): void {
    this.voiceDirect = value
    try {
      if (this.voicePref === null) this.voicePref = preferences.getPreferencesSync(this.getUIContext().getHostContext() as common.UIAbilityContext, { name: 'alan_settings' })
      this.voicePref.putSync('alan_voice_direct', value)
      this.voicePref.flush().catch(() => {})
    } catch (_) { /* in-memory preference still governs this session */ }
  }

  private saveChatLook(theme: string, bubble: string, alpha: number): void {
    const store = this.chatLookStore
    if (store === null) return
    try { this.chatLook = store.save(theme, bubble, alpha); this.hint('聊天外观已更新') } catch (error) { this.hint('保存聊天外观失败：' + (error instanceof Error ? error.message : String(error))) }
  }

  private selectChatTheme(mode: string): void { this.saveChatLook(mode, this.chatLook.bubbleColor, this.chatLook.wallpaperAlpha) }
  private selectBubbleColor(color: string): void { this.saveChatLook(this.chatLook.themeMode, color, this.chatLook.wallpaperAlpha) }
  private selectWallpaperAlpha(alpha: number): void { this.saveChatLook(this.chatLook.themeMode, this.chatLook.bubbleColor, alpha) }

  private async chooseWallpaper(): Promise<void> {
    const store = this.chatLookStore
    if (store === null) return
    let tempPath = ''
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext
      const picked = await pickPhotos(context)
      if (picked.length === 0) return
      let sourceUri = picked[0].uri
      if (picked[0].bytes > 8 * 1024 * 1024) {
        const jpeg = await toJpeg(readBytes(sourceUri))
        tempPath = `${context.cacheDir}/alan-wallpaper-${Date.now()}.jpg`
        const file = fileIo.openSync(tempPath, fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC)
        try { fileIo.writeSync(file.fd, jpeg) } finally { fileIo.closeSync(file) }
        sourceUri = fileUri.getUriFromPath(tempPath)
      }
      this.chatLook = store.setWallpaperFromUri(sourceUri)
      this.hint('聊天壁纸已更新')
    } catch (error) {
      this.hint('设置壁纸失败：' + (error instanceof Error ? error.message : String(error)))
    } finally {
      if (tempPath !== '') { try { fileIo.unlinkSync(tempPath) } catch (_) { /* temp already gone */ } }
    }
  }

  private clearWallpaper(): void {
    const store = this.chatLookStore
    if (store === null) return
    try { this.chatLook = store.clearWallpaper(); this.hint('已清除聊天壁纸') } catch (error) { this.hint('清除壁纸失败：' + (error instanceof Error ? error.message : String(error))) }
  }

  private pageBackground(): string {
    return this.chatLookStore === null ? '#F5F6F8' : this.chatLookStore.pageColors(this.chatLook, this.systemDark).pageBg
  }
  private textPrimary(): string {
    return this.chatLookStore === null ? '#1B1D22' : this.chatLookStore.pageColors(this.chatLook, this.systemDark).textMain
  }
  private textSecondary(): string {
    return this.chatLookStore === null ? '#6B7280' : this.chatLookStore.pageColors(this.chatLook, this.systemDark).textSub
  }
  private inputBackground(): string {
    return this.chatLookStore === null ? '#FFFFFF' : this.chatLookStore.pageColors(this.chatLook, this.systemDark).inputBg
  }
  private chatIsDark(): boolean {
    return this.chatLook.themeMode === 'dark' || (this.chatLook.themeMode === 'system' && this.systemDark)
  }
  private userBubbleBackground(): string {
    return this.chatLookStore === null ? '#1D6FEB' : this.chatLookStore.userBubbleStyle(this.chatLook, this.chatIsDark()).bg
  }
  private userBubbleText(): string {
    return this.chatLookStore === null ? '#FFFFFF' : this.chatLookStore.userBubbleStyle(this.chatLook, this.chatIsDark()).text
  }
  private wallpaperUri(): string {
    return this.chatLookStore === null ? '' : this.chatLookStore.wallpaperImageUri(this.chatLook)
  }

  private useBallPalette(value: string): void {
    const patch: BallStylePatch = { palette: value }
    void this.sendBallStyle(patch)
  }
  private useBallOpacity(value: number): void {
    const patch: BallStylePatch = { panelOpacity: value }
    void this.sendBallStyle(patch)
  }
  private useBallFontScale(value: number): void {
    const patch: BallStylePatch = { fontScale: value }
    void this.sendBallStyle(patch)
  }

  /** Patch only the field the user changed; the bridge validates/clamps and forwards to the PC. */
  private async sendBallStyle(patch: BallStylePatch): Promise<void> {
    if (this.ballBusy) return
    this.ballBusy = true
    const context = this.getUIContext().getHostContext() as common.UIAbilityContext
    const url = `${CLOUD_HTTP_BASE}/ball-style`
    const headers: Record<string, string> = {
      'Authorization': `Bearer ${this.token}`,
      'Content-Type': 'application/json'
    }
    const options: http.HttpRequestOptions = {
      method: http.RequestMethod.POST,
      header: headers,
      extraData: JSON.stringify(patch),
      expectDataType: http.HttpDataType.STRING,
      connectTimeout: 5000,
      readTimeout: 5000
    }
    const cp = caPathFor(context, url)
    if (cp !== '') options.caPath = cp
    const request = http.createHttp()
    try {
      const response = await request.request(url, options)
      const code = response.responseCode
      let body: BallStyleResponse = {}
      if (typeof response.result === 'string' && response.result.trim() !== '') {
        try { body = JSON.parse(response.result) as BallStyleResponse } catch (_) { body = {} }
      }
      if (code === 200 && body.ok === true) {
        if (patch.palette !== undefined) this.ballPalette = patch.palette
        if (patch.panelOpacity !== undefined) this.ballOpacity = patch.panelOpacity
        if (patch.fontScale !== undefined) this.ballFontScale = patch.fontScale
        this.hint('电脑悬浮球样式已下发')
      } else if ((code === 200 && body.ok === false && body.pcOnline === false) || code === 503) {
        this.hint('电脑离线，暂时不能修改电脑悬浮球（请电脑在线时再改）')
      } else if (code === 401) {
        this.hint('配对令牌无效，无法修改电脑悬浮球')
      } else {
        const reason = body.error === undefined || body.error === '' ? '电脑悬浮球未生效，请确认电脑在线后重试' : body.error
        this.hint('电脑悬浮球样式未生效：' + reason)
      }
    } catch (error) {
      this.hint('电脑悬浮球修改失败：' + (error instanceof Error ? error.message : String(error)))
    } finally {
      request.destroy()
      this.ballBusy = false
    }
  }

  private scheduleWidgetUpdate(): void {
    if (this.widgetTimer >= 0) clearTimeout(this.widgetTimer)
    this.widgetTimer = setTimeout(() => {
      this.widgetTimer = -1
      this.publishWidgetNow()
    }, 1000)
  }

  private widgetStatusText(): string {
    if (this.connection === '已连接') return this.pcOnline === false && this.bridgeMode ? '已连服务器 · 电脑离线' : '阿岚在线'
    if (this.connection === '连接中') return '正在连接…'
    return '未连接'
  }

  private publishWidgetNow(): void {
    if (!this.configured) return
    try {
      const context = this.getUIContext().getHostContext() as common.UIAbilityContext
      const now = new Date()
      const hour = now.getHours() < 10 ? `0${now.getHours()}` : `${now.getHours()}`
      const minute = now.getMinutes() < 10 ? `0${now.getMinutes()}` : `${now.getMinutes()}`
      publishWidgetData(context, this.widgetStatusText(), widgetSummary(this.messages), `${hour}:${minute}`)
    } catch (_) { /* the home-screen snapshot is best effort */ }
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
        const reason = await explainFailure(target, this.token, this.getUIContext().getHostContext() as common.UIAbilityContext)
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

  private setDraftProgrammatic(v: string, syncPersist: boolean = false): void {
    const old = this.draft
    const bounded = v.length > MAX_DRAFT_CHARS ? v.substring(0, MAX_DRAFT_CHARS) : v
    this.draft = bounded
    this.lastDraftBeforeProgrammatic = old
    this.lastDraftProgrammaticAt = Date.now()
    if (bounded.trim() !== '') this.draftDirtyAt = Date.now()
    if (syncPersist) {
      if (this.saveDraftTimer >= 0) { clearTimeout(this.saveDraftTimer); this.saveDraftTimer = -1 }
      this.cacheStore?.saveDraft(this.sessionId, bounded)
    } else {
      this.schedulePersistDraft()
    }
  }

  private setImportantNotice(text: string): void {
    this.notice = text
    this.lastImportantNoticeAt = Date.now()
  }

  private noticeColor(): string {
    const tone = noticeTone(this.notice)
    if (tone === 'danger') return DANGER
    if (tone === 'warning') return '#B8510C'
    return this.textSecondary()
  }

  private onDraftChange(value: string): void {
    if (value === this.draft) return
    if (shouldIgnoreDraftEcho(value, this.draft, this.lastDraftBeforeProgrammatic, Date.now() - this.lastDraftProgrammaticAt)) return
    if (value.length > MAX_DRAFT_CHARS) {
      this.draft = value.substring(0, MAX_DRAFT_CHARS)
      this.notice = `单条草稿最多保留 ${MAX_DRAFT_CHARS} 字，超出部分已截断。`
    } else {
      this.draft = value
    }
    if (this.draft.trim() !== '') this.draftDirtyAt = Date.now()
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
        if (client === null || !client.canDeliverPrompt()) break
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

  /** Snapshot merge delegates to pure mergeSnapshotBlocks (30s sending timeout, baseline-protected). */
  private mergeSnapshot(server: MobileBlock[], base: MobileBlock[]): MobileBlock[] {
    const hooks: MergeSnapshotHooks<MobileBlock, OutboxItem> = {
      copyServer: (item: MobileBlock): MobileBlock => copyBlock(item),
      copyWithState: (item: MobileBlock, state: string, at: number): MobileBlock => copyBlockWithState(item, state, at),
      fromOutbox: (item: OutboxItem): MobileBlock => this.outboxBlock(item),
      hasOutboxKey: (key: string): boolean => this.outbox.some((entry: OutboxItem) => entry.key === key),
      wasKnownBeforeSend: (localKey: string, serverKey: string): boolean => this.wasKnownBeforeSend(localKey, serverKey),
      matchesOutgoing: (local: MobileBlock, serverText: string): boolean => this.matchesOutgoing(local, serverText),
      onMatched: (local: MobileBlock, matchKey: string): void => {
        const record = this.outgoing.get(local.key)
        if (record === undefined) return
        record.serverKey = matchKey
        this.removeOutboxByClient(record.clientId)
        if (local.localState === 'accepted') {
          this.sendBaselines.delete(record.clientId)
          this.outgoing.delete(record.key)
        } else {
          this.serverOutgoing.set(matchKey, local.key)
        }
      },
      onTimeout: (local: MobileBlock): void => {
        const record = this.outgoing.get(local.key)
        if (record !== undefined) {
          this.markOutboxFailed(record.clientId)
          this.sendBaselines.delete(record.clientId)
        }
        for (const item of this.outbox) {
          if (item.key === local.key) this.markOutboxFailed(item.clientId)
        }
      }
    }
    const merged: MergeSnapshotResult<MobileBlock> = mergeSnapshotBlocks<MobileBlock, OutboxItem>(
      server, base, this.outbox, this.sessionId, Date.now(), SENDING_TIMEOUT_MS, hooks)
    if (merged.timedOutCount > 0) {
      this.setImportantNotice('有消息长时间未收到电脑回执，已标为未发出，点按气泡可重试')
    }
    return merged.blocks
  }

  private handleEvent(event: ServerEvent): void {
    if (event.type === 'avatar-changed') {
      this.scheduleAvatarRefresh()
      return
    }
    if (event.type === 'bridge-status') {
      const online = event.pcOnline !== false
      this.pcOnline = online
      if (event.bridge === true) this.bridgeMode = true
      if (online) void this.flushOutbox()
      this.scheduleWidgetUpdate()
      return
    }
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
      this.droppedRestoredClients.clear()
      this.droppedRestoredOrder = []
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
    this.pcOnline = event.pcOnline !== false
    this.bridgeMode = event.bridge === true
    this.name = event.name ?? '阿岚'
    const nextSession = event.sessionId ?? ''
    let merged: MobileBlock[]
    if (nextSession !== this.sessionId) {
      // Never mix two sessions in one list, but keep local in-flight bubbles and fresh restored drafts.
      this.cacheStore?.saveMessages(this.sessionId, this.messages)
      this.cacheStore?.saveDraft(this.sessionId, this.draft)
      const inflight = this.retainInflightOnSessionChange()
      this.sessionId = nextSession
      this.cacheStore?.setLastSessionId(nextSession)
      const cached = this.cacheStore === null ? [] : this.cacheStore.loadMessages(nextSession)
      const base = mergeInflightIntoBase(this.withOutboxBlocks(cached, nextSession), inflight)
      this.loadSessionDraftPreservingRecent(nextSession)
      merged = this.mergeSnapshot(event.messages ?? [], base)
    } else {
      this.cacheStore?.setLastSessionId(nextSession)
      merged = this.mergeSnapshot(event.messages ?? [], this.messages)
    }
    this.updateMessages(merged)
    this.running = event.running === true
    this.voicePlayer?.sync(event.audio ?? [])
    if (shouldClearNoticeOnHello(this.notice, this.lastImportantNoticeAt, Date.now())) this.notice = ''
    if (!this.initialHelloHandled) {
      this.initialHelloHandled = true
      this.stickToBottom = true
      this.scrollToBottom(true)
    } else {
      this.scrollToBottom(false)
    }
    this.scheduleWidgetUpdate()
    void this.flushOutbox()
  }

  private retainInflightOnSessionChange(): MobileBlock[] {
    const inflight = collectInflightBlocks(this.messages)
    const keepLocalKeys: Set<string> = new Set()
    const keepClientIds: Set<string> = new Set()
    for (const b of inflight) {
      keepLocalKeys.add(b.key)
      keepClientIds.add(b.key)
      const rec = this.outgoing.get(b.key)
      if (rec !== undefined) {
        keepLocalKeys.add(rec.key)
        keepClientIds.add(rec.clientId)
      }
    }
    for (const item of this.outbox) {
      if (item.localState !== 'sending') continue
      keepLocalKeys.add(item.key)
      keepClientIds.add(item.clientId)
      const rec = this.outgoing.get(item.key)
      if (rec !== undefined) {
        keepLocalKeys.add(rec.key)
        keepClientIds.add(rec.clientId)
      }
    }
    const dropOut: string[] = []
    this.outgoing.forEach((rec: OutgoingDraft, k: string) => {
      if (!keepLocalKeys.has(k) && !keepClientIds.has(rec.clientId)) dropOut.push(k)
    })
    for (const k of dropOut) this.outgoing.delete(k)
    const dropServer: string[] = []
    this.serverOutgoing.forEach((localKey: string, serverKey: string) => {
      if (!keepLocalKeys.has(localKey)) dropServer.push(serverKey)
    })
    for (const sk of dropServer) this.serverOutgoing.delete(sk)
    const dropBase: string[] = []
    this.sendBaselines.forEach((_: string[], cid: string) => {
      if (!keepClientIds.has(cid)) dropBase.push(cid)
    })
    for (const cid of dropBase) this.sendBaselines.delete(cid)
    this.pendingInterjects.clear()
    this.handledFailureClients.clear()
    this.handledDropKeys.clear()
    this.droppedRestoredClients.clear()
    this.droppedRestoredOrder = []
    return inflight
  }

  private loadSessionDraftPreservingRecent(nextSession: string): void {
    const loaded = this.cacheStore === null ? '' : this.cacheStore.loadDraft(nextSession)
    const lastActivity = Math.max(this.lastDraftProgrammaticAt, this.draftDirtyAt)
    if (shouldPreserveRecentDraft(this.draft, loaded, Date.now() - lastActivity)) {
      this.setDraftProgrammatic(this.draft, true)
      this.cacheStore?.saveDraft(nextSession, this.draft)
    } else {
      this.setDraftProgrammatic(loaded, true)
    }
  }

  private handleDisconnectInflight(): void {
    const plan = planDisconnectConvergence(this.outbox, this.messages)
    if (!plan.hadSending) return
    this.failOutboxSending()
    const failedKeys: Set<string> = new Set(plan.failedBubbleKeys)
    const list: MobileBlock[] = []
    let changed = false
    for (const item of this.messages) {
      if (item.kind === 'user' && item.localState === 'sending' && failedKeys.has(item.key)) {
        list.push(copyBlockWithState(item, 'failed', item.localAt === undefined ? Date.now() : item.localAt))
        changed = true
      } else {
        list.push(item)
      }
    }
    if (changed) this.updateMessages(list)
    const orphanKeys: string[] = []
    const orphanClients: string[] = []
    this.outgoing.forEach((rec: OutgoingDraft, k: string) => {
      if (rec.serverKey === '') {
        orphanKeys.push(k)
        orphanClients.push(rec.clientId)
      }
    })
    for (const k of orphanKeys) this.outgoing.delete(k)
    for (const cid of orphanClients) {
      this.sendBaselines.delete(cid)
      this.pendingInterjects.delete(cid)
    }
    this.setImportantNotice('连接已断开：未确认发出的消息已标为「未发出」，点气泡可重试')
  }

  private switchSession(nextSession: string): void {
    if (nextSession === this.sessionId) return
    this.cacheStore?.saveMessages(this.sessionId, this.messages)
    this.cacheStore?.saveDraft(this.sessionId, this.draft)
    const inflight = this.retainInflightOnSessionChange()
    this.sessionId = nextSession
    this.cacheStore?.setLastSessionId(nextSession)
    this.running = false
    const cached = this.cacheStore === null ? [] : this.cacheStore.loadMessages(nextSession)
    const base = mergeInflightIntoBase(this.withOutboxBlocks(cached, nextSession), inflight)
    this.loadSessionDraftPreservingRecent(nextSession)
    this.updateMessages(this.mergeSnapshot([], base))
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
    // An ack is a correlation frame, not a command to clear UI state. Ignore unknown ids.
    if (record === undefined && !this.pendingInterjects.has(clientId) && (index < 0 || this.outbox[index].localState !== 'sending')) return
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
    // Streaming token snapshots never touch the home-screen card. Only a completed block
    // (or a new user block) schedules the debounced plain-text summary.
    if (next.kind !== 'assistant' || next.running !== true) this.scheduleWidgetUpdate()
    this.scrollToBottom(false)
  }

  /**
   * A drop and its accompanying error race over two sockets. Remember both dimensions (server key
   * and clientId) and move the text exactly once: into an EMPTY draft, or keep ONE failed bubble
   * when the user has typed new content. Accepted/error never clear the new draft.
   */
  private rememberDroppedRestored(clientId: string, localKey: string, key: string): void {
    const ids: string[] = []
    if (clientId !== '') ids.push(clientId)
    if (localKey !== '' && !ids.includes(localKey)) ids.push(localKey)
    if (key !== '' && !ids.includes(key)) ids.push(key)
    for (const id of ids) {
      if (!this.droppedRestoredClients.has(id)) {
        this.droppedRestoredClients.add(id)
        this.droppedRestoredOrder.push(id)
      }
    }
    while (this.droppedRestoredOrder.length > MAX_DROPPED_CLIENTS) {
      const oldest = this.droppedRestoredOrder.shift()
      if (oldest !== undefined) this.droppedRestoredClients.delete(oldest)
    }
  }

  private consumeDroppedRestored(candidates: string[]): boolean {
    let hit = false
    for (const id of candidates) {
      if (id !== '' && this.droppedRestoredClients.has(id)) {
        this.droppedRestoredClients.delete(id)
        const at = this.droppedRestoredOrder.indexOf(id)
        if (at >= 0) this.droppedRestoredOrder.splice(at, 1)
        hit = true
      }
    }
    return hit
  }

  private cleanupDroppedTracking(clientId: string, localKey: string, key: string, record: OutgoingDraft | undefined, removeBubble: boolean): void {
    this.handledFailureClients.add(clientId)
    if (localKey !== '') this.handledFailureClients.add(localKey)
    if (key !== '') this.handledFailureClients.add(key)
    if (record !== undefined) {
      this.handledFailureClients.add(record.clientId)
      this.sendBaselines.delete(record.clientId)
      this.pendingInterjects.delete(record.clientId)
      if (record.serverKey !== '') this.serverOutgoing.delete(record.serverKey)
      if (removeBubble) this.outgoing.delete(record.key)
      else record.serverKey = ''
    }
    this.serverOutgoing.delete(key)
    this.pendingInterjects.delete(clientId)
    const stalePending: string[] = []
    this.pendingInterjects.forEach((value: string, client: string) => {
      if (value === localKey || client === clientId) stalePending.push(client)
    })
    for (const client of stalePending) this.pendingInterjects.delete(client)
    if (removeBubble) {
      const keptOutbox = this.outbox.filter((item: OutboxItem) =>
        !(item.clientId === clientId || (localKey !== '' && item.key === localKey) || (record !== undefined && item.clientId === record.clientId)))
      if (keptOutbox.length !== this.outbox.length) {
        this.outbox = keptOutbox
        this.persistOutbox()
      }
    }
  }

  /**
   * Only locally tracked pending user sends are failures. Streaming assistant/reasoning block-drop
   * housekeeping removes that exact key only and never touches draft, notice or failure sets.
   */
  private handleBlockDrop(key: string): void {
    if (key === '' || this.handledDropKeys.has(key)) return
    this.handledDropKeys.add(key)
    let localKey = key
    const mapped = this.serverOutgoing.get(key)
    if (mapped !== undefined && mapped !== '') localKey = mapped
    let record: OutgoingDraft | undefined = this.outgoing.get(localKey)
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
    if (record !== undefined) localKey = record.key

    const list = this.messages.slice()
    let index = list.findIndex((item: MobileBlock) => item.key === key)
    if (index < 0) {
      index = list.findIndex((item: MobileBlock) => item.key === localKey && item.localState !== undefined)
    }
    const removed: MobileBlock | undefined = index >= 0 ? list[index] : undefined
    let localBubbleIndex = list.findIndex((item: MobileBlock) => item.key === localKey && item.localState !== undefined)
    if (localBubbleIndex < 0) localBubbleIndex = list.findIndex((item: MobileBlock) => item.key === key && item.localState !== undefined)

    let clientId = record !== undefined ? record.clientId : ''
    if (clientId === '') {
      for (const item of this.outbox) {
        if (item.key === localKey || item.key === key) { clientId = item.clientId; break }
      }
    }
    if (clientId === '') {
      let foundClient = ''
      this.pendingInterjects.forEach((value: string, client: string) => {
        if (foundClient === '' && (value === localKey || client === key)) foundClient = client
      })
      clientId = foundClient
    }
    if (clientId === '') clientId = localKey !== '' ? localKey : key

    const blockLocalState = removed !== undefined && removed.localState !== undefined ? removed.localState : ''
    const input: BlockDropInput = {
      key: key,
      localKey: localKey,
      clientId: clientId,
      hasRecord: record !== undefined,
      recordText: record !== undefined ? record.text : '',
      recordTrayCount: record !== undefined ? record.tray.length : 0,
      blockFound: removed !== undefined,
      blockKind: removed !== undefined ? removed.kind : '',
      blockLocalState: blockLocalState,
      blockVisibleText: removed !== undefined && removed.kind === 'user' ? visibleText(removed.text) : '',
      draft: this.draft
    }
    const action = decideBlockDropAction(input)

    if (action.kind === 'housekeeping-remove') {
      const kept: MobileBlock[] = []
      let changed = false
      for (const item of list) {
        if (item.key === key) { changed = true; continue }
        kept.push(item)
      }
      if (changed) this.updateMessages(kept)
      return
    }

    if (action.markClientDropped) this.rememberDroppedRestored(clientId, localKey, key)

    if (action.kind === 'restore-draft') {
      const kept: MobileBlock[] = []
      let changed = false
      for (const item of list) {
        if (item.key === key || (item.key === localKey && item.localState !== undefined)) {
          changed = true
          continue
        }
        kept.push(item)
      }
      if (changed) this.updateMessages(kept)
      this.setDraftProgrammatic(action.restoreText, true)
      if (record !== undefined && action.restoreTray && this.tray.length === 0) this.tray = record.tray.slice()
      this.cleanupDroppedTracking(clientId, localKey, key, record, true)
      this.setImportantNotice(action.notice)
      return
    }

    // keep-failed-bubble: keep user's draft untouched and leave ONE retryable failed bubble.
    const now = Date.now()
    if (localBubbleIndex >= 0) {
      const target = list[localBubbleIndex]
      const nextList = list.slice()
      nextList[localBubbleIndex] = copyBlockWithState(target, 'failed', target.localAt === undefined ? now : target.localAt)
      this.updateMessages(nextList)
    } else {
      const text = record !== undefined ? record.text : (removed !== undefined ? removed.text : '')
      if (text !== '') {
        const fallback: MobileBlock = {
          key: localKey !== '' ? localKey : key, kind: 'user', text: text, running: false, localState: 'failed', localAt: now
        }
        if (removed !== undefined && removed.attachments !== undefined) fallback.attachments = removed.attachments
        const nextList = list.slice()
        nextList.push(fallback)
        this.updateMessages(nextList)
      } else if (record !== undefined) {
        this.failBubble(record.key)
      }
    }
    this.cleanupDroppedTracking(clientId, localKey, key, record, false)
    this.markOutboxFailed(clientId)
    if (record !== undefined) this.markOutboxFailed(record.clientId)
    const failedOutIds: string[] = []
    for (const item of this.outbox) {
      if ((item.key === localKey || item.key === key) && item.localState !== 'failed') failedOutIds.push(item.clientId)
    }
    for (const cid of failedOutIds) this.markOutboxFailed(cid)
    this.setImportantNotice(action.notice)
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
    if (clientId !== '') {
      const recEarly = this.findOutgoingByClient(clientId)
      if (this.droppedRestoredClients.has(clientId) || (recEarly !== undefined && this.droppedRestoredClients.has(recEarly.key))) {
        const pendingEarly = this.pendingInterjects.get(clientId)
        const candidates: string[] = [clientId]
        if (pendingEarly !== undefined) candidates.push(pendingEarly)
        if (recEarly !== undefined) {
          candidates.push(recEarly.key)
          candidates.push(recEarly.clientId)
        }
        this.consumeDroppedRestored(candidates)
        return
      }
    }
    const pendingLocal = this.pendingInterjects.get(clientId)
    let record = this.findOutgoingByClient(clientId)
    if (record === undefined && pendingLocal !== undefined) record = this.outgoing.get(pendingLocal)
    const outIndex = this.outbox.findIndex((item: OutboxItem) => item.clientId === clientId)
    const outSending = outIndex >= 0 && this.outbox[outIndex].localState === 'sending'
    // Only a locally known pending/outbox/current send may be failed. A foreign id is ignored.
    if (record === undefined && pendingLocal === undefined && !outSending) return
    if (outSending) {
      this.markOutboxFailed(clientId)
      this.handledFailureClients.add(this.outbox[outIndex].key)
    }
    if (pendingLocal !== undefined) this.pendingInterjects.delete(clientId)
    const handled = record !== undefined ? record.clientId : clientId
    if (this.handledFailureClients.has(handled)) {
      if (this.notice === '' || Date.now() - this.lastImportantNoticeAt >= 8000) {
        this.setImportantNotice(formatFailureNotice(detail))
      }
      return
    }
    this.handledFailureClients.add(handled)
    let localKey = pendingLocal === undefined ? clientId : pendingLocal
    if (record !== undefined) localKey = record.key
    else if (outSending) localKey = this.outbox[outIndex].key
    const targetKey = record !== undefined && record.serverKey !== '' ? record.serverKey : localKey
    this.failBubble(targetKey)
    this.markOutboxFailed(clientId)
    if (record !== undefined) {
      this.handledFailureClients.add(record.clientId)
      this.sendBaselines.delete(record.clientId)
    }
    this.setImportantNotice(formatFailureNotice(detail))
  }

  /** Errors without a matching local clientId never mutate bubbles, outbox or the composer. */
  private markSendingFailed(detail: string, clientId: string = ''): void {
    if (clientId !== '') {
      this.markOneSendingFailed(clientId, detail)
      return
    }
    this.setImportantNotice(formatFailureNotice(detail))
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
  private async sendDraft(mode: string, voiceAuto: boolean = false): Promise<void> {
    this.voiceSentGen = this.voiceGen
    if (this.uploading) return
    const text = this.draft.trim()
    const tray = this.tray.slice()
    if (text === '' && tray.length === 0) return
    const client = this.client
    const connected = client !== null && client.isConnected()
    const pcOffline = connected && client !== null && client.isBridge() && !client.isPcOnline()
    if (mode === 'interject') {
      if (!connected) {
        this.notice = '未连接，打断未发出，文字已保留在输入框'
        return
      }
      if (pcOffline) {
        this.notice = '电脑离线，暂时不能插话'
        this.showStatus('电脑离线，暂时不能插话')
        return
      }
    } else if (!connected || pcOffline) {
      if (tray.length > 0) {
        this.notice = pcOffline ? '电脑离线，附件不能待发，已保留在输入框；电脑上线后再发送。' : '离线时附件不能待发，已保留在输入框；联网后再发送。'
        return
      }
      if (!this.enqueueOutbox(text)) return
      this.setDraftProgrammatic('', false)
      if (pcOffline) {
        this.notice = '电脑离线，已存待发（电脑上线后自动发送）'
        this.showStatus('电脑离线，已存待发（电脑上线后自动发送）')
      }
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
    this.setDraftProgrammatic('', false)
    this.tray = []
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
          const uploaded = await uploadAttachment(this.getUIContext().getHostContext() as common.UIAbilityContext, endpoint, this.token, data, name, mediaType)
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
    if (live.isBridge() && !live.isPcOnline()) {
      this.markSendingFailed(mode === 'interject' ? '电脑离线，暂时不能插话' : '电脑离线，消息未发出，请上线后重试。', key)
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
    else if (voiceAuto) this.setImportantNotice('语音已发送')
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
    this.setDraftProgrammatic(text, false)
    if (tray.length > 0) this.tray = tray
    this.removeMessage(item.key)
    this.outgoing.delete(recordKey)
    if (this.serverOutgoing.get(item.key) !== undefined) this.serverOutgoing.delete(item.key)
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
    if (this.connection === '已连接') return this.pcOnline === false && this.bridgeMode === true ? '已连服务器 · 电脑离线' : '已连接'
    if (this.connection === '连接中') return '连接中…'
    return '未连接'
  }

  private statusColor(): string {
    if (this.connection === '已连接') return this.pcOnline === false && this.bridgeMode === true ? '#B4770A' : ONLINE
    if (this.connection === '连接中') return OCR_BUSY
    return '#B6B8BF'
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
      .fill(this.statusColor())
      .margin({ right: 5 })
  }

  @Builder
  Header() {
    Row() {
      if (this.avatarView.uri !== '') {
        Image(this.avatarView.uri)
          .width(28)
          .height(28)
          .borderRadius(14)
          .objectFit(ImageFit.Cover)
          .onClick(() => { this.openAvatarPicker() })
      } else {
        Stack() {
          Text(this.name.substring(0, 1))
            .fontSize(13)
            .fontWeight(FontWeight.Medium)
            .fontColor('#4450A8')
        }
          .width(28)
          .height(28)
          .borderRadius(14)
          .backgroundColor('#E3E7FF')
          .onClick(() => { this.openAvatarPicker() })
      }
      Column({ space: 2 }) {
        Text(this.name)
          .fontSize(17)
          .fontWeight(FontWeight.Medium)
          .fontColor(this.textPrimary())
        Text(this.connection === '已连接' && this.activeHost !== '' ? this.activeHost : '手机与电脑里的同一个阿岚')
          .fontSize(11)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .fontColor(this.textSecondary())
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
          .fontSize(11)
          .maxLines(1)
          .fontColor(this.statusColor())
      }
        .padding({ left: 9, right: 10, top: 6, bottom: 6 })
        .backgroundColor(this.connection === '已连接' ? (this.pcOnline === false && this.bridgeMode ? '#FFF3DC' : '#EAF7EF') : SURFACE)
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
      Scroll() {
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
        this.AppearanceSettings()
        if (this.notice !== '') {
          Text(this.notice)
            .width('100%')
            .fontSize(11)
            .lineHeight(17)
            .fontColor(SUB)
        }
        }
          .width('100%')
          .padding(18)
          .alignItems(HorizontalAlign.Start)
      }
        .width('92%')
        .constraintSize({ maxHeight: '86%' })
        .backgroundColor(Color.White)
        .borderRadius(22)
        .scrollBar(BarState.Auto)
    }
      .width('100%')
      .height('100%')
  }

  @Builder
  AppearanceSettings() {
    Column({ space: 10 }) {
      Divider().color('#ECECEF')
      Row() {
        Text('阿岚头像').fontSize(14).fontWeight(FontWeight.Medium).fontColor(INK)
        Blank()
        Text('选择或上传头像')
          .fontSize(12).fontColor(ACCENT).padding({ left: 8, right: 4, top: 5, bottom: 5 })
          .onClick(() => { this.openAvatarPicker() })
      }.width('100%').alignItems(VerticalAlign.Center)
      Row() {
        Text('语音直发（说完自动发送）').fontSize(13).fontColor(INK).layoutWeight(1)
        Toggle({ type: ToggleType.Switch, isOn: this.voiceDirect })
          .onChange((isOn: boolean) => { this.setVoiceDirect(isOn) })
      }.width('100%').alignItems(VerticalAlign.Center)
      Text('默认关闭；识别出最终文字后才发送。语音识别在本机完成。').fontSize(10).lineHeight(15).fontColor(SUB)
      Divider().color('#ECECEF')
      Row() {
        Text('阿岚聊天外观').fontSize(14).fontWeight(FontWeight.Medium).fontColor(INK)
        Blank()
        Text(themeModeLabel(this.chatLook.themeMode)).fontSize(11).fontColor(ACCENT)
      }.width('100%')
      if (this.lookHint !== '') {
        Text(this.lookHint).width('100%').fontSize(11).lineHeight(16).fontColor(ACCENT)
      }
      Text('主题').fontSize(12).fontColor(SUB)
      Row({ space: 8 }) {
        ForEach(CHAT_THEME_MODES, (mode: string) => {
          Text(themeModeLabel(mode))
            .fontSize(12)
            .fontColor(this.chatLook.themeMode === mode ? Color.White : INK)
            .padding({ left: 13, right: 13, top: 8, bottom: 8 })
            .backgroundColor(this.chatLook.themeMode === mode ? INK : SURFACE)
            .borderRadius(10)
            .onClick(() => { this.selectChatTheme(mode) })
        }, (mode: string) => mode)
      }.width('100%')
      Text('气泡颜色 · ' + bubbleColorLabel(this.chatLook.bubbleColor)).fontSize(12).fontColor(SUB)
      Row({ space: 12 }) {
        ForEach(CHAT_BUBBLE_COLORS, (color: string) => {
          Text('●')
            .fontSize(25)
            .fontColor(bubbleSwatch(color))
            .padding(2)
            .border({ width: this.chatLook.bubbleColor === color ? 2 : 0, color: INK })
            .borderRadius(16)
            .onClick(() => { this.selectBubbleColor(color) })
        }, (color: string) => color)
      }.width('100%')
      Text('聊天壁纸').fontSize(12).fontColor(SUB)
      Row({ space: 8 }) {
        Text('从相册设置壁纸')
          .fontSize(12).fontColor(Color.White).padding({ left: 12, right: 12, top: 8, bottom: 8 })
          .backgroundColor(INK).borderRadius(10)
          .onClick(() => { void this.chooseWallpaper() })
        Text('清除壁纸')
          .fontSize(12).fontColor(INK).padding({ left: 12, right: 12, top: 8, bottom: 8 })
          .backgroundColor(SURFACE).borderRadius(10)
          .onClick(() => { this.clearWallpaper() })
      }.width('100%')
      Row({ space: 8 }) {
        ForEach(CHAT_WALLPAPER_ALPHAS, (alpha: number) => {
          Text(wallpaperAlphaLabel(alpha))
            .fontSize(11)
            .fontColor(Math.abs(this.chatLook.wallpaperAlpha - alpha) < 0.006 ? Color.White : INK)
            .padding({ left: 10, right: 10, top: 7, bottom: 7 })
            .backgroundColor(Math.abs(this.chatLook.wallpaperAlpha - alpha) < 0.006 ? INK : SURFACE)
            .borderRadius(10)
            .onClick(() => { this.selectWallpaperAlpha(alpha) })
        }, (alpha: number) => alpha.toString())
      }.width('100%')
      Text('壁纸深浅只改变背景透明度；底色、主次文字、输入框与气泡配色均可读。').fontSize(10).lineHeight(15).fontColor(SUB)
      Divider().color('#ECECEF')
      Row() {
        Text('电脑悬浮球外观').fontSize(14).fontWeight(FontWeight.Medium).fontColor(INK)
        Blank()
        Text(this.ballBusy ? '正在下发…' : ballPaletteLabel(this.ballPalette)).fontSize(11).fontColor(ACCENT)
      }.width('100%')
      Text('配色（电脑悬浮球）').fontSize(12).fontColor(SUB)
      Row({ space: 5 }) {
        ForEach(BALL_PALETTES, (palette: string) => {
          Text(ballPaletteLabel(palette))
            .fontSize(11)
            .fontColor(this.ballPalette === palette ? Color.White : INK)
            .padding({ left: 8, right: 8, top: 7, bottom: 7 })
            .backgroundColor(this.ballPalette === palette ? INK : SURFACE)
            .borderRadius(10)
            .enabled(!this.ballBusy)
            .onClick(() => { this.useBallPalette(palette) })
        }, (palette: string) => palette)
      }.width('100%')
      Text('面板透明度（电脑悬浮球）').fontSize(12).fontColor(SUB)
      Row({ space: 8 }) {
        ForEach(BALL_OPACITIES, (value: number) => {
          Text(ballOpacityLabel(value))
            .fontSize(11)
            .fontColor(this.ballOpacity === value ? Color.White : INK)
            .padding({ left: 12, right: 12, top: 7, bottom: 7 })
            .backgroundColor(this.ballOpacity === value ? INK : SURFACE)
            .borderRadius(10)
            .enabled(!this.ballBusy)
            .onClick(() => { this.useBallOpacity(value) })
        }, (value: number) => value.toString())
      }.width('100%')
      Text('字号（电脑悬浮球）').fontSize(12).fontColor(SUB)
      Row({ space: 8 }) {
        ForEach(BALL_FONT_SCALES, (value: number) => {
          Text(ballFontLabel(value))
            .fontSize(11)
            .fontColor(this.ballFontScale === value ? Color.White : INK)
            .padding({ left: 12, right: 12, top: 7, bottom: 7 })
            .backgroundColor(this.ballFontScale === value ? INK : SURFACE)
            .borderRadius(10)
            .enabled(!this.ballBusy)
            .onClick(() => { this.useBallFontScale(value) })
        }, (value: number) => value.toString())
      }.width('100%')
      Text('电脑在线时实时下发并持久化到电脑端；离线会明确提示，不会假装已生效。').fontSize(10).lineHeight(15).fontColor(SUB)
      Divider().color('#ECECEF')
    }
      .width('100%')
      .alignItems(HorizontalAlign.Start)
  }

  @Builder
  AvatarOverlay() {
    Stack({ alignContent: Alignment.Center }) {
      Column()
        .width('100%')
        .height('100%')
        .backgroundColor('#66000000')
        .onClick(() => { this.avatarOpen = false })
      Column({ space: 12 }) {
        Row() {
          Text('阿岚头像').fontSize(19).fontWeight(FontWeight.Medium).fontColor(INK)
          Blank()
          Text('关闭').fontSize(13).fontColor(SUB).padding({ left: 10, right: 4, top: 4, bottom: 4 })
            .onClick(() => { this.avatarOpen = false })
        }.width('100%')
        Text('当前：' + (this.avatarView.kind === 'preset' ? '预置 · ' + avatarPresetLabel(this.avatarView.presetId) : this.avatarView.kind === 'custom' ? '自定义图片' : '内置「岚」字占位'))
          .width('100%').fontSize(12).fontColor(SUB)
        if (this.lookHint !== '') {
          Text(this.lookHint).width('100%').fontSize(11).lineHeight(16).fontColor(ACCENT)
        }
        Grid() {
          ForEach(AVATAR_PRESET_IDS, (id: string, index: number) => {
            GridItem() {
              Column({ space: 5 }) {
                if (this.presetUris[index] !== undefined && this.presetUris[index] !== '') {
                  Image(this.presetUris[index])
                    .width(64).height(64).borderRadius(32).objectFit(ImageFit.Cover)
                    .backgroundColor('#F1F2FF')
                } else {
                  Stack() {
                    Text(avatarPresetLabel(id)).fontSize(12).fontColor('#4450A8')
                  }
                    .width(64).height(64).borderRadius(32).backgroundColor('#E3E7FF')
                }
                Text(avatarPresetLabel(id)).fontSize(11).fontColor(SUB)
              }
                .width('100%')
                .alignItems(HorizontalAlign.Center)
            }
            .onClick(() => { if (!this.avatarBusy) void this.chooseAvatarPreset(id) })
          }, (id: string) => id)
        }
          .width('100%')
          .height(212)
          .columnsTemplate('1fr 1fr 1fr')
          .rowsTemplate('1fr 1fr')
          .columnsGap(8)
          .rowsGap(10)
        Button(this.avatarBusy ? '正在处理…' : '从相册选择图片做头像')
          .width('100%')
          .height(44)
          .borderRadius(14)
          .fontSize(14)
          .fontWeight(FontWeight.Medium)
          .backgroundColor(ACCENT)
          .fontColor(Color.White)
          .enabled(!this.avatarBusy)
          .onClick(() => { void this.chooseAvatarImage() })
        Text('点预置头像即可更换并同步服务端。自定义照片会压缩后上传，最大 4 MiB；过大时请换一张更小的图片。')
          .width('100%').fontSize(10).lineHeight(15).fontColor(SUB)
      }
        .width('90%')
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
              .fontColor(this.userBubbleText())
              .copyOption(CopyOptions.LocalDevice)
              .padding({ left: 14, right: 14, top: 10, bottom: 10 })
              .backgroundColor(this.userBubbleBackground())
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
        if (this.avatarView.uri !== '') {
          Image(this.avatarView.uri)
            .width(32)
            .height(32)
            .borderRadius(16)
            .objectFit(ImageFit.Cover)
            .margin({ top: 2 })
        } else {
          Stack() {
            Text(this.name.substring(0, 1))
              .fontSize(13)
              .fontWeight(FontWeight.Medium)
              .fontColor('#4450A8')
          }
            .width(32)
            .height(32)
            .borderRadius(16)
            .backgroundColor('#E3E7FF')
            .margin({ top: 2 })
        }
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
              .fontColor(this.textPrimary())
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
        .fontColor(this.textPrimary())
      Text('文字、图片、文件都可以发过来。')
        .fontSize(13)
        .fontColor(this.textSecondary())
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
          .fontColor(this.textPrimary())
          .placeholderColor(this.textSecondary())
          .backgroundColor(Color.Transparent)
          .padding({ left: 12, right: 12, top: 10, bottom: 4 })
          .onChange((value: string) => { this.onDraftChange(value) })
          .onFocus(() => {
            if (this.stickToBottom) setTimeout((): void => { this.scroller.scrollEdge(Edge.Bottom) }, 350)
          })
        if (this.voiceActive) {
          Text('正在听，再点结束；也可取消')
            .fontSize(10)
            .fontColor(DANGER)
            .padding({ left: 12, right: 12, bottom: 2 })
        } else if (this.voiceDetail !== '') {
          Text(this.voiceDetail)
            .fontSize(10)
            .lineHeight(15)
            .fontColor(DANGER)
            .padding({ left: 12, right: 12, bottom: 2 })
        }
        Row({ space: 8 }) {
          Stack() {
            Text('+')
              .fontSize(22)
              .fontColor(this.textPrimary())
              .fontWeight(FontWeight.Regular)
          }
            .width(34)
            .height(34)
            .borderRadius(17)
            .backgroundColor(this.inputBackground())
            .onClick(() => { this.attachOpen = !this.attachOpen })
          Stack() {
            Text(this.voiceActive ? '结束' : '麦')
              .fontSize(this.voiceActive ? 11 : 13)
              .fontWeight(FontWeight.Medium)
              .fontColor(this.voiceActive ? Color.White : this.textPrimary())
          }
            .width(34)
            .height(34)
            .borderRadius(17)
            .backgroundColor(this.voiceActive ? DANGER : this.inputBackground())
            .onClick(() => { this.toggleMic() })
          if (this.voiceActive) {
            Text('取消')
              .fontSize(11)
              .fontColor(DANGER)
              .padding({ left: 3, right: 3, top: 6, bottom: 6 })
              .onClick(() => { this.cancelVoice() })
          }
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
              .backgroundColor(this.canSend() ? ACCENT : '#D3D3D8')
              .onClick(() => { void this.sendDraft('prompt') })
          }
        }
          .width('100%')
          .padding({ left: 8, right: 8, bottom: 6 })
      }
        .backgroundColor(this.inputBackground())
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
    Stack({ alignContent: Alignment.TopStart }) {
      if (this.wallpaperUri() !== '') {
        Image(this.wallpaperUri())
          .width('100%')
          .height('100%')
          .objectFit(ImageFit.Cover)
          .opacity(this.chatLook.wallpaperAlpha)
      }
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
          .fontColor(this.noticeColor())
          .padding({ left: 20, right: 20, top: 4, bottom: 6 })
      }
      this.Composer()
    }
      .width('100%')
      .height('100%')
    }
      .width('100%')
      .height('100%')
      .backgroundColor(this.pageBackground())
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
      if (this.avatarOpen) {
        this.AvatarOverlay()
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

/** Speech callbacks carry a cumulative snapshot: replace the spoken region after the pre-voice draft. */
function joinVoiceText(prefix: string, snapshot: string): string {
  const left = prefix.trim()
  const right = snapshot.trim()
  if (left === '') return right
  if (right === '') return left
  return `${left} ${right}`
}

function themeModeLabel(mode: string): string {
  if (mode === 'dark') return '深色'
  if (mode === 'system') return '跟随系统'
  return '浅色'
}

function bubbleSwatch(color: string): string {
  if (color === 'black') return '#222428'
  if (color === 'green') return '#12805C'
  if (color === 'orange') return '#B8510C'
  if (color === 'purple') return '#6C4FE0'
  return '#1D6FEB'
}

function bubbleColorLabel(color: string): string {
  if (color === 'black') return '黑'
  if (color === 'green') return '绿'
  if (color === 'orange') return '橙'
  if (color === 'purple') return '紫'
  return '蓝'
}

function wallpaperAlphaLabel(alpha: number): string {
  if (alpha < 0.13) return '淡 10%'
  if (alpha < 0.21) return '适中 16%'
  return '稍明显 25%'
}

function ballPaletteLabel(value: string): string {
  if (value === 'ocean') return '海蓝'
  if (value === 'sakura') return '樱粉'
  if (value === 'mint') return '薄荷'
  if (value === 'amber') return '琥珀'
  if (value === 'lavender') return '薰衣草'
  return '默认'
}

function ballOpacityLabel(value: number): string { return `${Math.round(value * 100)}%` }
function ballFontLabel(value: number): string { return `${Math.round(value * 100)}%` }

function avatarPresetLabel(id: string): string {
  if (id === 'point') return '点点'
  if (id === 'rice') return '米粒'
  if (id === 'heart') return '比心'
  if (id === 'cheer') return '加油'
  if (id === 'cheeks') return '脸红'
  if (id === 'smile') return '微笑'
  return '预置'
}

/** One bounded plain-text line for the 2x2 home-screen card; no Markdown or attachment labels. */
function widgetPlainText(raw: string): string {
  let text = visibleText(raw)
  text = text.replace(/```[\s\S]*?```/g, ' [代码] ')
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  text = text.replace(/<[^>]+>/g, ' ')
  text = text.replace(/[`*_>#~|]/g, ' ')
  text = text.replace(/\s+/g, ' ').trim()
  if (text.length > 80) text = text.substring(0, 79) + '…'
  return text
}

function widgetSummary(messages: MobileBlock[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const item = messages[i]
    if ((item.kind === 'assistant' || item.kind === 'user') && item.localState === undefined && item.running !== true) {
      const plain = widgetPlainText(bubbleText(item))
      if (plain !== '') return plain
    }
  }
  return ''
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
