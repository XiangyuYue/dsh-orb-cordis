import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { Engine, PlaybackReceipts, createStreamPlayer, playPcm, setChildEmitSink } from '../src/child.ts'

type Message = Record<string, any>

function audioRig(options: { missing?: boolean, throwBuild?: boolean } = {}) {
  let audio: ((data: Float32Array) => void) | undefined
  let closed = 0
  let builds = 0
  const cpal: any = {
    SampleFormat: { F32: 'f32' },
    BufferSize: { Default: 0 },
    StreamConfig: class { constructor(readonly options: any) { Object.assign(this, options) } },
  }
  const device: any = {
    supportedOutputConfigs: () => [{
      sampleFormat: () => cpal.SampleFormat.F32,
      channels: () => 1,
      containsRate: () => true,
      tryWithSampleRate: () => ({ config: () => ({ channels: 1, sampleRate: 48000 }) }),
    }],
    buildOutputStream: (_config: unknown, _format: unknown, onAudio: (data: Float32Array) => void, _onError: (error: unknown) => void) => {
      builds += 1
      if (options.throwBuild) throw new Error('build output failed')
      audio = onAudio
      return { close: () => { closed += 1 }, play: () => {} }
    },
  }
  const host: any = { defaultOutputDevice: () => options.missing ? undefined : device }
  cpal.defaultHost = () => host
  return {
    cpal,
    host,
    fire(frames = 1000) {
      if (!audio) throw new Error('no audio callback')
      audio(new Float32Array(frames))
    },
    get closed() { return closed },
    get builds() { return builds },
  }
}

const immediate = () => new Promise<void>((resolve) => setImmediate(resolve))

function setupQwen(rig = audioRig()) {
  const messages: Message[] = []
  const calls: any[] = []
  setChildEmitSink((message) => messages.push(message as Message))
  const engine = new Engine({ sherpa: {}, cpal: rig.cpal } as any, {
    startQwen: ((options: any) => {
      const call = { options, cancelled: false }
      calls.push(call)
      return { cancel: () => { call.cancelled = true } }
    }) as any,
  })
  engine.configure({
    type: 'configure',
    settings: { ttsBackend: 'qwen', qwenApiKey: 'k', qwenVoice: 'v', qwenSpeed: 1, ttsVolume: 1, wakeEnabled: false, commandEnabled: false, ttsEnabled: true },
    paths: {},
  } as any)
  const ends = (id: string, stopped?: boolean) => messages.filter((m) => m.type === 'playback' && m.id === id && m.phase === 'end' && (stopped === undefined || Boolean(m.stopped) === stopped))
  const starts = (id: string) => messages.filter((m) => m.type === 'playback' && m.id === id && m.phase === 'start')
  return { engine, messages, calls, rig, ends, starts }
}

