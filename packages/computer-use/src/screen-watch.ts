/**
 * screen_watch —— 让悬浮球自己「看」屏幕。
 *
 * 采集和出图**全部借 `dsh-see-now` 的库**：只 import 它的 `capture` 与 `pipeline` 两个入口。
 * 不加载它自己的 DSH 插件，也不碰 `window.js` / `runner.js` / `index.js` —— 那个 Tk 悬浮窗
 * 是它自己那一层的东西，用户明确不要第二个窗口。
 *
 * 这条链只有一处状态：**一条常驻 ffmpeg**。首次调用起采集，之后每次调用复用它；插件卸载、
 * 进程退出、或空闲超过 {@link idleStopMs} 时 stop，不留孤儿进程。
 *
 * 一次调用的流程：
 *
 *     ensureCapture → 倒掉调用间隙的旧图 → 阻塞等一张 → saveImage → 一张 PNG + 帧时间戳
 *
 * 三个不显然但必须这么写的点：
 *
 * ① **`maxWaitSec` / `silentFloorSec` 必须下调**。库的默认值是 15 / 20 秒，而单帧出图的
 *    条件是 `t - sheetStart >= maxWaitSec * 2`（30 秒）—— 静止屏幕上一次 20 秒的调用会
 *    **一张图都拿不到**。这里压到 4 秒，另外超时那一刻还会 `flushNow()` 强制出图。
 *
 * ② **`queueDepth` 只能是 1**。库的 0 是「不丢」，而两次调用之间没人 `take()`，画面每 4 秒
 *    出的一张图会一直攒着（一张约 1 MB），长会话就是内存泄漏。1 只留最新一张，内存有界。
 *    代价是下次调用可能先摸到旧图，所以每次调用都要先 {@link drainStale}。
 *
 * ③ **库是运行时依赖，不是构建依赖**。它装在 DSH profile 的 `node_modules` 里当库用，
 *    本仓库的依赖里没有它，所以说明符放在变量里懒加载：tsc / tsdown 不会在构建期解析它，
 *    它加载失败也只让这个工具报错，不会把整个 preset 拖成 `never started`。
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-attachment'
import { imageRefFromObserved } from './observe.ts'
import type { ObservedImage } from './observe.ts'
import { queryUiaSecureRegions, type SecureRegionProvider } from './capture-privacy.ts'

export const name = 'tool-screen-watch'

/** `tools` 注册工具；`attachments` 存 PNG（和 observe.ts 走同一条路）。 */
export const inject = ['tools', 'attachments']

export const TOOL_NAME = 'screen_watch'

/**
 * 画面尺寸档，和库的 `SIZES` 保持一致：low 798×450（约 222 token/张）、
 * standard 1050×600、high 1260×720。档位越高图越清楚，也越贵。
 */
const QUALITY = {
  low: [798, 450],
  standard: [1050, 600],
  high: [1260, 720],
} as const

type Quality = keyof typeof QUALITY

const FPS = 12
const DEFAULT_SECONDS = 20
const MIN_SECONDS = 1
const MAX_SECONDS = 60

/** 调用间隙里「够新」的图直接复用（最后一帧在这么久之内就算「现在」）。 */
const FRESH_MS = 2_000

/** 超时之后，为等第一帧（ddagrab 起会话约 0.4 秒）再宽限这么久。 */
const FIRST_FRAME_GRACE_MS = 2_000

/** 轮询间隔。库没有「出图了」的回调，40 ms 的代价可以忽略。 */
const POLL_MS = 40

/** 总时限到点后补查密码框的独立预算；只读 UIA，不保存任何画面。UIA 在并行负载下可能数秒才回。 */
const SECURE_RECHECK_MS = 10_000

/** 画面尺寸变了要重启采集，代价约 0.4 秒。 */
const RESTART_MS = 0

/* ------------------------------------------------------------------ 库的接口 */

/**
 * 只声明我们真用到的那几个成员。库没有类型声明（纯 `.js`），而且版本可能比这里新，
 * 所以宁可按调用点窄声明，也不把整包的类型搬进来。
 */
