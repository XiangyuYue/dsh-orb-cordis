export type ReflexState = 'stopped' | 'starting' | 'idle' | 'running' | 'paused' | 'error'

export interface ReflexStartOptions {
  goal: string
  memoryDigest?: string
  dryRun?: boolean
  allowedWindowTitles?: string[]
  maxDurationMs?: number
}

export interface ReflexManagerStatus {
  state: ReflexState
  running: boolean
  taskActive: boolean
  paused: boolean
  pid?: number
  lastError?: string
  lastTtftMs?: number
  actionsDone: number
  startedAt?: number
}

export type ReflexOrbEventType =
  | 'task_started'
  | 'progress'
  | 'speech'
  | 'action'
  | 'task_finished'
  | 'state_changed'
  | 'error'

export interface ReflexOrbEvent {
  type: ReflexOrbEventType
  text?: string
  summary?: string
  ttftMs?: number
  actionsDone?: number
  [key: string]: unknown
}
