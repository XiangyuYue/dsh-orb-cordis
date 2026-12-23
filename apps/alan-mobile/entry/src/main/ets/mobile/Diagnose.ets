import { http } from '@kit.NetworkKit'
import { BusinessError } from '@kit.BasicServicesKit'
import { common } from '@kit.AbilityKit'
import { OrbClient } from './OrbClient'
import { caPathFor } from './CloudTls'

/** What the phone learned about one address, in words the sender can act on. */
export interface AddressCheck {
  readonly ok: boolean
  readonly detail: string
}

interface HealthBody {
  ok?: boolean
  protocol?: number
}

/** `http://host:port` for an address the user typed, so probes and uploads share one base. */
export function baseUrlOf(raw: string): string {
  const normalized = OrbClient.normalizeEndpoint(raw)
  return normalized.substring(0, normalized.length - 3)
    .replace('wss://', 'https://')
    .replace('ws://', 'http://')
}

/**
 * Turn a bare "connection failed" into the one sentence that names the cause. A failed
 * WebSocket says nothing useful on its own, so the same address is probed over plain HTTP:
 * that separates a wrong host, a closed port, a TLS problem, and a bad token.
 */
export async function explainFailure(raw: string, token: string, context: common.UIAbilityContext): Promise<string> {
  const request = http.createHttp()
  try {
    const url = `${baseUrlOf(raw)}/health`
    const options: http.HttpRequestOptions = {
      method: http.RequestMethod.GET,
      header: { Authorization: `Bearer ${token}` },
      expectDataType: http.HttpDataType.STRING,
      connectTimeout: 3500,
      readTimeout: 3500
    }
    const cp = caPathFor(context, url)
    if (cp !== '') options.caPath = cp
    const response = await request.request(url, options)
    const code = response.responseCode
    if (code === 401) return '电脑在，但配对令牌不对'
    if (code === 404) return '这个地址上没有阿岚的网关（检查端口）'
    if (code !== 200) return `电脑回了 HTTP ${code}`
    const body = JSON.parse(response.result as string) as HealthBody
    if (typeof body.protocol === 'number' && body.protocol !== OrbClient.protocol) {
      return `电脑插件是协议 ${body.protocol}，手机是 ${OrbClient.protocol}（更新其中一边）`
    }
    return '电脑能通，但连接被断开（可能被网络拦了）'
  } catch (error) {
    return networkReason(error as BusinessError)
  } finally {
    request.destroy()
  }
}

/** HarmonyOS reports libcurl codes; only the ones a user can act on are spelled out. */
function networkReason(error: BusinessError): string {
  const code = error.code
  if (code === 2300006 || code === 2300005) return '域名解析不了（检查地址或 DNS）'
  if (code === 2300007) return '连不上（地址、端口或同一 Wi-Fi）'
  if (code === 2300028) return '超时（电脑没开或不在同一网络）'
  if (code === 2300035 || code === 2300060 || code === 2300051) return 'HTTPS 证书有问题'
  if (code === 2300003) return '地址格式不对'
  return `网络错误 ${code}`
}
