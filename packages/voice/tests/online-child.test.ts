import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

const streaming = 'D:/dsh-home/speech-to-text/streaming-zipformer-zh-14M'
const sense = 'D:/dsh-home/speech-to-text/sensevoice/models'
const paths = {
  asrModel: join(sense, 'sensevoice-onnx/model.int8.onnx'),
  asrTokens: join(sense, 'sensevoice-onnx/tokens.txt'),
  asrVad: join(sense, 'silero/silero_vad.onnx'),
  onlineEncoder: join(streaming, 'encoder-epoch-99-avg-1.int8.onnx'),
  onlineDecoder: join(streaming, 'decoder-epoch-99-avg-1.int8.onnx'),
  onlineJoiner: join(streaming, 'joiner-epoch-99-avg-1.int8.onnx'),
  onlineTokens: join(streaming, 'tokens.txt'),
}
const ready = Object.values(paths).every((file) => existsSync(file)) && existsSync(join(streaming, 'test_wavs/0.wav'))

async function until(check: () => boolean, detail: () => string, timeout = 25_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error(`timed out: ${detail()}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

describe('voice child with local online ASR', () => {
  it('streams one VAD phrase while preserving the final utterance path', { skip: !ready, timeout: 40_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orb-online-child-'))
    const pcm = join(dir, 'fixture.f32')
    execFileSync('ffmpeg', ['-y', '-i', join(streaming, 'test_wavs/0.wav'), '-f', 'f32le', '-ac', '1', '-ar', '16000', pcm], { stdio: 'ignore' })
    const child = spawn(process.execPath, [
      '--experimental-transform-types',
      '--disable-warning=ExperimentalWarning',
      join(import.meta.dirname, '../src/child.ts'),
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, DSH_ORB_CAPTURE_BIN: join(import.meta.dirname, 'fixtures/fake-capture.mjs'), FAKE_PCM: pcm },
    })
    const messages: Record<string, unknown>[] = []
    const errors: string[] = []
    let buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      let cut = buffer.indexOf('\n')
      while (cut >= 0) {
        const line = buffer.slice(0, cut)
        buffer = buffer.slice(cut + 1)
        try { messages.push(JSON.parse(line) as Record<string, unknown>) } catch { /* not JSON */ }
        cut = buffer.indexOf('\n')
      }
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => { errors.push(chunk) })
    try {
      const send = (message: unknown) => { child.stdin.write(`${JSON.stringify(message)}\n`) }
      send({
        type: 'configure',
        settings: {
          wakeEnabled: false,
          wakeWords: ['阿岚'],
          wakeChunk: 8,
          commandEnabled: true,
          interjectKeyword: '阿岚',
          dismissPhrases: ['退下吧'],
          ttsEnabled: false,
          ttsSpeed: 1.5,
          asrBackend: 'local',
        },
        paths,
      })
      send({ type: 'listen', mode: 'command', device: true })
      await until(
        () => messages.some((message) => message.type === 'partial' && typeof message.text === 'string' && message.text.length > 0),
        () => `${errors.join('')}\n${JSON.stringify(messages)}`,
      )
      const speechId = messages.find((message) => message.type === 'partial')?.speechId
      assert.ok(speechId)
      await until(
        () => messages.some((message) => message.type === 'utterance'),
        () => `${errors.join('')}\n${JSON.stringify(messages)}`,
      )
      const final = messages.find((message) => message.type === 'utterance')
      assert.equal(final?.mode, 'command')
      assert.equal(final?.speechId, speechId, 'partial and final ASR share one VAD speech id')
      assert.ok(messages.filter((message) => message.type === 'partial').length > 0)
    } finally {
      child.stdin.end()
      child.kill()
      await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 3000))])
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
