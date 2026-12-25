/** Password-field privacy for model-facing desktop rasters. */

import { getUiaClient } from './uia.ts'

export interface CaptureRect {
  readonly x: number
  readonly y: number
  readonly width: number
  readonly height: number
}

export type SecureRegionProvider = (hwnd: number | undefined, signal?: AbortSignal) => Promise<readonly CaptureRect[]>

function ordered(regions: readonly CaptureRect[]): CaptureRect[] {
  return regions.map(region => ({
    x: region.x,
    y: region.y,
    width: region.width,
    height: region.height,
  })).sort((a, b) => a.x - b.x || a.y - b.y || a.width - b.width || a.height - b.height)
}

/** Compare two UIA snapshots with a 1px tolerance for fractional DPI rounding. */
export function sameCaptureRects(left: readonly CaptureRect[], right: readonly CaptureRect[]): boolean {
  if (left.length !== right.length) return false
  const a = ordered(left)
  const b = ordered(right)
  return a.every((region, index) => {
    const other = b[index]!
    return Math.abs(region.x - other.x) <= 1 && Math.abs(region.y - other.y) <= 1
      && Math.abs(region.width - other.width) <= 1 && Math.abs(region.height - other.height) <= 1
  })
}

/** Read password bounds without ever requesting ValuePattern.Value. Fail closed on uncertainty. */
export async function queryUiaSecureRegions(hwnd: number | undefined, signal?: AbortSignal): Promise<readonly CaptureRect[]> {
  const response = await getUiaClient().request('secure_regions', { hwnd: hwnd ?? 0 }, 15_000, signal)
  signal?.throwIfAborted()
  if (!response.ok) throw new Error('computer-use: could not verify password fields; screenshot withheld')
  const regions = response.regions ?? []
  return ordered(regions.filter(region => Number.isFinite(region.x) && Number.isFinite(region.y)
    && Number.isFinite(region.width) && Number.isFinite(region.height)
    && region.width > 0 && region.height > 0))
}

/**
 * Share this query on `globalThis` so dsh-orb's host reflex bridge (same Node process, separate bundle
 * module) reuses the single lazy UIA helper instead of spawning a second PowerShell process.
 */
export function registerGlobalSecureRegionsHook(): void {
  const g = globalThis as unknown as { __dshOrbQuerySecureRegions?: SecureRegionProvider }
  if (typeof g.__dshOrbQuerySecureRegions !== 'function') {
    g.__dshOrbQuerySecureRegions = queryUiaSecureRegions
  }
}

registerGlobalSecureRegionsHook()

/**
 * Black out physical-screen rectangles in a scaled top-down BGRA raster.
 * Two output pixels of padding cover rounding and resampling at the mask edge.
 */
export function maskBgraRegions(
  pixels: Uint8Array,
  width: number,
  height: number,
  bounds: CaptureRect,
  regions: readonly CaptureRect[],
  scaleX = 1,
  scaleY = 1,
): void {
  for (const region of regions) {
    const left = Math.max(0, Math.floor((region.x - bounds.x) * scaleX) - 2)
    const top = Math.max(0, Math.floor((region.y - bounds.y) * scaleY) - 2)
    const right = Math.min(width, Math.ceil((region.x + region.width - bounds.x) * scaleX) + 2)
    const bottom = Math.min(height, Math.ceil((region.y + region.height - bounds.y) * scaleY) + 2)
    for (let y = top; y < bottom; y += 1) {
      for (let x = left; x < right; x += 1) {
        const offset = (y * width + x) * 4
        pixels[offset] = 0
        pixels[offset + 1] = 0
        pixels[offset + 2] = 0
        pixels[offset + 3] = 255
      }
    }
  }
}
