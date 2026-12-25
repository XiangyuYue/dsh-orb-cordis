/**
 * Windows desktop capture (GDI) and HID input (`SendInput`).
 * Observation bounds, capture, and pointer input share physical pixels.
 * Production loads `user32` / `gdi32` through koffi on the first call.
 * Tests inject {@link WindowsDesktopOps} and never post real input.
 * @module @deepseek-ai/dsh-experimental-tool-computer-use/src/windows
 */

import { deflateSync, crc32 } from 'node:zlib'
import type {
  CapturedScreen,
  ClickInput,
  CopyImageToClipboardInput,
  DesktopBackend,
  DesktopForeground,
  DragInput,
  HotkeyInput,
  LongPressInput,
  OpenAppInput,
  OpenAppResult,
  OpenInBrowserInput,
  OpenInFinderInput,
  ScreenInfo,
  ScrollInput,
  TypeInput,
} from './backend.ts'
import { FOCUS_FALLBACK_FOREGROUND, UNFOCUSED_WINDOW_NOTE } from './backend.ts'
import { activeCaptureExcludeWindowIds } from './capture-exclude.ts'
import { queryUiaSecureRegions, sameCaptureRects, type CaptureRect, type SecureRegionProvider } from './capture-privacy.ts'
import { mapNormalizedToGlobal } from './coordinates.ts'
import { delay } from './wait.ts'
import {
  selectWindowsObservation,
  type WindowsDesktopSnapshot,
  type WindowsObservationSelection,
} from './windows-foreground.ts'

/** Logical screen rectangle in virtual-screen pixels. */
export interface WindowsRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

/** One clipboard format and a copy of its global-memory bytes. */
export interface ClipboardEntry {
  readonly format: number
  readonly bytes: Buffer
}

/** Clipboard contents saved before a paste; {@link WindowsDesktopOps.restoreClipboard} puts the formats back. */
export interface ClipboardSnapshot {
  readonly entries: readonly ClipboardEntry[]
  /**
   * Clipboard formats the snapshot saw but could not copy: GDI and owner-display handles that
   * are not global memory, and formats past the snapshot's memory budget. `restoreClipboard`
   * empties the clipboard first, so these are formats a paste destroys for good.
   */
  readonly dropped: readonly number[]
}

/**
 * Whether putting a snapshot back left something behind.
 *
 * A restore always empties the clipboard first, so an incomplete one is data loss the user
 * cannot see: the caller must say so rather than let it pass silently. Counting `dropped`
 * as well as `entries` is what makes the empty-snapshot case — a full-screen screenshot on a
 * 4K display is one format over budget — report at all.
 * @param snapshot - what `saveClipboard` captured.
 * @param restored - number of formats `restoreClipboard` handed back to the system.
 * @returns true when at least one format the clipboard held did not return.
 */
export function clipboardRestoreIncomplete(snapshot: ClipboardSnapshot, restored: number): boolean {
  return restored < snapshot.entries.length + snapshot.dropped.length
}

/**
 * Host operations behind the Windows backend.
 * Production uses Win32. Tests supply fakes.
 * `listWindows` returns physical pixels. Capture and pointer input use that same space.
 */
