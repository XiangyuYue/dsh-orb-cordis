import { common } from '@kit.AbilityKit'
import { KeyboardAvoidMode as UiKeyboardAvoidMode } from '@kit.ArkUI'
import { ConnectionStore } from '../mobile/ConnectionStore'
import { MobileBlock, OrbClient, ServerEvent, VoiceAudioClip } from '../mobile/OrbClient'
import { VoicePlayer } from '../mobile/VoicePlayer'
import { clearReplyNotification, notifyReply } from '../mobile/ReplyNotifier'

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
  @StorageLink('appForeground') appForeground: boolean = true
  private readonly scroller: Scroller = new Scroller()
  private connectionStore: ConnectionStore | null = null
  private client: OrbClient | null = null
  private voicePlayer: VoicePlayer | null = null
  /** Addresses to try in order; the fallback is only attempted when the first one fails. */
  private candidates: string[] = []
  private candidateIndex: number = 0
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
    if (state === '连接失败' && this.candidates.length > 1) {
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

  private handleEvent(event: ServerEvent): void {
    if (event.type === 'hello') {
      if (event.protocol !== 1) {
        this.notice = '手机和电脑插件的协议版本不一致，请更新两边。'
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
    if (event.type === 'block' && event.key && event.kind && typeof event.text === 'string') {
      const next: MobileBlock = {
        key: event.key,
        kind: event.kind,
        text: event.text,
        running: event.running === true,
        response: event.response,
        interrupted: event.interrupted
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

  private send(): void {
    const text = this.draft.trim()
    if (text === '' || this.running || this.client === null) return
    if (this.client.sendPrompt(text)) {
      this.draft = ''
      this.notice = ''
    }
  }

  private scrollToBottom(): void {
    setTimeout((): void => {
      this.scroller.scrollEdge(Edge.Bottom)
    }, 30)
  }

  @Builder
  SetupPage() {
    Column({ space: 18 }) {
      Blank()
      Text('岚')
        .width(76)
        .height(76)
        .borderRadius(38)
        .backgroundColor('#F3B5A8')
        .fontColor(Color.White)
        .fontSize(34)
        .fontWeight(FontWeight.Medium)
        .textAlign(TextAlign.Center)
      Text('把阿岚带在身边')
        .fontSize(26)
        .fontWeight(FontWeight.Medium)
        .fontColor('#202321')
      Text('聊天和记忆都留在你的电脑里。\n手机只负责把话送到她那里。')
        .fontSize(14)
        .fontColor('#737873')
        .textAlign(TextAlign.Center)
        .lineHeight(22)
      Column({ space: 12 }) {
        TextInput({ text: this.endpoint, placeholder: '电脑地址，例如 192.168.1.100:17381' })
          .height(50)
          .backgroundColor(Color.White)
          .borderRadius(12)
          .padding({ left: 14, right: 14 })
          .onChange((value: string) => { this.endpoint = value })
        TextInput({ text: this.fallback, placeholder: '备用地址（可留空），例如 https://域名' })
          .height(50)
          .backgroundColor(Color.White)
          .borderRadius(12)
          .padding({ left: 14, right: 14 })
          .onChange((value: string) => { this.fallback = value })
        TextInput({ text: this.token, placeholder: '配对令牌' })
          .type(InputType.Password)
          .height(50)
          .backgroundColor(Color.White)
          .borderRadius(12)
          .padding({ left: 14, right: 14 })
          .onChange((value: string) => { this.token = value })
        Button('连接')
          .width('100%')
          .height(48)
          .borderRadius(12)
          .backgroundColor('#D97762')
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
        .padding(16)
        .backgroundColor('#F0F0ED')
        .borderRadius(18)
      Text('第一行填常用地址；人在外面时把它填成公网域名，家里填局域网 IP。')
        .fontSize(12)
        .fontColor('#929792')
      Blank()
    }
      .width('100%')
      .height('100%')
      .padding({ left: 28, right: 28, top: 28, bottom: 28 })
  }

  @Builder
  Header() {
    Row() {
      Stack() {
        Text(this.name.substring(0, 1))
          .fontSize(18)
          .fontColor(Color.White)
      }
        .width(40)
        .height(40)
        .borderRadius(20)
        .backgroundColor('#F3B5A8')
      Column({ space: 2 }) {
        Text(this.name)
          .fontSize(19)
          .fontWeight(FontWeight.Medium)
          .fontColor('#202321')
        Text(this.activeHost === '' ? this.connection : `${this.connection} · ${this.activeHost}`)
          .fontSize(11)
          .maxLines(1)
          .textOverflow({ overflow: TextOverflow.Ellipsis })
          .fontColor(this.connection === '已连接' ? '#52866B' : '#929792')
      }
        .alignItems(HorizontalAlign.Start)
        .margin({ left: 10 })
      Blank()
      if (this.running) {
        LoadingProgress()
          .width(22)
          .height(22)
          .color('#D97762')
          .margin({ right: 8 })
      }
      if (this.voicePlaying) {
        Text('播报中')
          .fontSize(11)
          .fontColor('#D97762')
          .margin({ right: 4 })
      }
      Button(this.voiceEnabled ? '语音开' : '语音关')
        .fontSize(12)
        .fontColor('#737873')
        .backgroundColor(Color.Transparent)
        .padding(8)
        .onClick(() => {
          this.voiceEnabled = !this.voiceEnabled
          this.voicePlayer?.setEnabled(this.voiceEnabled)
        })
      Button('连接设置')
        .fontSize(12)
        .fontColor('#737873')
        .backgroundColor(Color.Transparent)
        .padding(8)
        .onClick(() => {
          this.client?.stop()
          this.configured = false
        })
    }
      .width('100%')
      .height(64)
      .padding({ left: 16, right: 8 })
  }

  @Builder
  MessageRow(item: MobileBlock) {
    if (item.kind === 'notice') {
      Text(item.text)
        .width('100%')
        .textAlign(TextAlign.Center)
        .fontSize(12)
        .fontColor('#929792')
        .margin({ top: 8, bottom: 8 })
    } else if (item.kind === 'user') {
      Row() {
        Blank()
        Text(item.text)
          .maxLines(100)
          .fontSize(16)
          .lineHeight(24)
          .fontColor('#202321')
          .copyOption(CopyOptions.LocalDevice)
          .padding({ left: 15, right: 15, top: 11, bottom: 11 })
          .backgroundColor('#E9EAE6')
          .borderRadius({ topLeft: 18, topRight: 5, bottomLeft: 18, bottomRight: 18 })
          .constraintSize({ maxWidth: '82%' })
      }
        .width('100%')
        .justifyContent(FlexAlign.End)
        .margin({ top: 8, bottom: 8 })
    } else {
      Row({ space: 10 }) {
        Text(this.name.substring(0, 1))
          .width(28)
          .height(28)
          .borderRadius(14)
          .backgroundColor('#F3B5A8')
          .fontColor(Color.White)
          .fontSize(13)
          .textAlign(TextAlign.Center)
        Text(item.text)
          .maxLines(500)
          .fontSize(16)
          .lineHeight(25)
          .fontColor('#202321')
          .copyOption(CopyOptions.LocalDevice)
          .layoutWeight(1)
          .padding({ top: 1, right: 8 })
      }
        .width('100%')
        .alignItems(VerticalAlign.Top)
        .margin({ top: 12, bottom: 12 })
    }
  }

  @Builder
  ChatPage() {
    Column() {
      this.Header()
      List({ scroller: this.scroller }) {
        if (this.messages.length === 0) {
          ListItem() {
            Column({ space: 12 }) {
              Text('我在呢。')
                .fontSize(24)
                .fontWeight(FontWeight.Medium)
                .fontColor('#30332F')
              Text('接着说就行，我记得前面聊过什么。')
                .fontSize(14)
                .fontColor('#929792')
            }
              .width('100%')
              .margin({ top: 120 })
          }
        }
        ForEach(this.messages, (item: MobileBlock) => {
          ListItem() {
            this.MessageRow(item)
          }
        }, (item: MobileBlock) => `${item.key}:${item.text.length}:${item.running ? 1 : 0}`)
        ListItem() {
          Column().height(20)
        }
      }
        .layoutWeight(1)
        .width('100%')
        .scrollBar(BarState.Off)
        .padding({ left: 16, right: 16 })
      if (this.notice !== '' || this.connectionDetail !== '') {
        Text(this.notice !== '' ? this.notice : this.connectionDetail)
          .width('100%')
          .maxLines(2)
          .fontSize(12)
          .fontColor('#B06454')
          .padding({ left: 18, right: 18, top: 5, bottom: 5 })
      }
      Row({ space: 10 }) {
        TextArea({ text: this.draft, placeholder: '和阿岚说点什么…' })
          .layoutWeight(1)
          .height(54)
          .fontSize(16)
          .backgroundColor('#F0F0ED')
          .borderRadius(18)
          .padding({ left: 15, right: 15, top: 13, bottom: 10 })
          .onChange((value: string) => { this.draft = value })
          .onFocus(() => {
            // The page resizes while the keyboard animates in; scroll again once it has settled.
            setTimeout((): void => { this.scroller.scrollEdge(Edge.Bottom) }, 350)
          })
        if (this.running) {
          Button('停止')
            .width(62)
            .height(46)
            .borderRadius(16)
            .backgroundColor('#E9EAE6')
            .fontColor('#5D625D')
            .onClick(() => this.client?.stopTurn())
        } else {
          Button('发送')
            .width(62)
            .height(46)
            .borderRadius(16)
            .backgroundColor('#D97762')
            .fontColor(Color.White)
            .enabled(this.draft.trim() !== '' && this.connection === '已连接')
            .onClick(() => this.send())
        }
      }
        .width('100%')
        .padding({ left: 14, right: 14, top: 8, bottom: 12 })
    }
      .width('100%')
      .height('100%')
  }

  build() {
    Column() {
      if (this.configured) {
        this.ChatPage()
      } else {
        this.SetupPage()
      }
    }
      .width('100%')
      .height('100%')
      .backgroundColor('#F7F7F5')
  }
}
