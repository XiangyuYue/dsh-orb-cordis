/**
 * A network TTS the user points at themselves: submit text, wait for the job, decode the WAV.
 *
 * Built for the Feiyu voice service (`POST /v1/speech` → 202 + job id, `GET /v1/jobs/{id}`,
 * `GET /v1/jobs/{id}/audio`), but nothing here is specific to it beyond that shape: any service
 * that answers those three routes with a PCM WAV works. The request never blocks the voice
 * child's event loop for long — the polling loop yields between attempts.
 */

export interface CustomTtsConfig {
  /** Base URL without a trailing slash, e.g. `http://127.0.0.1:9880`. */
  readonly baseUrl: string
  /** Bearer token. May be empty for a service the user runs without auth. */
  readonly apiKey: string
  readonly voice: string
  /** `cute` / `gentle` for Feiyu; other services may ignore it. */
  readonly style: string
}

export interface CustomAudio {
  readonly samples: Float32Array
  readonly sampleRate: number
}

/** How long one sentence may take before the caller gives up and reports silence. */
export const CUSTOM_TTS_TIMEOUT_MS = 120_000
/** Gap between two job polls. The service serializes GPU work, so a sentence can queue behind one. */
export const CUSTOM_TTS_POLL_MS = 400

type Fetcher = typeof fetch

/**
 * Synthesize one sentence.
 * @param config - where the service listens and which voice to ask for.
 * @param text - the sentence; the host has already split it.
 * @param options - override the timeout/poll gap in tests.
 * @returns PCM samples and their rate, ready for the shared player.
 */
export async function synthesizeCustom(
  config: CustomTtsConfig,
  text: string,
  options: { readonly timeoutMs?: number; readonly pollMs?: number; readonly fetchImpl?: Fetcher } = {},
): Promise<CustomAudio> {
  const fetchImpl = options.fetchImpl ?? fetch
  const base = config.baseUrl.replace(/\/+$/, '')
  if (base === '') throw new Error('custom tts: base url is empty')
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (config.apiKey.trim() !== '') headers.authorization = `Bearer ${config.apiKey.trim()}`

  const submitted = await fetchImpl(`${base}/v1/speech`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ voice: config.voice, text, style: config.style }),
    signal: AbortSignal.timeout(options.timeoutMs ?? CUSTOM_TTS_TIMEOUT_MS),
  })
  if (!submitted.ok) throw new Error(`custom tts: submit ${submitted.status}`)
  const job = (await submitted.json()) as { job_id?: unknown; id?: unknown }
  const id = typeof job.job_id === 'string' ? job.job_id : typeof job.id === 'string' ? job.id : ''
  if (id === '') throw new Error('custom tts: no job id in the answer')

  const deadline = Date.now() + (options.timeoutMs ?? CUSTOM_TTS_TIMEOUT_MS)
  const pollMs = options.pollMs ?? CUSTOM_TTS_POLL_MS
  for (;;) {
    const state = await fetchImpl(`${base}/v1/jobs/${encodeURIComponent(id)}`, { headers })
    if (!state.ok) throw new Error(`custom tts: job ${state.status}`)
    const record = (await state.json()) as { status?: unknown; error?: unknown }
    const status = typeof record.status === 'string' ? record.status : ''
    if (status === 'success' || status === 'succeeded' || status === 'done') break
    if (status === 'failed' || status === 'error' || status === 'interrupted' || status === 'cancelled') {
      const detail = typeof record.error === 'string' && record.error !== '' ? `: ${record.error}` : ''
      throw new Error(`custom tts: job ${status}${detail}`)
    }
    if (Date.now() >= deadline) throw new Error('custom tts: job timed out')
    await new Promise((resolve) => setTimeout(resolve, pollMs))
  }

  const audio = await fetchImpl(`${base}/v1/jobs/${encodeURIComponent(id)}/audio`, { headers })
  if (!audio.ok) throw new Error(`custom tts: audio ${audio.status}`)
  return decodeWav(new Uint8Array(await audio.arrayBuffer()))
}

/**
 * Decode a RIFF/WAVE buffer into mono floats. Handles the PCM formats a speech service ships:
 * 16-bit integer, 24-bit integer, 32-bit float, mono or stereo (stereo is averaged down).
 * Anything else (compressed WAV, odd chunk layouts) throws rather than playing noise.
 */
export function decodeWav(bytes: Uint8Array): CustomAudio {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (bytes.byteLength < 44) throw new Error('custom tts: wav too short')
  if (String.fromCharCode(...bytes.subarray(0, 4)) !== 'RIFF') throw new Error('custom tts: not RIFF')
  if (String.fromCharCode(...bytes.subarray(8, 12)) !== 'WAVE') throw new Error('custom tts: not WAVE')

  let offset = 12
  let format = 0
  let channels = 1
  let sampleRate = 0
  let bits = 16
  let dataOffset = -1
  let dataLength = 0
  while (offset + 8 <= bytes.byteLength) {
    const id = String.fromCharCode(...bytes.subarray(offset, offset + 4))
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (id === 'fmt ' && body + 16 <= bytes.byteLength) {
      format = view.getUint16(body, true)
      channels = Math.max(1, view.getUint16(body + 2, true))
      sampleRate = view.getUint32(body + 4, true)
      bits = view.getUint16(body + 14, true)
    } else if (id === 'data') {
      dataOffset = body
      dataLength = Math.min(size, bytes.byteLength - body)
      break
    }
    offset = body + size + (size % 2 === 1 ? 1 : 0)
  }
  if (dataOffset < 0 || sampleRate <= 0) throw new Error('custom tts: wav has no fmt/data')
  if (format !== 1 && format !== 3) throw new Error(`custom tts: unsupported wav format ${String(format)}`)

  const bytesPerSample = Math.max(1, Math.floor(bits / 8))
  const frames = Math.floor(dataLength / (bytesPerSample * channels))
  const samples = new Float32Array(frames)
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0
    for (let channel = 0; channel < channels; channel += 1) {
      const at = dataOffset + (frame * channels + channel) * bytesPerSample
      if (format === 3 && bits === 32) sum += view.getFloat32(at, true)
      else if (bits === 16) sum += view.getInt16(at, true) / 32_768
      else if (bits === 24) sum += (((view.getUint8(at + 2) << 16) | (view.getUint8(at + 1) << 8) | view.getUint8(at)) << 8 >> 8) / 8_388_608
      else if (bits === 32) sum += view.getInt32(at, true) / 2_147_483_648
      else throw new Error(`custom tts: unsupported ${String(bits)}-bit wav`)
    }
    samples[frame] = sum / channels
  }
  return { samples, sampleRate }
}
