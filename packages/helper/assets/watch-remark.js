import { createRemarkController } from './watch-remark-core.js'

const api = window.watchRemark
const bubble = document.querySelector('#remark')
const text = document.querySelector('#remark-text')
if (bubble !== null && text !== null && api !== undefined) {
  const controller = createRemarkController({
    onChange(state) {
      text.textContent = state.text
      bubble.classList.toggle('is-visible', state.visible)
      bubble.setAttribute('aria-hidden', state.visible ? 'false' : 'true')
    },
  })
  api.onRemark((remark) => {
    if (remark === null || typeof remark !== 'object' || typeof remark.text !== 'string') return
    controller.show(remark.text)
  })
  api.onHide(() => { controller.hide(); api.hover(false) })
  bubble.addEventListener('pointerenter', () => { controller.pause(); api.hover(true) })
  bubble.addEventListener('pointerleave', () => { controller.resume(); api.hover(false) })
  bubble.addEventListener('click', (event) => {
    event.preventDefault()
    controller.hide()
    api.hover(false)
    api.openChat()
  })
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return
    controller.hide()
    api.hover(false)
    api.dismiss()
  })
  window.addEventListener('pagehide', () => { controller.destroy() })
}
