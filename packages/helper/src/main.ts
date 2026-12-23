/**
 * Floating ball window. The official dsh process owns the session; this process only draws and forwards one socket.
 */

import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, screen, shell } from 'electron'
import { readFile, stat } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { createConnection, type Socket } from 'node:net'
import { basename, isAbsolute } from 'node:path'
import { fileURLToPath } from 'node:url'
import { MAX_AVATAR_RESPONSE_BYTES, readAvatarChoice, type AvatarChoice } from './avatar.ts'
import { collectChromeWindowIds, type NativeHandleWindow } from './chrome-windows.ts'
import { AGENT_STRIP_WIDTH, FloatingPlacement, diagLog, initialWindowBounds } from './geometry.ts'
import { contextMenuTemplate } from './menu.ts'
import { attachOverlays, denyWindowPermissions } from './overlays.ts'
import { type MenuCatalog, type MenuSelection } from './model-menu.ts'
import { readWatchRemarkText, recentWatchRemark, type WatchRemark } from './watch-remark.ts'

const socketAddress = process.env.DSH_ORB_SOCKET ?? ''
const token = process.env.DSH_ORB_TOKEN ?? ''
const webPort = process.env.DSH_ORB_WEB_PORT ?? ''

/** Theme preference as stored by the official ui-theme settings section. */
type ThemeSource = 'light' | 'dark' | 'system'

interface Appearance {
  theme?: ThemeSource
  locale?: string
}

type BallPalette = 'default' | 'ocean' | 'sakura' | 'mint' | 'amber' | 'lavender'

interface BallStyle {
  palette: BallPalette
  panelOpacity: number
  fontScale: number
}

const BALL_PALETTES: readonly BallPalette[] = ['default', 'ocean', 'sakura', 'mint', 'amber', 'lavender']
const BALL_PANEL_OPACITY_RANGE = { min: 0.75, max: 1 } as const
const BALL_FONT_SCALE_RANGE = { min: 0.9, max: 1.2 } as const

interface ChromeState {
  overlay: MenuSelection
  background: MenuSelection
  millifractionEnabled: boolean
  /** Voice master switch, mirrored from the host so the menu tick survives a restart. */
  voiceEnabled: boolean
  /** Microphone listening switch, mirrored from the host's mic-state broadcasts. */
  micEnabled: boolean
  openMain: boolean
  catalog: MenuCatalog
  /** Newer published version the host found, or null when there is nothing to install. */
  update: string | null
}

/**
 * Until the host publishes chrome the menu must not tick a model the profile never
 * chose: the host resolves both tracks, including following the main window.
 */
const noSelection: MenuSelection = { provider: '', model: '' }

let chrome: ChromeState = {
  overlay: noSelection,
  background: noSelection,
  millifractionEnabled: false,
  voiceEnabled: false,
  micEnabled: true,
  openMain: false,
  catalog: { groups: [] },
  update: null,
}
let avatarToken = 0
// Raw preferences as stored; `theme` resolves through nativeTheme, an absent
// locale falls back to the system languages.
let appearance: Appearance = readAppearanceEnv()

process.title = 'dsh-orb-helper'

if (!socketAddress || !token) {
  console.error('dsh-orb helper: socket environment is missing')
  process.exit(1)
}

if (process.platform === 'darwin') app.setActivationPolicy?.('accessory')

let win: BrowserWindow | undefined
let tccWait: ((status: unknown) => void) | undefined
let overlays: {
  appearance(payload: { dark: boolean; locale: 'zh' | 'en' }): void
  deliver(message: unknown): boolean
  watchRemark(remark: WatchRemark): void
  hideRemark(): void
  chromeWindows(): readonly (NativeHandleWindow | undefined)[]
} | undefined
let placement: FloatingPlacement | undefined
let live: Socket | undefined
let quitting = false
let buffer = ''
/** Last bookmark payload, re-sent when the page reloads without a socket reconnect. */
let lastAgentItems: unknown[] = []
/**
 * The page reports its pin as it loads, which can happen before this process has the host
 * socket. Keep the last value and send it on connect so the host never keeps a stale pin.
 */
let lastPinned: boolean | undefined
/** Last mic-state from the host: replayed to a reloaded page like the pin. */
let lastMicState: boolean | undefined
/** Last ball appearance from the host: replayed to a reloaded page like the mic state. */
let lastBallStyle: BallStyle | undefined
/** Last watch-along line, with helper receipt time; replayed to a reloaded ball page for 15s. */
let lastWatchRemark: WatchRemark | undefined

const MAX_ATTACHMENT_COUNT = 9
const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024
/** Total decoded bytes per prompt. Keep in sync with attachments.js and host orb.ts. */
const MAX_ATTACHMENT_TOTAL_BYTES = 32 * 1024 * 1024
/** Host NDJSON line cap; a legal 32 MiB prompt is ~45 MB of JSON text. */
const HOST_MAX_FRAME_CHARS = 64 * 1024 * 1024
const MAX_PROMPT_CLIENT_ID = 80
const ATTACHMENT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.pdf': 'application/pdf',
  '.zip': 'application/zip',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
}
const IMAGE_ATTACHMENT_EXT = /\.(?:png|jpe?g|gif|webp|bmp)$/i

app.on('before-quit', () => {
  quitting = true
  live?.destroy()
})
app.on('window-all-closed', () => {
  app.quit()
})

