import { common } from '@kit.AbilityKit'
import { http } from '@kit.NetworkKit'
import { fileIo } from '@kit.CoreFileKit'
import { baseUrlOf } from './Diagnose'

/**
 * Photo bytes for the transcript, fetched by attachment id and cached on disk.
 *
 * A message carries only the durable id, so the bubble can be drawn again after a restart
 * or a reconnect without re-uploading anything; the first draw of one photo costs a single
 * authenticated request against the same gateway.
 */
export class ThumbCache {
  private readonly dir: string
  private endpoint: string = ''
  private token: string = ''
  private readonly ready: Map<string, string> = new Map()

  constructor(context: common.UIAbilityContext) {
    this.dir = `${context.filesDir}/attachments`
    try {
      fileIo.mkdirSync(this.dir, true)
    } catch (_) {
      // An existing directory is the normal case.
    }
  }

  configure(endpoint: string, token: string): void {
    this.endpoint = endpoint
    this.token = token
  }

  /** Cached path, or an empty string while the photo still has to be fetched. */
  known(attachmentId: string): string {
    const hit = this.ready.get(attachmentId)
    return hit === undefined ? '' : hit
  }

  /** Download once and remember the local file; concurrent callers share the same path. */
  async ensure(attachmentId: string, mediaType: string): Promise<string> {
    const hit = this.ready.get(attachmentId)
    if (hit !== undefined) return hit
    const extension = mediaType === 'image/png' ? 'png' : mediaType === 'image/webp' ? 'webp'
      : mediaType === 'image/gif' ? 'gif' : 'jpg'
    const path = `${this.dir}/${attachmentId.replace('sha256:', '')}.${extension}`
    if (fileSize(path) > 0) {
      this.ready.set(attachmentId, path)
      return path
    }
    const request = http.createHttp()
    try {
      const response = await request.request(
        `${baseUrlOf(this.endpoint)}/attachment/${encodeURIComponent(attachmentId)}`,
        {
          method: http.RequestMethod.GET,
          header: { Authorization: `Bearer ${this.token}` },
          expectDataType: http.HttpDataType.ARRAY_BUFFER,
          connectTimeout: 10000,
          readTimeout: 60000
        }
      )
      if (response.responseCode !== 200) throw new Error(`HTTP ${response.responseCode}`)
      const bytes = response.result as ArrayBuffer
      const file = fileIo.openSync(path, fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.CREATE | fileIo.OpenMode.TRUNC)
      try {
        fileIo.writeSync(file.fd, bytes)
      } finally {
        fileIo.closeSync(file)
      }
      this.ready.set(attachmentId, path)
      return path
    } finally {
      request.destroy()
    }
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
