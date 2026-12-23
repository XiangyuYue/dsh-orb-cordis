import { http } from '@kit.NetworkKit'
import { common } from '@kit.AbilityKit'
import { baseUrlOf } from './Diagnose'
import { caPathFor } from './CloudTls'

/** One accepted upload as the host reports it: the prompt names this id, not the bytes. */
export interface UploadedAttachment {
  readonly id: string
  readonly name: string
  readonly bytes: number
  readonly kind: string
  readonly mediaType: string
}

interface UploadBody {
  id?: string
  name?: string
  bytes?: number
  kind?: string
  mediaType?: string
  error?: string
}

/**
 * Send one picked file's bytes to the host and keep the returned id. The body is the raw
 * file, so no encoding step is needed on either side and the host can enforce its own size cap.
 */
export async function uploadAttachment(
  context: common.UIAbilityContext,
  endpoint: string,
  token: string,
  data: ArrayBuffer,
  name: string,
  mediaType: string
): Promise<UploadedAttachment> {
  const request = http.createHttp()
  try {
    const url = `${baseUrlOf(endpoint)}/upload?name=${encodeURIComponent(name)}`
    const options: http.HttpRequestOptions = {
      method: http.RequestMethod.POST,
      header: {
        Authorization: `Bearer ${token}`,
        'Content-Type': mediaType
      },
      extraData: data,
      expectDataType: http.HttpDataType.STRING,
      connectTimeout: 15000,
      readTimeout: 120000
    }
    const cp = caPathFor(context, url)
    if (cp !== '') options.caPath = cp
    const response = await request.request(url, options)
    const text = response.result as string
    const body = JSON.parse(text === '' ? '{}' : text) as UploadBody
    if (response.responseCode !== 200 || body.id === undefined) {
      throw new Error(body.error === undefined ? `上传失败（HTTP ${response.responseCode}）` : body.error)
    }
    return {
      id: body.id,
      name: body.name === undefined ? name : body.name,
      bytes: body.bytes === undefined ? data.byteLength : body.bytes,
      kind: body.kind === undefined ? 'file' : body.kind,
      mediaType: body.mediaType === undefined ? mediaType : body.mediaType
    }
  } finally {
    request.destroy()
  }
}
