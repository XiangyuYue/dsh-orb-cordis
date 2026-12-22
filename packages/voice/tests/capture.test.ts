import { describe, it, mock } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { NativeCapture } from '../src/capture.ts'
import { Engine, setChildEmitSink } from '../src/child.ts'

type Message = Record<string, any>

async function until(check: () => boolean, timeout = 3000): Promise<void> {
  const start = Date.now()
  while (!check()) {
    if (Date.now() - start > timeout) throw new Error('timeout')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

function inputRig() {
  const streams: any[] = []
  const cpal: any = {
    SampleFormat: { F32: 'f32' },
    BufferSize: { Default: 0 },
    StreamConfig: class { constructor(readonly options: any) { Object.assign(this, options) } },
  }
  const device: any = {
    supportedInputConfigs: () => [{ sampleFormat: () => cpal.SampleFormat.F32, channels: () => 1, containsRate: () => true }],
    buildInputStream: (_config: unknown, _format: unknown, onAudio: (data: Float32Array) => void, onError: (error: unknown) => void) => {
      const stream = { onAudio, onError, closed: 0 }
      streams.push(stream)
      return { close: () => { stream.closed += 1 }, play: () => {} }
    },
  }
  const host = { defaultInputDevice: () => device, defaultOutputDevice: () => undefined }
  cpal.defaultHost = () => host
  return { cpal, streams }
}

function setupEngine(rig = inputRig()) {
  const messages: Message[] = []
  setChildEmitSink((message) => messages.push(message as Message))
  const engine: any = new Engine({ sherpa: {}, cpal: rig.cpal } as any)
  engine.micWanted = () => true
  engine.settings = { micEnabled: true, wakeEnabled: false, commandEnabled: false, interjectKeyword: '' }
  engine.paths = {}
  engine.startMic('cpal')
  return { engine, rig, messages }
}

describe('NativeCapture helper lifetime', () => {
  it('kills a helper that ignores stdin close and reports exit once', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orb-cap-stubborn-'))
    try {
      const script = join(dir, 'stubborn.mjs')
      await writeFile(script, "process.stdin.resume(); process.stderr.write(JSON.stringify({event:'ready',aec:false})+'\\n'); setInterval(()=>{},1000);\n")
      const source = new NativeCapture(script)
      let ready = false
      let exits = 0
      let resolveExit: (() => void) | undefined
      const exited = new Promise<void>((resolve) => { resolveExit = resolve })
      source.onExit = () => { exits += 1; resolveExit?.() }
      source.start({ onPcm() {}, onReady() { ready = true }, onFailure() {} })
      await until(() => ready)
      const started = Date.now()
      source.close()
      await Promise.race([exited, new Promise<void>((_, reject) => setTimeout(() => reject(new Error('helper did not exit')), 2500))])
      assert.equal(source.exited, true)
      assert.equal(exits, 1)
      assert.ok(Date.now() - started >= 400, 'gave stdin close a grace period before killing')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('waits for stdin-close exit without killing an obedient helper', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'orb-cap-nice-'))
    try {
      const script = join(dir, 'nice.mjs')
      await writeFile(script, "process.stdin.resume(); process.stdin.on('end',()=>process.exit(0)); process.stderr.write(JSON.stringify({event:'ready',aec:false})+'\\n'); setInterval(()=>{},1000);\n")
      const source = new NativeCapture(script)
      let ready = false
      let exits = 0
      let resolveExit: (() => void) | undefined
      const exited = new Promise<void>((resolve) => { resolveExit = resolve })
      source.onExit = () => { exits += 1; resolveExit?.() }
      source.start({ onPcm() {}, onReady() { ready = true }, onFailure() {} })
      await until(() => ready)
      const started = Date.now()
      source.close()
      await Promise.race([exited, new Promise<void>((_, reject) => setTimeout(() => reject(new Error('helper did not exit')), 2500))])
      assert.equal(source.exited, true)
      assert.equal(exits, 1)
      assert.ok(Date.now() - started < 500, 'obedient helper exits before the kill timer')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('voice child capture liveness', () => {
  it('ignores stale callbacks from a retired capture and keeps the new stream alive', () => {
    const s = setupEngine()
    try {
      assert.equal(s.rig.streams.length, 1)
      const first = s.rig.streams[0]
      const firstSource = s.engine.capture
      assert.ok(firstSource)
      s.engine.switchMic('cpal', true)
      assert.equal(s.rig.streams.length, 2)
      assert.ok(first.closed >= 1, 'old capture was closed')
      assert.notEqual(s.engine.capture, firstSource)
      const second = s.rig.streams[1]
      const before = s.engine.pcmSamples
      first.onError(new Error('old stream failed late'))
      first.onAudio(new Float32Array([0.5, 0.5]))
      assert.equal(s.engine.capture !== undefined, true, 'new capture remains installed')
      assert.equal(second.closed, 0, 'stale failure did not close the new stream')
      assert.equal(s.engine.pcmSamples, before, 'stale PCM was ignored by the generation guard')
    } finally {
      s.engine.close()
      setChildEmitSink(undefined)
    }
  })

  it('after three stalls stops emitting false repeatedly and retries on the 15s slow timer', () => {
    const s = setupEngine()
    try {
      s.engine.stopMicWatch()
      const now = Date.now()
      s.engine.lastPcmAt = 0
      s.engine.heartbeatAt = now + 100_000
      s.engine.stallRestarts = [now, now, now]
      mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'setImmediate'] })
      try {
        s.engine.checkMic()
        assert.equal(s.messages.filter((m) => m.type === 'mic' && m.open === false).length, 1)
        assert.ok(s.engine.relaunchTimer, 'slow retry timer is scheduled instead of stopMic')
        assert.equal(s.engine.capture !== undefined, true, 'micWatch/capture are not permanently stopped')
        s.engine.checkMic()
        assert.equal(s.messages.filter((m) => m.type === 'mic' && m.open === false).length, 1, 'false is deduplicated')
        mock.timers.tick(14_999)
        assert.equal(s.rig.streams.length, 1)
        mock.timers.tick(1)
        assert.equal(s.rig.streams.length, 2, 'slow retry restarts capture')
        assert.ok(s.rig.streams[0].closed >= 1)
      } finally {
        mock.timers.reset()
      }
    } finally {
      s.engine.close()
      setChildEmitSink(undefined)
    }
  })

  it('treats near-zero cpal peak below MIC_SILENT_PEAK as silence without flipping during native backoff', () => {
    const old = process.env.DSH_ORB_CAPTURE_BIN
    process.env.DSH_ORB_CAPTURE_BIN = 'fake-helper-for-backoff-test'
    const s = setupEngine()
    try {
      s.engine.startupChecked = true
      s.engine.useCpalUntil = Date.now() + 60_000
      s.engine.lastPcmAt = Date.now()
      s.engine.heartbeatAt = 0
      s.engine.peakSinceHeartbeat = 0.0003
      s.engine.checkMic()
      assert.equal(s.engine.silentHeartbeats, 1)
      s.engine.heartbeatAt = 0
      s.engine.peakSinceHeartbeat = 0.0003
      s.engine.lastPcmAt = Date.now()
      s.engine.checkMic()
      assert.equal(s.engine.silentHeartbeats, 0)
      assert.equal(s.engine.forceNative, true, 'near-zero peak is detected as silence')
      assert.equal(s.engine.retryReason, 'native-backoff')
      assert.ok(s.engine.relaunchTimer, 'native recovery is scheduled after backoff')
      assert.equal(s.rig.streams.length, 1, 'cpal keeps running during native backoff instead of thrashing')
      assert.equal(s.rig.streams[0].closed, 0)
    } finally {
      s.engine.close()
      setChildEmitSink(undefined)
      if (old === undefined) delete process.env.DSH_ORB_CAPTURE_BIN
      else process.env.DSH_ORB_CAPTURE_BIN = old
    }
  })
})