void app.whenReady().then(async () => {
  if (process.platform === 'darwin') app.dock?.hide()
  win = openWindow()
  try {
    overlays = await attachOverlays({ ball: () => win, write })
  } catch (error) {
    console.error(`dsh-orb helper: overlays did not open: ${error instanceof Error ? error.message : String(error)}`)
  }
  placement = new FloatingPlacement(win, (point) => {
    const display = screen.getDisplayNearestPoint({ x: Math.round(point.x), y: Math.round(point.y) })
    return { bounds: display.bounds, workArea: display.workArea }
  }, () => screen.getAllDisplays().map((display) => display.bounds))
  win.webContents.on('did-finish-load', () => {
    // A reloaded renderer always starts unpinned. Clear the cached pin before a socket
    // reconnect can replay the previous page's value; otherwise the host keeps listening
    // for commands on a collapsed ball and never returns to wake mode.
    lastPinned = false
    write({ type: 'pinned', pinned: false })
    if (win && !win.isVisible()) win.showInactive()
    // The page may have loaded after the last appearance or bookmark change.
    pushAppearance()
    if (win && !win.isDestroyed()) {
      // A fresh page holds none of the expansion or strip classes while this window keeps
      // the width the strip reserved: re-apply the geometry before the chips come back,
      // or the panel would sit over them until the next expand.
      applyStrip(lastAgentItems.length > 0)
      if (lastAgentItems.length > 0) win.webContents.send('orb:agents', lastAgentItems)
      if (lastMicState !== undefined) win.webContents.send('orb:mic-state', lastMicState)
      if (lastBallStyle !== undefined) win.webContents.send('orb:ball-style', lastBallStyle)
      const freshRemark = recentWatchRemark(lastWatchRemark, Date.now())
      if (freshRemark !== undefined) {
        win.webContents.send('orb:watch-remark', freshRemark)
        overlays?.watchRemark(freshRemark)
      }
    }
  })
  // OS scheme flips ride through while the theme preference is `system`.
  nativeTheme.on('updated', () => { pushAppearance() })
  applyAppearance()
  await win.loadFile(fileURLToPath(new URL('../assets/floating.html', import.meta.url)))
  connect(0)
})

ipcMain.handle('orb:expand', (event, expanded) => {
  if (!fromBall(event) || !placement || typeof expanded !== 'boolean') {
    return { expanded: false, horizontal: 'left', vertical: 'up', docked: undefined, strip: 0 }
  }
  const state = placement.setExpanded(expanded)
  // The panel's transcript carries live lines itself; do not leave the bubble floating over it.
  if (expanded) overlays?.hideRemark()
  return state
})

/**
 * 展开前的预告：只算方向，不动窗口。渲染端先用它把球贴到「窗口将要生长的那条边」，
 * 再改尺寸——否则中间那一帧球会画在新窗口的左上角（用户报的「闪到面板左上角」）。
 */
ipcMain.handle('orb:expand-preview', (event) => {
  if (!fromBall(event) || !placement) {
    return { expanded: false, horizontal: 'left', vertical: 'up', docked: undefined, strip: 0 }
  }
  return placement.previewExpand()
})

/**
 * The page's own geometry sync. Chips are rendered from the page's list while the reserved
 * strip width lives here, so a state message missed across a page load would leave the
 * panel over them. Re-applying the reservation from this side heals that in one round trip.
 */
ipcMain.handle('orb:sync-strip', (event) => {
  if (!fromBall(event) || !placement) {
    return { expanded: false, horizontal: 'left', vertical: 'up', docked: undefined, strip: 0 }
  }
  return placement.setStrip(lastAgentItems.length > 0 ? AGENT_STRIP_WIDTH : 0)
})

// Drag: the renderer only signals. Every position comes from the OS cursor, which
// shares the DIP space the window bounds use, so no renderer-side coordinate can go stale.
ipcMain.on('orb:drag-press', (event) => {
  if (!fromBall(event) || !placement) return
  placement.press(cursorPoint())
})

ipcMain.on('orb:drag-begin', (event) => {
  if (!fromBall(event) || !placement) return
  placement.beginDrag()
})

ipcMain.on('orb:drag-move', (event, canDock) => {
  if (!fromBall(event) || !placement) return
  placement.dragTo(cursorPoint(), canDock !== false)
})

ipcMain.handle('orb:drag-end', async (event, canDock) => {
  if (!fromBall(event) || !placement) return { docked: undefined }
  const cursor = cursorPoint()
  const result = await placement.endDrag(cursor, canDock !== false)
  logDockDiagnostics(cursor, result)
  return result
})

function cursorPoint(): { x: number; y: number } {
  const point = screen.getCursorScreenPoint()
  return { x: point.x, y: point.y }
}

ipcMain.handle('orb:unsnap', async (event) => {
  if (!fromBall(event) || !placement) return { docked: undefined }
  return placement.unsnap()
})

/**
 * 光标是否还在球窗口里。改窗口尺寸时 DOM 的 pointerleave 偶尔会误报，
 * 用它兜底：OS 光标位置才是权威，否则收起/展开会来回抖。
 */
ipcMain.handle('orb:cursor-inside', (event) => {
  if (!fromBall(event) || !win || win.isDestroyed()) return false
  const point = screen.getCursorScreenPoint()
  const bounds = win.getBounds()
  const inside = point.x >= bounds.x && point.x < bounds.x + bounds.width
    && point.y >= bounds.y && point.y < bounds.y + bounds.height
  const display = screen.getDisplayNearestPoint(point)
  // 项目自带的 electron.d.ts 没声明这两个（运行时存在），诊断用，窄化断言即可。
  const content = (win as unknown as { getContentBounds(): { x: number; y: number; width: number; height: number } }).getContentBounds()
  const position = (win as unknown as { getPosition(): [number, number] }).getPosition()
  diagLog(`cursor-inside=${inside} cursor=${point.x},${point.y} window=${bounds.x},${bounds.y} ${bounds.width}x${bounds.height}`
    + ` content=${content.x},${content.y} ${content.width}x${content.height} pos=${position[0]},${position[1]}`
    + ` scale=${display.scaleFactor} display=${display.bounds.x},${display.bounds.y} ${display.bounds.width}x${display.bounds.height}`
    + ` work=${display.workArea.x},${display.workArea.y} ${display.workArea.width}x${display.workArea.height} visible=${win.isVisible()}`)
  return inside
})

