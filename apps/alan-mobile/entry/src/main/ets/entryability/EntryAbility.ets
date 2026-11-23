import { AbilityConstant, UIAbility, Want } from '@kit.AbilityKit'
import { hilog } from '@kit.PerformanceAnalysisKit'
import { window } from '@kit.ArkUI'
import backgroundTaskManager from '@ohos.resourceschedule.backgroundTaskManager'
import { clearReplyNotification, ensureReplyNotifications, openAppAgent } from '../mobile/ReplyNotifier'

const DOMAIN = 0x0001
const TAG = 'AlanMobile'

export default class EntryAbility extends UIAbility {
  private backgroundWanted: boolean = false

  onCreate(want: Want, launchParam: AbilityConstant.LaunchParam): void {
    AppStorage.setOrCreate<boolean>('appForeground', true)
    hilog.info(DOMAIN, TAG, 'Ability created')
  }

  onDestroy(): void {
    hilog.info(DOMAIN, TAG, 'Ability destroyed')
  }

  onWindowStageCreate(windowStage: window.WindowStage): void {
    windowStage.loadContent('pages/Index', (error) => {
      if (error.code) {
        hilog.error(DOMAIN, TAG, `Failed to load the chat page: ${JSON.stringify(error)}`)
        return
      }
      hilog.info(DOMAIN, TAG, 'Chat page loaded')
      ensureReplyNotifications(this.context).catch(() => {})
    })
  }

  onForeground(): void {
    this.backgroundWanted = false
    AppStorage.setOrCreate<boolean>('appForeground', true)
    clearReplyNotification()
    backgroundTaskManager.stopBackgroundRunning(this.context).catch(() => {})
  }

  onBackground(): void {
    this.backgroundWanted = true
    AppStorage.setOrCreate<boolean>('appForeground', false)
    openAppAgent().then((agent): Promise<void> => {
      return backgroundTaskManager.startBackgroundRunning(
        this.context, backgroundTaskManager.BackgroundMode.DATA_TRANSFER, agent)
    }).then((): Promise<void> => {
      if (!this.backgroundWanted) return backgroundTaskManager.stopBackgroundRunning(this.context)
      return Promise.resolve()
    }).catch(() => {})
  }

  onWindowStageDestroy(): void {
    hilog.info(DOMAIN, TAG, 'Window stage destroyed')
  }
}
