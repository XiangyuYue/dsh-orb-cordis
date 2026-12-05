import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  DEFAULT_PROACTIVE,
  EMPTY_PROACTIVE_STATE,
  dueWindow,
  isSilentReply,
  localDay,
  localDayIndex,
  parseProactive,
  proactiveCadence,
  quietDays,
  readInterests,
  readProactiveState,
  renderProactivePrompt,
  unanswered,
  writeProactiveState,
} from '../src/proactive.ts'

const settings = { enabled: true, windows: ['09:30', '15:00', '21:30'], maxPerDay: 2, silentMarker: '（不说话）' }

test('a missing or broken config stays off', () => {
  assert.equal(parseProactive(null).enabled, false)
  assert.equal(parseProactive({ enabled: 'yes' }).enabled, false)
  assert.deepEqual(parseProactive({}).windows, DEFAULT_PROACTIVE.windows)
})

test('keeps only real clock windows and sorts them', () => {
  const parsed = parseProactive({ enabled: true, windows: ['21:30', '9:00', '25:00', '15:00'] })
  assert.deepEqual(parsed.windows, ['15:00', '21:30'])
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

test('「他没回」只认时间先后，不认次数', () => {
  const now = new Date(2026, 11, 5, 21, 30, 0)
  assert.equal(unanswered({ ...EMPTY_PROACTIVE_STATE }), false)
  assert.equal(unanswered({ ...EMPTY_PROACTIVE_STATE, lastSpokenAt: new Date(2026, 11, 5, 21, 0).toISOString() }), true)
  assert.equal(
    unanswered({
      ...EMPTY_PROACTIVE_STATE,
      lastSpokenAt: new Date(2026, 11, 5, 21, 0).toISOString(),
      lastUserAt: new Date(2026, 11, 5, 22, 0).toISOString(),
    }),
    false,
  )
  assert.equal(quietDays(undefined, now), 0)
  assert.equal(quietDays(new Date(2026, 11, 2, 21, 30).toISOString(), now), 3)
  assert.equal(quietDays('nonsense', now), 0)
})

test('he answered: the schedule is untouched', () => {
  const now = new Date(2026, 11, 5, 21, 30, 0)
  const cadence = proactiveCadence(
    settings,
    {
      ...EMPTY_PROACTIVE_STATE,
      lastSpokenAt: new Date(2026, 11, 5, 9, 30).toISOString(),
      lastUserAt: new Date(2026, 11, 5, 10, 0).toISOString(),
    },
    now,
  )
  assert.equal(cadence.mode, 'normal')
  assert.deepEqual(cadence.windows, settings.windows)
  assert.equal(cadence.maxPerDay, 2)
  assert.equal(cadence.skipToday, false)
})

test('他还没回：收到每天最后那个窗口、只留一次', () => {
  const now = new Date(2026, 11, 5, 21, 30, 0)
  const cadence = proactiveCadence(
    settings,
    { ...EMPTY_PROACTIVE_STATE, lastSpokenAt: new Date(2026, 11, 5, 9, 30).toISOString() },
    now,
  )
  assert.equal(cadence.mode, 'unanswered')
  assert.deepEqual(cadence.windows, ['21:30'])
  assert.equal(cadence.maxPerDay, 1)
  assert.equal(cadence.skipToday, false)
})

test('他好几天没出声：再降到隔天叫一次', () => {
  const now = new Date(2026, 11, 10, 21, 30, 0)
  const cadence = proactiveCadence(settings, {
    ...EMPTY_PROACTIVE_STATE,
    lastSpokenAt: new Date(2026, 11, 5, 21, 30).toISOString(),
    lastUserAt: new Date(2026, 11, 4, 20, 0).toISOString(),
  }, now)
  assert.equal(cadence.mode, 'quiet')
  assert.deepEqual(cadence.windows, ['21:30'])
  assert.equal(cadence.maxPerDay, 1)
  // 隔天：单双日由本地日期序号决定，这里只断言它跟那个规则一致，不写死某一天。
  assert.equal(cadence.skipToday, localDayIndex(now) % 2 !== 0)
})

test('the wake-up prompt carries the clock, the quota and the escape hatch', () => {
  const text = renderProactivePrompt(settings, new Date(2026, 11, 1, 9, 30, 0), {
    spokenToday: 1,
    mode: 'normal',
    lastUserAt: new Date(2026, 11, 1, 7, 30, 0).toISOString(),
  })
  assert.match(text, /09:30/)
  assert.match(text, /还剩 1 次/)
  assert.match(text, /（不说话）/)
  assert.match(text, /不是他发的/)
  assert.match(text, /2 小时前/)
  // 收手的时候要带上这句事实，不然「他还没回」是我在心里替她判断的。
  assert.doesNotMatch(text, /他没回过/)
})

test('an unanswered attempt is stated as a fact, and the interests ride along', () => {
  const text = renderProactivePrompt(settings, new Date(2026, 11, 5, 21, 30, 0), {
    spokenToday: 1,
    mode: 'unanswered',
    lastUserAt: new Date(2026, 11, 4, 20, 0).toISOString(),
    lastSpokenAt: new Date(2026, 11, 5, 9, 30, 0).toISOString(),
    interests: '- 想问他那块板子上的电容为什么换了\n- 想知道他为什么总在凌晨写代码',
  })
  assert.match(text, /他没回过/)
  assert.match(text, /兴趣清单/)
  assert.match(text, /那块板子上的电容/)
  assert.match(text, /凌晨写代码/)
})

test('the schedule state survives a restart, and a broken file does not crash it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orb-proactive-'))
  assert.deepEqual(readProactiveState(dir), { ...EMPTY_PROACTIVE_STATE })
  writeProactiveState(dir, {
    day: '2026-12-05',
    fired: ['2026-12-05 21:30'],
    spoken: 1,
    lastSpokenAt: '2026-12-05T13:30:00.000Z',
    lastUserAt: '2026-12-04T12:00:00.000Z',
  })
  const back = readProactiveState(dir)
  assert.equal(back.day, '2026-12-05')
  assert.equal(back.spoken, 1)
  assert.deepEqual(back.fired, ['2026-12-05 21:30'])
  assert.equal(back.lastSpokenAt, '2026-12-05T13:30:00.000Z')
  assert.equal(back.lastUserAt, '2026-12-04T12:00:00.000Z')
  writeFileSync(join(dir, 'orb-proactive-state.json'), '{ not json')
  assert.deepEqual(readProactiveState(dir), { ...EMPTY_PROACTIVE_STATE })
})

