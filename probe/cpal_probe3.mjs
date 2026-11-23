/** Enumerate cpal input devices and measure which ones actually deliver audio. */
import { createRequire } from 'node:module'

const require = createRequire('D:/dsh/dsh-orb-cordis/packages/voice/package.json')
const cpal = require('node-cpal')

const host = cpal.defaultHost()
const devices = typeof host.inputDevices === 'function' ? [...host.inputDevices()] : []
console.log(JSON.stringify({ count: devices.length }))

function measure(device, seconds = 1.5) {
  return new Promise((resolve) => {
    let peak = 0
    let frames = 0
    let error = null
    let stream
    try {
      const config = device.defaultInputConfig().config()
      stream = device.buildInputStream(config, cpal.SampleFormat.F32, (data) => {
        for (let i = 0; i < data.length; i += 1) {
          const value = Math.abs(data[i])
          if (value > peak) peak = value
        }
        frames += data.length
      }, (problem) => { error = String(problem) })
      stream.play()
    } catch (thrown) {
      resolve({ thrown: String(thrown) })
      return
    }
    setTimeout(() => {
      try { stream.close() } catch { /* gone */ }
      // Even after closing, read the last known peak; underrun means the callback may never fire.
      resolve({ samples: frames, peak: Number(peak.toFixed(4)), error })
    }, seconds * 1000)
  })
}

const out = []
for (const device of devices) {
  const name = String(device.name?.() ?? device.name ?? 'unknown')
  const result = await measure(device)
  out.push({ name, ...result })
}
console.log(JSON.stringify(out, null, 2))
process.exit(0)
