import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

const sense = 'D:/dsh-home/speech-to-text/sensevoice/models'
const paths = {
  asrModel: join(sense, 'sensevoice-onnx/model.int8.onnx'),
  asrTokens: join(sense, 'sensevoice-onnx/tokens.txt'),
  asrVad: join(sense, 'silero/silero_vad.onnx'),
}
const sample = join(import.meta.dirname, 'fixtures/stop.wav')
const ready = Object.values(paths).every((file) => existsSync(file)) && existsSync(sample)

const baseSettings = {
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
  vadThreshold: 0.6,
  minSpeechMs: 500,
  minSpeechRms: 0.008,
  micEnabled: true,
}

async function until(check: () => boolean, detail: () => string, timeout = 45_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error(`timed out: ${detail()}`)
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
}

function launch(pcm: string) {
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
  const send = (message: unknown) => { child.stdin.write(`${JSON.stringify(message)}\n`) }
  return { child, messages, errors, send }
}

async function close(child: ChildProcess): Promise<void> {
  child.stdin.end()
  child.kill()
  await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 3000))])
}

describe('voice child microphone mute and anti-noise gate', () => {
  it('drops the in-flight phrase on mic-mute and recovers after unmute', { skip: !ready, timeout: 90_000 }, async () => {
    const session = launch(sample)
    try {
      session.send({ type: 'configure', settings: baseSettings, paths })
      session.send({ type: 'listen', mode: 'command', device: true })
      await until(
        () => session.messages.some((message) => message.type === 'speech' && message.open === true),
        () => `${session.errors.join('')}\n${JSON.stringify(session.messages)}`,
      )
      const mark = session.messages.length
      // 正在收音的语音段作废：清缓冲、复位 VAD/ASR、丢弃在途任务，不得稍后补发 utterance。
      session.send({ type: 'mic-mute', muted: true })
      session.send({ type: 'listen', mode: 'off', device: false })
      await new Promise((resolve) => setTimeout(resolve, 2500))
      const afterMute = session.messages.slice(mark)
      assert.equal(afterMute.some((message) => message.type === 'utterance'), false, JSON.stringify(afterMute))
      assert.equal(afterMute.some((message) => message.type === 'speech' && message.open === true), false, JSON.stringify(afterMute))

      // 重新开麦后按 listen 恢复：采集重新打开，VAD 边沿重新出现，证明关麦时的缓冲/复位没有卡死链路。
      const unmuteMark = session.messages.length
      session.send({ type: 'mic-mute', muted: false })
      session.send({ type: 'listen', mode: 'command', device: true })
      await until(
        () => session.messages.slice(unmuteMark).some((message) => message.type === 'speech' && message.open === true),
        () => `${session.errors.join('')}\n${JSON.stringify(session.messages.slice(unmuteMark))}`,
        30_000,
      )
      assert.equal(session.messages.slice(unmuteMark).some((message) => message.type === 'mic' && message.open === true), true)
    } finally {
      await close(session.child)
    }
  })

  it('never emits an utterance for low-energy broadband room noise', { skip: !ready, timeout: 60_000 }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'orb-noise-child-'))
    const pcm = join(dir, 'noise.f32')
    const samples = new Float32Array(16000 * 2)
    let seed = 123456789
    for (let i = 0; i < samples.length; i += 1) {
      // 约 -50 dBFS 的确定性伪随机底噪：既不该打开 VAD，即使打开也会被能量门槛丢弃。
      seed = (seed * 1664525 + 1013904223) >>> 0
      samples[i] = ((seed / 0xffffffff) * 2 - 1) * 0.006
    }
    writeFileSync(pcm, Buffer.from(samples.buffer))
    const session = launch(pcm)
    try {
      session.send({ type: 'configure', settings: baseSettings, paths })
      session.send({ type: 'listen', mode: 'command', device: true })
      await new Promise((resolve) => setTimeout(resolve, 5000))
      assert.equal(session.messages.some((message) => message.type === 'utterance'), false, JSON.stringify(session.messages))
    } finally {
      await close(session.child)
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
