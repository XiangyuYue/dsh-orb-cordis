import { preferences } from '@kit.ArkData'
import { common } from '@kit.AbilityKit'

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
    const endpoint = this.store.getSync('endpoint', '') as string
    const fallback = this.store.getSync('fallback', '') as string
    const token = this.store.getSync('token', '') as string
    const configured = (endpoint.trim() !== '' || fallback.trim() !== '') && token.trim() !== ''
    return { endpoint, fallback, token, configured }
  }

  save(endpoint: string, fallback: string, token: string): void {
    this.store.putSync('endpoint', endpoint.trim())
    this.store.putSync('fallback', fallback.trim())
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