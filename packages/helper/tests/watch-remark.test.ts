import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  readWatchRemarkText,
  recentWatchRemark,
  WATCH_REMARK_MAX_TEXT,
  WATCH_REMARK_REPLAY_MS,
  WATCH_REMARK_VISIBLE_MS,
  WATCH_REMARK_WINDOW,
  watchRemarkWindowBounds,
} from '../src/watch-remark.ts'
import { createRemarkController } from '../assets/watch-remark-core.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const source = (relative: string): string => readFileSync(join(here, relative), 'utf8').replaceAll('\r\n', '\n')
const main = source('../src/main.ts')
const overlays = source('../src/overlays.ts')
const preload = source('../preload.cjs')
const remarkPreload = source('../assets/watch-remark-preload.cjs')
const shell = source('../assets/shell.js')
const floating = source('../assets/floating.css')
const bubbleCss = source('../assets/watch-remark.css')
const bubbleJs = source('../assets/watch-remark.js')

function expose(code: string): { api: any; listeners: Map<string, (...args: any[]) => void>; removed: string[]; sent: unknown[][] } {
  const listeners = new Map<string, (...args: any[]) => void>()
  const removed: string[] = []
  const sent: unknown[][] = []
  const exposed: Record<string, any> = {}
  const fakeRequire = (name: string) => {
    assert.equal(name, 'electron')
    return {
      contextBridge: { exposeInMainWorld(key: string, value: unknown) { exposed[key] = value } },
      ipcRenderer: {
        on(channel: string, handler: (...args: any[]) => void) { listeners.set(channel, handler) },
        removeListener(channel: string, handler: (...args: any[]) => void) { removed.push(channel); if (listeners.get(channel) === handler) listeners.delete(channel) },
        send(...args: unknown[]) { sent.push(args) },
        invoke() { return Promise.resolve() },
      },
    }
  }
  new Function('require', code)(fakeRequire)
  return { api: exposed.dshOrb ?? exposed.watchRemark, listeners, removed, sent }
}

describe('watch-remark validation and placement', () => {
  it('accepts only non-empty text and truncates defensively to 200 code points', () => {
    assert.equal(readWatchRemarkText(undefined), undefined)
    assert.equal(readWatchRemarkText(null), undefined)
    assert.equal(readWatchRemarkText(42), undefined)
    assert.equal(readWatchRemarkText('   '), undefined)
    assert.equal(readWatchRemarkText('  这关的 Boss 要躲红圈！  '), '这关的 Boss 要躲红圈！')
    assert.equal(readWatchRemarkText('😀'.repeat(250))?.length, 400)
    assert.equal(Array.from(readWatchRemarkText('😀'.repeat(250)) ?? '').length, WATCH_REMARK_MAX_TEXT)
    assert.equal(WATCH_REMARK_MAX_TEXT, 200)
  })

  it('replays only remarks younger than 15 seconds', () => {
    const remark = { text: '注意左边', at: 1_000 }
    assert.equal(WATCH_REMARK_REPLAY_MS, 15_000)
    assert.equal(recentWatchRemark(remark, 15_999), remark)
    assert.equal(recentWatchRemark(remark, 16_000), undefined)
    assert.equal(recentWatchRemark(remark, 999), undefined)
    assert.equal(recentWatchRemark(undefined, 1_000), undefined)
  })

  it('floats above the ball centered, flips below near the top, and stays inside the work area', () => {
    const workArea = { x: 0, y: 0, width: 1920, height: 1040 }
    const middle = watchRemarkWindowBounds({ x: 900, y: 500, width: 96, height: 96 }, workArea)
    assert.equal(middle.width, WATCH_REMARK_WINDOW.width)
    assert.equal(middle.height, WATCH_REMARK_WINDOW.height)
    assert.equal(middle.x, Math.round(900 + 48 - 136))
    assert.equal(middle.y, 500 - 4 - 120)
    const top = watchRemarkWindowBounds({ x: 900, y: 10, width: 96, height: 96 }, workArea)
    assert.equal(top.y, 10 + 96 + 4)
    const left = watchRemarkWindowBounds({ x: 2, y: 500, width: 96, height: 96 }, workArea)
    assert.equal(left.x, 0)
    const right = watchRemarkWindowBounds({ x: 1900, y: 500, width: 96, height: 96 }, workArea)
    assert.equal(right.x, 1920 - 272)
    const bottom = watchRemarkWindowBounds({ x: 900, y: 1030, width: 96, height: 96 }, workArea)
    assert.ok(bottom.y >= 0 && bottom.y + 120 <= 1040)
  })
})