export interface WindowsDesktopOps {
  /** Z-order snapshot in physical pixels, including the foreground hwnd. */
  listWindows(): WindowsDesktopSnapshot
  /**
   * Capture `bounds` as a PNG.
   * @param bounds - region in physical pixels.
   * @param options - optional longer-edge cap; the raster is scaled during the blit.
   */
  capturePng(bounds: WindowsRect, options?: { readonly maxLongEdge?: number, readonly sensitiveRegions?: readonly CaptureRect[] }): Uint8Array
  /**
   * Capture `bounds` and mask `sensitiveRegions` before encoding to JPEG (default) or PNG.
   * Optional so injected test fakes implementing only `capturePng` keep working.
   */
  captureRaster?(bounds: WindowsRect, options?: { readonly maxLongEdge?: number, readonly sensitiveRegions?: readonly CaptureRect[], readonly format?: 'jpeg' | 'png' }): { data: Uint8Array, mediaType: 'image/png' | 'image/jpeg' }
  /**
   * Downsample `bounds` straight into a tiny BGRA grid (≤maxW×≤maxH) in memory: no UIA, no cursor, no encoding.
   */
  captureSampleGrid?(bounds: WindowsRect, maxW: number, maxH: number): { width: number, height: number, data: Uint8Array }
  /**
   * True when the window `hwnd` is elevated above this process (UIPI), so posted input
   * would be dropped. `0` and windows that are no longer on screen are never blocked;
   * a window whose integrity level cannot be read is blocked.
   * @param hwnd - top-level HWND from `listWindows`, `windowFromPoint`, or `foregroundWindowId`.
   */
  targetBlocksInput(hwnd: number): boolean
  /**
   * Top-level window at one physical screen point.
   * @param x - screen x in the same physical space as `movePointer`.
   * @param y - screen y in the same physical space as `movePointer`.
   * @returns its HWND, or `0` when no window contains the point.
   */
  windowFromPoint(x: number, y: number): number
  movePointer(x: number, y: number): void
  mouseButton(button: 'left' | 'right', down: boolean): void
  scrollWheel(x: number, y: number, delta: number): void
  /**
   * Post one key transition.
   * @param virtualKey - Win32 virtual-key code.
   * @param down - true for key down, false for key up.
   * @param extended - true for the extended navigation keys (`KEYEVENTF_EXTENDEDKEY`).
   */
  key(virtualKey: number, down: boolean, extended?: boolean): void
  /**
   * Copy every clipboard format and its bytes, so the paste path can put the clipboard back.
   * Formats whose handle cannot be locked (GDI handles, owner-display) are skipped.
   */
  saveClipboard(): ClipboardSnapshot
  /** Replace the clipboard with a saved snapshot, format by format. */
  restoreClipboard(snapshot: ClipboardSnapshot): void
  setClipboardText(text: string): void
  copyImageFile(path: string): void
  listWindowApps(): readonly string[]
  /**
   * Bring a running app forward.
   * @param name - process base name, or a window title that is or starts with `name` at a word boundary.
   * @returns false when no window matches `name`.
   * @throws when a window matches but does not become foreground.
   */
  activateApp(name: string): boolean
  /**
   * HWND of the current foreground window.
   * @returns a positive HWND, or `0` when no window is foreground.
   */
  foregroundWindowId(): number
  /**
   * Bring `hwnd` forward with the same Alt plus `SetForegroundWindow` sequence as `activateApp`.
   * Restores an iconic window before that call.
   * @param hwnd - top-level HWND from an observation.
   * @returns false when that window is not in the current top-level list or does not become foreground.
   */
  focusWindow(hwnd: number): boolean
  /**
   * Process base name owning `hwnd`. Windows recycles handles, so a remembered id alone
   * proves nothing: this is how the backend checks the window it is about to focus is still
   * the app the session observed.
   * @param hwnd - top-level HWND from an observation.
   * @returns the name, or undefined when that handle no longer resolves.
   */
  windowAppName(hwnd: number): string | undefined
  launch(target: string, parameters?: string): void
  /**
   * Explorer address path for one Explorer window.
   * @param hwnd - Explorer window handle.
   * @returns the folder path, or undefined when it cannot be read.
   */
  explorerFolder(hwnd: number): string | undefined
}

export interface WindowsCapturePrivacy {
  readonly secureRegions?: SecureRegionProvider
}

const ELEVATED_WINDOW = 'computer-use: the target window is running elevated, so this process cannot click or type into it'

