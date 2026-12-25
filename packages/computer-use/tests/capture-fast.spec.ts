import { inflateSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createWindowsDesktopBackend, encodeBgraPng, type WindowsDesktopOps, type WindowsRect } from '../src/windows.ts'
import { maskBgraRegions } from '../src/capture-privacy.ts'
import { observeDesktop } from '../src/observe.ts'
import { observationRasterSize } from '../src/raster.ts'
import { UIA_HELPER_SCRIPT } from '../src/uia-script.ts'
import type { WindowsDesktopSnapshot, WindowsWindowFact } from '../src/windows-foreground.ts'

const SIGNAL = new AbortController().signal
const BOUNDS = { x: 10, y: 20, width: 200, height: 100 }

function fact(overrides: Partial<WindowsWindowFact> = {}): WindowsWindowFact {
  return {
    hwnd: 5,
    pid: 10,
    ownerHwnd: 0,
    className: 'Notepad',
    appName: 'notepad',
    title: 'notes',
    visible: true,
    iconic: false,
    cloaked: false,
    toolWindow: false,
    popup: false,
    frame: BOUNDS,
    monitor: { x: 0, y: 0, width: 1920, height: 1080 },
    monitorDpi: 96,
    ...overrides,
  }
}

function shot(windows: readonly WindowsWindowFact[], foregroundHwnd = windows[0]?.hwnd ?? 0): WindowsDesktopSnapshot {
  return { foregroundHwnd, windows }
}

function fakeOps(overrides: Partial<WindowsDesktopOps> = {}): WindowsDesktopOps {
  return {
    listWindows: () => shot([fact()]),
    capturePng: () => new Uint8Array([137, 80, 78, 71]),
    targetBlocksInput: () => false,
    windowFromPoint: () => 0,
    movePointer: () => undefined,
    mouseButton: () => undefined,
    scrollWheel: () => undefined,
    key: () => undefined,
    saveClipboard: () => ({ entries: [], dropped: [] }),
    restoreClipboard: () => undefined,
    setClipboardText: () => undefined,
    copyImageFile: () => undefined,
    listWindowApps: () => [],
    activateApp: () => false,
    foregroundWindowId: () => 5,
    focusWindow: () => true,
    windowAppName: () => 'notepad',
    launch: () => undefined,
    explorerFolder: () => undefined,
    ...overrides,
  }
}

function stubCtx(): Context {
  return {
    attachments: {
      saveImage: (input: { data: Uint8Array; mediaType: 'image/png' | 'image/jpeg' }) => Promise.resolve({
        attachmentId: 'sha256:stub',
        mediaType: input.mediaType,
        bytes: input.data.byteLength,
        width: 100,
        height: 50,
      }),
    },
  } as unknown as Context
}

function decodePngRgba(png: Uint8Array): { width: number; height: number; rgba: Buffer } {
  const buf = Buffer.from(png)
  expect([...buf.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10])
  const width = buf.readUInt32BE(16)
  const height = buf.readUInt32BE(20)
  const chunks: Buffer[] = []
  let offset = 8
  while (offset < buf.length) {
    const len = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    if (type === 'IDAT') chunks.push(buf.subarray(offset + 8, offset + 8 + len))
    offset += 12 + len
  }
  const raw = inflateSync(Buffer.concat(chunks))
  expect(raw.length).toBe((width * 4 + 1) * height)
  const rgba = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (width * 4 + 1)
    expect(raw[rowStart]).toBe(0)
    raw.copy(rgba, y * width * 4, rowStart + 1, rowStart + 1 + width * 4)
  }
  return { width, height, rgba }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('fast BGRA PNG encoder', () => {
  it('produces valid RGBA PNG rows in top-down and bottom-up order', () => {
    // 2x2 grid, BGRA pixels A(10,20,200,0), B(30,40,50,128), C(60,70,80,0), D(90,100,110,0)
    const bgra = Buffer.from([10, 20, 200, 0, 30, 40, 50, 128, 60, 70, 80, 0, 90, 100, 110, 0])
    const pngTop = encodeBgraPng(2, 2, bgra, false)
    const pngBottom = encodeBgraPng(2, 2, bgra, true)
    expect(observationRasterSize(pngTop)).toEqual({ width: 2, height: 2 })
    expect([...decodePngRgba(pngTop).rgba.subarray(0, 16)]).toEqual([
      200, 20, 10, 255, 50, 40, 30, 255, 80, 70, 60, 255, 110, 100, 90, 255,
    ])
    expect([...decodePngRgba(pngBottom).rgba.subarray(0, 16)]).toEqual([
      80, 70, 60, 255, 110, 100, 90, 255, 200, 20, 10, 255, 50, 40, 30, 255,
    ])
  })

  it('masks password rectangles in BGRA before any PNG encoding', () => {
    const bgra = Buffer.alloc(10 * 10 * 4, 200)
    const regions = [{ x: 12, y: 22, width: 4, height: 3 }]
    maskBgraRegions(bgra, 10, 10, BOUNDS, regions)
    const decoded = decodePngRgba(encodeBgraPng(10, 10, bgra, false))
    // Bounds x=10, y=20: region x=12..16, y=22..25 -> local x=2..6 (with 2px pad -> 0..8), y=2..5 (pad -> 0..7)
    const maskedOffset = (3 * 10 + 2) * 4
    expect([...decoded.rgba.subarray(maskedOffset, maskedOffset + 4)]).toEqual([0, 0, 0, 255])
  })
})

