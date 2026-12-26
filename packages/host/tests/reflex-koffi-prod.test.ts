import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { after, describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import { createDpapiTokenProvider, __setKoffiLoaderForTest } from '../src/reflex/reflex-llm-kimi.ts'
import { ReflexManager } from '../src/reflex/reflex-manager.ts'
import type { ReflexOrbEvent } from '../src/reflex/reflex-types.ts'

const KOFFI_DIR = process.env.DSH_ORB_KOFFI_DIR_TEST ?? 'D:\\dsh-home\\dsh-orb\\native\\koffi-3.3.1'
const CRED_FILE = 'D:\\dsh-home\\storages\\kimi-code-credentials.json.dpapi'
const PROFILE_PKG_JSON = 'D:\\dsh-home\\profiles\\desktop\\node_modules\\dsh-orb\\package.json'
const bundleHostDir = join(import.meta.dirname, '..', '..', 'bundle', 'dist', 'host')

const tmpRoots: string[] = []
const openServers: Server[] = []

after(async () => {
  __setKoffiLoaderForTest(null)
  for (const s of openServers.splice(0)) {
    try { s.closeAllConnections() } catch { /* ignore */ }
    await new Promise<void>((r) => s.close(() => r()))
  }
  for (const d of tmpRoots.splice(0)) {
    try { rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex')
}

/** Independent PowerShell reference decrypt (never logs plaintext or token). */
function referenceDpapiAccessToken(): { token: string; plainByteLen: number } {
  const script = "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; $ms=New-Object System.IO.MemoryStream; [Console]::OpenStandardInput().CopyTo($ms); $b=[Security.Cryptography.ProtectedData]::Unprotect($ms.ToArray(),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); $s=[Console]::OpenStandardOutput(); $s.Write($b,0,$b.Length); $s.Flush()"
  const cipher = readFileSync(CRED_FILE)
  const r = spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
    input: cipher,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
    timeout: 15_000,
  })
  cipher.fill(0)
  assert.equal(r.status, 0, 'reference PowerShell DPAPI failed with exit code ' + String(r.status))
  const plain = Buffer.isBuffer(r.stdout) ? r.stdout : Buffer.from(r.stdout ?? '')
  try {
    const obj = JSON.parse(plain.toString('utf8')) as Record<string, unknown>
    const raw = obj.accessToken ?? obj.access_token
    assert.equal(typeof raw, 'string')
    assert.ok((raw as string).length > 100, 'reference accessToken length > 100')
    return { token: (raw as string).trim(), plainByteLen: plain.length }
  } finally {
    plain.fill(0)
  }
}

function findBundleManagerChunk(): string {
  assert.ok(existsSync(bundleHostDir), 'bundle dist/host must exist (run pnpm build before tests): ' + bundleHostDir)
  const files = readdirSync(bundleHostDir).filter((n) => /^reflex-manager-.*\.js$/.test(n))
  assert.equal(files.length, 1, 'expected exactly one built reflex-manager chunk, got ' + files.join(','))
  return join(bundleHostDir, files[0]!)
}

describe('koffi prod failure regression (DSH_ORB_KOFFI_DIR + packaged mismatch)', () => {
  it('Test A: from built host chunk, default tokenProvider decrypts real .dpapi under DSH_ORB_KOFFI_DIR', { timeout: 60_000 }, async () => {
    assert.equal(process.platform, 'win32')
    assert.ok(existsSync(KOFFI_DIR), 'external koffi dir exists: ' + KOFFI_DIR)
    assert.ok(existsSync(CRED_FILE), 'real DPAPI credential file exists')
    const ref = referenceDpapiAccessToken()
    const expectedHash = sha256Hex(ref.token)

    const chunkPath = findBundleManagerChunk()
    const chunkCode = readFileSync(chunkPath, 'utf8')
    assert.ok(chunkCode.includes('DSH_ORB_KOFFI_DIR'), 'built chunk contains DSH_ORB_KOFFI_DIR logic')
    assert.ok(!chunkCode.includes("req(join(dir, 'index.js'))('koffi')"), 'built chunk must not contain broken req(...)() call')

    const dir = mkdtempSync(join(tmpdir(), 'orb-koffi-chunk-test-'))
    tmpRoots.push(dir)
    const childScript = join(dir, 'probe-chunk.mjs')
    const script = [
      "import { createRequire } from 'node:module'",
      "import { createHash } from 'node:crypto'",
      "import { pathToFileURL } from 'node:url'",
      'const out = {}',
      'try {',
      '  const req = createRequire(pathToFileURL(process.env.PROFILE_PKG_JSON).href)',
      "  const kPkg = req('koffi')",
      '  out.pkgKoffiJsVersion = kPkg.version',
      '  try { kPkg.load(\'crypt32.dll\'); out.pkgKoffiLoadThrew = false } catch (e) { out.pkgKoffiLoadThrew = true; out.pkgKoffiMismatch = String(e && e.message || e).includes(\'Mismatched native Koffi modules\') }',
      '} catch (e) { out.pkgKoffiRequireThrew = true; out.pkgKoffiMismatch = String(e && e.message || e).includes(\'Mismatched native Koffi modules\'); if (!out.pkgKoffiMismatch) out.pkgProbeError = String(e && e.message || e) }',
      'const mod = await import(pathToFileURL(process.env.CHUNK_PATH).href)',
      'const RM = mod.ReflexManager',
      'out.hasStaticHooks = typeof RM.loadKoffi === \'function\' && typeof RM.createDpapiTokenProvider === \'function\'',
      'const k = RM.loadKoffi()',
      'out.loadedVersion = k && k.version',
      'try { k.load(\'crypt32.dll\'); out.loadedLoadCrypt32Ok = true } catch (e) { out.loadedLoadCrypt32Ok = false; out.loadedLoadErr = String(e && e.message || e) }',
      'const mgr = new RM({ dryRunDefault: true })',
      'try {',
      '  const defaultProvider = mgr.tokenProvider',
      '  const tok1 = await defaultProvider()',
      '  out.defaultTokenLen = tok1.length',
      '  out.defaultHashMatch = createHash(\'sha256\').update(tok1, \'utf8\').digest(\'hex\') === process.env.EXPECTED_TOKEN_SHA256',
      '  const p2 = RM.createDpapiTokenProvider()',
      '  const tok2 = await p2(true)',
      '  out.factoryTokenLen = tok2.length',
      '  out.factoryEqualsDefault = tok2 === tok1',
      '} finally { await mgr.dispose() }',
      'process.stdout.write(JSON.stringify(out))',
    ].join('\n')
    writeFileSync(childScript, script, 'utf8')

    const r = spawnSync(process.execPath, [childScript], {
      env: {
        ...process.env,
        DSH_HOME: 'D:\\dsh-home',
        DSH_ORB_KOFFI_DIR: KOFFI_DIR,
        CHUNK_PATH: chunkPath,
        PROFILE_PKG_JSON: PROFILE_PKG_JSON,
        EXPECTED_TOKEN_SHA256: expectedHash,
      },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 45_000,
    })
    assert.equal(r.status, 0, 'chunk probe child failed: status=' + String(r.status) + ' stderr=' + String(r.stderr ?? '').slice(0, 300))
    const info = JSON.parse(String(r.stdout)) as Record<string, unknown>
    // Never print token: only lengths / versions / booleans are asserted.
    assert.equal(info.hasStaticHooks, true)
    assert.equal(info.loadedVersion, '3.3.1')
    assert.equal(info.loadedLoadCrypt32Ok, true)
    assert.ok(info.pkgKoffiRequireThrew === true || info.pkgKoffiLoadThrew === true, 'packaged koffi copy must reproduce native mismatch in child: ' + JSON.stringify(info))
    assert.equal(info.pkgKoffiMismatch, true, 'packaged koffi error is Mismatched native Koffi modules')
    assert.equal(typeof info.defaultTokenLen, 'number')
    assert.ok((info.defaultTokenLen as number) > 100)
    assert.equal(info.defaultHashMatch, true, 'default tokenProvider token matches independent reference hash')
    assert.ok((info.factoryTokenLen as number) > 100)
    assert.equal(info.factoryEqualsDefault, true)
  })

  it('Test B: koffi null / load mismatch / unprotect mismatch all fall back to PowerShell DPAPI', { timeout: 60_000 }, async () => {
    assert.equal(process.platform, 'win32')
    const ref = referenceDpapiAccessToken()
    process.env.DSH_HOME = 'D:\\dsh-home'

    try {
      __setKoffiLoaderForTest(null)
      const normal = createDpapiTokenProvider(CRED_FILE)
      const tokKoffi = await normal(true)
      assert.equal(tokKoffi.length > 100, true)
      assert.equal(tokKoffi === ref.token, true, 'koffi token equals independent PowerShell reference token')

      // B1: koffi loader returns null
      __setKoffiLoaderForTest(() => null)
      const tpNull = createDpapiTokenProvider(CRED_FILE)
      const tokNull = await tpNull(true)
      assert.equal(tokNull === ref.token, true, 'PowerShell fallback (koffi null) yields exact same token')

      const reqExt = createRequire(join(KOFFI_DIR, 'index.js'))
      const realK = reqExt('koffi')

      // B2: koffi present, but load/func binding throws Mismatched native Koffi modules
      const brokenBindKoffi = {
        struct: () => ({}),
        load: (dll: string) => {
          if (dll === 'crypt32.dll') return { func: () => { throw new Error('Mismatched native Koffi modules') } }
          return realK.load(dll)
        },
        alloc: realK.alloc.bind(realK),
        decode: realK.decode.bind(realK),
        view: realK.view.bind(realK),
      }
      __setKoffiLoaderForTest(() => brokenBindKoffi)
      const tpBind = createDpapiTokenProvider(CRED_FILE)
      const tokBind = await tpBind(true)
      assert.equal(tokBind === ref.token, true, 'PowerShell fallback after Mismatched at func bind yields exact same token')

      // B3: koffi unprotect call itself throws Mismatched native Koffi modules
      const brokenCallKoffi = {
        struct: () => ({}),
        load: (dll: string) => {
          if (dll === 'crypt32.dll') {
            return { func: () => () => { throw new Error('Mismatched native Koffi modules') } }
          }
          return realK.load(dll)
        },
        alloc: realK.alloc.bind(realK),
        decode: realK.decode.bind(realK),
        view: realK.view.bind(realK),
      }
      __setKoffiLoaderForTest(() => brokenCallKoffi)
      const tpCall = createDpapiTokenProvider(CRED_FILE)
      const tokCall = await tpCall(true)
      assert.equal(tokCall === ref.token, true, 'PowerShell fallback after unprotect throw yields exact same token')

      // Non-DPAPI garbage fails cleanly with sanitized fixed error (no plaintext leaked).
      __setKoffiLoaderForTest(() => null)
      const dir = mkdtempSync(join(tmpdir(), 'orb-dpapi-bad-'))
      tmpRoots.push(dir)
      const badFile = join(dir, 'bad.dpapi')
      writeFileSync(badFile, Buffer.from('definitely-not-dpapi-ciphertext-0123456789abcdef'))
      const tpBad = createDpapiTokenProvider(badFile)
      await assert.rejects(() => tpBad(true), /Failed to load Kimi credentials:/)
    } finally {
      __setKoffiLoaderForTest(null)
    }
  })
})

// ---------------------------------------------------------------------------
// Test C: partial must not kill a running main goal in real Python bridge
// ---------------------------------------------------------------------------

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  const r = spawnSync('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
    'if (Get-CimInstance Win32_Process -Filter "ProcessId=' + String(pid) + '" -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }',
  ], { windowsHide: true, timeout: 10_000 })
  return r.status === 0
}

