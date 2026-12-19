import { describe, expect, it } from 'vitest'
import {
  parseWindowSelector,
  renderUiaResponse,
  resolveWindow,
  UiaClient,
  type UiaWindowInfo,
} from '../src/uia.ts'
import { registerUiaTools } from '../src/uia-tools.ts'
import { UIA_HELPER_SCRIPT } from '../src/uia-script.ts'

const WINDOWS: UiaWindowInfo[] = [
  { hwnd: 0x100D2, title: 'TrafficMonitor', process: 'TrafficMonitor', active: false },
  { hwnd: 0x12E09B2, title: 'DeepSeek Harness', process: 'DSH NEXT', active: false },
  { hwnd: 0x50C80, title: '记事本 - Notepad', process: 'Notepad', active: true },
  { hwnd: 0x50C81, title: '记事本 - 其他', process: 'Notepad', active: false },
]

describe('uia window selector parsing', () => {
  it('accepts numbers, hex, decimal strings and title fragments', () => {
    expect(parseWindowSelector(0x50C80)).toEqual({ kind: 'hwnd', hwnd: 0x50C80 })
    expect(parseWindowSelector('0x50c80')).toEqual({ kind: 'hwnd', hwnd: 0x50C80 })
    expect(parseWindowSelector('330880')).toEqual({ kind: 'hwnd', hwnd: 330880 })
    expect(parseWindowSelector('  记事本  ')).toEqual({ kind: 'text', text: '记事本' })
    expect(parseWindowSelector('0x1A2B')).toEqual({ kind: 'hwnd', hwnd: 0x1A2B })
  })

  it('treats blank, non-positive and non-finite values as no selector', () => {
    expect(parseWindowSelector(undefined)).toEqual({ kind: 'none' })
    expect(parseWindowSelector(null)).toEqual({ kind: 'none' })
    expect(parseWindowSelector('   ')).toEqual({ kind: 'none' })
    expect(parseWindowSelector('0x0')).toEqual({ kind: 'none' })
    expect(parseWindowSelector('0')).toEqual({ kind: 'none' })
    expect(parseWindowSelector(0)).toEqual({ kind: 'none' })
    expect(parseWindowSelector(-5)).toEqual({ kind: 'none' })
    expect(parseWindowSelector(Number.NaN)).toEqual({ kind: 'none' })
  })
})

describe('uia window resolution', () => {
  it('resolves an exact handle and refuses a missing one', () => {
    const ok = resolveWindow(WINDOWS, { kind: 'hwnd', hwnd: 0x50C80 })
    expect(ok.ok).toBe(true)
    if (ok.ok) expect(ok.window.process).toBe('Notepad')
    const missing = resolveWindow(WINDOWS, { kind: 'hwnd', hwnd: 0xDEAD })
    expect(missing.ok).toBe(false)
    if (!missing.ok) expect(missing.error).toContain('ui_tree')
  })

  it('matches title or process name, preferring the active window', () => {
    const byTitle = resolveWindow(WINDOWS, { kind: 'text', text: 'harness' })
    expect(byTitle.ok).toBe(true)
    if (byTitle.ok) expect(byTitle.hwnd).toBe(0x12E09B2)

    const byProcess = resolveWindow(WINDOWS, { kind: 'text', text: 'notepad' })
    expect(byProcess.ok).toBe(true)
    if (byProcess.ok) expect(byProcess.hwnd).toBe(0x50C80)

    const byOther = resolveWindow(WINDOWS, { kind: 'text', text: '记事本' })
    expect(byOther.ok).toBe(true)
    if (byOther.ok) expect(byOther.hwnd).toBe(0x50C80)
  })

  it('prefers an exact title over a substring match when none is active', () => {
    const noActive = WINDOWS.map(w => ({ ...w, active: false }))
    const exact = resolveWindow(noActive, { kind: 'text', text: '记事本 - 其他' })
    expect(exact.ok).toBe(true)
    if (exact.ok) expect(exact.hwnd).toBe(0x50C81)
  })

  it('explains a miss instead of guessing', () => {
    const miss = resolveWindow(WINDOWS, { kind: 'text', text: '微信' })
    expect(miss.ok).toBe(false)
    if (!miss.ok) expect(miss.error).toContain('微信')
  })
})

describe('uia response rendering', () => {
  it('passes window listings and trees through', () => {
    expect(renderUiaResponse({ ok: true, text: '共 2 个窗口' })).toBe('共 2 个窗口')
    expect(renderUiaResponse({ ok: true, text: '窗口 hwnd=0x1：记事本\n e1 Edit value=""' })).toBe('窗口 hwnd=0x1：记事本\n e1 Edit value=""')
  })

  it('shows failures with their code', () => {
    expect(renderUiaResponse({ ok: false, code: 'stale_ref', error: '控件编号 e9 已失效' })).toBe('失败（stale_ref）：控件编号 e9 已失效')
    expect(renderUiaResponse({ ok: false, error: 'boom' })).toBe('失败：boom')
  })

  it('summarizes an action with refreshed tree or note', () => {
    const refreshed = renderUiaResponse({
      ok: true,
      done: 'invoked',
      element: 'Button "保存"',
      refreshed: true,
      text: '窗口 hwnd=0x1：记事本\n e1 Edit value="ok"',
    })
    expect(refreshed).toBe('ui_act 已触发：Button "保存"。\n窗口 hwnd=0x1：记事本\n e1 Edit value="ok"')

    const plain = renderUiaResponse({ ok: true, done: 'value_set', element: 'Edit "搜索"', refreshed: false })
    expect(plain).toBe('ui_act 已写入内容：Edit "搜索"。')

    const noted = renderUiaResponse({ ok: true, done: 'invoked', element: 'Button "关闭"', note: '原窗口已关闭' })
    expect(noted).toBe('ui_act 已触发：Button "关闭"。原窗口已关闭')
  })
})

