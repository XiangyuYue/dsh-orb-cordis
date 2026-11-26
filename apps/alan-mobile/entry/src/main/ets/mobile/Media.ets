import { common } from '@kit.AbilityKit'
import { camera, cameraPicker } from '@kit.CameraKit'
import { fileIo, fileUri, picker } from '@kit.CoreFileKit'
import { image } from '@kit.ImageKit'
import { photoAccessHelper } from '@kit.MediaLibraryKit'

/** Long edge of a sent photo; keeps one image around a few hundred kilobytes. */
const PHOTO_LONG_EDGE = 1600
/** Photos per message; the host refuses more than nine uploads in one turn. */
export const MAX_PHOTOS = 9
/** Documents per message. */
export const MAX_DOCUMENTS = 5

/** One picked file, still only a local uri: the bytes are read when the message is sent. */
export interface PickedItem {
  readonly key: string
  readonly name: string
  readonly kind: string
  readonly mediaType: string
  readonly uri: string
  readonly bytes: number
}

/**
 * Open the system album picker. The returned uris are readable by this app for the session,
 * so nothing is copied into the sandbox and the gallery stays untouched.
 */
export async function pickPhotos(context: common.UIAbilityContext): Promise<PickedItem[]> {
  const photoPicker = new photoAccessHelper.PhotoViewPicker()
  const result = await photoPicker.select({
    MIMEType: photoAccessHelper.PhotoViewMIMETypes.IMAGE_TYPE,
    maxSelectNumber: MAX_PHOTOS
  })
  const items: PickedItem[] = []
  const stamp = Date.now()
  for (let index = 0; index < result.photoUris.length; index++) {
    const uri = result.photoUris[index]
    items.push({
      key: `photo-${stamp}-${index}`,
      name: fileNameOf(uri, `photo-${stamp}-${index}.jpg`),
      kind: 'image',
      mediaType: mediaTypeOf(uri),
      uri,
      bytes: sizeOf(uri)
    })
  }
  return items
}

/**
 * Take one photo with the system camera. `saveUri` points into the app cache so the picture
 * lands in a file this app owns — the camera picker itself needs no camera permission.
 */
export async function takePhoto(context: common.UIAbilityContext): Promise<PickedItem | null> {
  const path = `${context.cacheDir}/alan-camera-${Date.now()}.jpg`
  const created = fileIo.openSync(path, fileIo.OpenMode.CREATE | fileIo.OpenMode.READ_WRITE | fileIo.OpenMode.TRUNC)
  fileIo.closeSync(created)
  const result = await cameraPicker.pick(context, [cameraPicker.PickerMediaType.PHOTO], {
    cameraPosition: camera.CameraPosition.CAMERA_POSITION_BACK,
    saveUri: fileUri.getUriFromPath(path)
  })
  if (result.resultUri === '') return null
  return {
    key: `camera-${Date.now()}`,
    name: fileNameOf(path, 'camera.jpg'),
    kind: 'image',
    mediaType: 'image/jpeg',
    uri: fileUri.getUriFromPath(path),
    bytes: sizeOf(path)
  }
}

/** Open the system document picker with no suffix filter, so any file can be sent. */
export async function pickDocuments(context: common.UIAbilityContext): Promise<PickedItem[]> {
  const documentPicker = new picker.DocumentViewPicker(context)
  const uris = await documentPicker.select({ maxSelectNumber: MAX_DOCUMENTS })
  const items: PickedItem[] = []
  const stamp = Date.now()
  for (let index = 0; index < uris.length; index++) {
    const uri = uris[index]
    items.push({
      key: `doc-${stamp}-${index}`,
      name: fileNameOf(uri, `file-${stamp}-${index}`),
      kind: 'file',
      mediaType: mediaTypeOf(uri),
      uri,
      bytes: sizeOf(uri)
    })
  }
  return items
}