const KEY_NAMES: Readonly<Record<string, number>> = {
  ctrl: 0x11,
  control: 0x11,
  alt: 0x12,
  option: 0x12,
  shift: 0x10,
  win: 0x5B,
  windows: 0x5B,
  meta: 0x5B,
  cmd: 0x5B,
  command: 0x5B,
  super: 0x5B,
  enter: 0x0D,
  return: 0x0D,
  tab: 0x09,
  escape: 0x1B,
  esc: 0x1B,
  space: 0x20,
  backspace: 0x08,
  delete: 0x2E,
  del: 0x2E,
  up: 0x26,
  down: 0x28,
  left: 0x25,
  right: 0x27,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  insert: 0x2D,
}

/**
 * Keys whose scan code is the extended set: arrows, editing/navigation keys, and the
 * Windows keys (`VK_LWIN` is `E0 5B`). Numpad names are not in this map.
 */
const EXTENDED_KEY_NAMES = new Set([
  'up',
  'down',
  'left',
  'right',
  'home',
  'end',
  'pageup',
  'pagedown',
  'insert',
  'delete',
  'del',
  'win',
  'windows',
  'meta',
  'cmd',
  'command',
  'super',
])

const MODIFIER_VKS = new Set([0x10, 0x11, 0x12, 0x5B, 0x5C])

/** Same settle the macOS HID script uses after a move, before the button goes down. */
const POINTER_MOVE_SETTLE_MS = 80
const BUTTON_HOLD_MS = 50
const DOUBLE_CLICK_GAP_MS = 100
const DRAG_STEPS = 10
const DRAG_STEP_MS = 20
const SCROLL_NOTCH = 120
const SCROLL_STEP_MS = 20
const MODIFIER_GAP_MS = 20
const CLIPBOARD_SETTLE_MS = 30
/** Wait after Ctrl+V before restoring the clipboard, so the target reads the pasted text. */
const PASTE_SETTLE_MS = 80

interface PostedKey {
  readonly vk: number
  readonly extended: boolean
}

/**
 * Map one hotkey token to a Win32 virtual-key code.
 * @param key - model-supplied key name.
 * @returns the virtual-key code.
 * @throws when the token is not a known key, letter, digit, or function key.
 */
export function windowsVirtualKey(key: string): number {
  const token = key.trim().toLowerCase()
  const named = KEY_NAMES[token]
  if (named !== undefined) return named
  if (/^[a-z]$/u.test(token)) return token.toUpperCase().charCodeAt(0)
  if (/^[0-9]$/u.test(token)) return token.charCodeAt(0)
  const fn = /^f([1-9]|1[0-2])$/u.exec(token)
  if (fn !== null) return 0x70 + Number(fn[1]) - 1
  throw new Error(`computer-use: unknown key ${JSON.stringify(key)}`)
}

/**
 * Whether a hotkey token needs `KEYEVENTF_EXTENDEDKEY`.
 * @param key - model-supplied key name.
 * @returns true for arrows, editing/navigation keys, and the Windows keys. Letters and digits return false.
 */
export function windowsKeyIsExtended(key: string): boolean {
  return EXTENDED_KEY_NAMES.has(key.trim().toLowerCase())
}

function postedKey(key: string): PostedKey {
  return { vk: windowsVirtualKey(key), extended: windowsKeyIsExtended(key) }
}

function postedVk(vk: number): PostedKey {
  return { vk, extended: false }
}

/**
 * Encode a 32-bit BGRA buffer as a PNG.
 * @param width - pixel width.
 * @param height - pixel height.
 * @param bgra - tightly packed BGRA pixels, one row after another.
 * @param bottomUp - true when the first row in `bgra` is the bottom of the image.
 * @returns PNG bytes.
 */