interface LibraryFrame {
  readonly i: number
  readonly t: number
  readonly buf: Uint8Array
}

interface LibraryRun {
  readonly done: Promise<{ frames: number, ms: number, code: number | null }>
  stop(): void
}

interface LibrarySheet {
  readonly png: Uint8Array
  readonly w: number
  readonly h: number
  readonly from: number
  readonly to: number
  readonly why: string
  readonly wallTo: number | null
  readonly frames: readonly { readonly t: number, readonly tier: number, readonly via: string }[]
}

interface LibraryPipeline {
  push(frame: { t: number, buf: Uint8Array }): void
  take(): LibrarySheet | null
  peek(): LibrarySheet | null
  flushNow(t?: number | null, why?: string): LibrarySheet | null
  readonly hasFrame: boolean
}

interface SeeNow {
  spawnFrames(options: {
    source: { kind: 'screen', engine?: string }
    width: number
    height: number
    fps: number
    ffmpegPath: string
    onFrame(frame: LibraryFrame): void
  }): LibraryRun
  createPipeline(options: Record<string, unknown>): LibraryPipeline
}

let library: Promise<SeeNow> | null = null

/**
 * 懒加载 `dsh-see-now/capture` 与 `dsh-see-now/pipeline`（见文件头 ③）。
 * @returns 两个入口的真实导出。
 */
function loadLibrary(): Promise<SeeNow> {
  if (library === null) {
    library = (async () => {
      const captureSpecifier: string = 'dsh-see-now/capture'
      const pipelineSpecifier: string = 'dsh-see-now/pipeline'
      const [capture, pipeline] = await Promise.all([
        import(captureSpecifier) as Promise<{ spawnFrames: SeeNow['spawnFrames'] }>,
        import(pipelineSpecifier) as Promise<{ createPipeline: SeeNow['createPipeline'] }>,
      ])
      return { spawnFrames: capture.spawnFrames, createPipeline: pipeline.createPipeline }
    })().catch((error: unknown) => {
      library = null
      throw error
    })
  }
  return library
}

/* ---------------------------------------------------------------- 采集状态 */

interface Capture {
  readonly quality: Quality
  readonly pipeline: LibraryPipeline
  /** 起来之后才有值（`spawnFrames` 的返回值要等 state 建好才能装进去）。 */
  run: LibraryRun
  /** 这条 ffmpeg 解出来多少帧。0 = 还没起来（换引擎的判据）。 */
  frames: number
  /** ffmpeg 自己退出/报错的原因；null = 还活着。 */
  error: Error | null
  /** 我们自己 stop 的，别把收尾记成失败。 */
  stopping: boolean
}

let capture: Capture | null = null
/** Windows 上先让库自己选（ddagrab），起不来再退 gdigrab，退过就一直用它。 */
let preferredEngine: 'auto' | 'gdigrab' = 'auto'
let idleTimer: ReturnType<typeof setTimeout> | null = null
let exitHookInstalled = false
/** 串行闸：同一时刻只有一次调用在 drain 同一条采集。 */
let serial: Promise<unknown> = Promise.resolve()

function serialize<T>(run: () => Promise<T>): Promise<T> {
  const next = serial.then(run, run)
  serial = next.catch(() => undefined)
  return next
}

/**
 * 找 ffmpeg。和库的 `binaries.js` 同一套优先级：环境变量 → `$DSH_HOME/tools/ffmpeg/bin`
 * → `$DSH_HOME/bin` → 裸 `ffmpeg` 交给 PATH。
 * @returns 可执行的 ffmpeg 路径。
 */
function ffmpegPath(): string {
  const explicit = process.env.DSH_FFMPEG_PATH ?? process.env.FFMPEG_PATH ?? ''
  if (explicit !== '') return explicit
  const dir = process.env.DSH_FFMPEG_DIR ?? ''
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
  if (dir !== '') return join(dir, exe)
  const home = process.env.DSH_HOME ?? join(process.env.USERPROFILE ?? homedir(), '.dsh')
  for (const candidate of [join(home, 'tools', 'ffmpeg', 'bin', exe), join(home, 'bin', exe)]) {
    if (existsSync(candidate)) return candidate
  }
  return 'ffmpeg'
}

