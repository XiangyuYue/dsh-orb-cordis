import { describe, expect, it, vi } from 'vitest'
import { maskBgraRegions, sameCaptureRects } from '../src/capture-privacy.ts'
import { apply as applyScreenWatch } from '../src/screen-watch.ts'

const bounds = { x: 100, y: 100, width: 8, height: 8 }
const password = { x: 101, y: 101, width: 2, height: 2 }

describe('capture password privacy', () => {
  it('masks every BGRA channel with outward padding and preserves other pixels', () => {
    const pixels = new Uint8Array(8 * 8 * 4).fill(127)
    maskBgraRegions(pixels, 8, 8, bounds, [password])
    for (let y = 0; y < 8; y += 1) {
      for (let x = 0; x < 8; x += 1) {
        const offset = (y * 8 + x) * 4
        const masked = x >= 0 && x <= 4 && y >= 0 && y <= 4
        expect([...pixels.slice(offset, offset + 4)], `pixel ${x},${y}`).toEqual(masked ? [0, 0, 0, 255] : [127, 127, 127, 127])
      }
    }
  })

  it('maps physical coordinates into a scaled raster and clips outside regions', () => {
    const pixels = new Uint8Array(4 * 4 * 4).fill(127)
    maskBgraRegions(pixels, 4, 4, bounds, [
      { x: 104, y: 104, width: 2, height: 2 },
      { x: -100, y: -100, width: 2, height: 2 },
    ], 0.5, 0.5)
    const masked = []
    for (let y = 0; y < 4; y += 1) {
      for (let x = 0; x < 4; x += 1) {
        if (pixels[(y * 4 + x) * 4 + 3] === 255) masked.push([x, y])
      }
    }
    expect(masked).toEqual([[0, 0], [1, 0], [2, 0], [3, 0], [0, 1], [1, 1], [2, 1], [3, 1], [0, 2], [1, 2], [2, 2], [3, 2], [0, 3], [1, 3], [2, 3], [3, 3]])
  })

  it('allows DPI rounding but rejects a moved or newly appeared password field', () => {
    expect(sameCaptureRects([password], [{ ...password, x: password.x + 1 }])).toBe(true)
    expect(sameCaptureRects([password], [{ ...password, x: password.x + 2 }])).toBe(false)
    expect(sameCaptureRects([], [password])).toBe(false)
  })

  it('withholds a continuous watch before opening ffmpeg when a password field exists', async () => {
    const tools: any[] = []
    const saveImage = vi.fn()
    const ctx = {
      effect: () => () => undefined,
      tools: { register: (tool: any) => { tools.push(tool) } },
      attachments: { saveImage },
    }
    applyScreenWatch(ctx as any, async () => [password])
    const result = await tools[0].execute({ seconds: 1 }, { signal: new AbortController().signal })
    expect(result).toMatchObject({ ok: false })
    expect(result.error).toContain('密码输入框')
    expect(saveImage).not.toHaveBeenCalled()
  })

  it('fails closed when password inspection itself fails', async () => {
    const tools: any[] = []
    const saveImage = vi.fn()
    const ctx = {
      effect: () => () => undefined,
      tools: { register: (tool: any) => { tools.push(tool) } },
      attachments: { saveImage },
    }
    applyScreenWatch(ctx as any, async () => { throw new Error('UIA unavailable') })
    const result = await tools[0].execute({ seconds: 1 }, { signal: new AbortController().signal })
    expect(result).toMatchObject({ ok: false, error: 'UIA unavailable' })
    expect(saveImage).not.toHaveBeenCalled()
  })
})
