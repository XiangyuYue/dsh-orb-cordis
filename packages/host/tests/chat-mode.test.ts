import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  DEFAULT_CHAT_MODE,
  parseChatMode,
  renderChatModeBlock,
  renderClockLine,
  renderMemoryBlock,
  syncChatMode,
  syncMemory,
  writeShortMemory,
} from '../src/chat-mode.ts'

function workspace(): string {
  return mkdtempSync(join(tmpdir(), 'orb-chat-mode-'))
}

test('parses missing fields back to the shipped defaults', () => {
  const mode = parseChatMode({})
  assert.equal(mode.enabled, DEFAULT_CHAT_MODE.enabled)
  assert.equal(mode.workspace, '')
  assert.equal(mode.memory, true)
  assert.equal(parseChatMode(null).personaName, DEFAULT_CHAT_MODE.personaName)
})

test('keeps the configured name inside the shipped persona sentence', () => {
  const block = renderChatModeBlock({ ...DEFAULT_CHAT_MODE, personaName: '小鱼' })
  assert.match(block, /你叫「小鱼」/)
  assert.match(block, /dsh-orb-chat:begin/)
  assert.match(block, /dsh-orb-chat:end/)
})

test('writes the marker block once and leaves the rest of AGENTS.md alone', async () => {
  const dir = workspace()
  try {
    writeFileSync(join(dir, 'AGENTS.md'), '# 我自己的规则\n\n别删我。\n', 'utf8')
    const mode = { ...DEFAULT_CHAT_MODE, workspace: dir }
    const first = await syncChatMode(mode)
    assert.equal(first.ok, true)
    const once = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
    assert.match(once, /别删我。/)
    assert.equal(once.split('dsh-orb-chat:begin').length - 1, 1)

    const second = await syncChatMode({ ...mode, personaName: '新名字' })
    assert.equal(second.ok, true)
    const twice = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
    assert.equal(twice.split('dsh-orb-chat:begin').length - 1, 1)
    assert.match(twice, /你叫「新名字」/)
    assert.match(twice, /别删我。/)

    assert.equal(existsSync(join(dir, 'memory/diary.md')), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reports a missing workspace instead of pretending to save', async () => {
  const result = await syncChatMode({ ...DEFAULT_CHAT_MODE, workspace: join(tmpdir(), 'definitely-missing-orb') })
  assert.equal(result.ok, false)
  assert.match(String(result.error), /工作区不存在/)
})

test('disabled mode writes nothing', async () => {
  const dir = workspace()
  try {
    const result = await syncChatMode({ ...DEFAULT_CHAT_MODE, enabled: false, workspace: dir })
    assert.equal(result.ok, true)
    assert.equal(result.skipped, 'disabled')
    assert.equal(existsSync(join(dir, 'AGENTS.md')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('injects the memory files into the prompt and refreshes them each turn', async () => {
  const dir = workspace()
  try {
    // 模版先落盘：注入块不能把「> 说明行」和标题一起带进提示词。
    await syncChatMode({ ...DEFAULT_CHAT_MODE, workspace: dir })
    const first = await syncMemory({ ...DEFAULT_CHAT_MODE, workspace: dir })
    assert.equal(first.ok, true)
    const injected = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
    assert.match(injected, /dsh-orb-memory:begin/)
    assert.match(injected, /## 此刻的处境\n（空）/)
    assert.doesNotMatch(injected, /只写真正了解到的/)

    // 她写下新记忆后，下一轮要能看到。
    writeFileSync(join(dir, 'memory/people.md'), '# 人物印象\n\n> 说明\n\n他叫老岳，做硬件的，讨厌被追问进度。\n')
    const second = await syncMemory({ ...DEFAULT_CHAT_MODE, workspace: dir })
    assert.equal(second.ok, true)
    const refreshed = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
    assert.match(refreshed, /他叫老岳/)
    assert.equal(refreshed.split('dsh-orb-memory:begin').length - 1, 1)
    assert.match(refreshed, /你叫「阿岚」/)

    // 内容没变就不该再写盘。
    const third = await syncMemory({ ...DEFAULT_CHAT_MODE, workspace: dir })
    assert.equal(third.skipped, 'unchanged')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('turning memory off removes the injected block and leaves the persona', async () => {
  const dir = workspace()
  try {
    await syncChatMode({ ...DEFAULT_CHAT_MODE, workspace: dir })
    await syncMemory({ ...DEFAULT_CHAT_MODE, workspace: dir })
    const off = await syncMemory({ ...DEFAULT_CHAT_MODE, workspace: dir, memory: false })
    assert.equal(off.ok, true)
    const text = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
    assert.doesNotMatch(text, /dsh-orb-memory:begin/)
    assert.match(text, /dsh-orb-chat:begin/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('short memory lands in the injected block as the first section', async () => {
  const dir = workspace()
  try {
    await syncChatMode({ ...DEFAULT_CHAT_MODE, workspace: dir })
    await writeShortMemory(dir, '我：今天在调语音识别\n你：那你先试试云端那个。')
    const result = await syncMemory({ ...DEFAULT_CHAT_MODE, workspace: dir })
    assert.equal(result.ok, true)
    const text = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
    // 标题后面会跟「（刚刚 / N 天前更新）」，所以只锁标题开头。
    assert.match(text, /## 最近聊过（短期记忆）[^\n]*\n我：今天在调语音识别\n你：那你先试试云端那个。/)
    // 摘要里的「> 自动生成于」说明行不该跟着进提示词。
    assert.doesNotMatch(text, /自动生成于/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('topic memory keeps its section headings, and the raw diary stops being injected', async () => {
  const dir = workspace()
  try {
    await syncChatMode({ ...DEFAULT_CHAT_MODE, workspace: dir })
    writeFileSync(join(dir, 'memory/MEMORY.md'), [
      '# 长期记忆',
      '',
      '> 这行说明不该进提示词',
      '',
      '## 关于他',
      '',
      '- 2026-11-14 上海那家给 13K，平薪 ✓',
      '- 2026-11-05 这条已被推翻 ✗',
      '',
      '## 🚨 踩过的坑',
      '',
      '- 2026-11-05 preset 写错会让宿主 fatal',
      '',
    ].join('\n'))
    // diary 仍在写，但它已经退出注入集：流水不该每轮喂给模型。
    writeFileSync(join(dir, 'memory/diary.md'), '# 日记\n\n2026-11-14 这条流水不该进提示词\n')

    await syncMemory({ ...DEFAULT_CHAT_MODE, workspace: dir })
    const text = readFileSync(join(dir, 'AGENTS.md'), 'utf8')

    assert.match(text, /## 长期记忆（memory\/MEMORY\.md/)
    assert.match(text, /### 关于他\n- 2026-11-14 上海那家给 13K，平薪/)
    assert.match(text, /### 🚨 踩过的坑\n- 2026-11-05 preset 写错会让宿主 fatal/)
    // `✗` 是已被推翻：留在文件里，但不注入。
    assert.doesNotMatch(text, /这条已被推翻/)
    // 标题下的「>」说明行不跟着进提示词。
    assert.doesNotMatch(text, /这行说明不该进提示词/)
    // diary 整份不进来。
    assert.doesNotMatch(text, /这条流水不该进提示词/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('topic memory keeps the entries written first when the budget runs out', async () => {
  const dir = workspace()
  try {
    await syncChatMode({ ...DEFAULT_CHAT_MODE, workspace: dir })
    const entries = Array.from({ length: 40 }, (_v, index) => `- 第 ${index} 条：${'细节'.repeat(30)}`)
    writeFileSync(join(dir, 'memory/MEMORY.md'), ['# 长期记忆', '', '## 关于他', '', ...entries, ''].join('\n'))

    const block = renderMemoryBlock(dir)
    // 文件顺序就是权重：前面的进得来，后面的挤掉，并如实说明还剩多少条。
    assert.match(block, /第 0 条/)
    assert.doesNotMatch(block, /第 39 条/)
    assert.match(block, /还有 \d+ 条没带进来/)
    assert.ok(block.length < 6000, `注入块不该越做越大，实际 ${block.length}`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('时间感这一行说清现在几点，也说清他多久没说话', () => {
  const now = new Date(2026, 11, 6, 0, 33, 0)
  // 重启后没有上一轮的记录：只给时刻，不编一个「刚刚」出来。
  assert.equal(renderClockLine(now, undefined), '现在是 12月6日 周日 00:33。')
  assert.equal(renderClockLine(now, Number.NaN), '现在是 12月6日 周日 00:33。')
  assert.match(renderClockLine(now, now.getTime() - 30_000), /你上一句刚说完没多久/)
  assert.match(renderClockLine(now, now.getTime() - 20 * 60_000), /20 分钟前/)
  assert.match(renderClockLine(now, now.getTime() - 3 * 3_600_000), /3 小时前/)
  assert.match(renderClockLine(now, now.getTime() - 2 * 24 * 3_600_000), /2 天前/)
})

test('seed 出 sources.md / reading.md，并让 AGENTS.md 知道它们和 read_feed', async () => {
  const dir = workspace()
  try {
    await syncChatMode({ ...DEFAULT_CHAT_MODE, workspace: dir })
    const sources = readFileSync(join(dir, 'memory', 'sources.md'), 'utf8')
    const reading = readFileSync(join(dir, 'memory', 'reading.md'), 'utf8')
    assert.match(sources, /一行一个/)
    assert.match(sources, /URL/)
    // 种子不替她编源。
    assert.doesNotMatch(sources, /https?:\/\//)
    assert.match(reading, /看到：/)
    assert.match(reading, /我想：/)

    const block = renderChatModeBlock(DEFAULT_CHAT_MODE)
    assert.match(block, /memory\/sources\.md/)
    assert.match(block, /memory\/reading\.md/)
    assert.match(block, /read_feed/)
    assert.match(block, /web_fetch/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
