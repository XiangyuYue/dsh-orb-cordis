import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { createCoWatchTool } from '../src/tool-co-watch.ts'
import type { CoWatchStatus } from '../src/co-watch.ts'

describe('co_watch tool', () => {
  it('routes explicit start, stop and status without starting a screen loop in the main turn', async () => {
    const calls: string[] = []
    const status: CoWatchStatus = { active: true, paused: false, cycles: 3, remarks: 1, remainingMs: 1000 }
    const tool = createCoWatchTool({
      startCoWatch: () => { calls.push('start'); return status },
      stopCoWatch: () => { calls.push('stop'); return { ...status, active: false } },
      coWatchStatus: () => { calls.push('status'); return status },
    }) as unknown as { name: string, execute(args: { action: string }): Promise<Record<string, unknown>> }
    assert.equal(tool.name, 'co_watch')
    const started = await tool.execute({ action: 'start' })
    assert.match(String(started.message), /陪看\/陪玩已启动/)
    assert.match(String(started.message), /不抢鼠标/)
    assert.equal((await tool.execute({ action: 'stop' })).active, false)
    assert.match(String((await tool.execute({ action: 'status' })).message), /正在陪看/)
    assert.deepEqual(calls, ['start', 'stop', 'status'])
  })
})