/** Read one picked uri into memory; the host upload takes the exact bytes. */
export function readBytes(uri: string): ArrayBuffer {
  const file = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY)
  try {
    const size = fileIo.statSync(file.fd).size
    const buffer = new ArrayBuffer(size)
    if (size > 0) fileIo.readSync(file.fd, buffer)
    return buffer
  } finally {
    fileIo.closeSync(file)
  }
}

/**
 * Re-encode one photo as JPEG and cap its long edge. This is also what makes an HEIC photo
 * sendable: the host only accepts png/jpeg/webp/gif, and the phone already decoded it here.
 */
export async function toJpeg(bytes: ArrayBuffer): Promise<ArrayBuffer> {
  const source = image.createImageSource(bytes)
  if (source === undefined) return bytes
  try {
    const info = await source.getImageInfo()
    const width = info.size.width
    const height = info.size.height
    const scale = Math.min(1, PHOTO_LONG_EDGE / Math.max(width, height))
    const target: image.Size = {
      width: Math.max(1, Math.round(width * scale)),
      height: Math.max(1, Math.round(height * scale))
    }
    const pixelMap = await source.createPixelMap({ desiredSize: target })
    try {
      const packer = image.createImagePacker()
      try {
        const option: image.PackingOption = { format: 'image/jpeg', quality: 88 }
        return await packer.packing(pixelMap, option)
      } finally {
        packer.release()
      }
    } finally {
      pixelMap.release()
    }
  } catch (_) {
    // A decode failure must not block the send: hand the original bytes to the host.
    return bytes
  } finally {
    source.release()
  }
}

function sizeOf(uri: string): number {
  try {
    const file = fileIo.openSync(uri, fileIo.OpenMode.READ_ONLY)
    try {
      return fileIo.statSync(file.fd).size
    } finally {
      fileIo.closeSync(file)
    }
  } catch (_) {
    return 0
  }
}

function fileNameOf(uri: string, fallback: string): string {
  const cut = uri.indexOf('?')
  const path = cut >= 0 ? uri.substring(0, cut) : uri
  const slash = path.lastIndexOf('/')
  const raw = slash >= 0 ? path.substring(slash + 1) : path
  const name = decodeFully(raw)
  if (name === '' || !name.includes('.')) return fallback
  return name
}

/**
 * The pickers hand back a percent-encoded leaf, and some of them encode it twice
 * (`%25E5%25…`), so a single decode is not enough. Decode while the name still looks
 * encoded; anything that stops changing is returned as is.
 */
function decodeFully(raw: string): string {
  let value = raw
  for (let round = 0; round < 3; round++) {
    if (!/%[0-9A-Fa-f]{2}/.test(value)) break
    let next = value
    try {
      next = decodeURIComponent(value)
    } catch (_) {
      break
    }
    if (next === value) break
    value = next
  }
  return value
}

/** Media type from the file name; the host re-checks it and refuses what it cannot show. */
export function mediaTypeOf(uri: string): string {
  const name = fileNameOf(uri, '')
  const dot = name.lastIndexOf('.')
  const extension = dot >= 0 ? name.substring(dot + 1).toLowerCase() : ''
  if (extension === 'jpg' || extension === 'jpeg') return 'image/jpeg'
  if (extension === 'png') return 'image/png'
  if (extension === 'webp') return 'image/webp'
  if (extension === 'gif') return 'image/gif'
  if (extension === 'heic' || extension === 'heif') return 'image/heic'
  if (extension === 'pdf') return 'application/pdf'
  if (extension === 'zip') return 'application/zip'
  if (extension === 'txt') return 'text/plain'
  if (extension === 'md') return 'text/markdown'
  if (extension === 'csv') return 'text/csv'
  if (extension === 'json') return 'application/json'
  if (extension === 'doc') return 'application/msword'
  if (extension === 'docx') return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  if (extension === 'xls') return 'application/vnd.ms-excel'
  if (extension === 'xlsx') return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  if (extension === 'ppt') return 'application/vnd.ms-powerpoint'
  if (extension === 'pptx') return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
  return 'application/octet-stream'
}