/** 渲染端取证：原样写进几何日志。 */
ipcMain.on('orb:diag', (event, text) => {
  if (!fromBall(event) || typeof text !== 'string') return
  diagLog(text.slice(0, 300))
})

ipcMain.on('orb:prompt', (event, message) => {
  if (!fromBall(event)) return
  forwardPrompt(message)
})

ipcMain.on('orb:set-mic', (event, enabled) => {
  if (!fromBall(event)) return
  const next = enabled === true
  chrome.micEnabled = next
  write({ type: 'set-mic', enabled: next })
})

interface OutgoingPrompt {
  type: 'prompt'
  text: string
  clientId?: string
  attachments?: Array<Record<string, unknown>>
}
type OutgoingPromptCheck =
  | { readonly ok: true; readonly prompt: OutgoingPrompt }
  | { readonly ok: false; readonly error: string; readonly clientId?: string }

function validPromptClientId(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_PROMPT_CLIENT_ID ? value : undefined
}

/**
 * One trust-boundary check for every prompt the page sends (typed/attachment prompts and the
 * legacy string form). Rejections carry a valid clientId so the page can restore its draft.
 */
function checkOutgoingPrompt(message: unknown): OutgoingPromptCheck {
  if (typeof message === 'string') return { ok: true, prompt: { type: 'prompt', text: message } }
  if (message === null || typeof message !== 'object') return { ok: false, error: '消息格式不正确。' }
  const record = message as { type?: unknown; text?: unknown; clientId?: unknown; attachments?: unknown }
  const clientId = validPromptClientId(record.clientId)
  const meta = clientId === undefined ? {} : { clientId }
  if (record.type !== 'prompt' || typeof record.text !== 'string') return { ok: false, error: '消息格式不正确。', ...meta }
  if (record.clientId !== undefined && clientId === undefined) return { ok: false, error: '消息标识不合法。' }
  const refuse = (why: string, prefix = ''): OutgoingPromptCheck => ({ ok: false, error: `${prefix}${why}`, ...meta })
  const rows: Array<Record<string, unknown>> = []
  const raw = record.attachments
  if (raw !== undefined && raw !== null) {
    if (!Array.isArray(raw)) return refuse('附件格式不正确。', '附件未发送：')
    if (raw.length > MAX_ATTACHMENT_COUNT) return refuse(`一次最多带 ${MAX_ATTACHMENT_COUNT} 个附件。`, '附件未发送：')
    let total = 0
    for (const [index, item] of raw.entries()) {
      const label = `第 ${index + 1} 个附件`
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return refuse(`${label}格式不正确。`, '附件未发送：')
      const entry = item as { kind?: unknown; name?: unknown; mediaType?: unknown; dataBase64?: unknown }
      if (entry.kind !== 'image' && entry.kind !== 'file') return refuse(`${label}的类型不受支持。`, '附件未发送：')
      const name = typeof entry.name === 'string' ? entry.name.trim() : ''
      if (name === '') return refuse(`${label}缺少文件名。`, '附件未发送：')
      if (name.length > 200) return refuse(`${label}的文件名太长（最多 200 字）。`, '附件未发送：')
      if (typeof entry.dataBase64 !== 'string' || entry.dataBase64.trim() === '') return refuse(`${label}（${name}）是空的。`, '附件未发送：')
      const base64 = entry.dataBase64.replace(/\s+/g, '')
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64) || base64.length % 4 === 1) {
        return refuse(`${label}（${name}）不是有效的 base64 数据。`, '附件未发送：')
      }
      const bytes = decodedBase64Bytes(base64)
      if (bytes <= 0) return refuse(`${label}（${name}）是空的。`, '附件未发送：')
      if (bytes > MAX_ATTACHMENT_BYTES) return refuse(`${label}（${name}）超过 24.0 MB。`, '附件未发送：')
      total += bytes
      if (total > MAX_ATTACHMENT_TOTAL_BYTES) return refuse('附件加起来超过 32.0 MB。', '附件未发送：')
      const row: Record<string, unknown> = { kind: entry.kind, name, dataBase64: base64 }
      if (entry.mediaType !== undefined && entry.mediaType !== null) {
        if (typeof entry.mediaType !== 'string') return refuse(`${label}格式不正确。`, '附件未发送：')
        const mediaType = entry.mediaType.trim()
        if (mediaType.length > 120) return refuse(`${label}格式不正确。`, '附件未发送：')
        if (mediaType !== '') row.mediaType = mediaType
      }
      rows.push(row)
    }
  }
  const prompt: OutgoingPrompt = {
    type: 'prompt', text: record.text, ...meta, ...(rows.length > 0 ? { attachments: rows } : {}),
  }
  return { ok: true, prompt }
}

function rejectPrompt(clientId: string | undefined, message: string): void {
  if (!win || win.isDestroyed()) return
  if (clientId !== undefined) win.webContents.send('orb:prompt-ack', { clientId, ok: false, message })
  else win.webContents.send('orb:status', message)
}

/** Validate locally, enforce the host's frame budget, then send through the one write path. */
function forwardPrompt(message: unknown): void {
  const checked = checkOutgoingPrompt(message)
  if (!checked.ok) {
    rejectPrompt(checked.clientId, checked.error)
    return
  }
  let chars = 0
  try {
    chars = JSON.stringify(checked.prompt).length
  } catch {
    rejectPrompt(checked.prompt.clientId, '消息格式不正确。')
    return
  }
  if (chars >= HOST_MAX_FRAME_CHARS) {
    rejectPrompt(checked.prompt.clientId, '附件或消息过大，未发送（附件总量上限 32MB）。')
    return
  }
  if (!write(checked.prompt)) rejectPrompt(checked.prompt.clientId, '桌面连接不可用，消息未发送。')
}

