/**
 * Attachment rules shared by the floating-ball composer and its tests. Pure functions
 * only: the DOM/FileReader side stays in shell.js so this module runs under node --test.
 */

export const MAX_ATTACHMENT_COUNT = 9
/** 24 MiB decoded; base64 then stays at or below ~33.55M characters. */
export const MAX_ATTACHMENT_BYTES = 24 * 1024 * 1024
/** 32 MiB decoded across one prompt. Keep in sync with helper main.ts and host orb.ts. */
export const MAX_ATTACHMENT_TOTAL_BYTES = 32 * 1024 * 1024

const IMAGE_EXTENSION = /\.(?:png|jpe?g|gif|webp|bmp)$/i
const MIME_BY_EXTENSION = {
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

/** An attachment is an image when its MIME says so or its name has a raster image suffix. */
export function isImageAttachment(mediaType, name) {
  const mime = typeof mediaType === 'string' ? mediaType.trim().toLowerCase() : ''
  if (mime.startsWith('image/')) return true
  return IMAGE_EXTENSION.test(typeof name === 'string' ? name : '')
}

export function attachmentKind(mediaType, name) {
  return isImageAttachment(mediaType, name) ? 'image' : 'file'
}

/** Best-effort MIME type from the file name; falls back to the supplied type. */
export function mediaTypeFor(name, fallback) {
  const ext = typeof name === 'string' ? (name.match(/\.[^./\\]+$/) ?? [''])[0].toLowerCase() : ''
  const mapped = MIME_BY_EXTENSION[ext]
  if (mapped !== undefined) return mapped
  const supplied = typeof fallback === 'string' ? fallback.trim() : ''
  if (supplied !== '' && supplied !== 'application/octet-stream') return supplied
  return 'application/octet-stream'
}

/** Decoded byte count of a base64 payload (data: prefix tolerated). */
export function decodedBase64Bytes(value) {
  if (typeof value !== 'string') return 0
  const comma = value.startsWith('data:') ? value.indexOf(',') : -1
  const data = (comma >= 0 ? value.slice(comma + 1) : value).replace(/\s+/g, '')
  if (data === '') return 0
  const padding = data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((data.length * 3) / 4) - padding)
}

/** Decoded bytes of one queued/saved attachment; cached size wins when it is valid. */
export function attachmentByteLength(entry) {
  if (entry === null || typeof entry !== 'object') return 0
  const bytes = entry.bytes
  if (typeof bytes === 'number' && Number.isFinite(bytes) && bytes > 0) return Math.floor(bytes)
  return decodedBase64Bytes(entry.dataBase64)
}

/** Decoded total of a pending queue. The host re-checks the actual base64 at its boundary. */
export function attachmentTotalBytes(entries) {
  if (!Array.isArray(entries)) return 0
  let total = 0
  for (const entry of entries) total += attachmentByteLength(entry)
  return total
}

/** Merge a failed prompt's original text with whatever the user typed since (never drop either). */
export function restoreDraftText(current, original) {
  const now = typeof current === 'string' ? current : ''
  const before = typeof original === 'string' ? original : ''
  if (before === '') return now
  if (now.trim() === '') return before
  if (now.includes(before)) return now
  return `${before}\n${now}`
}

function sameAttachment(a, b) {
  return a !== null && b !== null && typeof a === 'object' && typeof b === 'object'
    && a.kind === b.kind && a.name === b.name && a.mediaType === b.mediaType && a.dataBase64 === b.dataBase64
}

/**
 * Pick the saved attachments that still fit the current queue and limits. Already queued
 * (or duplicate) files stay once; oversized/total-breaking entries are skipped.
 */
export function selectRestorableAttachments(current, snapshots) {
  const existing = Array.isArray(current) ? current : []
  const queued = Array.isArray(snapshots) ? snapshots : []
  const restored = []
  let count = existing.length
  let total = attachmentTotalBytes(existing)
  for (const item of queued) {
    if (item === null || typeof item !== 'object') continue
    if (item.kind !== 'image' && item.kind !== 'file') continue
    if (typeof item.name !== 'string' || item.name.trim() === '') continue
    if (typeof item.dataBase64 !== 'string' || item.dataBase64 === '') continue
    const bytes = decodedBase64Bytes(item.dataBase64)
    if (bytes <= 0 || bytes > MAX_ATTACHMENT_BYTES) continue
    if (count >= MAX_ATTACHMENT_COUNT) break
    if (total + bytes > MAX_ATTACHMENT_TOTAL_BYTES) continue
    if (existing.some((entry) => sameAttachment(entry, item)) || restored.some((entry) => sameAttachment(entry, item))) continue
    const mediaType = typeof item.mediaType === 'string' ? item.mediaType : ''
    restored.push({
      kind: item.kind, name: item.name.trim(), mediaType, dataBase64: item.dataBase64, bytes,
      ...(item.sourceFile !== null && typeof item.sourceFile === 'object' ? { sourceFile: item.sourceFile } : {}),
    })
    count += 1
    total += bytes
  }
  return restored
}

