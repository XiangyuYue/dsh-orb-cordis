import { common } from '@kit.AbilityKit'
import { preferences } from '@kit.ArkData'
import { fileIo, fileUri } from '@kit.CoreFileKit'
import { http } from '@kit.NetworkKit'
import { CLOUD_HTTP_BASE, caPathFor } from './CloudTls'

/** What the chat/header draws. `uri` is the same display URI Attachments/Media already use. */
export interface AvatarView {
  /** Local displayable `file://` URI from fileUri.getUriFromPath; '' means the built-in avatar. */
  uri: string
  kind: string   // 'preset' | 'custom' | 'default' | ''
  presetId: string
  version: number
}

/** The six animated presets shipped by the gateway. Order is the picker's display order. */
export const AVATAR_PRESET_IDS: string[] = ['point', 'rice', 'heart', 'cheer', 'cheeks', 'smile']

/** GET /avatar body. Tolerates either a flat object or one nested under `avatar`. */
interface AvatarMeta {
  kind?: string
  id?: string
  presetId?: string
  version?: number
  avatar?: AvatarMeta
}

interface AvatarSelectBody {
  kind: string
  id: string
}

const MAX_CUSTOM_BYTES: number = 4 * 1024 * 1024
const AVATAR_PREF: string = 'alan_avatar'

/**
 * Alan's avatar: local disk cache for instant/offline drawing, plus fetch/select/upload against
 * the cloud bridge. The bridge caches avatars on its own disk, so every avatar request here goes
 * to CLOUD_HTTP_BASE (with the pinned CA) even when the chat WebSocket is using a LAN direct
 * connection. A failed request keeps showing the previous cached avatar.
 */
export class AvatarStore {
  private readonly context: common.UIAbilityContext
  private readonly tokenProvider: () => string
  private readonly store: preferences.Preferences

  constructor(context: common.UIAbilityContext, tokenProvider: () => string) {
    this.context = context
    this.tokenProvider = tokenProvider
    this.store = preferences.getPreferencesSync(context, { name: AVATAR_PREF })
  }

  /** Synchronous, never throws: the cached avatar (or an empty view for the built-in default). */
  loadCached(): AvatarView {
    try {
      const rawKind = this.store.getSync('kind', '')
      const rawPreset = this.store.getSync('presetId', '')
      const rawVersion = this.store.getSync('version', 0)
      const rawPath = this.store.getSync('localPath', '')
      const kind = typeof rawKind === 'string' ? rawKind : ''
      const presetId = typeof rawPreset === 'string' ? rawPreset : ''
      const version = typeof rawVersion === 'number' && Number.isFinite(rawVersion) ? rawVersion : 0
      const localPath = typeof rawPath === 'string' ? rawPath : ''
      if (localPath === '' || kind === '' || fileSize(localPath) <= 0) return emptyAvatar()
      // Same display format as Attachments/Media/Index: fileUri.getUriFromPath, not a bare path.
      return { uri: fileUri.getUriFromPath(localPath), kind: kind, presetId: presetId, version: version }
    } catch (_) {
      return emptyAvatar()
    }
  }

