import assert from 'node:assert/strict'
import test from 'node:test'

import {
  DEFAULT_PROACTIVE,
  dueWindow,
  isSilentReply,
  parseProactive,
  renderProactivePrompt,
} from '../src/proactive.ts'

test('a missing or broken config stays off', () => {
  assert.equal(parseProactive(null).enabled, false)
  assert.equal(parseProactive({ enabled: 'yes' }).enabled, false)
  assert.deepEqual(parseProactive({}).windows, DEFAULT_PROACTIVE.windows)
})

test('keeps only real clock windows and sorts them', () => {
  const settings = parseProactive({ enabled: true, windows: ['21:30', '9:00', '25:00', '15:00'] })
  assert.deepEqual(settings.windows, ['15:00', '21:30'])
  assert.equal(parseProactive({ enabled: true, maxPerDay: 99 }).maxPerDay, 6)
})

test('fires once per window per day and only inside that minute', () => {
  const at = (hour: number, minute: number): Date => new Date(2026, 11, 1, hour, minute, 5)
  const fired = new Set<string>()
  assert.equal(dueWindow(at(9, 30), ['09:30'], fired), '09:30')
  assert.equal(dueWindow(at(9, 31), ['09:30'], fired), undefined)
  fired.add('2026-12-01 09:30')
  assert.equal(dueWindow(at(9, 30), ['09:30'], fired), undefined)
  // 第二天同一个窗口还能再响一次
  assert.equal(dueWindow(new Date(2026, 11, 2, 9, 30, 0), ['09:30'], fired), '09:30')
})

test('the silent marker is recognised with or without punctuation', () => {
  assert.equal(isSilentReply('（不说话）', '（不说话）'), true)
  assert.equal(isSilentReply(' （不说话）。 ', '（不说话）'), true)
  assert.equal(isSilentReply('（不说话）我刚刚在看板子', '（不说话）'), false)
  assert.equal(isSilentReply('', '（不说话）'), false)
})

test('the wake-up prompt carries the clock, the quota and the escape hatch', () => {
  const text = renderProactivePrompt(
    { enabled: true, windows: ['09:30'], maxPerDay: 2, silentMarker: '（不说话）' },
    new Date(2026, 11, 1, 9, 30, 0),
    1,
  )
  assert.match(text, /09:30/)
  assert.match(text, /还剩 1 次/)
  assert.match(text, /（不说话）/)
  assert.match(text, /不是他发的/)
})
