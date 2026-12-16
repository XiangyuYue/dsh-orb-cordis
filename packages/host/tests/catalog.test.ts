import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { ModelCatalogTimeoutError, readModelCatalog } from '../src/catalog.ts'

function source(catalog: () => Promise<unknown>) {
  let calls = 0
  const ctx = {
    get(name: string) {
      if (name !== 'modelController') return undefined
      return { catalog: () => { calls += 1; return catalog() } }
    },
  }
  return { ctx, calls: () => calls }
}

const one = { groups: [{ id: 'p', name: 'P', models: [{ id: 'm', name: 'M' }] }] }

describe('model catalog cache', () => {
  it('serves a fresh cached catalog without calling the live controller again', async () => {
    const fake = source(async () => one)
    assert.deepEqual(await readModelCatalog(fake.ctx, { freshMs: 60_000 }), one)
    assert.deepEqual(await readModelCatalog(fake.ctx, { freshMs: 60_000 }), one)
    assert.equal(fake.calls(), 1)
  })

  it('rejects a cold read that exceeds its wait, and the background load still fills the cache', async () => {
    let release!: (value: unknown) => void
    const pending = new Promise<unknown>((resolve) => { release = resolve })
    const fake = source(() => pending)
    await assert.rejects(readModelCatalog(fake.ctx, { timeoutMs: 20 }), ModelCatalogTimeoutError)
    assert.equal(fake.calls(), 1)
    release(one)
    await pending
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(await readModelCatalog(fake.ctx, { timeoutMs: 20 }), one)
    assert.equal(fake.calls(), 1, 'the waiter reuses the background load instead of starting another')
  })

  it('returns a stale catalog immediately while one background refresh runs', async () => {
    let value: unknown = one
    let release!: (next: unknown) => void
    let mode: 'fast' | 'hold' = 'fast'
    const fake = source(() => {
      if (mode === 'fast') return Promise.resolve(value)
      return new Promise<unknown>((resolve) => { release = resolve })
    })
    assert.deepEqual(await readModelCatalog(fake.ctx, { freshMs: 0 }), one)
    mode = 'hold'
    const second = { groups: [{ id: 'p', name: 'P', models: [{ id: 'm2', name: 'M2' }] }] }
    // Stale value comes back without waiting for the held refresh.
    assert.deepEqual(await readModelCatalog(fake.ctx, { freshMs: 0, timeoutMs: 20 }), one)
    assert.equal(fake.calls(), 2)
    // Another read while the refresh is in flight neither blocks nor starts a third load.
    assert.deepEqual(await readModelCatalog(fake.ctx, { freshMs: 0, timeoutMs: 20 }), one)
    assert.equal(fake.calls(), 2)
    release(second)
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(await readModelCatalog(fake.ctx, { freshMs: 60_000 }), second)
  })

  it('returns an empty catalog when the service is absent', async () => {
    assert.deepEqual(await readModelCatalog({ get: () => undefined }, { timeoutMs: 20 }), { groups: [] })
  })
})
