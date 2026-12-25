import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { collectEntryIds, parseCordisYaml } from './yaml-helper.mjs'

const bundle = join(import.meta.dirname, '..')
const patchText = readFileSync(join(bundle, 'cordis.patch.yml'), 'utf8')
const patch = await parseCordisYaml(patchText)
const inserted = patch.flatMap(entry => entry.insert ?? [])
const presets = inserted.filter(entry => entry.name === '@deepseek-ai/dsh-agent-preset')
const orb = presets.find(entry => entry.id === 'preset-computer-use')
const plugins = orb.config.plugins
const persona = plugins.find(plugin => plugin.id === 'persona').config.prefix

describe('bundle patch structure', () => {
  it('is valid YAML with unique ids in every mount scope', () => {
    assert.equal(Array.isArray(patch), true)
    const top = inserted.map(entry => entry.id)
    assert.equal(new Set(top).size, top.length, 'top-level ids must be unique')
    for (const preset of presets) {
      const ids = collectEntryIds(preset.config.plugins)
      assert.equal(new Set(ids).size, ids.length, `${preset.id} plugin ids must be unique`)
    }
  })

  it('keeps the real preset names and never registers an illegal chat preset', () => {
    assert.deepEqual(presets.map(entry => entry.config.id), ['computer-use', 'co-watch'])
    assert.equal(presets.some(entry => entry.config.id === 'chat'), false)
    assert.match(orb.config.name, /Computer Use/)
  })

  it('remounts code_agent inside computer-use and leaves the app-level registry outside', () => {
    const ids = plugins.map(plugin => plugin.id)
    const web = ids.indexOf('tool-web')
    const codeAgent = ids.indexOf('tool-code-agent')
    assert.ok(web >= 0 && codeAgent === web + 1, 'tool-code-agent must follow tool-web')
    assert.equal(plugins[codeAgent].name, 'dsh-orb/computer-use/code-agent')
    assert.equal(plugins.some(plugin => plugin.id === 'tool-read-feed'), false)
    assert.equal(patchText.includes('dsh-orb/computer-use/read-feed'), false)
    const registry = inserted.findIndex(entry => entry.id === 'orb-code-agent-registry')
    const firstPreset = inserted.findIndex(entry => entry.id === 'preset-computer-use')
    const host = inserted.findIndex(entry => entry.id === 'orb-host')
    assert.ok(registry > firstPreset && registry < host, 'registry stays app-level, not inside the preset')
    assert.equal(inserted[registry].name, 'dsh-orb/computer-use/code-agent-registry')
  })
})