function idleStopMs(): number {
  const raw = Number(process.env.DSH_ORB_SCREEN_WATCH_IDLE_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 90_000
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/* ---------------------------------------------------------------- 生命周期 */

async function startCapture(quality: Quality): Promise<Capture> {
  const { spawnFrames, createPipeline } = await loadLibrary()
  const [width, height] = QUALITY[quality]
  const pipeline = createPipeline({
    width,
    height,
    fps: FPS,
    // 见文件头 ②：0 会把调用间隙的每一张都攒下来。
    queueDepth: 1,
    // 见文件头 ①：默认 15 秒，两帧也要等满 15 秒，20 秒的调用几乎必然超时。
    maxWaitSec: 4,
    silentFloorSec: 4,
    // 没有音轨可画，别在图上留一条空条。
    audioStrip: false,
    changeLog: false,
  })
  const source = preferredEngine === 'auto'
    ? { kind: 'screen' as const }
    : { kind: 'screen' as const, engine: preferredEngine }
  const state: Capture = {
    quality,
    pipeline,
    run: undefined as unknown as LibraryRun,
    frames: 0,
    error: null,
    stopping: false,
  }
  const run = spawnFrames({
    source,
    width,
    height,
    fps: FPS,
    ffmpegPath: ffmpegPath(),
    onFrame: (frame) => {
      state.frames += 1
      // 库的 `push` 是同步的（打分 + 判切点），所以这里天然形成对 ffmpeg 的背压。
      pipeline.push({ t: frame.t, buf: frame.buf })
    },
  })
  state.run = run
  const settle = (error: Error): void => {
    if (state.stopping) return
    state.error = error
    // 只清自己：可能已经有新的采集接手了。
    if (capture === state) capture = null
  }
  void run.done.then(
    () => { settle(new Error('ffmpeg 自己退出了')) },
    (error: unknown) => { settle(error instanceof Error ? error : new Error(String(error))) },
  )
  return state
}

/**
 * 保证有一条在跑的采集。质量变了要重启（分辨率是采集参数，换不了热）。
 * @param quality - 本次调用要的档位。
 * @returns 可以 drain 的采集。
 */
async function ensureCapture(quality: Quality): Promise<Capture> {
  const current = capture
  if (current !== null && current.quality === quality && current.error === null) return current
  stopCapture()
  const started = await startCapture(quality)
  capture = started
  armIdleStop()
  return started
}

/** 停掉采集：先摘引用再 kill，回调里看到 stopping 就不会记一条假错误。 */
function stopCapture(): void {
  disarmIdleStop()
  const current = capture
  capture = null
  if (current === null) return
  current.stopping = true
  try {
    current.run.stop()
  } catch {
    // 已经没了。
  }
}

function armIdleStop(): void {
  disarmIdleStop()
  idleTimer = setTimeout(() => {
    idleTimer = null
    // 空闲太久就别一直占着 0.2–0.5 核；下次调用重启约 0.4 秒，用户看不出来。
    stopCapture()
  }, idleStopMs())
  idleTimer.unref?.()
}

function disarmIdleStop(): void {
  if (idleTimer === null) return
  clearTimeout(idleTimer)
  idleTimer = null
}

/* ------------------------------------------------------------------ 出图 */

interface Waited {
  readonly sheet: LibrarySheet | null
  readonly waitedMs: number
  readonly forced: boolean
}

/**
 * 倒掉调用间隙攒下的旧图。
 *
 * 库里 `queueDepth: 1` 会留一张；如果那是几十秒前的画面，这次调用会「立刻拿到图」却什么都
 * 没看。但最后一帧就发生在刚才（< {@link FRESH_MS}）的话，它就是「现在」，留着 ——
 * 否则静止画面上每次都要白等 4 秒换一张一模一样的图。
 * @param pipeline - 这条采集的管线。
 * @param now - 本次调用的起始时刻（epoch ms）。
 */
function drainStale(pipeline: LibraryPipeline, now: number): void {
  for (let guard = 0; guard < 8; guard += 1) {
    const pending = pipeline.peek()
    if (pending === null) return
    if (pending.wallTo !== null && now - pending.wallTo < FRESH_MS) return
    if (pipeline.take() === null) return
  }
}

/**
 * 阻塞到攒够一张图、或到达 deadline。
 * @param state - 在跑的采集。
 * @param deadline - 本次调用的硬上限（epoch ms）。
 * @param signal - 调用方取消。
 * @returns 一张图；一帧都没解出来时 `sheet` 为 null。
 * @throws ffmpeg 报的错，或调用被取消。
 */
async function waitForSheet(state: Capture, deadline: number, signal: AbortSignal): Promise<Waited> {
  const startedAt = Date.now()
  for (;;) {
    if (signal.aborted) throw new Error('screen_watch 被取消了')
    const ready = state.pipeline.take()
    if (ready !== null) return { sheet: ready, waitedMs: Date.now() - startedAt, forced: false }
    if (state.error !== null) throw state.error
    const now = Date.now()
    if (now >= deadline) {
      // 超时也要给图：`flushNow()` 会把「此刻那一帧」补进去并立刻出图。
      // 不走它的话，静止画面单帧要等 maxWaitSec * 2（8 秒），20 秒的调用会空手而归。
      const forced = state.pipeline.flushNow(null, 'timeout')
      if (forced !== null) return { sheet: forced, waitedMs: now - startedAt, forced: true }
      if (now >= deadline + FIRST_FRAME_GRACE_MS) return { sheet: null, waitedMs: now - startedAt, forced: true }
    }
    await new Promise<void>((resolve) => { setTimeout(resolve, POLL_MS) })
  }
}

/**
 * 起采集 + 等一张图，ddagrab 起不来时同一次调用内退 gdigrab。
 * @param quality - 画面档位。
 * @param deadline - 本次调用的硬上限。
 * @param signal - 调用方取消。
 * @returns 一张图（可能为 null）。
 */
async function captureOnce(quality: Quality, deadline: number, signal: AbortSignal): Promise<Waited> {
  let state = await ensureCapture(quality)
  drainStale(state.pipeline, Date.now())
  try {
    return await waitForSheet(state, deadline, signal)
  } catch (error) {
    // ddagrab 在独占全屏 / 远程会话 / 混合显卡上会直接起不来（"Selected output not supported"）。
    // 一帧都没解出来才算引擎的问题；已经出过帧就不是换引擎能救的。
    if (state.frames > 0 || preferredEngine === 'gdigrab' || signal.aborted) throw error
    preferredEngine = 'gdigrab'
    stopCapture()
    state = await ensureCapture(quality)
    drainStale(state.pipeline, Date.now())
    return await waitForSheet(state, deadline, signal)
  }
}

/* ------------------------------------------------------------------ 参数 */

interface WatchArgs {
  readonly seconds?: unknown
  readonly quality?: unknown
}

function normalizeSeconds(value: unknown): number {
  const raw = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(raw)) return DEFAULT_SECONDS
  return Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, Math.round(raw)))
}

