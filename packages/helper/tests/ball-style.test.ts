import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const source = (relative: string): string => readFileSync(join(here, relative), 'utf8').replaceAll('\r\n', '\n')
const main = source('../src/main.ts')
const preload = source('../preload.cjs')
const shell = source('../assets/shell.js')
const floating = source('../assets/floating.css')
const chat = source('../assets/chat.css')
const PALETTES = ['default', 'ocean', 'sakura', 'mint', 'amber', 'lavender']

function block(css: string, selector: string): string {
  const start = css.indexOf(`${selector} {`)
  assert.notEqual(start, -1, `missing CSS rule ${selector}`)
  const end = css.indexOf('}', start)
  assert.notEqual(end, -1, `unterminated CSS rule ${selector}`)
  return css.slice(start + selector.length + 2, end)
}

function token(rule: string, name: string): string {
  const match = rule.match(new RegExp(`${name}:\\s*([^;]+);`))
  assert.ok(match, `missing ${name}`)
  return match[1].trim()
}

function rgb(raw: string): [number, number, number] {
  const hex = raw.match(/^#([0-9a-f]{6})$/i)
  if (hex) {
    const n = parseInt(hex[1], 16)
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255]
  }
  const triple = raw.match(/^rgb\((\d+),\s*(\d+),\s*(\d+)\)$/)
  const bare = raw.match(/^(\d+),\s*(\d+),\s*(\d+)$/)
  const parts = triple ?? bare
  assert.ok(parts, `unsupported colour ${raw}`)
  return [Number(parts[1]), Number(parts[2]), Number(parts[3])]
}

function luminance([r, g, b]: [number, number, number]): number {
  const channel = (value: number): number => {
    const s = value / 255
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(rgb(a)), luminance(rgb(b))].sort((x, y) => y - x)
  return (hi + 0.05) / (lo + 0.05)
}