describe('watch-remark main and overlay wiring', () => {
  it('main.ts validates, caches with receipt time, forwards to the ball page and the overlay', () => {
    assert.match(main, /let lastWatchRemark: WatchRemark \| undefined/)
    assert.match(main, /if \(record\.type === 'watch-remark'\) \{\s*const text = readWatchRemarkText\(\(record as \{ text\?: unknown \}\)\.text\)\s*if \(text === undefined\) return\s*const remark: WatchRemark = \{ text, at: Date\.now\(\) \}\s*lastWatchRemark = remark\s*win\.webContents\.send\('orb:watch-remark', remark\)\s*overlays\?\.watchRemark\(remark\)\s*return\s*\}/)
    assert.match(main, /const freshRemark = recentWatchRemark\(lastWatchRemark, Date\.now\(\)\)\s*if \(freshRemark !== undefined\) \{\s*win\.webContents\.send\('orb:watch-remark', freshRemark\)\s*overlays\?\.watchRemark\(freshRemark\)\s*\}/)
  })

  it('overlay window is transparent, never focusable, shown inactive and click-through until hover', () => {
    const open = overlays.slice(overlays.indexOf('function openRemark'), overlays.indexOf('function openFrame'))
    assert.match(open, /transparent: true/)
    assert.match(open, /focusable: false/)
    assert.match(open, /show: false/)
    assert.match(open, /skipTaskbar: true/)
    assert.match(open, /watch-remark-preload\.cjs/)
    assert.match(open, /created\.setIgnoreMouseEvents\(true, \{ forward: true \}\)/)
    const show = overlays.slice(overlays.indexOf('function showRemark'), overlays.indexOf("ipcMain.on('orb:remark-hover'"))
    assert.match(show, /watchRemarkWindowBounds\(bounds/)
    assert.match(show, /remark\.showInactive\(\)/)
    assert.match(show, /remark\.setAlwaysOnTop\(true, 'screen-saver'\)/)
    assert.match(show, /bounds\.width > COLLAPSED_BALL_MAX/)
    assert.equal(overlays.includes('ball.setBounds'), false)
    assert.equal(main.includes('win.setBounds'), false)
    assert.match(main, /if \(expanded\) overlays\?\.hideRemark\(\)/)
    assert.match(overlays, /ipcMain\.on\('orb:remark-open',[\s\S]*?ball\.webContents\.send\('orb:open-chat'\)[\s\S]*?ball\.showInactive\(\)/)
    assert.equal(overlays.includes('ball.focus'), false)
  })
})

describe('watch-remark preload bridges', () => {
  it('preload.cjs exposes onWatchRemark/onOpenChat with callback validation and unsubscribe', () => {
    const { api, listeners, removed } = expose(preload)
    assert.equal(typeof api.onWatchRemark, 'function')
    assert.equal(typeof api.onOpenChat, 'function')
    assert.equal(typeof api.onBallStyle, 'function')
    const invalid = api.onWatchRemark('not a function')
    assert.equal(typeof invalid, 'function')
    const seen: unknown[] = []
    const off = api.onWatchRemark((remark: unknown) => { seen.push(remark) })
    const payload = { text: '好球！', at: 123 }
    listeners.get('orb:watch-remark')?.({}, payload)
    assert.deepEqual(seen, [payload])
    off()
    assert.equal(listeners.has('orb:watch-remark'), false)
    assert.ok(removed.includes('orb:watch-remark'))
    let opened = 0
    api.onOpenChat(() => { opened++ })
    listeners.get('orb:open-chat')?.({})
    assert.equal(opened, 1)
  })

  it('dedicated bubble preload only exposes remark, hide, hover, open and dismiss', () => {
    const { api, listeners, sent, removed } = expose(remarkPreload)
    assert.deepEqual(Object.keys(api).sort(), ['dismiss', 'hover', 'onHide', 'onRemark', 'openChat'])
    const seen: string[] = []
    const off = api.onRemark((remark: { text: string }) => { seen.push(remark.text) })
    listeners.get('orb:watch-remark')?.({}, { text: '稳住', at: 1 })
    assert.deepEqual(seen, ['稳住'])
    off()
    assert.ok(removed.includes('orb:watch-remark'))
    api.hover(true)
    api.openChat()
    api.dismiss()
    assert.deepEqual(sent, [['orb:remark-hover', true], ['orb:remark-open'], ['orb:remark-dismiss']])
  })
})

describe('watch-remark bubble controller timing', () => {
  function fakeTimers() {
    let next = 1
    const timers = new Map<number, { fn: () => void; ms: number }>()
    return {
      timers,
      setTimeout(fn: () => void, ms: number) { const id = next++; timers.set(id, { fn, ms }); return id },
      clearTimeout(id: number) { timers.delete(id) },
      fire() { const [id, entry] = [...timers.entries()][0] ?? []; if (id === undefined || entry === undefined) return; timers.delete(id); entry.fn() },
    }
  }

  it('shows for 8.5s, replaces text and resets the timer, pauses on hover and resumes', () => {
    const clock = fakeTimers()
    const states: Array<{ visible: boolean; text: string; hovered: boolean }> = []
    const controller = createRemarkController({ setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout, onChange: (s: any) => states.push(s) })
    assert.equal(WATCH_REMARK_VISIBLE_MS, 8500)
    assert.equal(controller.show('  好球！  '), true)
    assert.deepEqual(controller.state(), { visible: true, text: '好球！', hovered: false })
    assert.equal(clock.timers.size, 1)
    assert.equal([...clock.timers.values()][0]?.ms, 8500)
    assert.equal(controller.show('   '), false)
    assert.equal(controller.show(42 as any), false)
    controller.show('小心左边')
    assert.equal(clock.timers.size, 1)
    assert.deepEqual(controller.state(), { visible: true, text: '小心左边', hovered: false })
    controller.pause()
    assert.equal(controller.state().hovered, true)
    assert.equal(clock.timers.size, 0)
    controller.resume()
    assert.equal(controller.state().hovered, false)
    assert.equal(clock.timers.size, 1)
    clock.fire()
    assert.equal(controller.state().visible, false)
    assert.equal(states.at(-1)?.visible, false)
    controller.show('再来一句')
    controller.hide()
    assert.deepEqual(controller.state(), { visible: false, text: '再来一句', hovered: false })
    assert.equal(clock.timers.size, 0)
  })
})

describe('watch-remark bubble DOM, CSS and ball feedback', () => {
  it('renderer shows/hides the new-class bubble, pauses on hover and opens chat on click', async () => {
    const classes = new Set<string>()
    const attrs = new Map<string, string>()
    const handlers: Record<string, (event?: any) => void> = {}
    const bubble = {
      classList: { toggle(name: string, on: boolean) { if (on) classes.add(name); else classes.delete(name) } },
      setAttribute(name: string, value: string) { attrs.set(name, value) },
      addEventListener(name: string, fn: (event?: any) => void) { handlers[name] = fn },
    }
    const text = { textContent: '' }
    let onRemark: ((remark: unknown) => void) | undefined
    let onHide: (() => void) | undefined
    const calls: unknown[][] = []
    const api = {
      onRemark(cb: (remark: unknown) => void) { onRemark = cb },
      onHide(cb: () => void) { onHide = cb },
      hover(active: boolean) { calls.push(['hover', active]) },
      openChat() { calls.push(['open']) },
      dismiss() { calls.push(['dismiss']) },
    }
    const g = globalThis as any
    g.window = { watchRemark: api, addEventListener() {} }
    g.document = { querySelector(selector: string) { return selector === '#remark' ? bubble : selector === '#remark-text' ? text : null }, addEventListener() {} }
    await import('../assets/watch-remark.js')
    assert.equal(typeof onRemark, 'function')
    onRemark?.({ text: '这波漂亮', at: 1 })
    assert.equal(text.textContent, '这波漂亮')
    assert.equal(classes.has('is-visible'), true)
    assert.equal(attrs.get('aria-hidden'), 'false')
    onRemark?.({ text: '第二句', at: 2 })
    assert.equal(text.textContent, '第二句')
    handlers.pointerenter?.()
    assert.deepEqual(calls.at(-1), ['hover', true])
    handlers.pointerleave?.()
    assert.deepEqual(calls.at(-1), ['hover', false])
    handlers.click?.({ preventDefault() {} })
    assert.deepEqual(calls.at(-1), ['open'])
    assert.equal(classes.has('is-visible'), false)
    onRemark?.({ text: '第三句', at: 3 })
    onHide?.()
    assert.equal(classes.has('is-visible'), false)
  })

  it('CSS is fixed, rounded, clamped to three lines, hidden pointer-events:none and only opacity/transform animate', () => {
    assert.match(bubbleCss, /\.remark \{[\s\S]*?position: fixed;/s)
    assert.match(bubbleCss, /\.remark \{[\s\S]*?max-width: 240px;/s)
    assert.match(bubbleCss, /\.remark \{[\s\S]*?border-radius: 12px;/s)
    assert.match(bubbleCss, /\.remark \{[\s\S]*?font-size: 13px;/s)
    assert.match(bubbleCss, /\.remark \{[\s\S]*?line-height: 1\.45;/s)
    assert.match(bubbleCss, /\.remark \{[\s\S]*?padding: 8px 11px;/s)
    assert.match(bubbleCss, /\.remark \{[\s\S]*?opacity: 0;[\s\S]*?transform: translateX\(-50%\) translateY\(6px\) scale\(0\.98\);[\s\S]*?pointer-events: none;/s)
    assert.match(bubbleCss, /\.remark\.is-visible \{[\s\S]*?opacity: 1;[\s\S]*?pointer-events: auto;/s)
    assert.match(bubbleCss, /-webkit-line-clamp: 3;/)
    assert.match(bubbleCss, /word-break: break-word;/)
    assert.match(bubbleCss, /transition: opacity 180ms ease, transform 180ms ease;/)
    assert.equal(/transition:[^;]*(?:width|height|left|bottom)/.test(bubbleCss), false)
    assert.match(bubbleJs, /bubble\.classList\.toggle\('is-visible', state\.visible\)/)
    assert.match(bubbleJs, /addEventListener\('pointerenter', \(\) => \{ controller\.pause\(\); api\.hover\(true\) \}\)/)
    assert.match(bubbleJs, /addEventListener\('pointerleave', \(\) => \{ controller\.resume\(\); api\.hover\(false\) \}\)/)
  })

  it('ball pulse only animates box-shadow and keeps drag, size and ball-style intact', () => {
    assert.match(shell, /ball\.classList\.add\('ball-remark-active'\)/)
    assert.match(shell, /ball\.classList\.remove\('ball-remark-active'\)/)
    assert.match(shell, /setTimeout\(\(\) => \{ ball\.classList\.remove\('ball-remark-active'\) \}, 1600\)/)
    assert.match(shell, /api\.onWatchRemark\?\.\(\(remark\) => \{ pulseBallForRemark\(remark\) \}\)/)
    assert.match(shell, /api\.onOpenChat\?\.\(\(\) => \{ void setExpanded\(true\) \}\)/)
    const start = floating.indexOf('#ball.ball-remark-active {')
    assert.notEqual(start, -1)
    const pulse = floating.slice(start, floating.indexOf('@media (prefers-reduced-motion: reduce)', start))
    assert.match(pulse, /animation: ball-remark-pulse 1600ms ease-out 1;/)
    assert.equal(/\b(width|height|transform|top|left|right|bottom)\s*:/.test(pulse), false)
    assert.match(shell, /api\.onBallStyle\?\.\(\(next\) => \{ applyBallStyle\(next\) \}\)/)
    assert.match(floating, /body\[data-ball-palette="lavender"\]/)
  })
})
