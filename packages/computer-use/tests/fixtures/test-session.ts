/**
 * Real in-memory Sessions for tests.
 *
 * DSH 0.3.0 removed `Session.create`. A Session is now built from `SessionData`,
 * and `SessionData` is bound to the `sessionData` service. These helpers keep the
 * same two shapes the old call sites used — a fresh log and a resumed (seeded)
 * one — over `ArraySessionData`, which needs the service only for its State Map.
 */

import type { SessionDataService } from '@deepseek-ai/dsh-session-data'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import { buildSessionHeader, checkSessionLog, SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { Session } from '@deepseek-ai/dsh-session-store'

/**
 * Stand-in for the `sessionData` service. Array-backed data reads states through
 * its bound service; a test that never registers a state never needs more.
 */
const idleSessionData = {
  register: () => ({ registered: false }),
  getState: () => undefined,
  getStates: () => ({ asOfSeq: -1, states: {}, meta: {} }),
} as unknown as SessionDataService

function build(id: string, seed: readonly SessionEvent[] | undefined): Session {
  const sessionId = SessionId(id)
  const seeded = seed !== undefined
  const header = buildSessionHeader(sessionId, seeded ? { isSeeded: true } : {})
  const log = checkSessionLog(sessionId, header, seed, seeded ? seed.length : undefined, 'snapshot')
  const data = new ArraySessionData(log, idleSessionData)
  return Session.fromData(data, { mode: seeded ? 'restore' : 'create' })
}

/** A blank Session, equivalent to the old `Session.create(id)`. */
export function newTestSession(id: string): Session {
  return build(id, undefined)
}

/** A resumed Session over `seed`, equivalent to the old `Session.create(id, seed)`. */
export function resumedTestSession(id: string, seed: readonly SessionEvent[] = []): Session {
  return build(id, seed)
}
