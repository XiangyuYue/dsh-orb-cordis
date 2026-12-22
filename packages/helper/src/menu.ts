/** Right-click menu for the ball. Model rows come from the host catalog. */

import { modelMenuItems, type MenuCatalog, type MenuItem, type MenuSelection } from './model-menu.ts'

export interface ContextMenuState {
  readonly catalog: MenuCatalog
  readonly overlay: MenuSelection
  readonly background: MenuSelection
  readonly millifractionEnabled: boolean
  /** The voice master switch. Off releases the microphone and silences the ball. */
  readonly voiceEnabled: boolean
  /** Microphone listening only: off stops wake/VAD/ASR while speech playback stays on. */
  readonly micEnabled: boolean
  readonly openMain: boolean
  /** Newer published version, or null when the ball has nothing to offer. */
  readonly update: string | null
}

export interface ContextMenuActions {
  openMain(): void
  openSettings(): void
  setOverlay(selection: MenuSelection): void
  setBackground(selection: MenuSelection): void
  setMillifraction(enabled: boolean): void
  setVoice(enabled: boolean): void
  setMic(enabled: boolean): void
  update(): void
  disable(): void
}

/** Labels and actions for the ball menu. The selection toolbar is disabled (buggy) and has no entry here. */
export function contextMenuTemplate(state: ContextMenuState, zh: boolean, actions: ContextMenuActions): MenuItem[] {
  const labels = {
    empty: zh ? '没有可用的模型。' : 'No models available.',
    defaultEffort: zh ? '默认' : 'Default',
  }
  return [
    {
      label: zh ? '打开主窗口' : 'Open Main Window',
      enabled: state.openMain,
      click: () => { actions.openMain() },
    },
    {
      // The settings panel only exists inside the main window, so this row lives
      // and dies with the same availability flag as the row above.
      label: zh ? '打开悬浮球设置' : 'Open floating-ball settings',
      enabled: state.openMain,
      click: () => { actions.openSettings() },
    },
    {
      label: zh ? '悬浮球 Agent 模型' : 'Floating-ball Agent model',
      submenu: modelMenuItems(state.catalog, state.overlay, actions.setOverlay, labels),
    },
    {
      label: zh ? '后台 Agent 模型' : 'Background Agent model',
      submenu: modelMenuItems(state.catalog, state.background, actions.setBackground, labels),
    },
    {
      label: zh ? '千分比坐标' : 'Millifraction coordinates',
      type: 'checkbox',
      checked: state.millifractionEnabled,
      click: (item) => { actions.setMillifraction(item.checked) },
    },
    {
      // Listening only: wake word, VAD and ASR stop, while speech playback and text chat stay.
      label: zh ? '麦克风收音' : 'Microphone listening',
      type: 'checkbox',
      checked: state.micEnabled,
      click: (item) => { actions.setMic(item.checked) },
    },
    {
      // The quickest way to get out of the way: another app is on a call, the ball goes quiet
      // and gives the microphone back. Same file the settings page writes, so it stays in step.
      label: zh ? '语音总开关（唤醒 / 输入 / 播报）' : 'Voice master switch (wake / input / speech)',
      type: 'checkbox',
      checked: state.voiceEnabled,
      click: (item) => { actions.setVoice(item.checked) },
    },
    ...typeof state.update === 'string' && state.update !== '' ? [{
      label: zh ? `更新到 ${state.update}` : `Update to ${state.update}`,
      click: () => { actions.update() },
    }] : [],
    { type: 'separator' },
    {
      label: zh ? '停用悬浮球' : 'Disable floating ball',
      click: () => { actions.disable() },
    },
  ]
}
