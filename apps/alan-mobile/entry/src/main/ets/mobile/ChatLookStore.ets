import { common } from '@kit.AbilityKit'
import { preferences } from '@kit.ArkData'
import { fileIo, fileUri } from '@kit.CoreFileKit'

/** Persisted chat appearance. wallpaperPath is a sandbox path without the file:// prefix. */
export interface ChatLook {
  themeMode: string        // 'system' | 'light' | 'dark'
  bubbleColor: string      // 'blue' | 'black' | 'green' | 'orange' | 'purple'
  wallpaperPath: string    // absolute sandbox path; wallpaperImageUri() turns it into an Image URI
  wallpaperAlpha: number   // wallpaper mask/opacity coefficient 0.05..0.4 (default 0.16)
}

export interface BubbleStyle {
  bg: string
  text: string
}

export interface ChatPageColors {
  pageBg: string
  textMain: string
  textSub: string
  cardBg: string
  inputBg: string
}

const LOOK_PREF: string = 'alan_chat_look'
const WALLPAPER_FILE: string = 'chat-wallpaper.img'
const THEME_MODES: string[] = ['system', 'light', 'dark']
const BUBBLE_COLORS: string[] = ['blue', 'black', 'green', 'orange', 'purple']
const DEFAULT_THEME: string = 'light'
const DEFAULT_BUBBLE: string = 'blue'
const DEFAULT_ALPHA: number = 0.16
const MIN_ALPHA: number = 0.05
const MAX_ALPHA: number = 0.4

/**
 * Chat look (theme / bubble color / wallpaper) in preferences `alan_chat_look`, with the
 * wallpaper copied into the sandbox so it survives the picker's temporary URI grant.
 */
export class ChatLookStore {
  private readonly store: preferences.Preferences
  private readonly filesDir: string

  constructor(context: common.UIAbilityContext) {
    this.store = preferences.getPreferencesSync(context, { name: LOOK_PREF })
    this.filesDir = context.filesDir
  }

  /** Always returns valid values; anything missing or corrupt falls back to the light defaults. */
  load(): ChatLook {
    let themeMode = DEFAULT_THEME
    let bubbleColor = DEFAULT_BUBBLE
    let wallpaperPath = ''
    let wallpaperAlpha = DEFAULT_ALPHA
    try {
      const rawTheme = this.store.getSync('themeMode', DEFAULT_THEME)
      if (typeof rawTheme === 'string' && THEME_MODES.indexOf(rawTheme) >= 0) themeMode = rawTheme
      const rawBubble = this.store.getSync('bubbleColor', DEFAULT_BUBBLE)
      if (typeof rawBubble === 'string' && BUBBLE_COLORS.indexOf(rawBubble) >= 0) bubbleColor = rawBubble
      const rawFile = this.store.getSync('wallpaperFile', '')
      if (typeof rawFile === 'string' && rawFile === WALLPAPER_FILE) wallpaperPath = `${this.filesDir}/${WALLPAPER_FILE}`
      const rawAlpha = this.store.getSync('wallpaperAlpha', DEFAULT_ALPHA)
      wallpaperAlpha = clampAlpha(typeof rawAlpha === 'number' ? rawAlpha : DEFAULT_ALPHA)
    } catch (_) {
      // Damaged preferences must not break the chat page; keep the defaults above.
    }
    return { themeMode: themeMode, bubbleColor: bubbleColor, wallpaperPath: wallpaperPath, wallpaperAlpha: wallpaperAlpha }
  }

  /** Validate/clamp the three editable fields, persist, and return the reloaded look. */
  save(themeMode: string, bubbleColor: string, wallpaperAlpha: number): ChatLook {
    const theme = THEME_MODES.indexOf(themeMode) >= 0 ? themeMode : DEFAULT_THEME
    const bubble = BUBBLE_COLORS.indexOf(bubbleColor) >= 0 ? bubbleColor : DEFAULT_BUBBLE
    const alpha = clampAlpha(wallpaperAlpha)
    try {
      this.store.putSync('themeMode', theme)
      this.store.putSync('bubbleColor', bubble)
      this.store.putSync('wallpaperAlpha', alpha)
      this.store.putSync('updatedAt', Date.now())
      this.store.flush().catch(() => {})
    } catch (_) {
      // In-memory preferences still reflect putSync; the page can continue with the new look.
    }
    return this.load()
  }

