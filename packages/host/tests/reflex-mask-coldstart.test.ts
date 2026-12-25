import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, resolve, delimiter } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dshHomePath } from '@deepseek-ai/dsh-home-paths'
import { ReflexManager, resolveReflexPython, type SecureRegionRect } from '../src/reflex/reflex-manager.ts'

const here = dirname(fileURLToPath(import.meta.url))
const bridgeDir = resolve(here, '..', 'reflex-engine')
const vendorDir = join(bridgeDir, 'vendor')

function walkAll(dir: string): string[] {
  const out: string[] = []
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name)
    if (e.isDirectory()) out.push(...walkAll(p))
    else out.push(p)
  }
  return out
}
const fakeBridgePy = [
  "import sys, json",
  "while True:",
  "    raw = sys.stdin.readline()",
  "    if not raw:",
  "        break",
  "    raw = raw.strip()",
  "    if not raw:",
  "        continue",
  "    m = json.loads(raw)",
  "    cmd = m.get(\"cmd\")",
  "    if cmd == \"hello\":",
  "        sys.stdout.write(json.dumps({\"type\":\"reply\",\"id\":m[\"id\"],\"ok\":True,\"ready\":True}) + chr(10))",
  "        sys.stdout.flush()",
  "    elif cmd == \"start\":",
  "        sys.stdout.write(json.dumps({\"type\":\"secure_regions\",\"req_id\":\"py-req-1\",\"hwnd\":424242}) + chr(10))",
  "        sys.stdout.flush()",
  "        while True:",
  "            l2 = sys.stdin.readline()",
  "            if not l2:",
  "                break",
  "            m2 = json.loads(l2)",
  "            if m2.get(\"type\") == \"secure_regions_reply\" and m2.get(\"req_id\") == \"py-req-1\":",
  "                sys.stdout.write(json.dumps({\"type\":\"event\",\"event\":\"mask_probe\",\"reply\":m2}) + chr(10))",
  "                sys.stdout.flush()",
  "                break",
  "        sys.stdout.write(json.dumps({\"type\":\"reply\",\"id\":m[\"id\"],\"ok\":True,\"accepted\":True}) + chr(10))",
  "        sys.stdout.flush()",
  "    elif cmd == \"shutdown\":",
  "        sys.exit(0)",
  "",
].join('\n')

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), 'dsh-orb-coldstart-test-'))
}

