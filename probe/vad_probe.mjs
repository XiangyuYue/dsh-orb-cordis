/** Does the sherpa VAD clip the tail of a phrase? Feed it known audio and look at the segments. */
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const require = createRequire('D:/dsh/dsh-orb-cordis/packages/voice/package.json')
const sherpa = require('sherpa-onnx-node')
const BASE = 'D:/dsh-home/speech-to-text/sensevoice/models'
const CLIP = 'D:/feiyu_voice/probe/voices/Momo.wav'
const TEXT = '我已经准备好了，我们开始吧。'

function wavSamples(path) {
  const buffer = readFileSync(path)
  const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength)
  let offset = 12, channels = 1, rate = 24000, bits = 16, dataOffset = -1, dataLength = 0
  while (offset + 8 <= buffer.length) {
    const id = String.fromCharCode(...buffer.subarray(offset, offset + 4))
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (id === 'fmt ') { channels = view.getUint16(body + 2, true); rate = view.getUint32(body + 4, true); bits = view.getUint16(body + 14, true) }
    else if (id === 'data') { dataOffset = body; dataLength = Math.min(size, buffer.length - body); break }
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

const recognizer = new sherpa.OfflineRecognizer({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: {
    senseVoice: { model: join(BASE, 'sensevoice-onnx', 'model.int8.onnx'), language: 'auto', useInverseTextNormalization: 1 },
    tokens: join(BASE, 'sensevoice-onnx', 'tokens.txt'),
    numThreads: 4, provider: 'cpu', debug: 0,
  },
})

function transcribe(samples) {
  const stream = recognizer.createStream()
  stream.acceptWaveform({ sampleRate: 16000, samples })
  recognizer.decode(stream)
  return recognizer.getResult(stream).text
}

const { mono, rate } = wavSamples(CLIP)
const clip = resample(mono, rate, 16000)

function build(silenceSeconds) {
  const gap = new Float32Array(Math.round(16000 * silenceSeconds))
  const parts = [clip, gap, clip, gap]
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Float32Array(total)
  let at = 0
  for (const part of parts) { out.set(part, at); at += part.length }
  return out
}

for (const silence of [1.2, 0.8]) {
  const audio = build(silence)
  const vad = new sherpa.Vad({
    sileroVad: {
      model: join(BASE, 'silero', 'silero_vad.onnx'),
      threshold: 0.5,
      minSilenceDuration: 1.0,
      minSpeechDuration: 0.25,
      maxSpeechDuration: 30,
      windowSize: 512,
    },
    sampleRate: 16000, numThreads: 1, provider: 'cpu', debug: 0,
  }, 31.5)
  const segments = []
  for (let at = 0; at + 512 <= audio.length; at += 512) {
    vad.acceptWaveform(audio.subarray(at, at + 512))
    while (!vad.isEmpty()) {
      const segment = vad.front(false)
      segments.push({ length: +(segment.samples.length / 16000).toFixed(2), text: transcribe(segment.samples) })
      vad.pop()
    }
  }
  vad.flush()
  while (!vad.isEmpty()) {
    const segment = vad.front(false)
    segments.push({ length: +(segment.samples.length / 16000).toFixed(2), text: transcribe(segment.samples) })
    vad.pop()
  }
  console.log(JSON.stringify({ silence, clip_seconds: +(clip.length / 16000).toFixed(2), expected: TEXT, segments }, null, 0))
}
process.exit(0)