  /**
   * GET /avatar. Returns immediately when the cached version/kind/preset already matches and
   * the file is still on disk; otherwise downloads /avatar/image?v=<version> into the sandbox.
   * Any failure (network, TLS, bad JSON, write error) returns the current cached view.
   */
  async refresh(): Promise<AvatarView> {
    try {
      const cached = this.loadCached()
      const metaUrl = `${CLOUD_HTTP_BASE}/avatar`
      const metaHeaders: Record<string, string> = this.headers('')
      const metaRequest = http.createHttp()
      let text = ''
      try {
        const response = await metaRequest.request(metaUrl,
          this.options(metaUrl, http.RequestMethod.GET, metaHeaders, http.HttpDataType.STRING, 5000, 5000))
        if (response.responseCode < 200 || response.responseCode >= 300) return cached
        text = response.result as string
      } finally {
        metaRequest.destroy()
      }
      let meta = JSON.parse(text) as AvatarMeta
      if (meta !== null && meta !== undefined && meta.avatar !== undefined && meta.avatar !== null) {
        const nested = meta.avatar
        if (nested.kind !== undefined || nested.version !== undefined) meta = nested
      }
      if (meta === null || meta === undefined) return cached
      const kind = typeof meta.kind === 'string' ? meta.kind : ''
      const presetId = typeof meta.presetId === 'string' && meta.presetId !== '' ? meta.presetId
        : (typeof meta.id === 'string' ? meta.id : '')
      const rawVersion = meta.version
      let version = typeof rawVersion === 'number' && Number.isFinite(rawVersion) ? Math.trunc(rawVersion) : 0
      if (version < 0) version = 0
      if (kind === 'default') {
        return { uri: '', kind: 'default', presetId: '', version: version }
      }
      if (kind !== 'preset' && kind !== 'custom') return cached
      if (cached.uri !== '' && cached.kind === kind && cached.presetId === presetId && cached.version === version) {
        return cached
      }
      const imageUrl = `${CLOUD_HTTP_BASE}/avatar/image?v=${version}`
      const imageHeaders: Record<string, string> = this.headers('')
      const imageRequest = http.createHttp()
      let bytes: Uint8Array = new Uint8Array(0)
      try {
        const response = await imageRequest.request(imageUrl,
          this.options(imageUrl, http.RequestMethod.GET, imageHeaders, http.HttpDataType.ARRAY_BUFFER, 5000, 15000))
        if (response.responseCode !== 200) return cached
        const raw = response.result as ArrayBuffer
        if (raw === undefined || raw === null || raw.byteLength === 0) return cached
        bytes = new Uint8Array(raw)
      } finally {
        imageRequest.destroy()
      }
      if (bytes.length === 0) return cached
      const ext = extensionOf(bytes)
      const path = `${this.context.filesDir}/alan-avatar-${version}${ext}`
      const previous = this.store.getSync('localPath', '') as string
      writeComplete(path, bytes)
      this.store.putSync('kind', kind)
      this.store.putSync('presetId', presetId)
      this.store.putSync('version', version)
      this.store.putSync('localPath', path)
      this.store.flush().catch(() => {})
      if (previous !== '' && previous !== path) {
        try { fileIo.unlinkSync(previous) } catch (_) { /* old version already gone */ }
      }
      return { uri: fileUri.getUriFromPath(path), kind: kind, presetId: presetId, version: version }
    } catch (_) {
      return this.loadCached()
    }
  }

  /**
   * One preset GIF, cached as alan-avatar-preset-<id>.gif. Used by the picker previews and by
   * selectPreset's optimistic display. GET /avatar/image?preset=<id> is the cloud contract.
   */
  async fetchPresetUri(id: string): Promise<string> {
    if (AVATAR_PRESET_IDS.indexOf(id) < 0) return ''
    const path = `${this.context.filesDir}/alan-avatar-preset-${id}.gif`
    if (fileSize(path) > 0) return fileUri.getUriFromPath(path)
    const url = `${CLOUD_HTTP_BASE}/avatar/image?id=${encodeURIComponent(id)}`
    const headers: Record<string, string> = this.headers('')
    const request = http.createHttp()
    try {
      const response = await request.request(url,
        this.options(url, http.RequestMethod.GET, headers, http.HttpDataType.ARRAY_BUFFER, 5000, 15000))
      if (response.responseCode !== 200) return ''
      const raw = response.result as ArrayBuffer
      if (raw === undefined || raw === null || raw.byteLength === 0) return ''
      const bytes = new Uint8Array(raw)
      writeComplete(path, bytes)
      return fileUri.getUriFromPath(path)
    } catch (_) {
      try { fileIo.unlinkSync(path) } catch (_) { /* nothing partial to clean */ }
      return ''
    } finally {
      request.destroy()
    }
  }