function normalizeQuality(value: unknown): Quality {
  return value === 'standard' || value === 'high' ? value : 'low'
}

/* ------------------------------------------------------------------ 结果 */

interface WatchValue {
  ok: boolean
  error?: string
  quality?: string
  seconds?: number
  waitedMs?: number
  forced?: boolean
  width?: number
  height?: number
  fromSec?: number
  toSec?: number
  why?: string
  frames?: { t: number, tier: number, via: string }[]
  image?: { attachmentId: string, mediaType: string, bytes: number, width: number, height: number }
}

function round1(value: number): number {
  return Math.round(value * 10) / 10
}

export class ScreenWatchDeadlineError extends Error {
  constructor() {
    super('看屏幕超过总时限，已停止采集；请缩短 seconds 或降低 quality 后重试。')
    this.name = 'ScreenWatchDeadlineError'
  }
}

/**
 * Bound the whole tool call, not only the frame wait. Password inspection and attachment saving
 * must share the same budget as ffmpeg startup/capture; a stalled stage stops the owned capture
 * instead of leaving the model waiting for minutes. Callers compute the deadline when the call
 * actually starts its work (after the serial queue), so queue wait does not consume the budget.
 */
export async function withWatchDeadline<T>(
  deadline: number,
  signal: AbortSignal,
  run: () => Promise<T>,
  onTimeout: () => void = stopCapture,
): Promise<T> {
  return await new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (callback: (value: any) => void, value: any): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      callback(value)
    }
    const stop = (error: unknown): void => {
      try { onTimeout() } catch { /* Cleanup failure must not replace the real timeout/abort. */ }
      finish(reject, error)
    }
    const onAbort = (): void => {
      stop(signal.reason instanceof Error ? signal.reason : new Error('看屏幕已取消。'))
    }
    const timer = setTimeout(() => { stop(new ScreenWatchDeadlineError()) }, Math.max(0, deadline - Date.now()))
    timer.unref?.()
    if (signal.aborted) {
      onAbort()
      return
    }
    if (deadline <= Date.now()) {
      stop(new ScreenWatchDeadlineError())
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    void Promise.resolve().then(run).then(
      value => { finish(resolve, value) },
      (error: unknown) => { finish(reject, error) },
    )
  })
}