  /**
   * Copy a picker URI into the sandbox. The picker grants this process read access to the
   * original URI for the session only, so the bytes are copied rather than referenced.
   * Preferred path: open the URI with openSync and stream fd -> fd into a temp file, then
   * rename over chat-wallpaper.img (old wallpaper survives a failed read). copyFileSync is
   * only the fallback because some provider URIs are better handled through explicit fds.
   */
  setWallpaperFromUri(sourceUri: string): ChatLook {
    const source = typeof sourceUri === 'string' ? sourceUri.trim() : ''
    if (source === '') return this.load()
    const target = this.wallpaperPath()
    const tmp = `${this.filesDir}/chat-wallpaper.tmp`
    try { fileIo.unlinkSync(tmp) } catch (_) { /* no stale temp file */ }
    let copied = false
    try {
      this.copyByFd(source, tmp)
      copied = true
    } catch (_) {
      copied = false
    }
    if (!copied) {
      try { fileIo.unlinkSync(tmp) } catch (_) { /* remove partial fd copy */ }
      try {
        fileIo.copyFileSync(source, tmp)
        copied = true
      } catch (_) {
        copied = false
      }
    }
    if (!copied) {
      try { fileIo.unlinkSync(tmp) } catch (_) { /* nothing to clean */ }
      throw new Error('设置壁纸失败，请重新选择图片')
    }
    try {
      fileIo.renameSync(tmp, target)
    } catch (_) {
      // Some implementations refuse to rename onto an existing target: replace explicitly.
      try { fileIo.unlinkSync(target) } catch (_) { /* target was absent */ }
      try {
        fileIo.renameSync(tmp, target)
      } catch (_) {
        try { fileIo.unlinkSync(tmp) } catch (_) { /* nothing to clean */ }
        throw new Error('设置壁纸失败，请重新选择图片')
      }
    }
    try {
      this.store.putSync('wallpaperFile', WALLPAPER_FILE)
      this.store.putSync('updatedAt', Date.now())
      this.store.flush().catch(() => {})
    } catch (_) {
      // The file is already on disk; load() only reports it when the preference is set.
    }
    return this.load()
  }

  /** Remove the copied wallpaper and forget it; defaults for theme/bubbles stay untouched. */
  clearWallpaper(): ChatLook {
    try { fileIo.unlinkSync(this.wallpaperPath()) } catch (_) { /* already absent */ }
    try {
      this.store.deleteSync('wallpaperFile')
      this.store.putSync('updatedAt', Date.now())
      this.store.flush().catch(() => {})
    } catch (_) {
      // A preference failure is reported by the next load().
    }
    return this.load()
  }

  /** Image component URI for the wallpaper, or '' when there is no non-empty local file. */
  wallpaperImageUri(look: ChatLook): string {
    if (look.wallpaperPath === '') return ''
    if (fileSize(look.wallpaperPath) <= 0) return ''
    // Same format Attachments.ensure()/Media takePhoto() hand to Image.
    return fileUri.getUriFromPath(look.wallpaperPath)
  }

  /** White text on all five colors: every pair keeps >= 4.5:1 contrast. */
  userBubbleStyle(look: ChatLook, dark: boolean): BubbleStyle {
    switch (look.bubbleColor) {
      case 'black': return { bg: '#222428', text: '#FFFFFF' }
      case 'green': return { bg: '#12805C', text: '#FFFFFF' }
      case 'orange': return { bg: '#B8510C', text: '#FFFFFF' }
      case 'purple': return { bg: '#6C4FE0', text: '#FFFFFF' }
      case 'blue': return { bg: '#1D6FEB', text: '#FFFFFF' }
      default: return { bg: dark ? '#2F6FE0' : '#1D6FEB', text: '#FFFFFF' }
    }
  }

  /** Page background and primary text colors for the current theme mode. */
  pageColors(look: ChatLook, systemDark: boolean): ChatPageColors {
    const dark = look.themeMode === 'system' ? systemDark : look.themeMode === 'dark'
    if (dark) {
      return {
        pageBg: '#0F1115',
        textMain: '#F2F4F8',
        textSub: '#A3AAB8',
        cardBg: '#1B1E25',
        inputBg: '#242832'
      }
    }
    return {
      pageBg: '#F5F6F8',
      textMain: '#1B1D22',
      textSub: '#6B7280',
      cardBg: '#FFFFFF',
      inputBg: '#FFFFFF'
    }
  }

  private wallpaperPath(): string {
    return `${this.filesDir}/${WALLPAPER_FILE}`
  }

  /** fd -> fd byte copy; works for picker URIs and percentages are never re-encoded. */
  private copyByFd(sourceUri: string, targetPath: string): void {
    const source = fileIo.openSync(sourceUri, fileIo.OpenMode.READ_ONLY)
    try {
      const dest = fileIo.openSync(targetPath, fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC)
      try {
        const buffer = new ArrayBuffer(64 * 1024)
        while (true) {
          const count = fileIo.readSync(source.fd, buffer)
          if (count <= 0) break
          let written = 0
          while (written < count) {
            const chunk = buffer.slice(written, count) as ArrayBuffer
            const n = fileIo.writeSync(dest.fd, chunk)
            if (n <= 0) throw new Error('wallpaper write made no progress')
            written += n
          }
        }
      } finally {
        fileIo.closeSync(dest)
      }
    } finally {
      fileIo.closeSync(source)
    }
  }
}

function clampAlpha(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_ALPHA
  if (value < MIN_ALPHA) return MIN_ALPHA
  if (value > MAX_ALPHA) return MAX_ALPHA
  return value
}

function fileSize(path: string): number {
  try {
    const file = fileIo.openSync(path, fileIo.OpenMode.READ_ONLY)
    try {
      return fileIo.statSync(file.fd).size
    } finally {
      fileIo.closeSync(file)
    }
  } catch (_) {
    return 0
  }
}