describe('bridge.py partial gate while main goal running', () => {
  it('Test C: partial during running main goal returns deferred_while_running and never preempts it', { timeout: 90_000 }, async () => {
    const bodies: Record<string, unknown>[] = []
    let fastCalls = 0
    const timers = new Set<ReturnType<typeof setTimeout>>()
    const server = createServer((req, res) => {
      void (async () => {
        const body = await readBody(req)
        bodies.push(body)
        if (body.stream === true) {
          fastCalls += 1
          const callNo = fastCalls
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
          res.write(': keepalive\n\n')
          if (callNo === 1) {
            // Hold first main-goal stream open ~3.2s so runtime._state stays 'running'.
            const iv = setInterval(() => {
              if (!res.writableEnded && !res.destroyed) res.write(': tick\n\n')
            }, 200)
            const t = setTimeout(() => {
              clearInterval(iv)
              timers.delete(t)
              if (!res.writableEnded && !res.destroyed) {
                res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'done "主任务正常完成"\n' } }] }) + '\n\n')
                res.end('data: [DONE]\n\n')
              }
            }, 3200)
            timers.add(t)
            res.on('close', () => { clearInterval(iv); clearTimeout(t); timers.delete(t) })
          } else {
            const t = setTimeout(() => {
              timers.delete(t)
              if (!res.writableEnded && !res.destroyed) {
                res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'done "收尾完成"\n' } }] }) + '\n\n')
                res.end('data: [DONE]\n\n')
              }
            }, 80)
            timers.add(t)
            res.on('close', () => { clearTimeout(t); timers.delete(t) })
          }
        } else {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ task_completed: false, should_continue: true, next_action_plan: 'continue' }) } }],
            usage: { total_tokens: 10 },
          }))
        }
      })().catch(() => { try { res.destroy() } catch { /* ignore */ } })
    })
    openServers.push(server)
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    const addr = server.address()
    const baseUrl = 'http://127.0.0.1:' + (typeof addr === 'object' && addr ? addr.port : 0) + '/v1'

    const events: ReflexOrbEvent[] = []
    const mgr = new ReflexManager({
      dryRunDefault: true,
      baseUrl,
      tokenProvider: async () => 'fake-local-test-token-for-partial-gate',
      onEvent: (ev) => { events.push(ev) },
    })
    let pyPid = 0
    try {
      await mgr.start()
      pyPid = Number(mgr.snapshot().pid ?? 0)
      assert.ok(pyPid > 0, 'python bridge pid known')
      assert.notEqual(pyPid, 61732, 'never touch the online idle python bridge PID 61732')

      await mgr.startTask({ goal: '慢速主任务目标测试防抢杀', dryRun: true, maxDurationMs: 60_000 })
      // Deterministic barrier: first streaming LLM request only starts AFTER runtime._state = 'running'.
      const tWait = Date.now()
      while (fastCalls < 1 && Date.now() - tWait < 15_000) await sleep(50)
      assert.equal(fastCalls, 1, 'main goal reached first fast LLM stream')

      const partialReplies: Array<Record<string, unknown>> = []
      for (let i = 0; i < 5; i += 1) {
        partialReplies.push(await mgr.sendPartialWithReply('背景电视声音这不是说话'))
        await sleep(150)
      }
      for (const rep of partialReplies) {
        assert.equal(rep.ok, true)
        assert.equal(rep.status, 'deferred_while_running', 'partial must be deferred while main goal running: ' + JSON.stringify(rep))
        assert.equal(rep.taskActive, true)
      }
      // Partial text must never have been sent to the LLM as a speculative partial goal.
      const sawPartialInLlm = bodies.some((b) => JSON.stringify(b).includes('背景电视声音这不是说话'))
      assert.equal(sawPartialInLlm, false, 'submit_partial_speech must not run while main goal running')

      // Main goal must still finish normally (not cancelled, no # interrupted, exactly one task_finished).
      const t0 = Date.now()
      while (!events.some((e) => e.type === 'task_finished') && Date.now() - t0 < 30_000) await sleep(50)
      const finished = events.filter((e) => e.type === 'task_finished')
      assert.equal(finished.length, 1, 'exactly one task_finished emitted, got ' + JSON.stringify(finished.map((f) => f.status)))
      assert.equal(finished[0]!.status, 'completed', 'main goal completed normally: ' + JSON.stringify(finished[0]))
      assert.ok(String(finished[0]!.summary ?? '').includes('主任务正常完成'), 'summary from main goal preserved: ' + String(finished[0]!.summary))
      assert.ok(!events.some((e) => e.status === 'cancelled' || String(e.text ?? e.summary ?? '').includes('# interrupted')))

      // Non-running partials keep legacy behavior (not deferred_while_running, no throw).
      const idleReply = await mgr.sendPartialWithReply('空闲时候的普通短语音片段')
      assert.equal(idleReply.ok, true, 'idle partial ok=true')
      assert.notEqual(idleReply.status, 'deferred_while_running')
      const emptyReply = await mgr.sendPartialWithReply('   ')
      assert.equal(emptyReply.status, 'skipped')
      await mgr.sendPartial('兼容 void 返回值的 sendPartial')
    } finally {
      await mgr.dispose()
      for (const t of timers) clearTimeout(t)
      timers.clear()
      server.closeAllConnections()
    }
    if (pyPid > 0) {
      const tDead = Date.now()
      while (isPidAlive(pyPid) && Date.now() - tDead < 10_000) await sleep(200)
      assert.equal(isPidAlive(pyPid), false, 'test-spawned python bridge PID ' + String(pyPid) + ' exited cleanly')
    }
  })
})
