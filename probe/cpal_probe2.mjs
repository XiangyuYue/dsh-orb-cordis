/** Which node-cpal input config actually yields audio? Try several, 2 s each. */
import { createRequire } from 'node:module'

const require = createRequire('D:/dsh/dsh-orb-cordis/packages/voice/package.json')
const cpal = require('node-cpal')

const device = cpal.defaultHost().defaultInputDevice()
const describe = (config) => ({
  channels: config.channels ?? config.channels?.(),
  rate: config.sampleRate ?? config.sampleRate?.(),
})

function attempt(label, config) {
  return new Promise((resolve) => {
    let frames = 0
    let peak = 0
    let error = null
    let stream
    try {
      stream = device.buildInputStream(config, cpal.SampleFormat.F32, (data) => {
        for (let i = 0; i < data.length; i += 1) {
          const value = Math.abs(data[i])
          if (value > peak) peak = value
        }
        frames += data.length
      }, (problem) => { error = String(problem) })
      stream.play()
    } catch (thrown) {
      resolve({ label, thrown: String(thrown) })
      return
    }
    setTimeout(() => {
      try { stream.close() } catch { /* gone */ }
      resolve({ label, ...describe(config), samples: frames, peak: Number(peak.toFixed(4)), error })
    }, 2000)
  })
}

const results = []
results.push(await attempt('device-default', device.defaultInputConfig().config?.() ?? device.defaultInputConfig()))
results.push(await attempt('16k-mono', new cpal.StreamConfig({ channels: 1, sampleRate: 16000, bufferSize: cpal.BufferSize.Default })))
results.push(await attempt('48k-mono', new cpal.StreamConfig({ channels: 1, sampleRate: 48000, bufferSize: cpal.BufferSize.Default })))
results.push(await attempt('48k-stereo', new cpal.StreamConfig({ channels: 2, sampleRate: 48000, bufferSize: cpal.BufferSize.Default })))
console.log(JSON.stringify(results, null, 2))
process.exit(0)