describe('foreground-secretary persona', () => {
  it('states one foreground secretary and one responsive foreground', () => {
    for (const text of [
      '【你是谁】',
      '你的角色是前台秘书：前台只有你一个',
      '后台可以同时有多个 worker 帮你干活',
      '绝不把即时的桌面操作派给后台 worker 去抢鼠标',
      '闲聊时还是他的朋友阿岚',
      '不用客服腔',
    ]) assert.ok(persona.includes(text), `missing: ${text}`)
  })

  it('offers quick work here and proactively hands heavy work to code_agent', () => {
    for (const text of [
      '几秒内能答的闲聊、看法、记忆问答',
      '调研和深入查资料：要多页检索、读多篇网页或资料并综合判断',
      '写一个项目、写代码，或跨多个文件修改',
      '跑构建、测试、安装软件、长命令',
      '整理生成报告、文档、表格等交付物',
      '预计超过 3~4 次工具调用，或会让他等半分钟以上',
      '别把装软件、构建测试、跨文件开发推回给用户叫他去主窗口',
      '不用等他明说',
    ]) assert.ok(persona.includes(text), `missing: ${text}`)
  })

  it('teaches the real tool parameter names and real working directories', () => {
    for (const text of [
      '`task`（必填，字符串）',
      '`cwd`（新建时必须显式传的绝对目录）',
      '`session_id`（只在续作同一成果时传）',
      '别写成 prompt 或别的字段',
      '目标；验收标准（怎样算做完）；产出放哪（文件路径或明确结论）；约束和不要做什么',
      '`D:\\dsh-home\\dsh_orb`',
      '具体项目写项目真实目录',
      '绝不写盘根',
      'EPERM',
      '不要再改 `cwd`',
    ]) assert.ok(persona.includes(text), `missing: ${text}`)
  })

  it('forbids reciting session ids and requires non-blocking parallel delegation', () => {
    for (const text of [
      '拿到 `code_agent` 回执后',
      '立刻用一句口语告诉他这件事已交给后台在跑',
      '绝对不要念或贴 session id / 会话号',
      '马上结束本轮，把话筒还给他',
      '不循环轮询 `code_agent_status` 刷屏',
      '另起一个新的 `code_agent` 并行跑',
      '不要停掉或挤占还在跑的其他后台任务',
      '另起新会话，不复用旧 `session_id`',
      '`code_agent_status`（不用传参数）',
      '`code_agent_stop` 并传它的 `session_id`',
      '不要问他 id',
    ]) assert.ok(persona.includes(text), `missing: ${text}`)
  })

  it('requires evidence and a short conclusion when a completion notice arrives', () => {
    for (const text of [
      '后台完成会以插件通知回来找你',
      '先快速核实关键产出真实存在、结论有依据',
      '读产物文件头或关键行',
      '别盲信转述',
      '简短结论 + 文件/位置',
      '语音播报最多两句',
      '不贴长报告，不念 session id',
      '简短说一句结论就好',
      '照实说没派成或停了',
    ]) assert.ok(persona.includes(text), `missing: ${text}`)
  })

  it('removes the old stay-in-this-chat limitation and keeps approved GUI rules', () => {
    for (const forbidden of [
      '默认自己干',
      '不把桌面操作派给别的 agent',
      '请用户到主窗口处理',
      '查资料和回答问题都在当前会话完成',
      '要用户到主窗口处理',
      '再说会话 id',
    ]) assert.equal(persona.includes(forbidden), false, `old rule returned: ${forbidden}`)

    for (const kept of [
      '先读文字，不靠看图',
      '先用 `ui_tree`',
      '再用 `ui_act` 按编号操作',
      '放在同一轮里一次发完',
      '严禁调用 `cua_run_code`',
      'frontmost 截图',
      '回复最多两句、约六十个字',
      '记忆可能是错的',
      '没有出处的回答一律不许说',
      '看文件和写记忆文件用 read / write / edit',
    ]) assert.ok(persona.includes(kept), `approved rule lost: ${kept}`)
  })

  it('prefers one act_batch for predictable sequences and bans cua_run_code', () => {
    for (const text of [
      '桌面动作要快、干脆',
      '**2～6 个不需要看中间画面的连续动作，优先一次调用 `act_batch({steps:[...]})` 一口气做完**',
      '不要拆成一轮一个 `click`/`wait` 慢慢磨',
      '只有每一步都必须看上一张新截图才能决定点哪时，才用单步 `click`/`ui_act`',
      '**严禁调用 `cua_run_code`**（该工具已从前台移除）',
      '截图、点击、输入、键鼠、批量连招一律走 `screenshot` / `click` / `act_batch` / `input_text` / `hotkey` / `wait` / `ui_tree` / `ui_act`',
    ]) assert.ok(persona.includes(text), `missing: ${text}`)
  })

  it('teaches act_batch loop and wait_until over blind waits for game loops and animations', () => {
    for (const text of [
      '`loop`',
      '`times: 1..30`',
      '`max_seconds: 1..300`',
      '`max_seconds` 设成 60～180 秒',
      '本地连跑多轮，中间不回模型、最后只回一张图',
      '`action: "wait_until"`',
      '`condition: "still"`',
      '`condition: "change"`',
      '`still_ms`',
      '`timeout_seconds`',
      '`region`',
      '`poll_ms`',
      '满足提前走，超时也会放行继续',
      '普通窗口仍先 `ui_tree`/`ui_act`',
    ]) assert.ok(persona.includes(text), `missing loop/wait_until rule: ${text}`)
  })

  it('asks for plain-text progress instead of the silent progress_update tool', () => {
    for (const text of [
      '**直接用普通文本回复短句**',
      '用户能在悬浮窗看到、能听到',
      '每次一两句就够，别长篇解说刷屏',
      '**绝对不要调用 `progress_update` 工具**',
      '它只会变成一张哑巴工具卡，不上气泡也不出声',
      '每推进一个阶段或每隔约 5～8 个动作就用一句简短口语汇报进展',
      '直接写普通文本，不要用 `progress_update`',
      '用户插话马上停手优先回他',
    ]) assert.ok(persona.includes(text), `missing: ${text}`)
  })

  it('treats game companionship as watching in place unless the user explicitly asks for help playing', () => {
    for (const text of [
      '**持续陪看/陪玩（不抢鼠标）**',
      '陪我打游戏 / 一起打游戏 / 你在旁边陪我',
      '并**立刻结束本回合**',
      '**区分陪伴与代打（重要）**',
      '默认「陪我玩 / 一起打游戏 / 看我玩」都是**他玩、你在旁边陪着看**',
      '**绝不替他点鼠标操作游戏**',
      '只有他明确说「帮我打 / 替我打 / 代肝 / 帮我登录打一局 / 帮我操作电脑做某事」时，你才去用桌面工具动手',
      '**代打时的在场感**',
      '**结束陪看**：用户明确说「停 / 别看了 / 不用陪了 / 先这样」→ 调 `co_watch({action:"stop"})` 并简短确认',
    ]) assert.ok(persona.includes(text), `missing: ${text}`)
    assert.match(persona, /单次看一段用 screen_watch；持续陪着看\/陪玩用下面单独的 co_watch/)
  })

  it('lowers only the fixed post-action wait and keeps compaction and background delegation intact', () => {
    const computerUse = plugins.find(plugin => plugin.id === 'tool-computer-use')
    assert.equal(computerUse.name, 'dsh-orb/computer-use')
    assert.equal(computerUse.config.postActionWaitMs, 400)
    const compaction = plugins.find(plugin => plugin.id === 'compaction')
    const basic = compaction.config.find(plugin => plugin.id === 'compaction-basic')
    const pruner = compaction.config.find(plugin => plugin.id === 'tool-result-pruner')
    assert.equal(basic.config.thresholdRatio, 0.75)
    assert.equal(basic.config.retainRatio, 0.12)
    assert.equal(basic.config.maxTokens, 65536)
    assert.equal(pruner.config.thresholdChars, 65536)
    assert.ok(plugins.some(plugin => plugin.id === 'tool-code-agent' && plugin.name === 'dsh-orb/computer-use/code-agent'))
    for (const text of [
      '【主动交给后台 code_agent 的事（不用等他明说）】',
      '后台可以同时有多个 worker 帮你干活',
      '`code_agent_status`（不用传参数）',
    ]) assert.ok(persona.includes(text), `missing: ${text}`)
  })
})

