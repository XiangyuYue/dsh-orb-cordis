const { contextBridge, ipcRenderer } = require('electron')

// Dedicated bridge for the non-activating remark bubble: no shell APIs are reachable from this page.
contextBridge.exposeInMainWorld('watchRemark', {
  onRemark(callback) {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, remark) => callback(remark)
    ipcRenderer.on('orb:watch-remark', listener)
    return () => { ipcRenderer.removeListener('orb:watch-remark', listener) }
  },
  onHide(callback) {
    if (typeof callback !== 'function') return () => {}
    const listener = () => callback()
    ipcRenderer.on('orb:watch-remark-hide', listener)
    return () => { ipcRenderer.removeListener('orb:watch-remark-hide', listener) }
  },
  openChat() { ipcRenderer.send('orb:remark-open') },
  hover(active) { ipcRenderer.send('orb:remark-hover', active === true) },
  dismiss() { ipcRenderer.send('orb:remark-dismiss') },
})
