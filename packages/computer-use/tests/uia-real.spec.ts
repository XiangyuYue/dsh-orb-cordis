import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { UiaClient } from '../src/uia.ts'

const SECRET = 'fixture-secret-7f3a'
const fixtureExe = 'D:/dsh/freefall/clients/target/debug/freefall-fixture.exe'

async function until(check: () => boolean, detail: () => string, timeout = 15_000): Promise<void> {
  const started = Date.now()
  while (!check()) {
    if (Date.now() - started > timeout) throw new Error(detail())
    await new Promise((resolve) => setTimeout(resolve, 40))
  }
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
})