const standalonePath = join(bundle, '..', 'computer-use', 'presets', 'computer-use', 'agent.cordis.yml')
const standaloneText = readFileSync(standalonePath, 'utf8')
const standalone = await parseCordisYaml(standaloneText)

describe('standalone computer-use preset mirror', () => {

  it('declares no duplicate installed preset and mirrors the bundle compaction and pruner', () => {
    assert.equal(standaloneText.includes('name: \'@deepseek-ai/dsh-agent-preset\''), false)
    const group = standalone.find(entry => entry.id === 'compaction')
    const bundleGroup = plugins.find(plugin => plugin.id === 'compaction')
    for (const id of ['compaction-basic', 'tool-result-pruner']) {
      const here = group.config.find(entry => entry.id === id)
      const shipped = bundleGroup.config.find(entry => entry.id === id)
      assert.deepEqual(here.config, shipped.config, `${id} drifted from the installed bundle preset`)
    }
  })

  it('mirrors the shipped bundle persona verbatim and uses the same post-action wait', () => {
    const standalonePersona = standalone.find(entry => entry.id === 'persona').config.prefix
    assert.equal(standalonePersona, persona, 'standalone persona drifted from the shipped bundle preset')
    for (const text of [
      '前台秘书',
      '后台可以同时有多个 worker',
      'code_agent',
      'task',
      'cwd',
      'session_id',
      '**严禁调用 `cua_run_code`**',
      '**绝对不要调用 `progress_update` 工具**',
      'act_batch({steps:[...]})',
      '**持续陪看/陪玩（不抢鼠标）**',
      '**绝不替他点鼠标操作游戏**',
      'ui_tree',
    ]) {
      assert.ok(standalonePersona.includes(text), `standalone persona missing: ${text}`)
    }
    assert.equal(standalone.find(entry => entry.id === 'tool-computer-use').config.postActionWaitMs, 400)
    assert.equal(standalone.some(entry => entry.id === 'tool-code-agent'), true)
  })
})
