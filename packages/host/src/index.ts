/**
 * Host-side Orb plugin.
 * The ball is a separate Electron process. This plugin owns the socket, the preferences, and the Computer Use session.
 */

import { readFileSync } from 'node:fs'
import { TccMonitor } from './tcc.ts'
import { profileDirectory, ProfileStore, sniffAvatarMime } from './preferences.ts'
import { readMobileSettings } from './mobile.ts'
import { startCloudRelay, type AvatarStateMessage, type CloudRelayHandle } from './relay-client.ts'
import { writeBallStyle } from './ball-style.ts'
import { avatarPresetPath, isAvatarPresetId } from './avatar-presets.ts'
import { defaultAvatarPath } from './helper-path.ts'
import { registerOrbRoutes } from './routes.ts'
import { installOrbServices, watchOrbPermissions } from './services.ts'
import { watchAppearance } from './appearance.ts'
import { OrbRuntime, type OrbContext } from './orb.ts'
import { createSendToPhoneTool } from './tool-send-to-phone.ts'
import { createCoWatchTool } from './tool-co-watch.ts'
import { exemptReleaseAge, ownPackage, UpdateChecker } from './update.ts'
import { DEFERRED_INSTALL_CEILING_MS, deferredInstallInProgress } from './deferred-install.ts'
import { KOFFI_DIR_ENV, ownPackageRoot, removeStaleStages, stageKoffi } from './native-images.ts'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'

/** Cordis plugin name. */
export const name = 'orb-host'

/** Official services this plugin reads. Missing ones keep it pending. */
export const inject = [
  'webServer',
  'connection',
  // DSH 0.3.0 split credential verification into a service named by its dotted
  // path. `connection.admit()` runs in this plugin's fiber and reaches it, so the
  // scope has to inject it: without this every orb route answered 500 with
  // `cannot get property "connection.authentication" without inject`.
  'connection.authentication',
  'sessionController',
  'workspaceController',
  'sessions',
  'agentDefaultModel',
  // Needed by the phone channel: it stores an upload to learn its durable id before the
  // message is built. Injected (not just fetched) because cordis only exposes injected
  // services on `ctx`.
  'attachments',
  // 她主动往手机发附件要往官方工具表里挂一个 `send_to_phone`；不注入就等于等一个可能
  // 还没挂上的服务，apply 跑得比它早时工具会静默缺失。
  'tools',
]

export type { OrbContext }

/**
 * Register preferences, Computer Use services, and settings routes, then start the ball.
 * Linux never starts the helper. `autoStart: false` and `ball-enabled.json` leave Computer Use in the main window.
 * @param ctx - host services named in {@link inject}.
 * @param config - patch config. `autoStart: false` skips the helper until settings turn it back on.
 */