export function encodeBgraPng(width: number, height: number, bgra: Buffer, bottomUp: boolean): Uint8Array {
  const rowBytes = width * 4
  const raw = Buffer.alloc((rowBytes + 1) * height)
  const outBuffer = Buffer.alloc(rowBytes)
  const out32 = new Uint32Array(outBuffer.buffer, outBuffer.byteOffset, width)
  const aligned = bgra.byteOffset % 4 === 0 && bgra.length >= rowBytes * height
  const src32 = aligned ? new Uint32Array(bgra.buffer, bgra.byteOffset, width * height) : undefined
  for (let y = 0; y < height; y += 1) {
    const sourceY = bottomUp ? height - 1 - y : y
    if (src32 !== undefined) {
      const base = sourceY * width
      for (let x = 0; x < width; x += 1) {
        const word = src32[base + x]!
        // BGRA LE word (B | G<<8 | R<<16 | A<<24) -> RGBA word (opaque alpha).
        out32[x] = ((word & 0xFF) << 16) | (word & 0xFF00) | ((word >>> 16) & 0xFF) | 0xFF000000
      }
    } else {
      const rowStart = sourceY * rowBytes
      for (let x = 0; x < width; x += 1) {
        const s = rowStart + x * 4
        const r = s + 2 < bgra.length ? bgra[s + 2]! : 0
        const g = s + 1 < bgra.length ? bgra[s + 1]! : 0
        const b = s < bgra.length ? bgra[s]! : 0
        out32[x] = (b << 16) | (g << 8) | r | 0xFF000000
      }
    }
    const dest = y * (rowBytes + 1)
    raw[dest] = 0
    raw.set(outBuffer, dest + 1)
  }
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw, { level: 1 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const name = Buffer.from(type)
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])) >>> 0)
  return Buffer.concat([length, name, data, crc])
}

function liveSignal(signal: AbortSignal | undefined): AbortSignal {
  return signal ?? new AbortController().signal
}

function pointOf(position: readonly [number, number], screen: ScreenInfo): { x: number; y: number } {
  const mapped = mapNormalizedToGlobal(position, screen)
  return { x: Math.round(mapped.x), y: Math.round(mapped.y) }
}

/**
 * Refuse pointer input whose window is elevated: the window under the point receives the
 * click, not whatever holds the foreground.
 * @param ops - Win32 operations.
 * @param point - physical screen point the pointer was moved to.
 * @throws when that window is elevated. Nothing is posted after that throw.
 */
function assertPointInput(ops: WindowsDesktopOps, point: { x: number; y: number }): void {
  if (ops.targetBlocksInput(ops.windowFromPoint(point.x, point.y))) throw new Error(ELEVATED_WINDOW)
}

/**
 * Refuse a focus change into an elevated window before it happens; UIPI would drop the
 * posted keys. No observation means no focus change, so there is nothing to check.
 * @param ops - Win32 operations.
 * @param hwnd - window a hotkey is about to bring forward, if the session has one.
 * @throws when that window is elevated. Focus is untouched after that throw.
 */
function assertTargetInput(ops: WindowsDesktopOps, hwnd: number | undefined): void {
  if (hwnd === undefined) return
  if (ops.targetBlocksInput(hwnd)) throw new Error(ELEVATED_WINDOW)
}

/**
 * 点击/打字前，把这一屏所属的窗口推到前台。
 *
 * 键盘（`postKey`）是直接把消息投递到目标窗口队列的，窗口被挡住也能打字；
 * 而点击走全局 `SendInput`，Windows 是**按光标位置做命中测试**的——目标窗口如果被别的窗口
 * 压着，这一下就落到遮挡者身上，目标程序什么都没收到，工具却照样报 `Clicked ...`。
 * 2026-11-16 用户的原话就是「用鼠标点这个窗口没有反应，键盘倒是通的」。
 *
 * 所以这里宁可抛错，也不要在目标不在前面的时候假装点到了。
 * @throws 当窗口无法成为前台时；抛错之后不会再发任何输入。
 */
