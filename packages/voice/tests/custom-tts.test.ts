import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { decodeWav, synthesizeCustom } from '../src/custom-tts.ts'

/** Build a RIFF/WAVE buffer with the given PCM payload. */
function wav(bits: number, channels: number, sampleRate: number, frames: number[][]): Uint8Array {
  const bytesPerSample = bits / 8
  const data = Buffer.alloc(frames.length * channels * bytesPerSample)
  frames.forEach((frame, frameIndex) => {
    frame.forEach((value, channel) => {
      const at = (frameIndex * channels + channel) * bytesPerSample
      if (bits === 16) data.writeInt16LE(Math.max(-32_768, Math.min(32_767, Math.round(value * 32_768))), at)
      else if (bits === 24) data.writeIntLE(Math.round(value * 8_388_607), at, 3)
      else data.writeFloatLE(value, at)
    })
  })
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(bits === 32 ? 3 : 1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * channels * bytesPerSample, 28)
  header.writeUInt16LE(channels * bytesPerSample, 32)
  header.writeUInt16LE(bits, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return new Uint8Array(Buffer.concat([header, data]))
}

describe('custom tts wav decoding', () => {
  it('decodes mono 16-bit PCM', () => {
    const audio = decodeWav(wav(16, 1, 24_000, [[0], [0.5], [-0.5]]))
    assert.equal(audio.sampleRate, 24_000)
    assert.equal(audio.samples.length, 3)
    assert.deepEqual([...audio.samples].map((value) => Math.round(value * 1000)), [0, 500, -500])
  })

  it('averages stereo down to mono and handles 24-bit', () => {
    const stereo = decodeWav(wav(16, 2, 16_000, [[1, 0], [0, 1]]))
    assert.deepEqual([...stereo.samples].map((value) => Math.round(value * 1000)), [500, 500])
    const wide = decodeWav(wav(24, 1, 22_050, [[0.25], [-0.25]]))
    assert.equal(wide.sampleRate, 22_050)
    assert.deepEqual([...wide.samples].map((value) => Math.round(value * 1000)), [250, -250])
  })

  it('refuses a body that is not a wav', () => {
    assert.throws(() => decodeWav(new Uint8Array(64)), /not RIFF/)
  })
})

describe('custom tts job flow', () => {
  it('submits, polls until success, then decodes the audio', async () => {
    const audioBytes = wav(16, 1, 24_000, [[0.1], [0.2]])
    const calls: string[] = []
    let polls = 0
    const fetchImpl = (async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
      calls.push(`${init?.method ?? 'GET'} ${String(url)}`)
      if (String(url).endsWith('/v1/speech')) {
        assert.deepEqual(JSON.parse(init?.body ?? '{}'), { voice: 'feiyu', text: '你好', style: 'cute' })
        assert.equal(init?.headers?.authorization, 'Bearer secret')
        return new Response(JSON.stringify({ job_id: 'job-1' }), { status: 202 })
      }
      if (String(url).endsWith('/v1/jobs/job-1')) {
        polls += 1
        return new Response(JSON.stringify({ status: polls < 2 ? 'running' : 'success' }), { status: 200 })
      }
      if (String(url).endsWith('/v1/jobs/job-1/audio')) {
        return new Response(audioBytes, { status: 200 })
      }
      throw new Error(`unexpected ${String(url)}`)
    }) as unknown as typeof fetch

    const audio = await synthesizeCustom(
      { baseUrl: 'http://127.0.0.1:9880/', apiKey: 'secret', voice: 'feiyu', style: 'cute' },
      '你好',
      { fetchImpl, pollMs: 1 },
    )
    assert.equal(audio.samples.length, 2)
    assert.deepEqual(calls, [
      'POST http://127.0.0.1:9880/v1/speech',
      'GET http://127.0.0.1:9880/v1/jobs/job-1',
      'GET http://127.0.0.1:9880/v1/jobs/job-1',
      'GET http://127.0.0.1:9880/v1/jobs/job-1/audio',
    ])
  })

  it('reports a failed job instead of hanging', async () => {
    const fetchImpl = (async (url: string) => {
      if (String(url).endsWith('/v1/speech')) return new Response('{"job_id":"j"}', { status: 202 })
      return new Response('{"status":"failed","error":"no model"}', { status: 200 })
    }) as unknown as typeof fetch
    await assert.rejects(
      synthesizeCustom({ baseUrl: 'http://127.0.0.1:9880', apiKey: '', voice: 'feiyu', style: 'cute' }, '你好', { fetchImpl, pollMs: 1 }),
      /job failed: no model/,
    )
  })
})
