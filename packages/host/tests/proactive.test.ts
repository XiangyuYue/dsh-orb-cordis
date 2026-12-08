import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  DEFAULT_PROACTIVE,
  EMPTY_PROACTIVE_STATE,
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
  wakeTick,
  writeProactiveState,
} from '../src/proactive.ts'

const settings = { enabled: true, windows: ['09:30', '15:00', '21:30'], maxPerDay: 2, skipChance: 0, silentMarker: '（不说话）' }

test('a missing or broken config stays off', () => {
  assert.equal(parseProactive(null).enabled, false)
  assert.equal(parseProactive({ enabled: 'yes' }).enabled, false)
  assert.deepEqual(parseProactive({}).windows, DEFAULT_PROACTIVE.windows)
})

test('keeps only real clock windows and sorts them', () => {
  const parsed = parseProactive({
    enabled: true,
    windows: ['21:30', '9:00', '25:00', '15:00', '08:30-11:00', '22:00-01:00'],
  })
  // 区间照收，跨零点（22:00-01:00）不收：那一趟算今天还是明天说不清。
  assert.deepEqual(parsed.windows, ['08:30-11:00', '15:00', '21:30'])
  assert.equal(parseProactive({ enabled: true, maxPerDay: 99 }).maxPerDay, 6)
  assert.equal(parseProactive({ enabled: true }).skipChance, DEFAULT_PROACTIVE.skipChance)
  assert.equal(parseProactive({ enabled: true, skipChance: 9 }).skipChance, 1)
  assert.equal(parseProactive({ enabled: true, skipChance: -1 }).skipChance, 0)
})

test('单点窗口也给一分钟宽，过了那一分钟就不再醒', () => {
  const fired = new Set<string>()
  const early = new Date(2026, 11, 1, 9, 29, 30)
  const made = wakeTick({ now: early, windows: ['09:30'], fired, skipChance: 0, rand: () => 0.5 })
  assert.equal(made.wake, undefined)
  assert.equal(made.plan?.window, '09:30')
  const at = new Date(made.plan?.at ?? 0)
  assert.equal(at.getHours(), 9)
  assert.equal(at.getMinutes(), 30)
  // 到点了就叫
  assert.equal(wakeTick({ now: at, windows: ['09:30'], fired, plan: made.plan }).wake?.window, '09:30')
  // 这一天已经用过：同一个窗口不再排第二趟
  fired.add('2026-12-01 09:30')
  assert.equal(wakeTick({ now: at, windows: ['09:30'], fired }).plan, undefined)
  // 第二天同一个窗口还能再醒一次
  assert.equal(
    wakeTick({ now: new Date(2026, 11, 2, 9, 29, 0), windows: ['09:30'], fired }).plan?.window,
    '09:30',
  )
})

test('区间窗口：醒来落在那一段里，不是卡在某一分', () => {
  const fired = new Set<string>()
  const made = wakeTick({ now: new Date(2026, 11, 8, 7, 0), windows: ['08:30-11:00'], fired, skipChance: 0, rand: () => 0.5 })
  const at = new Date(made.plan?.at ?? 0)
  assert.equal(at.getHours(), 9)
  assert.equal(at.getMinutes(), 45)
  // 没到点就等着，不动
  assert.equal(
    wakeTick({ now: new Date(2026, 11, 8, 9, 44), windows: ['08:30-11:00'], fired, plan: made.plan }).wake,
    undefined,
  )
  assert.equal(
    wakeTick({ now: at, windows: ['08:30-11:00'], fired, plan: made.plan }).wake?.window,
    '08:30-11:00',
  )
})

test('迟到宽限：半小时内算刚醒，再晚重新挑点，窗口关了才认下这一趟', () => {
  const windows = ['08:30-11:00', '14:00-16:30']
  const fired = new Set<string>()
  const plan = { window: '08:30-11:00', at: new Date(2026, 11, 8, 9, 0).getTime(), skip: false }
  // 晚了十分钟：还是这一趟，直接醒
  assert.equal(wakeTick({ now: new Date(2026, 11, 8, 9, 10), windows, fired, plan }).wake?.at, plan.at)
  // 晚了一个半小时：不在十点半补一句早上好，但这段窗口还开着，余下的时间里重新挑
  const again = wakeTick({ now: new Date(2026, 11, 8, 10, 30), windows, fired, plan, skipChance: 0, rand: () => 0 })
  assert.equal(again.wake, undefined)
  assert.equal(again.plan?.window, '08:30-11:00')
  assert.ok((again.plan?.at ?? 0) >= new Date(2026, 11, 8, 10, 30).getTime())
  // 窗口彻底关了：换下一个窗口
  const later = wakeTick({ now: new Date(2026, 11, 8, 12, 0), windows, fired, plan, skipChance: 0, rand: () => 0.5 })
  assert.equal(later.plan?.window, '14:00-16:30')
})

