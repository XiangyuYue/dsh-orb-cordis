/** Host model catalog reduced to the fields the ball menu and the settings page render. */

export interface CatalogEffort {
  readonly id: string
  readonly name: string
}

export interface CatalogModel {
  readonly id: string
  readonly name: string
  readonly reasoning?: {
    readonly efforts: readonly CatalogEffort[]
    readonly defaultEffort?: string
  }
}

export interface CatalogGroup {
  readonly id: string
  readonly name: string
  readonly models: readonly CatalogModel[]
}

export interface ModelCatalog {
  readonly groups: readonly CatalogGroup[]
}

/** Accept the official `modelCatalog()` object, or an empty catalog when it is missing. */
export function normalizeCatalog(value: unknown): ModelCatalog {
  const groups = asRecord(value)?.groups
  if (!Array.isArray(groups)) return { groups: [] }
  const normalized: CatalogGroup[] = []
  for (const group of groups) {
    const record = asRecord(group)
    if (record === undefined || typeof record.id !== 'string' || typeof record.name !== 'string') continue
    if (!Array.isArray(record.models)) continue
    const models: CatalogModel[] = []
    for (const model of record.models) {
      const item = asRecord(model)
      if (item === undefined || typeof item.id !== 'string' || typeof item.name !== 'string') continue
      const reasoning = reasoningOf(item.reasoning)
      models.push({
        id: item.id,
        name: item.name,
        ...reasoning === undefined ? {} : { reasoning },
      })
    }
    if (models.length > 0) normalized.push({ id: record.id, name: record.name, models })
  }
  return { groups: normalized }
}

function reasoningOf(value: unknown): CatalogModel['reasoning'] | undefined {
  const record = asRecord(value)
  if (record === undefined || !Array.isArray(record.efforts)) return undefined
  const efforts: CatalogEffort[] = []
  for (const effort of record.efforts) {
    const item = asRecord(effort)
    if (item === undefined || typeof item.id !== 'string' || typeof item.name !== 'string') continue
    efforts.push({ id: item.id, name: item.name })
  }
  if (efforts.length === 0) return undefined
  const defaultEffort = typeof record.defaultEffort === 'string' && record.defaultEffort !== ''
    ? record.defaultEffort
    : undefined
  return { efforts, ...defaultEffort === undefined ? {} : { defaultEffort } }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** The host service that owns the deployment model catalog since DSH 0.3.0. */
interface ModelCatalogController {
  catalog(): Promise<unknown>
}

/** How long a read catalog is served before a background revalidation starts. */
export const MODEL_CATALOG_FRESH_MS = 60_000

/**
 * Deadline for a caller that must stay responsive (ball startup, fallback refresh).
 * `modelController.catalog()` in DSH 0.3.0 does live per-provider model listing and
 * capability resolution, and third-party providers may warm their lists over the
 * network on every call; measured 73 s on 2026-12-16 before this bound existed.
 */
export const MODEL_CATALOG_WAIT_MS = 1_500

/** Raised when no catalog arrived inside the caller's wait budget. */
export class ModelCatalogTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`model catalog did not arrive within ${timeoutMs}ms`)
    this.name = 'ModelCatalogTimeoutError'
  }
}

export interface ModelCatalogReadOptions {
  /** Freshness window for a cached catalog; stale values are served while revalidating. */
  readonly freshMs?: number
  /** How long the caller waits for a cold cache before receiving this error. */
  readonly timeoutMs?: number
}

interface CatalogState {
  value?: ModelCatalog
  loadedAt: number
  inflight?: Promise<ModelCatalog>
}

/** Per-host cache of the normalized catalog. Keyed by the scoped ctx that performs reads. */
const catalogStates = new WeakMap<object, CatalogState>()

function controllerOf(ctx: unknown): ModelCatalogController | undefined {
  const get = (ctx as { get?: (name: string) => unknown } | undefined)?.get
  if (typeof get !== 'function') return undefined
  const controller = get.call(ctx, 'modelController') as ModelCatalogController | undefined
  if (controller === undefined || controller === null || typeof controller.catalog !== 'function') return undefined
  return controller
}

function refreshCatalog(ctx: object, controller: ModelCatalogController, state: CatalogState): Promise<ModelCatalog> {
  if (state.inflight !== undefined) return state.inflight
  const job = Promise.resolve()
    .then(() => controller.catalog())
    .then(raw => normalizeCatalog(raw))
    .then((value) => {
      state.value = value
      state.loadedAt = Date.now()
      return value
    })
    .finally(() => {
      if (state.inflight === job) state.inflight = undefined
    })
  state.inflight = job
  // A timed-out or background refresh must not surface as an unhandled rejection;
  // waiters still receive the rejection through the original promise.
  job.catch(() => {})
  return job
}

function withTimeout<T>(job: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => { reject(new ModelCatalogTimeoutError(timeoutMs)) }, timeoutMs)
    timer.unref?.()
    job.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error: unknown) => { clearTimeout(timer); reject(error) },
    )
  })
}

/**
 * Read the deployment model catalog.
 *
 * DSH 0.3.0 moved it off `sessionController.modelCatalog()` onto the `modelController`
 * service, whose only read side is `catalog()`. It is resolved with `get()` rather
 * than an `inject` on purpose: a host that does not compose the settings controller
 * should keep the ball running with an empty catalog, not leave `orb-host` pending.
 * Unlike that live call, this read is cheap for every caller after the first success:
 * a cached catalog is returned at once (stale values are returned while a single
 * background revalidation runs), and a cold read waits at most `timeoutMs` before
 * rejecting with {@link ModelCatalogTimeoutError}. Callers that must stay responsive
 * catch that timeout and keep their previous state.
 * @param ctx - any value that may be a context able to resolve services by name.
 * @param options - cache freshness and cold-read deadline overrides.
 * @returns the normalized catalog, empty when the service or its method is absent.
 */
export async function readModelCatalog(ctx: unknown, options: ModelCatalogReadOptions = {}): Promise<ModelCatalog> {
  const controller = controllerOf(ctx)
  if (controller === undefined) return { groups: [] }
  const key = ctx !== null && (typeof ctx === 'object' || typeof ctx === 'function') ? ctx as object : undefined
  if (key === undefined) return normalizeCatalog(await controller.catalog())
  let state = catalogStates.get(key)
  if (state === undefined) {
    state = { loadedAt: 0 }
    catalogStates.set(key, state)
  }
  const freshMs = options.freshMs ?? MODEL_CATALOG_FRESH_MS
  if (state.value !== undefined) {
    if (Date.now() - state.loadedAt >= freshMs && state.inflight === undefined) {
      void refreshCatalog(key, controller, state).catch(() => {})
    }
    return state.value
  }
  const job = state.inflight ?? refreshCatalog(key, controller, state)
  return await withTimeout(job, options.timeoutMs ?? MODEL_CATALOG_WAIT_MS)
}
