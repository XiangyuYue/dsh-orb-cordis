import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { measureDuplexTrace, VoiceTrace, type VoiceTraceRecord } from '../src/trace.ts'

describe('voice timing trace', () => {
  it('writes ordered, content-free records with wall and monotonic clocks', () => {
    const lines: string[] = []
    let wall = 1000
    let mono = 20
    const trace = new VoiceTrace('test', {
      enabled: () => true,
      wall: () => wall++,
      mono: () => mono++,
      write: (line) => lines.push(line),
    })
    const speechId = trace.nextSpeechId()
    trace.mark('vad-open', { speechId, turn: 3, mode: 'interject' })
    trace.mark('playback-stop', { speechId, hadPlayer: true, accepted: true })
    const rows = lines.map((line) => JSON.parse(line) as Record<string, unknown>)
    assert.equal(rows.length, 2)
    assert.deepEqual(rows.map((row) => row.event), ['vad-open', 'playback-stop'])
    assert.deepEqual(rows.map((row) => row.at), [1000, 1001])
    assert.deepEqual(rows.map((row) => row.mono), [20, 21])
    assert.deepEqual(rows.map((row) => row.seq), [1, 2])
    assert.equal(rows[0]?.speechId, speechId)
    assert.equal(rows[0]?.turn, 3)
    assert.equal(rows[1]?.hadPlayer, true)
    assert.equal(lines.join('').includes('用户说了什么'), false)
  })

  it('does no file work while disabled but still allocates correlatable ids', () => {
    let writes = 0
    const trace = new VoiceTrace('test', { enabled: () => false, write: () => { writes += 1 } })
    const first = trace.nextSpeechId()
    const second = trace.nextSpeechId()
    trace.mark('cancel-request', { speechId: first })
    assert.notEqual(first, second)
    assert.equal(writes, 0)
  })

  it('contains a diagnostic write failure', () => {
    const trace = new VoiceTrace('test', { enabled: () => true, write: () => { throw new Error('disk full') } })
    assert.doesNotThrow(() => trace.mark('turn-end', { turn: 1 }))
  })

  it('measures each speech from audio to cancellation and the new turn', () => {
    const row = (at: number, source: string, event: string, speechId = 's1', accepted?: boolean): VoiceTraceRecord => ({
      at, source, event, speechId, ...(accepted === undefined ? {} : { accepted }),
    })
    const [measurement] = measureDuplexTrace([
      row(100, 'child', 'vad-open'),
      row(350, 'child', 'playback-stop'),
      row(900, 'child', 'asr-final', 's1', false),
      row(1200, 'child', 'asr-final', 's1', true),
      row(1350, 'orb', 'cancel-request'),
      row(1800, 'orb', 'turn-begin'),
      row(200, 'orb', 'turn-begin', 'unrelated'),
    ])
    assert.deepEqual(measurement, {
      speechId: 's1',
      stopPlaybackMs: 250,
      asrAfterOpenMs: 1100,
      cancelAfterOpenMs: 1250,
      cancelAfterAsrMs: 150,
      newTurnAfterCancelMs: 450,
    })
  })
})
