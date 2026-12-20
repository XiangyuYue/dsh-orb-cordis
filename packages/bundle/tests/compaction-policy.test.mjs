import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

const patch = readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8')

describe('Orb long-turn compaction policy', () => {
  it('uses the official pre-step backend with an explicit long-GUI-turn threshold', () => {
    const basic = patch.split('- id: compaction-basic')[1]?.split('- id: command-compact')[0] ?? ''
    assert.match(basic, /name: '@deepseek-ai\/dsh-compaction-basic'/)
    assert.match(basic, /thresholdRatio: 0\.2/)
    assert.match(basic, /retainRatio: 0\.12/)
    assert.match(basic, /headroomTokens: 0/)
    assert.match(basic, /maxTokens: 65536/)
    assert.match(patch, /Long GUI\/game turns must compact at pre-step/)
    // Current deepseek-flash capacity: 1,048,576 * 0.2 = 209,715.2.
    assert.ok(Math.floor(1_048_576 * 0.2) < 250_397)
  })
})
