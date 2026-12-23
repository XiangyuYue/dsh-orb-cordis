import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

const patch = readFileSync(join(import.meta.dirname, '..', 'cordis.patch.yml'), 'utf8')
const observer = patch.split('    - id: preset-co-watch')[1]?.split('    - id: orb-code-agent-registry')[0] ?? ''

describe('co-watch preset composition', () => {
  it('uses a host-driven observer instead of the abandoned main-turn companion loop', () => {
    assert.match(patch, /id: preset-co-watch/)
    assert.match(patch, /id: co-watch/)
    assert.match(patch, /co_watch\(\{action:"start"\}\)/)
    assert.match(patch, /co_watch\(\{action:"stop"\}\)/)
    assert.doesNotMatch(patch, /mode:"companion"/)
    assert.doesNotMatch(patch, /直接再调下一次 `companion`/)
  })

  it('keeps the observer read-only and gives ordinary prose no publication route', () => {
    assert.match(observer, /只调用一次 `screen_watch\(\{seconds:8, quality:"low"\}\)`/)
    assert.match(observer, /没话只输出一行 `SILENT`/)
    assert.match(observer, /有话只输出一行 `SAY: 一句简短口语`/)
    assert.match(observer, /不超过 50 字/)
    assert.match(observer, /不带 Markdown/)
    assert.match(observer, /不自称正在看屏幕/)
    assert.match(observer, /name: 'dsh-orb\/computer-use\/screen-watch'/)
    assert.doesNotMatch(observer, /dsh-tool-fs|dsh-tool-web|dsh-orb\/computer-use'|cua_run_code|click|input_text/)
  })

  it('uses the eight-second low-quality glance instead of the old twelve-second capture', () => {
    assert.equal(observer.includes('seconds:12'), false)
    assert.match(observer, /seconds:8, quality:"low"/)
    assert.match(observer, /平淡无新意就保持安静/)
  })
})

describe('foreground companion triggers and boundaries', () => {
  it('covers both video and game companionship triggers', () => {
    for (const text of ['陪我看', '一起看视频', '陪我玩', '陪我玩会', '看我玩', '陪我打游戏', '一起打游戏', '你在旁边陪我']) {
      assert.ok(patch.includes(text), `missing companion trigger: ${text}`)
    }
  })

  it('defaults to watching without grabbing the mouse and only acts on an explicit request', () => {
    for (const text of [
      '持续陪看/陪玩（不抢鼠标）',
      '他玩、你在旁边陪着看',
      '绝不替他点鼠标操作游戏',
      '只有他明确说「帮我打 / 替我打 / 代肝 / 帮我登录打一局 / 帮我操作电脑做某事」时，你才去用桌面工具动手',
      '并简短确认',
    ]) assert.ok(patch.includes(text), `missing boundary rule: ${text}`)
    assert.match(patch, /立刻结束本回合/)
  })
})
