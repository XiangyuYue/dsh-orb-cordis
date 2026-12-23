const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('dshOrb', {
  // Drag signals only: the main process reads the cursor itself, so no coordinates cross IPC.
  dragPress() {
    ipcRenderer.send('orb:drag-press')
  },
  dragBegin() {
    ipcRenderer.send('orb:drag-begin')
  },
  dragMove(canDock) {
    ipcRenderer.send('orb:drag-move', canDock !== false)
  },
  dragEnd(canDock) {
    return ipcRenderer.invoke('orb:drag-end', canDock !== false)
  },
  unsnap() {
    return ipcRenderer.invoke('orb:unsnap')
  },
  cursorInside() {
    return ipcRenderer.invoke('orb:cursor-inside')
  },
  diag(text) {
    ipcRenderer.send('orb:diag', String(text))
  },
  setExpanded(expanded) {
    return ipcRenderer.invoke('orb:expand', Boolean(expanded))
  },
  expandPreview() {
    return ipcRenderer.invoke('orb:expand-preview')
  },
  syncStrip() {
    return ipcRenderer.invoke('orb:sync-strip')
  },
  send(message) {
    // Plain strings stay the legacy prompt path; objects carry explicit types so the
    // main process can whitelist what the page may forward to the host socket.
    if (typeof message === 'string') {
      ipcRenderer.send('orb:prompt', message)
      return
    }
    if (message === null || typeof message !== 'object') return
    if (message.type === 'prompt') {
      ipcRenderer.send('orb:prompt', message)
      return
    }
    if (message.type === 'set-mic') {
      ipcRenderer.send('orb:set-mic', message.enabled === true)
    }
  },
  setMic(enabled) {
    ipcRenderer.send('orb:set-mic', enabled === true)
  },
  pickAttachments() {
    return ipcRenderer.invoke('orb:pick-attachments')
  },
  readLocalPaths(paths) {
    return ipcRenderer.invoke('orb:read-local-paths', Array.isArray(paths) ? paths : [])
  },
  answerQuestion(id, answers) {
    ipcRenderer.send('orb:question-answer', { id, answers })
  },
  cancelQuestion(id) {
    ipcRenderer.send('orb:question-cancel', id)
  },
  requestHistory() {
    ipcRenderer.send('orb:history')
  },
  openSession(id) {
    ipcRenderer.send('orb:open', id)
  },
  openAgent(id) {
    ipcRenderer.send('orb:agent-open', id)
  },
  dismissAgent(id) {
    ipcRenderer.send('orb:agent-dismiss', id)
  },
  newSession() {
    ipcRenderer.send('orb:new')
  },
  setPermission(preset) {
    ipcRenderer.send('orb:permission', preset)
  },
  stop() {
    ipcRenderer.send('orb:stop')
  },
  reportPinned(pinned) {
    ipcRenderer.send('orb:pinned', pinned === true)
  },
  reportActivity() {
    ipcRenderer.send('orb:activity')
  },
  copy(text) {
    ipcRenderer.send('orb:copy', text)
  },
  openMenu() {
    return ipcRenderer.invoke('orb:menu')
  },
  openExternal(url) {
    ipcRenderer.send('orb:open-external', url)
  },
  tccStatus() {
    return ipcRenderer.invoke('orb:tcc-status')
  },
  openTcc(right) {
    return ipcRenderer.invoke('orb:tcc-open', right)
  },
  onBlock(callback) {
    ipcRenderer.on('orb:block', (_event, block) => callback(block))
  },
  onBlockDrop(callback) {
    ipcRenderer.on('orb:block-drop', (_event, key) => callback(key))
  },
  onTurn(callback) {
    ipcRenderer.on('orb:turn', (_event, turn) => callback(turn))
  },
  onStatus(callback) {
    ipcRenderer.on('orb:status', (_event, text) => callback(text))
  },
  onPromptAck(callback) {
    ipcRenderer.on('orb:prompt-ack', (_event, payload) => callback(payload))
  },
  onSession(callback) {
    ipcRenderer.on('orb:session', (_event, sessionId) => callback(sessionId))
  },
  onQuestion(callback) {
    ipcRenderer.on('orb:question', (_event, question) => callback(question))
  },
  onQuestionClear(callback) {
    ipcRenderer.on('orb:question-clear', (_event, id) => callback(id))
  },
  onQuestionError(callback) {
    ipcRenderer.on('orb:question-error', (_event, payload) => callback(payload))
  },
  onHistory(callback) {
    ipcRenderer.on('orb:history', (_event, items) => callback(items))
  },
  onAgents(callback) {
    ipcRenderer.on('orb:agents', (_event, items) => callback(items))
  },
  onExpandState(callback) {
    ipcRenderer.on('orb:expand-state', (_event, state) => callback(state))
  },
  onPermission(callback) {
    ipcRenderer.on('orb:permission', (_event, preset) => callback(preset))
  },
  onReset(callback) {
    ipcRenderer.on('orb:reset', () => callback())
  },
  onAvatar(callback) {
    ipcRenderer.on('orb:avatar', (_event, src) => callback(src))
  },
  onAttach(callback) {
    ipcRenderer.on('orb:attach', (_event, text) => callback(text))
  },
  onAppearance(callback) {
    ipcRenderer.on('orb:appearance', (_event, appearance) => callback(appearance))
  },
  onBallStyle(callback) {
    ipcRenderer.on('orb:ball-style', (_event, style) => callback(style))
  },
  // Watch-along subtitle: invalid callbacks are ignored and subscribers can unsubscribe.
  onWatchRemark(callback) {
    if (typeof callback !== 'function') return () => {}
    const listener = (_event, remark) => callback(remark)
    ipcRenderer.on('orb:watch-remark', listener)
    return () => { ipcRenderer.removeListener('orb:watch-remark', listener) }
  },
  /** The subtitle bubble asks the shell to open the chat panel without taking focus. */
  onOpenChat(callback) {
    if (typeof callback !== 'function') return () => {}
    const listener = () => callback()
    ipcRenderer.on('orb:open-chat', listener)
    return () => { ipcRenderer.removeListener('orb:open-chat', listener) }
  },
  onPin(callback) {
    ipcRenderer.on('orb:pin', () => callback())
  },
  onUnpin(callback) {
    ipcRenderer.on('orb:unpin', () => callback())
  },
  onVoiceHold(callback) {
    ipcRenderer.on('orb:voice-hold', (_event, hold) => callback(hold === true))
  },
  onVoiceMode(callback) {
    ipcRenderer.on('orb:voice-mode', (_event, mode) => callback(mode))
  },
  onMicState(callback) {
    ipcRenderer.on('orb:mic-state', (_event, enabled) => callback(enabled === true))
  },
  onVoiceLevel(callback) {
    ipcRenderer.on('orb:voice-level', (_event, level) => callback(level))
  },
  onVoiceSpeech(callback) {
    ipcRenderer.on('orb:voice-speech', (_event, open) => callback(open === true))
  },
  onVoicePrompt(callback) {
    ipcRenderer.on('orb:voice-prompt', (_event, text) => callback(text))
  },
})