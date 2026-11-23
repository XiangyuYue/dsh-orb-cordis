/**
 * Does the wake phrase actually fire? Synthesize "大肥鱼" locally, then feed it to the
 * same sherpa keyword spotter the ball builds, printing every hit and its score.
 */
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

const require = createRequire('D:/dsh/dsh-orb-cordis/packages/voice/package.json')
const sherpa = require('sherpa-onnx-node')

const KWS = 'D:/dsh-home/dsh-orb/voice/kws'
const TTS = 'D:/dsh-home/dsh-orb/voice/tts/matcha-icefall-zh-baker'
const PHRASE = process.argv[2] ?? '大肥鱼'
const THRESHOLDS = [0.42, 0.25, 0.15]

// --- build the keyword line exactly like packages/voice/src/keywords.ts does
const { tokenizeKeyword, contextFromFiles } = await import(
  'file:///D:/dsh/dsh-orb-cordis/packages/voice/src/keywords.ts'
)
const ctx = contextFromFiles(KWS)
const line = tokenizeKeyword(PHRASE, ctx)
console.log('keyword line:', JSON.stringify(line))

// --- synthesize the phrase with the local Matcha voice (22.05 kHz), then resample to 16 kHz
const tts = new sherpa.OfflineTts({
  model: {
    matcha: {
      acousticModel: join(TTS, 'model-steps-3.onnx'),
      vocoder: join('D:/dsh-home/dsh-orb/voice/tts', 'vocos-22khz-univ.onnx'),
      tokens: join(TTS, 'tokens.txt'),
      lexicon: join(TTS, 'lexicon.txt'),
      numThreads: 4,
      provider: 'cpu',
    },
  },
  maxNumSentences: 1,
  silenceScale: 0.2,
})
const pieces = []
const done = await tts.generateAsync({
  text: PHRASE,
  sid: 0,
  speed: 1.0,
  onProgress: ({ samples }) => { pieces.push(Float32Array.from(samples)); return 1 },
})
const total = (done.samples ?? pieces.reduce((n, p) => n + p.length, 0))
let speech
if (done.samples) speech = Float32Array.from(done.samples)
else {
  speech = new Float32Array(pieces.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const piece of pieces) { speech.set(piece, at); at += piece.length }
}
const srcRate = tts.sampleRate
const ratio = srcRate / 16000
const out = new Float32Array(Math.floor(speech.length / ratio))
for (let i = 0; i < out.length; i += 1) {
  const pos = i * ratio
  const left = Math.floor(pos)
  const right = Math.min(left + 1, speech.length - 1)
  const frac = pos - left
  out[i] = (speech[left] ?? 0) * (1 - frac) + (speech[right] ?? 0) * frac
}
console.log('synthesized', (out.length / 16000).toFixed(2), 's at 16 kHz from', srcRate, 'Hz')

const keywordsFile = join(tmpdir(), `kws-probe-${process.pid}.txt`)
writeFileSync(keywordsFile, `${line}\n`)

for (const gainDb of [0, -6, -12, -18]) {
  const gain = 10 ** (gainDb / 20)
  const scaled = out.map((value) => value * gain)
  for (const threshold of THRESHOLDS) {
    const spotter = new sherpa.KeywordSpotter({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        transducer: {
          encoder: join(KWS, 'encoder-epoch-13-avg-2-chunk-8-left-64.int8.onnx'),
          decoder: join(KWS, 'decoder-epoch-13-avg-2-chunk-8-left-64.onnx'),
          joiner: join(KWS, 'joiner-epoch-13-avg-2-chunk-8-left-64.int8.onnx'),
        },
        tokens: join(KWS, 'tokens.txt'),
        numThreads: 2,
        provider: 'cpu',
        debug: 0,
      },
      keywordsFile,
      keywordsScore: 2,
      keywordsThreshold: threshold,
    })
    const stream = spotter.createStream()
    const hits = []
    const step = 1600 // 100 ms
    for (let at = 0; at < scaled.length; at += step) {
      stream.acceptWaveform({ sampleRate: 16000, samples: scaled.subarray(at, at + step) })
      while (spotter.isReady(stream)) {
        spotter.decode(stream)
        const result = spotter.getResult(stream)
        if (result?.keyword) {
          hits.push(result.keyword)
          spotter.reset(stream)
        }
      }
    }
    stream.acceptWaveform({ sampleRate: 16000, samples: new Float32Array(8000) })
    while (spotter.isReady(stream)) {
      spotter.decode(stream)
      const result = spotter.getResult(stream)
      if (result?.keyword) { hits.push(result.keyword); spotter.reset(stream) }
    }
    console.log(JSON.stringify({ phrase: PHRASE, gainDb, threshold, hits: hits.length }))
  }
}