function restoreClickFocus(
  host: WindowsDesktopOps,
  screen: { readonly windowId?: number, readonly transientWindowIds?: readonly number[], readonly appName?: string },
): void {
  if (screen.windowId === undefined) return
  const foreground = host.foregroundWindowId()
  if (foreground === screen.windowId || screen.transientWindowIds?.includes(foreground) === true) return
  // 同一个程序弹出的窗口不要抢焦点——**下拉菜单、右键菜单、气泡提示都是独立的 HWND**，
  // 它们一旦成为前台，下面的 focusWindow(target) 会把菜单直接关掉。
  // 2026-11-16 加守卫之后就出过这个症状，她原话是「菜单老是被自动关掉」「菜单每次都被吞」。
  // 只要前台窗口和目标是同一个 app，就说明用户正站在自己的菜单里，别动它。
  if (screen.appName !== undefined && screen.appName !== '') {
    const owner = host.windowAppName(foreground)
    if (owner !== undefined && owner.toLowerCase() === screen.appName.toLowerCase()) return
  }
  if (host.focusWindow(screen.windowId)) return
  const label = screen.appName === undefined || screen.appName === '' ? `window ${String(screen.windowId)}` : screen.appName
  throw new Error(
    `computer-use: ${label} 不在最前面，这一下会被压在它上面的窗口吃掉。`
    + '先把那个窗口点到最前（或自己点一下窗口内部），再重试',
  )
}

/**
 * Move keyboard focus to the window the session last observed when it is not already foreground.
 * A session without a window id posts keys as-is: it must not guess a foreground window.
 * @param host - Win32 operations.
 * @param target - observation window from the caller, if the session has one.
 * @throws when the window cannot become foreground. No keys are posted after that throw.
 */
function restoreObservedFocus(
  host: WindowsDesktopOps,
  target: { readonly windowId?: number; readonly transientWindowIds?: readonly number[]; readonly appName?: string },
): void {
  if (target.windowId === undefined) return
  const foreground = host.foregroundWindowId()
  if (foreground === target.windowId || target.transientWindowIds?.includes(foreground) === true) return
  // Windows recycles HWNDs. The id this session observed may belong to an unrelated window
  // by now, and posting the keys there would type into whatever replaced it.
  if (target.appName !== undefined && target.appName !== '') {
    const owner = host.windowAppName(target.windowId)
    if (owner !== undefined && owner.toLowerCase() !== target.appName.toLowerCase()) {
      throw new Error(
        `computer-use: the ${target.appName} window this session observed is gone; click inside the window, then retry hotkey`,
      )
    }
  }
  if (host.focusWindow(target.windowId)) return
  const label = target.appName === undefined || target.appName === '' ? `window ${String(target.windowId)}` : target.appName
  throw new Error(
    `computer-use: keyboard focus could not be moved to ${label}; click inside the window, then retry hotkey`,
  )
}

async function clickAt(
  ops: WindowsDesktopOps,
  button: 'left' | 'right',
  count: number,
  point: { x: number; y: number },
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  ops.movePointer(point.x, point.y)
  await delay(POINTER_MOVE_SETTLE_MS, signal)
  assertPointInput(ops, point)
  for (let index = 0; index < count; index += 1) {
    signal.throwIfAborted()
    ops.mouseButton(button, true)
    // A press always gets its release: the hold delay rejects on abort, and a button left
    // down would turn the next click into a drag.
    try {
      await delay(BUTTON_HOLD_MS, signal)
    } finally {
      ops.mouseButton(button, false)
    }
    if (index + 1 < count) await delay(DOUBLE_CLICK_GAP_MS, signal)
  }
}

async function chord(
  ops: WindowsDesktopOps,
  keys: readonly PostedKey[],
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted()
  const modifiers = keys.filter(key => MODIFIER_VKS.has(key.vk))
  const rest = keys.filter(key => !MODIFIER_VKS.has(key.vk))
  const pressed: PostedKey[] = []
  try {
    for (const key of modifiers) {
      ops.key(key.vk, true, key.extended)
      pressed.push(key)
    }
    if (modifiers.length > 0) await delay(MODIFIER_GAP_MS, signal)
    for (const key of rest) {
      ops.key(key.vk, true, key.extended)
      pressed.push(key)
    }
  } finally {
    // Reverse order, whatever happened: an abort between the presses must not leave a
    // modifier or key held down.
    for (const key of [...pressed].reverse()) ops.key(key.vk, false, key.extended)
  }
}