test('跳过权：宿主可以让她这一趟压根不醒，窗口照样作废', () => {
  const windows = ['08:30-11:00']
  const fired = new Set<string>()
  const made = wakeTick({ now: new Date(2026, 11, 8, 7, 0), windows, fired, skipChance: 1, rand: () => 0.5 })
  assert.equal(made.plan?.skip, true)
  const due = wakeTick({ now: new Date(made.plan?.at ?? 0), windows, fired, plan: made.plan })
  assert.equal(due.skip?.window, '08:30-11:00')
  assert.equal(due.wake, undefined)
})

test('窗口只剩几分钟尾巴就不硬塞，等下一个窗口', () => {
  const fired = new Set<string>()
  // 10:50 才开机：这一段只剩十来分钟，等于「机器一开她就醒」，不是随机作息
  assert.equal(
    wakeTick({
      now: new Date(2026, 11, 8, 10, 50),
      windows: ['08:30-11:00', '14:00-16:30'],
      fired,
      skipChance: 0,
      rand: () => 0.5,
    }).plan?.window,
    '14:00-16:30',
  )
  // 单点窗口本来就窄，不套这条规矩
  assert.equal(
    wakeTick({ now: new Date(2026, 11, 8, 9, 29), windows: ['09:30'], fired, skipChance: 0 }).plan?.window,
    '09:30',
  )
})

test('窗口都用完了就没有下一趟，不会在半夜补一句早上好', () => {
  const fired = new Set(['2026-12-08 08:30-11:00', '2026-12-08 14:00-16:30'])
  const tick = wakeTick({ now: new Date(2026, 11, 8, 17, 0), windows: ['08:30-11:00', '14:00-16:30'], fired })
  assert.equal(tick.plan, undefined)
  assert.equal(tick.wake, undefined)
  assert.equal(tick.skip, undefined)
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
  // 醒来不是打卡：这句要让她知道这一趟可以什么都不做。
  assert.match(text, /不是闹钟叫的/)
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
    plan: { window: '20:30-23:00', at: 1764933000000, skip: false },
    lastSpokenAt: '2026-12-05T13:30:00.000Z',
    lastUserAt: '2026-12-04T12:00:00.000Z',
  })
  const back = readProactiveState(dir)
  assert.equal(back.day, '2026-12-05')
  assert.equal(back.spoken, 1)
  assert.deepEqual(back.fired, ['2026-12-05 21:30'])
  // 排好的那一趟也要跨重启活着，否则每次重建都在同一个窗口里重掷一次
  assert.deepEqual(back.plan, { window: '20:30-23:00', at: 1764933000000, skip: false })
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

test('一天三个窗口各排一趟，醒了就轮下一个', () => {
  const fired = new Set<string>()
  const windows = DEFAULT_PROACTIVE.windows
  const midnight = new Date(2026, 11, 8, 0, 30)
  const first = wakeTick({ now: midnight, windows, fired, skipChance: 0, rand: () => 0.5 })
  assert.equal(first.plan?.window, '08:30-11:00')
  fired.add(`${localDay(midnight)} 08:30-11:00`)
  const second = wakeTick({ now: midnight, windows, fired, skipChance: 0, rand: () => 0.5 })
  assert.equal(second.plan?.window, '14:00-16:30')
  fired.add(`${localDay(midnight)} 14:00-16:30`)
  const third = wakeTick({ now: midnight, windows, fired, skipChance: 0, rand: () => 0.5 })
  assert.equal(third.plan?.window, '20:30-23:00')
  fired.add(`${localDay(midnight)} 20:30-23:00`)
  assert.equal(wakeTick({ now: midnight, windows, fired }).plan, undefined)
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

test('攒够了才把「要不要说」摆到她面前', () => {
  const quiet = renderProactivePrompt(settings, new Date(2026, 11, 8, 15, 0), {
    spokenToday: 0,
    mode: 'normal',
    invite: false,
  })
  assert.match(quiet, /没什么非说不可的/)
  assert.match(quiet, /（不说话）/)
  assert.doesNotMatch(quiet, /攒着还没跟他说/)

  const invite = renderProactivePrompt(settings, new Date(2026, 11, 8, 15, 0), {
    spokenToday: 0,
    mode: 'normal',
    invite: true,
    fuel: ['你今天记了一条读书笔记，还没跟他说过', '你们俩已经一天没说过话了'],
  })
  assert.match(invite, /攒着还没跟他说/)
  assert.match(invite, /读书笔记/)
  assert.match(invite, /一天没说过话/)
  assert.match(invite, /想找他说话就直接说一句/)
  // 分数只进日志，不进她的上下文——她看见数字就会对着数字优化自己
  assert.doesNotMatch(invite, /\d\.\d/)
})
