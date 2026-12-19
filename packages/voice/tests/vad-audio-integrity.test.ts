import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { normalizeUtterance } from '../src/dismiss.ts'

const sense = 'D:/dsh-home/speech-to-text/sensevoice/models'
const paths = {
  asrModel: join(sense, 'sensevoice-onnx/model.int8.onnx'),
  asrTokens: join(sense, 'sensevoice-onnx/tokens.txt'),
  asrVad: join(sense, 'silero/silero_vad.onnx'),
}
const sample = join(import.meta.dirname, 'fixtures/stop.wav')
const ready = Object.values(paths).every((file) => existsSync(file)) && existsSync(sample)

async function until(check: () => boolean, detail: () => string, timeout = 45_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error(`timed out: ${detail()}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

describe('voice child VAD audio ownership', () => {
  it('preserves every repeated segment before popping the native VAD reference', { skip: !ready, timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orb-vad-audio-'))
    writeFileSync(join(dir, 'dsh-orb-voice-record.on'), '')
    const clip = join(dir, 'clip.f32')
    const sequence = join(dir, 'sequence.f32')
    execFileSync('ffmpeg', ['-y', '-i', sample, '-f', 'f32le', '-ac', '1', '-ar', '16000', clip], { stdio: 'ignore' })
    const audio = readFileSync(clip)
    const silence = Buffer.alloc(16000 * 4)
    writeFileSync(sequence, Buffer.concat(Array.from({ length: 5 }, () => [audio, silence]).flat()))
    const child = spawn(process.execPath, [
      '--experimental-transform-types',
      '--disable-warning=ExperimentalWarning',
      join(import.meta.dirname, '../src/child.ts'),
    ], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, TEMP: dir, TMP: dir, DSH_ORB_CAPTURE_BIN: join(import.meta.dirname, 'fixtures/fake-capture.mjs'), FAKE_PCM: sequence },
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
          asrSilenceMs: 1000,
          asrBackend: 'local',
        },
        paths,
      })
      send({ type: 'listen', mode: 'command', device: true })
      await until(
        () => messages.filter((message) => message.type === 'utterance').length >= 5,
        () => `${errors.join('')}\n${JSON.stringify(messages)}`,
      )
      const utterances = messages.filter((message) => message.type === 'utterance')
      assert.deepEqual(utterances.map((message) => normalizeUtterance(String(message.text))), ['停', '停', '停', '停', '停'])
    } finally {
      child.stdin.end()
      child.kill()
      await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 3000))])
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
