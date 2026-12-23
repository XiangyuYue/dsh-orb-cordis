import { common } from '@kit.AbilityKit'
import { fileIo } from '@kit.CoreFileKit'

/** Public entry points of the always-on cloud bridge (IP certificate, pinned local root CA). */
export const CLOUD_HTTP_BASE: string = 'https://124.220.25.171'
export const CLOUD_WS_URL: string = 'wss://124.220.25.171/ws'

const CLOUD_HOST: string = '124.220.25.171'
const LEGACY_CLOUD_HOST: string = 'alan.evanyuepersonalagent.site'
const CA_RAWFILE: string = 'relay-ca.pem'
const CA_FILE_NAME: string = 'relay-ca.pem'

/**
 * One-way migration of the retired public hostname to the pinned-IP cloud entry. Keeps the
 * user's LAN/custom addresses untouched; old HTTP/WS forms are upgraded to TLS.
 */
export function migrateLegacyCloudUrl(raw: string): string {
  const value = raw.trim()
  const lower = value.toLowerCase()
  if (lower.indexOf(LEGACY_CLOUD_HOST) < 0) return value
  let next = value.replace(/alan\.evanyuepersonalagent\.site/gi, CLOUD_HOST)
  if (/^http:\/\//i.test(next)) next = 'https://' + next.substring(7)
  else if (/^ws:\/\//i.test(next)) next = 'wss://' + next.substring(5)
  else if (!/^https?:\/\//i.test(next) && !/^wss?:\/\//i.test(next)) next = 'https://' + next
  return next
}

/** Sandbox copy already verified/written this launch, plus the rawfile size it was written from. */
let cachedCaPath: string = ''
let cachedCaLength: number = 0

/**
 * True only for the cloud bridge host. Accepts ws/wss/http/https (or a bare authority), strips
 * any userinfo, and compares the host exactly — `124.220.25.171.evil.com` must never match.
 */
export function isCloudUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string') return false
  let value = rawUrl.trim().toLowerCase()
  if (value === '') return false
  const scheme = value.indexOf('://')
  if (scheme >= 0) value = value.substring(scheme + 3)
  let end = value.length
  const cutters: string[] = ['/', '?', '#']
  for (let index = 0; index < cutters.length; index++) {
    const pos = value.indexOf(cutters[index])
    if (pos >= 0 && pos < end) end = pos
  }
  let authority = value.substring(0, end)
  const at = authority.lastIndexOf('@')
  if (at >= 0) authority = authority.substring(at + 1)
  if (authority === CLOUD_HOST) return true
  const prefix = CLOUD_HOST + ':'
  if (!authority.startsWith(prefix)) return false
  const port = authority.substring(prefix.length)
  if (port === '') return false
  for (let index = 0; index < port.length; index++) {
    const code = port.charCodeAt(index)
    if (code < 48 || code > 57) return false
  }
  return true
}

/**
 * `caPath` for a cloud request, or `''` for anything else. Local-network HTTP and any other
 * host must never inherit the relay root CA, so only the exact cloud IP gets a non-empty path.
 * The first call (or a size mismatch with the bundled rawfile) copies the public PEM into the
 * sandbox because the network stack can only read a sandbox path. Later calls reuse it.
 */
export function caPathFor(context: common.Context, rawUrl: string): string {
  if (!isCloudUrl(rawUrl)) return ''
  const path = `${context.filesDir}/${CA_FILE_NAME}`
  const cachedOk = cachedCaPath === path && cachedCaLength > 0
  if (cachedOk && fileSize(path) === cachedCaLength) return path
  try {
    const bytes: Uint8Array = context.resourceManager.getRawFileContentSync(CA_RAWFILE)
    if (bytes.length === 0) return cachedOk && fileSize(path) > 0 ? path : ''
    if (cachedOk && fileSize(path) === bytes.length) {
      cachedCaLength = bytes.length
      return path
    }
    writeComplete(path, bytes)
    cachedCaPath = path
    cachedCaLength = bytes.length
    return path
  } catch (_) {
    // A readable earlier copy is still better than no CA at all; otherwise stay empty.
    return cachedOk && fileSize(path) > 0 ? path : ''
  }
}

/** Loop until every byte lands; never trust one partial writeSync. */
function writeComplete(path: string, bytes: Uint8Array): void {
  const file = fileIo.openSync(path, fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC)
  try {
    let written = 0
    while (written < bytes.length) {
      const remaining = bytes.length - written
      const start = bytes.byteOffset + written
      const chunk = bytes.buffer.slice(start, start + remaining) as ArrayBuffer
      const count = fileIo.writeSync(file.fd, chunk)
      if (count <= 0) throw new Error('relay CA write made no progress')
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