describe('reflex cold-start secure mask race fixes', () => {
  const origHook = (globalThis as Record<string, unknown>).__dshOrbQuerySecureRegions
  after(() => {
    if (origHook === undefined) delete (globalThis as Record<string, unknown>).__dshOrbQuerySecureRegions
    else (globalThis as Record<string, unknown>).__dshOrbQuerySecureRegions = origHook
  })

  it('start() warm-up only queries real foreground hwnd (>0, never 0) with AbortSignal, and round-trips secure_regions over real child stdio', async (t) => {
    const dir = makeTempDir()
    t.after(() => rmSync(dir, { recursive: true, force: true }))
    const script = join(dir, 'fake_bridge.py')
    writeFileSync(script, fakeBridgePy, 'utf8')
    const calls: Array<{ hwnd: number; signal?: AbortSignal }> = []
    const probeReplies: Array<Record<string, unknown>> = []
    const provider = async (hwnd: number, signal?: AbortSignal): Promise<SecureRegionRect[]> => {
      calls.push({ hwnd, signal })
      if (hwnd === 424242) return [{ x: 11, y: 12, width: 100, height: 30 }]
      return []
    }
    const m = new ReflexManager({
      bridgePath: script,
      dryRunDefault: true,
      secureRegionsProvider: provider,
      onEvent: (ev) => {
        if (ev.bridgeEvent === 'mask_probe' && ev.reply && typeof ev.reply === 'object') {
          probeReplies.push(ev.reply as Record<string, unknown>)
        }
      },
    })
    t.after(async () => { await m.dispose() })
    await m.startTask({ goal: 'test secure_regions roundtrip', dryRun: true })
    for (let i = 0; i < 50 && !calls.some((c) => c.hwnd !== 424242); i++) {
      await new Promise((r) => setTimeout(r, 20))
    }
    assert.ok(calls.some((c) => c.hwnd === 424242), 'expected frame probe hwnd=424242 provider call')
    assert.ok(calls.every((c) => c.hwnd > 0), 'all provider hwnd arguments must be > 0 (no desktop-wide hwnd=0): ' + JSON.stringify(calls.map((c) => c.hwnd)))
    assert.ok(calls.every((c) => c.signal instanceof AbortSignal), 'AbortSignal must be passed to provider on both warm and request paths')
    assert.equal(probeReplies.length, 1, 'fake bridge should have received exactly one secure_regions_reply')
    assert.deepEqual(probeReplies[0]!.regions, [{ x: 11, y: 12, width: 100, height: 30 }])
  })

  it('shared global hook path also receives AbortSignal and non-zero hwnd during warm', async (t) => {
    const seen: Array<{ hwnd: number; signal?: AbortSignal }> = []
    ;(globalThis as Record<string, unknown>).__dshOrbQuerySecureRegions = async (hwnd: number, signal?: AbortSignal) => {
      seen.push({ hwnd, signal })
      return []
    }
    t.after(() => { delete (globalThis as Record<string, unknown>).__dshOrbQuerySecureRegions })
    const m = new ReflexManager({ dryRunDefault: true })
    t.after(async () => { await m.dispose() })
    const internal = m as unknown as { warmSecureRegionsProvider: () => void }
    internal.warmSecureRegionsProvider()
    for (let i = 0; i < 50 && seen.length === 0; i++) await new Promise((r) => setTimeout(r, 20))
    assert.ok(seen.length >= 1, 'shared global hook should be warmed')
    assert.ok(seen[0]!.hwnd > 0, 'warm hwnd must be real foreground hwnd > 0, got ' + seen[0]!.hwnd)
    assert.ok(seen[0]!.signal instanceof AbortSignal, 'shared hook must receive AbortSignal')
  })

  it('handleSecureRegions allows a 900ms provider (> old 750ms budget) to succeed and clears its timer', async (t) => {
    let seenSignal: AbortSignal | undefined
    const m = new ReflexManager({
      dryRunDefault: true,
      secureRegionsProvider: (_hwnd, signal) => new Promise<SecureRegionRect[]>((resolveP) => {
        seenSignal = signal
        setTimeout(() => resolveP([{ x: 5, y: 6, width: 120, height: 40 }]), 900)
      }),
    })
    t.after(async () => { await m.dispose() })
    const sent: Array<Record<string, unknown>> = []
    const internal = m as unknown as {
      childGen: number
      writeToChild: (o: Record<string, unknown>) => boolean
      handleSecureRegions: (msg: Record<string, unknown>, gen: number) => Promise<void>
    }
    internal.childGen = 11
    internal.writeToChild = (o) => { sent.push(o); return true }
    const t0 = Date.now()
    await internal.handleSecureRegions({ req_id: 'slow-900', hwnd: 777 }, 11)
    const elapsed = Date.now() - t0
    assert.ok(elapsed >= 850 && elapsed < 1450, '900ms provider must not be killed at 750ms; elapsed=' + elapsed)
    assert.equal(sent.length, 1)
    assert.deepEqual(sent[0]!.regions, [{ x: 5, y: 6, width: 120, height: 40 }])
    assert.equal(sent[0]!.error, undefined)
    assert.ok(seenSignal instanceof AbortSignal)
    await new Promise((r) => setTimeout(r, 1700))
    assert.equal(seenSignal!.aborted, false, 'clearTimeout in finally must prevent late abort after success')
  })

  it('handleSecureRegions aborts a 3s provider at 1500ms via AbortSignal and replies error exactly once', async (t) => {
    let providerSignal: AbortSignal | undefined
    let providerSettled = false
    const m = new ReflexManager({
      dryRunDefault: true,
      secureRegionsProvider: (_hwnd, signal) => new Promise<SecureRegionRect[]>((resolveP, rejectP) => {
        providerSignal = signal
        const timer = setTimeout(() => { providerSettled = true; resolveP([{ x: 1, y: 1, width: 10, height: 10 }]) }, 3000)
        signal?.addEventListener('abort', () => {
          setTimeout(() => { clearTimeout(timer); providerSettled = true; rejectP(new Error('uia request aborted')) }, 15)
        }, { once: true })
      }),
    })
    t.after(async () => { await m.dispose() })
    const sent: Array<Record<string, unknown>> = []
    const internal = m as unknown as {
      childGen: number
      writeToChild: (o: Record<string, unknown>) => boolean
      handleSecureRegions: (msg: Record<string, unknown>, gen: number) => Promise<void>
    }
    internal.childGen = 21
    internal.writeToChild = (o) => { sent.push(o); return true }
    const t0 = Date.now()
    await internal.handleSecureRegions({ req_id: 'slow-3000', hwnd: 778 }, 21)
    const elapsed = Date.now() - t0
    assert.equal(providerSignal?.aborted, true, 'AbortSignal passed to provider must be aborted on timeout')
    assert.ok(elapsed >= 1400 && elapsed < 2300, 'expected ~1500ms abort timeout, got ' + elapsed)
    await new Promise((r) => setTimeout(r, 60))
    assert.equal(providerSettled, true, 'provider abort listener should reject promptly after abort')
    assert.equal(sent.length, 1, 'late provider rejection after race must not send duplicate reply')
    assert.equal(typeof sent[0]!.error, 'string')
    assert.equal(sent[0]!.regions, undefined, 'must fail closed (never regions:[]) on abort/timeout')
  })

  it('handleSecureRegions bounds non-cooperative providers to one reply at 1500ms', async (t) => {
    let lateResolve: ((v: SecureRegionRect[]) => void) | undefined
    const m = new ReflexManager({
      dryRunDefault: true,
      secureRegionsProvider: () => new Promise<SecureRegionRect[]>((resolveP) => { lateResolve = resolveP }),
    })
    t.after(async () => { await m.dispose() })
    const sent: Array<Record<string, unknown>> = []
    const internal = m as unknown as {
      childGen: number
      writeToChild: (o: Record<string, unknown>) => boolean
      handleSecureRegions: (msg: Record<string, unknown>, gen: number) => Promise<void>
    }
    internal.childGen = 31
    internal.writeToChild = (o) => { sent.push(o); return true }
    await internal.handleSecureRegions({ req_id: 'noncoop', hwnd: 779 }, 31)
    assert.equal(sent.length, 1)
    assert.equal(typeof sent[0]!.error, 'string')
    lateResolve?.([{ x: 0, y: 0, width: 50, height: 50 }])
    await new Promise((r) => setTimeout(r, 50))
    assert.equal(sent.length, 1, 'late resolution after timeout must never send a duplicate reply')
  })
  it('Python bridge.py: preflight retries, Gate 2.5 non-fatal hold with zero blind input, Gate 3 hard stop unchanged, run order', () => {
    const venvPy = process.env.DSH_ORB_REFLEX_PYTHON || dshHomePath('dsh-orb', 'reflex', 'venv', 'Scripts', 'python.exe')
    const resolved = resolveReflexPython(venvPy)
    const pyParts = [vendorDir]
    if (resolved.sitePackages) pyParts.push(resolved.sitePackages)
    if (process.env.PYTHONPATH) pyParts.push(process.env.PYTHONPATH)
    const pySrc = [
      "import sys, os, time, json, asyncio, traceback",
      "sys.dont_write_bytecode = True",
      "real_out = sys.stdout",
      "sys.path.insert(0, BRIDGE_DIR_PLACEHOLDER)",
      "import bridge as B",
      "results = {}",
      "try:",
      "    win_calls = []",
      "    release_calls = []",
      "    emitted = []",
      "    fg_box = {'hwnd': 778899, 'title': 'reflex-e2e-fake-title'}",
      "    class FakeWinExecutor:",
      "        def __init__(self, **kw): pass",
      "        async def execute(self, cmd, frame):",
      "            win_calls.append(cmd.verb)",
      "            return B.ActionResult(command=cmd, ok=True, elapsed_ms=1.0, simulated=False)",
      "    B.WindowsExecutor = FakeWinExecutor",
      "    B.release_all_inputs = lambda: release_calls.append(time.monotonic())",
      "    B.emit_event = lambda event, text=None, summary=None, **kw: emitted.append(dict(event=event, text=text, summary=summary, **kw))",
      "    B.foreground_hwnd_and_title = lambda: (fg_box['hwnd'], fg_box['title'])",
      "    def mk_cmd(verb='click'):",
      "        return B.ActionCommand(verb=verb, args={'x': 100, 'y': 100}, raw='click 100 100')",
      "    async def main_async():",
      "        ex = B.GuardedExecutor(dry_run=False, allowed_window_titles=[])",
      "        ex.secure_hold = True",
      "        timeouts_seen = []",
      "        def req_none(hwnd, timeout_s=0.8):",
      "            timeouts_seen.append((hwnd, timeout_s))",
      "            return None",
      "        ex._request_secure_regions_sync = req_none",
      "        r1 = await ex.execute(mk_cmd('click'), None)",
      "        assert r1.ok is False, 'expected ok=False on unconfirmed mask'",
      "        assert 'secure_mask_hold' in str(r1.error), 'error mismatch: ' + str(r1.error)",
      "        assert ex.secure_hold is True",
      "        assert ex.guard_rejections == 0, 'Gate 2.5 must NOT increment guard_rejections'",
      "        assert ex.secure_hold_blocks == 1",
      "        assert len(win_calls) == 0, 'zero blind input calls allowed'",
      "        assert timeouts_seen and all(h == 778899 and abs(ts - 1.2) < 1e-6 for h, ts in timeouts_seen), 'live recheck args: ' + repr(timeouts_seen)",
      "        emitted.clear()",
      "        r1b = await ex.execute(mk_cmd('type'), None)",
      "        assert r1b.ok is False and ex.secure_hold_blocks == 2 and ex.guard_rejections == 0 and len(win_calls) == 0",
      "        assert len(emitted) == 0, 'progress event must be throttled within 4s'",
      "        fg_box['hwnd'] = 0",
      "        r1c = await ex.execute(mk_cmd('click'), None)",
      "        assert r1c.ok is False and len(win_calls) == 0 and ex.guard_rejections == 0",
      "        fg_box['hwnd'] = 778899",
      "        results['gate25_unconfirmed'] = {'ok': True, 'holdBlocks': ex.secure_hold_blocks, 'winCalls': len(win_calls), 'guardRejections': ex.guard_rejections}",
      "        ex._request_secure_regions_sync = lambda hwnd, timeout_s=0.8: []",
      "        r2 = await ex.execute(mk_cmd('click'), None)",
      "        assert r2.ok is True and ex.secure_hold is False and len(win_calls) == 1",
      "        results['gate25_recheck_ok_executes'] = True",
      "        ex3 = B.GuardedExecutor(dry_run=False, allowed_window_titles=['nonexistent-xyz-123'])",
      "        ex3.secure_hold = False",
      "        raised3 = False",
      "        try:",
      "            await ex3.execute(mk_cmd('click'), None)",
      "        except B.SecurityBlockedError:",
      "            raised3 = True",
      "        assert raised3 is True and ex3.guard_rejections == 1 and len(win_calls) == 1",
      "        ex3b = B.GuardedExecutor(dry_run=False, allowed_window_titles=['nonexistent-xyz-123'])",
      "        ex3b.secure_hold = True",
      "        ex3b._request_secure_regions_sync = lambda hwnd, timeout_s=0.8: []",
      "        raised3b = False",
      "        try:",
      "            await ex3b.execute(mk_cmd('click'), None)",
      "        except B.SecurityBlockedError:",
      "            raised3b = True",
      "        assert raised3b is True and ex3b.secure_hold is False and ex3b.guard_rejections == 1 and ex3b.secure_hold_blocks == 0 and len(win_calls) == 1",
      "        results['gate3_still_hard_stops'] = True",
      "        ex_dry = B.GuardedExecutor(dry_run=True, allowed_window_titles=[])",
      "        ex_dry.secure_hold = True",
      "        def dry_no_query(hwnd, timeout_s=0.8):",
      "            raise AssertionError('dry_run must not query mask')",
      "        ex_dry._request_secure_regions_sync = dry_no_query",
      "        rd = await ex_dry.execute(mk_cmd('click'), None)",
      "        assert rd.ok is True and rd.simulated is True and len(win_calls) == 1",
      "        results['dry_run_unchanged'] = True",
      "        br = B.ReflexBridge.__new__(B.ReflexBridge)",
      "        br._shutting_down = False",
      "        class Fe:",
      "            secure_hold = True",
      "            actions_done = 0",
      "            guard_rejections = 0",
      "            secure_hold_blocks = 0",
      "        fe = Fe()",
      "        br.executor = fe",
      "        seq = [None, None, []]",
      "        pcalls = []",
      "        def preq(hwnd, timeout_s=0.8):",
      "            pcalls.append((hwnd, timeout_s))",
      "            return seq.pop(0) if seq else []",
      "        br._request_secure_regions_sync = preq",
      "        ok_pre = br._preflight_secure_mask()",
      "        assert ok_pre is True and len(pcalls) == 3 and fe.secure_hold is False",
      "        assert all(h == 778899 and h > 0 and abs(ts - 0.9) < 1e-6 for h, ts in pcalls), 'preflight hwnd/timeout mismatch: ' + repr(pcalls)",
      "        fg_box['hwnd'] = 0",
      "        pcalls2 = []",
      "        br._request_secure_regions_sync = lambda hwnd, timeout_s=0.8: pcalls2.append(hwnd) or []",
      "        assert br._preflight_secure_mask() is False and len(pcalls2) == 0",
      "        fg_box['hwnd'] = 778899",
      "        results['preflight'] = {'retries': len(pcalls), 'hwndZeroSkipped': True}",
      "        order = []",
      "        class FakeRt:",
      "            last_ttft_ms = 0",
      "            async def submit_text(self, goal, source=None, wait=True):",
      "                order.append('submit_text')",
      "                return {'status': 'completed', 'steps': []}",
      "        br3 = B.ReflexBridge.__new__(B.ReflexBridge)",
      "        br3._shutting_down = False",
      "        br3._epoch = 1",
      "        br3._timed_out_epoch = -1",
      "        br3._first_ttft_ms = None",
      "        br3._first_action_ms = None",
      "        br3._last_summary_hint = ''",
      "        br3._paused = False",
      "        br3._cancel_pause_keepalive = lambda: None",
      "        br3.executor = fe",
      "        fe.actions_done = 0",
      "        fe.guard_rejections = 0",
      "        fe.secure_hold_blocks = 2",
      "        fe.secure_hold = False",
      "        br3.runtime = FakeRt()",
      "        br3.llm = FakeRt()",
      "        def pre_ok():",
      "            order.append('preflight')",
      "            return True",
      "        br3._preflight_secure_mask = pre_ok",
      "        emitted.clear()",
      "        await br3._run_and_track(1, 'goal', 'text', 60000)",
      "        assert order == ['preflight', 'submit_text'], 'preflight must run before submit_text: ' + repr(order)",
      "        fin = [e for e in emitted if e.get('event') == 'task_finished']",
      "        assert len(fin) == 1 and fin[0].get('status') == 'completed' and fin[0].get('secureHoldBlocks') == 2",
      "        order.clear()",
      "        def pre_boom():",
      "            order.append('preflight')",
      "            raise RuntimeError('boom')",
      "        br3._preflight_secure_mask = pre_boom",
      "        await br3._run_and_track(1, 'goal', 'text', 60000)",
      "        assert order == ['preflight', 'submit_text'], 'preflight failure must not prevent submit_text'",
      "        results['run_and_track_order'] = order",
      "        results['allPassed'] = True",
      "    asyncio.run(main_async())",
      "except BaseException:",
      "    results['allPassed'] = False",
      "    results['traceback'] = traceback.format_exc()",
      "with real_out:",
      "    real_out.write(json.dumps(results, ensure_ascii=False) + '\\n')",
      "    real_out.flush()",
      "os._exit(0 if results.get('allPassed') else 1)"
    ].join('\n').replace('BRIDGE_DIR_PLACEHOLDER', JSON.stringify(bridgeDir))
    const r = spawnSync(resolved.executable, ['-c', pySrc], {
      encoding: 'utf8',
      timeout: 60000,
      windowsHide: true,
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONIOENCODING: 'utf-8',
        PYTHONPATH: pyParts.join(delimiter),
      },
    })
    assert.equal(r.error, undefined)
    assert.equal(r.status, 0, 'python mask unit script exited ' + r.status + ': stderr tail=' + (r.stderr || '').slice(-1500) + ' stdout=' + r.stdout)
    const parsed = JSON.parse(r.stdout.trim())
    assert.equal(parsed.allPassed, true, String(parsed.traceback || ''))
    const cached = walkAll(bridgeDir).filter((p) => p.includes('__pycache__') || p.endsWith('.pyc'))
    assert.deepEqual(cached, [])
  })
})
