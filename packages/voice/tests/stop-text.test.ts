import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { isExplicitStop } from '../src/dismiss.ts'

describe('explicit stop text for partial ASR', () => {
  it('accepts stop and wake-prefixed stop', () => {
    for (const text of ['停', '停止', '停下了', '别说了', '别做了', '阿岚停', '你好阿岚别做了']) {
      assert.equal(isExplicitStop(text, ['阿岚', '你好阿岚']), true, text)
    }
  })

  it('does not stop on other words, background phrases, or a new instruction', () => {
    for (const text of ['停车场', '暂停一下', '别说了明天再查', '嗯', '好的', '阿岚明天再查']) {
      assert.equal(isExplicitStop(text, ['阿岚']), false, text)
    }
  })
})