/**
 * Hold `keys` down, run `run` with them held, then release every key that went down in
 * reverse order. Anything that throws or aborts inside `run` still releases them.
 */
async function withHeldKeys<T>(
  ops: WindowsDesktopOps,
  keys: readonly PostedKey[],
  signal: AbortSignal,
  run: () => Promise<T>,
): Promise<T> {
  signal.throwIfAborted()
  const pressed: PostedKey[] = []
  try {
    for (const key of keys) {
      ops.key(key.vk, true, key.extended)
      pressed.push(key)
    }
    if (pressed.length > 0) await delay(MODIFIER_GAP_MS, signal)
    return await run()
  } finally {
    for (const key of [...pressed].reverse()) ops.key(key.vk, false, key.extended)
  }
}

function observationOf(ops: WindowsDesktopOps, snapshot?: WindowsDesktopSnapshot): WindowsObservationSelection | undefined {
  return selectWindowsObservation(snapshot ?? ops.listWindows(), activeCaptureExcludeWindowIds())
}

function screenFromObservation(selected: WindowsObservationSelection): ScreenInfo {
  return {
    index: 0,
    bounds: selected.bounds,
    scale: selected.scale,
    windowId: selected.windowId,
    ...selected.transientWindowIds.length === 0 ? {} : { transientWindowIds: selected.transientWindowIds },
    appName: selected.appName,
  }
}

let productionOps: WindowsDesktopOps | undefined

async function production(): Promise<WindowsDesktopOps> {
  productionOps ??= (await import('./windows-native.ts')).createProductionWindowsOps()
  return productionOps
}

/**
 * Construct the Windows backend.
 * @param ops - injected host operations. Omit to use Win32 on the first call.
 * @returns capture and HID input against the host desktop.
 */
