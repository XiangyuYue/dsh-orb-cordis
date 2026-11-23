import { notificationManager } from '@kit.NotificationKit'
import { common, wantAgent } from '@kit.AbilityKit'
import type { WantAgent } from '@kit.AbilityKit'

const REPLY_NOTIFICATION_ID = 1001

export function openAppAgent(): Promise<WantAgent> {
  return wantAgent.getWantAgent({
    wants: [{ bundleName: 'com.xiangyu.alan', abilityName: 'EntryAbility' }],
    actionType: wantAgent.OperationType.START_ABILITY,
    requestCode: REPLY_NOTIFICATION_ID,
    actionFlags: [wantAgent.WantAgentFlags.UPDATE_PRESENT_FLAG]
  })
}

export async function ensureReplyNotifications(context: common.UIAbilityContext): Promise<boolean> {
  if (await notificationManager.isNotificationEnabled()) return true
  try {
    await notificationManager.requestEnableNotification(context)
    return await notificationManager.isNotificationEnabled()
  } catch (_) {
    return false
  }
}

/** Lock-screen safe by default: no reply text or memory content enters the notification. */
export async function notifyReply(name: string): Promise<void> {
  if (!await notificationManager.isNotificationEnabled()) return
  const agent = await openAppAgent()
  const request: notificationManager.NotificationRequest = {
    id: REPLY_NOTIFICATION_ID,
    notificationSlotType: notificationManager.SlotType.SOCIAL_COMMUNICATION,
    content: {
      notificationContentType: notificationManager.ContentType.NOTIFICATION_CONTENT_BASIC_TEXT,
      normal: {
        title: `${name}回复了`,
        text: '点回来看看。'
      }
    },
    wantAgent: agent
  }
  await notificationManager.publish(request)
}

export function clearReplyNotification(): void {
  notificationManager.cancel(REPLY_NOTIFICATION_ID).catch(() => {})
}