describe('windows captureRaster JPEG contract and privacy', () => {
  it('defaults to JPEG on captureRaster with before-verified sensitive regions', async () => {
    const sensitive = [{ x: 20, y: 30, width: 40, height: 12 }]
    const calls: Array<{ bounds: WindowsRect; options: unknown }> = []
    const host = fakeOps({
      captureRaster: (bounds, options) => {
        calls.push({ bounds, options })
        return { data: Uint8Array.from([0xFF, 0xD8, 0xFF, 0xD9]), mediaType: 'image/jpeg' }
      },
    })
    const backend = createWindowsDesktopBackend(host, {
      secureRegions: () => Promise.resolve(sensitive),
    })
    const result = await backend.capture({ index: 0, bounds: BOUNDS, scale: 1, windowId: 5 })
    expect(result.mediaType).toBe('image/jpeg')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.options).toMatchObject({ format: 'jpeg', sensitiveRegions: sensitive })
  })

  it('honours explicit png format on captureRaster', async () => {
    const seen: unknown[] = []
    const backend = createWindowsDesktopBackend(fakeOps({
      captureRaster: (_bounds, options) => {
        seen.push(options?.format)
        return { data: Uint8Array.from([1]), mediaType: 'image/png' }
      },
    }), { secureRegions: () => Promise.resolve([]) })
    const result = await backend.capture({ index: 0, bounds: BOUNDS, scale: 1 }, SIGNAL, { format: 'png' })
    expect(result.mediaType).toBe('image/png')
    expect(seen).toEqual(['png'])
  })

  it('falls back to capturePng with image/png when captureRaster is not implemented', async () => {
    const backend = createWindowsDesktopBackend(fakeOps(), { secureRegions: () => Promise.resolve([]) })
    const result = await backend.capture({ index: 0, bounds: BOUNDS, scale: 1 }, SIGNAL, { format: 'jpeg' })
    expect(result.mediaType).toBe('image/png')
  })

  it('never calls captureRaster when before password verification fails', async () => {
    const captureRaster = vi.fn(() => ({ data: new Uint8Array([1]), mediaType: 'image/jpeg' as const }))
    const backend = createWindowsDesktopBackend(fakeOps({ captureRaster }), {
      secureRegions: () => Promise.reject(new Error('computer-use: could not verify password fields; screenshot withheld')),
    })
    await expect(backend.capture({ index: 0, bounds: BOUNDS, scale: 1, windowId: 5 })).rejects.toThrow('screenshot withheld')
    expect(captureRaster).not.toHaveBeenCalled()
  })

  it('withholds captureRaster output when password bounds change after capture (TOCTOU)', async () => {
    let calls = 0
    const backend = createWindowsDesktopBackend(fakeOps({
      captureRaster: () => ({ data: new Uint8Array([0xFF, 0xD8]), mediaType: 'image/jpeg' }),
    }), {
      secureRegions: () => {
        calls += 1
        return Promise.resolve(calls === 1 ? [] : [{ x: 20, y: 30, width: 40, height: 12 }])
      },
    })
    await expect(backend.capture({ index: 0, bounds: BOUNDS, scale: 1, windowId: 5 }))
      .rejects.toThrow('password fields changed during capture')
  })

  it('passes format option through observeDesktop (default jpeg, optional png)', async () => {
    const formats: unknown[] = []
    const host = fakeOps({
      captureRaster: (_bounds, options) => {
        formats.push(options?.format)
        return { data: new Uint8Array([0xFF, 0xD8]), mediaType: 'image/jpeg' }
      },
    })
    const backend = createWindowsDesktopBackend(host, { secureRegions: () => Promise.resolve([]) })
    await observeDesktop(stubCtx(), backend, SIGNAL)
    await observeDesktop(stubCtx(), backend, SIGNAL, { format: 'png' })
    expect(formats).toEqual(['jpeg', 'png'])
  })
})

