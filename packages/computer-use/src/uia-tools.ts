/**
 * Orb UIA tools: `ui_tree` and `ui_act`.
 *
 * Borrowed idea from the official Computer Use provider (read the OS accessibility tree and act
 * on semantic controls), but implemented inside the orb with no app authorization step: the
 * ball should just read the window as text and operate it.
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import {
  getUiaClient,
  parseWindowSelector,
  renderUiaResponse,
  resolveWindow,
  type UiaClient,
  type UiaResponse,
} from './uia.ts'

export const UIA_TREE_TOOL = 'ui_tree'
export const UIA_ACT_TOOL = 'ui_act'

const OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    ok: { type: 'boolean', required: true },
    id: { type: 'number' },
    error: { type: 'string' },
    code: { type: 'string' },
    text: { type: 'string' },
    hwnd: { type: 'number' },
    printed: { type: 'number' },
    visited: { type: 'number' },
    truncated: { type: 'boolean' },
    done: { type: 'string' },
    ref: { type: 'string' },
    element: { type: 'string' },
    refreshed: { type: 'boolean' },
    cancelled: { type: 'boolean' },
    completionUnknown: { type: 'boolean' },
    window: { type: 'number' },
    note: { type: 'string' },
    windows: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          hwnd: { type: 'number', required: true },
          title: { type: 'string', required: true },
          process: { type: 'string', required: true },
          active: { type: 'boolean', required: true },
          type: { type: 'string' },
        },
      },
    },
  },
} as const

export interface UiaToolDeps {
  client?: UiaClient
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback
  return Math.min(max, Math.max(min, n))
}

/** Register `ui_tree` / `ui_act` on the plugin scope (i.e. inside the Computer Use preset). */
export function registerUiaTools(ctx: Context, deps: UiaToolDeps = {}): void {
  const client = (): UiaClient => deps.client ?? getUiaClient()

  ctx.tools.register(defineTool({
    name: UIA_TREE_TOOL,
    description:
      '读取 Windows 窗口的 UI 无障碍树（UI Automation，纯文字，不靠截图也不靠视觉）。'
      + '不传 window：列出当前可见的顶层窗口（hwnd、标题、进程名、尺寸、★ 前台）。'
      + '传 window（hwnd 如 "0x1A2B"，或标题/进程名的一部分，如 "记事本"）：返回该窗口的语义控件树，'
      + '每个控件一行，形如：e12 Button "保存" [invoke]、e13 Edit value="你好"、e14 CheckBox "自动保存" [toggle:on]。'
      + 'e12 是控件编号（每次 ui_tree 重新编号）；方括号是可用动作与状态：invoke、legacy、toggle:on/off、select:selected、expand:collapsed/expanded、range:当前值 (最小..最大)、selection；'
      + 'value="…" 是输入框/下拉框当前内容。'
      + '屏幕上的操作优先用它找控件、读状态、确认结果；只有树里找不到（游戏、画布、远程桌面、图片里的按钮）才退回截图。',
    parameters: {
      window: {
        type: 'string',
        description: '窗口 hwnd（"0x1A2B" 或十进制）或标题/进程名的一部分；省略时列出所有可见窗口。',
      },
      filter: {
        type: 'string',
        description: '只显示类型或名称里包含这段文字的控件（不区分大小写），用来在长树里找人。',
      },
      depth: {
        type: 'integer',
        description: '向下读几层，默认 18；树被截断时可调大。',
      },
      limit: {
        type: 'integer',
        description: '最多列出多少个控件，默认 220（10–800）。',
      },
      raw: {
        type: 'boolean',
        description: 'true = 原始视图（包含所有布局容器、坐标和模式名），调试时才用；默认 false。',
      },
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args: unknown, value: UiaResponse) => [{ type: 'text' as const, text: renderUiaResponse(value) }],
    },
    isConcurrencySafe: () => false,
    async execute(args: { window?: string; filter?: string; depth?: number; limit?: number; raw?: boolean }, exec?: { signal?: AbortSignal }) {
      const uia = client()
      const rawWindow = typeof args.window === 'string' ? args.window.trim() : (args.window === undefined ? '' : String(args.window))
      const selector = parseWindowSelector(rawWindow)
      if (rawWindow !== '' && selector.kind === 'none') {
        return { ok: false, code: 'bad_window', error: `无法识别的 window「${rawWindow}」；传 hwnd（如 0x1A2B）或标题的一部分，不传则列出窗口。` }
      }
      let hwnd: number
      if (selector.kind === 'hwnd') {
        hwnd = selector.hwnd
      } else if (selector.kind === 'text') {
        const listed = await uia.request('windows', {}, 8000, exec?.signal)
        if (listed.ok !== true) return listed
        const resolved = resolveWindow(listed.windows ?? [], selector)
        if (!resolved.ok) return { ok: false, code: 'no_window', error: resolved.error }
        hwnd = resolved.hwnd
      } else {
        return await uia.request('windows', {}, 8000, exec?.signal)
      }
      const depth = clampInt(args.depth, 2, 60, 18)
      const limit = clampInt(args.limit, 10, 800, 220)
      const filter = typeof args.filter === 'string' ? args.filter : ''
      return await uia.request('tree', {
        hwnd,
        depth,
        limit,
        filter,
        raw: args.raw === true,
        maxChars: 12000,
      }, 20000, exec?.signal)
    },
  }))

  ctx.tools.register(defineTool({
    name: UIA_ACT_TOOL,
    description:
      '对 ui_tree 返回的控件编号 ref 执行一个 UI Automation 动作。'
      + 'action：click = 自动选最合适的（Invoke → Toggle → Select → ExpandCollapse；都没有就只聚焦并报错）；'
      + 'invoke = 触发按钮/链接/菜单项；set_value = 直接写入输入框内容（用 value 参数）；focus = 聚焦；'
      + 'select = 选中列表项/标签页；toggle = 切换复选框；expand / collapse = 展开或收起菜单、树节点；'
      + 'scroll_into_view = 滚动到可见；range = 设置滑块数值（number 参数）。'
      + '默认 refresh=true：动作后自动等一小会，并返回同一个窗口的最新控件树（若弹出了新菜单/对话框，则返回新窗口的树），编号重新分配。'
      + '只有确定不需要看结果时才传 refresh:false。'
      + '返回 stale_ref 表示界面变了，重新调用 ui_tree 再操作。若返回 no_pattern 表示该控件没有标准动作，改用坐标 click 工具。',
    parameters: {
      ref: { type: 'string', required: true, description: 'ui_tree 里看到的控件编号，例如 "e12"。' },
      action: {
        type: 'string',
        required: true,
        enum: ['click', 'invoke', 'set_value', 'focus', 'select', 'toggle', 'expand', 'collapse', 'scroll_into_view', 'range'],
        description: '要执行的动作。不确定用哪个就用 click。',
      },
      value: { type: 'string', description: 'set_value 时写入的文字。' },
      number: { type: 'number', description: 'range 时设置的数值。' },
      refresh: { type: 'boolean', description: '动作后是否返回最新控件树。默认 true。' },
      settle: { type: 'integer', description: '动作后等待多少毫秒再刷新，默认 350。' },
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args: unknown, value: UiaResponse) => [{ type: 'text' as const, text: renderUiaResponse(value) }],
    },
    isConcurrencySafe: () => false,
    async execute(args: { ref: string; action: string; value?: string; number?: number; refresh?: boolean; settle?: number }, exec?: { signal?: AbortSignal }) {
      const ref = typeof args.ref === 'string' ? args.ref.trim() : ''
      if (ref === '') return { ok: false, code: 'bad_args', error: 'ref 不能为空；先调用 ui_tree 看控件编号。' }
      const action = typeof args.action === 'string' ? args.action.trim() : ''
      if (action === '') return { ok: false, code: 'bad_args', error: 'action 不能为空。' }
      const params: Record<string, unknown> = {
        ref,
        action,
        refresh: args.refresh !== false,
        settle: clampInt(args.settle, 0, 3000, 350),
      }
      if (args.value !== undefined && args.value !== null) params.value = String(args.value)
      if (typeof args.number === 'number' && Number.isFinite(args.number)) params.number = args.number
      return await client().request('act', params, 25000, exec?.signal)
    },
  }))
}
