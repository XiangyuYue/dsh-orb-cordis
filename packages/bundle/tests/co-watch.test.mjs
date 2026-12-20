import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

const patch = readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8')

describe('co-watch preset composition', () => {
  it('uses a host-driven observer instead of the abandoned main-turn companion loop', () => {
    assert.match(patch, /id: preset-co-watch/)
    assert.match(patch, /id: co-watch/)
    assert.match(patch, /co_watch\(\{action:"start"\}\)/)
    assert.doesNotMatch(patch, /mode:"companion"/)
    assert.doesNotMatch(patch, /直接再调下一次 `companion`/)
  })

  it('keeps the observer read-only and gives ordinary prose no publication route', () => {
    const observer = patch.split('    - id: preset-co-watch')[1]?.split('    - id: orb-code-agent-registry')[0] ?? ''
    assert.match(observer, /只输出 SILENT/)
    assert.match(observer, /SAY: 一两句口语/)
    assert.match(observer, /name: 'dsh-orb\/computer-use\/screen-watch'/)
    assert.doesNotMatch(observer, /dsh-tool-fs|dsh-tool-web|dsh-orb\/computer-use'|cua_run_code|click|input_text/)
  })
})
