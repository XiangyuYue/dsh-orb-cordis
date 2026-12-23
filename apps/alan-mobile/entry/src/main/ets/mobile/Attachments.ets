import { common } from '@kit.AbilityKit'
import { http } from '@kit.NetworkKit'
import { fileIo, fileUri } from '@kit.CoreFileKit'
import { baseUrlOf } from './Diagnose'
import { caPathFor } from './CloudTls'

/**
 * Photo bytes for the transcript, fetched by attachment id and cached on disk.
 *
 * A message carries only the durable id, so the bubble can be drawn again after a restart
 * or a reconnect without re-uploading anything; the first draw of one photo costs a single
 * authenticated request against the same gateway.
 */
export class ThumbCache {
  private readonly context: common.UIAbilityContext
  private readonly dir: string
  private endpoint: string = ''
  private token: string = ''
  private readonly ready: Map<string, string> = new Map()
  /**
   * Bare paths, keyed the same way but kept apart from `ready` on purpose: `ready` answers
   * `ensure()` with a `file://` URI for Image, while an opened attachment needs the bare path
   * for fileIo. One map would have to remember which of the two it holds.
   */
  private readonly files: Map<string, string> = new Map()

  constructor(context: common.UIAbilityContext) {
    this.context = context
    this.dir = `${context.filesDir}/attachments`
    try {
      fileIo.mkdirSync(this.dir, true)
    } catch (_) {
      // An existing directory is the normal case.
    }
  }

  configure(endpoint: string, token: string): void {
    if (this.endpoint === endpoint && this.token === token) return
    // Never clear `ready`/`files`: downloaded bytes stay valid across a gateway switch and are
    // what lets an offline launch redraw old photos straight from the sandbox.
    this.endpoint = endpoint
    this.token = token
  }

  /** Cached path, or an empty string while the photo still has to be fetched. */
  known(attachmentId: string): string {
    const hit = this.ready.get(attachmentId)
    return hit === undefined ? '' : hit
  }

  /** Download once and remember the local file; the returned value is a `file://` URI for Image. */
  async ensure(attachmentId: string, mediaType: string): Promise<string> {
    const hit = this.ready.get(attachmentId)
    if (hit !== undefined) return hit
    const extension = mediaType === 'image/png' ? 'png' : mediaType === 'image/webp' ? 'webp'
      : mediaType === 'image/gif' ? 'gif' : 'jpg'
    const path = `${this.dir}/${attachmentId.replace('sha256:', '')}.${extension}`
    if (fileSize(path) > 0) {
      // Already downloaded by an earlier launch; Image needs a URI, not a bare path.
      const uri = fileUri.getUriFromPath(path)
      this.ready.set(attachmentId, uri)
      return uri
    }
    await this.fetchTo(attachmentId, path)
    const uri = fileUri.getUriFromPath(path)
    this.ready.set(attachmentId, uri)
    return uri
  }

  /**
   * Same bytes as `ensure()`, but the file keeps the attachment's **real** suffix and the
   * caller gets the bare sandbox path instead of a `file://` URI.
   *
   * Why the suffix matters: `ensure()` always writes `.jpg`, which is harmless for an Image but
   * useless for anything that opens a file by extension (the system viewer, and our own text
   * preview, which decides between "show it" and "just say where it is" by suffix).
   */
  async ensureFile(attachmentId: string, mediaType: string, name: string): Promise<string> {
    const hit = this.files.get(attachmentId)
    if (hit !== undefined) return hit
    const extension = extensionFor(name, mediaType)
    const path = `${this.dir}/${attachmentId.replace('sha256:', '')}.${extension}`
    // The name never enters the path itself — only the checked suffix does — so a name with
    // slashes or `..` cannot escape the attachments directory.
    if (fileSize(path) > 0) {
      this.files.set(attachmentId, path)
      return path
    }
    await this.fetchTo(attachmentId, path)
    this.files.set(attachmentId, path)
    return path
  }

  /** The one authenticated GET: download `attachmentId` straight to `path`. */
  private async fetchTo(attachmentId: string, path: string): Promise<void> {
    const request = http.createHttp()
    try {
      const url = `${baseUrlOf(this.endpoint)}/attachment/${encodeURIComponent(attachmentId)}`
      const options: http.HttpRequestOptions = {
        method: http.RequestMethod.GET,
        header: { Authorization: `Bearer ${this.token}` },
        expectDataType: http.HttpDataType.ARRAY_BUFFER,
        connectTimeout: 10000,
        readTimeout: 60000
      }
      const cp = caPathFor(this.context, url)
      if (cp !== '') options.caPath = cp
      const response = await request.request(url, options)
      if (response.responseCode !== 200) throw new Error(`HTTP ${response.responseCode}`)
      const bytes = response.result as ArrayBuffer
      const file = fileIo.openSync(path, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC)
      try {
        fileIo.writeSync(file.fd, bytes)
      } finally {
        fileIo.closeSync(file)
      }
    } finally {
      request.destroy()
    }
  }
}

/**
 * Disk suffix for one attachment: the name wins, the media type is the fallback, `bin` is the
 * last resort. A name is only trusted when its suffix is plain `[a-z0-9]{1,8}` — anything else
 * (a dot in the middle of a Chinese name, `..`, an empty tail) falls through to the media type.
 */
function extensionFor(name: string, mediaType: string): string {
  const dot = name.lastIndexOf('.')
  if (dot >= 0 && dot < name.length - 1) {
    const suffix = name.substring(dot + 1).toLowerCase()
    if (/^[a-z0-9]{1,8}$/.test(suffix)) {
      // `jpeg` is stored as `jpg` so a photo opened from the card and the same photo drawn as a
      // thumbnail resolve to one file instead of downloading the bytes twice.
      return suffix === 'jpeg' ? 'jpg' : suffix
    }
  }
  return extensionForMediaType(mediaType)
}

/** Enough of a hint to keep common documents openable; unknown types get `bin`. */
function extensionForMediaType(mediaType: string): string {
  const value = mediaType.toLowerCase()
  if (value === 'image/jpeg') return 'jpg'
  if (value === 'image/png') return 'png'
  if (value === 'image/webp') return 'webp'
  if (value === 'image/gif') return 'gif'
  if (value === 'application/pdf') return 'pdf'
  if (value === 'text/plain') return 'txt'
  if (value === 'text/markdown') return 'md'
  if (value === 'text/csv') return 'csv'
  if (value === 'application/json') return 'json'
  if (value === 'application/zip') return 'zip'
  if (value.indexOf('wordprocessingml') >= 0) return 'docx'
  if (value.indexOf('spreadsheetml') >= 0) return 'xlsx'
  if (value.indexOf('presentationml') >= 0) return 'pptx'
  return 'bin'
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