export function apply(ctx: OrbContext, config: { autoStart?: boolean } = {}): void {
  logWebPort(ctx)
  const own = ownPackage()
  const profile = profileDirectory(ctx)
  const installing = deferredInstallInProgress(profile)
  if (installing) {
    // The after-exit script is replacing this package right now. Staging koffi, loading it,
    // or starting the helper would fight the running pnpm, so the ball waits for the outcome.
    console.error('dsh-orb: an update install is running; the ball waits for it to finish')
  } else if (process.platform === 'win32' && own !== undefined) {
    // Before anything loads koffi: a loaded addon inside the package locks it against
    // the next update on Windows (see native-images.ts).
    stageNativeImages()
  }
  // A track the user never picked in the ball follows the model fallback the runtime
  // refreshes from the live catalog and the main window's default — the route the
  // official sign-in points at the account once the profile has no API key.
  const store = new ProfileStore(profile)
  // pnpm appends a `name@version` rule for every young release it installs and reads
  // only the first rule per package name, so a profile that installed this plugin
  // through the market or `dsh plugin install` holds an exemption that shadows the
  // installed version — and then removing ANY other plugin fails with
  // ERR_PNPM_RESOLUTION_POLICY_VIOLATIONS_UNHANDLED. Re-canonicalise the list at
  // start, whatever route installed the version. While an install runs, the after-exit
  // script writes build approvals into the same file, so this waits for the outcome
  // rather than racing it (see the wait branch below).
  if (own !== undefined && !installing) exemptReleaseAge(store.dir, own.name)
  const tcc = new TccMonitor()
  const runtime = new OrbRuntime(ctx, store, { tcc })
  // Warm the unpicked-track fallback before anything reads a model, so the settings page
  // shows what a session would use even when the ball never starts.
  void runtime.refreshModelDefaults()
  installOrbServices(ctx, store)
  // The official plugin manager mounts after this plugin, so it is read live and an
  // absent one only costs the one-click upgrade: the check and the notice stay.
  const updater = new UpdateChecker({
    store,
    manager: () => ctx.get('pluginManager'),
    notify: (version) => { runtime.setUpdateAvailable(version) },
  })
  runtime.useUpdater(updater)
  console.error(`dsh-orb: profile ${store.dir}`)
  console.error(`dsh-orb: version ${updater.state().currentVersion || 'unknown'}`)
  ctx.effect(() => {
    // 她自己的手机通道：工具挂在全局层，球会话和主窗口会话都看得到——它只是把一个文件递到
    // 他手机上，跟哪个会话无关。注册交给 effect，插件重载时这个工具必须跟着从表里摘掉。
    const detachSendToPhone = registerSendToPhone(ctx, runtime)
    const detachCoWatch = registerCoWatch(ctx, runtime)
    const detachQuestions = runtime.attachQuestions()
    const detachPermissions = watchOrbPermissions(ctx, store)
    const detachRoutes = registerOrbRoutes({ ctx, store, tcc, control: runtime })
    let cloudRelay: CloudRelayHandle | undefined
    let disposed = false
    const readAvatarState = (requestedPresetId?: string): AvatarStateMessage => {
      const version = Math.trunc(store.avatarVersion())
      const selection = store.avatarSelection()
      let kind: 'preset' | 'custom' | 'default' = selection.kind
      let id: string | undefined = selection.kind === 'preset' ? selection.id : undefined
      let bytes: Buffer | undefined
      let mime: string | undefined
      if (requestedPresetId !== undefined && isAvatarPresetId(requestedPresetId)) {
        kind = 'preset'
        id = requestedPresetId
        const preset = avatarPresetPath(requestedPresetId)
        if (preset !== undefined) bytes = readFileSync(preset)
        mime = 'image/gif'
      } else if (selection.kind === 'preset') {
        const preset = avatarPresetPath(selection.id)
        if (preset !== undefined) bytes = readFileSync(preset)
        mime = 'image/gif'
      } else if (selection.kind === 'custom') {
        const custom = store.readAvatar()
        bytes = custom?.bytes
        mime = custom?.mime
      } else {
        bytes = readFileSync(defaultAvatarPath())
        mime = 'image/gif'
      }
      return {
        meta: { kind, ...(id === undefined ? {} : { id }), version },
        ...(mime === undefined ? {} : { mime }),
        ...(bytes === undefined ? {} : { dataBase64: bytes.toString('base64') }),
      }
    }
    void runtime.startMobile().then(() => {
      if (disposed) return
      const mobile = readMobileSettings(store.dir)
      if (!mobile.enabled || mobile.token === '') return
      cloudRelay = startCloudRelay({
        localMobileUrl: 'ws://127.0.0.1:' + mobile.port + '/ws',
        localToken: mobile.token,
        applyBallStyle: (patch) => { writeBallStyle(store.dir, patch) },
        getAvatarState: readAvatarState,
        onAvatarSet: async (msg) => {
          if (msg.kind === 'preset') {
            if (!isAvatarPresetId(msg.id)) throw new Error('invalid avatar preset')
            store.selectAvatarPreset(msg.id)
          } else if (msg.kind === 'custom') {
            if (typeof msg.dataBase64 !== 'string' || msg.dataBase64 === '') throw new Error('missing avatar bytes')
            const bytes = Buffer.from(msg.dataBase64, 'base64')
            if (bytes.length === 0 || bytes.length > 4 * 1024 * 1024) throw new Error('avatar is too large')
            const mime = sniffAvatarMime(bytes)
            if (mime === undefined || (msg.mime !== undefined && msg.mime !== mime)) throw new Error('unsupported avatar image')
            store.writeAvatar(bytes, mime)
          } else {
            throw new Error('unsupported avatar kind')
          }
          // Same refresh path as POST /.dsh-orb/avatar and /avatar/preset in routes.ts.
          await runtime.publishChrome()
        },
      })
      if (disposed) { cloudRelay.close(); cloudRelay = undefined }
    }).catch((error: unknown) => {
      console.error(`dsh-orb: mobile gateway failed: ${error instanceof Error ? error.message : String(error)}`)
    })
    // 自处时间：到点把她叫醒，让她自己决定要不要找他说话（配置见 orb-proactive.json）。
    runtime.startProactive()
    // Theme and locale follow the official settings document; a missing
    // settings service leaves the ball on its system defaults.
    const detachAppearance = watchAppearance(ctx, (appearance) => { runtime.setAppearance(appearance) })
    const detachUpdates = updater.start()
    const detachHistory = runtime.startHistory()
    const start = process.platform !== 'linux' && config.autoStart !== false && store.ballEnabled()
    let cancelled = false
    if (installing) {
      void waitForInstall(store.dir, () => cancelled).then(() => {
        if (cancelled) return
        // The outcome (and a stalled status) is collected the way every start collects it.
        updater.adoptDeferredOutcome()
        // The install owns `pnpm-workspace.yaml` until it writes its outcome; the
        // release-age exemption goes in only now, so neither write can drop the other.
        if (own !== undefined) exemptReleaseAge(store.dir, own.name)
        if (process.platform === 'win32' && own !== undefined) {
          // The gate above skipped staging: this start must not map koffi from inside the
          // package, or the next update is locked out of replacing it again. The package is
          // final now, so staging is safe.
          stageNativeImages()
        }
        if (!start) return
        return runtime.start()
      }).catch((error: unknown) => {
        // The chain must never reject: an unhandled rejection exits the official host.
        console.error(`dsh-orb: ${error instanceof Error ? error.message : String(error)}`)
      })
    } else if (start) {
      void runtime.start().catch((error: unknown) => {
        console.error(`dsh-orb: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    return () => {
      cancelled = true
      disposed = true
      cloudRelay?.close()
      cloudRelay = undefined
      detachSendToPhone?.()
      detachCoWatch?.()
      detachQuestions()
      detachPermissions()
      detachRoutes()
      detachAppearance()
      detachUpdates()
      detachHistory()
      runtime.stopProactive()
      runtime.stopMobile()
      runtime.halt()
    }
  })
}

function registerCoWatch(ctx: OrbContext, runtime: OrbRuntime): (() => void) | undefined {
  const tools = ctx.get('tools') as { register(definition: unknown): () => void } | undefined
  if (tools === undefined) {
    console.error('dsh-orb: tools service is missing; co_watch stays unregistered')
    return undefined
  }
  try {
    return tools.register(createCoWatchTool(runtime))
  } catch (error) {
    console.error(`dsh-orb: co_watch not registered: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/**
 * 把 `send_to_phone` 挂进官方工具表，返回摘除它的函数。
 *
 * 注册失败（旧宿主没有 `tools` 服务、或同名工具已经存在）只记一行日志：球本身要照常起来，
 * 少一个工具远没有整个悬浮球起不来严重。
 * @param ctx - host services named in {@link inject}.
 * @param runtime - 真正把文件递到手机的那一半。
 * @returns 摘除注册的函数；没注册成功时是 undefined。
 */
function registerSendToPhone(ctx: OrbContext, runtime: OrbRuntime): (() => void) | undefined {
  const tools = ctx.get('tools') as { register(definition: unknown): () => void } | undefined
  if (tools === undefined) {
    console.error('dsh-orb: tools service is missing; send_to_phone stays unregistered')
    return undefined
  }
  try {
    return tools.register(createSendToPhoneTool(runtime))
  } catch (error) {
    console.error(`dsh-orb: send_to_phone not registered: ${error instanceof Error ? error.message : String(error)}`)
    return undefined
  }
}

/**
 * Wait for the after-exit install to write its outcome, at most as long as the script itself
 * can run. A status file past that ceiling is collected as a failed outcome by
 * {@link deferredInstallInProgress}, so the wait always ends.
 * @param profileDir - profile that scheduled the install.
 * @param cancelled - true once the plugin was disposed; the wait then stops without starting.
 */
async function waitForInstall(profileDir: string, cancelled: () => boolean): Promise<void> {
  const deadline = Date.now() + DEFERRED_INSTALL_CEILING_MS
  while (!cancelled() && Date.now() < deadline && deferredInstallInProgress(profileDir)) {
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}

/** Point every koffi loader at a copy outside the package and clear what failed updates left. */
function stageNativeImages(): void {
  const root = ownPackageRoot()
  try {
    const dir = stageKoffi(root, dshHomePath('dsh-orb', 'native'))
    if (dir !== undefined) process.env[KOFFI_DIR_ENV] = dir
  } catch (error) {
    console.error(`dsh-orb: koffi stays in the package: ${error instanceof Error ? error.message : String(error)}`)
  }
  removeStaleStages(root)
}

/**
 * Print the loopback port the host serves on.
 *
 * DSH 0.3.0 removed `connection.authenticatedUrl`, so the old "is the credentialed
 * URL still loopback" self-check has nothing left to inspect; the port alone is
 * what the helper and the web page need from this line.
 */
function logWebPort(ctx: OrbContext): void {
  console.error(`dsh-orb: host web port ${ctx.webServer.port}`)
}
