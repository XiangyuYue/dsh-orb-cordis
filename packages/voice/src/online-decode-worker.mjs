/** Streaming Zipformer ASR. Partial text is advisory; final text is authoritative. */
import { createRequire } from 'node:module'
import { parentPort, workerData } from 'node:worker_threads'

const require = createRequire(import.meta.url)
const sherpa = require('sherpa-onnx-node')
const { encoder, decoder, joiner, tokens } = workerData
const recognizer = new sherpa.OnlineRecognizer({
  featConfig: { sampleRate: 16000, featureDim: 80 },
  modelConfig: {
    transducer: { encoder, decoder, joiner },
    tokens,
    numThreads: 2,
    provider: 'cpu',
    debug: 0,
  },
})

let stream
let speechId
let lastText = ''

function reset() {
  stream = undefined
  speechId = undefined
  lastText = ''
}

function decodeAvailable() {
  if (!stream) return
  while (recognizer.isReady(stream)) recognizer.decode(stream)
  const text = recognizer.getResult(stream).text.trim()
  if (text && text !== lastText) {
    lastText = text
    parentPort.postMessage({ type: 'partial', speechId, text })
  }
}

parentPort.postMessage({ type: 'ready' })
parentPort.on('message', (message) => {
  try {
    if (message.type === 'start') {
      stream = recognizer.createStream()
      speechId = message.speechId
      lastText = ''
      return
    }
    if (message.type === 'audio') {
      if (!stream) return
      stream.acceptWaveform({ sampleRate: 16000, samples: new Float32Array(message.samples) })
      decodeAvailable()
      return
    }
    if (message.type === 'finish') {
      if (!stream) return
      stream.inputFinished()
      decodeAvailable()
      parentPort.postMessage({ type: 'final', speechId, text: recognizer.getResult(stream).text.trim() })
      reset()
      return
    }
    if (message.type === 'close') {
      reset()
      parentPort.postMessage({ type: 'closed' })
    }
  } catch (error) {
    parentPort.postMessage({ type: 'error', speechId, error: error instanceof Error ? error.message : String(error) })
    reset()
  }
})

