import { defineTool } from '@deepseek-ai/dsh-tools'
import type { CoWatchStatus } from './co-watch.ts'

export const CO_WATCH_TOOL_NAME = 'co_watch'

export interface CoWatchControl {
  startCoWatch(): CoWatchStatus
  stopCoWatch(): CoWatchStatus
  coWatchStatus(): CoWatchStatus
}

const DESCRIPTION = '开始、停止或查看持续陪看/陪玩。用户说「陪我看 / 一起看视频 / 陪我玩 / 看我玩 / 陪我打游戏 / 一起打游戏 / 你在旁边陪着」时用 start（进入持续看屏陪聊吐槽模式，阿岚只观察不抢鼠标）；单次看一眼用 screen_watch；只有用户明确要阿岚代打操作鼠标时才去操作，不在这里 start。用户说「停 / 别看了 / 不用陪了」用 stop。'

export function createCoWatchTool(control: CoWatchControl) {
  return defineTool({
    name: CO_WATCH_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        enum: ['start', 'stop', 'status'],
        required: true,
        description: 'start 开始或继续陪看/陪玩；stop 彻底结束；status 查看是否正在陪看/陪玩。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          active: { type: 'boolean', required: true },
          paused: { type: 'boolean', required: true },
          cycles: { type: 'integer', required: true },
          remarks: { type: 'integer', required: true },
          remainingMs: { type: 'integer', required: true },
          invalid: { type: 'integer', required: true },
          message: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text' as const, text: value.message }]
      },
    },
    async execute(args: { action?: unknown }) {
      if (args.action === 'start') {
        const status = control.startCoWatch()
        return result(status, '陪看/陪玩已启动，我会安静看着、有意思就随口说两句，不抢鼠标。')
      }
      if (args.action === 'stop') {
        const status = control.stopCoWatch()
        return result(status, '陪看已停止。')
      }
      if (args.action === 'status') {
        const status = control.coWatchStatus()
        return result(status, status.active ? status.paused ? '陪看短暂避让中，你忙完会自动继续。' : '正在陪看。' : '当前没有陪看。')
      }
      return { ...control.coWatchStatus(), ok: false, message: '未知 action；请用 start、stop 或 status。' }
    },
  })
}

function result(status: CoWatchStatus, message: string) {
  return { ok: true, ...status, message }
}
