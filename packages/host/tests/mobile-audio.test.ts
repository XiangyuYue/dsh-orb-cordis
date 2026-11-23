import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { MobileAudioOutbox } from '../src/mobile-audio.ts'

const roots: string[] = []
after(() => { for (const root of roots) rmSync(root, { recursive: true, force: true }) })

function pcm(frames: number): string {
  const data = Buffer.alloc(frames * 2)
  for (let index = 0; index < frames; index += 1) data.writeInt16LE(index % 100 - 50, index * 2)
  return data.toString('base64')
}

describe('mobile audio outbox', () => {
  it('writes a mono PCM16 WAV with a host sequence and metadata', () => {
    const root = mkdtempSync(join(tmpdir(), 'orb-audio-outbox-'))
    roots.push(root)
    const outbox = new MobileAudioOutbox(root)
    outbox.start()
    const clip = outbox.write({ id: 'v1', key: 'b:1:0:0', text: '你好。', rate: 24000, frames: 4, pcm: pcm(4) })
    assert(clip)
    assert.equal(clip.seq, 1)
    assert.equal(clip.url, '/audio/1.wav')
    assert.equal(clip.sampleRate, 24000)
    assert.equal(clip.bytes, 52)
    const read = outbox.read(1)
    assert(read)
    assert.equal(read.data.toString('ascii', 0, 4), 'RIFF')
    assert.equal(read.data.toString('ascii', 8, 12), 'WAVE')
    assert.equal(read.data.readUInt16LE(20), 1)
    assert.equal(read.data.readUInt16LE(22), 1)
    assert.equal(read.data.readUInt32LE(24), 24000)
    assert.equal(read.data.readUInt32LE(40), 8)
    assert.equal(outbox.list()[0]?.text, '你好。')
    assert.equal(outbox.write({ id: 'bad', rate: 24000, frames: 3, pcm: 'AA==' }), undefined)
    outbox.stop()
    assert.equal(existsSync(root), false)
  })

  it('keeps only the newest 24 clips without reusing queue ids', () => {
    const root = mkdtempSync(join(tmpdir(), 'orb-audio-prune-'))
    roots.push(root)
    const outbox = new MobileAudioOutbox(root)
    outbox.start()
    for (let index = 0; index < 26; index += 1) {
      assert(outbox.write({ id: `v${index % 3}`, rate: 24000, frames: 1, pcm: pcm(1) }))
    }
    assert.equal(outbox.list().length, 24)
    assert.equal(outbox.list()[0]?.seq, 3)
    assert.equal(outbox.list().at(-1)?.seq, 26)
    assert.equal(outbox.read(1), undefined)
    assert(outbox.read(26))
    outbox.stop()
  })
})
