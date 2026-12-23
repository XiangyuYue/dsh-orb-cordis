/**
 * Persistent look-and-feel for the floating ball's panels and bubbles.
 *
 * The profile file is the single source of truth: the desktop settings page, the helper
 * and the phone bridge all write through {@link writeBallStyle}, and every successful
 * write synchronously notifies in-process subscribers so the live helper repaints without
 * a restart. Reads are total: a missing or corrupted file behaves like the defaults.
 */

import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

export type BallPalette = 'default' | 'ocean' | 'sakura' | 'mint' | 'amber' | 'lavender'

export interface BallStyle {
  palette: BallPalette
  panelOpacity: number
  fontScale: number
}

export const BALL_PALETTES: readonly BallPalette[] = ['default', 'ocean', 'sakura', 'mint', 'amber', 'lavender']
export const BALL_STYLE_FILE = 'orb-ball-style.json'
export const DEFAULT_BALL_STYLE: BallStyle = Object.freeze({ palette: 'default', panelOpacity: 1, fontScale: 1 })

const STYLE_KEYS = ['palette', 'panelOpacity', 'fontScale'] as const
const PANEL_OPACITY_MIN = 0.75
const PANEL_OPACITY_MAX = 1
const FONT_SCALE_MIN = 0.9
const FONT_SCALE_MAX = 1.2

type Listener = (style: BallStyle) => void
const listeners = new Set<Listener>()

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function plainObject(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** Validate one value, returning a fresh canonical style; invalid fields take defaults. */
export function parseBallStyle(input: unknown): BallStyle {
  const record = plainObject(input) ?? {}
  const palette = typeof record.palette === 'string' && (BALL_PALETTES as readonly string[]).includes(record.palette)
    ? record.palette as BallPalette
    : 'default'
  const panelOpacity = typeof record.panelOpacity === 'number' && Number.isFinite(record.panelOpacity)
    ? clamp(record.panelOpacity, PANEL_OPACITY_MIN, PANEL_OPACITY_MAX)
    : 1
  const fontScale = typeof record.fontScale === 'number' && Number.isFinite(record.fontScale)
    ? clamp(record.fontScale, FONT_SCALE_MIN, FONT_SCALE_MAX)
    : 1
  return { palette, panelOpacity, fontScale }
}

/** Read the profile file; absence, unreadable bytes or malformed JSON mean defaults. */
export function readBallStyle(dir: string): BallStyle {
  try {
    const raw = readFileSync(join(dir, BALL_STYLE_FILE), 'utf8')
    return parseBallStyle(JSON.parse(raw) as unknown)
  } catch {
    return { ...DEFAULT_BALL_STYLE }
  }
}

/** Merge the recognized fields of a patch over what is stored, persist atomically and notify. */
export function writeBallStyle(dir: string, patch: unknown): BallStyle {
  const current = readBallStyle(dir)
  const record = plainObject(patch)
  const merged: Record<string, unknown> = { ...current }
  if (record !== undefined) {
    for (const key of STYLE_KEYS) {
      if (Object.prototype.hasOwnProperty.call(record, key)) merged[key] = record[key]
    }
  }
  const next = parseBallStyle(merged)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, BALL_STYLE_FILE)
  const temp = join(dir, `.${BALL_STYLE_FILE}.${process.pid}.${randomUUID()}.tmp`)
  try {
    writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    renameSync(temp, file)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* the temp file may never have been created */ }
    throw error
  }
  for (const listener of [...listeners]) {
    try {
      listener({ ...next })
    } catch (error) {
      console.error(`dsh-orb: ball-style listener failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return next
}

/** Subscribe to successful writes in this process. The returned function is idempotent. */
export function onBallStyleChange(fn: (style: BallStyle) => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
