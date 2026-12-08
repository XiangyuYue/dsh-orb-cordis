import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { collectFacts, hasInterests, lastReadingCounts, shareUrge } from '../src/share.ts'

/** 本地下午三点：避开凌晨那道刹车，不然每条断言都要先除个二。 */
const now = new Date(2026, 11, 8, 15, 0)
const ago = (hours: number): string => new Date(now.getTime() - hours * 3_600_000).toISOString()
/** 门槛抖动固定在中间：bar = 0.5 的整数倍，断言好读。 */
const midpoint = (): number => 0.5

const note = (day: string): string =>
  `# 读书笔记\n\n- ${day} 看到：一篇讲「软件为什么古怪得离谱」的文章。\n  我想：跟我看到的那块板子是一回事。\n`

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
  assert.equal(hasInterests('# 兴趣\n\n> 说明\n\n- 想问问他那块板子上的电容\n'), true)
  assert.equal(hasInterests('# 兴趣\n\n> 说明\n\n（占位）\n'), false)
  assert.equal(hasInterests(''), false)
})

test('一件事不够：单独一条笔记推不动门槛', () => {
  const reading = { text: note('2026-12-08'), touchedAt: now.getTime() - 3_600_000 }
  const reading_ = shareUrge(
    { reading },
    { spokenToday: 0, maxPerDay: 2, lastSpokenAt: ago(5), lastUserAt: ago(4) },
    now,
    midpoint,
  )
  assert.equal(reading_.fuel.length, 1)
  assert.equal(reading_.urge, 0.35)
  // 他四小时前说过话，门槛降到 0.5 × 0.75
  assert.equal(reading_.bar, 0.38)
  assert.equal(reading_.invite, false)
})

test('两件事就够：笔记加上一天没说话，越过门槛', () => {
  const reading = { text: note('2026-12-08'), touchedAt: now.getTime() - 3_600_000 }
  const share = shareUrge({ reading }, { spokenToday: 0, maxPerDay: 2 }, now, midpoint)
  assert.equal(share.fuel.length, 2)
  assert.equal(share.urge, 0.55)
  assert.equal(share.bar, 0.5)
  assert.equal(share.invite, true)
})

test('他还没回：攒得再多也打个对折', () => {
  const reading = { text: note('2026-12-08'), touchedAt: now.getTime() - 3_600_000 }
  const share = shareUrge(
    { reading },
    { spokenToday: 0, maxPerDay: 2, lastSpokenAt: ago(2), lastUserAt: ago(6) },
    now,
    midpoint,
  )
  // 0.35 × 0.5（没回）× 0.6（刚说过）
  assert.equal(share.urge, 0.11)
  assert.equal(share.invite, false)
})

test('降频已经收过一次了，分享欲不再重复扣「他没回」', () => {
  const reading = { text: note('2026-12-08'), touchedAt: now.getTime() - 3_600_000 }
  const context = { spokenToday: 0, maxPerDay: 1, lastSpokenAt: ago(30), lastUserAt: ago(31) }
  // 正常作息里：0.55 × 0.5 = 0.28，说不了
  assert.equal(shareUrge({ reading }, context, now, midpoint).urge, 0.28)
  // 已经降成一天一趟：同一个信号不再罚第二遍，0.55 越过门槛
  const quiet = shareUrge({ reading }, { ...context, scheduleQuiet: true }, now, midpoint)
  assert.equal(quiet.urge, 0.55)
  assert.equal(quiet.invite, true)
})

test('凌晨不算分享欲的好时候', () => {
  const night = new Date(2026, 11, 8, 3, 0)
  const reading = { text: note('2026-12-08'), touchedAt: night.getTime() - 3_600_000 }
  const share = shareUrge({ reading }, { spokenToday: 0, maxPerDay: 2 }, night, midpoint)
  // (0.35 + 0.2) × 0.5
  assert.equal(share.urge, 0.28)
  assert.equal(share.invite, false)
})

test('今天说满了就不再邀请，攒多少都没用', () => {
  const reading = { text: note('2026-12-08'), touchedAt: now.getTime() - 3_600_000 }
  const share = shareUrge({ reading }, { spokenToday: 2, maxPerDay: 2 }, now, midpoint)
  assert.equal(share.urge, 0)
  assert.equal(share.invite, false)
})

test('清单上挂了三天没问出口的，算一件', () => {
  const text = '# 兴趣\n\n- 想问问他那块板子上的电容为什么换了\n'
  const stale = shareUrge(
    { interests: { text, touchedAt: now.getTime() - 4 * 86_400_000 } },
    { spokenToday: 0, maxPerDay: 2 },
    now,
    midpoint,
  )
  // 挂着的清单 + 一天没说话
  assert.equal(stale.fuel.length, 2)
  const fresh = shareUrge(
    { interests: { text, touchedAt: now.getTime() - 3_600_000 } },
    { spokenToday: 0, maxPerDay: 2 },
    now,
    midpoint,
  )
  assert.equal(fresh.fuel.length, 1)
})

test('collectFacts 读得到就读，读不到就当没有', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orb-share-'))
  assert.deepEqual(collectFacts(dir), {})
  mkdirSync(join(dir, 'memory'), { recursive: true })
  writeFileSync(join(dir, 'memory', 'reading.md'), note('2026-12-08'))
  writeFileSync(join(dir, 'memory', 'interests.md'), '- 一件想问的事\n')
  const facts = collectFacts(dir)
  assert.match(facts.reading?.text ?? '', /2026-12-08/)
  assert.match(facts.interests?.text ?? '', /想问的事/)
  assert.ok((facts.reading?.touchedAt ?? 0) > 0)
  assert.ok((facts.interests?.touchedAt ?? 0) > 0)
})
