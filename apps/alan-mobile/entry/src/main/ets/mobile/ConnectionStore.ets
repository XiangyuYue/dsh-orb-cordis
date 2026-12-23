import { preferences } from '@kit.ArkData'
import { common } from '@kit.AbilityKit'
import { CLOUD_HTTP_BASE, migrateLegacyCloudUrl } from './CloudTls'

export interface SavedConnection {
  endpoint: string
  fallback: string
  token: string
  configured: boolean
}

/** Only the endpoints and pairing token live on the phone; chat stays on the computer. */
export class ConnectionStore {
  private readonly store: preferences.Preferences

  constructor(context: common.UIAbilityContext) {
    this.store = preferences.getPreferencesSync(context, { name: 'alan_connection' })
  }

  load(): SavedConnection {
    const rawEndpoint = this.store.getSync('endpoint', '') as string
    const rawFallback = this.store.getSync('fallback', '') as string
    const token = this.store.getSync('token', '') as string
    let endpoint = migrateLegacyCloudUrl(rawEndpoint)
    let fallback = migrateLegacyCloudUrl(rawFallback)
    let changed = endpoint !== rawEndpoint || fallback !== rawFallback
    // A fresh install defaults to the always-on cloud entry; saved LAN addresses win first and
    // the cloud stays in the race as a second path.
    if (endpoint.trim() === '' && fallback.trim() === '') {
      endpoint = CLOUD_HTTP_BASE
      changed = true
    } else if (fallback.trim() === '' && endpoint.trim() !== CLOUD_HTTP_BASE) {
      fallback = CLOUD_HTTP_BASE
      changed = true
    }
    if (changed) this.save(endpoint, fallback, token)
    const configured = (endpoint.trim() !== '' || fallback.trim() !== '') && token.trim() !== ''
    return { endpoint, fallback, token, configured }
  }

  save(endpoint: string, fallback: string, token: string): void {
    this.store.putSync('endpoint', migrateLegacyCloudUrl(endpoint))
    this.store.putSync('fallback', migrateLegacyCloudUrl(fallback))
    this.store.putSync('token', token.trim())
    this.store.flush()
  }

  clear(): void {
    this.store.deleteSync('endpoint')
    this.store.deleteSync('fallback')
    this.store.deleteSync('token')
    this.store.flush()
  }
}