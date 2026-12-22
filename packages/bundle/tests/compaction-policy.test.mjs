import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseCordisYaml } from './yaml-helper.mjs'

const bundle = join(import.meta.dirname, '..')
const patchText = readFileSync(join(bundle, 'cordis.patch.yml'), 'utf8')
const patch = await parseCordisYaml(patchText)
const inserted = patch.flatMap(entry => entry.insert ?? [])
const orb = inserted.find(entry => entry.id === 'preset-computer-use')
assert.ok(orb, 'preset-computer-use must be declared in the bundle patch')
const compaction = orb.config.plugins.find(plugin => plugin.id === 'compaction')
const basic = compaction.config.find(plugin => plugin.id === 'compaction-basic')
const pruner = compaction.config.find(plugin => plugin.id === 'tool-result-pruner')
const basicConfig = basic.config
const prunerConfig = pruner.config

/** Source formula from installed install 0.3.0-rc.3 compaction-basic/src/config.ts. */
function compactSpec(config, contextWindow, reservedCompletionTokens) {
  const messageBudget = contextWindow - reservedCompletionTokens
  const thresholdTokens = Math.floor(Math.min(
    contextWindow * config.thresholdRatio,
    messageBudget - config.headroomTokens,
  ))
  const retainTokens = Math.floor(messageBudget * config.retainRatio)
  assert.ok(retainTokens < thresholdTokens, 'retain tail must stay below trigger')
  return { thresholdTokens, retainTokens }
}

const MARKER = '\n\n[... tool result middle pruned ...]\n\n'

describe('Orb 1M-safety compaction policy', () => {
  it('targets the 1M safe input ceiling instead of 0.2 / 0.5', async () => {
    assert.match(basic.name, /^@deepseek-ai\/dsh-compaction-basic$/)
    assert.deepEqual(basicConfig, {
      thresholdRatio: 0.75,
      retainRatio: 0.12,
      headroomTokens: 0,
      maxTokens: 65536,
    })
    const flash = compactSpec(basicConfig, 1_048_576, 256_000)
    assert.deepEqual(flash, { thresholdTokens: 786_432, retainTokens: 95_109 })
    // W - O = 792,576 is the safe ceiling. The old 0.2 policy fired at 209,715.
    assert.ok(flash.thresholdTokens <= 1_048_576 - 256_000 - basicConfig.headroomTokens)
    assert.ok(flash.thresholdTokens >= 750_000 && flash.thresholdTokens <= 790_000)
    assert.notEqual(flash.thresholdTokens, 209_715)
    assert.equal(Math.floor(1_048_576 * 0.5), 524_288)
  })

  it('scales safely for a smaller 256K / 32K-output route', () => {
    const small = compactSpec(basicConfig, 262_144, 32_768)
    assert.deepEqual(small, { thresholdTokens: 196_608, retainTokens: 27_525 })
    assert.ok(small.thresholdTokens <= 262_144 - 32_768)
    assert.ok(small.retainTokens < small.thresholdTokens)
  })

  it('keeps the source constraints on ratios, retention and explicit maxTokens', () => {
    assert.ok(basicConfig.thresholdRatio > 0 && basicConfig.thresholdRatio <= 1)
    assert.ok(basicConfig.retainRatio > 0 && basicConfig.retainRatio < basicConfig.thresholdRatio)
    assert.ok(Number.isInteger(basicConfig.headroomTokens) && basicConfig.headroomTokens >= 0)
    assert.ok(Number.isInteger(basicConfig.maxTokens) && basicConfig.maxTokens > 0)
    assert.equal(basicConfig.maxTokens, 65536, 'headroomTokens: 0 requires an explicit positive summary cap')
  })

  it('widens the per-result pruner without allowing an unbounded output', () => {
    assert.deepEqual(prunerConfig, { thresholdChars: 65536, headChars: 49152, tailChars: 8192 })
    assert.ok(prunerConfig.thresholdChars > 8192, 'old 8192 cut ordinary UIA trees and web pages')
    const emitted = prunerConfig.headChars + Array.from(MARKER).length + prunerConfig.tailChars
    assert.equal(Array.from(MARKER).length, 39)
    assert.equal(emitted, 57_383)
    assert.ok(emitted <= prunerConfig.thresholdChars, 'head + marker + tail must fit the threshold')
    assert.ok(prunerConfig.headChars < prunerConfig.thresholdChars, 'an extreme output must lose its middle')
    assert.ok(prunerConfig.headChars > prunerConfig.tailChars, 'keep a larger leading body than trailing tail')
  })
})

/** Resolve the real package from an ordinary node_modules when one is available. */
async function probeDirect() {
  const anchors = [process.env.DSH_PROFILE_DIR, process.env.DSH_INSTALL_DIR === undefined ? undefined : join(process.env.DSH_INSTALL_DIR, '..'), bundle].filter(Boolean)
  for (const anchor of anchors) {
    try {
      const req = createRequire(join(anchor, 'package.json'))
      const manifestPath = req.resolve('@deepseek-ai/dsh-compaction-basic/package.json')
      if (manifestPath.includes('.asar')) continue
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
      // An older unpacked profile copy (e.g. 0.1.5-rc.3) is not the running installation.
      if (!/^0\.3\./.test(manifest.version)) continue
      const mod = await import(pathToFileURL(join(dirname(manifestPath), 'lib', 'index.js')).href)
      const prunerManifest = req.resolve('@deepseek-ai/dsh-compaction-tool-result-pruner/package.json')
      const prunerMod = await import(pathToFileURL(join(dirname(prunerManifest), 'lib', 'index.js')).href)
      return { version: manifest.version, Schema: mod.BasicCompactionEngine.Config, resolvePruner: prunerMod.resolveConfig }
    } catch { /* this anchor has no unpacked package; try the next */ }
  }
  return undefined
}

