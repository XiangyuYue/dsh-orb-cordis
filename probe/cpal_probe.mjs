/** Is node-cpal actually delivering microphone audio on this machine right now? */
import { createRequire } from 'node:module'

const require = createRequire('D:/dsh/dsh-orb-cordis/packages/voice/package.json')
const cpal = require('node-cpal')

const host = cpal.defaultHost()
const device = host.defaultInputDevice()
if (!device) {
  console.log(JSON.stringify({ error: 'no default input device' }))
  process.exit(0)
}
console.log(JSON.stringify({ device: String(device.name?.() ?? device.name ?? 'unknown') }))

const configs = [...device.supportedInputConfigs()]
  .filter((range) => range.sampleFormat() === cpal.SampleFormat.F32)
  .map((range) => ({ channels: range.channels(), rate: range.sampleRate?.() ?? null }))
console.log(JSON.stringify({ f32_configs: configs.slice(0, 10) }))

const chosen = configs.find((c) => c.rate === 16000) ?? configs.find((c) => c.channels === 1) ?? configs[0]
const config = new cpal.StreamConfig({
  channels: chosen?.channels ?? 1,
  sampleRate: chosen?.rate ?? 48000,
  bufferSize: cpal.BufferSize.Default,
})

let frames = 0
let peak = 0
const stream = device.buildInputStream(config, cpal.SampleFormat.F32, (data) => {
  for (let i = 0; i < data.length; i += 1) {
    const value = Math.abs(data[i])
    if (value > peak) peak = value
  }
  frames += data.length
}, (error) => console.log(JSON.stringify({ stream_error: String(error) })))

stream.play()
setTimeout(() => {
  try { stream.close() } catch { /* already gone */ }
  console.log(JSON.stringify({ seconds: 3, samples: frames, peak: Number(peak.toFixed(4)) }))
  process.exit(0)
}, 3000)