describe('ball style relay in the helper main process', () => {
  it('validates the socket ball-style message, caches it and forwards it to the page', () => {
    assert.match(main, /type BallPalette = 'default' \| 'ocean' \| 'sakura' \| 'mint' \| 'amber' \| 'lavender'/)
    assert.match(main, /let lastBallStyle: BallStyle \| undefined/)
    assert.match(main, /if \(record\.type === 'ball-style'\) \{\s*const style = readBallStyle\(\(record as \{ style\?: unknown \}\)\.style\)\s*if \(style === undefined\) return\s*lastBallStyle = style\s*win\.webContents\.send\('orb:ball-style', style\)\s*return\s*\}/)
    assert.match(main, /if \(typeof value !== 'object' \|\| value === null\) return undefined/)
    assert.match(main, /panelOpacity: readBallNumber\(record\.panelOpacity, BALL_PANEL_OPACITY_RANGE\.min, BALL_PANEL_OPACITY_RANGE\.max\)/)
    assert.match(main, /fontScale: readBallNumber\(record\.fontScale, BALL_FONT_SCALE_RANGE\.min, BALL_FONT_SCALE_RANGE\.max\)/)
    assert.match(main, /BALL_PANEL_OPACITY_RANGE = \{ min: 0\.75, max: 1 \}/)
    assert.match(main, /BALL_FONT_SCALE_RANGE = \{ min: 0\.9, max: 1\.2 \}/)
    assert.match(main, /Math\.min\(max, Math\.max\(min, value\)\)/)
  })

  it('replays the cached style when the page finishes loading', () => {
    assert.match(main, /win\.webContents\.on\('did-finish-load', \(\) => \{[\s\S]*?lastBallStyle !== undefined\) win\.webContents\.send\('orb:ball-style', lastBallStyle\)/)
  })
})

describe('ball style preload bridge', () => {
  it('exposes onBallStyle subscribed to orb:ball-style', () => {
    const listeners = new Map<string, (...args: unknown[]) => void>()
    const exposed: Record<string, Record<string, (...args: unknown[]) => unknown>> = {}
    const fakeRequire = (name: string) => {
      assert.equal(name, 'electron')
      return {
        contextBridge: { exposeInMainWorld(key: string, value: Record<string, (...args: unknown[]) => unknown>) { exposed[key] = value } },
        ipcRenderer: {
          on(channel: string, handler: (...args: unknown[]) => void) { listeners.set(channel, handler) },
          send() {},
          invoke() { return Promise.resolve() },
        },
      }
    }
    new Function('require', preload)(fakeRequire)
    const api = exposed.dshOrb
    assert.equal(typeof api.onBallStyle, 'function')
    assert.equal(typeof api.onMicState, 'function')
    const received: unknown[] = []
    api.onBallStyle((style: unknown) => { received.push(style) })
    assert.ok(listeners.has('orb:ball-style'))
    const payload = { palette: 'ocean', panelOpacity: 0.9, fontScale: 1.1 }
    listeners.get('orb:ball-style')?.({}, payload)
    assert.deepEqual(received, [payload])
  })
})

describe('ball style renderer state and clamping', () => {
  it('declares the default style and subscribes in shell.js', () => {
    assert.match(shell, /let ballStyle = \{ palette: 'default', panelOpacity: 1, fontScale: 1 \}/)
    assert.match(shell, /api\.onBallStyle\?\.\(\(next\) => \{ applyBallStyle\(next\) \}\)/)
    assert.match(shell, /const BALL_PALETTES = \['default', 'ocean', 'sakura', 'mint', 'amber', 'lavender'\]/)
    assert.match(shell, /document\.body\.dataset\.ballPalette = ballStyle\.palette/)
    assert.match(shell, /document\.body\.style\.setProperty\('--panel-alpha', String\(ballStyle\.panelOpacity\)\)/)
    assert.match(shell, /document\.body\.style\.setProperty\('--ball-font-scale', String\(ballStyle\.fontScale\)\)/)
  })

  it('normalises palette, clamps knobs and ignores malformed payloads', () => {
    const start = shell.indexOf('const BALL_PALETTES =')
    const end = shell.indexOf('/**\n   * Re-apply every static label.', start)
    assert.ok(start > 0 && end > start, 'ball style helpers not found in shell.js')
    const props = new Map<string, string>()
    const body = { dataset: {} as Record<string, string>, style: { setProperty(key: string, value: string) { props.set(key, value) } } }
    const factory = new Function('document', `${shell.slice(start, end)}\nreturn { readBallStyle, applyBallStyle, current: () => ballStyle }`)
    const model = factory({ body })
    assert.deepEqual(model.current(), { palette: 'default', panelOpacity: 1, fontScale: 1 })

    model.applyBallStyle(null)
    model.applyBallStyle('ocean')
    assert.deepEqual(model.current(), { palette: 'default', panelOpacity: 1, fontScale: 1 })
    assert.deepEqual(body.dataset, {})

    model.applyBallStyle({ palette: 'neon', panelOpacity: 0.1, fontScale: 9 })
    assert.deepEqual(model.current(), { palette: 'default', panelOpacity: 0.75, fontScale: 1.2 })
    assert.equal(body.dataset.ballPalette, 'default')
    assert.equal(props.get('--panel-alpha'), '0.75')
    assert.equal(props.get('--ball-font-scale'), '1.2')

    model.applyBallStyle({ palette: 'sakura', panelOpacity: '0.8', fontScale: Number.NaN })
    assert.deepEqual(model.current(), { palette: 'sakura', panelOpacity: 1, fontScale: 1 })
    assert.equal(body.dataset.ballPalette, 'sakura')

    model.applyBallStyle({ palette: 'ocean', panelOpacity: 0.86, fontScale: 1.05 })
    assert.deepEqual(model.current(), { palette: 'ocean', panelOpacity: 0.86, fontScale: 1.05 })
    assert.equal(body.dataset.ballPalette, 'ocean')
    assert.equal(props.get('--ball-font-scale'), '1.05')
  })
})

describe('ball style CSS', () => {
  it('defines panel alpha and font scale defaults without making panel text transparent', () => {
    assert.match(floating, /--ball-font-scale: 1;/)
    assert.match(floating, /--panel-alpha: 1;/)
    const panel = block(floating, '#panel')
    assert.match(panel, /background: rgba\(var\(--panel-rgb\), var\(--panel-alpha\)\)/)
    assert.equal(panel.includes('background: var(--white)'), false)
    assert.equal(panel.includes('opacity: var('), false)
    assert.equal(/opacity:\s*var\(--panel-alpha\)/.test(floating), false)
    assert.equal(/#panel[^{]*\{[^}]*opacity:\s*(0?\.\d+|var\()/.test(floating), false)
    const prompt = block(floating, '#prompt')
    assert.match(prompt, /font-size: calc\(13px \* var\(--ball-font-scale, 1\)\)/)
    assert.match(floating, /--dsh-content-font-size: calc\(14px \* var\(--ball-font-scale, 1\)\)/)
  })

  it('ships all six palettes for chrome and chat in light and dark themes', () => {
    for (const palette of PALETTES) {
      const lightFloating = block(floating, `body[data-ball-palette="${palette}"]`)
      assert.match(lightFloating, /--panel-rgb: \d+, \d+, \d+;/)
      const darkFloating = block(floating, `body[data-ds-dark-theme][data-ball-palette="${palette}"]`)
      assert.match(darkFloating, /--panel-rgb: \d+, \d+, \d+;/)
      const lightChat = block(chat, `body[data-ball-palette="${palette}"]`)
      assert.match(lightChat, /--dsw-specific-bubble:/)
      assert.match(lightChat, /--dsw-alias-label-primary:/)
      const darkChat = block(chat, `body[data-ds-dark-theme][data-ball-palette="${palette}"]`)
      assert.match(darkChat, /--dsw-specific-bubble:/)
      assert.match(darkChat, /--dsw-alias-label-primary:/)
    }
    assert.match(chat, /body\[data-ball-palette\] #transcript \{\s*font-size: calc\(14px \* var\(--ball-font-scale, 1\)\);\s*\}/)
    assert.match(chat, /body\[data-ball-palette\] #transcript \.user-bubble \{[^}]*background: var\(--dsw-specific-bubble\);[^}]*color: var\(--dsw-alias-label-primary\);/s)
  })

  it('keeps palette ink and secondary text readable on panels and bubbles', () => {
    for (const palette of PALETTES) {
      for (const selector of [`body[data-ball-palette="${palette}"]`, `body[data-ds-dark-theme][data-ball-palette="${palette}"]`]) {
        const chrome = palette === 'default' && selector.startsWith('body[data-ds-dark') ? block(floating, selector) : block(floating, selector)
        const panel = token(chrome, '--panel-rgb')
        assert.ok(contrast(token(chrome, '--black'), panel) >= 7, `${selector} primary ink contrast`)
        assert.ok(contrast(token(chrome, '--pin'), panel) >= 4.5, `${selector} secondary ink contrast`)
        const theme = block(chat, selector)
        assert.ok(contrast(token(theme, '--dsw-alias-label-primary'), token(theme, '--dsw-specific-bubble')) >= 4.5, `${selector} bubble contrast`)
      }
    }
  })
})