describe('uia tool registration', () => {
  it('registers ui_tree and ui_act on the plugin scope', () => {
    const tools: Array<{ name?: string; description?: string; execute?: (args: any, exec?: any) => Promise<any> }> = []
    const ctx = { tools: { register: (candidate: any) => { tools.push(candidate) } } }
    registerUiaTools(ctx as any)
    expect(tools.map(t => t.name)).toEqual(['ui_tree', 'ui_act'])
    expect(tools[0]?.description).toContain('无障碍树')
    expect(tools[1]?.description).toContain('refresh')
  })

  it('rejects invalid arguments before spawning the helper', async () => {
    const tools: any[] = []
    registerUiaTools({ tools: { register: (candidate: any) => { tools.push(candidate) } } } as any)
    const uiTree = tools.find(t => t.name === 'ui_tree')
    const uiAct = tools.find(t => t.name === 'ui_act')
    expect(await uiTree.execute({ window: '0' })).toMatchObject({ ok: false, code: 'bad_window' })
    expect(await uiAct.execute({ ref: '  ', action: 'click' })).toMatchObject({ ok: false, code: 'bad_args' })
    // The tool framework validates the action enum before execute() is reached.
    await expect(uiAct.execute({ ref: 'e1', action: '' })).rejects.toThrow()
    await expect(uiAct.execute({ ref: 'e1', action: 'bogus' })).rejects.toThrow()
  })

  it('forwards the agent abort signal into the UIA request', async () => {
    const tools: any[] = []
    let seenSignal: AbortSignal | undefined
    const client = {
      async request(_method: string, _params: Record<string, unknown>, _timeout?: number, signal?: AbortSignal) {
        seenSignal = signal
        return { ok: true, refreshed: false }
      },
    }
    registerUiaTools({ tools: { register: (candidate: any) => { tools.push(candidate) } } } as any, { client: client as any })
    const controller = new AbortController()
    const uiAct = tools.find(t => t.name === 'ui_act')
    await uiAct.execute({ ref: 'e1', action: 'click', refresh: false }, { signal: controller.signal })
    expect(seenSignal).toBe(controller.signal)
  })
})

describe('uia cancellation', () => {
  it('does not start a helper for an already aborted request', async () => {
    const client = new UiaClient()
    const controller = new AbortController()
    controller.abort()
    const result = await client.request('act', {}, 1000, controller.signal)
    expect(result).toMatchObject({ ok: false, code: 'aborted', cancelled: true, completionUnknown: true })
    expect((client as any).child).toBeNull()
  })

  it('kills an in-flight helper and reports completion as unknown', { skip: process.platform !== 'win32' }, async () => {
    const client = new UiaClient({ timeoutMs: 10_000 })
    const controller = new AbortController()
    try {
      const pending = client.request('act', { ref: 'e1', action: 'click' }, 10_000, controller.signal)
      await new Promise((resolve) => setTimeout(resolve, 20))
      controller.abort()
      const result = await pending
      expect(result).toMatchObject({ ok: false, code: 'aborted', cancelled: true, completionUnknown: true })
      expect((client as any).child).toBeNull()
    } finally {
      client.dispose()
    }
  })

  it('does not start a queued request after it was aborted', { skip: process.platform !== 'win32' }, async () => {
    const client = new UiaClient({ timeoutMs: 10_000 })
    const first = new AbortController()
    const second = new AbortController()
    try {
      const active = client.request('act', { ref: 'e1', action: 'click' }, 10_000, first.signal)
      const queued = client.request('act', { ref: 'e2', action: 'click' }, 10_000, second.signal)
      second.abort()
      first.abort()
      expect(await queued).toMatchObject({ ok: false, code: 'aborted', cancelled: true })
      expect(await active).toMatchObject({ ok: false, code: 'aborted', cancelled: true })
      expect((client as any).child).toBeNull()
    } finally {
      client.dispose()
    }
  })
})

describe('uia helper script asset', () => {
  it('is embedded with the protocol loop and no template interpolation leaks', () => {
    expect(UIA_HELPER_SCRIPT).toContain('[DshOrbUia.Engine]::Act(')
    expect(UIA_HELPER_SCRIPT).toContain('[Console]::Out.WriteLine($resp)')
    expect(UIA_HELPER_SCRIPT).toContain('InvokePattern.Pattern.ProgrammaticName')
    expect(UIA_HELPER_SCRIPT).toContain('child.Current.IsPassword')
    expect(UIA_HELPER_SCRIPT).toContain('el.Current.IsPassword')
    expect(UIA_HELPER_SCRIPT).toContain('secure_field')
  })
})
