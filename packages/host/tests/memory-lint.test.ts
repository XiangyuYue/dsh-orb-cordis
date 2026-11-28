import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { lintMemory, renderLint } from '../src/memory-lint.ts'

const NOW = new Date(2026, 10, 28, 12, 0)

function workspace(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'orb-lint-'))
  const memory = join(dir, 'memory')
  mkdirSync(memory, { recursive: true })
  const base: Record<string, string> = {
    'MEMORY.md': '# 长期记忆\n\n## 关于他\n\n- 2026-11-25 试用期目标责任书。\n',
    'state.md': '# 此刻的处境\n\n在上班。\n',
    'people.md': '岳翔宇，硬件。\n',
    'short.md': '# 短期记忆\n\n- 等他说。\n',
    'diary.md': '# 日记\n\n2026-11-26 他把自己修好了。\n',
    ...files,
  }
  for (const [name, text] of Object.entries(base)) writeFileSync(join(memory, name), text, 'utf8')
  return dir
}

test('a plain workspace has nothing to report', () => {
  const dir = workspace({})
  try {
    const result = lintMemory(dir, { now: NOW })
    assert.equal(result.ok, true)
    assert.deepEqual(result.findings, [])
    assert.match(renderLint(result), /没有发现问题/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reports a missing long-term memory file as an error', () => {
  const dir = workspace({ 'MEMORY.md': '' })
  try {
    const result = lintMemory(dir, { now: NOW })
    assert.equal(result.ok, false)
    assert.ok(result.findings.some((item) => item.code === 'file-missing' && item.file === 'MEMORY.md'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('catches the plugin injection marker leaking into the text', () => {
  const dir = workspace({
    'MEMORY.md': '# 长期记忆\n\n- 2026-11-28 <!-- dsh-orb-memory:begin --> 这行不该在这里\n',
  })
  try {
    const result = lintMemory(dir, { now: NOW })
    assert.equal(result.ok, false)
    assert.ok(result.findings.some((item) => item.code === 'injected-text'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('catches a phone number, which must never be remembered', () => {
  const dir = workspace({ 'diary.md': '# 日记\n\n2026-11-28 他的手机号是 13812345678。\n' })
  try {
    const result = lintMemory(dir, { now: NOW })
    assert.equal(result.ok, false)
    assert.ok(result.findings.some((item) => item.code === 'forbidden-secret' && /手机号/.test(item.message)))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('flags two entries that say the same thing', () => {
  const dir = workspace({
    'MEMORY.md':
      '# 长期记忆\n\n- 2026-11-26 试用期三条目标没有刻度，要问张龙怎么算过关。\n- 2026-11-26 试用期三条目标没有刻度，要问张龙怎么算过关。\n',
  })
  try {
    const result = lintMemory(dir, { now: NOW })
    assert.equal(result.ok, true)
    assert.ok(result.findings.some((item) => item.code === 'duplicate'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a version number written today has to exist in the diary', () => {
  const unsourced = workspace({
    'MEMORY.md': '# 长期记忆\n\n- 2026-11-28 发了 0.9.9（9ffeb3b）。\n',
  })
  const sourced = workspace({
    'MEMORY.md': '# 长期记忆\n\n- 2026-11-28 发了 0.9.9（9ffeb3b）。\n',
    'diary.md': '# 日记\n\n2026-11-28 要发 0.9.9，提交 9ffeb3b。\n',
  })
  try {
    const bad = lintMemory(unsourced, { now: NOW })
    assert.ok(bad.findings.some((item) => item.code === 'unsourced-token'))
    const good = lintMemory(sourced, { now: NOW })
    assert.ok(!good.findings.some((item) => item.code === 'unsourced-token'))
  } finally {
    rmSync(unsourced, { recursive: true, force: true })
    rmSync(sourced, { recursive: true, force: true })
  }
})

test('an old "not released yet" claim asks to be re-checked', () => {
  const dir = workspace({
    'MEMORY.md': '# 长期记忆\n\n- 2026-11-10 0.6.3 已准备，未打 tag 未发。\n',
  })
  try {
    const result = lintMemory(dir, { now: NOW })
    assert.ok(result.findings.some((item) => item.code === 'stale-claim'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('warns when the long-term memory outgrows the prompt budget', () => {
  const lines = Array.from(
    { length: 130 },
    (_, index) => `- 2026-11-20 往事第 ${index} 条，写得很啰嗦，用来把字数顶上去。`,
  ).join('\n')
  const dir = workspace({ 'MEMORY.md': `# 长期记忆\n\n${lines}\n` })
  try {
    const result = lintMemory(dir, { now: NOW })
    assert.ok(result.findings.some((item) => item.code === 'topic-budget'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the rendered report names the file and line', () => {
  const dir = workspace({
    'MEMORY.md': '# 长期记忆\n\n- 2026-11-28 <!-- dsh-orb-memory:begin --> 混进来了\n',
  })
  try {
    const report = renderLint(lintMemory(dir, { now: NOW }))
    assert.match(report, /MEMORY\.md:3/)
    assert.match(report, /先修 ERROR/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
