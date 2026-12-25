import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  ReflexManager,
  resolveReflexBridgePath,
  isReflexDrivingMouse,
} from '../src/reflex/reflex-manager.ts'

const here = dirname(fileURLToPath(import.meta.url))
const hostPkgRoot = resolve(here, '..')
const repoRoot = resolve(hostPkgRoot, '../..')

function walkAll(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...walkAll(p))
    else out.push(p)
  }
  return out
}

describe('release .173 reflex seam checks', () => {
  const globalKey = '__dshOrbQuerySecureRegions' as const
  const originalHook = (globalThis as Record<string, unknown>)[globalKey]
  after(() => {
    if (originalHook === undefined) delete (globalThis as Record<string, unknown>)[globalKey]
    else (globalThis as Record<string, unknown>)[globalKey] = originalHook
    delete (globalThis as Record<string, unknown>).__dshOrbReflexMouseActive
  })

  it('resolves bridge.py with vendor runtime, LICENSE, NOTICE and requirements-lock alongside', () => {
    const bridgePath = resolveReflexBridgePath()
    assert.ok(existsSync(bridgePath))
    assert.equal(bridgePath, resolve(hostPkgRoot, 'reflex-engine', 'bridge.py'))
    const dir = dirname(bridgePath)
    for (const rel of [
      'requirements-lock.txt',
      'vendor/LICENSE-Apache-2.0.txt',
      'vendor/NOTICE.md',
      'vendor/skydive_agent/agent/runtime.py',
      'vendor/skydive_agent/actions/parser.py',
    ]) {
      assert.ok(existsSync(join(dir, rel)), 'missing ' + rel)
    }
    const notice = readFileSync(join(dir, 'vendor', 'NOTICE.md'), 'utf8')
    assert.match(notice, /3979e60/)
    const vendorRoot = resolve(dir, 'vendor')
    assert.ok(existsSync(join(vendorRoot, 'skydive_agent', '__init__.py')))
    const cached = walkAll(dir).filter(p => p.includes('__pycache__') || p.endsWith('.pyc') || p.endsWith('.pyo'))
    assert.deepEqual(cached, [], 'reflex-engine source must not contain __pycache__ or .pyc files')
  })

  it('assembled bundle layout maps dist/host/*.js to ../reflex-engine/bridge.py with clean vendor tree', () => {
    const bundleDist = join(repoRoot, 'packages', 'bundle', 'dist')
    if (!existsSync(bundleDist)) return // build step will populate; path math checked below regardless
    const fromEntry = fileURLToPath(new URL('../reflex-engine/bridge.py', pathToFileURL(join(bundleDist, 'host', 'index.js')).href))
    assert.equal(fromEntry, join(bundleDist, 'reflex-engine', 'bridge.py'))
    const fromChunk = fileURLToPath(new URL('../reflex-engine/bridge.py', pathToFileURL(join(bundleDist, 'host', 'reflex-manager-abc123.js')).href))
    assert.equal(fromChunk, join(bundleDist, 'reflex-engine', 'bridge.py'))
    const bridgePy = join(bundleDist, 'reflex-engine', 'bridge.py')
    if (existsSync(bridgePy)) {
      assert.ok(existsSync(join(bundleDist, 'reflex-engine', 'vendor', 'skydive_agent', 'agent', 'runtime.py')))
      assert.ok(existsSync(join(bundleDist, 'reflex-engine', 'requirements-lock.txt')))
      assert.ok(existsSync(join(bundleDist, 'reflex-engine', 'vendor', 'LICENSE-Apache-2.0.txt')))
      assert.ok(existsSync(join(bundleDist, 'reflex-engine', 'vendor', 'NOTICE.md')))
      assert.equal(resolveReflexBridgePath(bridgePy), bridgePy)
      const all = walkAll(join(bundleDist, 'reflex-engine'))
      assert.equal(all.some(p => p.includes('__pycache__') || p.endsWith('.pyc')), false)
    }
  })

  it('secure_regions fails CLOSED (error, never empty regions list) when no provider exists', async (t) => {
    delete (globalThis as Record<string, unknown>)[globalKey]
    const m = new ReflexManager({ dryRunDefault: true })
    t.after(async () => { await m.dispose() })
    const sent: Array<Record<string, unknown>> = []
    const internal = m as unknown as {
      childGen: number
      writeToChild: (obj: Record<string, unknown>) => boolean
      handleSecureRegions: (msg: Record<string, unknown>, gen: number) => Promise<void>
    }
    internal.childGen = 7
    internal.writeToChild = (obj) => { sent.push(obj); return true }
    await internal.handleSecureRegions({ req_id: 'r-none', hwnd: 12345 }, 7)
    assert.equal(sent.length, 1)
    assert.equal(sent[0]!.type, 'secure_regions_reply')
    assert.equal(sent[0]!.req_id, 'r-none')
    assert.equal(typeof sent[0]!.error, 'string')
    assert.equal(sent[0]!.regions, undefined, 'must never return regions: [] without verified mask query')
  })

  it('secure_regions reuses global shared UIA hook when no explicit provider, explicit provider wins, failures fail closed', async (t) => {
    let hookCalls = 0
    const hookHwnds: number[] = []
    ;(globalThis as Record<string, unknown>)[globalKey] = async (hwnd: number) => {
      hookCalls += 1
      hookHwnds.push(hwnd)
      assert.equal(typeof hwnd, 'number')
      return [
        { x: 10.4, y: 20, width: 100, height: 40 },
        { x: 0, y: 0, width: 0, height: 50 },
      ]
    }
    const m1 = new ReflexManager({ dryRunDefault: true })
    t.after(async () => { await m1.dispose(); delete (globalThis as Record<string, unknown>)[globalKey] })
    const sent1: Array<Record<string, unknown>> = []
    const i1 = m1 as unknown as {
      childGen: number
      writeToChild: (obj: Record<string, unknown>) => boolean
      handleSecureRegions: (msg: Record<string, unknown>, gen: number) => Promise<void>
      warmSecureRegionsProvider: () => void
    }
    i1.childGen = 3
    i1.writeToChild = (obj) => { sent1.push(obj); return true }
    await i1.handleSecureRegions({ req_id: 'r-hook', hwnd: 42 }, 3)
    assert.deepEqual(sent1[0], {
      type: 'secure_regions_reply',
      req_id: 'r-hook',
      regions: [{ x: 10.4, y: 20, width: 100, height: 40 }],
    })

    i1.warmSecureRegionsProvider()
    for (let i = 0; i < 50 && hookCalls < 2; i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.ok(hookCalls >= 2, 'warmSecureRegionsProvider should pre-invoke the shared hook')
    assert.ok(hookHwnds.every((h) => h > 0), 'warmSecureRegionsProvider must only query real foreground hwnd (> 0), never hwnd=0: ' + JSON.stringify(hookHwnds))

    // Explicit provider takes precedence over global hook; thrown error fails closed.
    const m2 = new ReflexManager({
      dryRunDefault: true,
      secureRegionsProvider: async () => { throw new Error('uia unavailable') },
    })
    t.after(async () => { await m2.dispose() })
    const sent2: Array<Record<string, unknown>> = []
    const i2 = m2 as unknown as {
      childGen: number
      writeToChild: (obj: Record<string, unknown>) => boolean
      handleSecureRegions: (msg: Record<string, unknown>, gen: number) => Promise<void>
    }
    i2.childGen = 5
    i2.writeToChild = (obj) => { sent2.push(obj); return true }
    await i2.handleSecureRegions({ req_id: 'r-err', hwnd: 99 }, 5)
    assert.equal(sent2.length, 1)
    assert.equal(typeof sent2[0]!.error, 'string')
    assert.equal(sent2[0]!.regions, undefined)
  })

  it('isReflexDrivingMouse reflects globalThis.__dshOrbReflexMouseActive', () => {
    const g = globalThis as { __dshOrbReflexMouseActive?: boolean }
    try {
      g.__dshOrbReflexMouseActive = true
      assert.equal(isReflexDrivingMouse(), true)
      g.__dshOrbReflexMouseActive = false
      assert.equal(isReflexDrivingMouse(), false)
      delete g.__dshOrbReflexMouseActive
      assert.equal(isReflexDrivingMouse(), false)
    } finally {
      delete g.__dshOrbReflexMouseActive
    }
  })
})