describe('playback terminal receipts', () => {
  it('ledger claims each id once and stays bounded', () => {
    const receipts = new PlaybackReceipts(3)
    assert.equal(receipts.claim('a'), true)
    assert.equal(receipts.claim('a'), false)
    assert.equal(receipts.claim('b'), true)
    assert.equal(receipts.claim('c'), true)
    assert.equal(receipts.claim('d'), true)
    assert.equal(receipts.has('a'), false)
    assert.equal(receipts.claim('d'), false)
  })

  it('stream player emits once with stopped=true when stop wins the deferred finish', async () => {
    const rig = audioRig()
    const ended: boolean[] = []
    const player = createStreamPlayer(rig.cpal, rig.host, 24000, 1, (stopped) => ended.push(stopped))
    player.push(new Float32Array([0.1, 0.2]))
    player.end()
    rig.fire(1000)
    assert.deepEqual(ended, [], 'natural finish is deferred outside the audio callback')
    player.stop()
    await immediate()
    assert.deepEqual(ended, [true])
    assert.equal(rig.closed, 1)
    player.end()
    await immediate()
    assert.deepEqual(ended, [true])
  })

  it('stream player natural drain and no-device/error paths each end exactly once', async () => {
    const rig = audioRig()
    const natural: boolean[] = []
    const p1 = createStreamPlayer(rig.cpal, rig.host, 24000, 1, (stopped) => natural.push(stopped))
    p1.push(new Float32Array([0.1, 0.2]))
    p1.end()
    rig.fire(1000)
    await immediate()
    assert.deepEqual(natural, [false])
    p1.stop()
    assert.deepEqual(natural, [false])

    const missing = audioRig({ missing: true })
    const absent: boolean[] = []
    const p2 = createStreamPlayer(missing.cpal, missing.host, 24000, 1, (stopped) => absent.push(stopped))
    p2.stop()
    await immediate()
    assert.deepEqual(absent, [true])
    await immediate()
    assert.deepEqual(absent, [true])

    const broken = audioRig({ throwBuild: true })
    const errors: boolean[] = []
    const p3 = createStreamPlayer(broken.cpal, broken.host, 24000, 1, (stopped) => errors.push(stopped))
    p3.stop()
    p3.end()
    assert.deepEqual(errors, [true])
  })

  it('playPcm stop during queued finish wins; stop after natural end does not duplicate', async () => {
    const rig = audioRig()
    const raced: boolean[] = []
    const p = playPcm(rig.cpal, rig.host, new Float32Array([0.1, 0.2]), 24000, 1, (stopped) => raced.push(stopped))
    rig.fire(1000)
    assert.deepEqual(raced, [])
    p.stop()
    await immediate()
    assert.deepEqual(raced, [true])
    assert.equal(rig.closed, 1)

    const naturalRig = audioRig()
    const natural: boolean[] = []
    const q = playPcm(naturalRig.cpal, naturalRig.host, new Float32Array([0.1, 0.2]), 24000, 1, (stopped) => natural.push(stopped))
    naturalRig.fire(1000)
    await immediate()
    assert.deepEqual(natural, [false])
    q.stop()
    assert.deepEqual(natural, [false])

    const missing = audioRig({ missing: true })
    const absent: boolean[] = []
    const r = playPcm(missing.cpal, missing.host, new Float32Array([0.1]), 24000, 1, (stopped) => absent.push(stopped))
    assert.deepEqual(absent, [false])
    r.stop()
    assert.deepEqual(absent, [false])
  })

  it('Qwen deferred tail finish raced by stopSpeak emits exactly one stopped end', async () => {
    const s = setupQwen()
    try {
      s.engine.speak('q-race', 'hello')
      s.calls[0].options.onAudio(new Float32Array([0.2, 0.2, 0.2, 0.2]), 24000)
      s.calls[0].options.onDone()
      s.rig.fire(1000)
      assert.equal(s.ends('q-race').length, 0, 'stream finish is queued behind setImmediate')
      s.engine.stopSpeak()
      assert.equal(s.ends('q-race', true).length, 1)
      await immediate()
      await immediate()
      assert.equal(s.ends('q-race').length, 1)
      assert.equal(s.rig.closed, 1)
      assert.equal(s.starts('q-race').length, 1)
    } finally {
      setChildEmitSink(undefined)
    }
  })

  it('Qwen armed stop and new speak supersede old ids without stale callbacks restarting audio', async () => {
    const s = setupQwen()
    try {
      s.engine.speak('old', 'first')
      s.engine.speak('new', 'second')
      assert.equal(s.ends('old', true).length, 1)
      assert.equal(s.ends('new').length, 0)
      const oldCall = s.calls[0]
      const newCall = s.calls[1]
      oldCall.options.onAudio(new Float32Array([0.2, 0.2]), 24000)
      oldCall.options.onDone()
      assert.equal(s.starts('old').length, 0)
      assert.equal(s.ends('old').length, 1)
      newCall.options.onAudio(new Float32Array([0.2, 0.2]), 24000)
      newCall.options.onDone()
      s.rig.fire(1000)
      await immediate()
      assert.equal(s.starts('new').length, 1)
      assert.equal(s.ends('new').length, 1)
      assert.equal(s.ends('new', true).length, 0)
      assert.equal(s.ends('new', false).length, 1)
      assert.equal(s.starts('old').length, 0)
    } finally {
      setChildEmitSink(undefined)
    }
  })

  it('Qwen no-output-device and build-error paths still end exactly once', async () => {
    const missing = setupQwen(audioRig({ missing: true }))
    try {
      missing.engine.speak('dev-none', 'hello')
      missing.calls[0].options.onAudio(new Float32Array([0.2, 0.2]), 24000)
      missing.engine.stopSpeak()
      await immediate()
      assert.equal(missing.ends('dev-none').length, 1)
      assert.equal(missing.ends('dev-none', true).length, 1)
    } finally {
      setChildEmitSink(undefined)
    }
    const broken = setupQwen(audioRig({ throwBuild: true }))
    try {
      broken.engine.speak('dev-broken', 'hello')
      broken.calls[0].options.onAudio(new Float32Array([0.2, 0.2]), 24000)
      broken.engine.stopSpeak()
      await immediate()
      assert.equal(broken.ends('dev-broken').length, 1)
      assert.equal(broken.ends('dev-broken', true).length, 1)
      assert.equal(broken.starts('dev-broken').length, 0)
    } finally {
      setChildEmitSink(undefined)
    }
  })

  it('late custom synthesis after stop emits only the cancelled end and never starts audio', async () => {
    const messages: Message[] = []
    let resolveAudio: ((value: { samples: Float32Array, sampleRate: number }) => void) | undefined
    setChildEmitSink((message) => messages.push(message as Message))
    try {
      const rig = audioRig()
      const engine = new Engine({ sherpa: {}, cpal: rig.cpal } as any, {
        synthesizeCustom: (() => new Promise((resolve) => { resolveAudio = resolve })) as any,
      })
      engine.configure({
        type: 'configure',
        settings: { ttsBackend: 'custom', customBaseUrl: 'http://local', ttsVolume: 1, wakeEnabled: false, commandEnabled: false, ttsEnabled: true },
        paths: {},
      } as any)
      engine.speak('c-late', 'hello')
      engine.stopSpeak()
      assert.equal(messages.filter((m) => m.type === 'playback' && m.id === 'c-late' && m.phase === 'end').length, 1)
      resolveAudio?.({ samples: new Float32Array([0.2, 0.2]), sampleRate: 24000 })
      await Promise.resolve()
      await immediate()
      assert.equal(messages.filter((m) => m.type === 'playback' && m.id === 'c-late' && m.phase === 'start').length, 0)
      const ends = messages.filter((m) => m.type === 'playback' && m.id === 'c-late' && m.phase === 'end')
      assert.equal(ends.length, 1)
      assert.equal(ends[0]?.stopped, true)
      assert.equal(rig.builds, 0)
    } finally {
      setChildEmitSink(undefined)
    }
  })
})