export function formatByteSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return ''
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

/** Split a `data:<mime>;base64,<payload>` URL; null for anything else. */
export function splitDataUrl(dataUrl) {
  if (typeof dataUrl !== 'string') return null
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return null
  const header = dataUrl.slice(0, comma)
  if (!/^data:[^,]*;base64$/i.test(header)) return null
  return { mediaType: header.slice(5, -7), dataBase64: dataUrl.slice(comma + 1) }
}

/** The wire shape the host accepts: kind, name, optional mediaType, base64 only. */
export function wireAttachment(entry) {
  return {
    kind: entry.kind === 'image' ? 'image' : 'file',
    name: entry.name,
    ...(typeof entry.mediaType === 'string' && entry.mediaType !== '' ? { mediaType: entry.mediaType } : {}),
    dataBase64: entry.dataBase64,
  }
}

/** Screenshot-style name for a pasted image that arrived without a usable name. */
export function screenshotName(date = new Date(), ext = 'png', index = 0) {
  const pad = (value) => String(value).padStart(2, '0')
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  const suffix = index > 0 ? `-${index + 1}` : ''
  return `截图-${stamp}${suffix}.${ext}`
}

/** A pasted/dropped image uses its own name unless it is a generic clipboard label. */
export function clipboardAttachmentName(rawName, mediaType, date = new Date(), index = 0) {
  const name = typeof rawName === 'string' ? rawName.trim() : ''
  const generic = name === '' || /^(?:image|img|blob|clipboard|untitled)(?:\.(?:png|jpe?g|gif|webp|bmp))?$/i.test(name)
  if (!generic) return name
  const mime = typeof mediaType === 'string' ? mediaType.toLowerCase() : ''
  const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/gif' ? 'gif' : mime === 'image/webp' ? 'webp' : mime === 'image/bmp' ? 'bmp' : 'png'
  return screenshotName(date, ext, index)
}

function stripQuotes(value) {
  const text = value.trim()
  if (text.length >= 2) {
    const first = text[0]
    const last = text[text.length - 1]
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return text.slice(1, -1).trim()
  }
  return text
}

/** One Windows drive / UNC path, POSIX absolute path, or file:// URL — and nothing else. */
export function isLocalPathText(value) {
  if (typeof value !== 'string') return false
  const text = stripQuotes(value)
  if (text === '' || /[\r\n]/.test(text)) return false
  if (/^file:\/\/[^\s]+$/i.test(text)) return true
  if (/^[A-Za-z]:[\\/][^<>|?*"\r\n]*$/.test(text)) return true
  if (/^\\\\[^\\/\s]+[\\/][^\\/\s]+/.test(text)) return true
  if (/^\/[^/\s][^\r\n]*$/.test(text)) return true
  return false
}

/**
 * When a pasted plain-text clip is nothing but paths (one per line, optionally quoted),
 * return those lines for the main process to resolve. Anything else stays ordinary text.
 * @returns the trimmed lines, or null when the clip is not a pure path list.
 */
export function parseLocalPaths(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (trimmed === '') return null
  const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
  if (lines.length === 0 || lines.length > MAX_ATTACHMENT_COUNT) return null
  for (const line of lines) {
    if (!isLocalPathText(line)) return null
  }
  return lines
}

export function normalizeResolvedAttachment(raw, nextId) {
  if (raw === null || typeof raw !== 'object' || typeof raw.dataBase64 !== 'string' || raw.dataBase64 === '') return null
  const rawName = typeof raw.name === 'string' && raw.name.trim() !== '' ? raw.name.trim() : 'attachment'
  const mediaType = mediaTypeFor(rawName, typeof raw.mediaType === 'string' ? raw.mediaType : '')
  const kind = raw.kind === 'image' || raw.kind === 'file' ? raw.kind : attachmentKind(mediaType, rawName)
  const bytes = typeof raw.bytes === 'number' && Number.isFinite(raw.bytes) && raw.bytes > 0
    ? raw.bytes
    : decodedBase64Bytes(raw.dataBase64)
  if (bytes <= 0 || bytes > MAX_ATTACHMENT_BYTES) return null
  const image = kind === 'image'
  return {
    id: nextId,
    kind: image ? 'image' : 'file',
    name: rawName,
    mediaType,
    dataBase64: raw.dataBase64,
    bytes,
    previewUrl: image ? `data:${mediaType.startsWith('image/') ? mediaType : 'image/png'};base64,${raw.dataBase64}` : undefined,
    previewRevoke: false,
  }
}