export function createWindowsDesktopBackend(ops?: WindowsDesktopOps, privacy: WindowsCapturePrivacy = {}): DesktopBackend {
  const use = async (): Promise<WindowsDesktopOps> => ops ?? await production()
  const provider = privacy.secureRegions ?? (ops === undefined ? queryUiaSecureRegions : undefined)
  const secureRegions = async (screen: ScreenInfo, signal?: AbortSignal): Promise<readonly CaptureRect[]> => {
    if (provider === undefined) return []
    const ids = [screen.windowId, ...(screen.transientWindowIds ?? [])].filter((id): id is number => id !== undefined)
    if (ids.length === 0) return provider(undefined, signal)
    const regions: CaptureRect[] = []
    for (const id of ids) regions.push(...await provider(id, signal))
    return regions
  }

  // One observeDesktop pass runs listScreens + inspectForeground within a few ms. A short TTL
  // collapses them into one EnumWindows pass while never serving stale rects to later actions.
  const LIST_WINDOWS_TTL_MS = 80
  let cachedWindows: { readonly key: string; readonly at: number; readonly snapshot: WindowsDesktopSnapshot } | undefined
  const listWindowsCached = (host: WindowsDesktopOps): WindowsDesktopSnapshot => {
    const key = activeCaptureExcludeWindowIds().join(',')
    const now = Date.now()
    if (cachedWindows !== undefined && cachedWindows.key === key && now - cachedWindows.at < LIST_WINDOWS_TTL_MS) {
      return cachedWindows.snapshot
    }
    const snapshot = host.listWindows()
    cachedWindows = { key, at: Date.now(), snapshot }
    return snapshot
  }

  return {
    withGuiTurn: run => run(),

    async listScreens(signal) {
      signal?.throwIfAborted()
      const host = await use()
      const selected = observationOf(host, listWindowsCached(host))
      if (selected === undefined) return []
      return [screenFromObservation(selected)]
    },

    async capture(screen, signal, options): Promise<CapturedScreen> {
      signal?.throwIfAborted()
      try {
        const before = await secureRegions(screen, signal)
        const host = await use()
        const encoded = host.captureRaster !== undefined
          ? host.captureRaster(screen.bounds, { ...options, format: options?.format ?? 'jpeg', sensitiveRegions: before })
          : { data: host.capturePng(screen.bounds, { ...options, sensitiveRegions: before }), mediaType: 'image/png' as const }
        const after = await secureRegions(screen, signal)
        if (!sameCaptureRects(before, after)) {
          throw new Error('computer-use: password fields changed during capture; screenshot withheld, please retry')
        }
        return { data: encoded.data, mediaType: encoded.mediaType }
      } catch (error: unknown) {
        if (error instanceof Error && error.message.startsWith('computer-use:')) throw error
        throw new Error(`computer-use: screen capture failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    },

    async captureSample(screenIndex: number, signal?: AbortSignal): Promise<{ width: number; height: number; data: Uint8Array }> {
      signal?.throwIfAborted()
      const host = await use()
      const sampleGrid = host.captureSampleGrid
      if (sampleGrid === undefined) throw new Error('computer-use: captureSample unavailable')
      const snapshot = listWindowsCached(host)
      const selected = observationOf(host, snapshot)
      const bounds = (screenIndex === 0 ? selected?.bounds : undefined)
        ?? selected?.bounds
        ?? snapshot.windows.find(win => win.hwnd === snapshot.foregroundHwnd)?.frame
      if (bounds === undefined) throw new Error('computer-use: captureSample unavailable')
      signal?.throwIfAborted()
      return sampleGrid.call(host, bounds, 96, 64)
    },

    async inspectForeground(signal) {
      signal?.throwIfAborted()
      const host = await use()
      const selected = observationOf(host, listWindowsCached(host))
      if (selected === undefined) return FOCUS_FALLBACK_FOREGROUND
      const folder = selected.appName.toLowerCase() === 'explorer'
        ? host.explorerFolder(selected.windowId)
        : undefined
      const foreground: DesktopForeground = {
        appName: selected.appName,
        ...selected.windowTitle === '' ? {} : { windowTitle: selected.windowTitle },
        ...folder === undefined ? {} : { finderFolder: folder },
        ...selected.focused ? {} : { focusNote: UNFOCUSED_WINDOW_NOTE },
      }
      return foreground
    },

    async listApps(signal) {
      signal?.throwIfAborted()
      return (await use()).listWindowApps()
    },

    async openApp(input: OpenAppInput, signal): Promise<OpenAppResult> {
      signal?.throwIfAborted()
      const host = await use()
      if (host.activateApp(input.name)) return { kind: 'activated', name: input.name }
      host.launch(input.name)
      return { kind: 'launched', name: input.name }
    },

    async click(input: ClickInput, signal) {
      const host = await use()
      const point = pointOf(input.position, input.screen)
      const abort = liveSignal(signal)
      abort.throwIfAborted()
      // 目标不在最前时点击会被遮挡者吃掉，先把它推到前台；推不动就明确报错。
      restoreClickFocus(host, input.screen)
      const modifiers = (input.modifiers ?? []).map(postedKey)
      if (modifiers.length === 0) {
        await clickAt(host, input.button, input.count, point, abort)
        return
      }
      // Shift-clicks, Ctrl-clicks, and Cmd-chords hold their modifiers for this click only;
      // a refused point or an abort still releases them.
      await withHeldKeys(host, modifiers, abort, () => clickAt(host, input.button, input.count, point, abort))
    },

    async typeText(input: TypeInput, signal) {
      const host = await use()
      const abort = liveSignal(signal)
      abort.throwIfAborted()
      // 打字是「先点一下定位、再粘贴」，那一下同样会被遮挡者吃掉。
      restoreClickFocus(host, input.screen)
      await clickAt(host, 'left', 1, pointOf(input.position, input.screen), abort)
      if (input.replace) await chord(host, [postedVk(0x11), postedVk(0x41)], abort)
      const previous = host.saveClipboard()
      try {
        host.setClipboardText(input.text)
        await delay(CLIPBOARD_SETTLE_MS, abort)
        await chord(host, [postedVk(0x11), postedVk(0x56)], abort)
        await delay(PASTE_SETTLE_MS, abort)
        if (input.submit) {
          await delay(CLIPBOARD_SETTLE_MS, abort)
          await chord(host, [postedVk(0x0D)], abort)
        }
      } finally {
        // Every saved format goes back, not just the text: an image or file list the user
        // copied must survive the paste.
        host.restoreClipboard(previous)
      }
    },

    async scroll(input: ScrollInput, signal) {
      const host = await use()
      const point = pointOf(input.position, input.screen)
      assertPointInput(host, point)
      const abort = liveSignal(signal)
      const step = (input.direction === 'up' ? 1 : -1) * SCROLL_NOTCH
      abort.throwIfAborted()
      for (let index = 0; index < input.scrollLevel; index += 1) {
        host.scrollWheel(point.x, point.y, step)
        await delay(SCROLL_STEP_MS, abort)
      }
    },

    async hotkey(input: HotkeyInput, signal) {
      signal?.throwIfAborted()
      const host = await use()
      // The window comes from this session's own observation, so another session's capture
      // cannot redirect the keys. It is checked before focus moves: UIPI drops posted keys
      // into an elevated window.
      assertTargetInput(host, input.windowId)
      restoreObservedFocus(host, input)
      await chord(host, input.keys.map(postedKey), liveSignal(signal))
    },

    async longPress(input: LongPressInput, signal) {
      const host = await use()
      const point = pointOf(input.position, input.screen)
      const abort = liveSignal(signal)
      abort.throwIfAborted()
      host.movePointer(point.x, point.y)
      await delay(POINTER_MOVE_SETTLE_MS, abort)
      assertPointInput(host, point)
      host.mouseButton('left', true)
      try {
        await delay(Math.round(input.durationSeconds * 1000), abort)
      } finally {
        host.mouseButton('left', false)
      }
    },

    async drag(input: DragInput, signal) {
      const host = await use()
      const start = pointOf(input.startPosition, input.startScreen)
      const end = pointOf(input.endPosition, input.endScreen)
      const abort = liveSignal(signal)
      abort.throwIfAborted()
      host.movePointer(start.x, start.y)
      await delay(POINTER_MOVE_SETTLE_MS, abort)
      assertPointInput(host, start)
      host.mouseButton('left', true)
      // Hold and move inside one protected block: an abort must still release the button.
      try {
        await delay(BUTTON_HOLD_MS, abort)
        for (let step = 1; step <= DRAG_STEPS; step += 1) {
          const t = step / DRAG_STEPS
          host.movePointer(
            Math.round(start.x + (end.x - start.x) * t),
            Math.round(start.y + (end.y - start.y) * t),
          )
          await delay(DRAG_STEP_MS, abort)
        }
      } finally {
        host.mouseButton('left', false)
      }
    },

    async openInBrowser(input: OpenInBrowserInput, signal) {
      signal?.throwIfAborted()
      ;(await use()).launch(input.url ?? 'https://')
    },

    async openInFinder(input: OpenInFinderInput, signal) {
      signal?.throwIfAborted()
      const host = await use()
      if (input.revealOnly) host.launch('explorer.exe', `/select,"${input.path}"`)
      else host.launch(input.path)
    },

    async copyImageToClipboard(input: CopyImageToClipboardInput, signal) {
      signal?.throwIfAborted()
      ;(await use()).copyImageFile(input.path)
    },
  }
}
