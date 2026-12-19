import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { isBackchannel } from '../src/dismiss.ts'

describe('backchannel detection', () => {
  it('recognizes only complete short acknowledgements', () => {
    for (const text of ['嗯', '嗯嗯', '对', '好的', '可以', '哦', '明白了', '知道了。']) {
      assert.equal(isBackchannel(text), true, text)
    }
    for (const text of ['嗯打开记事本', '好的明天再查', '好继续', '停', '停车场', '阿岚别做了']) {
      assert.equal(isBackchannel(text), false, text)
    }
  })
})

