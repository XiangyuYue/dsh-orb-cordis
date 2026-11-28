import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  DIARY_AUTO_PER_DAY_MAX,
  DIARY_TEXT_MAX,
  appendDiaryEntry,
  diaryLineFor,
  localDate,
} from '../src/chat-mode.ts'

function workspace(): string {
  const dir = mkdtempSync(join(tmpdir(), 'orb-diary-'))
  mkdirSync(join(dir, 'memory'), { recursive: true })
  return dir
}

function diaryOf(dir: string): string {
  return readFileSync(join(dir, 'memory', 'diary.md'), 'utf8')
}

test('writes one dated line carrying what he actually said', async () => {
  const dir = workspace()
  try {
    const now = new Date(2026, 10, 28, 22, 30)
    const result = await appendDiaryEntry(dir, '准备发布0.6.4了，你可以去github看我修了多少条漏洞', now)
    assert.equal(result, 'written')
    const text = diaryOf(dir)
    assert.match(text, /^# 日记/)
    assert.match(text, /2026-11-28 他：准备发布0\.6\.4了/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('uses the local calendar day, not UTC', () => {
  // 凌晨 0:30 在东八区是「今天」，`toISOString()` 会把它算成前一天。
  const early = new Date(2026, 10, 28, 0, 30)
  assert.equal(localDate(early), '2026-11-28')
  assert.match(diaryLineFor('这句话有六个字以上', early), /^2026-11-28 /)
})

test('skips short noise and our own injected text', async () => {
  const dir = workspace()
  try {
    const now = new Date(2026, 10, 28, 12, 0)
    assert.equal(await appendDiaryEntry(dir, '嗯', now), 'skipped')
    assert.equal(await appendDiaryEntry(dir, '在吗', now), 'skipped')
    assert.equal(
      await appendDiaryEntry(dir, 'Background Code agent session session-1 finished this task: 修bug', now),
      'skipped',
    )
    assert.equal(
      await appendDiaryEntry(dir, '<!-- dsh-orb-memory:begin --> 记忆快照 这里是记忆', now),
      'skipped',
    )
    assert.equal(
      await appendDiaryEntry(dir, 'You have made a run of tool calls without reporting progress', now),
      'skipped',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('does not write the same line twice in one day', async () => {
  const dir = workspace()
  try {
    const now = new Date(2026, 10, 28, 12, 0)
    assert.equal(await appendDiaryEntry(dir, '这块板框怎么闭环比较好', now), 'written')
    assert.equal(await appendDiaryEntry(dir, '这块板框怎么闭环比较好', now), 'duplicate')
    assert.equal(diaryOf(dir).split('这块板框').length - 1, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('stops at the daily cap instead of flooding the diary', async () => {
  const dir = workspace()
  try {
    const now = new Date(2026, 10, 28, 12, 0)
    for (let index = 0; index < DIARY_AUTO_PER_DAY_MAX; index++) {
      assert.equal(await appendDiaryEntry(dir, `第 ${index} 条不太一样的话，用来占满当天的额度`, now), 'written')
    }
    assert.equal(await appendDiaryEntry(dir, '再多一条就该被挡住了，今天是记不下的', now), 'capped')
    const today = diaryOf(dir)
      .split('\n')
      .filter((line) => line.startsWith('2026-11-28 '))
    assert.equal(today.length, DIARY_AUTO_PER_DAY_MAX)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('truncates a long message instead of pasting a wall of text', async () => {
  const dir = workspace()
  try {
    const now = new Date(2026, 10, 28, 12, 0)
    const long = '这是一句特别长的话'.repeat(20)
    await appendDiaryEntry(dir, long, now)
    const line = diaryOf(dir)
      .split('\n')
      .find((item) => item.startsWith('2026-11-28 '))
    assert.ok(line)
    const content = line.slice(line.indexOf('：') + 1)
    assert.equal(content.length, DIARY_TEXT_MAX + 1)
    assert.ok(content.endsWith('…'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('keeps the existing diary when appending', async () => {
  const dir = workspace()
  try {
    writeFileSync(join(dir, 'memory', 'diary.md'), '# 日记\n\n2026-11-26 他把自己修好了。\n', 'utf8')
    await appendDiaryEntry(dir, '今天把板子看了一遍，板框没闭环', new Date(2026, 10, 28, 12, 0))
    const text = diaryOf(dir)
    assert.match(text, /2026-11-26 他把自己修好了。/)
    assert.match(text, /2026-11-28 他：今天把板子看了一遍/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
