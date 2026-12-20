import { defineTool } from '@deepseek-ai/dsh-tools'
import type { CoWatchStatus } from './co-watch.ts'

export const CO_WATCH_TOOL_NAME = 'co_watch'

export interface CoWatchControl {
  startCoWatch(): CoWatchStatus
  stopCoWatch(): CoWatchStatus
  coWatchStatus(): CoWatchStatus
}

const DESCRIPTION = '开始、停止或查看持续陪看。只有用户明确说「陪我看 / 一直看着 / 一起看视频」才用 start；'
  + '普通「看一下」仍用 screen_watch。start 后由宿主持续观察，不要自己反复调用 screen_watch，也不要逐段总结。'
  + '用户说「停 / 别看了 / 先这样」时用 stop；status 只读当前状态。'

export function createCoWatchTool(control: CoWatchControl) {
  return defineTool({
    name: CO_WATCH_TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        enum: ['start', 'stop', 'status'],
        required: true,
        description: 'start 开始或继续陪看；stop 彻底结束；status 查看是否正在陪看。',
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
        return result(status, '陪看已启动。接下来由宿主持续观察；没有值得说的内容就保持安静，等待用户插话。')
      }
      if (args.action === 'stop') {
        const status = control.stopCoWatch()
        return result(status, '陪看已停止。')
      }
      if (args.action === 'status') {
        const status = control.coWatchStatus()
        return result(status, status.active ? status.paused ? '陪看暂停中，正在让用户先处理当前指令。' : '正在陪看。' : '当前没有陪看。')
      }
      return { ...control.coWatchStatus(), ok: false, message: '未知 action；请用 start、stop 或 status。' }
    },
  })
}

function result(status: CoWatchStatus, message: string) {
  return { ok: true, ...status, message }
}