function decodedBase64Bytes(value: string): number {
  const data = value.startsWith('data:') ? value.slice(value.indexOf(',') + 1) : value
  const compact = data.replace(/\s+/g, '')
  if (compact === '') return 0
  const padding = compact.endsWith('==') ? 2 : compact.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((compact.length * 3) / 4) - padding)
}

function mimeForAttachment(name: string): string {
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.')).toLowerCase() : ''
  return ATTACHMENT_MIME[ext] ?? 'application/octet-stream'
}

function attachmentKindFor(name: string, mediaType: string): 'image' | 'file' {
  return mediaType.startsWith('image/') || IMAGE_ATTACHMENT_EXT.test(name) ? 'image' : 'file'
}

interface ReadAttachmentOk {
  ok: true
  attachment: { name: string; kind: 'image' | 'file'; mediaType: string; dataBase64: string; bytes: number }
}
interface ReadAttachmentError {
  ok: false
  name: string
  reason: 'missing' | 'not-file' | 'empty' | 'too-large' | 'read-failed'
}

async function readAttachmentPath(filePath: string): Promise<ReadAttachmentOk | ReadAttachmentError> {
  const name = basename(filePath) || filePath
  try {
    const info = await stat(filePath)
    if (!info.isFile()) return { ok: false, name, reason: 'not-file' }
    if (info.size <= 0) return { ok: false, name, reason: 'empty' }
    if (info.size > MAX_ATTACHMENT_BYTES) return { ok: false, name, reason: 'too-large' }
    const buffer = await readFile(filePath)
    if (buffer.byteLength <= 0) return { ok: false, name, reason: 'empty' }
    if (buffer.byteLength > MAX_ATTACHMENT_BYTES) return { ok: false, name, reason: 'too-large' }
    const mediaType = mimeForAttachment(name)
    return {
      ok: true,
      attachment: {
        name,
        kind: attachmentKindFor(name, mediaType),
        mediaType,
        dataBase64: buffer.toString('base64'),
        bytes: buffer.byteLength,
      },
    }
  } catch (error) {
    const code = (error as { code?: unknown })?.code
    return { ok: false, name, reason: code === 'ENOENT' ? 'missing' : 'read-failed' }
  }
}

/** Turn one pasted line back into a filesystem path; null when it is not local. */
function localPathFromText(value: string): string | null {
  let text = value.trim()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) text = text.slice(1, -1).trim()
  }
  if (text === '' || text.length > 4096) return null
  if (/^file:\/\//i.test(text)) {
    try {
      return fileURLToPath(text)
    } catch {
      return null
    }
  }
  if (process.platform === 'win32') return /^[A-Za-z]:[\\/]/.test(text) || text.startsWith('\\\\') ? text : null
  return isAbsolute(text) ? text : null
}

ipcMain.handle('orb:pick-attachments', async (event) => {
  if (!fromBall(event) || !win) return { attachments: [], errors: [] }
  const zh = menuZh()
  const picked = await dialog.showOpenDialog(win, {
    title: zh ? '添加图片或文件' : 'Add images or files',
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: zh ? '图片' : 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'] },
      { name: zh ? '所有文件' : 'All files', extensions: ['*'] },
    ],
  })
  if (picked.canceled || !Array.isArray(picked.filePaths) || picked.filePaths.length === 0) {
    return { attachments: [], errors: [] }
  }
  const attachments: unknown[] = []
  const errors: Array<{ name: string; reason: string }> = []
  for (const filePath of picked.filePaths.slice(0, MAX_ATTACHMENT_COUNT)) {
    const result = await readAttachmentPath(filePath)
    if (result.ok) attachments.push(result.attachment)
    else errors.push({ name: result.name, reason: result.reason })
  }
  if (picked.filePaths.length > MAX_ATTACHMENT_COUNT) errors.push({ name: '', reason: 'too-many' })
  return { attachments, errors }
})

ipcMain.handle('orb:read-local-paths', async (event, rawPaths) => {
  if (!fromBall(event)) return { attachments: [], errors: [], unresolved: [] }
  const list = Array.isArray(rawPaths)
    ? rawPaths.filter((item): item is string => typeof item === 'string').slice(0, MAX_ATTACHMENT_COUNT)
    : []
  const attachments: unknown[] = []
  const errors: Array<{ name: string; reason: string }> = []
  const unresolved: string[] = []
  for (const raw of list) {
    const filePath = localPathFromText(raw)
    if (filePath === null) {
      unresolved.push(raw)
      continue
    }
    const result = await readAttachmentPath(filePath)
    if (result.ok) {
      attachments.push(result.attachment)
      continue
    }
    if (result.reason === 'missing' || result.reason === 'not-file') unresolved.push(raw)
    else errors.push({ name: result.name, reason: result.reason })
  }
  return { attachments, errors, unresolved }
})

ipcMain.on('orb:question-answer', (event, payload) => {
  if (!fromBall(event)) return
  if (typeof payload !== 'object' || payload === null) return
  const record = payload as { id?: unknown; answers?: unknown }
  write({ type: 'question-answer', id: record.id, answers: record.answers })
})

ipcMain.on('orb:question-cancel', (event, id) => {
  if (!fromBall(event)) return
  write({ type: 'question-cancel', id })
})

ipcMain.on('orb:history', (event) => {
  if (!fromBall(event)) return
  write({ type: 'history' })
})

ipcMain.on('orb:open', (event, sessionId) => {
  if (!fromBall(event)) return
  if (typeof sessionId === 'string') write({ type: 'open', sessionId })
})

ipcMain.on('orb:agent-open', (event, sessionId) => {
  if (!fromBall(event)) return
  if (typeof sessionId === 'string') write({ type: 'agent-open', sessionId })
})

