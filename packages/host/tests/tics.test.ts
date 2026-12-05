import assert from 'node:assert/strict'
import test from 'node:test'

import { findTics, renderTicNudge, TIC_MIN_REPLIES } from '../src/tics.ts'

test('三条以下的回复不判口头禅', () => {
  assert.deepEqual(findTics([]), [])
  assert.deepEqual(findTics(['这句话稳']), [])
  assert.deepEqual(findTics(['这句话稳', '这句话稳']), [])
  assert.equal(TIC_MIN_REPLIES, 3)
})

test('同一个说法出现在三条里就点出来，而且点长的那个', () => {
  const tics = findTics(['这句话稳，我认', '你说得对，这句话稳', '这句话稳'])
  assert.ok(tics.includes('这句话稳'), `应该命中「这句话稳」，实际 ${JSON.stringify(tics)}`)
  // 既然整句都命中了，就不必再报它的子串。
  assert.ok(!tics.includes('这句话'), '不该同时报出子串')
})

test('标点和空白不影响判定', () => {
  const tics = findTics(['这句话，稳。', '这句话  稳', '这句话稳'])
  assert.ok(tics.includes('这句话稳'), `实际 ${JSON.stringify(tics)}`)
})

test('各说各的不算口头禅', () => {
  assert.deepEqual(findTics(['今天下雨了', '我想吃火锅', '明天要早起开会']), [])
})

test('只看最近几条：早就戒掉的说法不该再被算进来', () => {
  const old = ['这句话稳', '这句话稳', '这句话稳']
  const fresh = ['今天下雨了', '我想吃火锅', '明天要早起开会', '他在改代码', '外面风很大', '该睡了']
  // 窗口只留最近 6 条：新回复足够多之后，旧的口头禅就被挤出去了。
  assert.deepEqual(findTics([...old, ...fresh]), [])
})

test('提醒写成事实，并交代它不是用户说的', () => {
  assert.equal(renderTicNudge([]), '')
  const text = renderTicNudge(['这句话稳'])
  assert.match(text, /「这句话稳」/)
  assert.match(text, /插件注入/)
  assert.match(text, /换一种说法/)
})
