/**
 * `send_to_phone`：让她自己把电脑上的文件、图片发到他手机上。
 *
 * 为什么给她这个工具：以前只有「他发给她」这一条方向，她要递一张截图或一份成品，
 * 只能指望他自己去 `D:\dsh-home\dsh_orb\inbox` 里翻。手机那条通道本来就认附件 id，
 * 差的只是她手上没有能写进对话的动作。
 *
 * 这里只做一件事：把模型给的参数交给 {@link PhoneSender.sendToPhone}。存字节、登记块、
 * 推手机全在宿主里——工具返回给模型的是「发了没有、为什么没发」，不是文件内容。
 */

import { defineTool } from '@deepseek-ai/dsh-tools'

export const TOOL_NAME = 'send_to_phone'

/** 宿主里真正干活的那一半；用结构类型声明，工具定义不依赖 OrbRuntime 的内部形状。 */
export interface PhoneSender {
  sendToPhone(input: { path: string; caption?: string }): Promise<{ ok: boolean; error?: string; sent?: boolean }>
}

const DESCRIPTION = '把他要的东西发到他手机上：一张截图、一份文档、一段音频都行，他那边收到一张附件卡，点开就能看。'
  + '用在「他不在电脑前」「你要把成品／截图／报表递给他」的时候；也可以带一句 caption，说明这是什么。'
  + '路径写绝对路径，或者相对她的工作区（例：inbox/报表.xlsx）。'
  + '只发单个文件：文件不存在、是个目录、或者超过 24 MB 时不会发送——'
  + '把返回的原因原样告诉他，别自己改口说已经发了。'

/**
 * 造一个注册用的工具定义。
 * @param sender - 宿主运行时；工具只通过它这一个人口碰设计里的东西。
 */
export function createSendToPhoneTool(sender: PhoneSender) {
  return defineTool({
    name: TOOL_NAME,
    description: DESCRIPTION,
    parameters: {
      path: {
        type: 'string',
        required: true,
        description: '要发的文件：绝对路径，或相对她工作区的路径。',
      },
      caption: {
        type: 'string',
        description: '一句话说明，和附件一起出现在他手机上；可以不写。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          error: { type: 'string' },
          sent: { type: 'boolean' },
        },
      },
      render(_args, value) {
        if (value.ok !== true) return [{ type: 'text' as const, text: `没发出去：${value.error ?? '原因不明'}` }]
        // 手机不在线时块也已经记下，只是他这会儿看不到——别让模型以为白发了。
        return [{
          type: 'text' as const,
          text: value.sent === true ? '已经发到他手机上了。' : '记下了，不过这会儿没连上手机，他下次打开才看得到。',
        }]
      },
    },
    async execute(args) {
      return sender.sendToPhone({
        path: args.path,
        ...(args.caption === undefined ? {} : { caption: args.caption }),
      })
    },
  })
}