ipcMain.on('orb:agent-dismiss', (event, sessionId) => {
  if (!fromBall(event)) return
  if (typeof sessionId === 'string') write({ type: 'agent-dismiss', sessionId })
})

ipcMain.on('orb:new', (event) => {
  if (!fromBall(event)) return
  write({ type: 'new' })
})

ipcMain.on('orb:permission', (event, preset) => {
  if (!fromBall(event)) return
  if (typeof preset === 'string') write({ type: 'permission', preset })
})

ipcMain.on('orb:stop', (event) => {
  if (!fromBall(event)) return
  write({ type: 'stop' })
})

ipcMain.on('orb:pinned', (event, pinned) => {
  if (!fromBall(event)) return
  lastPinned = pinned === true
  write({ type: 'pinned', pinned: lastPinned })
})

ipcMain.on('orb:activity', (event) => {
  if (!fromBall(event)) return
  write({ type: 'activity' })
})

// Renderer clipboard APIs need a focused document; the ball rests unfocused,
// so writes go through the main process, which has no such gate.
ipcMain.on('orb:copy', (event, text) => {
  if (!fromBall(event)) return
  if (typeof text !== 'string' || text.length > 1_000_000) return
  clipboard.writeText(text)
})

ipcMain.handle('orb:menu', async (event) => {
  if (!fromBall(event) || !win) return
  write({ type: 'menu' })
  await showMenu(win)
})