/** Validate through the running Desktop install's real packages via Electron-as-Node. */
function probeInstalledRuntime() {
  const executable = process.env.DSH_NODE_EXECUTABLE
  const install = process.env.DSH_INSTALL_DIR
  if (!executable || !install || !existsSync(executable) || !existsSync(install)) return undefined
  const script = [
    '(async () => {',
    "  const { readFileSync } = await import('node:fs');",
    "  const { join } = await import('node:path');",
    "  const { pathToFileURL } = await import('node:url');",
    '  const install = process.env.ORB_DSH_INSTALL_DIR;',
    "  const basicDir = join(install, 'node_modules', '@deepseek-ai', 'dsh-compaction-basic');",
    "  const basic = await import(pathToFileURL(join(basicDir, 'lib', 'index.js')).href);",
    "  const Schema = basic.BasicCompactionEngine.Config;",
    "  if (typeof Schema !== 'function') throw new Error('Config schema is not callable');",
    "  const prunerDir = join(install, 'node_modules', '@deepseek-ai', 'dsh-compaction-tool-result-pruner');",
    "  const pruner = await import(pathToFileURL(join(prunerDir, 'lib', 'index.js')).href);",
    '  const input = JSON.parse(process.env.ORB_COMPACTION_CONFIG);',
    '  const parsed = Schema(input);',
    '  let invalidMessage = null;',
    "  try { Schema({ ...input, thresholdRatio: 'not-a-number' }); } catch (error) { invalidMessage = error instanceof Error ? error.message : String(error); }",
    '  const prunerParsed = pruner.resolveConfig(JSON.parse(process.env.ORB_PRUNER_CONFIG));',
    '  let prunerInvalidMessage = null;',
    "  try { pruner.resolveConfig({ thresholdChars: 10, headChars: 10, tailChars: 10 }); } catch (error) { prunerInvalidMessage = error instanceof Error ? error.message : String(error); }",
    "  const version = JSON.parse(readFileSync(join(basicDir, 'package.json'), 'utf8')).version;",
    "  console.log('ORB_SCHEMA_RESULT=' + JSON.stringify({ version, parsed, invalidMessage, prunerParsed, prunerInvalidMessage }));",
    "})().catch(error => { console.error(error); process.exit(1) });",
  ].join('\n')
  const run = spawnSync(executable, ['-e', script], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      ORB_DSH_INSTALL_DIR: install,
      ORB_COMPACTION_CONFIG: JSON.stringify(basicConfig),
      ORB_PRUNER_CONFIG: JSON.stringify(prunerConfig),
    },
    encoding: 'utf8',
    timeout: 60_000,
  })
  assert.equal(run.status, 0, run.stderr || run.stdout)
  const line = run.stdout.split(/\r?\n/).find(entry => entry.startsWith('ORB_SCHEMA_RESULT='))
  assert.ok(line, 'the installed package probe must print its result')
  return JSON.parse(line.slice('ORB_SCHEMA_RESULT='.length))
}

const direct = await probeDirect()
const runtime = direct === undefined ? probeInstalledRuntime() : undefined
const validatedBy = direct !== undefined ? 'unpacked node_modules' : runtime !== undefined ? 'Desktop app.asar via Electron-as-Node' : undefined

describe('real installed compaction schemas', () => {
  it('accepts the preset compaction and pruner configs', { skip: validatedBy === undefined ? 'no installed DSH compaction packages in this environment' : false }, () => {
    if (direct !== undefined) {
      const parsed = direct.Schema(basicConfig)
      assert.equal(parsed.thresholdRatio, 0.75)
      assert.equal(parsed.retainRatio, 0.12)
      assert.equal(parsed.headroomTokens, 0)
      assert.equal(parsed.maxTokens, 65536)
      assert.throws(() => direct.Schema({ ...basicConfig, thresholdRatio: 'not-a-number' }))
      assert.deepEqual(direct.resolvePruner(prunerConfig), prunerConfig)
      assert.throws(() => direct.resolvePruner({ thresholdChars: 10, headChars: 10, tailChars: 10 }))
      assert.match(direct.version, /^0\.3\./)
      return
    }
    assert.match(runtime.version, /^0\.3\./)
    assert.equal(runtime.parsed.thresholdRatio, 0.75)
    assert.equal(runtime.parsed.retainRatio, 0.12)
    assert.equal(runtime.parsed.headroomTokens, 0)
    assert.equal(runtime.parsed.maxTokens, 65536)
    assert.deepEqual(runtime.parsed.modelPolicies, [])
    assert.match(runtime.invalidMessage, /expected number/)
    assert.deepEqual(runtime.prunerParsed, prunerConfig)
    assert.match(runtime.prunerInvalidMessage, /must be at most/)
  })
})
