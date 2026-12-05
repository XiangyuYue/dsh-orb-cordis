import { common, wantConstant } from '@kit.AbilityKit'
import { KeyboardAvoidMode as UiKeyboardAvoidMode } from '@kit.ArkUI'
import { util } from '@kit.ArkTS'
import { BusinessError } from '@kit.BasicServicesKit'
import { fileIo, fileUri, picker } from '@kit.CoreFileKit'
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
  @State private notice: string = ''
  @State private draft: string = ''
  @State private running: boolean = false
  @State private messages: MobileBlock[] = []
  @State private voiceEnabled: boolean = true
  @State private voicePlaying: boolean = false
  @State private tray: TrayItem[] = []
  @State private attachOpen: boolean = false
  @State private uploading: boolean = false
  /** Downloaded photo paths per attachment id; a new Map is assigned so the bubble redraws. */
  @State private thumbs: Map<string, string> = new Map()
  /** Attachment id → why its preview could not be fetched, so the bubble shows a reason. */
  @State private thumbErrors: Map<string, string> = new Map()
  /** Whether the attachment overlay is on screen; the flag and `preview` move together. */
  @State private previewOpen: boolean = false
  @State private preview: PreviewItem = EMPTY_PREVIEW
  @StorageLink('appForeground') appForeground: boolean = true
  private readonly scroller: Scroller = new Scroller()
  private connectionStore: ConnectionStore | null = null
  private client: OrbClient | null = null
  private voicePlayer: VoicePlayer | null = null
  private thumbCache: ThumbCache | null = null
  /** Addresses to try in order; the fallback is only attempted when the first one fails. */
  private candidates: string[] = []
  private candidateIndex: number = 0
  private activeTarget: string = ''
  private attemptGeneration: number = 0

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
    if (this.configured && (this.client === null || !this.client.isConnected())) this.connect()
  }

  aboutToDisappear(): void {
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

  private connect(): void {
    this.client?.stop()
    this.attemptGeneration += 1
    this.notice = ''
    const candidates: string[] = []
    for (const raw of [this.endpoint, this.fallback]) {
      const value = raw.trim()
      if (value !== '' && !candidates.includes(value)) candidates.push(value)
    }
    this.candidates = candidates
    this.candidateIndex = 0
    if (candidates.length === 0) {
      this.connection = '未配置'
      this.connectionDetail = ''
      return
    }
    this.openCandidate(this.attemptGeneration)
  }

  /** Start the client for the current candidate; a failed attempt hands over to the next one. */
  private openCandidate(generation: number): void {
    const target = this.candidates[this.candidateIndex]
    if (target === undefined) return
    this.client?.stop()
    this.voicePlayer?.configure(target, this.token)
    this.thumbCache?.configure(target, this.token)
    this.activeTarget = target
    this.activeHost = Index.hostOf(target)
    this.connection = '连接中'
    this.connectionDetail = ''
    const client = new OrbClient(target, this.token, {
      onEvent: (event: ServerEvent) => {
        if (generation === this.attemptGeneration) this.handleEvent(event)
      },
      onState: (state: string, detail: string) => this.onClientState(generation, state, detail)
    })
    this.client = client
    client.start()
  }

  private onClientState(generation: number, state: string, detail: string): void {
    if (generation !== this.attemptGeneration) return
    this.connection = state
    this.connectionDetail = detail
    if (state === '连接失败') {
      // The socket error alone says nothing useful; the probe names the cause in one sentence.
      void this.diagnose(generation)
      if (this.candidates.length > 1) {
        // Give the other address a chance before the user has to think about it. A dropped
        // connection that once worked retries the same address instead of silently moving.
        const next = (this.candidateIndex + 1) % this.candidates.length
        setTimeout((): void => {
          if (generation !== this.attemptGeneration) return
          if (this.connection === '已连接') return
          this.candidateIndex = next
          this.openCandidate(generation)
        }, 1200)
      }
    }
  }

  /** Name the cause once the socket gave up; the probe is what turns a bare failure into advice. */
  private async diagnose(generation: number): Promise<void> {
    const target = this.activeTarget
    const reason = await explainFailure(target, this.token)
    if (generation !== this.attemptGeneration || this.connection !== '连接失败') return
    this.connectionDetail = reason
  }

  private handleEvent(event: ServerEvent): void {
    if (event.type === 'hello') {
      if (event.protocol !== OrbClient.protocol) {
        this.notice = `手机和电脑的版本对不上（电脑 ${event.protocol ?? '?'} / 手机 ${OrbClient.protocol}），更新其中一边。`
        this.client?.stop()
        return
      }
      this.name = event.name ?? '阿岚'
      this.sessionId = event.sessionId ?? ''
      this.running = event.running === true
      this.messages = event.messages ?? []
      this.voicePlayer?.sync(event.audio ?? [])
      this.notice = ''
      this.scrollToBottom()
      return
    }
    if (event.type === 'accepted') {
      // The host owns the uploads now, so the composer can drop its copies. Asking for a
      // snapshot right after covers a host that publishes the block before it knows the ids.
      this.tray = []
      this.client?.sync()
      return
    }
    if (event.type === 'block' && event.key && event.kind && typeof event.text === 'string') {
      const next: MobileBlock = {
        key: event.key,
        kind: event.kind,
        text: event.text,
        running: event.running === true,
        response: event.response,
        interrupted: event.interrupted,
        attachments: event.attachments
      }
      const messages = this.messages.slice()
      const index = messages.findIndex((item: MobileBlock) => item.key === next.key)
      if (index >= 0) messages[index] = next
      else messages.push(next)
      this.messages = messages
      if (event.kind === 'assistant' && event.running === false && !this.appForeground) {
        notifyReply(this.name).catch(() => {})
      }
      this.scrollToBottom()
      return
    }
    if (event.type === 'block-drop' && event.key) {
      this.messages = this.messages.filter((item: MobileBlock) => item.key !== event.key)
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
      this.sessionId = event.sessionId ?? ''
      return
    }
    if (event.type === 'reset') {
      this.messages = []
      this.running = false
      return
    }
    if (event.type === 'status') {
      this.notice = event.text ?? ''
      return
    }
    if (event.type === 'error') {
      this.notice = event.message ?? '出错了，请重试。'
    }
  }

  /** Upload every attachment, then hand the host their ids in one prompt. */
  private async send(): Promise<void> {
    const text = this.draft.trim()
    if ((text === '' && this.tray.length === 0) || this.running || this.uploading) return
    const client = this.client
    if (client === null || !client.isConnected()) {
      this.notice = '还没连上，等一下再发。'
      return
    }
    if (this.tray.length === 0) {
      if (client.sendPrompt(text)) {
        this.draft = ''
        this.notice = ''
      }
      return
    }
    this.uploading = true
    const ids: string[] = []
    try {
      for (let index = 0; index < this.tray.length; index++) {
        const item = this.tray[index]
        this.notice = `正在上传 ${index + 1}/${this.tray.length}…`
        const raw = readBytes(item.uri)
        let data = raw
        let mediaType = item.mediaType
        let name = item.name
        if (item.kind === 'image') {
          data = await toJpeg(raw)
          mediaType = 'image/jpeg'
          name = name.replace(/\.[^.]+$/, '') + '.jpg'
        }
        const uploaded = await uploadAttachment(this.activeTarget, this.token, data, name, mediaType)
        ids.push(uploaded.id)
      }
      this.notice = ''
      if (client.sendPrompt(text, ids)) this.draft = ''
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.notice = `附件没发出去：${message}`
    } finally {
      this.uploading = false
    }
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

  private scrollToBottom(): void {
    setTimeout((): void => {
      this.scroller.scrollEdge(Edge.Bottom)
    }, 30)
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
          .onClick(() => {
            this.connectionStore?.save(this.endpoint, this.fallback, this.token)
            this.endpoint = this.endpoint.trim()
            this.fallback = this.fallback.trim()
            this.token = this.token.trim()
            this.configured = true
            this.connect()
          })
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
      Column({ space: 3 }) {
        Text(this.name)
          .fontSize(17)
          .fontWeight(FontWeight.Medium)
          .fontColor(INK)
        Row() {
          this.StatusDot()
          Text(this.activeHost === '' ? this.connection : `${this.connection} · ${this.activeHost}`)
            .fontSize(11)
            .maxLines(1)
            .textOverflow({ overflow: TextOverflow.Ellipsis })
            .fontColor(SUB)
        }
          .width('100%')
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
          .margin({ right: 6 })
      }
      Text(this.voiceEnabled ? '语音' : '静音')
        .fontSize(12)
        .fontColor(this.voiceEnabled ? INK : SUB)
        .padding({ left: 10, right: 10, top: 6, bottom: 6 })
        .backgroundColor(this.voiceEnabled ? SURFACE : Color.Transparent)
        .borderRadius(10)
        .onClick(() => {
          this.voiceEnabled = !this.voiceEnabled
          this.voicePlayer?.setEnabled(this.voiceEnabled)
        })
      Text('设置')
        .fontSize(12)
        .fontColor(SUB)
        .padding({ left: 10, right: 6, top: 6, bottom: 6 })
        .onClick(() => {
          this.client?.stop()
          this.configured = false
        })
    }
      .width('100%')
      .height(60)
      .padding({ left: 16, right: 10 })
  }

  /** A sent photo: drawn from the host's copy, so it survives a reconnect and a restart. */
  @Builder
  PhotoCard(att: BlockAttachment) {
    Stack() {
      if (this.thumbPath(att.attachmentId) !== '') {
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
      // The scrim is a sibling of the card on purpose: only the dark ring around the card
      // closes the preview, so a tap while reading a long text does not dismiss it.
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
          // Saving works for every kind: a picture or a log is just as worth keeping as a pdf.
          this.PreviewAction('保存', () => { void this.savePreview() })
          // Only a format we cannot draw ourselves needs the escape hatch to another app.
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
          // Scroll, not Text alone: a 60 KB log is taller than the screen.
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
          // 她自己也会发附件过来：图和文件画成和「他发的」一样的卡，只是排在文字上面，
          // 不套气泡、不右对齐——助手消息本来就没有气泡，加个气泡会把现有版式撑歪。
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
      .onClick(() => { this.draft = label })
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
        // A horizontal List, not a Scroll: List keeps the first thumbnail against the left edge,
        // so one attachment does not float in the middle of the composer.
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
        TextArea({ text: this.draft, placeholder: '和阿岚说点什么…' })
          .width('100%')
          .constraintSize({ minHeight: 44, maxHeight: 132 })
          .fontSize(15)
          .fontColor(INK)
          .placeholderColor(SUB)
          .backgroundColor(Color.Transparent)
          .padding({ left: 12, right: 12, top: 10, bottom: 4 })
          .onChange((value: string) => { this.draft = value })
          .onFocus(() => {
            // The page resizes while the keyboard animates in; scroll again once it has settled.
            setTimeout((): void => { this.scroller.scrollEdge(Edge.Bottom) }, 350)
          })
        Row() {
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
              .margin({ left: 8 })
          }
          Blank()
          if (this.running) {
            Text('停止')
              .fontSize(13)
              .fontColor(INK)
              .padding({ left: 16, right: 16, top: 9, bottom: 9 })
              .backgroundColor(Color.White)
              .borderRadius(16)
              .onClick(() => this.client?.stopTurn())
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
              .onClick(() => { void this.send() })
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

  @Builder
  ChatPage() {
    Column() {
      this.Header()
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
        }, (item: MobileBlock) => `${item.key}:${item.text.length}:${item.running ? 1 : 0}`)
        ListItem() {
          Column().height(12)
        }
      }
        .layoutWeight(1)
        .width('100%')
        .scrollBar(BarState.Off)
        .padding({ left: 16, right: 16 })
      if (this.notice !== '' || (this.connectionDetail !== '' && this.connection !== '已连接')) {
        Text(this.notice !== '' ? this.notice : this.connectionDetail)
          .width('100%')
          .maxLines(3)
          .fontSize(11)
          .lineHeight(17)
          // 「已保存到手机：xx」这类成功提示不该是红的——那一行一直是告警色，用户会以为它失败了。
          // 没有为它单独加状态：提示语只有这一种前缀是成功，用词是固定的。
          .fontColor(this.notice.startsWith('已保存') ? SUB : DANGER)
          .padding({ left: 20, right: 20, top: 4, bottom: 6 })
      }
      this.Composer()
    }
      .width('100%')
      .height('100%')
  }

  build() {
    // The overlay has to cover the whole page (input bar included), so the page itself becomes
    // the first child of a Stack instead of its root layout.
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

/**
 * The text one bubble shows. Labels are hidden only when the media that replaces them is
 * really there: hiding them without a photo to draw leaves an empty, unexplained gap.
 */
function bubbleText(item: MobileBlock): string {
  const hasMedia = item.attachments !== undefined && item.attachments.length > 0
  return hasMedia ? visibleText(item.text) : item.text
}

/** Fixed width, height follows the real aspect ratio so a portrait photo is not cropped. */
function photoHeightOf(att: BlockAttachment): number {
  const width = att.width === undefined ? 0 : att.width
  const height = att.height === undefined ? 0 : att.height
  if (width <= 0 || height <= 0) return 150
  return Math.max(110, Math.min(300, Math.round(200 * (height / width))))
}

/**
 * The readable name of an attachment. The store keeps a percent-encoded leaf on disk and
 * some older messages quote it verbatim, so decode until it stops changing.
 */
function attachmentName(att: BlockAttachment): string {
  const raw = att.name === undefined ? '' : att.name
  if (raw === '') return '文件'
  if (!/%[0-9A-Fa-f]{2}/.test(raw)) return raw
  let value = raw
  for (let round = 0; round < 3; round++) {
    if (!/%[0-9A-Fa-f]{2}/.test(value)) break
    // The store truncates a long name at 120 characters, which can cut a %XX escape in
    // half; a dangling escape makes decodeURIComponent throw for the whole string.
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

/** Whether the overlay may show this file as text. Unknown suffixes are not guessed at. */
function isTextLike(name: string): boolean {
  const dot = name.lastIndexOf('.')
  if (dot < 0 || dot === name.length - 1) return false
  return TEXT_SUFFIXES.includes(name.substring(dot + 1).toLowerCase())
}

/**
 * The first `limit` bytes of a file as UTF-8 text. Deliberately capped: a log can be megabytes
 * and a phone screen shows a few thousand characters, so reading it all would cost memory and
 * time for nothing. A multi-byte character split by the cap degrades to one replacement glyph.
 */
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
  // A cut file ends mid-sentence; say why instead of letting it look like the whole thing.
  if (truncated) return `${text}\n\n…（文件较大，这里只显示前 ${limit} 字节）`
  return text
}

/** Copy block size: big enough to keep the loop cheap, small enough to bound the buffer. */
const COPY_CHUNK = 65536

/**
 * Bytes from `source` to `target`, both opened here.
 *
 * Why not `fileIo.copyFile`: the destination comes back from the system save dialog as a URI,
 * and whether a path-based copy API accepts that URI is a per-platform detail. Reading and
 * writing explicit blocks works for both a plain path and a picker URI.
 */
function copyTo(source: string, target: string): void {
  const input = fileIo.openSync(source, fileIo.OpenMode.READ_ONLY)
  try {
    const output = fileIo.openSync(target, fileIo.OpenMode.WRITE_ONLY | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC)
    try {
      const chunk = new ArrayBuffer(COPY_CHUNK)
      let read = fileIo.readSync(input.fd, chunk)
      while (read > 0) {
        // Only the bytes actually read: writing the whole buffer would append stale tail bytes.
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

/** The mime a viewer app will match on; the wildcard type when we do not know the suffix. */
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