ipcMain.on('orb:open-external', (event, url) => {
  if (!fromBall(event)) return
  if (typeof url !== 'string' || !/^https?:\/\//i.test(url) || url.length > 4000) return
  void shell.openExternal(url)
})

ipcMain.handle('orb:tcc-status', (event) => {
  if (!fromBall(event)) return tccUnavailable()
  return askTcc({ type: 'tcc' })
})

ipcMain.handle('orb:tcc-open', (event, right) => {
  if (!fromBall(event)) return tccUnavailable()
  if (right !== 'screen' && right !== 'accessibility') return tccUnavailable()
  return askTcc({ type: 'tcc-open', right })
})

function openWindow(): BrowserWindow {
  const bounds = initialWindowBounds(screen.getPrimaryDisplay().workArea)
  const created = new BrowserWindow({
    title: 'dsh-orb',
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    frame: false,
    transparent: true,
    alwaysOnTop: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    focusable: true,
    show: false,
    backgroundColor: '#00000000',
    roundedCorners: false,
    // The default thick frame is a resize border. On a scaled display its DIP
    // inset does not match the bounds we set, so the ball stops short of the edge.
    ...process.platform === 'win32' ? { thickFrame: false } : {},
    ...process.platform === 'darwin' ? { type: 'panel' } : {},
    webPreferences: {
      preload: fileURLToPath(new URL('../preload.cjs', import.meta.url)),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  // The ball rests captureable; overlays.ts syncCloak lifts it out of captures
  // for the duration of each Computer Use capture or HID interval.
  denyWindowPermissions(created)
  created.setAlwaysOnTop(true, 'screen-saver')
  if (process.platform === 'darwin') {
    created.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true })
  }
  created.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  created.webContents.on('context-menu', (event, params) => {
    // Editable text and an active selection get the native menu (Copy/Paste);
    // bare right-click still opens the ball's own menu.
    if (params?.isEditable || params?.hasSelection) return
    event.preventDefault()
    write({ type: 'menu' })
    setTimeout(() => { void showMenu(created) }, 30)
  })
  created.webContents.on('will-navigate', (event) => {
    event.preventDefault()
  })
  created.on('closed', () => {
    if (!quitting) app.quit()
  })
  created.once('ready-to-show', () => {
    created.showInactive()
    const shown = created.getBounds()
    console.error(`dsh-orb helper: ball ${shown.x},${shown.y} ${shown.width}x${shown.height}`)
  })
  return created
}

function connect(attempt: number): void {
  if (quitting) return
  const colon = socketAddress.lastIndexOf(':')
  const host = socketAddress.slice(0, colon)
  const port = Number(socketAddress.slice(colon + 1))
  const socket = createConnection({ host, port })
  socket.setEncoding('utf8')
  let opened = false
  socket.on('connect', () => {
    opened = true
    live = socket
    buffer = ''
    socket.write(`${JSON.stringify({ type: 'hello', token, pid: process.pid })}\n`)
    // The page may have reported its pin before this socket existed.
    if (lastPinned !== undefined) write({ type: 'pinned', pinned: lastPinned })
    // The host's observation walk must skip the ball itself, or a click on the ball makes
    // it the window the agent believes the user is working in.
    const ids = chromeWindowIds()
    if (ids.length > 0) write({ type: 'chrome-windows', ids })
  })
  socket.on('data', (chunk: string) => {
    buffer += chunk
    const parts = buffer.split('\n')
    buffer = parts.pop() ?? ''
    for (const part of parts) {
      if (!part.trim()) continue
      let message: unknown
      try {
        message = JSON.parse(part)
      } catch {
        continue
      }
      deliver(message)
    }
  })
  socket.on('error', () => {
    // close follows and decides whether to retry.
  })
  socket.on('close', () => {
    if (live === socket) live = undefined
    if (quitting) return
    if (opened) {
      app.quit()
      return
    }
    if (attempt >= 30) {
      console.error('dsh-orb helper: host socket did not open')
      app.exit(1)
      return
    }
    setTimeout(() => connect(attempt + 1), 300)
  })
}

function deliver(message: unknown): void {
  if (overlays?.deliver(message)) return
  if (typeof message !== 'object' || message === null || !win) return
  const record = message as { type?: unknown }
  if (record.type === 'session') {
    win.webContents.send('orb:session', (record as { sessionId?: unknown }).sessionId)
    return
  }
  if (record.type === 'block') {
    win.webContents.send('orb:block', message)
    return
  }
  if (record.type === 'block-drop') {
    win.webContents.send('orb:block-drop', (record as { key?: unknown }).key)
    return
  }
  if (record.type === 'turn') {
    win.webContents.send('orb:turn', message)
    return
  }
  if (record.type === 'status') {
    win.webContents.send('orb:status', (record as { text?: unknown }).text)
    return
  }
  if (record.type === 'prompt-ack') {
    const ack = record as { clientId?: unknown; ok?: unknown; message?: unknown }
    if (typeof ack.clientId === 'string' && ack.clientId !== '') {
      win.webContents.send('orb:prompt-ack', {
        clientId: ack.clientId,
        ok: ack.ok === true,
        ...(ack.ok === true ? {} : { message: typeof ack.message === 'string' ? ack.message : '' }),
      })
    }
    return
  }
  if (record.type === 'update') {
    const text = updateStatusText(record as { state?: unknown; version?: unknown; reason?: unknown }, menuZh())
    if (text !== '') win.webContents.send('orb:status', text)
    return
  }
  if (record.type === 'question') {
    win.webContents.send('orb:question', message)
    return
  }
  if (record.type === 'question-clear') {
    win.webContents.send('orb:question-clear', (record as { id?: unknown }).id)
    return
  }
  if (record.type === 'question-error') {
    win.webContents.send('orb:question-error', message)
    return
  }
  if (record.type === 'permission') {
    win.webContents.send('orb:permission', (record as { preset?: unknown }).preset)
    return
  }
  if (record.type === 'history') {
    win.webContents.send('orb:history', (record as { items?: unknown }).items)
    return
  }
  if (record.type === 'agents') {
    const items = (record as { items?: unknown }).items
    lastAgentItems = Array.isArray(items) ? items : []
    win.webContents.send('orb:agents', lastAgentItems)
    applyStrip(lastAgentItems.length > 0)
    return
  }
  if (record.type === 'reset') {
    win.webContents.send('orb:reset')
    return
  }
  if (record.type === 'pin') {
    win.webContents.send('orb:pin')
    return
  }
  if (record.type === 'unpin') {
    win.webContents.send('orb:unpin')
    return
  }
  if (record.type === 'voice-hold') {
    win.webContents.send('orb:voice-hold', (record as { hold?: unknown }).hold === true)
    return
  }
  if (record.type === 'voice-mode') {
    const mode = (record as { mode?: unknown }).mode
    if (mode === 'off' || mode === 'wake' || mode === 'command' || mode === 'interject') {
      win.webContents.send('orb:voice-mode', mode)
    }
    return
  }
  if (record.type === 'voice-level' && typeof (record as { value?: unknown }).value === 'number') {
    win.webContents.send('orb:voice-level', (record as { value: number }).value)
    return
  }
  if (record.type === 'voice-speech') {
    win.webContents.send('orb:voice-speech', (record as { open?: unknown }).open === true)
    return
  }
  if (record.type === 'voice-prompt' && typeof (record as { text?: unknown }).text === 'string') {
    win.webContents.send('orb:voice-prompt', (record as { text: string }).text)
    return
  }
  if (record.type === 'mic-state') {
    const enabled = (record as { enabled?: unknown }).enabled
    if (typeof enabled === 'boolean') {
      chrome.micEnabled = enabled
      lastMicState = enabled
      win.webContents.send('orb:mic-state', enabled)
    }
    return
  }
  if (record.type === 'ball-style') {
    const style = readBallStyle((record as { style?: unknown }).style)
    if (style === undefined) return
    lastBallStyle = style
    win.webContents.send('orb:ball-style', style)
    return
  }
  if (record.type === 'watch-remark') {
    const text = readWatchRemarkText((record as { text?: unknown }).text)
    if (text === undefined) return
    const remark: WatchRemark = { text, at: Date.now() }
    lastWatchRemark = remark
    win.webContents.send('orb:watch-remark', remark)
    overlays?.watchRemark(remark)
    return
  }
  if (record.type === 'chrome') {
    chrome = readChrome(record)
    return
  }
  if (record.type === 'appearance') {
    const next = readAppearanceMessage(message)
    if (next.theme !== undefined) appearance.theme = next.theme
    if (next.locale !== undefined) appearance.locale = next.locale
    applyAppearance()
    return
  }
  if (record.type === 'avatar') {
    void loadAvatar(readAvatarChoice(record as Record<string, unknown>))
    return
  }
  if (record.type === 'tcc') {
    const wait = tccWait
    tccWait = undefined
    wait?.((record as { status?: unknown }).status)
  }
}

/** Ball plus overlays: the windows the host must skip when it picks an observation window. */
function chromeWindowIds(): number[] {
  return collectChromeWindowIds([win, ...(overlays?.chromeWindows() ?? [])], process.platform)
}

/**
 * The bookmark strip lives beside the panel inside one transparent window, so
 * the window widens while bookmarks exist and shrinks back when they clear.
 * The renderer learns the applied geometry through `orb:expand-state`.
 */
function applyStrip(present: boolean): void {
  if (!placement) return
  const state = placement.setStrip(present ? AGENT_STRIP_WIDTH : 0)
  if (win && !win.isDestroyed()) win.webContents.send('orb:expand-state', state)
}

function fromBall(event: unknown): boolean {
  if (!win || win.isDestroyed()) return false
  return (event as { sender?: BrowserWindow['webContents'] }).sender === win.webContents
}

function tccUnavailable(): { applicable: false; appName: string; screen: 'granted'; accessibility: 'granted' } {
  return { applicable: false, appName: '', screen: 'granted', accessibility: 'granted' }
}

function askTcc(message: unknown): Promise<unknown> {
  const previous = tccWait
  tccWait = undefined
  previous?.(tccUnavailable())
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (tccWait !== finish) return
      tccWait = undefined
      resolve(tccUnavailable())
    }, 3000)
    const finish = (status: unknown) => {
      clearTimeout(timer)
      resolve(status ?? tccUnavailable())
    }
    tccWait = finish
    write(message)
  })
}

