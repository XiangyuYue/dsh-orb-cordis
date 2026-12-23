import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { startBridge, type BridgeConfig } from './server.ts'

async function main(): Promise<void> {
  const configPath = resolve(process.argv[2] ?? process.env.ALAN_BRIDGE_CONFIG ?? '/var/www/alan/bridge/config.json')
  const raw = JSON.parse(readFileSync(configPath, 'utf8')) as BridgeConfig
  if (!raw || typeof raw.clientToken !== 'string' || typeof raw.pcToken !== 'string' || typeof raw.dataDir !== 'string') {
    throw new Error('invalid bridge config: clientToken, pcToken and dataDir are required')
  }
  const bridge = await startBridge(raw)
  console.log('alan-bridge listening on 127.0.0.1:' + bridge.port)
  const stop = (): void => { void bridge.close().finally(() => process.exit(0)) }
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)
}
void main().catch((error: unknown) => {
  console.error('alan-bridge failed: ' + (error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
})
