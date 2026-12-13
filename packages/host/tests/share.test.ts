import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { collectFacts, hasInterests, lastReadingCounts, shareUrge } from '../src/share.ts'

/** 本地下午三点：避开凌晨那道刹车，不然每条断言都要先除个二。 */
const now = new Date(2026, 11, 8, 15, 0)
const ago = (hours: number): string => new Date(now.getTime() - hours * 3_600_000).toISOString()
const daysAgo = (days: number): number => now.getTime() - days * 86_400_000
/** 门槛抖动固定在中间：bar = 0.5 的整数倍，断言好读。 */
const midpoint = (): number => 0.5

const note = (day: string): string =>
  `# 读书笔记\n\n- ${day} 看到：一篇讲「软件为什么古怪得离谱」的文章。\n  我想：跟我看到的那块板子是一回事。\n`
const list = '# 兴趣\n\n- 想问问他那块板子上的电容为什么换了\n'

test('只有最后一条读书笔记带「我想」才算动过心', () => {
  assert.equal(lastReadingCounts('- 2026-12-07 看到：一篇文章\n  我想：有点意思\n'), true)
  assert.equal(lastReadingCounts('- 2026-12-07 看到：一篇文章\n'), false)
  assert.equal(lastReadingCounts('还没写'), false)
  // 只认最后一条：前一条写过想法，最后一条只抄了看到的部分，那就不算
  assert.equal(
    lastReadingCounts('- 2026-12-06 看到：旧的\n  我想：以前想的\n- 2026-12-07 看到：新的\n'),
    false,
  )
})

test('清单只看有没有真条目，标题、引用和占位都不算', () => {
  assert.equal(hasInterests(list), true)
  assert.equal(hasInterests('# 兴趣\n\n> 说明\n\n（占位）\n'), false)
  assert.equal(hasInterests(''), false)
})

test('一件事不够：单独一条笔记推不动门槛', () => {
  const share = shareUrge(
    { reading: { text: note('2026-12-08'), touchedAt: now.getTime() - 3_600_000 } },
    { spokenToday: 0, maxPerDay: 2, lastSpokenAt: ago(5), lastUserAt: ago(4) },
    now,
    midpoint,
  )
  assert.equal(share.fuel.length, 1)
  assert.equal(share.urge, 0.3)
  // 他四小时前说过话，门槛降到 0.5 × 0.75
  assert.equal(share.bar, 0.38)
  assert.equal(share.invite, false)
})

test('清单自己有分量，但也推不动门槛', () => {
  const share = shareUrge(
    { interests: { text: list, touchedAt: now.getTime() - 3_600_000 } },
    { spokenToday: 0, maxPerDay: 2, lastSpokenAt: ago(5), lastUserAt: ago(4) },
    now,
    midpoint,
  )
  assert.equal(share.urge, 0.35)
  assert.equal(share.invite, false)
})

test('笔记三天内都算，过了三天就不算', () => {
  const fresh = shareUrge(
    { reading: { text: note('2026-12-06'), touchedAt: daysAgo(2) } },
    { spokenToday: 0, maxPerDay: 2 },
    now,
    midpoint,
  )
  // 两天前的笔记 + 一天没说话
  assert.equal(fresh.fuel.length, 2)
  assert.equal(fresh.urge, 0.5)
  const old = shareUrge(
    { reading: { text: note('2026-12-04'), touchedAt: daysAgo(4) } },
    { spokenToday: 0, maxPerDay: 2 },
    now,
    midpoint,
  )
  assert.equal(old.fuel.length, 1)
  assert.equal(old.urge, 0.2)
})

test('清单不看文件多久没动过——她越主动记，越不能把燃料刷没', () => {
  const context = { spokenToday: 0, maxPerDay: 2, lastSpokenAt: ago(5), lastUserAt: ago(4) }
  const just = shareUrge({ interests: { text: list, touchedAt: now.getTime() - 600_000 } }, context, now, midpoint)
  const stale = shareUrge({ interests: { text: list, touchedAt: daysAgo(10) } }, context, now, midpoint)
  assert.equal(just.urge, 0.35)
  assert.equal(stale.urge, 0.35)
})

test('两件事就够：笔记加上一天没说话，越过门槛', () => {
  const share = shareUrge(
    { reading: { text: note('2026-12-08'), touchedAt: now.getTime() - 3_600_000 } },
    { spokenToday: 0, maxPerDay: 2 },
    now,
    midpoint,
  )
  assert.equal(share.fuel.length, 2)
  assert.equal(share.urge, 0.5)
  assert.equal(share.bar, 0.5)
  assert.equal(share.invite, true)
})

test('他还没回：攒得再多也打个对折', () => {
  const share = shareUrge(
    { reading: { text: note('2026-12-08'), touchedAt: now.getTime() - 3_600_000 } },
    { spokenToday: 0, maxPerDay: 2, lastSpokenAt: ago(2), lastUserAt: ago(6) },
    now,
    midpoint,
  )
  // 0.3 × 0.5（没回）× 0.6（刚说过）
  assert.equal(share.urge, 0.09)
  assert.equal(share.invite, false)
})

test('降频已经收过一次了，分享欲不再重复扣「他没回」', () => {
  const reading = { text: note('2026-12-08'), touchedAt: now.getTime() - 3_600_000 }
  const context = { spokenToday: 0, maxPerDay: 1, lastSpokenAt: ago(30), lastUserAt: ago(31) }
  // 正常作息里：0.5 × 0.5 = 0.25，说不了
  assert.equal(shareUrge({ reading }, context, now, midpoint).urge, 0.25)
  // 已经降成一天一趟：同一个信号不再罚第二遍，0.5 越过门槛
  const quiet = shareUrge({ reading }, { ...context, scheduleQuiet: true }, now, midpoint)
  assert.equal(quiet.urge, 0.5)
  assert.equal(quiet.invite, true)
})

test('凌晨不算分享欲的好时候', () => {
  const night = new Date(2026, 11, 8, 3, 0)
  const share = shareUrge(
    { reading: { text: note('2026-12-08'), touchedAt: night.getTime() - 3_600_000 } },
    { spokenToday: 0, maxPerDay: 2 },
    night,
    midpoint,
  )
  // (0.3 + 0.2) × 0.5
  assert.equal(share.urge, 0.25)
  assert.equal(share.invite, false)
})

test('今天说满了就不再邀请，攒多少都没用', () => {
  const share = shareUrge(
    { reading: { text: note('2026-12-08'), touchedAt: now.getTime() - 3_600_000 } },
    { spokenToday: 2, maxPerDay: 2 },
    now,
    midpoint,
  )
  assert.equal(share.urge, 0)
  assert.equal(share.invite, false)
})

test('collectFacts 读得到就读，读不到就当没有', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orb-share-'))
  assert.deepEqual(collectFacts(dir), {})
  mkdirSync(join(dir, 'memory'), { recursive: true })
  writeFileSync(join(dir, 'memory', 'reading.md'), note('2026-12-08'))
  writeFileSync(join(dir, 'memory', 'interests.md'), list)
  const facts = collectFacts(dir)
  assert.match(facts.reading?.text ?? '', /2026-12-08/)
  assert.match(facts.interests?.text ?? '', /想问的事|电容/)
  assert.ok((facts.reading?.touchedAt ?? 0) > 0)
  assert.ok((facts.interests?.touchedAt ?? 0) > 0)
})