function write(message: unknown): boolean {
  const socket = live
  if (!socket || socket.destroyed || !socket.writable) return false
  let line: string
  try {
    const json = JSON.stringify(message)
    if (typeof json !== 'string') return false
    line = `${json}\n`
  } catch (error) {
    console.error(`dsh-orb helper: could not serialise frame: ${error instanceof Error ? error.message : String(error)}`)
    return false
  }
  try {
    socket.write(line, (error?: Error | null) => {
      if (!error) return
      console.error(`dsh-orb helper: socket write failed: ${error.message}`)
      if (live === socket) live = undefined
      socket.destroy()
    })
    return true
  } catch (error) {
    console.error(`dsh-orb helper: socket write threw: ${error instanceof Error ? error.message : String(error)}`)
    if (live === socket) live = undefined
    socket.destroy()
    return false
  }
}

/**
 * Docking diagnostics, off unless `DSH_ORB_DOCK_DEBUG` is set. One stderr line per
 * drag release: the cursor the drag ended on, the window bounds the OS applied,
 * every display with its scaleFactor, and the decision. A machine that will not
 * dock reports here, which is the only way to diagnose a display/DPI layout we
 * cannot reproduce.
 */
function logDockDiagnostics(cursor: { x: number; y: number }, result: { docked?: 'left' | 'right' }): void {
  if (process.env.DSH_ORB_DOCK_DEBUG !== '1') return
  if (!win || win.isDestroyed()) return
  const displays = screen.getAllDisplays().map((display) => ({
    bounds: display.bounds,
    workArea: display.workArea,
    scaleFactor: display.scaleFactor,
  }))
  console.error(`[orb-dock] ${JSON.stringify({
    electron: process.versions.electron,
    cursor,
    window: win.getBounds(),
    displays,
    docked: result.docked ?? null,
  })}`)
}

function zhLocale(): boolean {
  const locale = app.getLocale?.() ?? process.env.LANG ?? ''
  return locale.toLowerCase().startsWith('zh')
}

/** Appearance seed from the host: the preferences as of helper launch. */
function readAppearanceEnv(): Appearance {
  const raw = process.env.DSH_ORB_APPEARANCE
  if (typeof raw !== 'string' || raw.length > 200) return {}
  try {
    return readAppearanceMessage(JSON.parse(raw))
  } catch {
    return {}
  }
}

function themeSourceOr(value: unknown, fallback: ThemeSource | undefined): ThemeSource | undefined {
  return value === 'light' || value === 'dark' || value === 'system' ? value : fallback
}

/** Clamp a numeric style knob; anything non-finite falls back to the neutral default. */
function readBallNumber(value: unknown, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 1
  return Math.min(max, Math.max(min, value))
}

/** Accept only a well-formed ball style; unknown palettes fall back to default. */
function readBallStyle(value: unknown): BallStyle | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as { palette?: unknown; panelOpacity?: unknown; fontScale?: unknown }
  const palette = typeof record.palette === 'string' && (BALL_PALETTES as readonly string[]).includes(record.palette)
    ? record.palette as BallPalette
    : 'default'
  return {
    palette,
    panelOpacity: readBallNumber(record.panelOpacity, BALL_PANEL_OPACITY_RANGE.min, BALL_PANEL_OPACITY_RANGE.max),
    fontScale: readBallNumber(record.fontScale, BALL_FONT_SCALE_RANGE.min, BALL_FONT_SCALE_RANGE.max),
  }
}

/** Accept only well-formed preference fields; anything else keeps the current value. */
function readAppearanceMessage(value: unknown): Appearance {
  if (typeof value !== 'object' || value === null) return {}
  const record = value as { theme?: unknown; locale?: unknown }
  const theme = themeSourceOr(record.theme, undefined)
  return {
    ...(theme === undefined ? {} : { theme }),
    ...(typeof record.locale === 'string' && record.locale.length > 0 && record.locale.length <= 35
      ? { locale: record.locale }
      : {}),
  }
}

/**
 * The UI language the ball mirrors: an explicit Host locale that names one of
 * the shipped languages wins, otherwise follow the system like the web client
 * falls back to its browser detection.
 */
function uiLanguage(): 'zh' | 'en' {
  const preference = typeof appearance.locale === 'string' ? appearance.locale.toLowerCase() : ''
  if (preference.startsWith('zh')) return 'zh'
  if (preference.startsWith('en')) return 'en'
  return zhLocale() ? 'zh' : 'en'
}

/** Menu and dialog copy follow the mirrored language, not the raw system locale. */
function menuZh(): boolean {
  return uiLanguage() === 'zh'
}

/** Point the helper's theme at the stored preference and push the resolved state. */
function applyAppearance(): void {
  nativeTheme.themeSource = appearance.theme ?? 'system'
  pushAppearance()
}

function pushAppearance(): void {
  const payload = { dark: nativeTheme.shouldUseDarkColors, locale: uiLanguage() }
  if (win && !win.isDestroyed()) win.webContents.send('orb:appearance', payload)
  overlays?.appearance(payload)
}

function readChrome(value: unknown): ChromeState {
  const record = value as {
    overlay?: MenuSelection
    background?: MenuSelection
    millifractionEnabled?: unknown
    voiceEnabled?: unknown
    micEnabled?: unknown
    openMain?: unknown
    update?: unknown
    catalog?: MenuCatalog
  }
  return {
    overlay: selectionOr(record.overlay, chrome.overlay),
    background: selectionOr(record.background, chrome.background),
    millifractionEnabled: record.millifractionEnabled === true,
    voiceEnabled: record.voiceEnabled === true,
    micEnabled: typeof record.micEnabled === 'boolean' ? record.micEnabled : chrome.micEnabled,
    openMain: record.openMain === true,
    update: typeof record.update === 'string' && record.update !== '' ? record.update : null,
    catalog: record.catalog ?? { groups: [] },
  }
}