test('the interest list is cleaned before it goes into the prompt', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orb-interest-'))
  mkdirSync(join(dir, 'memory'), { recursive: true })
  writeFileSync(
    join(dir, 'memory', 'interests.md'),
    '# 兴趣\n\n> 说明：还没问出口的。\n\n（占位）\n\n- 想问他那个板子上的电容\n- 想知道他为什么总在凌晨写代码\n',
  )
  const text = readInterests(dir)
  assert.match(text, /那块|板子上的电容/)
  assert.match(text, /凌晨写代码/)
  assert.doesNotMatch(text, /# 兴趣/)
  assert.doesNotMatch(text, /^>/m)
  assert.doesNotMatch(text, /（占位）/)
  assert.equal(readInterests(join(dir, 'missing')), '')
})

test('every window still fires on its own minute even when the day is long', () => {
  const fired = new Set<string>()
  const day = new Date(2026, 11, 5)
  for (const window of settings.windows) {
    const [hour, minute] = window.split(':').map(Number)
    const now = new Date(day)
    now.setHours(hour ?? 0, minute ?? 0, 0, 0)
    assert.equal(dueWindow(now, settings.windows, fired), window)
    fired.add(`${localDay(now)} ${window}`)
  }
  assert.equal(fired.size, 3)
})

test('自处时间给的是读东西的选项，不是打卡要求', () => {
  const text = renderProactivePrompt(settings, new Date(2026, 11, 6, 15, 0, 0), {
    spokenToday: 0,
    mode: 'normal',
  })
  assert.match(text, /read_feed/)
  assert.match(text, /web_fetch/)
  assert.match(text, /memory\/reading\.md/)
  assert.match(text, /不用汇报/)
  assert.match(text, /更不要把新闻抄一遍/)
})