  /** Switch the server-side avatar to one of the six presets, then pull the new version. */
  async selectPreset(id: string): Promise<AvatarView> {
    if (AVATAR_PRESET_IDS.indexOf(id) < 0) throw new Error('未知的预置头像')
    const url = `${CLOUD_HTTP_BASE}/avatar`
    const headers: Record<string, string> = this.headers('application/json')
    const body: AvatarSelectBody = { kind: 'preset', id: id }
    const request = http.createHttp()
    try {
      const response = await request.request(url,
        this.options(url, http.RequestMethod.POST, headers, http.HttpDataType.STRING, 5000, 5000, JSON.stringify(body)))
      if (response.responseCode < 200 || response.responseCode >= 300) {
        throw new Error(`切换头像失败（HTTP ${response.responseCode}）`)
      }
    } finally {
      request.destroy()
    }
    return this.refresh()
  }

  /**
   * Upload a custom avatar. `bytes` must already be compressed by the caller: Media.ets exports
   * `toJpeg(bytes: ArrayBuffer): Promise<ArrayBuffer>` (long edge 1600, quality 88); pass its
   * result as `new Uint8Array(jpeg)` with mime 'image/jpeg'. This method only enforces 0 < size
   * <= 4 MiB and sends the raw bytes as the POST body with the given Content-Type.
   */
  async uploadCustomImage(bytes: Uint8Array, mime: string): Promise<AvatarView> {
    if (bytes.length === 0 || bytes.length > MAX_CUSTOM_BYTES) throw new Error('图片大小需小于 4MB')
    const url = `${CLOUD_HTTP_BASE}/avatar`
    const contentType = mime === '' ? 'application/octet-stream' : mime
    const headers: Record<string, string> = this.headers(contentType)
    const start = bytes.byteOffset
    const body = bytes.buffer.slice(start, start + bytes.byteLength) as ArrayBuffer
    const request = http.createHttp()
    try {
      const response = await request.request(url,
        this.options(url, http.RequestMethod.POST, headers, http.HttpDataType.STRING, 10000, 20000, body))
      const code = response.responseCode
      if (code < 200 || code >= 300) throw new Error('上传头像失败（HTTP ' + code + '）')
    } finally {
      request.destroy()
    }
    return this.refresh()
  }

  /** Bearer header read fresh on every request, so a re-pairing token takes effect at once. */
  private headers(contentType: string): Record<string, string> {
    const headers: Record<string, string> = { 'Authorization': `Bearer ${this.tokenProvider()}` }
    if (contentType !== '') headers['Content-Type'] = contentType
    return headers
  }

  /** caPath is attached only when caPathFor returns a non-empty cloud path. */
  private options(url: string, method: http.RequestMethod, headers: Record<string, string>,
    dataType: http.HttpDataType, connectTimeout: number, readTimeout: number,
    extraData?: string | ArrayBuffer): http.HttpRequestOptions {
    const options: http.HttpRequestOptions = {
      method: method,
      header: headers,
      expectDataType: dataType,
      connectTimeout: connectTimeout,
      readTimeout: readTimeout
    }
    const ca = caPathFor(this.context, url)
    if (ca !== '') options.caPath = ca
    if (extraData !== undefined) options.extraData = extraData
    return options
  }
}

function emptyAvatar(): AvatarView {
  return { uri: '', kind: '', presetId: '', version: 0 }
}

/** `.gif` / `.png` / `.jpg` by magic bytes, `.img` otherwise (Image does not depend on the suffix). */
function extensionOf(bytes: Uint8Array): string {
  if (bytes.length >= 3 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) return '.gif'
  if (bytes.length >= 4 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return '.png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return '.jpg'
  return '.img'
}

/** Loop until every byte lands; writeSync(fd, buffer) advances the file pointer itself. */
function writeComplete(path: string, bytes: Uint8Array): void {
  const file = fileIo.openSync(path, fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC)
  try {
    let written = 0
    while (written < bytes.length) {
      const remaining = bytes.length - written
      const base = bytes.byteOffset + written
      const chunk = bytes.buffer.slice(base, base + remaining) as ArrayBuffer
      const count = fileIo.writeSync(file.fd, chunk)
      if (count <= 0) throw new Error('avatar write made no progress')
      written += count
    }
  } finally {
    fileIo.closeSync(file)
  }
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