function summary(value: WatchValue): string {
  const frames = value.frames ?? []
  const waited = ((value.waitedMs ?? 0) / 1000).toFixed(1)
  const head = `屏幕图 ${String(value.width ?? 0)}×${String(value.height ?? 0)}，`
    + `${String(frames.length)} 帧，覆盖 ${String(value.fromSec ?? 0)}–${String(value.toSec ?? 0)} 秒`
    + `（等了 ${waited} 秒）。`
  if (frames.length <= 1) return `${head}这段时间画面几乎没变，给的是最近一帧。`
  if (value.forced === true) return `${head}时间到了先给这些；画面还在变就再看一次。`
  return head
}

/* ------------------------------------------------------------------ 工具 */

const DESCRIPTION = 'Watch the screen for a while and return ONE picture made of the frames where the '
  + 'picture changed: left to right, top to bottom, and the last cell is the newest. '
  + 'Use it when the user asks you to look at the screen, watch something with them, or check what is on it now. '
  + 'The call BLOCKS until it has a picture. The WHOLE call, including startup, safety checks and saving, '
  + 'has a hard cap of `seconds` (default 20, max 60), so call it at most once per turn. '
  + 'A one-cell picture means the screen barely changed.'

export function apply(ctx: Context, secureRegions: SecureRegionProvider = queryUiaSecureRegions): void {
  // 插件卸载时必须把 ffmpeg 收掉，否则它活过整个会话。
  ctx.effect(() => () => { stopCapture() })
  if (!exitHookInstalled) {
    exitHookInstalled = true
    // Windows 不会替我们收子进程；退出钩子只能做同步 kill，正好够用。
    process.once('exit', () => { stopCapture() })
  }

  ctx.tools.register(defineTool({
    name: TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      seconds: {
        type: 'number',
        description: `How long to watch before answering, 1-${String(MAX_SECONDS)}. Default: ${String(DEFAULT_SECONDS)}.`,
      },
      quality: {
        type: 'string',
        enum: ['low', 'standard', 'high'],
        default: 'low',
        description: 'Picture size: low 798x450 (cheapest), standard 1050x600, high 1260x720 (most detail). Default: low.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          error: { type: 'string' },
          quality: { type: 'string' },
          seconds: { type: 'number' },
          waitedMs: { type: 'number' },
          forced: { type: 'boolean' },
          width: { type: 'integer' },
          height: { type: 'integer' },
          fromSec: { type: 'number' },
          toSec: { type: 'number' },
          why: { type: 'string' },
          frames: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                t: { type: 'number', required: true },
                tier: { type: 'integer', required: true },
                via: { type: 'string', required: true },
              },
            },
          },
          image: {
            type: 'object',
            additionalProperties: false,
            properties: {
              attachmentId: { type: 'string', required: true },
              mediaType: { type: 'string', required: true },
              bytes: { type: 'integer', required: true },
              width: { type: 'integer', required: true },
              height: { type: 'integer', required: true },
            },
          },
        },
      },
      render(_args: unknown, value: any): ContentBlock[] {
        const result = value as WatchValue
        if (result?.ok !== true || result.image === undefined) {
          return [{ type: 'text' as const, text: `看屏幕失败：${String(result?.error ?? 'unknown')}` }]
        }
        return [
          { type: 'text' as const, text: summary(result) },
          // 和 observe.ts 完全同一条路：图片引用进 ContentBlock，模型看到的是附件不是路径。
          { type: 'image' as const, attachment: imageRefFromObserved(result.image as unknown as ObservedImage) },
        ]
      },
    },
    async execute(args: WatchArgs, exec: ToolRunContext): Promise<WatchValue> {
      const seconds = normalizeSeconds(args.seconds)
      const quality = normalizeQuality(args.quality)
      return serialize(async (): Promise<WatchValue> => {
        // Start this call's budget only when it owns the serial queue. Time spent waiting behind an
        // earlier watch (or draining its old frames) must not eat into capture/privacy inspection.
        const deadline = Date.now() + seconds * 1000
        let expired = false
        return withWatchDeadline(deadline, exec.signal, async (): Promise<WatchValue> => {
        disarmIdleStop()
        try {
          // This path produces a full-desktop contact sheet, not a masked window
          // crop. Never turn an uncertain password inspection into an original frame.
          const secureBefore = await secureRegions(undefined, exec.signal)
          if (secureBefore.length > 0) throw new Error('检测到密码输入框，已停止看屏，未生成图片。')
          const waited = await captureOnce(quality, deadline, exec.signal)
          const sheet = waited.sheet
          if (sheet === null) {
            return {
              ok: false,
              error: '一帧都没解出来：确认 ffmpeg 可用、屏幕录制权限已给，或换一个更低的 quality 再试。',
            }
          }
          const secureAfter = await secureRegions(undefined, exec.signal)
          if (secureAfter.length > 0) throw new Error('看屏期间出现密码输入框，这次画面已丢弃，未保存附件。')
          // The outer deadline already won: never let this abandoned capture save a late raster.
          if (expired) throw new ScreenWatchDeadlineError()
          const saved = await ctx.attachments.saveImage({
            data: sheet.png,
            mediaType: 'image/png',
            name: 'screen-watch',
          })
          return {
            ok: true,
            quality,
            seconds,
            waitedMs: waited.waitedMs,
            forced: waited.forced,
            width: saved.width,
            height: saved.height,
            fromSec: round1(sheet.from),
            toSec: round1(sheet.to),
            why: sheet.why,
            frames: sheet.frames.map(frame => ({ t: round1(frame.t), tier: frame.tier, via: frame.via })),
            image: {
              attachmentId: saved.attachmentId,
              mediaType: saved.mediaType,
              bytes: saved.bytes,
              width: saved.width,
              height: saved.height,
            },
          }
        } catch (error) {
          return { ok: false, error: describe(error) }
        } finally {
          // 这一次看完了，重新开始计空闲。
          if (capture !== null) armIdleStop()
        }
        }).catch(async (error: unknown): Promise<WatchValue> => {
          if (!(error instanceof ScreenWatchDeadlineError)) return { ok: false, error: describe(error) }
          expired = true
          // Privacy outranks the timeout reason: a late capture may be stopped because the desktop
          // is a slow password screen. Recheck password regions with their own short budget, and
          // never save anything while doing so.
          const late = new AbortController()
          const timer = setTimeout(() => { late.abort(new Error('密码区域补查超时')) }, SECURE_RECHECK_MS)
          timer.unref?.()
          try {
            const lateSecure = await secureRegions(undefined, late.signal)
            if (lateSecure.length > 0) {
              return { ok: false, error: '检测到密码输入框，已停止看屏，未生成图片。' }
            }
          } catch {
            // Verification unavailable within the short budget: still withhold the raster and keep
            // the original timeout reason. Failure to confirm a password is never permission to save.
          } finally {
            clearTimeout(timer)
          }
          return { ok: false, error: describe(error) }
        })
      })
    },
  }))
}
