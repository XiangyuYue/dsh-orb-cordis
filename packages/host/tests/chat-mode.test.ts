import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  DEFAULT_CHAT_MODE,
  MEMORY_FLOOR,
  MEMORY_INJECT_MAX,
  MEMORY_SECTION_MAX,
  MEMORY_TOPIC_BUDGET,
  localDateTime,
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

test('removes the legacy memory block from AGENTS.md instead of duplicating the live snapshot', async () => {
  const dir = workspace()
  try {
    // 模版先落盘：注入块不能把「> 说明行」和标题一起带进提示词。
    await syncChatMode({ ...DEFAULT_CHAT_MODE, workspace: dir })
    const first = await syncMemory({ ...DEFAULT_CHAT_MODE, workspace: dir })
    assert.equal(first.ok, true)
    const clean = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
    // 新版 syncMemory 不再往 AGENTS.md 写记忆；它只由 Orb.memoryPrefix 拼进用户消息。
    assert.doesNotMatch(clean, /dsh-orb-memory:(begin|end)/)
    assert.doesNotMatch(clean, /## 此刻的处境/)
    assert.match(clean, /你叫「阿岚」/)

    // 模拟旧版写进 AGENTS.md 的记忆快照：下一轮同步必须把它摘掉，人设与用户内容不动。
    writeFileSync(join(dir, 'memory/people.md'), '# 人物印象\n\n> 说明\n\n他叫老岳，做硬件的，讨厌被追问进度。\n')
    const legacy = renderMemoryBlock(dir)
    writeFileSync(join(dir, 'AGENTS.md'), `${clean}\n${legacy}\n`, 'utf8')
    assert.match(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), /dsh-orb-memory:begin/)
    const second = await syncMemory({ ...DEFAULT_CHAT_MODE, workspace: dir })
    assert.equal(second.ok, true)
    assert.equal(second.skipped, undefined, 'a removed legacy block is a real change')
    const refreshed = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
    assert.doesNotMatch(refreshed, /dsh-orb-memory:(begin|end)/)
    assert.doesNotMatch(refreshed, /他叫老岳/, 'the stale AGENTS.md copy is gone')
    assert.match(refreshed, /dsh-orb-chat:begin/)
    assert.match(refreshed, /你叫「阿岚」/)
    assert.equal(refreshed.split('dsh-orb-chat:begin').length - 1, 1)
    // 实时快照仍在：people.md 的新内容在 renderMemoryBlock 里立刻可见。
    assert.match(renderMemoryBlock(dir), /他叫老岳/)
    assert.match(renderMemoryBlock(dir), /## 此刻的处境[^\n]*\n（空）/)
    assert.doesNotMatch(renderMemoryBlock(dir), /只写真正了解到的/)

    // 没有旧块时再同步是 no-op，不再写盘。
    const third = await syncMemory({ ...DEFAULT_CHAT_MODE, workspace: dir })
    assert.equal(third.ok, true)
    assert.equal(third.skipped, 'unchanged')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('turning memory off removes a legacy block too and leaves the persona', async () => {
  const dir = workspace()
  try {
    await syncChatMode({ ...DEFAULT_CHAT_MODE, workspace: dir })
    const clean = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
    writeFileSync(join(dir, 'AGENTS.md'), `${clean}\n${renderMemoryBlock(dir)}\n`, 'utf8')
    const off = await syncMemory({ ...DEFAULT_CHAT_MODE, workspace: dir, memory: false })
    assert.equal(off.ok, true)
    const text = readFileSync(join(dir, 'AGENTS.md'), 'utf8')
    assert.doesNotMatch(text, /dsh-orb-memory:begin/)
    assert.match(text, /dsh-orb-chat:begin/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('short memory lands in the live snapshot under its own subsection', async () => {
  const dir = workspace()
  try {
    await syncChatMode({ ...DEFAULT_CHAT_MODE, workspace: dir })
    await writeShortMemory(dir, '我：今天在调语音识别\n你：那你先试试云端那个。')
    const text = renderMemoryBlock(dir)
    // 标题后面会跟「（刚刚 / N 天前更新）」，所以只锁标题开头。
    assert.match(text, /## 最近聊过（短期记忆）[^\n]*\n### 上一个会话的节选\n我：今天在调语音识别\n你：那你先试试云端那个。/)
    // 摘要里的「> 自动生成于」说明行不该跟着进提示词。
    assert.doesNotMatch(text, /自动生成于/)
    // AGENTS.md 不再重复放这份记忆。
    assert.doesNotMatch(readFileSync(join(dir, 'AGENTS.md'), 'utf8'), /今天在调语音识别/)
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

    const text = renderMemoryBlock(dir)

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
    const entries = Array.from({ length: 100 }, (_v, index) => `- 第 ${index} 条：${'细节'.repeat(30)}`)
    writeFileSync(join(dir, 'memory/MEMORY.md'), ['# 长期记忆', '', '## 关于他', '', ...entries, ''].join('\n'))

    const block = renderMemoryBlock(dir)
    // 文件顺序就是权重：前面的进得来，后面的挤掉，并如实说明还剩多少条。
    assert.match(block, /第 0 条/)
    assert.doesNotMatch(block, /第 99 条/)
    assert.match(block, /还有 \d+ 条没带进来/)
    assert.ok(block.length <= MEMORY_INJECT_MAX, `注入块不该超过总预算，实际 ${block.length}`)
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
test('memory budgets are coordinated: floors fit under caps and caps fit under the total', () => {
  assert.equal(MEMORY_SECTION_MAX['MEMORY.md'], MEMORY_TOPIC_BUDGET)
  for (const file of ['state.md', 'short.md', 'people.md', 'MEMORY.md']) {
    assert.ok(MEMORY_FLOOR[file] <= MEMORY_SECTION_MAX[file], `${file} floor must not exceed its cap`)
  }
  const floors = Object.values(MEMORY_FLOOR).reduce((sum, value) => sum + value, 0)
  assert.ok(floors <= MEMORY_INJECT_MAX, `floors ${floors} must fit under ${MEMORY_INJECT_MAX}`)
  assert.ok(MEMORY_INJECT_MAX >= 8000, '1M context should get a real memory budget, not the old 4400')
  assert.ok(MEMORY_SECTION_MAX['short.md'] >= 1800)
  const shortGroups = 900 + 1100
  assert.ok(shortGroups >= MEMORY_SECTION_MAX['short.md'])
})

test('state.md keeps its subsection headings so no bullet is injected as an orphan', () => {
  const dir = workspace()
  mkdirSync(join(dir, 'memory'), { recursive: true })
  try {
    writeFileSync(join(dir, 'memory', 'state.md'), [
      '# 此刻的处境', '',
      '> 上限 1400 字。', '',
      '12-21 他下班前聊了几句。', '',
      '## 工作', '',
      '- 在调 RC 和 CAN。', '',
      '## 手机通道', '',
      '- 已打通；还欠公网回源。', '',
      '## 等他拍板', '',
      '1. 旧 worktree 清不清。', '',
    ].join('\n'))
    const block = renderMemoryBlock(dir)
    assert.match(block, /12-21 他下班前聊了几句。/)
    assert.match(block, /### 工作\n- 在调 RC 和 CAN。/)
    assert.match(block, /### 手机通道\n- 已打通；还欠公网回源。/)
    assert.match(block, /### 等他拍板\n1\. 旧 worktree 清不清。/)
    // 不能出现没有小节主语的裸 bullet：每条带小标题的条目都必须紧跟在自己的标题后面。
    assert.doesNotMatch(block, /\n\n- 已打通/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('short.md keeps both the pending list and the recent digest even when TODO items are long', () => {
  const dir = workspace()
  mkdirSync(join(dir, 'memory'), { recursive: true })
  try {
    const pending = Array.from({ length: 60 }, (_v, index) => `- 未决第 ${index} 条：${'旧事'.repeat(30)}`)
    writeFileSync(join(dir, 'memory', 'short.md'), [
      '# 短期记忆', '',
      '## 还没做完 / 没答的', ...pending, '',
      '## 上一个会话的节选', '',
      '他：最近这一句一定要被记住。', '阿岚：好，记住了。', '',
    ].join('\n'))
    const block = renderMemoryBlock(dir)
    assert.match(block, /### 还没做完 \/ 没答的\n- 未决第 0 条/)
    assert.match(block, /### 上一个会话的节选\n他：最近这一句一定要被记住。\n阿岚：好，记住了。/)
    assert.doesNotMatch(block, /未决第 59 条/)
    assert.ok(block.length <= MEMORY_INJECT_MAX, `block ${block.length} exceeds total budget`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a healthy topic file under the widened budget is injected whole, with no truncation notice', () => {
  const dir = workspace()
  mkdirSync(join(dir, 'memory'), { recursive: true })
  try {
    const sections = ['关于他', '工作与设备', '约定与偏好', '🚨 踩过的坑']
    const body = [
      '# 长期记忆', '',
      '> 硬上限 80 行 / 约 3600 字。', '',
    ]
    for (const [si, title] of sections.entries()) {
      body.push(`## ${title}`, '')
      for (let index = 0; index < 9; index++) {
        body.push(`- 2026-12-${String(10 + si).padStart(2, '0')} ${title}第 ${index} 条：${'蒸过的结论'.repeat(8)}。`)
      }
      body.push('')
    }
    writeFileSync(join(dir, 'memory', 'MEMORY.md'), body.join('\n'))
    const block = renderMemoryBlock(dir)
    assert.match(block, /### 关于他\n- 2026-12-10 关于他第 0 条/)
    assert.match(block, /### 🚨 踩过的坑\n(?:- [^\n]*\n)*?- 2026-12-13 🚨 踩过的坑第 8 条/)
    assert.doesNotMatch(block, /还有 \d+ 条没带进来/)
    assert.ok(block.length <= MEMORY_INJECT_MAX)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('drops undated developer implementation notes but keeps dated pitfalls that mention the same words', () => {
  const dir = workspace()
  mkdirSync(join(dir, 'memory'), { recursive: true })
  try {
    writeFileSync(join(dir, 'memory', 'MEMORY.md'), [
      '# 长期记忆', '',
      '## 🚨 踩过的坑', '',
      '- 记忆快照拼在每条用户消息前，摘要前先剥掉；找标记从快照结尾往后找。', '',
      '- 2026-11-05 preset 写错会让宿主 fatal。', '',
      '- 2026-12-20 记忆快照注入的教训：带日期的踩坑记录要留着。', '',
      '- 2026-12-20 实现备注：这行没有日期前缀，但被那天的事引用了。', '',
    ].join('\n'))
    const block = renderMemoryBlock(dir)
    assert.doesNotMatch(block, /摘要前先剥掉/)
    assert.doesNotMatch(block, /找标记从快照结尾/)
    assert.match(block, /2026-11-05 preset 写错会让宿主 fatal/)
    assert.match(block, /2026-12-20 记忆快照注入的教训/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('short.md stamps local time, not UTC, and archive picks the user line in both old and new labels', async () => {
  const stamp = new Date(2026, 11, 22, 9, 5)
  assert.equal(localDateTime(stamp), '2026-12-22 09:05')

  const cases = [
    { label: '我：用户旧标签这句话', other: '你：助手旧标签这句话', expected: '用户旧标签这句话' },
    { label: '他：我说了这句话但它是正文', other: '阿岚：助手新标签这句话', expected: '我说了这句话但它是正文' },
  ]
  for (const item of cases) {
    const dir = workspace()
    mkdirSync(join(dir, 'memory'), { recursive: true })
    try {
      writeFileSync(join(dir, 'memory', 'short.md'), [
        '# 短期记忆', '',
        '## 还没做完 / 没答的', '（空）', '',
        '## 上一个会话的节选', '', item.label, item.other, '',
      ].join('\n'))
      await writeShortMemory(dir, '他：新的摘要', stamp)
      const short = readFileSync(join(dir, 'memory', 'short.md'), 'utf8')
      assert.match(short, /自动生成于 2026-12-22 09:05/)
      const diary = readFileSync(join(dir, 'memory', 'diary.md'), 'utf8')
      assert.match(diary, new RegExp(`上一段聊到：${item.expected}`))
      const assistantText = item.other.replace(/^[^：]+：/, '')
      assert.ok(!diary.includes(assistantText), 'the assistant line must not be picked as the user clue')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})
