import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { UiaClient } from '../src/uia.ts'
import { queryUiaSecureRegions } from '../src/capture-privacy.ts'
import { createProductionWindowsOps } from '../src/windows-native.ts'
import { createWindowsDesktopBackend } from '../src/windows.ts'
import { apply as applyScreenWatch } from '../src/screen-watch.ts'

const SECRET = 'fixture-secret-7f3a'
const fixtureExe = 'D:/dsh/freefall/clients/target/debug/freefall-fixture.exe'
let nativeOps: ReturnType<typeof createProductionWindowsOps> | undefined

function productionOps(): ReturnType<typeof createProductionWindowsOps> {
  nativeOps ??= createProductionWindowsOps()
  return nativeOps
}

async function until(check: () => boolean, detail: () => string, timeout = 15_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error(detail())
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
}

function rgba(data: Uint8Array): { width: number, height: number, pixels: Buffer } {
  const bytes = Buffer.from(data)
  const width = bytes.readUInt32BE(16)
  const height = bytes.readUInt32BE(20)
  const chunks: Buffer[] = []
  for (let offset = 8; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset)
    const type = bytes.toString('ascii', offset + 4, offset + 8)
    if (type === 'IDAT') chunks.push(bytes.subarray(offset + 8, offset + 8 + length))
    offset += 12 + length
  }
  return { width, height, pixels: inflateSync(Buffer.concat(chunks)) }
}