describe('windows listWindows dedup cache', () => {
  it('enumerates windows once per observeDesktop and refreshes after TTL expiry', async () => {
    let now = 1_000_000
    vi.spyOn(Date, 'now').mockImplementation(() => now)
    let listCalls = 0
    let current = shot([fact()])
    const host = fakeOps({
      listWindows: () => {
        listCalls += 1
        return current
      },
      captureRaster: () => ({ data: new Uint8Array([0xFF, 0xD8]), mediaType: 'image/jpeg' }),
    })
    const backend = createWindowsDesktopBackend(host, { secureRegions: () => Promise.resolve([]) })

    const first = await observeDesktop(stubCtx(), backend, SIGNAL)
    expect(listCalls).toBe(1)
    expect(first.screens[0]?.bounds).toEqual(BOUNDS)

    // 50ms later still within the 80ms cache TTL
    now += 50
    current = shot([fact({ hwnd: 7, frame: { x: 50, y: 60, width: 300, height: 200 } })], 7)
    await observeDesktop(stubCtx(), backend, SIGNAL)
    expect(listCalls).toBe(1)

    // 200ms later TTL expired -> fresh enumeration picks up the moved/new window
    now += 200
    const third = await observeDesktop(stubCtx(), backend, SIGNAL)
    expect(listCalls).toBe(2)
    expect(third.screens[0]?.windowId).toBe(7)
    expect(third.screens[0]?.bounds).toEqual({ x: 50, y: 60, width: 300, height: 200 })
  })
})

describe('SecureRegions CacheRequest regression guard', () => {
  it('activates CacheRequest for FindAll without overriding cache TreeScope away from Element', () => {
    const start = UIA_HELPER_SCRIPT.indexOf('public static string SecureRegions')
    const end = UIA_HELPER_SCRIPT.indexOf('static string PatternList', start)
    const body = UIA_HELPER_SCRIPT.slice(start, end)
    expect(body).toContain('new CacheRequest()')
    expect(body).toContain('cache.Activate()')
    expect(body).toContain('field.Cached.IsOffscreen')
    expect(body).toContain('field.Cached.BoundingRectangle')
    // TreeScope=Descendants on a CacheRequest caches descendants of matched elements rather than the
    // matched elements themselves, leaving Cached empty (regression verified by uia-real).
    expect(body).not.toContain('cache.TreeScope = TreeScope.Descendants')
    expect(body).not.toContain('cache.Push()')
  })
})

describe('captureSample', () => {
  it('samples a tiny grid via captureSampleGrid reusing cached listWindows', async () => {
    let listCalls = 0
    const grids: Array<{ bounds: WindowsRect; maxW: number; maxH: number }> = []
    const host = fakeOps({
      listWindows: () => {
        listCalls += 1
        return shot([fact()])
      },
      captureSampleGrid: (bounds, maxW, maxH) => {
        grids.push({ bounds, maxW, maxH })
        return { width: maxW, height: maxH, data: new Uint8Array(maxW * maxH * 4) }
      },
    })
    const backend = createWindowsDesktopBackend(host)
    await backend.listScreens()
    expect(backend.captureSample).toBeDefined()
    const sample = await backend.captureSample!(0)
    expect(sample).toEqual({ width: 96, height: 64, data: expect.any(Uint8Array) })
    expect(sample.data.byteLength).toBe(96 * 64 * 4)
    expect(grids).toEqual([{ bounds: BOUNDS, maxW: 96, maxH: 64 }])
    expect(listCalls).toBe(1)
  })

  it('throws captureSample unavailable when backend ops lack captureSampleGrid', async () => {
    const backend = createWindowsDesktopBackend(fakeOps())
    await expect(backend.captureSample!(0)).rejects.toThrow('computer-use: captureSample unavailable')
  })

  it('honours an already-aborted signal before sampling', async () => {
    const captureSampleGrid = vi.fn((bounds: WindowsRect) => ({ width: 1, height: 1, data: new Uint8Array(4), bounds }))
    const backend = createWindowsDesktopBackend(fakeOps({ captureSampleGrid }))
    const controller = new AbortController()
    controller.abort()
    await expect(backend.captureSample!(0, controller.signal)).rejects.toThrow()
    expect(captureSampleGrid).not.toHaveBeenCalled()
  })
})
