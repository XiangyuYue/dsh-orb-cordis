/** Does the SenseVoice model transcribe a known clip completely, or does it drop the tail? */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const require = createRequire('D:/dsh/dsh-orb-cordis/packages/voice/package.json')
const sherpa = require('sherpa-onnx-node')

const BASE = 'D:/dsh-home/speech-to-text/sensevoice/models'
const recognizer = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: {
    senseVoice: {
      model: join(BASE, 'sensevoice-onnx', 'model.int8.onnx'),
      language: 'auto',
      useInverseTextNormalization: 1,
    },
    tokens: join(BASE, 'sensevoice-onnx', 'tokens.txt'),
    numThreads: 4,
    provider: 'cpu',
    debug: 0,
  },
})

// Read a 24 kHz WAV with soundfile-free parsing: use sherpa's wave reader if present, else raw.
import { execFileSync } from 'node:child_process'

function wavSamples(path) {
  const buffer = readFileSync(path)
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  let offset = 12
  let channels = 1
  let rate = 24000
  let bits = 16
  let dataOffset = -1
  let dataLength = 0
  while (offset + 8 <= buffer.length) {
    const id = String.fromCharCode(...buffer.subarray(offset, offset + 4))
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (id === 'fmt ') {
      channels = view.getUint16(body + 2, true)
      rate = view.getUint32(body + 4, true)
      bits = view.getUint16(body + 14, true)
    } else if (id === 'data') {
      dataOffset = body
      dataLength = Math.min(size, buffer.length - body)
      break
    }
    offset = body + size + (size % 2)
  }
  const bytes = bits / 8
  const frames = Math.floor(dataLength / (bytes * channels))
  const mono = new Float32Array(frames)
  for (let i = 0; i < frames; i += 1) {
    let sum = 0
    for (let c = 0; c < channels; c += 1) {
      const at = dataOffset + (i * channels + c) * bytes
      sum += bits === 16 ? view.getInt16(at, true) / 32768 : view.getFloat32(at, true)
    }
    mono[i] = sum / channels
  }
  return { mono, rate }
}

function resample(samples, from, to) {
  if (from === to) return samples
  const ratio = from / to
  const out = new Float32Array(Math.floor(samples.length / ratio))
  for (let i = 0; i < out.length; i += 1) {
    const pos = i * ratio
    const left = Math.floor(pos)
    const right = Math.min(left + 1, samples.length - 1)
    const frac = pos - left
    out[i] = (samples[left] ?? 0) * (1 - frac) + (samples[right] ?? 0) * frac
  }
  return out
}

const clips = [
  ['D:/feiyu_voice/probe/voices/Momo.wav', '我已经准备好了，我们开始吧。'],
  ['D:/feiyu_voice/probe/voices/Bella.wav', '我已经准备好了，我们开始吧。'],
]
for (const [path, expected] of clips) {
  try {
    const { mono, rate } = wavSamples(path)
    const samples = resample(mono, rate, 16000)
    const stream = recognizer.createStream()
    stream.acceptWaveform({ sampleRate: 16000, samples })
    recognizer.decode(stream)
    const text = recognizer.getResult(stream).text
    console.log(JSON.stringify({ clip: path.split('/').pop(), seconds: +(samples.length / 16000).toFixed(2),
      expected, got: text }, null, 0))
  } catch (error) {
    console.log(JSON.stringify({ clip: path, error: String(error) }))
  }
}
process.exit(0)
