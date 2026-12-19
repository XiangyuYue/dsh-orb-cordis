/** Print content-free duplex timings from an opt-in voice trace. */
import { existsSync, readFileSync } from 'node:fs'
import { measureDuplexTrace, VOICE_TRACE_FILE } from '../src/trace.ts'

const path = process.argv[2] ?? VOICE_TRACE_FILE
if (!existsSync(path)) {
  console.error(`No voice trace at ${path}. Create %TEMP%/dsh-orb-voice-trace.on and run a voice turn first.`)
  process.exit(2)
}

const records = readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap((line, index) => {
  try {
    return [JSON.parse(line)]
  } catch {
    console.error(`Skipping malformed trace line ${index + 1}`)
    return []
  }
})
const measurements = measureDuplexTrace(records)
const fields = [
  'stopPlaybackMs',
  'asrAfterOpenMs',
  'cancelAfterOpenMs',
  'cancelAfterAsrMs',
  'newTurnAfterCancelMs',
]

function percentile(values, p) {
  if (values.length === 0) return undefined
  const sorted = [...values].sort((a, b) => a - b)
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)]
}

const summary = fields.map((metric) => {
  const values = measurements.flatMap((row) => typeof row[metric] === 'number' ? [row[metric]] : [])
  return {
    metric,
    samples: values.length,
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    max: values.length ? Math.max(...values) : undefined,
  }
})
console.table(summary)

