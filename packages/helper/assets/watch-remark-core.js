/** Timing and text state for the watch-remark bubble; DOM-free so node tests can drive it. */
export const REMARK_VISIBLE_MS = 8500

export function createRemarkController(options = {}) {
  const visibleMs = typeof options.visibleMs === 'number' && Number.isFinite(options.visibleMs) ? options.visibleMs : REMARK_VISIBLE_MS
  const setTimer = options.setTimeout ?? setTimeout
  const clearTimer = options.clearTimeout ?? clearTimeout
  const onChange = typeof options.onChange === 'function' ? options.onChange : () => {}
  let timer
  let state = { visible: false, text: '', hovered: false }
  const emit = () => { onChange({ ...state }) }
  function disarm() {
    if (timer !== undefined) { clearTimer(timer); timer = undefined }
  }
  function arm() {
    disarm()
    if (!state.visible || state.hovered) return
    timer = setTimer(() => {
      timer = undefined
      state = { ...state, visible: false }
      emit()
    }, visibleMs)
  }
  return {
    show(text) {
      if (typeof text !== 'string') return false
      const next = text.trim()
      if (next === '') return false
      state = { ...state, text: next, visible: true }
      arm()
      emit()
      return true
    },
    pause() {
      if (state.hovered) return
      state = { ...state, hovered: true }
      disarm()
      emit()
    },
    resume() {
      if (!state.hovered) return
      state = { ...state, hovered: false }
      arm()
      emit()
    },
    hide() {
      disarm()
      state = { ...state, visible: false, hovered: false }
      emit()
    },
    destroy() { disarm() },
    state() { return { ...state } },
  }
}