function selectionOr(value: MenuSelection | undefined, fallback: MenuSelection): MenuSelection {
  if (!value || typeof value.provider !== 'string' || typeof value.model !== 'string') return fallback
  return value
}

async function showMenu(window: BrowserWindow): Promise<void> {
  const template = contextMenuTemplate(chrome, menuZh(), {
    openMain: () => { write({ type: 'open-main' }) },
    openSettings: () => { write({ type: 'open-settings' }) },
    setOverlay: (selection) => { write({ type: 'set-overlay', selection }) },
    setBackground: (selection) => { write({ type: 'set-background', selection }) },
    setMillifraction: (enabled) => { void confirmMillifraction(window, enabled) },
    setMic: (enabled) => {
      chrome.micEnabled = enabled
      write({ type: 'set-mic', enabled })
    },
    setVoice: (enabled) => { write({ type: 'set-voice', enabled }) },
    update: () => { write({ type: 'update' }) },
    disable: () => { write({ type: 'disable' }) },
  })
  Menu.buildFromTemplate(template).popup({ window })
}

/** One line for the ball's status area: the update runs in the host, the ball only narrates it. */
function updateStatusText(message: { state?: unknown; version?: unknown; reason?: unknown }, zh: boolean): string {
  const version = typeof message.version === 'string' ? message.version : ''
  if (message.state === 'available') {
    return zh ? `发现新版本 ${version}，右键球可更新` : `Version ${version} is available — right-click the ball to update`
  }
  if (message.state === 'starting') {
    return zh ? `正在更新到 ${version}…` : `Updating to ${version}…`
  }
  if (message.state === 'done') {
    return zh ? `已更新到 ${version}，重启 DeepSeek Harness 后生效` : `Updated to ${version} — restart DeepSeek Harness to apply it`
  }
  if (message.state === 'deferred') {
    return zh ? `${version} 将在退出 DeepSeek Harness 后自动安装，请退出后再重新打开` : `${version} installs once DeepSeek Harness quits — quit it, then reopen it`
  }
  if (message.state === 'failed') {
    return zh ? `更新失败：${updateFailureText(message.reason, true)}` : `Update failed: ${updateFailureText(message.reason, false)}`
  }
  return ''
}

function updateFailureText(reason: unknown, zh: boolean): string {
  if (reason === 'build-blocked') {
    return zh ? '安装脚本未获授权，请在设置页允许后重试' : 'install scripts need approval — allow them in settings and retry'
  }
  if (reason === 'incompatible-version') {
    return zh ? '当前 Harness 版本与新版不兼容' : 'the new version is incompatible with this Harness build'
  }
  if (reason === 'already-installed') {
    return zh
      ? '当前 Harness 不允许覆盖已安装的插件，请在插件页移除后再安装新版本'
      : 'this Harness build refuses to install over a plugin that is already installed — remove it on the Plugins page, then install the new version'
  }
  if (typeof reason === 'string' && reason !== '') return reason
  return zh ? '未知错误' : 'unknown error'
}

async function confirmMillifraction(window: BrowserWindow, enabled: boolean): Promise<void> {
  if (enabled === chrome.millifractionEnabled) return
  const zh = menuZh()
  const { response } = await dialog.showMessageBox(window, {
    type: 'question',
    message: zh ? '新编码只在新对话中生效。' : 'The new encoding takes effect in a new conversation.',
    detail: zh
      ? '当前对话不变，仍可从历史记录打开。取消不写入、不新建。'
      : 'The current conversation stays unchanged and remains in History. Cancel leaves the default and this chat as they are.',
    buttons: zh ? ['取消', '新建对话'] : ['Cancel', 'Create new conversation'],
    defaultId: 1,
    cancelId: 0,
    noLink: true,
  })
  if (response !== 1) return
  write({ type: 'set-millifraction', enabled })
}

async function loadAvatar(choice: AvatarChoice): Promise<void> {
  const tokenId = ++avatarToken
  if (!win) return
  if (choice.kind === 'preset') {
    // A shipped GIF: the page loads the file itself, no socket payload involved.
    win.webContents.send('orb:avatar', choice.src)
    return
  }
  if (choice.kind === 'default') {
    win.webContents.send('orb:avatar', '')
    return
  }
  const image = await fetchAvatar(choice.version)
  if (tokenId !== avatarToken || !win || !image) return
  win.webContents.send('orb:avatar', `data:${image.mime};base64,${image.body.toString('base64')}`)
}

function fetchAvatar(version: number): Promise<{ mime: string; body: Buffer } | undefined> {
  const port = Number(webPort)
  if (!Number.isInteger(port) || port <= 0 || !token) return Promise.resolve(undefined)
  return new Promise((resolve) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: `/.dsh-orb/avatar?v=${Math.trunc(version)}`,
      method: 'GET',
      headers: { 'x-dsh-orb-helper': token },
    }, (res) => {
      const chunks: Buffer[] = []
      let size = 0
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > MAX_AVATAR_RESPONSE_BYTES) {
          req.destroy()
          resolve(undefined)
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        if (res.statusCode !== 200) {
          resolve(undefined)
          return
        }
        const mime = typeof res.headers['content-type'] === 'string' ? res.headers['content-type'].split(';')[0] : 'image/gif'
        resolve({ mime: mime ?? 'image/gif', body: Buffer.concat(chunks) })
      })
    })
    req.setTimeout(5000, () => {
      req.destroy()
      resolve(undefined)
    })
    req.on('error', () => resolve(undefined))
    req.end()
  })
}