describe('real Windows UIA privacy and action readback', () => {
  it('never exposes password values and still completes a normal field/button round trip', {
    skip: process.platform !== 'win32' || !existsSync(fixtureExe),
    timeout: 40_000,
  }, async () => {
    const fixture = spawn(fixtureExe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const client = new UiaClient({ timeoutMs: 15_000 })
    let stdout = ''
    let stderr = ''
    fixture.stdout.setEncoding('utf8')
    fixture.stderr.setEncoding('utf8')
    fixture.stdout.on('data', (chunk: string) => { stdout += chunk })
    fixture.stderr.on('data', (chunk: string) => { stderr += chunk })
    try {
      await until(() => /ready pid=\d+/.test(stdout), () => `fixture did not open: ${stdout}\n${stderr}`)
      const listed = await client.request('windows', {}, 8000)
      const target = listed.windows?.find((window) => window.title === 'Freefall Fixture')
      expect(target, JSON.stringify(listed.windows)).toBeTruthy()
      const tree = await client.request('tree', { hwnd: target!.hwnd, depth: 18, limit: 100, filter: '', raw: false, maxChars: 12000 }, 20_000)
      expect(tree.ok).toBe(true)
      expect(JSON.stringify(tree)).not.toContain(SECRET)
      const text = tree.text ?? ''
      const edit = text.match(/(e\d+) Edit/)?.[1]
      const button = text.match(/(e\d+) Button "Press me"/)?.[1]
      expect(edit, text).toBeTruthy()
      expect(button, text).toBeTruthy()

      const written = await client.request('act', { ref: edit, action: 'set_value', value: 'hello secure', refresh: false, settle: 0 }, 20_000)
      expect(written.ok).toBe(true)
      const pressed = await client.request('act', { ref: button, action: 'click', refresh: true, settle: 100 }, 20_000)
      expect(pressed.ok).toBe(true)
      expect(JSON.stringify(pressed)).not.toContain(SECRET)
      await until(() => stdout.includes('pressed name=hello secure'), () => `button did not report: ${stdout}\n${stderr}`)
    } finally {
      client.dispose()
      fixture.kill()
    }
  })

  it('rejects a moved element by identity and allows its freshly read ref', {
    skip: process.platform !== 'win32' || !existsSync(fixtureExe),
    timeout: 40_000,
  }, async () => {
    const fixture = spawn(fixtureExe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const client = new UiaClient({ timeoutMs: 15_000 })
    let stdout = ''
    fixture.stdout.setEncoding('utf8')
    fixture.stdout.on('data', (chunk: string) => { stdout += chunk })
    try {
      await until(() => /ready pid=\d+/.test(stdout), () => `fixture did not open: ${stdout}`)
      const listed = await client.request('windows', {}, 8000)
      const target = listed.windows?.find((window) => window.title === 'Freefall Fixture')
      expect(target).toBeTruthy()
      const tree = await client.request('tree', { hwnd: target!.hwnd, depth: 18, limit: 100, filter: '', raw: false, maxChars: 12000 }, 20_000)
      const button = (tree.text ?? '').match(/(e\d+) Button "Press me"/)?.[1]
      expect(button).toBeTruthy()

      const powershell = join(process.env.SystemRoot ?? 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
      const move = spawn(powershell, [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        `Add-Type -Namespace OrbTest -Name Move -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern bool MoveWindow(System.IntPtr hWnd, int x, int y, int w, int h, bool repaint);'; [OrbTest.Move]::MoveWindow([System.IntPtr]${String(target!.hwnd)}, 220, 220, 440, 200, $true)`,
      ], { stdio: 'ignore', windowsHide: true })
      await new Promise((resolve) => move.once('exit', resolve))
      const stale = await client.request('act', { ref: button, action: 'click', refresh: false, settle: 0 }, 20_000)
      expect(stale).toMatchObject({ ok: false, code: 'stale_ref' })
      expect(stdout).not.toContain('pressed name=')

      const freshTree = await client.request('tree', { hwnd: target!.hwnd, depth: 18, limit: 100, filter: '', raw: false, maxChars: 12000 }, 20_000)
      const freshButton = (freshTree.text ?? '').match(/(e\d+) Button "Press me"/)?.[1]
      expect(freshButton).toBeTruthy()
      const pressed = await client.request('act', { ref: freshButton, action: 'click', refresh: false, settle: 0 }, 20_000)
      expect(pressed.ok).toBe(true)
      await until(() => stdout.includes('pressed name='), () => `fresh button did not report: ${stdout}`)
    } finally {
      client.dispose()
      fixture.kill()
    }
  })

  it('blacks out the real password field before PNG encoding', {
    skip: process.platform !== 'win32' || !existsSync(fixtureExe),
    timeout: 40_000,
  }, async () => {
    const fixture = spawn(fixtureExe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    const client = new UiaClient({ timeoutMs: 15_000 })
    let stdout = ''
    fixture.stdout.setEncoding('utf8')
    fixture.stdout.on('data', (chunk: string) => { stdout += chunk })
    try {
      await until(() => /ready pid=\d+/.test(stdout), () => `fixture did not open: ${stdout}`)
      const listed = await client.request('windows', {}, 8000)
      const target = listed.windows?.find((window) => window.title === 'Freefall Fixture')
      expect(target).toBeTruthy()
      const regions = await queryUiaSecureRegions(target!.hwnd)
      expect(regions.length).toBe(1)
      expect(JSON.stringify(regions)).not.toContain(SECRET)
      const ops = productionOps()
      ops.focusWindow(target!.hwnd)
      const bounds = ops.listWindows().windows.find(window => window.hwnd === target!.hwnd)?.frame
      expect(bounds).toBeTruthy()
      const png = ops.capturePng(bounds!, { sensitiveRegions: regions })
      const decoded = rgba(png)
      expect(decoded.width).toBe(bounds.width)
      expect(decoded.height).toBe(bounds.height)
      const region = regions[0]!
      for (let y = Math.floor(region.y); y < Math.ceil(region.y + region.height); y += 1) {
        for (let x = Math.floor(region.x); x < Math.ceil(region.x + region.width); x += 1) {
          const offset = (y - bounds.y) * (decoded.width * 4 + 1) + 1 + (x - bounds.x) * 4
          expect([...decoded.pixels.slice(offset, offset + 4)], `password pixel ${x},${y}`).toEqual([0, 0, 0, 255])
        }
      }
      let preserved = 0
      for (let offset = 1; offset < decoded.pixels.length; offset += 4) {
        if (decoded.pixels[offset] !== 0 || decoded.pixels[offset + 1] !== 0 || decoded.pixels[offset + 2] !== 0) preserved += 1
      }
      expect(preserved).toBeGreaterThan(0)
    } finally {
      client.dispose()
      fixture.kill()
    }
  })

  it('aborts a real long press and releases the mouse button', {
    skip: process.platform !== 'win32' || !existsSync(fixtureExe),
    timeout: 20_000,
  }, async () => {
    const fixture = spawn(fixtureExe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    fixture.stdout.setEncoding('utf8')
    fixture.stdout.on('data', (chunk: string) => { stdout += chunk })
    const controller = new AbortController()
    try {
      await until(() => /ready pid=\d+/.test(stdout), () => `fixture did not open: ${stdout}`)
      const ops = productionOps()
      const target = ops.listWindows().windows.find(window => window.title === 'Freefall Fixture')
      expect(target).toBeTruthy()
      const backend = createWindowsDesktopBackend(ops)
      const started = Date.now()
      setTimeout(() => controller.abort(), 400)
      await expect(backend.longPress({
        screen: { index: 0, bounds: target!.frame, scale: 1, windowId: target!.hwnd, appName: 'freefall-fixture' },
        position: [110, 900],
        durationSeconds: 10,
      }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
      expect(Date.now() - started).toBeLessThan(3000)
      const powershell = join(process.env.SystemRoot ?? 'C:/Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe')
      const mouse = execFileSync(powershell, [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        `Add-Type -Namespace OrbTestCancel -Name Mouse -MemberDefinition '[System.Runtime.InteropServices.DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);'; [OrbTestCancel.Mouse]::GetAsyncKeyState(1) -lt 0`,
      ], { encoding: 'utf8', windowsHide: true }).trim()
      expect(mouse).toBe('False')
      expect(stdout).not.toContain('pressed name=')
    } finally {
      controller.abort()
      fixture.kill()
    }
  })

  it('withholds the continuous screen watch on a real password desktop', {
    skip: process.platform !== 'win32' || !existsSync(fixtureExe),
    timeout: 20_000,
  }, async () => {
    const fixture = spawn(fixtureExe, [], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    let stdout = ''
    fixture.stdout.setEncoding('utf8')
    fixture.stdout.on('data', (chunk: string) => { stdout += chunk })
    try {
      await until(() => /ready pid=\d+/.test(stdout), () => `fixture did not open: ${stdout}`)
      const tools: any[] = []
      let saves = 0
      const ctx = {
        effect: () => () => undefined,
        tools: { register: (tool: any) => { tools.push(tool) } },
        attachments: { saveImage: async () => { saves += 1 } },
      }
      applyScreenWatch(ctx as any)
      const result = await tools[0].execute({ seconds: 2 }, { signal: new AbortController().signal })
      expect(result).toMatchObject({ ok: false })
      expect(result.error).toContain('密码输入框')
      expect(saves).toBe(0)
    } finally {
      fixture.kill()
    }
  })
})
