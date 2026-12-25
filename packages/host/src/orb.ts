/**
 * NDJSON control plane for the ball, plus the Computer Use session it talks to.
 * The helper never calls the official HTTP API. Messages arrive here and this process calls the host services.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, type Server, type Socket } from 'node:net'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import type { Appearance, ThemePreference } from './appearance.ts'
import { avatarPresetSrc } from './avatar-presets.ts'
import type { ModelCatalog } from './catalog.ts'
import { appendDiaryEntry, chatModeWorkspace, renderClockLine, renderMemoryBlock, renderStyleBlock, syncMemory, writeShortMemory } from './chat-mode.ts'
import { findTics, renderTicNudge } from './tics.ts'
import {
  isSilentReply,
  localClock,
  localDay,
  proactiveCadence,
  readInterests,
  readProactiveSettings,
  readProactiveState,
  renderProactivePrompt,
  wakeTick,
  writeProactiveState,
  type ProactiveCadence,
  type ProactiveSettings,
  type ProactiveState,
  type WakePlan,
} from './proactive.ts'
import { collectFacts, shareUrge, type ShareReading } from './share.ts'
import { cancelRuntimeDownload, isRuntimeDownloadCancelled, purgeRuntimeArtifacts, resolveElectronBinary } from './electron-runtime.ts'
import { helperMain } from './helper-path.ts'
import {
  HistoryCleaner,
  type HistoryPersistence,
  type HistoryPreview,
  type HistorySessionRow,
  type HistoryState,
  type WorkspaceSafety,
} from './history.ts'
import { moveToOsTrash, osTrashAvailable } from './os-trash.ts'
import { refreshModelFallback } from './model-defaults.ts'
import { openMainWindow } from './open-main.ts'
import { isDesktopHost, isTccRight, TccMonitor, type TccRight, type TccStatus } from './tcc.ts'
import { openVoiceChild, VoiceController, type VoiceBargeContext, type VoiceIntentContext, type VoiceLink } from './voice.ts'
import { VoiceTrace } from '@dsh-orb/voice/trace'
import { officialAsrFrom, VoiceDownloads } from './voice-download.ts'
import { voicePresence } from './voice-models.ts'
import {
  defaultWorkspaceDirectory,
  isAgentModelSelection,
  isPermissionPreset,
  type AgentModelSelection,
  type PermissionPreset,
  type ProfileStore,
  type WorkspaceState,
} from './preferences.ts'
import { type ChatStyle } from './chat-style.ts'
import { type BallStyle, onBallStyleChange, readBallStyle, writeBallStyle } from './ball-style.ts'
import { tokensMatch } from './routes.ts'
import { OVERLAY_GUARD_ACK_TIMEOUT_MS, createOverlayGuard } from './overlay-guard.ts'
import {
  openSystemUrl,
  productionAccessibility,
  SelectionController,
  type SelectionStarter,
} from './selection.ts'
import { pinSessionId } from './services.ts'
import { validateWorkspaceSelection } from './workspace.ts'
import { publishScreenOwner } from './screen-owner.ts'
import { selectModelKeepDefault } from './select-model.ts'
import { createForegroundMemory } from './windows-foreground.ts'
import { EMPTY_UPDATE_STATE, type UpdateChecker, type UpdateState } from './update.ts'
import {
  MobileGateway,
  MOBILE_MAX_UPLOAD_BYTES,
  readMobileSettings,
  type MobileAttachment,
  type MobileBlockAttachment,
  type MobileMessage,
} from './mobile.ts'
import { MobileAudioOutbox, type MobileAudioClip } from './mobile-audio.ts'
import { CoWatchController, restrictCoWatchAgentTools, type CoWatchStatus } from './co-watch.ts'
import { ReflexOrbBridge } from './reflex-bridge-orb.ts'

/**
 * One piece of a prompt as the session controller admits it: text, an uploaded image
 * (base64, admitted into the attachment store by the controller), or a stored file.
 */
export type PromptPart =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly mediaType: string; readonly data: string; readonly name?: string }
  | { readonly type: 'file'; readonly attachment: { readonly attachmentId: unknown; readonly name: string; readonly bytes: number } }

/** Who started one turn: sent from the floating ball / desktop, or from the phone app. */
export type TurnSource = 'ball' | 'mobile'

/**
 * How one prompt/interject attempt ended. The phone gateway acks only when the host really
 * took the message; a failed preempt or a refused session prompt must surface as an error
 * carrying the same clientId instead of a late `accepted`.
 */
type PromptOutcome = { ok: true } | { ok: false; message: string }

/** A waiting command replaced by a newer input or a stop before the old turn ended. */
const SUPERSEDED_PROMPT = '这条消息被更新的消息取代了，没有发出。'

/**
 * One image or file the helper page sends inline with a prompt. This is the cross-socket
 * contract: plain JSON base64 text, never the JSON shape of a Node Buffer.
 */
export interface HelperPromptAttachment {
  readonly kind: 'image' | 'file'
  readonly name: string
  readonly mediaType?: string
  readonly dataBase64: string
}

/** Host services the plugin injects. Shapes match the official 0.1.7-rc.2 controllers. */
export interface OrbContext {
  readonly webServer: {
    readonly port: number
    register(route: {
      kind: 'prefix'
      path: string
      handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>
    }): () => void
  }
  readonly connection: {
    admit?(request: import('node:http').IncomingMessage): { rejection?: number } | { peer?: unknown }
    isAuthenticated?(request: import('node:http').IncomingMessage): boolean
  }
  readonly workspaceController: {
    create(request: { readonly path: string }): Promise<{
      readonly workspace: { readonly workspaceId: string }
    }>
    /** Complete archive/pin projection; absent on a Host that predates it. */
    baseline?(): {
      readonly archivedSessionIds?: readonly string[]
      readonly pinnedSessionIds?: readonly string[]
    }
    /** First frame carries a baseline on a controller that exposes only the stream. */
    follow?(signal: AbortSignal): AsyncIterable<{
      readonly type?: string
      readonly value?: {
        readonly archivedSessionIds?: readonly string[]
        readonly pinnedSessionIds?: readonly string[]
      }
    }>
    archiveSession?(request: { readonly sessionId: string }): Promise<unknown>
    unarchiveSession?(request: { readonly sessionId: string }): Promise<unknown>
  }
  readonly sessionController: {
    create(request: {
      readonly workspaceId?: string
      readonly sessionId?: string
      readonly agentPreset?: string
    }): Promise<{ readonly sessionId: string }>
    /**
     * Resolve or resume one existing Session: the live Agent when it is already attached, otherwise
     * the resumed one. This — not `create` — is how a stored conversation is opened. Since dsh
     * 0.2.1 `create` reuses a named Session only while it is still blank and otherwise mints a
     * different one, the same contract both versions already carry for `resolveAgent`.
     */
    resolveAgent(sessionId: string): Promise<{ readonly agent: unknown } | { readonly error: unknown }>
    prompt(request: {
      readonly requestId: string
      readonly sessionId: string
      readonly mode: 'queue' | 'steer'
      readonly content: readonly PromptPart[]
      readonly clientTimeZone?: string
    }, signal: AbortSignal): Promise<{ readonly accepted: true }>
    list(request: object, signal: AbortSignal): Promise<{ readonly items?: readonly unknown[] } | readonly unknown[]>
    selectModel(request: {
      readonly sessionId: string
      readonly provider: string
      readonly model: string
      readonly reasoningEffort?: string
    }): Promise<unknown>
    cancel(request: { readonly sessionId: string }): Promise<unknown>
    state?(request: { readonly sessionId: string }, signal: AbortSignal): Promise<{ readonly cursor: number }>
    wait?(request: {
      readonly sessionId: string
      readonly afterSeq?: number
      readonly timeoutMs?: number
      readonly maxMessages?: number
    }, signal: AbortSignal): Promise<unknown>
  }
  readonly sessions: {
    get(id: string): {
      snapshotEvents(): readonly { readonly type: string; readonly seq: number; readonly data: unknown }[]
      readonly header?: { readonly cwd?: string; readonly agentPreset?: string }
    } | undefined
  }
  readonly agentDefaultModel?: {
    currentSelection(): {
      readonly provider: string
      readonly model: string
      readonly reasoningEffort?: string
    }
    saveSelection(selection: {
      readonly provider: string
      readonly model: string
      readonly reasoningEffort?: string
    }): Promise<void>
  }
  effect(execute: () => void | (() => void)): void
  get(name: string): unknown
  provide(name: string, value: unknown): void
  on(
    name: 'user-questions/request',
    listener: (
      request: QuestionRequest,
      next: () => Promise<QuestionAnswer>,
    ) => Promise<QuestionAnswer>,
    options?: { readonly prepend?: boolean },
  ): (() => void) | void
  on(
    name: 'session/created',
    listener: (session: { readonly header?: { readonly cwd?: string; readonly agentPreset?: string } }) => void,
  ): (() => void) | void
  on(
    name: 'agent/assistant-stream',
    listener: (payload: {
      readonly agent?: { readonly session?: { readonly id?: unknown } }
      readonly frame?: unknown
    }) => void,
    options?: { readonly global?: boolean },
  ): (() => void) | void
  on(
    name: 'settings/document-updated',
    listener: (ns: unknown, revision: unknown) => void,
  ): (() => void) | void
  on(
    name: 'agent/pre-step',
    listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>,
    options?: { readonly global?: boolean },
  ): (() => void) | void
  on(name: string, listener: (...args: unknown[]) => void): (() => void) | void
}

interface QuestionRequest {
  readonly questions?: unknown
  readonly agent?: { readonly id?: unknown }
  readonly signal?: AbortSignal
}

/** One background Code session as the code-agent plugin's registry reports it. */
interface AgentBookmark {
  readonly sessionId: string
  readonly callerId: string
  readonly task: string
  readonly cwd: string
  readonly startedAt: number
  readonly endedAt?: number
  readonly state: 'running' | 'completed' | 'stopped'
  readonly outcome?: string
}

/**
 * The code-agent plugin's `codeAgentRegistry` service, declared structurally:
 * the two packages are separate cordis plugins and share no import.
 */
interface AgentBookmarkRegistry {
  list(): readonly AgentBookmark[]
}

/** Cordis service name of {@link AgentBookmarkRegistry}. */
const CODE_AGENT_REGISTRY = 'codeAgentRegistry'
/**
 * Backoff before the first-run runtime download is retried; the last entry is
 * the self-heal attempt. One dropped connection must not cost the user the ball
 * until they find the toggle.
 */
const RUNTIME_RETRY_DELAYS_MS = [5_000, 30_000, 2 * 60_000]
/** Same shape for a helper that exits right after launch; the last entry self-heals. */
const HELPER_RETRY_DELAYS_MS = [500, 2_000, 10_000, 5 * 60_000]
/** Strip poll cadence; the helper ticks elapsed clocks itself. */
const AGENT_POLL_MS = 1_000
/**
 * 上下文到这个量就换会话。实测：一万 token 时首字 4–5 秒，九万时 25–35 秒。
 * 四万是「还很快」和「开始变慢」之间的折中。
 */
const ROTATE_TOKENS = 128_000

/** 会话节选的字数预算：一次轮换最多丢掉 128k 上下文，只留 1.8k 接不住前情。 */
const DIGEST_BUDGET = 4000
/** 头部保留比例：留一点「开头在聊什么」，剩下的给最近的对话。 */
const DIGEST_HEAD_SHARE = 0.3

/** Helper prompt limits: same numbers the phone upload route enforces. */
const HELPER_MAX_PROMPT_CHARS = 8000
const HELPER_MAX_ATTACHMENTS = 9
const HELPER_MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024
/** Total decoded bytes per helper prompt; keep in sync with attachments.js and helper main.ts. */
const HELPER_MAX_ATTACHMENT_TOTAL_BYTES = 32 * 1024 * 1024
/**
 * Incoming NDJSON is one JSON line per message. Base64 inflates bytes by 4/3, so the largest
 * legal prompt (32 MiB of files) is ~45 MB of text plus the JSON envelope; 64 MiB leaves room
 * for the envelope without rejecting legal prompts. Oversize lines are discarded, never fatal.
 */
export const HELPER_MAX_FRAME_CHARS = 64 * 1024 * 1024

/**
 * 从一场对话的逐行节选里挑出预算内的部分。
 * 装得下就全留；装不下就头部保留 30%、其余留给最新，中间那截舍掉。
 */
function selectDigest(lines: readonly string[], budget: number): string[] {
  const total = lines.reduce((sum, line) => sum + line.length + 1, 0)
  if (total <= budget) return [...lines]
  const headBudget = Math.floor(budget * DIGEST_HEAD_SHARE)
  const head: string[] = []
  let used = 0
  for (const line of lines) {
    if (used + line.length + 1 > headBudget) break
    head.push(line)
    used += line.length + 1
  }
  const tail: string[] = []
  let tailUsed = 0
  const tailBudget = budget - used
  for (let i = lines.length - 1; i >= head.length; i -= 1) {
    const line = lines[i]
    if (tailUsed + line.length + 1 > tailBudget) break
    tail.push(line)
    tailUsed += line.length + 1
  }
  return [...head, ...tail.reverse()]
}
/** 回合完全没事件多久算卡死；以及多久检查一次。 */
const STALL_MS = 90_000
/** 进展看门狗插进重发文本的前缀：靠它区分「用户自己说的话」和「我们补的提醒」。 */
const SPIN_MARK = '（提醒：'
const STALL_CHECK_MS = 15_000
/**
 * 判断「这一句是活儿还是闲聊」。命中就把闲聊会话升格成全能力会话。
 * 只是粗筛：漏判的代价是她在闲聊会话里说「我做不了」，误判的代价是一次多余的会话切换。
 */
const TASK_WORDS = /(帮我|帮个忙|你来|你直接|动手|打开|关掉|关一下|整理|复制|粘贴|发送|发到|发给|截图|屏幕上|桌面上|设置|安装|下载|运行|执行|改一下|修一下)/
/** How long a ball-initiated main-window target (session jump, settings) stays valid: long enough for a cold app launch. */
const MAIN_WINDOW_TARGET_TTL_MS = 30_000
/** Caller conversations cycle through this many attribution colors. */
const AGENT_COLOR_COUNT = 4
/**
 * Where the profile records that the empty conversations the old New Chat button left behind
 * have been swept. One pass per profile, written only once the pass actually ran.
 */
const BLANK_SWEEP_FILE = 'blank-sweep.json'
/** Let the first start settle before sweeping, so the conversation on screen is already known. */
const BLANK_SWEEP_DELAY_MS = 15_000

/** One strip entry pushed to the helper. */
interface AgentBookmarkItem {
  readonly sessionId: string
  readonly callerId: string
  readonly task: string
  readonly cwd: string
  readonly startedAt: number
  readonly endedAt?: number
  readonly state: 'running' | 'completed' | 'stopped'
  readonly outcome?: string
  readonly colorIndex: number
  readonly callerTitle: string
  readonly unread: boolean
}

interface QuestionAnswer {
  readonly answers: readonly { readonly id: string; readonly selected: readonly string[]; readonly custom?: string }[]
}

interface ToolDetail {
  /** Raw argument JSON exactly as the model produced it. */
  readonly args: string
  /** Flattened result text, present once the call settled. */
  readonly result: string
  readonly isError: boolean
  readonly error?: { readonly name: string; readonly code: string; readonly reason?: string }
  /** Result-time tool-private presentation payload (diffs, read windows), JSON text. */
  readonly meta: string
  /** Session workspace root, for path display. */
  readonly cwd: string
}

/** Provider-reported token counts of one settled assistant message. */
interface BlockUsage {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly totalTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly reasoningTokens?: number
}

interface BlockMessage {
  readonly type: 'block'
  readonly key: string
  readonly kind: 'user' | 'reasoning' | 'assistant' | 'tool' | 'notice'
  readonly text: string
  readonly running: boolean
  readonly interrupted?: true
  /** Part of the turn's final answer: the only text a folded turn keeps visible. */
  readonly response?: true
  readonly detail?: ToolDetail
  readonly usage?: BlockUsage
}

interface PendingQuestion {
  readonly id: string
  readonly resolve: (answer: QuestionAnswer) => void
  readonly reject: (error: Error) => void
  readonly next: () => Promise<QuestionAnswer>
}

interface ShownQuestion {
  readonly id: string
  readonly question: string
  readonly detail?: string
  readonly header?: string
  readonly options?: readonly { readonly label: string; readonly description?: string }[]
  readonly multiSelect?: true
}

/** One host lifetime of the ball: socket, helper process, and one Computer Use session. */
export class OrbRuntime {
  private readonly token = randomBytes(32).toString('hex')
  private readonly sessionFile = dshHomePath('dsh-orb', 'floating-session.json')
  private server: Server | undefined
  private port = 0
  private readonly sockets = new Set<Socket>()
  /** Latest written look; kept warm by the write subscription below. */
  private ballStyleCache: BallStyle | undefined
  private detachBallStyle: (() => void) | undefined
  private readonly framers = new Map<Socket, HelperLineFramer>()
  private readonly blocks = new Map<string, BlockMessage>()
  private readonly blockOrder: string[] = []
  /** Attachments per user block, so the phone can draw the photo instead of reading a label. */
  private readonly blockAttachments = new Map<string, readonly MobileBlockAttachment[]>()
  private pending: PendingQuestion | undefined
  private questionBody: readonly ShownQuestion[] | undefined
  private turnRunning = false
  private turnInterrupted = false
  /** 最近一次 provider 回报的上下文 token 数；换会话时清零。 */
  private contextTokens = 0
  /** 回合看门狗：模型一路不回话时，不能让球假装还在忙。 */
  private stallTimer: ReturnType<typeof setInterval> | undefined
  private lastEventAt = 0
  private stallRetried = false
  private lastPromptText = ''
  /**
   * 这一轮（正在跑的回合）是从悬浮球/桌面发起的，还是从手机 APP 发起的。
   * 只在回合真正开始时改写：排队中的新指令不能改写旧回合的来源，否则旧回合尾巴会串路由/串静音。
   */
  private turnSource: TurnSource = 'ball'
  /** 这一轮他说的原话；回合结束时补进 `diary.md`。被插话顶掉就换成最新的那句。 */
  private diaryPending = ''
  /** 上一条已经写进日记的话，防止同一轮重试时写两遍。 */
  private diaryLogged = ''
  /** 进展看门狗：一轮里的工具画像，用来认出「有动作但没进展」。 */
  private spinReads = new Set<string>()
  private spinWrites = 0
  private spinErrors = 0
  private spinCalls = 0
  /** 同一条用户请求最多提醒一次；来了新消息才归零，否则重发会无限循环。 */
  private spinNudges = 0
  /** 原始用户请求：重发永远基于它，提醒不会层层叠加。 */
  private spinBasePrompt = ''
  /** 这一轮要前置给模型的记忆快照（只进模型，不改用户看到的那句）。 */
  private pendingMemoryPrefix = ''
  /** 上一次投进会话的记忆快照；内容没变就不重复投。 */
  private lastMemoryInjected = ''
  /** 本段对话里投过几次记忆快照；用来周期性续投，防止上下文被压缩后记忆凭空消失。 */
  private memoryTurns = 0
  /** 他上一次真正开口的墙钟毫秒：每轮随快照投一行「隔了多久」，她才有时间感。 */
  private lastUserTurnAt: number | undefined
  /** 她最近几轮说的原话（只要正文）：口头禅守卫靠它判断「是不是又用那套词了」。 */
  private readonly recentReplies: string[] = []
  /** Bumped every time a turn starts; stopTurn uses it to spot a turn that replaced its own. */
  private turnEpoch = 0
  private turnSpeechId: string | undefined
  private readonly voiceTrace = new VoiceTrace('orb')
  /** One cancellation per epoch. An early keyword and its final ASR reuse this promise. */
  private turnCancel: { epoch: number, promise: Promise<void> } | undefined
  /** The old turn is being stopped; send this text as a new task after its turn/end. */
  private pendingPrompt: { text: string; key: string; sessionId?: string; parts: readonly PromptPart[]; speechId?: string; source: TurnSource; alreadyRotated?: boolean } | undefined
  /** Steps whose first tool-call delta already told voice that the preceding text was mid-turn. */
  private readonly toolVoiceSteps = new Set<string>()
  private child: ChildProcess | undefined
  private binary = ''
  private failures = 0
  private halted = false
  private generation = 0
  private replaying = false
  private workspaceTask: Promise<string> | undefined
  private retry: ReturnType<typeof setTimeout> | undefined
  private opening = false
  private pendingStart = false
  private helperError: string | undefined
  /** 'downloading'/'extracting' while the helper runtime is prepared; '' otherwise. */
  private runtimePhase = ''
  /**
   * True from the moment a runtime download is asked for until it lands or its budget is spent.
   * The waiting phase is only ever a promise this flag backs: while it is set, a `start()` that
   * merely relaunches must not blank the phase the settings page is polling on.
   */
  private runtimePending = false
  private runtimeRetries = 0
  private userData = ''
  /** Newer version waiting to be installed, or null once none is known. */
  private updateAvailable: string | null = null
  private idleWarned = false
  private sessionId: string | undefined
  private sessionError: string | undefined
  private creating: Promise<string> | undefined
  /**
   * The model selection applied to the adopted session. DSH 0.3.0 validates a
   * selection against live provider catalogs, which third-party providers may answer
   * slowly; the ball window must not wait for that. The first prompt awaits this.
   */
  private modelApply: Promise<void> = Promise.resolve()
  private catalogSlowLogged = false
  private watermark = 0
  private missingLogged = false
  private timer: ReturnType<typeof setInterval> | undefined
  private giveUp: ReturnType<typeof setTimeout> | undefined
  private agentTimer: ReturnType<typeof setInterval> | undefined
  private lastAgentsPayload = ''
  /**
   * Sessions whose *finished* bookmark the user clicked away. A running stretch is never in here:
   * a click during the run only jumps to the session, so the completion still raises an unread
   * bookmark. {@link agentItems} drops the id the moment that session runs again, which is what
   * gives a continued session a fresh unread bookmark for its next stretch.
   */
  private readonly readAgentIds = new Set<string>()
  private jumpTarget: { readonly sessionId: string; readonly at: number } | undefined
  /** One-shot "open the ball's own settings page" request for the main window's client plugin. */
  private settingsTarget: { readonly at: number } | undefined
  private readonly callerColors = new Map<string, number>()
  private callerTitles: { readonly at: number; readonly byId: Map<string, string> } | undefined
  private callerTitlesTask: Promise<void> | undefined
  private readonly dirty = new Set<string>()
  private dirtyTimer: ReturnType<typeof setTimeout> | undefined
  /** Chunk frames carry no turn/step; only the attempt's start frame does. */
  private readonly attemptPositions = new Map<string, { turn: number; step: number }>()
  private readonly lastAttemptByStep = new Map<string, string>()
  /** Transient block keys one streaming step created, in creation order. */
  private readonly stepBlocks = new Map<string, string[]>()
  private liveStep: string | undefined
  private orphanFrameLogged = false
  /** Keys of the newest settled assistant message: the turn's final answer so far. */
  private responseKeys: string[] = []
  /** Mid-turn commentary that keeps its response flag so the ball never folds it away. */
  private readonly stickyCommentaryKeys = new Set<string>()
  private readonly stickyCommentaryOrder: string[] = []
  /** Co-watch observer sessions whose model requests also get the noise filter. */
  private readonly observerSessionIds = new Set<string>()
  private detachSessionNoiseGuard: (() => void) | undefined
  private sessionNoiseWarned = false
  private helperPid: number | undefined
  private appearance: Appearance = {}
  /** Set by the plugin entry; the settings routes and the ball menu both drive it. */
  private updater: UpdateChecker | undefined
  /** Optional LAN/WSS phone view. It shares this runtime instead of creating a second agent. */
  private mobile: MobileGateway | undefined
  /** 自处时间：到点把她叫醒，让她自己决定要不要找他。 */
  private proactive: ProactiveSettings | undefined
  private proactiveTimer: ReturnType<typeof setInterval> | undefined
  private proactiveDay = ''
  private proactiveSpoken = 0
  private proactiveFired = new Set<string>()
  /** 今天排好的那一趟醒来：几点、哪个窗口、这一趟醒不醒。落盘跨重启保留。 */
  private proactivePlan: WakePlan | undefined
  /** 她上次真的开口、他上次说话。降频只认这两个事实，跟当天的额度一起落盘。 */
  private proactiveLastSpokenAt: string | undefined
  private proactiveLastUserAt: string | undefined
  /** 这一轮是她自己醒的，不是他发的：沉默标记要能吞掉。 */
  private proactiveTurn = false
  /** 这一轮她真的开口了（不是那句沉默标记）：额度只记这个。 */
  private proactiveSpoke = false
  private mobileAudio: MobileAudioOutbox | undefined
  private mobileStarting: Promise<void> | undefined
  private mobileStopped = false
  /** Retention for the floating-ball workspace history; routes and scheduling delegate here. */
  private readonly history: HistoryCleaner
  private readonly overlayWaiters = new Map<string, () => void>()
  /** Chrome window ids each helper reported, keyed by its socket. */
  private readonly chromeWindows = new Map<Socket, readonly number[]>()
  private readonly tcc: { status(): TccStatus; open(right: TccRight): Promise<void> }
  private readonly selection: SelectionController
  private readonly overlay = createOverlayGuard({
    hasHelper: () => this.sockets.size > 0,
    send: (message, signal) => this.waitAck(message, signal),
    setHidInput: (active) => { this.selection.setHidInput(active) },
    chromeWindowIds: () => this.chromeWindowIds(),
    observationFrameEnabled: () => this.store.observationFrameEnabled(),
  })
  /** Wake, command, and speech. The child stays down until this install has one. */
  private readonly voice: VoiceController
  private readonly voiceDownloads: VoiceDownloads
  private readonly coWatch: CoWatchController
  /** 实时反射手桥接：懒创建，构造 OrbRuntime 绝不 spawn Python。 */
  private reflexBridge: ReflexOrbBridge | undefined
  private coWatchRemarkSerial = 0
  /**
   * Windows only. Clicking the ball makes it the system foreground window, so the window
   * the user was actually working in is remembered and handed back on submit.
   */
  private readonly foreground = createForegroundMemory({
    chromeWindowIds: () => this.chromeWindowIds(),
  })

