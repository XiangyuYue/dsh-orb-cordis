import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

const root = 'D:/dsh-home/speech-to-text/streaming-zipformer-zh-14M'
const paths = {
  encoder: join(root, 'encoder-epoch-99-avg-1.int8.onnx'),
  decoder: join(root, 'decoder-epoch-99-avg-1.int8.onnx'),
  joiner: join(root, 'joiner-epoch-99-avg-1.int8.onnx'),
  tokens: join(root, 'tokens.txt'),
}
const ready = Object.values(paths).every((file) => existsSync(file)) && existsSync(join(root, 'test_wavs/0.wav'))

function pcm16Wav(file: string): Float32Array {
  const bytes = readFileSync(file)
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF')
  assert.equal(bytes.toString('ascii', 8, 12), 'WAVE')
  let offset = 12
  while (offset + 8 <= bytes.length) {
    const kind = bytes.toString('ascii', offset, offset + 4)
    const size = bytes.readUInt32LE(offset + 4)
    if (kind === 'data') {
      const pcm = bytes.subarray(offset + 8, offset + 8 + size)
      const samples = new Float32Array(pcm.length / 2)
      for (let index = 0; index < samples.length; index += 1) samples[index] = pcm.readInt16LE(index * 2) / 32768
      return samples
    }
    offset += 8 + size + (size % 2)
  }
  throw new Error('WAV has no data chunk')
}

describe('online Zipformer worker', () => {
  it('emits partial text before one authoritative final result', { skip: !ready, timeout: 30_000 }, async () => {
    const worker = new Worker(join(import.meta.dirname, '../src/online-decode-worker.mjs'), { workerData: paths })
    const partial: string[] = []
    const finals: string[] = []
    try {
      const done = new Promise<void>((resolve, reject) => {
        worker.on('message', (message: { type: string, text?: string, error?: string }) => {
          if (message.type === 'ready') {
            const samples = pcm16Wav(join(root, 'test_wavs/0.wav'))
            worker.postMessage({ type: 'start', speechId: 's-fixture' })
            for (let offset = 0; offset < samples.length; offset += 1600) {
              const chunk = samples.slice(offset, offset + 1600)
              const bytes = chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength)
              worker.postMessage({ type: 'audio', samples: bytes }, [bytes])
            }
            worker.postMessage({ type: 'finish' })
          } else if (message.type === 'partial' && message.text) {
            partial.push(message.text)
          } else if (message.type === 'final') {
            finals.push(message.text ?? '')
            resolve()
          } else if (message.type === 'error') {
            reject(new Error(message.error))
          }
        })
        worker.on('error', reject)
      })
      await done
      assert.ok(partial.length > 0, 'the worker must produce partial text before finish')
      assert.equal(finals.length, 1)
      assert.ok((finals[0] ?? '').length > 0, 'the official Chinese fixture must decode to text')
      assert.equal(partial.at(-1), finals[0], 'the last preview agrees with the final result')
    } finally {
      await worker.terminate()
    }
  })
})

