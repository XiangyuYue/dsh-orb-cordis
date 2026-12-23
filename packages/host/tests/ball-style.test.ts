import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  BALL_STYLE_FILE, DEFAULT_BALL_STYLE, onBallStyleChange, parseBallStyle, readBallStyle, writeBallStyle,
} from '../src/ball-style.ts'

const root = mkdtempSync(join(tmpdir(), 'orb-ball-style-'))
after(() => { rmSync(root, { recursive: true, force: true }) })

describe('ball style storage', () => {
  it('defaults missing files and parses missing, invalid or extra fields to defaults', () => {
    const dir = join(root, 'missing')
    assert.deepEqual(readBallStyle(dir), { palette: 'default', panelOpacity: 1, fontScale: 1 })
    assert.deepEqual(DEFAULT_BALL_STYLE, { palette: 'default', panelOpacity: 1, fontScale: 1 })
    for (const bad of [undefined, null, 4, 'ocean', [], true]) assert.deepEqual(parseBallStyle(bad), DEFAULT_BALL_STYLE)
    assert.deepEqual(parseBallStyle({ palette: 'neon', panelOpacity: '0.8', fontScale: NaN, extra: 1 }), DEFAULT_BALL_STYLE)
    assert.deepEqual(parseBallStyle({ palette: 'ocean', panelOpacity: Infinity, fontScale: -Infinity }), { palette: 'ocean', panelOpacity: 1, fontScale: 1 })
  })
  it('clamps opacity and font scale inclusively', () => {
    assert.deepEqual(parseBallStyle({ palette: 'sakura', panelOpacity: 0.1, fontScale: 0.1 }), { palette: 'sakura', panelOpacity: 0.75, fontScale: 0.9 })
    assert.deepEqual(parseBallStyle({ palette: 'mint', panelOpacity: 0.75, fontScale: 0.9 }), { palette: 'mint', panelOpacity: 0.75, fontScale: 0.9 })
    assert.deepEqual(parseBallStyle({ palette: 'amber', panelOpacity: 1, fontScale: 1.2 }), { palette: 'amber', panelOpacity: 1, fontScale: 1.2 })
    assert.deepEqual(parseBallStyle({ palette: 'lavender', panelOpacity: 9, fontScale: 9 }), { palette: 'lavender', panelOpacity: 1, fontScale: 1.2 })
  })
  it('merges only recognized fields over stored values and writes canonical JSON', () => {
    const dir = join(root, 'merge')
    assert.deepEqual(writeBallStyle(dir, { palette: 'ocean', bogus: 'ignored' }), { palette: 'ocean', panelOpacity: 1, fontScale: 1 })
    assert.deepEqual(JSON.parse(readFileSync(join(dir, BALL_STYLE_FILE), 'utf8')), { palette: 'ocean', panelOpacity: 1, fontScale: 1 })
    assert.deepEqual(writeBallStyle(dir, { panelOpacity: 0.8, extra: true }), { palette: 'ocean', panelOpacity: 0.8, fontScale: 1 })
    assert.deepEqual(writeBallStyle(dir, { fontScale: 1.15 }), { palette: 'ocean', panelOpacity: 0.8, fontScale: 1.15 })
    assert.deepEqual(writeBallStyle(dir, { palette: 'invalid' }), { palette: 'default', panelOpacity: 0.8, fontScale: 1.15 })
    assert.deepEqual(writeBallStyle(dir, ['bad']), { palette: 'default', panelOpacity: 0.8, fontScale: 1.15 })
    assert.deepEqual(writeBallStyle(dir, { panelOpacity: 0.2, fontScale: 8 }), { palette: 'default', panelOpacity: 0.75, fontScale: 1.2 })
    assert.deepEqual(readdirSync(dir), [BALL_STYLE_FILE], 'atomic temp file is gone after rename')
  })
  it('reads corrupted JSON as defaults and rewrites it cleanly', () => {
    const dir = join(root, 'corrupt')
    writeBallStyle(dir, { palette: 'mint' })
    writeFileSync(join(dir, BALL_STYLE_FILE), '{broken', 'utf8')
    assert.deepEqual(readBallStyle(dir), DEFAULT_BALL_STYLE)
    assert.deepEqual(writeBallStyle(dir, { fontScale: 1.05 }), { palette: 'default', panelOpacity: 1, fontScale: 1.05 })
  })
  it('notifies listeners synchronously, catches their errors and stops after unsubscribe', () => {
    const dir = join(root, 'listeners')
    const seen: unknown[] = []
    const offBad = onBallStyleChange(() => { throw new Error('boom') })
    const off = onBallStyleChange((style) => { seen.push(style) })
    const saved = writeBallStyle(dir, { palette: 'amber', panelOpacity: 0.9 })
    assert.deepEqual(seen, [saved])
    assert.notEqual(seen[0], saved, 'listener gets its own copy')
    off()
    off()
    offBad()
    writeBallStyle(dir, { palette: 'sakura' })
    assert.equal(seen.length, 1)
    assert.equal(existsSync(join(dir, BALL_STYLE_FILE)), true)
  })
})