  constructor(
    private readonly ctx: OrbContext,
    private readonly store: ProfileStore,
    options: {
      startMonitor?: SelectionStarter
      tcc?: { status(): TccStatus; open(right: TccRight): Promise<void> }
      /** Test seam: hand the voice controller a fake child instead of spawning the real one. */
      voiceLink?: () => VoiceLink
      /** Test seam: pretend the voice model files are present. */
      voicePresence?: () => { wake: boolean; asr: boolean; tts: boolean }
    } = {},
  ) {
    this.tcc = options.tcc ?? new TccMonitor()
    this.ballStyleCache = readBallStyle(this.store.dir)
    this.subscribeBallStyle()
    const access = productionAccessibility()
    this.selection = new SelectionController({
      enabled: () => this.store.selectionEnabled(),
      language: () => this.store.translateLanguage(),
      setLanguage: (language) => {
        this.store.setTranslateLanguage(language)
        this.broadcast({ type: 'selection-language', language })
      },
      helperConnected: () => this.sockets.size > 0,
      helperPid: () => this.helperPid,
      show: (payload) => { this.broadcast({ type: 'selection', ...payload }) },
      hide: () => { this.broadcast({ type: 'selection-hide' }) },
      pointer: (x, y) => { this.broadcast({ type: 'selection-pointer', x, y }) },
      attach: (text) => { this.broadcast({ type: 'selection-attach', text }) },
      prompt: (text) => {
        void this.onPrompt(text).catch((error: unknown) => {
          console.error(`dsh-orb: selection prompt failed: ${error instanceof Error ? error.message : String(error)}`)
        })
      },
      openExternal: (url) => { openSystemUrl(url) },
      requestAccessibility: () => access.requestAccessibility(),
      accessibilityTrusted: () => access.accessibilityTrusted(),
      now: () => Date.now(),
    }, options.startMonitor)
    this.history = new HistoryCleaner({
      store: this.store,
      workspacePath: () => this.store.workspaceDirectory(),
      currentSession: () => this.sessionId,
      listSessions: () => this.listHistoryRows(),
      isAttached: (id) => this.ctx.sessions.get(id) !== undefined,
      workspaceSafety: () => readWorkspaceSafety(this.ctx),
      archive: (id) => archiveHistorySession(this.ctx, id),
      unarchive: (id) => unarchiveHistorySession(this.ctx, id),
      persistence: () => historyPersistence(this.ctx),
      available: () => historyAvailable(this.ctx),
      sessionsRoot: dshHomePath('sessions'),
      objectsRoot: dshHomePath('attachments', 'v1', 'objects'),
      trash: (path) => moveToOsTrash(path),
      log: (message) => console.error(`dsh-orb: ${message}`),
    })
    ctx.provide('computerUseOverlayGuard', this.overlay)
    this.voice = new VoiceController({
      settings: () => this.store.voice(),
      presence: () => options.voicePresence?.() ?? voicePresence({
        kws: dshHomePath('dsh-orb', 'voice', 'kws'),
        asr: dshHomePath('speech-to-text', 'sensevoice'),
        tts: dshHomePath('dsh-orb', 'voice', 'tts'),
      }),
      now: () => Date.now(),
      // The host's real turn flag. The voice controller reconciles agentBusy against
      // this after a grace window, so a lost turn end cannot keep listening shut forever.
      isTurnRunning: () => this.turnRunning,
      paths: () => ({
        kws: dshHomePath('dsh-orb', 'voice', 'kws'),
        asrModel: dshHomePath('speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx', 'model.int8.onnx'),
        asrTokens: dshHomePath('speech-to-text', 'sensevoice', 'models', 'sensevoice-onnx', 'tokens.txt'),
        asrVad: dshHomePath('speech-to-text', 'sensevoice', 'models', 'silero', 'silero_vad.onnx'),
        tts: dshHomePath('dsh-orb', 'voice', 'tts'),
        onlineEncoder: dshHomePath('speech-to-text', 'streaming-zipformer-zh-14M', 'encoder-epoch-99-avg-1.int8.onnx'),
        onlineDecoder: dshHomePath('speech-to-text', 'streaming-zipformer-zh-14M', 'decoder-epoch-99-avg-1.int8.onnx'),
        onlineJoiner: dshHomePath('speech-to-text', 'streaming-zipformer-zh-14M', 'joiner-epoch-99-avg-1.int8.onnx'),
        onlineTokens: dshHomePath('speech-to-text', 'streaming-zipformer-zh-14M', 'tokens.txt'),
      }),
      send: (message) => this.broadcast(message),
      persistMicEnabled: (enabled) => {
        const current = this.store.voice()
        if (current.micEnabled === enabled) return
        this.store.setVoice({ ...current, micEnabled: enabled })
      },
      open: () => options.voiceLink?.() ?? openVoiceChild(),
      interject: (text, context) => {
        void this.onInterject(text, context).catch((error: unknown) => {
          console.error(`dsh-orb: voice interject failed: ${error instanceof Error ? error.message : String(error)}`)
        })
      },
      onPartialText: (text) => {
        // 只在桥已创建时旁路转发；bridge 内部再按 isActive/paused/长度/节流去重过滤。
        this.reflexBridge?.onAsrPartial(text)
      },
      bargeIn: (context) => { void this.onBargeIn(context) },
      stopTurn: (context) => {
        const epoch = this.turnEpoch
        if (context?.turn !== undefined && context.turn !== epoch) return
        this.coWatch.stop()
        if (!this.turnRunning) return
        this.run('stop', () => this.stopTurn(epoch, context?.speechId))
      },
      audio: (frame) => {
        const clip = this.mobileAudio?.write(frame)
        if (clip) this.mobile?.publishAudio(clip)
      },
      audioStop: () => { this.mobile?.publishVoiceStop() },
    })
    this.voiceDownloads = new VoiceDownloads(() => ({
      kws: dshHomePath('dsh-orb', 'voice', 'kws'),
      asr: dshHomePath('speech-to-text', 'sensevoice'),
      tts: dshHomePath('dsh-orb', 'voice', 'tts'),
    }), undefined, () => { this.voice.applySettings() }, () => officialAsrFrom(this.ctx.get('speechToText')))
    this.coWatch = new CoWatchController({
      bridge: {
        create: async (agentPreset) => {
          const session = await this.ctx.sessionController.create({ workspaceId: await this.workspaceId(), agentPreset })
          const resolved = await this.ctx.sessionController.resolveAgent(session.sessionId)
          if (!('agent' in resolved)) throw new Error('陪看观察会话无法启动')
          restrictCoWatchAgentTools(resolved.agent)
          // The observer must see fast: the ball's overlay model may be a deep-thinking one.
          try {
            const sel = this.store.models().overlay
            await selectModelKeepDefault(this.ctx, {
              sessionId: session.sessionId,
              provider: sel.provider,
              model: sel.model,
              reasoningEffort: 'low',
            })
          } catch (e) {
            console.error(`dsh-orb: co-watch fast model select failed: ${e instanceof Error ? e.message : String(e)}`)
          }
          return session.sessionId
        },
        cursor: async (sessionId) => {
          if (this.ctx.sessionController.state === undefined) throw new Error('当前宿主不支持陪看状态读取')
          const state = await this.ctx.sessionController.state({ sessionId }, new AbortController().signal)
          return state.cursor
        },
        prompt: async (sessionId, text, signal) => {
          await this.ctx.sessionController.prompt({
            requestId: randomUUID(),
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text }],
            clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          }, signal)
        },
        wait: async (sessionId, afterSeq, timeoutMs, signal) => {
          if (this.ctx.sessionController.wait === undefined) throw new Error('当前宿主不支持陪看结果等待')
          return await this.ctx.sessionController.wait({ sessionId, afterSeq, timeoutMs, maxMessages: 30 }, signal)
        },
        cancel: async (sessionId) => { await this.ctx.sessionController.cancel({ sessionId }) },
      },
      // Only step aside while her TTS is actually speaking; a long main turn must not starve observation.
      isUserBusy: () => this.voice.speechBusy(),
      publish: (text) => this.publishWatchRemark(text),
      onStatus: (text) => { this.status(text) },
      onSessionCreated: (id) => { this.observerSessionIds.add(id) },
      onSessionClosed: (id) => { this.observerSessionIds.delete(id) },
      log: (text) => { console.error(`dsh-orb: ${text}`) },
    })
    this.listenAssistantStream()
    this.installSessionNoiseGuard()
  }

  /**
   * Follow the loop's process-local assistant stream so text, thinking, and tool
   * calls reach the ball while the model is still producing them. The durable
   * log only records the settled message, which is what the 400 ms poll sees.
   */
  private listenAssistantStream(): void {
    try {
      this.ctx.on('agent/assistant-stream', (payload) => this.onAssistantStream(payload), { global: true })
    } catch (error) {
      console.error(`dsh-orb: assistant stream unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Register the per-session prompt-noise filter once. Community plugins inject reminder
   * messages through `agent/pre-step`; they crowd the ball's context and steer it toward
   * silent progress tools, so the ball's own sessions and co-watch observers drop them.
   * Other windows' sessions must never be touched.
   */
  private installSessionNoiseGuard(): void {
    if (this.detachSessionNoiseGuard !== undefined) return
    try {
      const dispose = this.ctx.on('agent/pre-step', (payload, next) => this.onPreStep(payload, next), { global: true })
      this.detachSessionNoiseGuard = typeof dispose === 'function' ? dispose : () => {}
    } catch (error) {
      console.error(`dsh-orb: session noise guard unavailable: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async onPreStep(payload: unknown, next: () => Promise<unknown>): Promise<unknown> {
    // next() errors are the downstream chain's business: never swallow or alter them.
    const decision = await next()
    try {
      const target = sessionIdOfPreStep(payload)
      if (target === undefined) return decision
      if (target !== this.sessionId && !this.observerSessionIds.has(target)) return decision
      const record = asRecord(decision)
      if (!record || record.kind !== 'enter' || !Array.isArray(record.messages)) return decision
      const messages: readonly unknown[] = record.messages
      const filtered = messages.filter((message) => !isSessionNoiseMessage(message))
      if (filtered.length === messages.length) return decision
      return { ...record, messages: filtered }
    } catch (error) {
      if (!this.sessionNoiseWarned) {
        this.sessionNoiseWarned = true
        console.error(`dsh-orb: session noise guard failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      return decision
    }
  }

  private onAssistantStream(payload: unknown): void {
    if (this.sessionId === undefined) return
    const record = asRecord(payload)
    const agent = asRecord(record?.agent)
    const session = asRecord(agent?.session)
    if (session?.id !== this.sessionId) return
    const frame = asRecord(record?.frame)
    if (!frame) return
    const attemptId = typeof frame.attemptId === 'string' ? frame.attemptId : ''
    if (frame.type === 'start') {
      if (attemptId === '') return
      const turn = numberOf(frame.turn)
      const step = numberOf(frame.step)
      this.attemptPositions.set(attemptId, { turn, step })
      const stepKey = `${turn}:${step}`
      const previous = this.lastAttemptByStep.get(stepKey)
      this.lastAttemptByStep.set(stepKey, attemptId)
      if (previous !== undefined && previous !== attemptId) {
        // The replaced attempt's id must stop resolving: a late chunk carrying it would
        // otherwise write into the step this start just rewound.
        this.attemptPositions.delete(previous)
        this.rewindLiveStep(turn, step)
      }
      return
    }
    if (frame.type === 'end') {
      this.attemptPositions.delete(attemptId)
      return
    }
    if (frame.type !== 'chunk') return
    const position = this.attemptPositions.get(attemptId)
    if (position === undefined) {
      if (!this.orphanFrameLogged) {
        this.orphanFrameLogged = true
        console.error('dsh-orb: assistant stream chunk arrived without its start frame')
      }
      return
    }
    if (!asRecord(frame.chunk)) return
    this.onChunk({ turn: position.turn, step: position.step, chunk: frame.chunk })
  }

  /** A new attempt supersedes the dead one: drop its transient blocks so the retry streams into a clean slate. */
  private rewindLiveStep(turn: number, step: number): void {
    const tracked = this.stepBlocks.get(`${turn}:${step}`)
    if (!tracked) return
    this.stepBlocks.delete(`${turn}:${step}`)
    for (const key of tracked) this.dropBlock(key)
  }

  /** Open the socket, prepare a session, and spawn the helper. A halted ball can start again. */
  async start(): Promise<void> {
    if (process.platform === 'linux') return
    this.subscribeBallStyle()
    this.installSessionNoiseGuard()
    this.halted = false
    this.failures = 0
    this.helperError = undefined
    // Only a start with nothing left to download may take the waiting line down. Every retry
    // runs through here, and clearing the phase on the way in used to blank it for the length of
    // an attempt — long enough for the settings page, which polls only while the phase is up, to
    // stop polling and never see the download finish or fail.
    if (!this.runtimePending) this.runtimePhase = ''
    if (this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null && this.server) return
    if (this.retry) clearTimeout(this.retry)
    this.retry = undefined
    if (this.opening) {
      this.generation += 1
      this.pendingStart = true
      return
    }
    this.opening = true
    this.generation += 1
    const generation = this.generation
    try {
      await this.begin(generation)
    } finally {
      this.opening = false
      if (this.pendingStart) {
        this.pendingStart = false
        if (!this.halted) await this.start()
      }
    }
  }

  /** The voice settings file changed. */
  applyVoiceSettings(): void {
    this.voice.applySettings()
  }

  /**
   * Mute or unmute the whole voice stack from the ball menu. Writes the same file the settings
   * page does, so the two never disagree; `applyVoiceSettings` releases or reopens the
   * microphone on the spot rather than at the next turn.
   */
  async setVoiceEnabled(enabled: boolean): Promise<void> {
    const current = this.store.voice()
    if (current.voiceEnabled !== enabled) {
      this.store.setVoice({ ...current, voiceEnabled: enabled })
      this.applyVoiceSettings()
      await this.publishChrome()
    }
    // Even a no-op toggle gets a fresh mic-state / voice-mode so the helper button can never
    // drift out of sync with the host.
    this.broadcastVoiceState()
  }

  /** Push the microphone switch + listen mode to every connected helper page. */
  private broadcastVoiceState(): void {
    const payloads = [
      { type: 'mic-state', enabled: this.voiceMicEnabled() },
      { type: 'voice-mode', mode: this.voice.listenMode() },
    ]
    for (const socket of this.sockets) for (const payload of payloads) this.send(socket, payload)
  }

  /** The voice controller owns the microphone switch; the helper only mirrors its state. */
  private voiceMicEnabled(): boolean {
    return this.voice.micEnabled()
  }

  /** What the settings page shows under each download button. */
  voiceModels() {
    return this.voiceDownloads.view()
  }

  /** Start a model download, or say the files are already current. */
  downloadVoiceModel(kind: 'wake' | 'tts' | 'asr') {
    return this.voiceDownloads.begin(kind)
  }

  /** Null until the voice child has reported whether the microphone opened. */
  voiceMic(): boolean | null {
    return this.voice.microphone()
  }

  startCoWatch(): CoWatchStatus {
    return this.coWatch.start()
  }

  stopCoWatch(): CoWatchStatus {
    this.coWatch.stop()
    return this.coWatch.status()
  }

  coWatchStatus(): CoWatchStatus {
    return this.coWatch.status()
  }

  private publishWatchRemark(text: string): boolean {
    // A co-watch remark is live commentary, not the turn's final answer: it must land while the
    // main turn is still running. Only the speaker/panel pair is guarded against empty input.
    const clean = normalizeWatchRemark(text)
    if (clean === undefined) return false
    this.coWatchRemarkSerial += 1
    const key = `watch:${Date.now()}:${this.coWatchRemarkSerial}`
    // silent=true keeps block() from queueing TTS itself; speakExternal below is the single voice.
    // forceResponse=true keeps this bubble visible while later assistant messages arrive.
    this.block(key, 'assistant', clean, false, 'set', undefined, undefined, true, true)
    this.voice.speakExternal(clean)
    this.broadcast({ type: 'watch-remark', text: clean, at: Date.now() })
    return true
  }

  /** Short code the settings page can show after the helper gives up. */
  helperStatus(): string {
    return this.helperError ?? ''
  }

  /** What the runtime preparation is busy with, for the settings page's waiting line. */
  helperPhase(): string {
    return this.runtimePhase
  }

  /**
   * The first-run runtime download retried with backoff. While attempts remain
   * the phase stays on screen; only a spent budget surfaces the failure.
   */
  private async beginRuntime(generation: number): Promise<boolean> {
    this.runtimePending = true
    try {
      this.binary = await resolveElectronBinary((phase) => { this.runtimePhase = phase })
      this.runtimePhase = ''
      this.runtimePending = false
      this.runtimeRetries = 0
      return true
    } catch (error) {
      // A manual redownload aborted this attempt: it is not a failure, and the start that
      // replaced it owns the next download. Counting it would burn a retry the user never used.
      // The phase and the pending flag stay as they are: the replacement attempt is already on
      // its way, and taking the waiting line down here would be the same lie as above.
      if (isRuntimeDownloadCancelled(error)) {
        this.runtimeRetries = 0
        return false
      }
      const message = error instanceof Error ? error.message : String(error)
      console.error(`dsh-orb: ${message}`)
      this.runtimeRetries += 1
      const delay = RUNTIME_RETRY_DELAYS_MS[this.runtimeRetries - 1]
      if (delay !== undefined && !this.halted && generation === this.generation) {
        this.runtimePhase = 'downloading'
        console.error(`dsh-orb: retrying the runtime download in ${Math.round(delay / 1000)}s`)
        this.retry = setTimeout(() => {
          this.retry = undefined
          void this.start().catch((error: unknown) => {
            console.error(`dsh-orb: ${error instanceof Error ? error.message : String(error)}`)
          })
        }, delay)
        this.retry.unref()
        return false
      }
      this.runtimePhase = ''
      this.runtimePending = false
      this.helperError = 'runtime-download'
      this.server?.close()
      this.server = undefined
      return false
    }
  }

  private async begin(generation: number): Promise<void> {
    if (!this.server) await this.listen()
    if (this.halted || generation !== this.generation) {
      this.server?.close()
      this.server = undefined
      return
    }
    console.error(`dsh-orb: helper socket 127.0.0.1:${this.port}`)
    this.startPolls()
    const sessionTask = this.ensureSession().catch((error: unknown) => {
      this.sessionError = error instanceof Error ? error.message : String(error)
      console.error(`dsh-orb: session setup failed: ${this.sessionError}`)
    })
    if (!await this.beginRuntime(generation)) return
    await sessionTask
    if (this.halted || generation !== this.generation) return
    this.userData = helperDataDirectory(this.store.dir)
    await mkdir(this.userData, { recursive: true })
    this.launch()
    // The fresh helper page starts unpinned. A turn or a waiting question can already exist
    // when the ball was switched back on, so hand those to the new voice lifecycle.
    this.voice.start({
      agentBusy: this.turnRunning,
      questionOpen: this.pending !== undefined,
    })
  }

  /**
   * Open the control socket without spawning the helper.
   * {@link start} listens and then launches the helper process.
   */
  async bind(): Promise<{ port: number; token: string }> {
    this.subscribeBallStyle()
    this.installSessionNoiseGuard()
    if (!this.server) await this.listen()
    this.startPolls()
    return { port: this.port, token: this.token }
  }

  /** The floating ball's current look. Broadcasts are triggered by writes, not reads. */
  ballStyle(): BallStyle {
    if (this.ballStyleCache === undefined) this.ballStyleCache = readBallStyle(this.store.dir)
    return this.ballStyleCache
  }

  /** Persist a partial style from the desktop or the phone bridge. One write, one broadcast. */
  async setBallStyle(patch: unknown): Promise<void> {
    const next = writeBallStyle(this.store.dir, patch)
    // A live runtime is subscribed and the write above already reached the helpers.
    // Only the unsubscribed (halted/before-start) case needs this direct fallback.
    if (this.detachBallStyle === undefined) {
      this.ballStyleCache = next
      this.broadcast({ type: 'ball-style', style: next })
    }
  }

  /** Register once; start/bind revive a subscription released by halt. */
  private subscribeBallStyle(): void {
    if (this.detachBallStyle !== undefined) return
    this.detachBallStyle = onBallStyleChange((style) => {
      this.ballStyleCache = style
      this.broadcast({ type: 'ball-style', style })
    })
  }

  /** Stop the helper and the socket. Settings can call {@link start} again. */
  halt(): void {
    this.detachBallStyle?.()
    this.detachBallStyle = undefined
    this.detachSessionNoiseGuard?.()
    this.detachSessionNoiseGuard = undefined
    this.coWatch.stop()
    // 释放实时反射引擎子进程；dispose 幂等，之后若重新 start 会按需懒建新桥。
    const reflexToClose = this.reflexBridge
    this.reflexBridge = undefined
    if (reflexToClose) {
      void reflexToClose.dispose().catch((error: unknown) => {
        console.error(`dsh-orb: reflex dispose failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    this.observerSessionIds.clear()
    this.generation += 1
    this.halted = true
    this.pendingStart = false
    this.runtimePhase = ''
    this.runtimePending = false
    if (this.retry) clearTimeout(this.retry)
    this.retry = undefined
    this.stopWatch()
    // halt 会直接把 turnRunning 置 false（不会走 finishTurn）：必须一并停掉回合看门狗定时器，否则残留 setInterval 拖住进程退出。
    this.stopStall()
    // Halt cancels the turn too: a stale turnRunning would keep the next lifecycle's
    // voice column (and the ball's stop button) busy with a turn that no longer exists.
    this.turnRunning = false
    this.stopAgentPoll()
    this.clearDirty()
    this.handQuestionBack()
    this.server?.close()
    this.server = undefined
    for (const socket of this.sockets) socket.destroy()
    this.sockets.clear()
    this.framers.clear()
    this.chromeWindows.clear()
    this.helperPid = undefined
    this.overlayWaiters.clear()
    this.jumpTarget = undefined
    this.settingsTarget = undefined
    this.selection.stop()
    this.voice.close()
    this.foreground.stop()
    this.killChild()
    // No ball means no displayed conversation: leaving the owner behind would keep the GUI tools
    // denied to every session, which is a restriction nobody asked for once the ball is off.
    publishScreenOwner(undefined)
  }

  /** Claim questions for this orb session. Register this while the plugin fiber is active. */
  attachQuestions(): () => void {
    try {
      const dispose = this.ctx.on(
        'user-questions/request',
        (request, next) => this.onQuestion(request, next),
        { prepend: true },
      )
      return typeof dispose === 'function' ? dispose : () => {}
    } catch (error) {
      console.error(`dsh-orb: question listener failed: ${error instanceof Error ? error.message : String(error)}`)
      return () => {}
    }
  }

  private async listen(): Promise<void> {
    const server = createServer((socket) => {
      this.handle(socket)
    })
    this.server = server
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('dsh-orb: helper socket has no port')
    this.port = address.port
  }

  private handle(socket: Socket): void {
    socket.setEncoding('utf8')
    let authed = false
    const timer = setTimeout(() => {
      if (!authed) socket.destroy()
    }, 3000)
    timer.unref()
    const framer = createHelperLineFramer(HELPER_MAX_FRAME_CHARS, (line) => {
      if (socket.destroyed || !line.trim()) return
      let message: unknown
      try {
        message = JSON.parse(line)
      } catch {
        // One malformed line is skipped; the connection and later frames stay alive.
        return
      }
      if (!authed) {
        if (!this.helloOk(message)) {
          socket.destroy()
          return
        }
        authed = true
        clearTimeout(timer)
        this.accept(socket, message)
        return
      }
      if (isPrompt(message)) this.handleHelperPrompt(message, socket)
      else if (isQuestionAnswer(message)) this.onQuestionAnswer(message.id, message.answers)
      else if (isQuestionCancel(message)) this.onQuestionCancel(message.id)
      else this.onControl(message, socket)
    }, () => {
      if (socket.destroyed) return
      // Oversize lines never close the socket: the helper stays alive and its next prompt works.
      this.send(socket, { type: 'status', text: '附件或消息过大，未发送（附件总量上限 32MB）' })
    })
    this.framers.set(socket, framer)
    socket.on('data', (chunk: string) => { framer.push(chunk) })
    socket.on('close', () => {
      this.sockets.delete(socket)
      this.framers.delete(socket)
      this.chromeWindows.delete(socket)
      if (this.sockets.size === 0) {
        // The ball is gone with the page, so its pin is gone too. Otherwise the fresh
        // page would start unpinned while voice kept listening for commands.
        this.voice.setPinned(false)
        this.handQuestionBack()
        this.helperPid = undefined
        this.selection.stop()
        this.foreground.stop()
      }
    })
    socket.on('error', () => {
      socket.destroy()
    })
  }

  private helloOk(message: unknown): boolean {
    if (typeof message !== 'object' || message === null) return false
    const record = message as { type?: unknown; token?: unknown }
    if (record.type !== 'hello' || typeof record.token !== 'string') return false
    const given = Buffer.from(record.token)
    const expected = Buffer.from(this.token)
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  private accept(socket: Socket, hello: unknown): void {
    const pid = asRecord(hello)?.pid
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) this.helperPid = pid
    this.sockets.add(socket)
    if (this.sessionId) this.send(socket, { type: 'session', sessionId: this.sessionId })
    if (this.blockOrder.length === 0 && this.sessionId) {
      this.replaying = true
      this.drain()
      this.replaying = false
    } else {
      for (const key of this.blockOrder) {
        const block = this.blocks.get(key)
        if (block) this.send(socket, this.forHelper(block))
      }
    }
    this.send(socket, { type: 'turn', running: this.turnRunning })
    // A closing line or a queued question prompt may still be playing from before a page
    // reload. The page starts with no hold, so say what the current speaker wants.
    this.send(socket, { type: 'voice-hold', hold: this.voice.holdState() })
    // A reloaded page starts with the meter hidden. Tell it what the microphone is doing.
    this.send(socket, { type: 'voice-mode', mode: this.voice.listenMode() })
    this.send(socket, { type: 'mic-state', enabled: this.voiceMicEnabled() })
    this.send(socket, { type: 'voice-level', value: 0 })
    this.send(socket, { type: 'ball-style', style: this.ballStyle() })
    this.send(socket, { type: 'voice-speech', open: this.voice.speaking() })
    if (Object.keys(this.appearance).length > 0) this.send(socket, { type: 'appearance', ...this.appearance })
    if (this.pending) this.send(socket, this.questionPayload(this.pending.id))
    void this.publishChrome()
    this.selection.sync()
    this.foreground.start()
    this.pollAgents(true)
  }

  /** 懒创建实时反射桥：只注册闭包，Python 子进程在首次 startTask 时才拉起。 */
  private ensureReflexBridge(): ReflexOrbBridge {
    if (this.reflexBridge) return this.reflexBridge
    this.reflexBridge = new ReflexOrbBridge({
      hooks: {
        isMainTurnRunning: () => this.turnRunning,
        cancelMainTurn: async () => {
          this.settlePendingPrompt()
          this.voice.haltSpeech()
          if (this.turnRunning) await this.stopTurn(this.turnEpoch)
        },
        publishUser: (text) => {
          this.block(`user:${randomUUID()}`, 'user', text, false, 'set')
        },
        publishAssistant: (text) => {
          // silent=true 让 block() 不触发 noteAssistant 排队 TTS；forceResponse=true 防止进度/结果气泡被后续正文折叠。
          this.block(`reflex:${randomUUID()}`, 'assistant', text, false, 'set', undefined, undefined, true, true)
        },
        updateAssistantBlock: (blockKey, text) => {
          this.block(blockKey, 'assistant', text, false, 'set', undefined, undefined, true, true)
        },
        speak: (text) => {
          // speakExternal 已校验 live、静音锁与 TTS 队列开关（queue.enabled）。
          this.voice.speakExternal(text.slice(0, 80))
        },
        getMemoryDigest: () => {
          try {
            const mode = this.store.chatMode()
            if (!mode.enabled || !mode.memory) return ''
            const workspace = chatModeWorkspace(mode)
            if (!workspace) return ''
            return renderMemoryBlock(workspace).slice(0, 1500)
          } catch {
            return ''
          }
        },
        isVoiceTtsEnabled: () => {
          try {
            return this.store.voice().ttsEnabled
          } catch {
            return false
          }
        },
      },
    })
    return this.reflexBridge
  }

  private async onPrompt(
    text: string,
    attachments: readonly MobileAttachment[] = [],
    source: TurnSource = 'ball',
  ): Promise<PromptOutcome> {
    const trimmed = text.trim()
    if (!trimmed && attachments.length === 0) return { ok: false, message: '消息是空的。' }
    // 实时反射手路由：无附件文本先过 bridge。handled=true 直接返回（user 气泡已由 bridge 发过），
    // handled=false 完全走下面原主 LLM 流程（prepareAttachments / maybeRotateSession / preempt）。
    if (trimmed && attachments.length === 0) {
      try {
        const routed = await this.ensureReflexBridge().handleUserText(trimmed, source)
        if (routed.handled) return { ok: true }
      } catch (error) {
        console.error(`dsh-orb: reflex onPrompt route failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    this.coWatch.yieldForUser()
    // 来源跟着这条指令走：旧回合还在跑时这里只排队（见 preempt），turnSource 要等新回合
    // 真正开始才改，否则旧回合剩下的帧会被当成新来源去路由，电脑喇叭的静音也会串。
    // Store the attachments first: the durable ids are what let the phone redraw the message as a
    // photo instead of the `[图片] 文件名` line, and they survive a reconnect.
    const prepared = await this.prepareAttachments(attachments)
    // Rotate before publishing the user bubble: newSession/resetTranscript clears blocks and
    // resets the session id, which would otherwise orphan or wipe the just-sent bubble.
    await this.maybeRotateSession()
    // A typed send (or the page's command-mode voice prompt) is the newest intent. It
    // preempts a running turn, or a previous voice command still waiting for its turn/end.
    const key = `user:${randomUUID()}`
    // Register the metadata *before* the block: a user block is published once, so anything
    // added to the map afterwards never reaches a phone that is already connected.
    if (prepared.view.length > 0) this.blockAttachments.set(key, prepared.view)
    // The bubble is what the phone reads back after a reconnect, so an image or a document
    // must leave a trace even when the sender typed nothing.
    this.block(key, 'user', attachmentBubble(trimmed, attachments), false, 'set')
    return await this.preempt(trimmed, key, prepared.parts, undefined, undefined, source, true)
  }

  /**
   * One prompt frame from the helper page: validate text + inline attachments, then send.
   * With a clientId every result returns exactly one prompt-ack (success or one refusal),
   * and refusals do not also spam the status line; legacy prompts keep their status-only path.
   */
  private handleHelperPrompt(message: { type: 'prompt'; text: string; attachments?: unknown; clientId?: string }, socket: Socket): void {
    const clientId = message.clientId
    const ack = (ok: boolean, refusal?: string): void => {
      if (clientId === undefined) return
      this.send(socket, { type: 'prompt-ack', clientId, ok, ...(ok ? {} : { message: refusal ?? '消息未发送。' }) })
    }
    const reject = (notice: string, ackMessage = notice): boolean => {
      if (clientId !== undefined) ack(false, ackMessage)
      else this.status(notice)
      return false
    }
    if (message.text.length > HELPER_MAX_PROMPT_CHARS) {
      reject(`消息未发送：一句话最多 ${HELPER_MAX_PROMPT_CHARS} 字。`)
      return
    }
    const parsed = parseHelperAttachments(message.attachments)
    if (!parsed.ok) {
      reject(`附件未发送：${parsed.error}`)
      return
    }
    const trimmed = message.text.trim()
    if (trimmed === '' && parsed.attachments.length === 0) {
      if (clientId !== undefined) ack(false, '消息是空的。')
      return
    }
    void this.onPrompt(message.text, parsed.attachments, 'ball').then((outcome) => {
      if (outcome.ok) {
        ack(true)
        return
      }
      console.error(`dsh-orb: helper prompt failed: ${outcome.message}`)
      const reason = parsed.attachments.length > 0 ? `附件未发送：${outcome.message}` : outcome.message
      if (clientId !== undefined) {
        ack(false, reason)
        return
      }
      // Legacy (no clientId) prompts keep the old status-only reporting.
      if (parsed.attachments.length > 0) this.status(reason)
      else if (outcome.message === SUPERSEDED_PROMPT) this.status(outcome.message)
    }).catch((error: unknown) => {
      const failure = error instanceof Error ? error.message : String(error)
      console.error(`dsh-orb: helper prompt failed: ${failure}`)
      const reason = parsed.attachments.length > 0 ? `附件未发送：${failure}` : failure
      if (clientId !== undefined) ack(false, reason)
      else this.status(reason)
    })
  }

  /**
   * 前台瘦身：闲聊会话不背工具（`{"preset":"chat"}`），省下固定开销、也省掉截图/剪贴板那条崩溃面。
   *
   * 但能力不能丢。这一句只要带动作词，就把会话换成 `computer-use` 的全能力会话再来一遍——
   * 也就是「升格直连」：她说「我来」之后，是真的能点开窗口、粘贴、发送的。
   * 换会话用 `sessionController.create`，和新建对话同一条路，adopt 之后这一轮直接发到新会话。
   */
  private async maybeEscalate(text: string): Promise<void> {
    if (this.agentPreset() !== 'chat') return
    if (!TASK_WORDS.test(text)) return
    try {
      const session = await this.ctx.sessionController.create({
        workspaceId: await this.workspaceId(),
        agentPreset: 'computer-use',
      })
      await this.adopt(session.sessionId)
      this.status('这活儿我亲自来（已切到全能力会话）')
    } catch (error) {
      // 升格失败不影响这一轮：留在闲聊会话里如实回一句，别把消息吞了。
      console.error(`dsh-orb: escalate failed: ${(error as Error).message}`)
    }
  }

  /**
   * 上下文超过阈值就换会话。
   *
   * 实测同一个会话：上下文一万时首字 4–5 秒，九万时 25–35 秒——模型和网络都没变。
   * 到阈值就把最近这段对话节选写进 `memory/short.md`，再换一个干净会话；
   * 下一轮的记忆注入把短期记忆带过去，话题不断，上下文回到一万以内。
   */
  private async maybeRotateSession(): Promise<void> {
    if (this.contextTokens < ROTATE_TOKENS) return
    const mode = this.store.chatMode()
    if (!mode.enabled || !mode.memory) return
    const workspace = chatModeWorkspace(mode)
    const digest = this.recentDigest()
    if (workspace !== '' && digest !== '') {
      try {
        await writeShortMemory(workspace, digest)
      } catch (error) {
        console.error(`dsh-orb: short memory write failed: ${(error as Error).message}`)
      }
    }
    const before = this.contextTokens
    this.contextTokens = 0
    try {
      await this.newSession()
    } catch (error) {
      console.error(`dsh-orb: rotate failed: ${(error as Error).message}`)
      return
    }
    this.status(`聊到 ${Math.round(before / 1000)}k 上下文，换了个新对话（短期记忆已归档）`)
  }

  /** 把当前会话的节选写进短期记忆；刚换的新会话（上下文太少）跳过。 */
  private async archiveContext(): Promise<void> {
    if (this.contextTokens < 2000) return
    const mode = this.store.chatMode()
    if (!mode.enabled || !mode.memory) return
    const workspace = chatModeWorkspace(mode)
    const digest = this.recentDigest()
    if (workspace === '' || digest === '') return
    try {
      await writeShortMemory(workspace, digest)
      this.status('上一段对话已归档进短期记忆')
    } catch (error) {
      console.error(`dsh-orb: short memory write failed: ${(error as Error).message}`)
    }
  }

  /** 最近几轮双方说的话，压成一段节选（工具输出不进摘要）。 */
  private recentDigest(): string {
    if (!this.sessionId) return ''
    const session = this.ctx.sessions.get(this.sessionId)
    if (!session) return ''
    const lines: string[] = []
    try {
      for (const event of session.snapshotEvents()) {
        const record = asRecord(event.data)
        if (event.type === 'user/message') {
          const source = asRecord(record?.source)?.kind
          if (source !== undefined && source !== 'user') continue
          const raw = userText(event.data)
          // 记忆快照会随用户消息一起存进会话；摘要前必须剥掉，
          // 否则 short.md 里会混进上一份记忆，越滚越大（曾被撑到 55 处标记）。
          const text = this.stripMemoryPrefix(raw).replace(/\s+/g, ' ').trim()
          if (text !== '') lines.push(`他：${text.slice(0, 100)}`)
        } else if (event.type === 'assistant/message') {
          const text = textOf(asRecord(record?.message)?.content).replace(/\s+/g, ' ').trim()
          if (text !== '') lines.push(`阿岚：${text.slice(0, 100)}`)
        }
      }
    } catch {
      return ''
    }
    // 攒满 DIGEST_BUDGET 为止。取舍改成「头尾各留一段」：
    // 只从最新往回截，长对话就只剩尾巴，开头那些「我们本来在干什么」全丢了；
    // 现在头部拿 30%，其余留给最近的对话，两头都接得住。
    //
    // 必须 join：`selectDigest` 返回的是行数组，而归档那边签名要的是整段文本。
    // 漏了这个 join 的后果实测是**静默失败**——`digest.trim is not a function` 被上层
    // catch 掉，只在日志里留一行，短期记忆就再也不更新了（2026-11-14 / 11-16 各中过）。
    return selectDigest(lines, DIGEST_BUDGET).join('\n')
  }

  /**
   * 每轮对话前把 `memory/` 三份刷进工作区的 AGENTS.md。
   * 只靠人设里那句「会话开始先读」实测不生效（四十多个回合一次没读过），
   * 把内容直接摆进提示词才是确定的；记忆文件没变时不会重复写盘。
   */
  /**
   * 这一轮前置给模型的记忆快照。
   * AGENTS.md 的指令链在悬浮球会话里实测不加载（预设提示词会加载），所以只能拼进模型输入；
   * 你看到的消息仍是原文，只有模型多看到这一段带标记的上下文。
   */
  /**
   * 去掉消息里附着的记忆快照，只留下真正由用户说的那句话。
   *
   * 新格式是「用户原话在前、快照在后」，旧格式（≤dsh.168）是快照在前、
   * `[用户刚刚说]` 标记后跟用户原话；两种都交给纯函数 stripMemorySnapshot 处理。
   */
  private stripMemoryPrefix(text: string): string {
    return stripMemorySnapshot(text)
  }

  /**
   * 取出真正由用户说的话（新旧格式都兼容）。
   *
   * 旧格式的 `[用户刚刚说]` 标记必须**从快照结尾往后**找：记忆正文本身也可能出现这几个字
   * （`MEMORY.md` 里就写过一条讲这件事的笔记），用 `indexOf` 会切在记忆正文中间，
   * 把半段记忆当成用户说的话记进 `short.md`。
   */
  private afterSnapshot(text: string): string {
    return stripMemorySnapshot(text)
  }

  /** 记下这一轮她说的原话，只留最近一小段：口头禅是**短期内**的重复，不是长期习惯。 */
  private rememberReply(text: string | undefined): void {
    const flat = text?.trim() ?? ''
    if (flat === '') return
    this.recentReplies.push(flat)
    // 留得比窗口多一点，窗口自己会再切一次；留太多会把早就戒掉的话算进来。
    while (this.recentReplies.length > 12) this.recentReplies.shift()
  }

  private memoryPrefix(): string {
    const mode = this.store.chatMode()
    if (!mode.enabled || !mode.memory) return ''
    const workspace = chatModeWorkspace(mode)
    if (workspace === '') return ''
    try {
      const block = renderMemoryBlock(workspace)
      // 「怎么跟他说话」那一节每轮都投，不进 sha1 去重：它是越聊越要靠它压住默认腔调的东西，
      // 而整块快照只投一次、之后每八轮续投，聊到二十轮风格条目早就不在上下文里了。
      // 它只有几行，重复投的成本可以忽略。
      const style = renderStyleBlock(workspace)
      if (block === '' && style === '') return ''
      // 时间感：她要知道这一轮和他上一轮隔了多久，否则「这么晚还不睡」永远说不出口。
      // 一行字，每轮都投——它比记忆块便宜得多，而且正是每轮都会变的那部分。
      const clock = renderClockLine(new Date(), this.lastUserTurnAt)
      // 口头禅：连着几条用同一套说法时把事实摆给她；不点她就会一直用下去。
      const tic = renderTicNudge(findTics(this.recentReplies))
      const header = tic === '' ? `${clock}\n` : `${clock}\n${tic}\n`
      this.memoryTurns++
      const tail = style === '' ? '' : `${style}\n\n`
      // 同一段对话里整块只投一次，之后每 8 轮续投一次。
      //
      // 快照是拼在**每条**用户消息前面的：一句三四千字，四十轮就是六万多个 token，
      // 而第 2 轮起它本来就已经躺在上下文里了——等于同一份记忆按轮次重复计费。
      // 只有「换了会话」或「记忆真的改了」才需要重发整块；其余轮次给一句指针就够。
      // 续投是保险：万一上下文被压缩掉开头的消息，最多八轮就能把记忆补回来。
      // 指纹里要剥掉「（13 小时前更新）」这种**年龄标签**：它随时间自己变，记忆内容没变。
      // 不剥的话，聊满一小时就有一轮哈希对不上，白投一整块（约 3900 字 ≈ 2000 token）。
      // 实测命中过：同一场对话里 13 小时前更新 → 刚刚，两次都是全量。
      const fingerprint = block.replace(/（(?:刚刚|\d+\s*(?:小时|天)前更新)）/g, '（）')
      const stamp = `${this.sessionId ?? ''}|${createHash('sha1').update(fingerprint).digest('hex')}`
      if (stamp !== this.lastMemoryInjected || this.memoryTurns % 8 === 0) {
        this.lastMemoryInjected = stamp
        return `[dsh-orb 记忆快照 · 插件注入，不是用户刚说的话]\n${header}${block}\n\n${tail}`
      }
      return `[dsh-orb 记忆快照 · 本次对话前面已经给过，内容没变]\n${header}\n${tail}`
    } catch {
      return ''
    }
  }

  private async refreshMemory(): Promise<void> {
    try {
      const mode = this.store.chatMode()
      if (!mode.enabled || !mode.memory) return
      const result = await syncMemory(mode)
      if (!result.ok) console.error(`dsh-orb: memory sync failed: ${result.error ?? 'unknown'}`)
    } catch (error) {
      console.error(`dsh-orb: memory sync failed: ${(error as Error).message}`)
    }
  }

  /** Start one new turn on the current session. The caller owns the user bubble. */
  private async submitPrompt(rawTrimmed: string, parts: readonly PromptPart[] = [], speechId?: string, source: TurnSource = 'ball', key?: string, alreadyRotated = false): Promise<PromptOutcome> {
    // 幂等：同一句话被重复提交时，不要把记忆前缀再叠一层。
    const trimmed = this.stripMemoryPrefix(rawTrimmed)
    this.lastPromptText = trimmed
    // 只有用户真的说话才更新基准；我们补的提醒不会盖掉它，也不会重置提醒次数。
    if (!trimmed.includes(SPIN_MARK)) {
      this.spinBasePrompt = trimmed
      this.spinNudges = 0
      // 记下这一轮他说的原话，回合结束时补一行日记（见 flushDiary）。
      // 自己醒的那一轮不算：那段提示词是我们注入的，开头自己就写着「不是他发的」，
      // 记成「他：…」等于往夜间整理的原料里掺假话（12-02 起漏了 18 行，2026-12-13 修）。
      if (!this.proactiveTurn) this.diaryPending = trimmed
      // 他开口了，被冷落降频立刻恢复（自己醒的那一轮不算）。
      if (!this.proactiveTurn) this.noteUserSpoke()
    }
    this.voice.activity()
    this.turnInterrupted = false
    // 聊得太久就先归档再换会话：这一步必须在 beginTurn 之前，否则新会话拿到的是上一轮的状态。
    if (!alreadyRotated) await this.maybeRotateSession()
    // 不再换会话：前台留在原地，重活交给 code_agent 派出去的 Worker（文章第 2 节）。
    this.beginTurn(speechId, source)
    // 记忆必须先落进 AGENTS.md 再发这条消息：模型的指令是在回合开始时读的。
    await this.refreshMemory()
    const memoryPrefix = this.memoryPrefix()
    let reflexContext = ''
    try {
      reflexContext = this.reflexBridge?.drainModelContextNote() ?? ''
    } catch {
      reflexContext = ''
    }
    // 实时操作结果摘要只拼进发给模型的 snapshotBlock（joinUserAndMemory 尾部），
    // stripMemorySnapshot 会从历史/气泡里剥掉它，所以用户气泡、diary、lastPromptText 全部干净。
    this.pendingMemoryPrefix = [reflexContext, memoryPrefix].filter((part) => part !== '').join('\n\n')
    // 上一轮的时间点已经用完了，现在才更新：这一行要给的是「到他这次开口为止隔了多久」。
    // 自己醒的那一轮不算他说话，否则时间感会被她的自言自语冲掉。
    if (!this.proactiveTurn) this.lastUserTurnAt = Date.now()
    if (this.sessionError && !this.sessionId) {
      // beginTurn already told voice the agent is busy. Ending the turn here
      // is what opens the microphone again; clearing the flag alone leaves it shut.
      this.finishTurn()
      this.status(this.sessionError)
      // A phone prompt that never reached the session must not linger as a durable user
      // bubble: drop it so the phone gets the same block-drop recovery as a failed preempt.
      if (source === 'mobile' && key !== undefined) this.dropBlock(key)
      return { ok: false, message: this.sessionError }
    }
    try {
      // Hand the foreground back before the agent's first capture. The user submitted from
      // the ball, so the ball is the system foreground window right now and the observation
      // walk would otherwise read it as the app the user is working in.
      this.foreground.restore()
      const sessionId = await this.ensureSession()
      await this.modelApply
      if (!this.timer) this.syncWatermark()
      this.watch()
      await this.ctx.sessionController.prompt({
        requestId: randomUUID(),
        sessionId,
        mode: 'queue',
        content: [
          // The user's real words always lead the message; the memory snapshot trails as context.
          { type: 'text', text: joinUserAndMemory(trimmed, this.pendingMemoryPrefix) },
          ...parts,
        ],
        clientTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      }, new AbortController().signal)
      this.voiceTrace.mark('prompt-return', { speechId, turn: this.turnEpoch, outcome: 'ok' })
      this.drain()
      return { ok: true }
    } catch (error) {
      this.voiceTrace.mark('prompt-return', { speechId, turn: this.turnEpoch, outcome: 'error' })
      this.finishTurn()
      const message = error instanceof Error ? error.message : String(error)
      console.error(`dsh-orb: prompt failed: ${message}`)
      this.status(message)
      if (source === 'mobile' && key !== undefined) this.dropBlock(key)
      return { ok: false, message }
    }
  }

  /**
   * 一句最新的用户命令：停掉旧轮和旧语音，等旧轮真正结束后，把这句话当成新消息另起一轮。
   * 打字、语音命令和插话都走这里；旧轮还在跑时不能立刻开始下一轮（官方要求同一会话只有一轮）。
   */
  private async preempt(trimmed: string, key: string, parts: readonly PromptPart[] = [], speechId?: string, speechTurn?: number, source: TurnSource = 'ball', alreadyRotated = false): Promise<PromptOutcome> {
    if (speechTurn !== undefined && speechTurn !== this.turnEpoch) {
      this.voiceTrace.mark('stale-interject', { speechId, turn: speechTurn, outcome: 'dropped' })
      return { ok: false, message: '这条语音指令已经过期。' }
    }
    // The latest command wins while the old turn is being stopped.
    this.settlePendingPrompt()
    this.voice.activity()

    if (!this.turnRunning || this.sessionId === undefined) {
      return await this.submitPrompt(trimmed, parts, speechId, source, key, alreadyRotated)
    }

    const pending = { text: trimmed, key, sessionId: this.sessionId, parts, speechId, source, alreadyRotated }
    this.pendingPrompt = pending
    // Stop the old speaker immediately, before cancel() and the eventual turn/end. The
    // remaining old-turn text stays muted until beginTurn rebuilds the queue.
    this.voice.prepareNewTurn()
    try {
      await this.cancelTurnForSpeech(speechId)
    } catch (error) {
      // A newer command, a stop, or a turn/end may have replaced this one already.
      if (this.pendingPrompt !== pending) return { ok: false, message: SUPERSEDED_PROMPT }
      this.pendingPrompt = undefined
      this.dropBlock(key)
      this.voice.resumeAfterInterjectFailure()
      const message = error instanceof Error ? error.message : String(error)
      console.error(`dsh-orb: prompt cancel failed: ${message}`)
      this.status(message)
      return { ok: false, message }
    }
    // The waiting bubble was dropped by a newer command/stop while cancel() was in flight:
    // this request was never accepted, so the phone must not receive an ack for it.
    if (this.pendingPrompt !== pending) return { ok: false, message: SUPERSEDED_PROMPT }
    return { ok: true }
  }

  private async onInterject(text: string, context: VoiceIntentContext = {}): Promise<void> {
    await this.interjectCommand(text, [], 'ball', context)
  }

  /**
   * The phone's `interject`: the same hard-stop + takeover as a spoken interjection, with the
   * phone as the source (mirrored to the desktop panel, PC speaker muted for the new turn) and
   * the same attachment handling as a phone prompt.
   */
  async interjectFromMobile(text: string, attachments: readonly MobileAttachment[] = []): Promise<void> {
    const outcome = await this.interjectCommand(text, attachments, 'mobile', {})
    // The gateway only acks a resolved callback; rejecting here is what turns the failed
    // takeover into an `error` (with the same clientId) instead of a late `accepted`.
    if (!outcome.ok) throw new Error(outcome.message)
  }

  private async interjectCommand(
    text: string,
    attachments: readonly MobileAttachment[],
    source: TurnSource,
    context: VoiceIntentContext,
  ): Promise<PromptOutcome> {
    const trimmed = text.trim()
    if (!trimmed && attachments.length === 0) return { ok: false, message: '消息是空的。' }
    // 语音插话与手机插话最终文本共用同一 reflex 路由（放在过期判断前，确保“停”一定能送到）。
    if (trimmed && attachments.length === 0) {
      try {
        const routed = await this.ensureReflexBridge().handleUserText(trimmed, source)
        if (routed.handled) return { ok: true }
      } catch (error) {
        console.error(`dsh-orb: reflex interject route failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (context.turn !== undefined && context.turn !== this.turnEpoch) {
      this.voiceTrace.mark('stale-interject', { speechId: context.speechId, turn: context.turn, outcome: 'dropped' })
      return { ok: false, message: '这条语音指令已经过期。' }
    }
    this.coWatch.yieldForUser()
    const prepared = await this.prepareAttachments(attachments)
    await this.maybeRotateSession()
    const key = `user:${randomUUID()}`
    if (prepared.view.length > 0) this.blockAttachments.set(key, prepared.view)
    this.block(key, 'user', attachmentBubble(trimmed, attachments), false, 'set')
    return await this.preempt(trimmed, key, prepared.parts, context.speechId, context.turn, source, true)
  }

  /** Only an acoustic keyword cancels before the final utterance; ordinary speech just ducks TTS. */
  private async onBargeIn(context: VoiceBargeContext): Promise<void> {
    if (context.turn !== undefined && context.turn !== this.turnEpoch) {
      this.voiceTrace.mark('stale-barge-in', { speechId: context.speechId, turn: context.turn, outcome: 'dropped' })
      return
    }
    if (context.reason === 'keyword') this.coWatch.yieldForUser()
    if (context.reason !== 'keyword' || !this.turnRunning) return
    try {
      await this.cancelTurnForSpeech(context.speechId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`dsh-orb: early cancel failed: ${message}`)
      this.status(message)
    }
  }

  private cancelTurnForSpeech(speechId?: string): Promise<void> {
    const epoch = this.turnEpoch
    const existing = this.turnCancel
    if (existing?.epoch === epoch) {
      this.voiceTrace.mark('cancel-reuse', { speechId, turn: epoch })
      return existing.promise
    }
    const sessionId = this.sessionId
    if (!this.turnRunning || sessionId === undefined) return Promise.resolve()
    this.voiceTrace.mark('cancel-request', { speechId, turn: epoch })
    const promise = (async () => {
      try {
        await this.ctx.sessionController.cancel({ sessionId })
        this.voiceTrace.mark('cancel-return', { speechId, turn: epoch, outcome: 'ok' })
        // The official cancel aborts the current step; turn/end lands after in-flight tools
        // settle. Drain once now so the normal 400 ms transcript poll is not the floor.
        this.drain()
      } catch (error) {
        this.voiceTrace.mark('cancel-return', { speechId, turn: epoch, outcome: 'error' })
        throw error
      } finally {
        // A cancelled/interrupted turn is over for co-watch too; resume() is a no-op unless
        // observation is active and was paused by yieldForUser.
        this.coWatch.resume()
      }
    })()
    this.turnCancel = { epoch, promise }
    return promise
  }

  /** Start the command waiting for the old turn's turn/end. */
  private startPendingPrompt(): void {
    const pending = this.pendingPrompt
    if (!pending) return
    this.pendingPrompt = undefined
    if (pending.sessionId !== this.sessionId) {
      this.dropBlock(pending.key)
      return
    }
    void this.submitPrompt(pending.text, pending.parts, pending.speechId, pending.source, pending.key, pending.alreadyRotated ?? false)
  }

  /** Drop a waiting command because a newer input or a stop replaced it. */
  private settlePendingPrompt(): void {
    const pending = this.pendingPrompt
    if (!pending) return
    this.pendingPrompt = undefined
    this.dropBlock(pending.key)
  }

  /**
   * Turn phone uploads into both prompt content and the metadata a bubble needs.
   *
   * An image is stored here so its durable id is known *before* the message is built; the
   * controller stores the same bytes again during admission, which is harmless because the
   * store is content addressed — the second write lands on the same object.
   */
  private async prepareAttachments(
    attachments: readonly MobileAttachment[],
  ): Promise<{ view: MobileBlockAttachment[]; parts: PromptPart[] }> {
    const view: MobileBlockAttachment[] = []
    const parts: PromptPart[] = []
    for (const item of attachments) {
      const store = this.attachmentStore()
      if (item.kind === 'image') {
        const data = item.data.toString('base64')
        parts.push({ type: 'image', mediaType: item.mediaType, data, name: item.name })
        if (store === undefined) {
          // The image still reaches the model; only the phone's thumbnail loses its id.
          console.error('dsh-orb: attachments service unavailable; sending the image without metadata')
          continue
        }
        const saved = await store.saveImage({
          data: item.data,
          mediaType: item.mediaType,
          name: item.name,
        }).catch((error: unknown) => {
          console.error(`dsh-orb: image save failed: ${error instanceof Error ? error.message : String(error)}`)
          return undefined
        })
        if (saved !== undefined) {
          view.push({
            kind: 'image',
            attachmentId: String(saved.attachmentId),
            mediaType: saved.mediaType,
            width: saved.width,
            height: saved.height,
            name: item.name,
            bytes: saved.bytes,
          })
        }
        continue
      }
      if (store === undefined) throw new Error('宿主没有附件存储，暂时收不了文件。')
      const saved = await store.saveFile({ data: item.data, name: item.name })
      // A `file` block never reaches the model as content: DSH projects it into "read this
      // path with your tools", and resolves that path inside the agent's own filesystem
      // world — which does not mount the attachment store, so she would only learn the
      // limitation. Hand her a copy inside her workspace and name it in plain text.
      const copy = await this.saveInboxCopy(item.data, item.name)
      parts.push({
        type: 'text',
        text: copy === undefined
          ? `[文件] ${item.name}（${saved.bytes} 字节）收到了，但没能落到可读目录，读不到内容。`
          : `[文件] ${item.name}（${saved.bytes} 字节）已存到 ${copy}，需要时直接用文件工具读它。`,
      })
      view.push({
        kind: 'file',
        attachmentId: String(saved.attachmentId),
        mediaType: item.mediaType,
        // `saved.name` is the store's sanitized leaf, which is percent-encoded on disk;
        // the name the phone sent is the one a person should read.
        name: item.name,
        bytes: saved.bytes,
      })
    }
    return { view, parts }
  }

  /**
   * Write a readable copy of one phone upload into her workspace and return its path.
   * Collisions keep both files (`name-2.docx`), so sending the same name twice never
   * silently overwrites what she was looking at.
   */
  private async saveInboxCopy(data: Buffer, name: string): Promise<string | undefined> {
    const workspace = this.store.workspaceDirectory()
    const root = join(workspace, 'inbox')
    try {
      await mkdir(root, { recursive: true })
      const safe = safeFileName(name)
      const dot = safe.lastIndexOf('.')
      const stem = dot > 0 ? safe.slice(0, dot) : safe
      const tail = dot > 0 ? safe.slice(dot) : ''
      let target = join(root, safe)
      for (let n = 2; existsSync(target) && n < 100; n++) target = join(root, `${stem}-${String(n)}${tail}`)
      await writeFile(target, data)
      return target
    } catch (error) {
      console.error(`dsh-orb: inbox copy failed: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  /** The durable attachment service, present on every Host that can take an image. */
  private attachmentStore(): {
    saveImage(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<{
      attachmentId: unknown
      mediaType: string
      bytes: number
      width: number
      height: number
      name?: string
    }>
    saveFile(input: { data: Uint8Array; name?: string }): Promise<{ attachmentId: unknown; name: string; bytes: number }>
  } | undefined {
    return this.ctx.get('attachments') as {
      saveImage(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<{
        attachmentId: unknown
        mediaType: string
        bytes: number
        width: number
        height: number
        name?: string
      }>
      saveFile(input: { data: Uint8Array; name?: string }): Promise<{ attachmentId: unknown; name: string; bytes: number }>
    } | undefined
  }

  /**
   * Read one stored object back for the phone; the id is a content hash, never a path.
   *
   * 两个桶都要找：`saveImage` 落 `objects/`，`saveFile` 落 `file-objects/`（另在 `files/`
   * 下按原名留一份副本）。手机只知道一个 `sha256:` id，不知道它当初是图片还是文件，
   * 只查一个桶就会让「她发来的文件」全部 404 —— 2026-12-06 真机上就是这么栽的。
   */
  private readAttachment(attachmentId: string): { mediaType: string; data: Buffer } | undefined {
    const match = /^sha256:([a-f0-9]{64})$/.exec(attachmentId)
    if (!match) return undefined
    const hex = match[1] as string
    for (const bucket of ['objects', 'file-objects']) {
      const path = dshHomePath('attachments', 'v1', bucket, hex.slice(0, 2), hex)
      if (!existsSync(path)) continue
      try {
        const data = readFileSync(path)
        return { mediaType: sniffMediaType(data), data }
      } catch {
        return undefined
      }
    }
    return undefined
  }

  private async ensureSession(): Promise<string> {
    if (this.sessionId) return this.sessionId
    this.creating ??= this.createSession().finally(() => {
      this.creating = undefined
    })
    return this.creating
  }

  /**
   * 这个会话的系统提示里有没有当前人设的名字。
   * 预设提示词只在会话创建时组合一次，所以「改人设」必须靠换会话才生效。
   */
  private sessionPersonaCurrent(): boolean {
    const mode = this.store.chatMode()
    if (!mode.enabled || !mode.memory) return true
    const marker = mode.personaName.trim()
    if (marker === '' || this.sessionId === undefined) return true
    const session = this.ctx.sessions.get(this.sessionId)
    if (!session) return true
    try {
      for (const event of session.snapshotEvents()) {
        if (event.type !== 'system/message') continue
        return JSON.stringify(event.data ?? '').includes(marker)
      }
    } catch {
      return true
    }
    // 还没有系统消息（空会话）：当作可接受，免得每次启动都重建。
    return true
  }

  private async createSession(): Promise<string> {
    const workspaceId = await this.workspaceId()
    const saved = await readSavedSession(this.sessionFile)
    if (saved !== undefined) {
      if (await this.openConversation(saved)) {
        const adopted = this.adopt(saved)
        // 人设是会话创建时组合进预设提示词的：旧会话没有当前人设就换新会话，
        // 否则改了人设永远不生效，只能等用户手动点「新对话」。
        if (this.sessionPersonaCurrent()) return adopted
        console.error('dsh-orb: adopted session predates the current persona; starting a fresh one')
        this.sessionId = undefined
        await rm(this.sessionFile, { force: true })
      }
      console.error('dsh-orb: saved session cannot be opened; creating a new one')
      await rm(this.sessionFile, { force: true })
    }
    const preset = this.agentPreset()
    let session
    try {
      session = await this.ctx.sessionController.create({ workspaceId, agentPreset: preset })
    } catch (error) {
      // 配了个不存在的 preset 时不能让球开不了会话：退回全能力档，如实记一行。
      console.error(`dsh-orb: preset "${preset}" rejected (${(error as Error).message}); falling back to computer-use`)
      session = await this.ctx.sessionController.create({ workspaceId, agentPreset: 'computer-use' })
    }
    return this.adopt(session.sessionId)
  }

  /**
   * 悬浮球会话用哪个 agent preset。默认 `computer-use`（能动桌面、能截图、能操作剪贴板）。
   *
   * 两次宿主崩溃（0xC0000374，堆损坏）都发生在它的截图/剪贴板路径上；
   * 想避开就把 profile 里的 `orb-agent-preset.json` 写成 `{"preset":"chat"}`：
   * 少一套工具 schema，首字也更快，代价是不能替你在桌面上操作。
   */
  private agentPreset(): string {
    const fallback = 'computer-use'
    try {
      const file = join(this.store.dir, 'orb-agent-preset.json')
      if (!existsSync(file)) return fallback
      const raw = JSON.parse(readFileSync(file, 'utf8')) as { preset?: unknown }
      const preset = typeof raw.preset === 'string' ? raw.preset.trim() : ''
      return preset === '' ? fallback : preset
    } catch {
      return fallback
    }
  }

  /**
   * Make one stored or already-live conversation current, keeping its identity.
   *
   * `sessionController.create` cannot open a conversation that has any history. Since dsh 0.2.1 a
   * named Session is reused only while it is still blank; one that has started a turn "stays
   * unchanged, and a new Session is created instead" — which is how clicking a history row used to
   * land the ball in an empty untitled chat. `resolveAgent` is the documented resolve-or-resume
   * entry: it keeps a live Agent, resumes a cold one, and re-mounts the preset the Session recorded.
   */
  private async openConversation(sessionId: string): Promise<boolean> {
    try {
      const resolved = await this.ctx.sessionController.resolveAgent(sessionId)
      if ('error' in resolved) {
        const reason = resolved.error instanceof Error ? resolved.error.message : JSON.stringify(resolved.error)
        console.error(`dsh-orb: session ${sessionId} cannot be opened: ${reason}`)
        return false
      }
      return true
    } catch (error) {
      console.error(`dsh-orb: session ${sessionId} cannot be opened: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  private workspaceId(): Promise<string> {
    this.workspaceTask ??= this.createWorkspace().catch((error: unknown) => {
      this.workspaceTask = undefined
      throw error
    })
    return this.workspaceTask
  }

  private async createWorkspace(): Promise<string> {
    const workspace = this.store.workspaceDirectory()
    await mkdir(workspace, { recursive: true })
    const created = await this.ctx.workspaceController.create({ path: workspace })
    return created.workspace.workspaceId
  }

  private async adopt(sessionId: string): Promise<string> {
    const id = await this.remember(sessionId)
    // Refresh before the model is applied: a sign-in that happened since the last
    // chrome publish must reach this session, not the one after it.
    await this.refreshModelDefaults()
    pinSessionId(this.ctx, id, this.store.permission(), this.store.workspaceDirectory())
    // Model validation can consult slow provider catalogs (DSH 0.3.0). Apply it in
    // the background so the helper appears immediately; submitPrompt awaits this
    // before starting a turn, so the session can never talk with a stale model.
    this.modelApply = this.applyOverlayQuiet(id)
    return id
  }

  /**
   * Refresh the unpicked-track fallback from the live catalog and the main-window
   * default, keeping the previous one when that read fails. The settings page calls this
   * through the plugin entry, so the value it shows is the one a session would use even
   * when the ball never starts.
   */
  async refreshModelDefaults(): Promise<void> {
    try {
      const refreshed = await refreshModelFallback(this.ctx, this.store)
      if (refreshed.degraded && !this.catalogSlowLogged) {
        this.catalogSlowLogged = true
        console.error('dsh-orb: model catalog is slow; following the product default until it answers')
      }
    } catch (error) {
      console.error(`dsh-orb: model fallback failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Start the opt-in phone gateway without requiring the desktop helper. Turning the ball
   * off therefore does not kill a phone conversation; unloading the plugin still closes it.
   */
  async startMobile(): Promise<void> {
    this.mobileStopped = false
    if (this.mobile) return
    this.mobileStarting ??= (async () => {
      const settings = readMobileSettings(this.store.dir)
      if (!settings.enabled) return
      const audio = new MobileAudioOutbox(dshHomePath('dsh-orb', 'mobile-audio'))
      audio.start()
      this.mobileAudio = audio
      const gateway = new MobileGateway({
        name: () => {
          const name = this.store.chatMode().personaName.trim()
          return name === '' ? '阿岚' : name
        },
        snapshot: () => this.mobileSnapshot(),
        prompt: async (text, attachments) => {
          const outcome = await this.onPrompt(text, attachments, 'mobile')
          if (!outcome.ok) throw new Error(outcome.message)
        },
        interject: (text, attachments) => this.interjectFromMobile(text, attachments),
        readAttachment: (attachmentId) => this.readAttachment(attachmentId),
        stop: async () => {
          if (this.sessionId && this.turnRunning) await this.stopTurn(this.turnEpoch)
        },
      }, audio)
      let endpoint
      try {
        endpoint = await gateway.start(settings)
      } catch (error) {
        audio.stop()
        this.mobileAudio = undefined
        throw error
      }
      if (!endpoint) return
      if (this.mobileStopped) {
        await gateway.stop()
        audio.stop()
        this.mobileAudio = undefined
        return
      }
      this.mobile = gateway
      // The pairing token and chat text deliberately never reach the host log.
      console.error(`dsh-orb: mobile gateway ${endpoint.host}:${endpoint.port}`)
    })().finally(() => { this.mobileStarting = undefined })
    return this.mobileStarting
  }

  stopMobile(): void {
    this.mobileStopped = true
    const gateway = this.mobile
    this.mobile = undefined
    this.mobileAudio?.stop()
    this.mobileAudio = undefined
    if (gateway) void gateway.stop()
  }

  /**
   * 她主动把电脑上的一个文件/图片发到他手机。
   *
   * 走的还是「块 + 附件 id」这条老路：字节交给官方附件库（手机用 `readAttachment` 的同一个 id
   * 取回去），块由 {@link block} 记进历史，所以重连、重启后的快照里还是这张卡，不是一句文字。
   * 手机不在线也算成功——块已经记下了，手机下次连上补看；「发没发出去」不能拿在线人数当判据。
   */
  async sendToPhone(input: { path: string; caption?: string }): Promise<{ ok: boolean; error?: string; sent?: boolean }> {
    const raw = input.path.trim()
    if (raw === '') return { ok: false, error: '要发哪个文件？路径是空的。' }
    // 相对路径按她的工作区解析：她嘴里的 `inbox/报表.xlsx` 和工作区里的那个文件是同一个。
    const target = isAbsolute(raw) ? resolve(raw) : resolve(this.store.workspaceDirectory(), raw)
    let info
    try {
      info = await stat(target)
    } catch {
      return { ok: false, error: `找不到这个文件：${target}` }
    }
    if (info.isDirectory()) return { ok: false, error: `${target} 是个目录，只能发单个文件。` }
    if (!info.isFile()) return { ok: false, error: `${target} 不是普通文件。` }
    if (info.size > MOBILE_MAX_UPLOAD_BYTES) {
      return { ok: false, error: `文件太大（${megabytesLabel(info.size)}），手机最多收 ${megabytesLabel(MOBILE_MAX_UPLOAD_BYTES)}。` }
    }
    const name = basename(target)
    let data: Buffer
    try {
      data = await readFile(target)
    } catch (error) {
      return { ok: false, error: `读不了这个文件：${error instanceof Error ? error.message : String(error)}` }
    }
    const view = await this.storePhoneAttachment(data, name, imageMediaTypeOf(name))
    if (view === undefined) return { ok: false, error: `附件库没收下这个文件：${name}` }
    const caption = (input.caption ?? '').trim()
    const key = `assistant:${randomUUID()}`
    // 和 user 块同一条规矩：块只发布一次，元数据必须在发布之前登记，否则已经连着的手机只看到一条空消息。
    this.blockAttachments.set(key, [view])
    // 没有说明也得有一个非空文本：block() 会丢掉空块，而重连后的历史全靠这条块还原卡片。
    // 这时文本只是 `[图片] 名字` 这种标签，手机画卡片时会把它藏掉，所以也不该念出来。
    const text = caption === '' ? attachmentLabelOf('', [view]) : caption
    this.block(key, 'assistant', text, false, 'set', undefined, undefined, caption === '')
    return { ok: true, sent: true }
  }

  /**
   * 把一份字节写进官方附件库，返回手机画卡片要的元数据。
   *
   * 和收手机文件时是同一个库、同一套 id：这里不另存一份，`readAttachment` 按 id 取回的就是这份。
   * 后缀像图片但存不进去（改过后缀的文本、截断的 png）时退回文件卡，至少别让整次发送失败。
   */
  private async storePhoneAttachment(
    data: Buffer,
    name: string,
    mediaType: string | undefined,
  ): Promise<MobileBlockAttachment | undefined> {
    const store = this.attachmentStore()
    if (store === undefined) return undefined
    if (mediaType !== undefined) {
      try {
        const saved = await store.saveImage({ data, mediaType, name })
        return {
          kind: 'image',
          attachmentId: String(saved.attachmentId),
          mediaType: saved.mediaType,
          width: saved.width,
          height: saved.height,
          name,
          bytes: saved.bytes,
        }
      } catch (error) {
        console.error(`dsh-orb: phone image save failed, sending it as a file: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    try {
      const saved = await store.saveFile({ data, name })
      return {
        kind: 'file',
        attachmentId: String(saved.attachmentId),
        ...(mediaType === undefined ? {} : { mediaType }),
        name,
        bytes: saved.bytes,
      }
    } catch (error) {
      console.error(`dsh-orb: phone file save failed: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  /**
   * 自处时间：让她在没人叫的时候也能自己醒过来。
   *
   * 宿主只负责到点叫醒她、告诉她几点了、今天已经主动过几次；**说不说、说什么由她自己定**。
   * 配置在 profile 的 `orb-proactive.json`；文件不存在或 enabled 不为 true 就什么都不做。
   */
  startProactive(): void {
    this.stopProactive()
    const settings = readProactiveSettings(this.store.dir)
    if (!settings.enabled || settings.windows.length === 0 || settings.maxPerDay <= 0) return
    this.proactive = settings
    const now = new Date()
    const state = readProactiveState(this.store.dir)
    this.proactiveDay = localDay(now)
    // 同一天重启：已经叫过哪个窗口、已经说过几次都还作数。
    // 只放内存的话，每次重建都会把同一个「21:30」重放一遍，而那正好是她说的那句话。
    const sameDay = state.day === this.proactiveDay
    this.proactiveSpoken = sameDay ? state.spoken : 0
    this.proactiveFired.clear()
    if (sameDay) for (const at of state.fired) this.proactiveFired.add(at)
    // 排好的那一趟也接着等：重启不该在同一个窗口里重掷一次，更不该把它提前。
    this.proactivePlan = sameDay ? state.plan : undefined
    this.proactiveLastSpokenAt = state.lastSpokenAt
    this.proactiveLastUserAt = state.lastUserAt
    this.proactiveTimer = setInterval(() => { this.tickProactive() }, 30_000)
    this.proactiveTimer.unref?.()
  }

  stopProactive(): void {
    if (this.proactiveTimer !== undefined) clearInterval(this.proactiveTimer)
    this.proactiveTimer = undefined
    this.proactive = undefined
    this.proactivePlan = undefined
    this.proactiveTurn = false
    this.proactiveSpoke = false
  }

  /** 当天的额度、叫过的窗口、两个人上次说话的时间，合成一份可落盘的状态。 */
  private proactiveSnapshot(): ProactiveState {
    return {
      day: this.proactiveDay,
      fired: [...this.proactiveFired],
      spoken: this.proactiveSpoken,
      ...(this.proactivePlan === undefined ? {} : { plan: this.proactivePlan }),
      ...(this.proactiveLastSpokenAt === undefined ? {} : { lastSpokenAt: this.proactiveLastSpokenAt }),
      ...(this.proactiveLastUserAt === undefined ? {} : { lastUserAt: this.proactiveLastUserAt }),
    }
  }

  /** 落盘失败只当没写：状态丢了最多少降一次频，不该让宿主报错。 */
  private saveProactive(): void {
    if (this.proactive === undefined) return
    writeProactiveState(this.store.dir, this.proactiveSnapshot())
  }

  /**
   * 这一趟的分享欲够不够。读不到文件就当没有燃料——宁可少邀请一次，
   * 也别因为一份笔记的格式变了就把宿主拖下水。
   */
  private shareReading(now: Date, cadence: ProactiveCadence): ShareReading {
    try {
      const workspace = this.store.workspaceDirectory()
      const facts = workspace.trim() === '' ? {} : collectFacts(workspace)
      return shareUrge(
        facts,
        {
          spokenToday: this.proactiveSpoken,
          maxPerDay: cadence.maxPerDay,
          // 降频已经把今天收成一趟了：分享欲不再重复扣「他没回」这笔账。
          scheduleQuiet: cadence.mode !== 'normal',
          ...(this.proactiveLastSpokenAt === undefined ? {} : { lastSpokenAt: this.proactiveLastSpokenAt }),
          ...(this.proactiveLastUserAt === undefined ? {} : { lastUserAt: this.proactiveLastUserAt }),
        },
        now,
      )
    } catch {
      return { urge: 0, bar: 1, invite: false, fuel: [] }
    }
  }

  /** 她的兴趣清单；工作区没配或文件还没写就不提这一段。 */
  private interestsBriefing(): { interests?: string } {
    try {
      const workspace = this.store.workspaceDirectory()
      if (workspace.trim() === '') return {}
      const text = readInterests(workspace)
      return text === '' ? {} : { interests: text }
    } catch {
      return {}
    }
  }

  /** 他开口了：降频立刻恢复，不用等下一次醒来才发现。 */
  private noteUserSpoke(): void {
    if (this.proactive === undefined) return
    this.proactiveLastUserAt = new Date().toISOString()
    this.saveProactive()
  }

  /** 她真的说了话：这才算一次额度，并记下「他还没回」的起点。 */
  private noteProactiveSpoke(): void {
    if (this.proactive === undefined) return
    this.proactiveSpoken += 1
    this.proactiveLastSpokenAt = new Date().toISOString()
    this.saveProactive()
  }

  private tickProactive(): void {
    const settings = this.proactive
    if (settings === undefined) return
    const now = new Date()
    const day = localDay(now)
    if (day !== this.proactiveDay) {
      this.proactiveDay = day
      this.proactiveSpoken = 0
      this.proactiveFired.clear()
      this.proactivePlan = undefined
      this.saveProactive()
    }
    // 正在干活就别插话：这一趟错过就等下一个窗口，不补发。
    if (this.turnRunning) return
    const cadence = proactiveCadence(settings, this.proactiveSnapshot(), now)
    if (cadence.skipToday || this.proactiveSpoken >= cadence.maxPerDay) return
    const tick = wakeTick({
      now,
      windows: cadence.windows,
      fired: this.proactiveFired,
      skipChance: settings.skipChance,
      ...(this.proactivePlan === undefined ? {} : { plan: this.proactivePlan }),
    })
    // 宿主掷出的「这一趟不醒」：窗口作废，等下一个。不占额度，也不进她的上下文。
    if (tick.skip !== undefined) {
      this.proactiveFired.add(`${day} ${tick.skip.window}`)
      this.proactivePlan = undefined
      this.saveProactive()
      // 「骰子跳过了」和「机器没开」在日志里本来长得一样，分不出来（2026-12-13 补）。
      console.error(`dsh-orb: proactive skip window=${tick.skip.window}`)
      return
    }
    if (tick.wake !== undefined) {
      this.proactiveFired.add(`${day} ${tick.wake.window}`)
      this.proactivePlan = undefined
      this.proactiveTurn = true
      this.proactiveSpoke = false
      // 醒来**不**预支额度：只有她真开口才算一次。叫醒她就扣一次，等于逼她要么说话要么浪费机会。
      this.saveProactive()
      // 分享欲只决定「邀不邀请」：分数进日志给人调参，不进她的上下文。
      const share = this.shareReading(now, cadence)
      console.error(`dsh-orb: proactive urge=${share.urge} bar=${share.bar} ${share.invite ? 'invite' : 'quiet'} fuel=${share.fuel.length}`)
      const text = renderProactivePrompt(settings, now, {
        spokenToday: this.proactiveSpoken,
        mode: cadence.mode,
        invite: share.invite,
        fuel: share.fuel.map((item) => item.label),
        ...(this.proactiveLastUserAt === undefined ? {} : { lastUserAt: this.proactiveLastUserAt }),
        ...(this.proactiveLastSpokenAt === undefined ? {} : { lastSpokenAt: this.proactiveLastSpokenAt }),
        ...this.interestsBriefing(),
      })
      void this.submitPrompt(text).catch((error: unknown) => {
        this.proactiveTurn = false
        this.proactiveSpoke = false
        console.error(`dsh-orb: proactive prompt failed: ${(error as Error).message}`)
      })
      return
    }
    if (tick.plan !== undefined) {
      const moved = this.proactivePlan?.at !== tick.plan.at || this.proactivePlan?.window !== tick.plan.window
      this.proactivePlan = tick.plan
      if (moved) {
        this.saveProactive()
        // 排好了哪一趟也留一行：没有它，就只能从「为什么没醒」倒推。
        console.error(`dsh-orb: proactive plan window=${tick.plan.window} at=${localClock(new Date(tick.plan.at))}`)
      }
      return
    }
    // 今天没有还能用的窗口了：把手上那份计划收掉，别留一份过期的在盘上。
    if (this.proactivePlan !== undefined) {
      this.proactivePlan = undefined
      this.saveProactive()
    }
  }

  /** A fresh phone connection gets whole messages, never a token-by-token reconstruction task. */
  private mobileSnapshot(): { sessionId: string | null; running: boolean; messages: MobileMessage[]; audio: MobileAudioClip[] } {
    const messages: MobileMessage[] = []
    for (const key of this.blockOrder) {
      const item = this.blocks.get(key)
      // 手机只读跟她的对话：后台 agent 的完成回执（notice）不上手机，桌面照旧显示。
      if (!item || (item.kind !== 'user' && item.kind !== 'assistant')) continue
      const text = item.kind === 'user' ? this.stripMemoryPrefix(item.text) : item.text
      if (text.trim() === '') continue
      // 附件不止用户那头有：她自己发过来的文件和图，手机上也得以卡片画出来。
      const attachments = this.blockAttachments.get(item.key)
      messages.push({
        key: item.key,
        kind: item.kind,
        text,
        running: item.running,
        ...(item.response ? { response: true } : {}),
        ...(item.interrupted ? { interrupted: true } : {}),
        ...(attachments === undefined ? {} : { attachments }),
      })
    }
    return { sessionId: this.sessionId ?? null, running: this.turnRunning, messages, audio: this.mobileAudio?.list() ?? [] }
  }

  private async remember(sessionId: string): Promise<string> {
    this.sessionId = sessionId
    this.sessionError = undefined
    // The panel shows this conversation from here on. Publishing it is what keeps every other ball
    // conversation — each still a live agent a completion notice can wake — off the screen and the
    // shell: they keep their text, search, question, and background tools, and lose the rest.
    publishScreenOwner(sessionId)
    try {
      await mkdir(dirname(this.sessionFile), { recursive: true })
      await writeFile(this.sessionFile, `${JSON.stringify({ sessionId })}\n`)
    } catch (error) {
      console.error(`dsh-orb: could not save session id: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.broadcast({ type: 'session', sessionId })
    console.error(`dsh-orb: session ${sessionId}`)
    return sessionId
  }

  private syncWatermark(): void {
    if (!this.sessionId) return
    const session = this.ctx.sessions.get(this.sessionId)
    if (!session) return
    for (const event of session.snapshotEvents()) {
      const seq = Number(event.seq)
      if (seq > this.watermark) this.watermark = seq
    }
  }

  private watch(): void {
    if (!this.timer) this.timer = setInterval(() => this.drain(), 400)
    this.armIdle()
  }

  /** Warn after 3 quiet minutes, but keep polling until the session goes idle. */
  private armIdle(): void {
    if (this.giveUp) clearTimeout(this.giveUp)
    this.giveUp = setTimeout(() => {
      if (!this.turnRunning) return
      if (this.pending) {
        this.armIdle()
        return
      }
      if (!this.idleWarned) {
        this.idleWarned = true
        this.status('等待超时')
      }
    }, 180_000)
  }

  private stopWatch(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    if (this.giveUp) clearTimeout(this.giveUp)
    this.giveUp = undefined
  }

  private drain(): void {
    if (!this.sessionId) return
    const session = this.ctx.sessions.get(this.sessionId)
    if (!session) {
      if (!this.missingLogged) {
        this.missingLogged = true
        console.error('dsh-orb: session is not in the store yet')
      }
      return
    }
    this.missingLogged = false
    let fresh = false
    try {
      for (const event of session.snapshotEvents()) {
        const seq = Number(event.seq)
        if (seq <= this.watermark) continue
        this.watermark = seq
        fresh = true
        this.consume(event.type, event.data, seq)
      }
    } catch (error) {
      console.error(`dsh-orb: transcript read failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (fresh && this.turnRunning) {
      this.idleWarned = false
      this.lastEventAt = Date.now()
      this.armIdle()
    }
  }

  private consume(type: string, data: unknown, seq: number): void {
    if (type === 'compaction/end') {
      // 压缩把开头的用户消息和其中的记忆块换成了摘要：后面的上下文里已经没有完整记忆了。
      // 清掉指纹，下一条用户消息必须重新带整块记忆，而不是「前面已经给过」的指针。
      this.lastMemoryInjected = ''
      return
    }
    if (type === 'user/message') {
      const record = asRecord(data)
      const sourceKind = asRecord(record?.source)?.kind
      if (sourceKind === 'user' || sourceKind === undefined) {
        if (!this.replaying) return
        const text = userText(data)
        // A photo sent without a caption has no text of its own: the stored message is an
        // image part only, so without this the message would vanish from the transcript.
        const attachments = attachmentsOf(asRecord(data)?.content)
        if (!text.trim() && attachments.length === 0) return
        const key = `user:${seq}`
        this.block(key, 'user', attachmentLabelOf(text, attachments), false, 'set')
        if (attachments.length > 0) this.blockAttachments.set(key, attachments)
        return
      }
      // The code_agent completion report is the only notice the ball shows as
      // a card: pre-step context injections (frontmost window, etc.) share the
      // source shape and stay invisible.
      const text = stripNoticeGuards(textOf(record?.content))
      if (!isCompletionNotice(text)) return
      this.block(`notice:${seq}`, 'notice', text, false, 'set')
      return
    }
    if (type === 'turn/start') {
      // A wake turn (e.g. the code_agent completion followup) starts without a
      // ball prompt; the ball still shows it as running, stop button included.
      if (this.turnRunning) return
      this.turnInterrupted = false
      this.beginTurn()
      this.armIdle()
      return
    }
    if (type === 'assistant/chunk') {
      this.onChunk(data)
      return
    }
    if (type === 'assistant/message') {
      this.onAssistant(data)
      return
    }
    if (type === 'tool/call') {
      const name = toolName(data)
      if (!name) return
      this.noteToolCall(name, toolArguments(data))
      const id = callId(data)
      const existing = id ? undefined : this.runningTool(name)
      const key = id ? `tool:${id}` : existing ?? `tool:${seq}`
      this.block(key, 'tool', name, false, 'set', {
        args: clip(toolArguments(data), 4000),
      })
      return
    }
    if (type === 'tool/result') {
      this.onToolResult(data)
      return
    }
    if (type === 'turn/end') {
      this.finishTurn()
      // The old turn is really gone; now the pending command can become the next turn.
      this.startPendingPrompt()
    }
  }

  /** Join a settled result to its call by id, carrying error state and meta. */
  private onToolResult(data: unknown): void {
    const record = asRecord(data)
    if (!record) return
    const id = callId(record)
    const message = asRecord(record.message)
    const callIdValue = id || (message ? callIdValueOf(message) : '')
    if (!callIdValue) return
    const key = `tool:${callIdValue}`
    const existing = this.blocks.get(key)
    const name = existing?.kind === 'tool' ? existing.text : toolName(record) || ''
    const content = Array.isArray(message?.content) ? message?.content : []
    const error = asRecord(record.error)
    if (error !== undefined || message?.isError === true) this.spinErrors += 1
    else this.spinErrors = 0
    const detail: ToolDetail = {
      args: existing?.detail?.args ?? '',
      result: clip(resultText(content, error ?? undefined), 8000),
      isError: message?.isError === true,
      ...(error === undefined ? {} : {
        error: {
          name: typeof error.name === 'string' ? error.name : 'Error',
          code: typeof error.code === 'string' ? error.code : 'unknown',
          ...(typeof error.reason === 'string' ? { reason: clip(error.reason, 2000) } : {}),
        },
      }),
      meta: clip(jsonText(record.meta), 12000),
      cwd: this.sessionCwd(),
    }
    this.block(key, 'tool', name, false, 'set', detail)
  }

  private sessionCwd(): string {
    if (!this.sessionId) return ''
    return this.ctx.sessions.get(this.sessionId)?.header?.cwd ?? ''
  }

  private onChunk(data: unknown): void {
    const record = asRecord(data)
    const chunk = asRecord(record?.chunk)
    if (!record || !chunk) return
    const turn = numberOf(record.turn)
    const step = numberOf(record.step)
    const index = numberOf(chunk.index)
    const key = `b:${turn}:${step}:${index}`
    this.liveStep = `${turn}:${step}`
    try {
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        this.block(key, 'assistant', chunk.text, true, 'append')
        return
      }
      if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
        this.block(key, 'reasoning', chunk.text, true, 'append')
        return
      }
      if (chunk.type === 'tool-call-delta') {
        // The model has started a tool call. Anything it said before this belongs to a
        // mid-turn step; tell voice now, not when the tool block gets its name or result.
        const stepKey = `${turn}:${step}`
        if (!this.replaying && !this.toolVoiceSteps.has(stepKey)) {
          this.toolVoiceSteps.add(stepKey)
          this.voice.tool()
        }
        const name = typeof chunk.name === 'string' ? chunk.name : ''
        if (!name) return
        const id = typeof chunk.id === 'string' ? chunk.id : ''
        const delta = typeof chunk.argumentsDelta === 'string' ? chunk.argumentsDelta : ''
        const toolKey = id ? `tool:${id}` : `b:${turn}:${step}:${index}`
        const previous = this.blocks.get(toolKey)
        this.block(toolKey, 'tool', name, true, 'set', {
          args: clip(`${previous?.detail?.args ?? ''}${delta}`, 4000),
        })
        return
      }
      if (chunk.type === 'block-end') this.applyContent(key, chunk.block, false)
    } finally {
      this.liveStep = undefined
    }
  }

  /**
   * Settle one assistant message like Harness settleAssistant: the transient
   * streamed blocks are consumed in place (kind + order) and whatever the
   * message did not claim is dropped, so no stale copy can survive the fold.
   */
  private onAssistant(data: unknown): void {
    const record = asRecord(data)
    if (!record) return
    const turn = numberOf(record.turn)
    const step = numberOf(record.step)
    const usage = readUsage(record.usage)
    // 上下文规模直接看 provider 报的 totalTokens：这是决定首字快慢的唯一变量。
    if (usage?.totalTokens !== undefined) this.contextTokens = usage.totalTokens
    // Only the newest settled message is the final answer; demote the previous one first.
    // The interrupted flag is raised after the demote: a demoted block belongs to an
    // earlier, completed answer and must not be republished as interrupted.
    const previous = this.responseKeys
    this.responseKeys = []
    for (const key of previous) {
      const item = this.blocks.get(key)
      if (item?.response === true) this.block(key, item.kind, item.text, false, 'set')
    }
    if (record.interrupted === true) this.turnInterrupted = true
    const message = asRecord(record.message)
    const content = message?.content
    const parts: unknown[] = typeof content === 'string'
      ? [{ type: 'text', text: content }]
      : Array.isArray(content) ? content : []
    const transient = this.stepBlocks.get(`${turn}:${step}`) ?? []
    this.stepBlocks.delete(`${turn}:${step}`)
    // Mid-turn commentary (text parts next to a tool call) must stay visible: the next
    // assistant message demotes the previous answer, which used to fold these away. Register
    // the text keys *before* writing so their very first block frame already carries
    // response:true (no duplicate publish, replay included). Only the newest
    // STICKY_COMMENTARY_LIMIT keys stay sticky; older ones are refreshed and collapse naturally.
    if (isStickyCommentaryMessage(parts)) {
      let probe = 0
      for (const [index, part] of parts.entries()) {
        const wanted = partKind(asRecord(part))
        let key: string | undefined
        if (wanted !== undefined) {
          while (probe < transient.length) {
            const candidate = transient[probe]
            probe += 1
            if (this.blocks.get(candidate)?.kind === wanted) {
              key = candidate
              break
            }
          }
        }
        key ??= `b:${turn}:${step}:${index}`
        if (wanted === 'assistant') this.rememberStickyCommentary(key)
      }
    }
    const writtenKeys: string[] = []
    let cursor = 0
    for (const [index, part] of parts.entries()) {
      const wanted = partKind(asRecord(part))
      let key: string | undefined
      if (wanted !== undefined) {
        while (cursor < transient.length) {
          const candidate = transient[cursor]
          cursor += 1
          if (this.blocks.get(candidate)?.kind === wanted) {
            key = candidate
            break
          }
          this.dropBlock(candidate)
        }
      }
      key ??= `b:${turn}:${step}:${index}`
      const written = this.applyContent(key, part, false)
      if (written === undefined || written !== key) this.dropBlock(key)
      if (written !== undefined) writtenKeys.push(written)
    }
    while (cursor < transient.length) {
      this.dropBlock(transient[cursor])
      cursor += 1
    }
    this.responseKeys = writtenKeys
    // The usage meter rides on the message's closing reply block, as in Harness.
    if (usage !== undefined) {
      const last = [...writtenKeys].reverse().find((key) => this.blocks.get(key)?.kind === 'assistant')
      const settled = last === undefined ? undefined : this.blocks.get(last)
      if (last !== undefined && settled) this.block(last, settled.kind, settled.text, false, 'set', undefined, usage)
    }
  }

  /** Mark one commentary key sticky; returns true when it was newly added. */
  private rememberStickyCommentary(key: string): boolean {
    if (this.stickyCommentaryKeys.has(key)) return false
    this.stickyCommentaryKeys.add(key)
    this.stickyCommentaryOrder.push(key)
    for (const oldest of trimStickyKeys(this.stickyCommentaryOrder, this.stickyCommentaryKeys)) {
      const item = this.blocks.get(oldest)
      if (item !== undefined) this.block(oldest, item.kind, item.text, false, 'set', undefined, undefined, true)
    }
    return true
  }

  /** Remove one block everywhere: map, order, and the ball's DOM. */
  private dropBlock(key: string): void {
    const removedKind = this.blocks.get(key)?.kind
    this.blockAttachments.delete(key)
    if (!this.blocks.delete(key)) return
    const at = this.blockOrder.indexOf(key)
    if (at >= 0) this.blockOrder.splice(at, 1)
    this.dirty.delete(key)
    this.publish({ type: 'block-drop', key, ...(removedKind !== undefined ? { kind: removedKind } : {}) })
  }

  /** Write one content part. Returns the key it landed on, or `undefined` when the part is skipped. */
  private applyContent(key: string, part: unknown, running: boolean): string | undefined {
    const block = asRecord(part)
    if (!block) return undefined
    if ((block.type === 'text' || block.type === 'reasoning' || block.type === 'thinking') && typeof block.text === 'string') {
      if (!block.text.trim()) return undefined
      const kind = block.type === 'text' ? 'assistant' : 'reasoning'
      this.block(key, kind, block.text, running, 'set')
      return key
    }
    if (block.type !== 'tool-call' && block.type !== 'tool_use') return undefined
    const name = typeof block.name === 'string' ? block.name : ''
    if (!name) return undefined
    const id = typeof block.id === 'string' ? block.id : typeof block.callId === 'string' ? block.callId : ''
    const toolKey = id ? `tool:${id}` : key
    this.block(toolKey, 'tool', name, running, 'set', {
      args: clip(typeof block.arguments === 'string' ? block.arguments : '', 4000),
    })
    return toolKey
  }

  private runningTool(name: string): string | undefined {
    for (const key of this.blockOrder) {
      const block = this.blocks.get(key)
      if (block?.kind === 'tool' && block.text === name && block.running) return key
    }
    return undefined
  }

  /**
   * Start (or adopt) a turn. The epoch is what lets stopTurn tell whether its await
   * still owns the turn it was asked to cancel.
   */
  /** 回合看门狗：只对「完全没事件」生效，想得慢、在调工具都不会被误杀。 */
  private armStall(): void {
    this.lastEventAt = Date.now()
    this.stallRetried = false
    this.spinReads.clear()
    this.spinWrites = 0
    this.spinErrors = 0
    this.spinCalls = 0
    this.stopStall()
    this.stallTimer = setInterval(() => { void this.checkStall() }, STALL_CHECK_MS)
  }

  private stopStall(): void {
    if (this.stallTimer) clearInterval(this.stallTimer)
    this.stallTimer = undefined
  }

  /** 记一次工具调用：读了哪些文件、有没有改、错了几次——进展看门狗的原料。 */
  private noteToolCall(name: string, args: string): void {
    this.spinCalls += 1
    const kind = name.toLowerCase()
    if (kind === 'edit' || kind === 'write' || kind === 'apply_patch') {
      this.spinWrites += 1
      return
    }
    if (kind !== 'read') return
    // 只记「打开过哪些文件」：同一个文件换个 offset 再读是正常工作方式，
    // grep/glob 更是拿同一个目录反复搜，都不该算成打转。
    const matched = args.match(/"(?:file_path|path)"\s*:\s*"((?:[^"\\]|\\.)*)"/)
    const target = matched?.[1]
    if (target === undefined) return
    this.spinReads.add(target)
  }

  /**
   * 判「有动作但没进展」，空串表示没看出来。
   * 只认硬信号：同一个文件读了三次却一个字节没改，或连续三次工具失败还在同一套思路里。
   * 「调用重复」那层官方已有 repeat-tool-reminder 管着，这里只管实质进展。
   */
  private spinReason(): string {
    if (this.spinCalls < 4) return ''
    if (this.spinWrites === 0 && this.spinReads.size >= 3) {
      return `已经看了 ${this.spinReads.size} 个文件，却一个都没改`
    }
    if (this.spinErrors >= 3) return `连续 ${this.spinErrors} 次工具调用失败`
    return ''
  }

  private async checkStall(): Promise<void> {
    if (!this.turnRunning || this.sessionId === undefined) return
    const quiet = Date.now() - this.lastEventAt
    if (quiet < STALL_MS) return
    const sessionId = this.sessionId
    // 进展看门狗：有事件在流、但事件在原地打转，比「完全没反应」更常见。
    // 同一条用户请求最多提醒一次：重发会重新 armStall，不设上限就会每 15 秒烧一次。
    const spin = this.spinBasePrompt === '' ? '' : this.spinReason()
    if (spin !== '' && this.spinNudges < 1) {
      this.spinNudges += 1
      try {
        await this.ctx.sessionController.cancel({ sessionId })
      } catch {
        // 已经停了
      }
      this.status('她好像卡在同一个地方了，我让她换个做法')
      void this.submitPrompt(
        `${this.spinBasePrompt}\n\n${SPIN_MARK}你刚才${spin}。换个做法再试；如果确实过不去，就停下来把卡点告诉用户，不要继续重复。）`,
        [],
        undefined,
        this.turnSource,
      )
      return
    }
    // 一次重发：这段还没产出任何东西，重来一遍很便宜。
    const retry = !this.stallRetried && this.lastPromptText !== ''
    this.stallRetried = true
    this.lastEventAt = Date.now()
    try {
      await this.ctx.sessionController.cancel({ sessionId })
    } catch {
      // 已经结束或不在跑了
    }
    if (retry) {
      this.status('模型没响应，我重发一次')
      void this.submitPrompt(this.lastPromptText, [], undefined, this.turnSource)
      return
    }
    this.stopStall()
    this.status(`这条请求挂了 ${Math.round(quiet / 1000)} 秒，没有回音`)
  }

  private beginTurn(speechId?: string, source: TurnSource = 'ball'): void {
    this.turnEpoch += 1
    this.turnCancel = undefined
    this.turnSpeechId = speechId
    // Capture the source for this whole turn. Only the command that actually owns the new turn
    // sets it, and it stays fixed until the next turn begins; a queued command never rewrites
    // the source of the turn it is about to replace.
    this.turnSource = source
    // 手机发起的回合只让手机出声：电脑这边静音，音频照旧镜像进手机出箱。桌面发起的回合两边都出声。
    this.voice.setSilent(source === 'mobile')
    this.voiceTrace.mark('turn-begin', { speechId, turn: this.turnEpoch })
    this.turnRunning = true
    this.armStall()
    this.selection.setSessionRunning(true)
    this.broadcast({ type: 'turn', running: true })
    this.voice.beginTurn()
  }

  private finishTurn(): void {
    // stopTurn can close the turn before the controller's own turn/end arrives.
    // The later event must still start a pending prompt, but it must not close,
    // trace, diary, or end the voice queue a second time.
    if (!this.turnRunning) return
    this.voiceTrace.mark('turn-end', { speechId: this.turnSpeechId, turn: this.turnEpoch })
    this.turnRunning = false
    this.idleWarned = false
    this.stopStall()
    this.selection.setSessionRunning(false)
    for (const key of [...this.blockOrder]) {
      const item = this.blocks.get(key)
      if (item?.running) this.settleBlock(key)
    }
    this.stepBlocks.clear()
    this.lastAttemptByStep.clear()
    this.toolVoiceSteps.clear()
    // Mark the final answer so a folded turn keeps only it visible.
    for (const key of [...this.responseKeys]) {
      const item = this.blocks.get(key)
      if (item) this.block(key, item.kind, item.text, false, 'set')
    }
    this.responseKeys = []
    this.broadcast({ type: 'turn', running: false, ...(this.turnInterrupted ? { interrupted: true } : {}) })
    this.turnInterrupted = false
    // The transcript poll keeps running: a completion notice can wake this
    // session into a new turn at any time, without a ball prompt.
    if (this.giveUp !== undefined) {
      clearTimeout(this.giveUp)
      this.giveUp = undefined
    }
    const reply = [...this.blockOrder].reverse().map((key) => this.blocks.get(key)).find((item) => item?.kind === 'assistant')
    console.error(`dsh-orb: turn done reply=${reply?.text.length ?? 0}`)
    // 口头禅守卫的原料：只要正文，工具块和通知不算她"说的话"。
    this.rememberReply(reply?.text)
    this.flushDiary()
    // 自处时间里她真的开口了才记额度；沉默标记在 block() 里就被吞了，走不到这里。
    if (this.proactiveTurn && this.proactiveSpoke) this.noteProactiveSpoke()
    this.proactiveTurn = false
    this.proactiveSpoke = false
    this.voice.endTurn()
    this.coWatch.resume()
  }

  /**
   * 回合结束时，把这一轮他说的话补进 `memory/diary.md`。
   *
   * 原来只有**换会话**时才写日记，一段对话连开几天就等于几天没记；夜间整理读不到新流水，
   * 长期记忆跟着冻住（2026-11-26～11-28 实测：三天没长一行，整理任务只能回「没有新记录」）。
   * 这里每轮补一行，笨，但断不了。
   *
   * 不 await：日记写不进去不该拖住回合收口，失败只在日志里留一行。
   */
  private flushDiary(): void {
    const text = this.diaryPending
    this.diaryPending = ''
    if (text === '' || text === this.diaryLogged) return
    const mode = this.store.chatMode()
    if (!mode.enabled || !mode.memory) return
    const workspace = chatModeWorkspace(mode)
    if (workspace === '') return
    this.diaryLogged = text
    void appendDiaryEntry(workspace, text).catch((error: unknown) => {
      console.error(`dsh-orb: diary append failed: ${(error as Error).message}`)
    })
  }

  /** Flip one leftover running block to settled, bypassing the empty-text guard in {@link block}. */
  private settleBlock(key: string): void {
    const previous = this.blocks.get(key)
    if (!previous) return
    const message: BlockMessage = {
      ...previous,
      running: false,
      ...(this.turnInterrupted && previous.kind === 'assistant' ? { interrupted: true as const } : {}),
    }
    this.blocks.set(key, message)
    this.dirty.delete(key)
    this.publish(message)
  }

  private block(
    key: string,
    kind: BlockMessage['kind'],
    text: string,
    running: boolean,
    mode: 'set' | 'append',
    detail?: Partial<ToolDetail>,
    usage?: BlockUsage,
    /** 只为占位而写的文本（比如附件标签）不送语音，别让她把「[图片] a.png」念出来。 */
    silent = false,
    /** 强制给这条块 response 标记（陪看字幕等需要持久可见的块），不改 responseKeys。 */
    forceResponse = false,
  ): void {
    const previous = this.blocks.get(key)
    const previousText = previous?.text ?? ''
    const next = clip(mode === 'append' ? `${previousText}${text}` : text, 20_000)
    if (!next.trim() && kind !== 'tool') return
    // 自处时间里她只回了那句沉默标记：整条吞掉——不上面板、不上手机、不出声。
    if (
      kind === 'assistant'
      && this.proactiveTurn
      && this.proactive !== undefined
      && isSilentReply(next, this.proactive.silentMarker)
    ) {
      if (this.blocks.has(key)) this.dropBlock(key)
      return
    }
    if (kind === 'assistant' && this.proactiveTurn) this.proactiveSpoke = true
    const mergedDetail = detail === undefined ? previous?.detail : {
      args: detail.args ?? previous?.detail?.args ?? '',
      result: detail.result ?? previous?.detail?.result ?? '',
      isError: detail.isError ?? previous?.detail?.isError ?? false,
      error: detail.error ?? previous?.detail?.error,
      meta: detail.meta ?? previous?.detail?.meta ?? '',
      cwd: detail.cwd ?? previous?.detail?.cwd ?? '',
    }
    const merged: ToolDetail | undefined = mergedDetail === undefined ? undefined : {
      ...mergedDetail,
      ...(mergedDetail.error === undefined ? {} : { error: mergedDetail.error }),
    }
    const mergedUsage = usage === undefined ? previous?.usage : usage
    const message: BlockMessage = {
      type: 'block', key, kind, text: next, running,
      ...(this.turnInterrupted && kind === 'assistant' && !running ? { interrupted: true } : {}),
      ...(shouldMarkResponse(key, this.responseKeys, this.stickyCommentaryKeys, forceResponse) ? { response: true as const } : {}),
      ...(merged === undefined ? {} : { detail: merged }),
      ...(mergedUsage === undefined ? {} : { usage: mergedUsage }),
    }
    if (!this.blocks.has(key)) {
      this.blockOrder.push(key)
      if (this.liveStep !== undefined) {
        const tracked = this.stepBlocks.get(this.liveStep)
        if (tracked) tracked.push(key)
        else this.stepBlocks.set(this.liveStep, [key])
      }
      // The cap drops through dropBlock so the ball hears about it; that path also
      // removes the key from blockOrder. Keys are pushed before their map write, so a
      // key without a block is a transient state: shift it out or dropBlock spins.
      while (this.blockOrder.length > 200) {
        const oldest = this.blockOrder[0]
        if (oldest === undefined) break
        if (!this.blocks.has(oldest)) {
          this.blockOrder.shift()
          continue
        }
        this.dropBlock(oldest)
      }
    }
    this.blocks.set(key, message)
    if (!this.replaying && kind === 'assistant' && !silent) this.voice.noteAssistant(key, next)
    if (!this.replaying && kind === 'tool' && previous?.kind !== 'tool') this.voice.tool()
    if (running) {
      this.dirty.add(key)
      this.dirtyTimer ??= setTimeout(() => this.flushDirty(), 60)
      return
    }
    this.dirty.delete(key)
    this.publish(message)
  }

  /** Broadcast with global FIFO: pending coalesced updates go out before anything newer. */
  private publish(message: unknown): void {
    this.flushDirty()
    this.broadcast(message)
  }

  /** Coalesce per-token running-block updates; settled blocks always go out immediately. */
  private flushDirty(): void {
    this.dirtyTimer = undefined
    const keys = [...this.dirty]
    this.dirty.clear()
    for (const key of keys) {
      const message = this.blocks.get(key)
      if (message) this.broadcast(message)
    }
  }

  private clearDirty(): void {
    if (this.dirtyTimer) clearTimeout(this.dirtyTimer)
    this.dirtyTimer = undefined
    this.dirty.clear()
  }

  private status(text: string): void {
    this.broadcast({ type: 'status', text: clip(text, 500) })
  }

  private onQuestion(request: QuestionRequest, next: () => Promise<QuestionAnswer>): Promise<QuestionAnswer> {
    const agentId = typeof request.agent?.id === 'string' ? request.agent.id : ''
    const questions = sanitizeQuestions(request.questions)
    if (this.sockets.size === 0 || !this.sessionId || agentId !== this.sessionId || this.pending || questions.length === 0) {
      if (this.sessionId && agentId === this.sessionId) {
        console.error(`dsh-orb: question deferred sockets=${this.sockets.size} pending=${this.pending !== undefined} count=${questions.length}`)
      }
      return next()
    }
    console.error(`dsh-orb: question card ${questions.length}`)
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      this.pending = { id, resolve, reject, next }
      this.coWatch.yieldForUser()
      this.questionBody = questions
      this.broadcast(this.questionPayload(id))
      this.voice.questionOpened()
      const signal = request.signal
      const onAbort = () => {
        this.failQuestion('ask_user_question was aborted before the user answered', 'ASK_ABORTED', id)
      }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private onQuestionAnswer(id: string, answers: unknown): void {
    const pending = this.pending
    if (!pending || pending.id !== id) return
    const parsed = parseAnswers(answers)
    if (!parsed) {
      this.broadcast({ type: 'question-error', id, text: '答案无效' })
      return
    }
    this.pending = undefined
    this.questionBody = undefined
    this.broadcast({ type: 'question-clear', id })
    this.voice.questionClosed()
    console.error('dsh-orb: question answered')
    pending.resolve(parsed)
  }

  private onQuestionCancel(id: string): void {
    this.failQuestion('the user cancelled ask_user_question', 'ASK_CANCELLED', id)
  }

  /** The ball is gone, so the main window can answer. Abort and cancel still reject. */
  private handQuestionBack(): void {
    const pending = this.pending
    if (!pending) return
    this.pending = undefined
    this.questionBody = undefined
    this.broadcast({ type: 'question-clear', id: pending.id })
    this.voice.questionClosed()
    console.error('dsh-orb: question returned to the main window')
    void pending.next().then(pending.resolve, pending.reject)
  }

  private failQuestion(message: string, code: string, id = this.pending?.id): void {
    const pending = this.pending
    if (!pending || pending.id !== id) return
    this.pending = undefined
    this.questionBody = undefined
    this.broadcast({ type: 'question-clear', id })
    this.voice.questionClosed()
    console.error(`dsh-orb: question ${code}`)
    pending.reject(questionError(message, code))
  }

  private questionPayload(id: string): { type: 'question'; id: string; questions: readonly ShownQuestion[] } {
    return { type: 'question', id, questions: this.questionBody ?? [] }
  }

  private broadcast(message: unknown): void {
    const record = asRecord(message)
    // 手机发起的回合也要把内容实时镜像到悬浮窗：手机只是另一个屏幕，对话块、回合状态、
    // 状态行都要让桌面面板看得到（用户明确要「同步内容但不强弹窗」）。
    //
    // 仍然挡在 helper 外的只有会自己改窗口状态的那几类：voice-*（voice-hold 会
    // `setExpanded(true)`，2026-11-30 诊断日志抓到）以及 question / agents（问题卡出现时
    // helper 同样会展开工作面板）。其余块、turn、block-drop、status、session 只是往面板/对话
    // 里写内容，展开与否由 helper 自己决定——用户明确要「同步内容但不强弹窗」。
    // 路由只看「正在跑的回合」的来源：排队中的新指令不改 turnSource（见 beginTurn/preempt），
    // 所以旧回合的尾巴不会被新来源带偏，PC 喇叭的静音状态也不会串。
    //
    // overlay/cloak ack 这类控制帧必须照常送到（不在挡的名单里），否则 `overlay ack timed out`
    // 会让回合在 step 0 失败（手机表现为「发送失败」，2026-11-30 实测栽过一次）。
    const quiet = this.turnSource === 'mobile'
      && typeof record?.type === 'string'
      && (QUIET_TO_HELPER.has(record.type) || isVoiceFrame(record.type))
    if (!quiet) {
      const payload = this.forHelper(message)
      for (const socket of this.sockets) this.send(socket, payload)
    }
    if (!this.mobile) return
    // 后台 agent 的完成回执是给电脑看的（他派活的地方），手机只留跟她的对话。
    if (record?.type === 'block' && record.kind === 'notice') return
    if (record?.type === 'block' && (record.kind === 'user' || record.kind === 'assistant')) {
      const own = record.kind === 'user' && typeof record.text === 'string' ? this.stripMemoryPrefix(record.text) : record.text
      // 两个方向都要带附件：她发来的图/文件如果这里掉了，手机只剩一行文字，重连也补不回来。
      const attachments = typeof record.key === 'string' ? this.blockAttachments.get(record.key) : undefined
      const payload = attachments === undefined ? { ...record, text: own } : { ...record, text: own, attachments }
      if (typeof own === 'string' && own.trim() !== '') this.mobile.publish(payload)
      return
    }
    this.mobile.publish(message)
  }

  /**
   * Helper-facing copy of one frame. A block that owns attachments also carries its view
   * metadata (ids and sizes, never bytes), both live and in the accept() replay.
   */
  private forHelper(message: unknown): unknown {
    const record = asRecord(message)
    if (record?.type === 'block' && typeof record.key === 'string') {
      const attachments = this.blockAttachments.get(record.key)
      if (attachments !== undefined) return { ...record, attachments }
    }
    return message
  }

  /**
   * Every chrome handle the connected helpers reported.
   * The Windows observation walk skips these, so the ball never becomes the window the
   * agent believes the user is working in. Empty on macOS, where the ball is a
   * non-activating panel and the helper reports nothing.
   */
  private chromeWindowIds(): readonly number[] {
    const ids: number[] = []
    for (const reported of this.chromeWindows.values()) {
      for (const id of reported) {
        if (!ids.includes(id)) ids.push(id)
      }
    }
    return ids
  }

  private send(socket: Socket, message: unknown): void {
    try {
      socket.write(`${JSON.stringify(message)}\n`)
    } catch {
      socket.destroy()
    }
  }

  private launch(): void {
    if (this.halted || !this.binary) return
    const generation = this.generation
    const userData = this.userData || helperDataDirectory(this.store.dir)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      DSH_ORB_TOKEN: this.token,
      DSH_ORB_SOCKET: `127.0.0.1:${this.port}`,
      DSH_ORB_WEB_PORT: String(this.ctx.webServer.port),
      ...(Object.keys(this.appearance).length > 0
        ? { DSH_ORB_APPEARANCE: JSON.stringify(this.appearance) }
        : {}),
    }
    delete env.ELECTRON_RUN_AS_NODE
    // Windows 上这份 Electron 在受限令牌里初始化自己的沙箱会直接 STATUS_BREAKPOINT
    // （0x80000003，无 stderr、无转储）。加 --no-sandbox 后 JS 才能跑起来。
    const args = [`--user-data-dir=${userData}`]
    if (process.platform === 'win32') args.push('--no-sandbox')
    args.push(helperMain())
    const child = spawn(this.binary, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    console.error(`dsh-orb: helper started pid ${child.pid ?? 'unknown'} binary=${this.binary} main=${helperMain()} ud=${userData}`)
    // stderr 被管道接走却没人读，helper 一崩就只剩退出码。把原因写进日志。
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim()
      if (text !== '') console.error(`dsh-orb: helper stderr: ${text.slice(0, 800)}`)
    })
    child.stdout?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim()
      if (text !== '') console.error(`dsh-orb: helper stdout: ${text.slice(0, 400)}`)
    })
    child.on('error', (error: Error) => {
      // spawn 失败时 `code` 才是最有用的那半句（EPERM / ENOENT 一眼看出是权限还是路径），
      // 但它在 `ErrnoException` 上，不在 `Error` 的声明里。
      const code = (error as NodeJS.ErrnoException).code ?? ''
      console.error(`dsh-orb: helper spawn error: ${code} ${error.message}`)
    })
    child.on('exit', (code, signal) => {
      console.error(`dsh-orb: helper exit code=${code} signal=${signal}`)
    })
    const stable = setTimeout(() => {
      if (this.child === child) this.failures = 0
    }, 60_000)
    stable.unref()
    const token = this.token
    const log = (chunk: string) => {
      for (const line of chunk.split('\n')) {
        if (!line.trim() || line.includes(token) || /token=|api[_-]?key|authorization/i.test(line)) continue
        console.error(`dsh-orb helper: ${line}`)
      }
    }
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', log)
    child.stderr?.on('data', log)
    let settled = false
    const fail = (reason: string) => {
      if (settled || this.halted || generation !== this.generation) return
      settled = true
      if (this.child === child) this.child = undefined
      this.failures += 1
      const delay = HELPER_RETRY_DELAYS_MS[this.failures - 1]
      if (delay === undefined) {
        this.helperError = 'helper-exited'
        console.error('dsh-orb: helper exited too many times; ball stays hidden')
        return
      }
      console.error(`dsh-orb: helper exited (${reason}); retry ${this.failures}`)
      this.retry = setTimeout(() => this.launch(), delay)
      this.retry.unref()
    }
    child.once('error', (error) => fail(error.message))
    child.once('exit', (code, signal) => fail(String(code ?? signal)))
  }

  private killChild(): void {
    const child = this.child
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    child.kill('SIGTERM')
    const pid = child.pid
    if (pid === undefined) return
    const timer = setTimeout(() => {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // The helper already exited.
      }
    }, 1000)
    timer.unref()
  }

  /** True when the helper presented this socket token. */
  helperAuthorized(token: string): boolean {
    return tokensMatch(token, this.token)
  }

  /**
   * Push permission, both models, the catalog, and the avatar version to the ball.
   * Refreshing the model fallback here is also what keeps an unpicked track in step with
   * the main window: a sign-in moves the product default, and the ball follows.
   */
  async publishChrome(): Promise<void> {
    let catalog: ModelCatalog = { groups: [] }
    let moved = false
    try {
      const refreshed = await refreshModelFallback(this.ctx, this.store)
      catalog = refreshed.catalog
      moved = refreshed.changed
    } catch (error) {
      console.error(`dsh-orb: model catalog failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    const models = this.store.models()
    this.broadcast({ type: 'permission', preset: this.store.permission() })
    this.broadcast({
      type: 'chrome',
      overlay: models.overlay,
      background: models.background,
      millifractionEnabled: this.store.millifractionEnabled(),
      voiceEnabled: this.store.voice().voiceEnabled,
      openMain: isDesktopHost(),
      update: this.updateAvailable,
      catalog,
    })
    this.broadcast(avatarMessage(this.store))
    // A live session still runs the previous fallback: hand it the new one. Only the
    // fallback moves this way — an explicit pick is never reported as changed.
    if (moved && this.sessionId !== undefined) await this.applyOverlayQuiet(this.sessionId)
  }

  /**
   * Remember the version the check found and tell the ball.
   * The menu row and the status line both come from this; the settings page reads the checker.
   */
  setUpdateAvailable(version: string | null): void {
    if (this.updateAvailable === version) return
    this.updateAvailable = version
    if (version !== null) this.broadcast({ type: 'update', state: 'available', version })
    void this.publishChrome()
  }

  /**
   * Store the theme/locale preferences the ball mirrors and push them to a
   * connected helper. The raw preference travels; the helper resolves
   * `system` and an absent locale against its own environment.
   */
  setAppearance(appearance: Appearance): void {
    const next: Appearance = {
      ...(appearance.theme === undefined ? {} : { theme: appearance.theme }),
      ...(appearance.locale === undefined ? {} : { locale: appearance.locale }),
    }
    this.appearance = next
    if (Object.keys(next).length > 0) this.broadcast({ type: 'appearance', ...next })
  }

  async setOverlayModel(selection: AgentModelSelection): Promise<void> {
    this.store.setOverlay(selection)
    if (this.sessionId) await this.applyOverlayQuiet(this.sessionId)
    await this.publishChrome()
  }

  async setBackgroundModel(selection: AgentModelSelection): Promise<void> {
    this.store.setBackground(selection)
    await this.publishChrome()
  }

  async setSelectionEnabled(enabled: boolean): Promise<void> {
    this.store.setSelectionEnabled(enabled)
    this.selection.sync()
    await this.publishChrome()
  }

  async setMillifractionEnabled(enabled: boolean): Promise<void> {
    if (this.store.millifractionEnabled() === enabled) return
    this.store.setMillifractionEnabled(enabled)
    if (this.sessionId) await this.newSession()
    else await this.publishChrome()
  }

  /** The observation ribbon. Turning it off takes any live frame down at once. */
  async setObservationFrameEnabled(enabled: boolean): Promise<void> {
    if (this.store.observationFrameEnabled() === enabled) return
    this.store.setObservationFrameEnabled(enabled)
    if (!enabled) await this.overlay.setObservationFrame(null)
  }

  /**
   * The ball's conversation style. Nothing is rebuilt: the preset reads the stored text at
   * every prompt assembly, so the next message already speaks in the new register.
   */
  async setChatStyle(next: ChatStyle): Promise<void> {
    const current = this.store.chatStyle()
    if (current.enabled === next.enabled && current.text === next.text) return
    this.store.setChatStyle(next)
    await this.publishChrome()
  }

  async setBallEnabled(enabled: boolean): Promise<void> {
    this.store.setBallEnabled(enabled)
    if (process.platform === 'linux') return
    if (enabled) {
      // A manual retry grants a fresh download budget.
      this.runtimeRetries = 0
      void this.start().catch((error: unknown) => {
        console.error(`dsh-orb: ${error instanceof Error ? error.message : String(error)}`)
      })
      return
    }
    this.halt()
  }

  /**
   * Start the runtime download over from zero, on the user's explicit request. A download that
   * died with the previous process, stalled on a bad connection, or already spent its retry
   * budget is dropped — bytes, staging folder, and budget — and fetched again right away.
   *
   * Returns as soon as the new attempt is armed: the download itself runs for minutes and the
   * settings page follows it through `helperPhase`, exactly as it does a first launch.
   */
  async redownloadRuntime(): Promise<void> {
    if (process.platform === 'linux') return
    // A live helper means the runtime is already resolved: nothing to fetch, and arming a phase
    // would leave the waiting line up over a ball that is running fine.
    const live = this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null && this.server !== undefined
    cancelRuntimeDownload()
    await purgeRuntimeArtifacts().catch((error: unknown) => {
      console.error(`dsh-orb: could not clear the leftover runtime files: ${error instanceof Error ? error.message : String(error)}`)
    })
    if (live) return
    this.runtimeRetries = 0
    this.helperError = undefined
    // Armed before `start()`: that call clears the phase unless a download is already pending,
    // and this one is.
    this.runtimePending = true
    // Deliberately not awaited: one attempt runs for minutes, and the page follows it through
    // `helperPhase` the same way it follows a first launch.
    void this.start().catch((error: unknown) => {
      console.error(`dsh-orb: ${error instanceof Error ? error.message : String(error)}`)
    })
    // `start()` clears the phase on its way in. The user just asked for a download, so the
    // waiting line stays up until the attempt reports its own phase or fails for real.
    this.runtimePhase = 'downloading'
  }

  /** Take the checker the plugin entry owns. Without one the settings page hides its update card. */
  useUpdater(updater: UpdateChecker): void {
    this.updater = updater
    this.setUpdateAvailable(updater.availableVersion())
  }

  updateState(): UpdateState {
    return this.updater?.state() ?? EMPTY_UPDATE_STATE
  }

  async checkUpdate(): Promise<void> {
    await this.updater?.check(true)
    this.setUpdateAvailable(this.updater?.availableVersion() ?? null)
  }

  /**
   * Start the upgrade and return at once; the settings page polls {@link updateState}.
   * The ball hears the outcome through the same status line every other action uses.
   */
  installUpdate(approvedBuilds?: string[]): void {
    const updater = this.updater
    if (updater === undefined) return
    const version = updater.availableVersion()
    if (version === null) return
    this.run('update', async () => {
      this.broadcast({ type: 'update', state: 'starting', version })
      await updater.install(approvedBuilds)
      const state = updater.state()
      this.setUpdateAvailable(updater.availableVersion())
      if (state.error !== null) {
        this.broadcast({
          type: 'update',
          state: 'failed',
          version,
          reason: state.pendingBuilds.length > 0 ? 'build-blocked' : state.error,
        })
        return
      }
      this.broadcast({ type: 'update', state: state.deferred ? 'deferred' : 'done', version, restart: state.restartRequired })
    })
  }

  setAutoCheck(enabled: boolean): void {
    this.updater?.setAutoCheck(enabled)
  }

  /** Current Agent workspace and whether it is the shipped default. */
  workspaceState(): WorkspaceState {
    const path = this.store.workspaceDirectory()
    const defaultPath = defaultWorkspaceDirectory()
    return { path, defaultPath, custom: resolve(path) !== resolve(defaultPath) }
  }

  /**
   * Ask the Host's directory-picker seam for one absolute directory. Native OS
   * panels are the desktop composition's capability; a remote browse-only Host
   * rejects this and the page keeps the manual input path.
   */
  async pickWorkspaceDirectory(signal?: AbortSignal): Promise<string | null> {
    const service = this.ctx.get('directoryPicker') as {
      capability?: () => { readonly kind?: string; pick?: (signal: AbortSignal) => Promise<string | null> }
    } | undefined
    if (service === undefined || typeof service.capability !== 'function') throw new Error('workspace-picker-unavailable')
    const capability = service.capability()
    if (capability === null || typeof capability !== 'object' || capability.kind !== 'native' || typeof capability.pick !== 'function') {
      throw new Error('workspace-picker-unavailable')
    }
    const picked = await capability.pick(signal ?? new AbortController().signal)
    return typeof picked === 'string' && picked !== '' ? picked : null
  }

  /**
   * Move the floating-ball Agent to a custom directory (or back to the default).
   * The old directory is never touched. A running turn is refused; an idle current
   * session is replaced by a fresh one in the new workspace.
   */
  async setWorkspaceDirectory(value: string): Promise<void> {
    if (this.turnRunning) throw new Error('workspace-running')
    const previous = this.store.workspaceDirectory()
    const previousPath = resolve(previous)
    const defaultPath = resolve(defaultWorkspaceDirectory())
    const selection = await validateWorkspaceSelection(value, defaultPath, previousPath)
    if (selection.unchanged) return
    const next = selection.path
    const previousIsDefault = previousPath === defaultPath
    this.store.setWorkspaceDirectory(selection.custom ? next : null)
    this.workspaceTask = undefined
    try {
      if (this.sessionId !== undefined) {
        await this.newSession()
      } else {
        // The saved pointer would otherwise resume the old session on the next launch.
        await rm(this.sessionFile, { force: true })
      }
    } catch {
      this.store.setWorkspaceDirectory(previousIsDefault ? null : previous)
      this.workspaceTask = undefined
      throw new Error('workspace-create-failed')
    }
    void this.sendHistory()
  }

  /** Start the daily retention check; the plugin effect owns the disposer. */
  startHistory(): () => void {
    this.sweepBlankSessionsOnce()
    return this.history.start()
  }

  /**
   * Take the empty conversations the pre-0.1.9 New Chat button left behind out of the store.
   * One pass per profile; see {@link scheduleBlankSweep} for the marker contract.
   */
  private sweepBlankSessionsOnce(): void {
    scheduleBlankSweep({
      marker: join(this.store.dir, BLANK_SWEEP_FILE),
      delayMs: BLANK_SWEEP_DELAY_MS,
      sweep: () => this.history.sweepBlanks(),
    })
  }

  historyState(): HistoryState {
    return this.history.state()
  }

  setHistoryRetention(days: number): void {
    this.history.setRetention(days)
  }

  previewHistory(days: number): Promise<HistoryPreview> {
    return this.history.preview(days)
  }

  cleanHistory(): void {
    this.history.startClean()
  }

  private onControl(message: unknown, socket: Socket): void {
    const record = asRecord(message)
    if (!record || typeof record.type !== 'string') return
    if (record.type === 'chrome-windows') {
      this.chromeWindows.set(socket, readWindowIds(record.ids))
      return
    }
    if (record.type === 'overlay-ack' && typeof record.id === 'string') {
      this.overlayWaiters.get(record.id)?.()
      this.overlayWaiters.delete(record.id)
      return
    }
    if (record.type === 'selection-action' && typeof record.action === 'string') {
      this.onSelectionAction(record)
      return
    }
    if (record.type === 'history') {
      this.run('history', () => this.sendHistory())
      return
    }
    if (record.type === 'open' && typeof record.sessionId === 'string') {
      this.run('open', () => this.openSession(record.sessionId as string))
      return
    }
    if (record.type === 'agent-open' && typeof record.sessionId === 'string') {
      this.run('agent-open', () => this.openAgent(record.sessionId as string))
      return
    }
    if (record.type === 'agent-dismiss' && typeof record.sessionId === 'string') {
      this.run('agent-dismiss', () => this.dismissAgent(record.sessionId as string))
      return
    }
    if (record.type === 'new') {
      this.run('new', () => this.newSession())
      return
    }
    const preset = record.preset
    if (record.type === 'permission' && isPermissionPreset(preset)) {
      this.run('permission', () => this.setPermission(preset))
      return
    }
    if (record.type === 'stop') {
      this.coWatch.stop()
      this.voice.haltSpeech()
      if (this.turnRunning) {
        const epoch = this.turnEpoch
        this.run('stop', () => this.stopTurn(epoch))
      }
      return
    }
    if (record.type === 'pinned' && typeof record.pinned === 'boolean') {
      this.voice.setPinned(record.pinned)
      return
    }
    if (record.type === 'activity') {
      this.voice.activity()
      return
    }
    if (record.type === 'menu') {
      this.run('menu', () => this.publishChrome())
      return
    }
    const selection = record.selection
    if (record.type === 'set-overlay' && isAgentModelSelection(selection)) {
      this.run('overlay-model', () => this.setOverlayModel(selection))
      return
    }
    if (record.type === 'set-background' && isAgentModelSelection(selection)) {
      this.run('background-model', () => this.setBackgroundModel(selection))
      return
    }
    if (record.type === 'set-selection' && typeof record.enabled === 'boolean') {
      this.run('selection', () => this.setSelectionEnabled(record.enabled === true))
      return
    }
    if (record.type === 'set-millifraction' && typeof record.enabled === 'boolean') {
      this.run('millifraction', () => this.setMillifractionEnabled(record.enabled === true))
      return
    }
    if (record.type === 'set-voice' && typeof record.enabled === 'boolean') {
      this.run('voice', () => this.setVoiceEnabled(record.enabled === true))
      return
    }
    if (record.type === 'set-mic' && typeof record.enabled === 'boolean') {
      const enabled = record.enabled === true
      this.run('mic', async () => {
        this.voice.setMicEnabled(enabled)
        this.broadcastVoiceState()
      })
      return
    }
    if (record.type === 'disable') {
      this.run('disable', () => this.setBallEnabled(false))
      return
    }
    if (record.type === 'update') {
      this.installUpdate()
      return
    }
    if (record.type === 'open-main') {
      this.run('open-main', () => this.openMain())
      return
    }
    if (record.type === 'open-settings') {
      this.run('open-settings', () => this.openSettings())
      return
    }
    if (record.type === 'tcc') {
      this.broadcast({ type: 'tcc', status: this.tcc.status() })
      return
    }
    if (record.type === 'tcc-open' && isTccRight(record.right)) {
      const right = record.right
      this.run('tcc', async () => {
        await this.tcc.open(right)
        this.broadcast({ type: 'tcc', status: this.tcc.status() })
      })
    }
  }

  /** Keep a failed ball action inside this plugin. An unhandled rejection exits the official host. */
  private run(label: string, task: () => Promise<void>): void {
    void task().catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error)
      console.error(`dsh-orb: ${label} failed: ${message}`)
      this.status(message)
    })
  }

  private async setPermission(preset: PermissionPreset): Promise<void> {
    this.store.setPermission(preset)
    if (this.sessionId) pinSessionId(this.ctx, this.sessionId, preset, this.store.workspaceDirectory())
    await this.publishChrome()
  }

  private async stopTurn(epoch: number, speechId?: string): Promise<void> {
    // Stop and dismiss own the turn now; a command waiting for its turn/end must not
    // start a new task after this.
    this.settlePendingPrompt()
    const sessionId = this.sessionId
    if (!sessionId || !this.turnRunning) return
    try {
      this.voiceTrace.mark('stop-request', { speechId, turn: epoch })
      await this.cancelTurnForSpeech(speechId)
    } catch (error) {
      // A failing cancel must not paint the ball as stopped: the turn keeps running and
      // its own turn/end stays the authoritative close.
      const message = error instanceof Error ? error.message : String(error)
      console.error(`dsh-orb: cancel failed: ${message}`)
      this.status(message)
      return
    }
    // A new turn (ball prompt, wake-up, session switch) may have started while the cancel
    // was in flight; only the turn this call was about may be closed here.
    if (this.turnEpoch !== epoch || this.sessionId !== sessionId) return
    this.drain()
    // drain() can synchronously process the old turn/end, which starts a pending new
    // prompt. Re-check before closing: that new turn is not ours to finish.
    if (this.turnEpoch !== epoch || this.sessionId !== sessionId) return
    this.finishTurn()
  }

  private async newSession(): Promise<void> {
    this.coWatch.stop()
    this.failQuestion('ask_user_question was aborted before the user answered', 'ASK_ABORTED')
    // 手动「新对话」也要归档：否则只有到 4 万自动轮换才留记忆，用户点一下新建，
    // 上一段对话就凭空消失了。
    await this.archiveContext()
    // Aligned with the main window's reuseOrCreateBlank(): pressing New Chat inside a
    // conversation that has not started a turn keeps the user on it. Minting one on every press
    // is what filled profiles with empty "untitled" conversations nothing could open or delete.
    if (await this.currentIsBlank()) {
      this.resetTranscript()
      await this.publishChrome()
      return
    }
    const preset = this.agentPreset()
    let session
    try {
      session = await this.ctx.sessionController.create({ workspaceId: await this.workspaceId(), agentPreset: preset })
    } catch (error) {
      // 配置里写了个不存在的 preset（例如 chat）时，不能让「新对话」把宿主带崩。
      console.error(`dsh-orb: preset "${preset}" rejected (${(error as Error).message}); falling back to computer-use`)
      session = await this.ctx.sessionController.create({ workspaceId: await this.workspaceId(), agentPreset: 'computer-use' })
    }
    await this.adopt(session.sessionId)
    this.resetTranscript()
    await this.publishChrome()
  }

  /**
   * True while the conversation on screen holds no turn. The official list marks it
   * (`blank`), and that mark is the same one the main window reads before it reuses a draft.
   * An unreadable list answers false: New Chat must still work when the list cannot be read.
   */
  private async currentIsBlank(): Promise<boolean> {
    const current = this.sessionId
    if (current === undefined) return false
    try {
      const rows = await this.listHistoryRows()
      return rows.find((row) => row.sessionId === current)?.blank === true
    } catch (error) {
      console.error(`dsh-orb: could not tell whether the conversation is blank: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  private async openSession(sessionId: string): Promise<void> {
    if (!sessionId.startsWith('session-') || sessionId.length > 80) return
    this.coWatch.stop()
    const rows = await this.historyRecords()
    const row = rows.find((item) => item.sessionId === sessionId)
    if (!row) return
    this.failQuestion('ask_user_question was aborted before the user answered', 'ASK_ABORTED')
    if (!(await this.openConversation(sessionId))) return
    await this.adopt(sessionId)
    this.resetTranscript()
    this.replaying = true
    this.drain()
    this.replaying = false
    if (row.running) {
      this.beginTurn()
      this.watch()
    }
  }

  private async sendHistory(): Promise<void> {
    const current = this.sessionId
    const items = (await this.historyRecords()).slice(0, 40).map((row) => ({
      sessionId: row.sessionId,
      title: row.title,
      current: row.sessionId === current,
    }))
    this.broadcast({ type: 'history', items })
  }

  private async historyRecords(): Promise<{ sessionId: string; title: string; running: boolean }[]> {
    try {
      const rows = await this.listHistoryRows()
      const orb = this.store.workspaceDirectory()
      const items: { sessionId: string; title: string; running: boolean }[] = []
      for (const row of rows) {
        const record = asRecord(row)
        if (!record || !isHistoryRow(record, orb) || typeof record.sessionId !== 'string') continue
        // The main window shows only the selected blank conversation, never the others: the ball
        // follows it, so the empty rows an older New Chat button minted stop cluttering the list.
        if (record.blank === true && record.sessionId !== this.sessionId) continue
        const title = projection(record, 'title')
        items.push({
          sessionId: record.sessionId,
          title: typeof title === 'string' ? title.slice(0, 200) : '',
          running: record.running === true,
        })
      }
      return items
    } catch (error) {
      console.error(`dsh-orb: history failed: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
  }

  /** One official list read, unfiltered, for both the ball history and retention. */
  private async listHistoryRows(): Promise<HistorySessionRow[]> {
    const listed = await this.ctx.sessionController.list({}, AbortSignal.timeout(15_000))
    const rows = Array.isArray(listed) ? listed : (listed as { items?: readonly unknown[] }).items ?? []
    return rows as HistorySessionRow[]
  }

  private resetTranscript(): void {
    this.pendingPrompt = undefined
    // 新会话的上下文是空的：不归零就会在第一次 submit 时立刻又触发一次换会话。
    this.contextTokens = 0
    this.blocks.clear()
    this.blockOrder.length = 0
    this.watermark = 0
    this.turnRunning = false
    this.attemptPositions.clear()
    this.lastAttemptByStep.clear()
    this.stepBlocks.clear()
    this.liveStep = undefined
    this.responseKeys = []
    this.stickyCommentaryKeys.clear()
    this.stickyCommentaryOrder.length = 0
    this.observerSessionIds.clear()
    this.clearDirty()
    this.selection.setSessionRunning(false)
    // The transcript poll outlives a session switch: keep it running.
    this.broadcast({ type: 'reset' })
    this.broadcast({ type: 'turn', running: false })
    this.voice.clearSession()
  }

  private onSelectionAction(record: Record<string, unknown>): void {
    if (record.action === 'search') this.selection.search()
    else if (record.action === 'translate') this.selection.translate()
    else if (record.action === 'send') this.selection.sendToAgent()
    else if (record.action === 'language' && (record.language === 'zh' || record.language === 'en')) {
      this.selection.setLanguage(record.language)
    }
  }

  private waitAck(message: { id: string; type: string; [key: string]: unknown }, signal?: AbortSignal): Promise<void> {
    if (this.sockets.size === 0) return Promise.resolve()
    return new Promise((resolve, reject) => {
      let settled = false
      const finish = (error: Error | undefined) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.overlayWaiters.delete(message.id)
        if (error === undefined) resolve()
        else reject(error)
      }
      // No ack means the helper never confirmed the cloak; the capture must fail rather
      // than proceed against an unprotected screen.
      const timer = setTimeout(() => { finish(new Error('dsh-orb: overlay ack timed out')) }, OVERLAY_GUARD_ACK_TIMEOUT_MS)
      timer.unref()
      const onAbort = () => { finish(signal?.reason instanceof Error ? signal.reason : new Error('dsh-orb: overlay ack aborted')) }
      if (signal?.aborted) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.overlayWaiters.set(message.id, () => { finish(undefined) })
      this.broadcast(message)
    })
  }

  private async applyOverlayQuiet(sessionId: string): Promise<void> {
    const selection = this.store.models().overlay
    const started = Date.now()
    try {
      await selectModelKeepDefault(this.ctx, {
        sessionId,
        provider: selection.provider,
        model: selection.model,
        ...selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort },
      })
      const elapsed = Date.now() - started
      if (elapsed >= 1_000) console.error(`dsh-orb: model selection took ${elapsed}ms`)
    } catch (error) {
      console.error(`dsh-orb: overlay model failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async openMain(): Promise<void> {
    if (!isDesktopHost()) return
    await openMainWindow(this.ctx)
  }

  /**
   * The ball's "open floating-ball settings" click: arm the request the main window's
   * client plugin polls for, then bring that window forward. The window may be closed —
   * the target outlives the launch (`MAIN_WINDOW_TARGET_TTL_MS`) so a cold start still
   * lands on the settings page.
   */
  private async openSettings(): Promise<void> {
    this.settingsTarget = { at: Date.now() }
    await this.openMain()
  }

  private startAgentPoll(): void {
    if (this.agentTimer) return
    this.agentTimer = setInterval(() => this.pollAgents(), AGENT_POLL_MS)
  }

  /**
   * The always-on polls: the bookmark registry, and the transcript drain. The
   * latter runs for the whole helper lifetime, not just during ball-initiated
   * turns — completion notices can wake the session into a new turn at any time.
   */
  private startPolls(): void {
    this.startAgentPoll()
    this.watch()
  }

  private stopAgentPoll(): void {
    if (this.agentTimer) clearInterval(this.agentTimer)
    this.agentTimer = undefined
    this.lastAgentsPayload = ''
  }

  /**
   * Poll the code-agent bookmark registry and push the strip on change.
   * The registry is provided by the preset's code-agent plugin; without it
   * (preset not mounted) the strip simply stays empty.
   */
  private pollAgents(force = false): void {
    if (this.sockets.size === 0) return
    const registry = this.agentRegistry()
    if (registry === undefined) return
    let items: AgentBookmarkItem[]
    try {
      items = this.agentItems(registry)
    } catch (error) {
      console.error(`dsh-orb: agent bookmarks failed: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    this.refreshCallerTitles()
    const payload = JSON.stringify(items)
    if (!force && payload === this.lastAgentsPayload) return
    this.lastAgentsPayload = payload
    this.broadcast({ type: 'agents', items })
  }

  private agentRegistry(): AgentBookmarkRegistry | undefined {
    try {
      const registry = this.ctx.get(CODE_AGENT_REGISTRY) as AgentBookmarkRegistry | undefined
      return registry !== undefined && typeof registry.list === 'function' ? registry : undefined
    } catch {
      return undefined
    }
  }

  /** Running first (oldest start at the top), finished after (newest first); read ones dropped. */
  private agentItems(registry: AgentBookmarkRegistry): AgentBookmarkItem[] {
    const bookmarks = registry.list()
    // A running stretch is never read. Clearing here — not only at click time — is what re-arms a
    // continued session: the previous stretch was clicked away, this one starts running, and its
    // completion must raise an unread bookmark again.
    for (const bookmark of bookmarks) {
      if (bookmark.state === 'running') this.readAgentIds.delete(bookmark.sessionId)
    }
    const visible = bookmarks.filter((bookmark) => (
      bookmark.state === 'running' || !this.readAgentIds.has(bookmark.sessionId)
    ))
    visible.sort((left, right) => {
      const leftRunning = left.state === 'running'
      const rightRunning = right.state === 'running'
      if (leftRunning !== rightRunning) return leftRunning ? -1 : 1
      if (leftRunning) return left.startedAt - right.startedAt
      return (right.endedAt ?? 0) - (left.endedAt ?? 0)
    })
    const titles = this.callerTitles?.byId
    return visible.map((bookmark) => ({
      sessionId: bookmark.sessionId,
      callerId: bookmark.callerId,
      task: bookmark.task,
      cwd: bookmark.cwd,
      startedAt: bookmark.startedAt,
      state: bookmark.state,
      colorIndex: this.callerColor(bookmark.callerId),
      callerTitle: titles?.get(bookmark.callerId) ?? '',
      unread: bookmark.state !== 'running' && !this.readAgentIds.has(bookmark.sessionId),
      ...(bookmark.endedAt === undefined ? {} : { endedAt: bookmark.endedAt }),
      ...(bookmark.outcome === undefined ? {} : { outcome: bookmark.outcome }),
    }))
  }

  private callerColor(callerId: string): number {
    let index = this.callerColors.get(callerId)
    if (index === undefined) {
      index = this.callerColors.size % AGENT_COLOR_COUNT
      this.callerColors.set(callerId, index)
    }
    return index
  }

  /** Caller conversation titles for the tooltips, refreshed at most every 10 seconds. */
  private refreshCallerTitles(): void {
    if (this.callerTitles !== undefined && Date.now() - this.callerTitles.at < 10_000) return
    this.callerTitlesTask ??= this.historyRecords().then((rows) => {
      const byId = new Map<string, string>()
      for (const row of rows) if (row.title !== '') byId.set(row.sessionId, row.title)
      this.callerTitles = { at: Date.now(), byId }
    }).catch(() => {}).finally(() => {
      this.callerTitlesTask = undefined
    })
  }

  /** One-shot jump target for the main window's client plugin. `null` once consumed or expired. */
  takeJump(): { sessionId: string; at: number } | null {
    const target = this.jumpTarget
    if (target === undefined) return null
    if (Date.now() - target.at > MAIN_WINDOW_TARGET_TTL_MS) {
      this.jumpTarget = undefined
      return null
    }
    return { sessionId: target.sessionId, at: target.at }
  }

  confirmJump(sessionId: string): void {
    if (this.jumpTarget?.sessionId === sessionId) this.jumpTarget = undefined
  }

  /**
   * The armed floating-ball-settings request, for the main window's client plugin.
   * `null` once confirmed or expired; reading it does not consume it, so a window that
   * cannot open the section yet retries instead of losing the click.
   */
  takeSettingsOpen(): { at: number } | null {
    const target = this.settingsTarget
    if (target === undefined) return null
    if (Date.now() - target.at > MAIN_WINDOW_TARGET_TTL_MS) {
      this.settingsTarget = undefined
      return null
    }
    return { at: target.at }
  }

  confirmSettingsOpen(at: number): void {
    if (this.settingsTarget?.at === at) this.settingsTarget = undefined
  }

  /**
   * A bookmark click: arm the main window's jump and focus the main window.
   *
   * Only a finished bookmark is consumed. Clicking one that is still running is a plain jump —
   * no matter how often it happens — so the completion that follows still raises an unread
   * bookmark with its outcome.
   */
  private async openAgent(sessionId: string): Promise<void> {
    if (!sessionId.startsWith('session-') || sessionId.length > 80) return
    const state = this.bookmarkState(sessionId)
    if (state !== undefined && state !== 'running') {
      this.readAgentIds.add(sessionId)
      this.pollAgents(true)
    }
    this.jumpTarget = { sessionId, at: Date.now() }
    await this.openMain()
  }

  /**
   * Live state of one bookmark, or undefined when no record answers for it (already dropped, or the
   * registry is unavailable). A click falls back to a plain jump in that case.
   */
  private bookmarkState(sessionId: string): AgentBookmarkItem['state'] | undefined {
    try {
      return this.agentRegistry()?.list().find((bookmark) => bookmark.sessionId === sessionId)?.state
    } catch {
      return undefined
    }
  }

  /**
   * The chip's dismiss control: retire a finished bookmark on the spot, without the main-window
   * jump {@link openAgent} performs — the whole point is not having to look at that session.
   *
   * A running stretch has no dismiss control and is refused here too: while it runs the chip is the
   * only trace of the task, and stopping it stays `code_agent_stop`'s job.
   */
  private async dismissAgent(sessionId: string): Promise<void> {
    if (!sessionId.startsWith('session-') || sessionId.length > 80) return
    const state = this.bookmarkState(sessionId)
    if (state === undefined || state === 'running') return
    if (this.readAgentIds.has(sessionId)) return
    this.readAgentIds.add(sessionId)
    this.pollAgents(true)
  }
}

/**
 * What the phone's user bubble says for one sent message. A photo or a document has to
 * leave a visible trace, because a later reconnect rebuilds the transcript from these blocks.
 */
function attachmentBubble(text: string, attachments: readonly MobileAttachment[]): string {
  return attachmentLabelOf(text, attachments)
}

/** The label lines a bubble carries for its media; also what replay rebuilds them from. */
function attachmentLabelOf(text: string, attachments: readonly { kind: string; name?: string }[]): string {
  if (attachments.length === 0) return text
  const labels = attachments.map((item) => `${item.kind === 'image' ? '[图片]' : '[文件]'} ${item.name ?? '附件'}`)
  return text === '' ? labels.join('\n') : `${text}\n${labels.join('\n')}`
}

/**
 * 后缀决定手机怎么画这张卡：图片走缩略图，其余走文件卡。
 *
 * 只看后缀、不信内容，是因为她给的往往就是一张真图；内容对不上时 {@link OrbRuntime.storePhoneAttachment}
 * 会退回文件卡，那条路不需要这里再判断一次。
 */
function imageMediaTypeOf(name: string): string | undefined {
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''
  const known: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  }
  return known[extension]
}

/** MiB 读起来比字节数好懂；单文件限制就是按 24 MiB 定的。 */
function megabytesLabel(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Attachments one stored user message cites, so a replay can draw them again. */
function attachmentsOf(content: unknown): MobileBlockAttachment[] {
  if (!Array.isArray(content)) return []
  const items: MobileBlockAttachment[] = []
  for (const part of content) {
    const record = asRecord(part)
    const ref = record === undefined ? undefined : asRecord(record.attachment)
    if (!record || !ref || typeof ref.attachmentId !== 'string') continue
    if (record.type === 'image') {
      items.push({
        kind: 'image',
        attachmentId: ref.attachmentId,
        ...(typeof ref.mediaType === 'string' ? { mediaType: ref.mediaType } : {}),
        ...(typeof ref.width === 'number' ? { width: ref.width } : {}),
        ...(typeof ref.height === 'number' ? { height: ref.height } : {}),
        ...(typeof ref.name === 'string' ? { name: ref.name } : {}),
        ...(typeof ref.bytes === 'number' ? { bytes: ref.bytes } : {}),
      })
      continue
    }
    if (record.type === 'file') {
      items.push({
        kind: 'file',
        attachmentId: ref.attachmentId,
        ...(typeof ref.name === 'string' ? { name: ref.name } : {}),
        ...(typeof ref.bytes === 'number' ? { bytes: ref.bytes } : {}),
      })
    }
  }
  return items
}

/** A filename that is safe on Windows and still recognisable: no separators, no reserved chars. */
function safeFileName(raw: string): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim()
    .replace(/^\.+/, '')
  const limited = cleaned.length > 90 ? cleaned.slice(0, 90) : cleaned
  return limited === '' || limited === '.' ? 'file' : limited
}

/** Content type from the leading bytes; the stored object carries no metadata of its own. */
function sniffMediaType(data: Buffer): string {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg'
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png'
  if (data.length >= 6 && data.subarray(0, 3).toString('latin1') === 'GIF') return 'image/gif'
  if (data.length >= 12 && data.subarray(0, 4).toString('latin1') === 'RIFF' && data.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp'
  return 'application/octet-stream'
}

/** Per-profile Chromium data so desktop and `dsh web` do not share one lock. */
function helperDataDirectory(profileDir: string): string {
  const id = createHash('sha256').update(profileDir).digest('hex').slice(0, 16)
  return dshHomePath('dsh-orb', 'helper-data', id)
}

export interface HelperLineFramer {
  /** Feed one decoded socket chunk; only a complete newline-terminated line is assembled. */
  push(chunk: string): void
}

/**
 * Incremental NDJSON framing in O(total characters). The partial line is kept as chunks
 * (parts + length); only a complete line is joined once, never `previous + chunk` + split.
 * A line longer than maxChars enters discarding mode and is dropped through its newline;
 * onOversize fires exactly once for it, then framing continues with the next line.
 */
export function createHelperLineFramer(
  maxChars: number,
  onLine: (line: string) => void,
  onOversize: () => void,
): HelperLineFramer {
  const limit = Number.isFinite(maxChars) ? Math.max(1, Math.floor(maxChars)) : 1
  let parts: string[] = []
  let length = 0
  let discarding = false
  const clear = (): void => { parts = []; length = 0 }
  const finishSegment = (segment: string): void => {
    if (discarding) {
      discarding = false
      clear()
      onOversize()
      return
    }
    if (length + segment.length > limit) {
      clear()
      onOversize()
      return
    }
    if (length === 0) {
      onLine(segment)
      return
    }
    parts.push(segment)
    const line = parts.join('')
    clear()
    onLine(line)
  }
  return {
    push(chunk: string): void {
      if (typeof chunk !== 'string' || chunk.length === 0) return
      let start = 0
      for (;;) {
        const newline = chunk.indexOf('\n', start)
        if (newline < 0) {
          const rest = chunk.slice(start)
          if (!discarding && rest.length > 0) {
            if (length + rest.length > limit) {
              discarding = true
              clear()
            } else {
              parts.push(rest)
              length += rest.length
            }
          }
          return
        }
        finishSegment(chunk.slice(start, newline))
        start = newline + 1
      }
    },
  }
}

function isPrompt(message: unknown): message is { type: 'prompt'; text: string; attachments?: unknown; clientId?: string } {
  if (typeof message !== 'object' || message === null) return false
  const record = message as { type?: unknown; text?: unknown; clientId?: unknown }
  // Length and attachments are validated in handleHelperPrompt so a refusal reaches the page
  // as a prompt-ack (or the legacy status line) instead of the frame being silently dropped.
  const idOk = record.clientId === undefined
    || (typeof record.clientId === 'string' && record.clientId.length > 0 && record.clientId.length <= 80)
  return record.type === 'prompt' && typeof record.text === 'string' && idOk
}

type HelperAttachmentResult =
  | { readonly ok: true; readonly attachments: MobileAttachment[] }
  | { readonly ok: false; readonly error: string }

/**
 * Turn the helper page's inline base64 attachments into the same MobileAttachment shape the
 * phone upload route produces, so both paths share prepareAttachments / the attachment store.
 * Any invalid entry refuses the whole prompt with one human-readable reason.
 */
function parseHelperAttachments(value: unknown): HelperAttachmentResult {
  if (value === undefined || value === null) return { ok: true, attachments: [] }
  if (!Array.isArray(value)) return { ok: false, error: '附件格式不正确。' }
  if (value.length > HELPER_MAX_ATTACHMENTS) {
    return { ok: false, error: `一次最多带 ${HELPER_MAX_ATTACHMENTS} 个附件。` }
  }
  const attachments: MobileAttachment[] = []
  let total = 0
  for (const [index, entry] of value.entries()) {
    const label = `第 ${index + 1} 个附件`
    const record = asRecord(entry)
    if (!record) return { ok: false, error: `${label}格式不正确。` }
    if (record.kind !== 'image' && record.kind !== 'file') return { ok: false, error: `${label}的类型不受支持。` }
    const kind: 'image' | 'file' = record.kind
    const name = typeof record.name === 'string' ? record.name.trim() : ''
    if (name === '') return { ok: false, error: `${label}缺少文件名。` }
    if (name.length > 200) return { ok: false, error: `${label}的文件名太长（最多 200 字）。` }
    if (typeof record.dataBase64 !== 'string' || record.dataBase64.trim() === '') {
      return { ok: false, error: `${label}（${name}）是空的。` }
    }
    const base64 = record.dataBase64.replace(/\s+/g, '')
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 === 1) {
      return { ok: false, error: `${label}（${name}）不是有效的 base64 数据。` }
    }
    const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0
    const rough = Math.floor((base64.length * 3) / 4) - padding
    if (rough > HELPER_MAX_ATTACHMENT_BYTES) {
      return { ok: false, error: `${label}（${name}）超过 ${megabytesLabel(HELPER_MAX_ATTACHMENT_BYTES)}。` }
    }
    // The rough length is only a cheap early exit; the actually decoded bytes are authoritative.
    const data = Buffer.from(base64, 'base64')
    if (data.length === 0) return { ok: false, error: `${label}（${name}）是空的。` }
    if (data.length > HELPER_MAX_ATTACHMENT_BYTES) {
      return { ok: false, error: `${label}（${name}）超过 ${megabytesLabel(HELPER_MAX_ATTACHMENT_BYTES)}。` }
    }
    total += data.length
    if (total > HELPER_MAX_ATTACHMENT_TOTAL_BYTES) {
      return { ok: false, error: `附件加起来超过 ${megabytesLabel(HELPER_MAX_ATTACHMENT_TOTAL_BYTES)}。` }
    }
    const declared = typeof record.mediaType === 'string' ? record.mediaType.trim() : ''
    const mediaType = declared !== '' ? declared.slice(0, 120) : helperMediaTypeOf(name, kind)
    attachments.push({ id: `helper:${randomUUID()}`, name, kind, mediaType, data })
  }
  return { ok: true, attachments }
}

function helperMediaTypeOf(name: string, kind: 'image' | 'file'): string {
  const extension = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : ''
  const known: Record<string, string> = {
    png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
    pdf: 'application/pdf', zip: 'application/zip', txt: 'text/plain', md: 'text/markdown',
    csv: 'text/csv', json: 'application/json',
    doc: 'application/msword',
    docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    xls: 'application/vnd.ms-excel',
    xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ppt: 'application/vnd.ms-powerpoint',
    pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  }
  return known[extension] ?? (kind === 'image' ? 'image/png' : 'application/octet-stream')
}

/**
 * Chrome window ids from one helper's `chrome-windows` report.
 * A malformed payload yields no ids, which is the pre-report behaviour: the observation
 * walk simply excludes nothing.
 */
function readWindowIds(value: unknown): readonly number[] {
  if (!Array.isArray(value) || value.length > 16) return []
  const ids: number[] = []
  for (const entry of value) {
    if (typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry <= 0) return []
    if (!ids.includes(entry)) ids.push(entry)
  }
  return ids
}

async function readSavedSession(file: string): Promise<string | undefined> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as { sessionId?: unknown }
    if (typeof parsed.sessionId === 'string' && parsed.sessionId.startsWith('session-')) return parsed.sessionId
  } catch {
    // No saved session yet, or the file is unreadable. A new session is created.
  }
  return undefined
}

function toolName(data: unknown): string {
  if (typeof data !== 'object' || data === null) return ''
  const name = (data as { name?: unknown }).name
  return typeof name === 'string' ? name : ''
}

/**
 * Avatar descriptor for the ball. A preset travels as the relative asset path, so the
 * ball reads it off disk: pushing megabytes of GIF through the socket as a data URL
 * would stall every chrome publish.
 */
function avatarMessage(store: ProfileStore): Record<string, unknown> {
  const version = Math.trunc(store.avatarVersion())
  const selection = store.avatarSelection()
  if (selection.kind === 'preset') {
    const src = avatarPresetSrc(selection.id)
    if (src !== undefined) return { type: 'avatar', kind: 'preset', src, version }
  }
  return { type: 'avatar', kind: selection.kind === 'custom' ? 'custom' : 'default', version }
}

function toolArguments(data: unknown): string {
  if (typeof data !== 'object' || data === null) return ''
  const args = (data as { arguments?: unknown }).arguments
  return typeof args === 'string' ? args : ''
}

function callIdValueOf(data: unknown): string {
  const record = asRecord(data)
  if (!record) return ''
  const id = record.toolCallId ?? record.callId ?? record.id
  return typeof id === 'string' ? id : ''
}

/** Flatten result content blocks to display text (tool-call-model resultText). */
function resultText(content: unknown, error?: { name?: unknown; code?: unknown }): string {
  const parts: string[] = []
  if (Array.isArray(content)) {
    for (const block of content) {
      const record = asRecord(block)
      if (record?.type === 'text' && typeof record.text === 'string') parts.push(record.text)
      else parts.push(JSON.stringify(block, null, 2))
    }
  }
  if (parts.length === 0 && error !== undefined) {
    parts.push(`${typeof error.name === 'string' ? error.name : 'Error'}: ${typeof error.code === 'string' ? error.code : 'unknown'}`)
  }
  return parts.join('\n')
}

function jsonText(value: unknown): string {
  if (value === undefined || value === null) return ''
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

function isQuestionAnswer(message: unknown): message is { type: 'question-answer'; id: string; answers: unknown } {
  if (typeof message !== 'object' || message === null) return false
  const record = message as { type?: unknown; id?: unknown }
  return record.type === 'question-answer' && typeof record.id === 'string'
}

function isQuestionCancel(message: unknown): message is { type: 'question-cancel'; id: string } {
  if (typeof message !== 'object' || message === null) return false
  const record = message as { type?: unknown; id?: unknown }
  return record.type === 'question-cancel' && typeof record.id === 'string'
}

function isHistoryRow(record: Record<string, unknown>, orb: string): boolean {
  if (record.origin === 'subagent') return false
  if (typeof record.cwd !== 'string' || resolve(record.cwd) !== resolve(orb)) return false
  const preset = projection(record, 'agentPreset')
  return preset === undefined || preset === 'computer-use'
}

/**
 * Run the empty-conversation sweep once per profile, a moment after startup.
 *
 * The marker file is the whole state: once it exists this profile has been swept, and it is
 * written only after a pass actually ran — {@link HistoryCleaner.sweepBlanks} throws when its
 * services are missing, the marker stays unwritten, and the next launch tries again instead of
 * leaving the pile behind forever.
 *
 * @param options.marker - profile file that records the pass.
 * @param options.delayMs - time to let the first start settle, so the adopted conversation is known.
 * @param options.sweep - the pass; resolves with the number of conversations it moved.
 * @param options.log - diagnostics sink, defaulting to the host's stderr.
 */
export function scheduleBlankSweep(options: {
  readonly marker: string
  readonly delayMs: number
  readonly sweep: () => Promise<number>
  readonly log?: (message: string) => void
}): void {
  if (existsSync(options.marker)) return
  const log = options.log ?? ((message: string) => { console.error(message) })
  const timer = setTimeout(() => {
    void (async () => {
      try {
        const swept = await options.sweep()
        await writeFile(options.marker, `${JSON.stringify({ swept, at: Date.now() })}\n`)
        if (swept > 0) log(`dsh-orb: moved ${swept} empty conversation(s) to the system trash`)
      } catch (error) {
        log(`dsh-orb: blank conversation sweep failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })()
  }, options.delayMs)
  timer.unref()
}

/** The persistence service, when this Host exposes its read surface. */
function historyPersistence(ctx: OrbContext): HistoryPersistence | undefined {
  const value = ctx.get('sessionPersistence')
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Partial<HistoryPersistence>
  if (typeof candidate.list !== 'function' || typeof candidate.stat !== 'function' || typeof candidate.open !== 'function') return undefined
  return value as HistoryPersistence
}

/** All services retention needs, checked before the card offers the action. */
function historyAvailable(ctx: OrbContext): boolean {
  if (!osTrashAvailable()) return false
  if (historyPersistence(ctx) === undefined) return false
  const controller = ctx.workspaceController
  if (typeof controller.archiveSession !== 'function' || typeof controller.unarchiveSession !== 'function') return false
  return typeof controller.baseline === 'function' || typeof controller.follow === 'function'
}

/** Pinned and archived Session ids, read from the Workspace projection. */
async function readWorkspaceSafety(ctx: OrbContext): Promise<WorkspaceSafety> {
  const controller = ctx.workspaceController
  if (typeof controller.baseline === 'function') {
    const baseline = controller.baseline()
    return {
      pinned: [...baseline.pinnedSessionIds ?? []],
      archived: [...baseline.archivedSessionIds ?? []],
    }
  }
  if (typeof controller.follow === 'function') {
    const abort = new AbortController()
    try {
      for await (const frame of controller.follow(abort.signal)) {
        if (frame.type !== 'baseline' || frame.value === undefined) continue
        return {
          pinned: [...frame.value.pinnedSessionIds ?? []],
          archived: [...frame.value.archivedSessionIds ?? []],
        }
      }
    } finally {
      abort.abort()
    }
  }
  throw new Error('workspace-safety-unavailable')
}

async function archiveHistorySession(ctx: OrbContext, sessionId: string): Promise<void> {
  const archive = ctx.workspaceController.archiveSession
  if (typeof archive !== 'function') throw new Error('workspace-archive-unavailable')
  await archive.call(ctx.workspaceController, { sessionId })
}

async function unarchiveHistorySession(ctx: OrbContext, sessionId: string): Promise<void> {
  const unarchive = ctx.workspaceController.unarchiveSession
  if (typeof unarchive !== 'function') throw new Error('workspace-unarchive-unavailable')
  await unarchive.call(ctx.workspaceController, { sessionId })
}

function projection(record: Record<string, unknown>, key: string): unknown {
  const values = asRecord(asRecord(record.projections)?.values)
  return values?.[key]
}

function userText(data: unknown): string {
  const record = asRecord(data)
  if (!record) return ''
  const source = asRecord(record.source)
  if (source && source.kind !== undefined && source.kind !== 'user') return ''
  return textOf(record.content)
}

/**
 * 手机回合里**不能**发给悬浮球的帧：内容帧（对话块、turn、block-drop、status、session）
 * 照常镜像，这里只列会改变 helper 窗口状态的几类。
 *
 * - `question`：helper 的 showQuestion 会 `setExpanded(true)`，手机回合里弹问题卡等于
 *   强行把桌面面板弹开。
 * - `agents`：后台 agent 书签/工作面板是桌面侧的导航状态，手机回合不驱动它。
 */
const QUIET_TO_HELPER = new Set(['question', 'agents'])

/**
 * `voice-*` 整族在手机回合里也不发给悬浮球。
 *
 * `voice-hold` 是实锤：渲染端 `applyVoiceHold(true)` 里直接 `setExpanded(true)`，
 * 于是「她在手机上回你」就变成了「电脑这边弹出聊天窗」（2026-11-30 用诊断日志抓到）。
 * 整族一起挡：level 是电平条、mode 是听法、speech 是播报态，桌面都不该跟着手机回合的语音动。
 */
function isVoiceFrame(type: string): boolean {
  return type.startsWith('voice-')
}

/**
 * Model-facing tails the code_agent completion notices append; the ball shows
 * notices to the user, so the instructions come off. Unknown tails stay.
 */
const NOTICE_GUARDS = [
  'Another Computer Use chat is operating the screen right now. Report this result as text only; do not perform any GUI actions unless the user asks again in this chat.',
  'Do not restart this task and do not call code_agent for it again unless the user asks.',
]

/** Only the code_agent completion report becomes a card; the prefix is ours to define. */
function isCompletionNotice(text: string): boolean {
  return text.startsWith('Background Code agent session ')
    || text.startsWith('The user stopped background Code agent session ')
}

function stripNoticeGuards(text: string): string {
  let shown = text
  for (const guard of NOTICE_GUARDS) {
    while (shown.endsWith(guard)) {
      shown = shown.slice(0, shown.length - guard.length).replace(/\n+$/, '')
    }
  }
  return shown
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const part of content) {
    const block = asRecord(part)
    if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}

/**
 * Source kinds of reminder/context messages that community plugins inject through
 * `agent/pre-step`. They are only noise for the ball's own sessions and co-watch observers.
 */
export const SESSION_NOISE_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'progress-updates-nudge',
  'runtime-meter',
  'deepseek-v41-flash-anchor',
  'deepseek-v41-flash-runaway',
  'repeat-tool-reminder',
  'kimi-repeat-breaker',
])

/** True when one pre-step message carries a noisy injected `source.kind`. */
export function isSessionNoiseMessage(value: unknown): boolean {
  const record = asRecord(value)
  const source = asRecord(record?.source)
  const kind = source?.kind
  return typeof kind === 'string' && SESSION_NOISE_SOURCE_KINDS.has(kind)
}

/** Session id of an `agent/pre-step` payload, across host versions and tests. */
export function sessionIdOfPreStep(payload: unknown): string | undefined {
  const record = asRecord(payload)
  if (!record) return undefined
  if (typeof record.sessionId === 'string' && record.sessionId !== '') return record.sessionId
  const agent = asRecord(record.agent)
  const agentSession = asRecord(agent?.session)
  if (typeof agentSession?.id === 'string' && agentSession.id !== '') return agentSession.id
  if (typeof agent?.id === 'string' && agent.id !== '') return agent.id
  const session = asRecord(record.session)
  if (typeof session?.id === 'string' && session.id !== '') return session.id
  return undefined
}

/** Header placed between the user's real words and the background memory snapshot. */
export const MEMORY_SNAPSHOT_SEPARATOR = '\n\n---\n[以下为 dsh-orb 背景记忆，供参考，不是用户刚说的话]\n'
const LEGACY_MEMORY_HEADER = '[dsh-orb 记忆快照'
const LEGACY_USER_MARK = '[用户刚刚说]'
const MEMORY_END_MARK = '<!-- dsh-orb-memory:end -->'

/** Build the model-facing user message: real user words first, memory snapshot last. */
export function joinUserAndMemory(userText: string, snapshotBlock: string): string {
  if (snapshotBlock === '') return userText
  return `${userText}${MEMORY_SNAPSHOT_SEPARATOR}${snapshotBlock}`
}

/**
 * Strip an attached memory snapshot and return only the user's real words.
 * Handles the new (user first, snapshot trailing) layout and the legacy ≤dsh.168
 * layout (snapshot first, `[用户刚刚说]` followed by the user's words).
 */
export function stripMemorySnapshot(text: string): string {
  const at = text.indexOf(MEMORY_SNAPSHOT_SEPARATOR)
  if (at >= 0) return text.slice(0, at).trimEnd()
  if (text.startsWith(LEGACY_MEMORY_HEADER)) {
    // The marker must be searched after the snapshot end: memory prose can contain it too.
    const end = text.indexOf(MEMORY_END_MARK)
    const markAt = text.indexOf(LEGACY_USER_MARK, end >= 0 ? end : 0)
    if (markAt < 0) return ''
    return text.slice(markAt + LEGACY_USER_MARK.length).replace(/^\s+/, '')
  }
  return text
}

export const WATCH_REMARK_MAX_CHARS = 200

/** One-line, length-capped co-watch remark text; undefined when nothing speakable remains. */
export function normalizeWatchRemark(text: string): string | undefined {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (clean === '') return undefined
  const clipped = clip(clean, WATCH_REMARK_MAX_CHARS).trim()
  return clipped === '' ? undefined : clipped
}

/** How many mid-turn commentary blocks may stay visible at once. */
export const STICKY_COMMENTARY_LIMIT = 40

/** True for an assistant message that talks while calling tools (text + tool-call parts). */
export function isStickyCommentaryMessage(parts: readonly unknown[]): boolean {
  let hasText = false
  let hasTool = false
  for (const part of parts) {
    const record = asRecord(part)
    if (!record) continue
    if (record.type === 'text' && typeof record.text === 'string' && record.text.trim() !== '') hasText = true
    if (record.type === 'tool-call' || record.type === 'tool_use') hasTool = true
  }
  return hasText && hasTool
}

/** Whether one block carries the persistent `response` flag. */
export function shouldMarkResponse(
  key: string,
  responseKeys: readonly string[],
  stickyKeys: ReadonlySet<string>,
  forceResponse = false,
): boolean {
  return forceResponse || stickyKeys.has(key) || responseKeys.includes(key)
}

/** Trim the sticky order to `limit`, returning keys evicted from the set (oldest first). */
export function trimStickyKeys(order: string[], keys: Set<string>, limit: number = STICKY_COMMENTARY_LIMIT): string[] {
  const evicted: string[] = []
  while (order.length > limit) {
    const oldest = order.shift()
    if (oldest === undefined) break
    if (keys.delete(oldest)) evicted.push(oldest)
  }
  return evicted
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function numberOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

/** Validate the provider token-usage payload of an `assistant/message` event. */
function readUsage(value: unknown): BlockUsage | undefined {
  const record = asRecord(value)
  if (!record) return undefined
  const count = (raw: unknown): number | undefined => {
    const number = typeof raw === 'number' ? raw : NaN
    return Number.isFinite(number) && number >= 0 ? number : undefined
  }
  const inputTokens = count(record.inputTokens)
  const outputTokens = count(record.outputTokens)
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  return {
    inputTokens,
    outputTokens,
    ...(count(record.totalTokens) === undefined ? {} : { totalTokens: count(record.totalTokens) }),
    ...(count(record.cacheReadTokens) === undefined ? {} : { cacheReadTokens: count(record.cacheReadTokens) }),
    ...(count(record.cacheWriteTokens) === undefined ? {} : { cacheWriteTokens: count(record.cacheWriteTokens) }),
    ...(count(record.reasoningTokens) === undefined ? {} : { reasoningTokens: count(record.reasoningTokens) }),
  }
}

function partKind(part: Record<string, unknown> | undefined): BlockMessage['kind'] | undefined {
  if (!part) return undefined
  if (part.type === 'text') return 'assistant'
  if (part.type === 'reasoning' || part.type === 'thinking') return 'reasoning'
  if (part.type === 'tool-call' || part.type === 'tool_use') return 'tool'
  return undefined
}

function callId(data: unknown): string {
  const record = asRecord(data)
  if (!record) return ''
  if (typeof record.id === 'string') return record.id
  if (typeof record.callId === 'string') return record.callId
  if (typeof record.toolCallId === 'string') return record.toolCallId
  const call = asRecord(record.call)
  return typeof call?.id === 'string' ? call.id : ''
}

function bounded(value: unknown, max: number): string {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : ''
}

function sanitizeQuestions(value: unknown): ShownQuestion[] {
  if (!Array.isArray(value)) return []
  const questions: ShownQuestion[] = []
  for (const item of value.slice(0, 20)) {
    const record = asRecord(item)
    if (!record) continue
    const id = bounded(record.id, 200)
    const question = bounded(record.question, 4000)
    if (!id || !question) continue
    const options: { label: string; description?: string }[] = []
    if (Array.isArray(record.options)) {
      for (const option of record.options.slice(0, 20)) {
        const entry = asRecord(option)
        const label = entry ? bounded(entry.label, 500) : ''
        if (!label) continue
        const description = entry ? bounded(entry.description, 2000) : ''
        options.push(description ? { label, description } : { label })
      }
    }
    const detail = bounded(record.detail, 8000)
    const header = bounded(record.header, 200)
    questions.push({
      id,
      question,
      ...detail ? { detail } : {},
      ...header ? { header } : {},
      ...options.length > 0 ? { options } : {},
      ...record.multiSelect === true ? { multiSelect: true as const } : {},
    })
  }
  return questions
}

function parseAnswers(value: unknown): QuestionAnswer | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.length > 20) return undefined
  const answers: { id: string; selected: string[]; custom?: string }[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (!record || typeof record.id !== 'string' || record.id.length > 200) return undefined
    if (!Array.isArray(record.selected) || record.selected.length > 20) return undefined
    const selected: string[] = []
    for (const label of record.selected) {
      if (typeof label !== 'string' || label.length > 4000) return undefined
      selected.push(label)
    }
    if (record.custom !== undefined && (typeof record.custom !== 'string' || record.custom.length > 4000)) return undefined
    const custom = typeof record.custom === 'string' ? record.custom : ''
    answers.push({ id: record.id, selected, ...custom ? { custom } : {} })
  }
  return { answers }
}

function questionError(message: string, code: string): Error {
  const error = new Error(message)
  error.name = 'UserQuestionError'
  return Object.assign(error, { code })
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : text.slice(0, max)
}
