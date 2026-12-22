import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_ATTACHMENT_BYTES, MAX_ATTACHMENT_COUNT, MAX_ATTACHMENT_TOTAL_BYTES, attachmentKind, attachmentTotalBytes,
  clipboardAttachmentName, decodedBase64Bytes, formatByteSize, isImageAttachment, isLocalPathText, mediaTypeFor,
  normalizeResolvedAttachment, parseLocalPaths, restoreDraftText, screenshotName, selectRestorableAttachments,
  splitDataUrl, wireAttachment,
} from '../assets/attachments.js'

const here = fileURLToPath(new URL('.', import.meta.url))
const source = (relative: string): string => readFileSync(join(here, relative), 'utf8').replaceAll('\r\n', '\n')
const shell = source('../assets/shell.js')
const code = shell.replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/^\s*\/\/.*$/gm, '')
const main = source('../src/main.ts')
const orb = source('../../host/src/orb.ts')
const preload = source('../preload.cjs')
const html = source('../assets/floating.html')
const css = source('../assets/floating.css')
const chatCss = source('../assets/chat.css')

describe('attachment rules (pure module)', () => {
  it('caps at 9 files and 24 MiB decoded', () => {
    assert.equal(MAX_ATTACHMENT_COUNT, 9)
    assert.equal(MAX_ATTACHMENT_BYTES, 24 * 1024 * 1024)
    const atLimit = Buffer.alloc(MAX_ATTACHMENT_BYTES, 1).toString('base64')
    assert.equal(decodedBase64Bytes(atLimit), MAX_ATTACHMENT_BYTES)
    assert.ok(atLimit.length <= 33_600_000)
    assert.equal(decodedBase64Bytes(atLimit + 'AAAA'), MAX_ATTACHMENT_BYTES + 3)
    assert.equal(decodedBase64Bytes(''), 0)
    assert.equal(decodedBase64Bytes('data:image/png;base64,YQ=='), 1)
  })

  it('classifies images by mime or suffix and everything else as files', () => {
    assert.equal(isImageAttachment('image/png', 'x.bin'), true)
    assert.equal(isImageAttachment('', 'D:/p/photo.JPG'), true)
    assert.equal(isImageAttachment('', 'shot.webp'), true)
    assert.equal(isImageAttachment('', 'notes.txt'), false)
    assert.equal(attachmentKind('image/jpeg', 'image'), 'image')
    assert.equal(attachmentKind('application/octet-stream', 'report.pdf'), 'file')
    assert.equal(mediaTypeFor('a.png', ''), 'image/png')
    assert.equal(mediaTypeFor('a.bin', 'text/plain'), 'text/plain')
    assert.equal(mediaTypeFor('a.unknown', 'application/octet-stream'), 'application/octet-stream')
  })

  it('formats byte sizes and splits data URLs', () => {
    assert.equal(formatByteSize(512), '512 B')
    assert.equal(formatByteSize(2048), '2.0 KB')
    assert.equal(formatByteSize(MAX_ATTACHMENT_BYTES), '24.0 MB')
    const split = splitDataUrl('data:image/png;base64,YWJj')
    assert.deepEqual(split, { mediaType: 'image/png', dataBase64: 'YWJj' })
    assert.equal(splitDataUrl('data:text/plain,abc'), null)
    assert.equal(splitDataUrl('YWJj'), null)
  })

  it('serialises only kind/name/mediaType/dataBase64 for the socket', () => {
    const wire = wireAttachment({ id: 3, kind: 'image', name: 'a.png', mediaType: 'image/png', dataBase64: 'YQ==', bytes: 1, previewUrl: 'blob:x', previewRevoke: true })
    assert.deepEqual(wire, { kind: 'image', name: 'a.png', mediaType: 'image/png', dataBase64: 'YQ==' })
    assert.deepEqual(wireAttachment({ kind: 'file', name: 'a.bin', dataBase64: 'YQ==' }), { kind: 'file', name: 'a.bin', dataBase64: 'YQ==' })
  })

  it('recognises pure path clips and leaves prose, links and URLs alone', () => {
    assert.deepEqual(parseLocalPaths('C:\\Users\\me\\a.png'), ['C:\\Users\\me\\a.png'])
    assert.deepEqual(parseLocalPaths('D:/data/shot 1.jpg'), ['D:/data/shot 1.jpg'])
    assert.deepEqual(parseLocalPaths('"C:\\Program Files\\a b\\c.pdf"'), ['"C:\\Program Files\\a b\\c.pdf"'])
    assert.deepEqual(parseLocalPaths('C:\\a.png\nD:/b.txt'), ['C:\\a.png', 'D:/b.txt'])
    assert.deepEqual(parseLocalPaths('file:///C:/tmp/a.png'), ['file:///C:/tmp/a.png'])
    assert.deepEqual(parseLocalPaths('"\\\\server\\share\\a.txt"'), ['"\\\\server\\share\\a.txt"'])
    assert.equal(parseLocalPaths('https://example.com/a.png'), null)
    assert.equal(parseLocalPaths('看看这个 C:\\a.png 文件'), null)
    assert.equal(parseLocalPaths('hello world'), null)
    assert.equal(parseLocalPaths(''), null)
    assert.equal(isLocalPathText('relative/path.png'), false)
    assert.equal(isLocalPathText('C:\\a.png'), true)
  })

  it('names unnamed clipboard images as 截图-YYYYMMDD-HHmmss.png', () => {
    const stamp = new Date(2026, 11, 25, 9, 8, 7)
    assert.equal(screenshotName(stamp), '截图-20261225-090807.png')
    assert.equal(clipboardAttachmentName('image.png', 'image/png', stamp), '截图-20261225-090807.png')
    assert.equal(clipboardAttachmentName('', 'image/jpeg', stamp), '截图-20261225-090807.jpg')
    assert.equal(clipboardAttachmentName('blob', 'image/webp', stamp, 1), '截图-20261225-090807-2.webp')
    assert.equal(clipboardAttachmentName('holiday.png', 'image/png', stamp), 'holiday.png')
  })

  it('normalises main-process reads into previewable entries and rejects bad sizes', () => {
    const entry = normalizeResolvedAttachment({ name: 'a.png', kind: 'image', mediaType: 'image/png', dataBase64: 'YQ==', bytes: 1 }, 7)
    assert.equal(entry?.id, 7)
    assert.equal(entry?.kind, 'image')
    assert.equal(entry?.previewRevoke, false)
    assert.equal(entry?.previewUrl, 'data:image/png;base64,YQ==')
    assert.equal(normalizeResolvedAttachment({ name: 'b.txt', kind: 'file', mediaType: 'text/plain', dataBase64: 'YQ==' }, 8)?.previewUrl, undefined)
    assert.equal(normalizeResolvedAttachment({ name: 'e.png', dataBase64: '' }, 9), null)
    assert.equal(normalizeResolvedAttachment({ name: 'big.png', dataBase64: 'YQ==', bytes: MAX_ATTACHMENT_BYTES + 1 }, 10), null)
  })
})

describe('attachment total gate and prompt recovery', () => {
  it('caps one prompt at 32 MiB decoded and keeps the three trust layers in sync', () => {
    assert.equal(MAX_ATTACHMENT_TOTAL_BYTES, 32 * 1024 * 1024)
    assert.equal(MAX_ATTACHMENT_BYTES, 24 * 1024 * 1024)
    const eighth = { bytes: 8 * 1024 * 1024 }
    assert.equal(attachmentTotalBytes([eighth, eighth, eighth, eighth]), MAX_ATTACHMENT_TOTAL_BYTES)
    assert.ok(attachmentTotalBytes([eighth, eighth, eighth, eighth, { bytes: 1 }]) > MAX_ATTACHMENT_TOTAL_BYTES)
    assert.equal(attachmentTotalBytes([{ bytes: 1024 }, { dataBase64: 'YQ==' }]), 1025)
    assert.match(main, /const MAX_ATTACHMENT_TOTAL_BYTES = 32 \* 1024 \* 1024/)
    assert.match(orb, /const HELPER_MAX_ATTACHMENT_TOTAL_BYTES = 32 \* 1024 \* 1024/)
    assert.match(orb, /HELPER_MAX_FRAME_CHARS = 64 \* 1024 \* 1024/)
    // 32 MiB base64 is ~44.7M chars; the 64 MiB-char host frame still has envelope headroom.
    assert.ok(Math.ceil(MAX_ATTACHMENT_TOTAL_BYTES / 3) * 4 + 4096 < 64 * 1024 * 1024)
    assert.equal(orb.includes('96 * 1024 * 1024'), false)
    assert.equal(orb.includes('132 * 1024 * 1024'), false)
    assert.equal(code.includes("attachTotal: '附件总大小不能超过 32 MB，已跳过 {name}。'"), true)
  })

  it('merges a refused draft with newer input without losing either', () => {
    assert.equal(restoreDraftText('', '原文'), '原文')
    assert.equal(restoreDraftText('   ', '原文'), '原文')
    assert.equal(restoreDraftText('新输入', '原文'), '原文\n新输入')
    assert.equal(restoreDraftText('原文 plus', '原文'), '原文 plus')
    assert.equal(restoreDraftText('新输入', ''), '新输入')
  })

  it('restores attachments without duplicates or breaching count and total limits', () => {
    const a = { kind: 'file', name: 'a.txt', mediaType: 'text/plain', dataBase64: 'YQ==', bytes: 1 }
    const b = { kind: 'file', name: 'b.txt', mediaType: 'text/plain', dataBase64: 'Yg==', bytes: 1 }
    const c = { kind: 'file', name: 'c.txt', mediaType: 'text/plain', dataBase64: 'Yw==', bytes: 1 }
    assert.deepEqual(selectRestorableAttachments([a], [a, b, c, a]).map((entry) => entry.name), ['b.txt', 'c.txt'])
    const full = Array.from({ length: MAX_ATTACHMENT_COUNT }, (_, index) => ({ ...a, name: `queued-${index}.txt` }))
    assert.deepEqual(selectRestorableAttachments(full, [c]), [])
    const elevenMiB = Buffer.alloc(11 * 1024 * 1024, 1).toString('base64')
    const large = (name: string) => ({ kind: 'file', name, mediaType: 'application/octet-stream', dataBase64: elevenMiB, bytes: 11 * 1024 * 1024 })
    assert.equal(selectRestorableAttachments([], [large('1.bin'), large('2.bin'), large('3.bin')]).length, 2)
    assert.deepEqual(selectRestorableAttachments([], [{ ...a, dataBase64: '' }]), [])
  })

  it('checks total bytes on add and submit before clearing, and gates each layer', () => {
    assert.equal(code.includes('if (attachmentTotalBytes(pendingAttachments) + entry.bytes > MAX_ATTACHMENT_TOTAL_BYTES) {'), true)
    assert.equal(code.includes('if (attachmentTotalBytes(pendingAttachments) + size > MAX_ATTACHMENT_TOTAL_BYTES) {'), true)
    assert.equal(code.includes('if (attachmentTotalBytes(pendingAttachments) + bytes > MAX_ATTACHMENT_TOTAL_BYTES) {'), true)
    const submit = code.slice(code.indexOf('async function submitComposer()'), code.indexOf("prompt.addEventListener('input'"))
    assert.ok(submit.indexOf('if (attachmentTotalBytes(pendingAttachments) > MAX_ATTACHMENT_TOTAL_BYTES)') > 0)
    assert.ok(submit.includes('showAttachmentError(messages.attachTotalSend)'))
    assert.ok(submit.indexOf('unackedPrompts.set(clientId, { text: outgoing, items: savedItems })') < submit.indexOf('clearPrompt()'))
    assert.ok(submit.indexOf('api.send(frame)') < submit.indexOf('clearPendingAttachments()'))
    assert.match(main, /function checkOutgoingPrompt\(message: unknown\): OutgoingPromptCheck/)
    assert.match(main, /ipcMain\.on\('orb:prompt', \(event, message\) => \{\n\s+if \(!fromBall\(event\)\) return\n\s+forwardPrompt\(message\)/)
    assert.equal(main.includes('cleanOutgoingAttachments'), false)
    assert.match(main, /raw\.length > MAX_ATTACHMENT_COUNT/)
    assert.match(main, /if \(bytes > MAX_ATTACHMENT_BYTES\)/)
    assert.match(main, /if \(total > MAX_ATTACHMENT_TOTAL_BYTES\)/)
    assert.match(main, /chars >= HOST_MAX_FRAME_CHARS/)
    assert.match(main, /win\.webContents\.send\('orb:prompt-ack', \{ clientId, ok: false, message \}\)/)
    assert.match(main, /function write\(message: unknown\): boolean \{[\s\S]{0,1200}socket\.write\(line, \(error\?: Error \| null\) => \{/)
    assert.match(orb, /if \(total > HELPER_MAX_ATTACHMENT_TOTAL_BYTES\)/)
  })

  it('wires clientId snapshots and prompt-ack restoration through the renderer bridge', () => {
    assert.match(code, /const unackedPrompts = new Map\(\)/)
    assert.match(code, /while \(unackedPrompts\.size >= MAX_UNACKED_PROMPTS\)/)
    assert.match(code, /const clientId = `pc-\$\{Date\.now\(\)\.toString\(36\)\}-\$\{\(\+\+promptClientSeq\)\.toString\(36\)\}`/)
    assert.equal(code.includes("...(typeof clientId === 'string' && clientId !== '' ? { clientId } : {}),"), true)
    assert.equal(code.includes("...(rows.length > 0 ? { attachments: rows } : {}),"), true)
    assert.match(code, /api\.onPromptAck\?\.\(\(payload\) => \{ handlePromptAck\(payload\) \}\)/)
    assert.match(code, /if \(payload\.ok === true\) \{\n\s+unackedPrompts\.delete\(payload\.clientId\)\n\s+return\n\s+\}/)
    assert.match(code, /const merged = restoreDraftText\(current, record\.text\)/)
    assert.match(code, /restorePromptAttachments\(record\.items\)/)
    assert.match(code, /showAttachmentError\(`\$\{reason\}\$\{messages\.promptReturned\}`\)/)
    assert.match(code, /URL\.createObjectURL\(snapshot\.sourceFile\)/)
    assert.match(preload, /onPromptAck\(callback\) \{\n\s+ipcRenderer\.on\('orb:prompt-ack', \(_event, payload\) => callback\(payload\)\)/)
    assert.match(main, /record\.type === 'prompt-ack'[\s\S]{0,700}win\.webContents\.send\('orb:prompt-ack'/)
    assert.match(orb, /if \(isPrompt\(message\)\) this\.handleHelperPrompt\(message, socket\)/)
    assert.match(orb, /this\.send\(socket, \{ type: 'prompt-ack', clientId, ok, \.\.\.\(ok \? \{\} : \{ message: refusal \?\? '消息未发送。' \}\) \}\)/)
    assert.match(orb, /if \(outcome\.ok\) \{\n\s+ack\(true\)\n\s+return\n\s+\}/)
  })
})

describe('composer attachment wiring', () => {
  it('queues, previews, removes and revokes attachments without leaking object URLs', () => {
    assert.match(html, /<button id="attach-button" type="button" aria-label="添加图片或文件"/)
    assert.match(html, /<div id="attachment-tray" hidden>\n\s+<div id="attachment-strip" role="list" hidden><\/div>\n\s+<p id="attachment-error" role="status" hidden><\/p>/)
    assert.match(html, /<div id="drop-overlay" hidden><span id="drop-overlay-text">松开添加图片或文件<\/span><\/div>/)
    assert.match(html, /img-src 'self' data: blob:;/)
    assert.match(code, /let pendingAttachments = \[\]/)
    assert.equal(code.includes('var pendingAttachments'), false)
    assert.match(code, /let attachmentSeq = 0/)
    assert.match(code, /URL\.createObjectURL\(file\)/)
    assert.match(code, /URL\.revokeObjectURL\(entry\.previewUrl\)/)
    assert.match(code, /function removeAttachment\(id\) \{[\s\S]{0,400}releaseAttachmentPreview\(removed\)/)
    assert.match(code, /function clearPendingAttachments\(\) \{\n\s+for \(const entry of pendingAttachments\) releaseAttachmentPreview\(entry\)/)
    assert.match(code, /thumb\.src = entry\.previewUrl/)
    assert.match(code, /remove\.className = 'attachment-chip-remove'/)
    assert.match(code, /pendingAttachments\.length >= MAX_ATTACHMENT_COUNT\) return messages\.attachLimit/)
    assert.match(code, /entry\.bytes > MAX_ATTACHMENT_BYTES\) return messages\.attachTooLarge/)
    assert.match(code, /entry\.bytes <= 0\) return messages\.attachEmpty/)
    assert.match(code, /errors\.length > 0\) showAttachmentError\(errors\.join\(' '\)\)/)
    assert.match(css, /\.attachment-chip \{[\s\S]{0,500}border-radius: 10px;/)
    assert.match(css, /\.attachment-chip img \{[\s\S]{0,200}object-fit: cover;/)
    assert.match(css, /#attachment-tray \{[\s\S]{0,300}bottom: calc\(100% \+ 6px\);/)
    assert.match(css, /body\.expand-down #attachment-tray \{[\s\S]{0,100}top: calc\(100% \+ 6px\);/)
  })

  it('accepts drops only for file drags and highlights the drop zone', () => {
    assert.match(code, /function hasFileDrag\(event\) \{[\s\S]{0,260}if \(type === 'Files'\) return true/)
    assert.match(code, /panel\.addEventListener\('dragenter', \(event\) => \{[\s\S]{0,260}event\.preventDefault\(\)\n\s+dropDepth \+= 1\n\s+showDropOverlay\(true\)/)
    assert.match(code, /panel\.addEventListener\('dragover', \(event\) => \{[\s\S]{0,300}event\.preventDefault\(\)\n\s+if \(event\.dataTransfer !== null[^\n]*dropEffect = 'copy'/)
    assert.match(code, /panel\.addEventListener\('dragleave', \(event\) => \{[\s\S]{0,260}dropDepth = Math\.max\(0, dropDepth - 1\)/)
    assert.match(code, /panel\.addEventListener\('drop', \(event\) => \{[\s\S]{0,420}event\.preventDefault\(\)\n\s+event\.stopPropagation\(\)\n\s+dropDepth = 0\n\s+showDropOverlay\(false\)\n\s+if \(dt\?\.files && dt\.files\.length > 0\) void addFilesFromObjects\(dt\.files\)/)
    assert.match(code, /window\.addEventListener\('drop', \(event\) => \{[\s\S]{0,520}event\.preventDefault\(\)\n\s+dropDepth = 0\n\s+showDropOverlay\(false\)[\s\S]{0,260}addFilesFromObjects\(files\)/)
    assert.match(css, /#drop-overlay \{[\s\S]{0,300}pointer-events: none;/)
  })

  it('reads dropped/picked/clipboard files with FileReader and never spreads bytes into apply', () => {
    assert.match(code, /reader\.readAsDataURL\(file\)/)
    assert.equal(code.includes('String.fromCharCode(...'), false)
    assert.equal(code.includes('btoa(String.fromCharCode'), false)
    assert.match(code, /function clipboardFiles\(data\) \{[\s\S]{0,400}item\.getAsFile\(\)/)
    assert.match(code, /prompt\.addEventListener\('paste', \(event\) => \{\n\s+const data = event\.clipboardData\n\s+const files = clipboardFiles\(data\)\n\s+if \(files\.length > 0\) \{\n\s+event\.preventDefault\(\)/)
    assert.match(code, /const paths = parseLocalPaths\(text\)\n\s+if \(paths !== null && typeof api\.readLocalPaths === 'function'\) \{\n\s+event\.preventDefault\(\)\n\s+void pasteLocalPaths\(text, paths\)/)
    assert.match(code, /insertPlainText\(prompt, unresolved\.join\('\\n'\)\)/)
    assert.match(code, /try \{\n\s+result = await api\.readLocalPaths\(paths\)\n\s+\} catch \{\n\s+if \(!pageClosed\(\)\) \{\n\s+insertPlainText\(prompt, rawText\)/)
    assert.match(code, /void addFilesFromObjects\(files, \{ clipboard: true \}\)/)
  })

  it('wires the paperclip picker to main and reads local paths in the main process', () => {
    assert.match(preload, /pickAttachments\(\) \{\n\s+return ipcRenderer\.invoke\('orb:pick-attachments'\)/)
    assert.match(preload, /readLocalPaths\(paths\) \{\n\s+return ipcRenderer\.invoke\('orb:read-local-paths', Array\.isArray\(paths\) \? paths : \[\]\)/)
    assert.match(code, /attachButton\.addEventListener\('click', \(event\) => \{[\s\S]{0,220}void chooseAttachments\(\)/)
    assert.match(code, /result = await api\.pickAttachments\(\)/)
    assert.match(main, /ipcMain\.handle\('orb:pick-attachments', async \(event\) => \{[\s\S]{0,500}properties: \['openFile', 'multiSelections'\]/)
    assert.match(main, /filters: \[\n\s+\{ name: zh \? '图片' : 'Images', extensions: \['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp'\] \},/)
    assert.match(main, /ipcMain\.handle\('orb:read-local-paths', async \(event, rawPaths\) => \{/)
    assert.match(main, /if \(!info\.isFile\(\)\) return \{ ok: false, name, reason: 'not-file' \}/)
    assert.match(main, /if \(info\.size > MAX_ATTACHMENT_BYTES\) return \{ ok: false, name, reason: 'too-large' \}/)
    assert.match(main, /const buffer = await readFile\(filePath\)/)
    assert.match(main, /return fileURLToPath\(text\)/)
    assert.match(main, /if \(result\.reason === 'missing' \|\| result\.reason === 'not-file'\) unresolved\.push\(raw\)/)
    // Both IPC handlers are registered at module top level (once), not per window creation.
    assert.ok(main.indexOf("ipcMain.handle('orb:pick-attachments'") < main.indexOf('function openWindow()'))
    assert.ok(main.indexOf("ipcMain.handle('orb:read-local-paths'") < main.indexOf('function openWindow()'))
  })

  it('allows attachment-only sends and clears the queue only after handing the frame to main', () => {
    assert.match(code, /if \(text === '' && pendingAttachments\.length === 0\) return/)
    const submit = code.slice(code.indexOf('async function submitComposer()'), code.indexOf("prompt.addEventListener('input'"))
    assert.ok(submit.indexOf('if (text.length > PROMPT_LIMIT)') < submit.indexOf('await refreshTccGate'))
    assert.ok(submit.indexOf('api.send(frame)') > 0)
    assert.ok(submit.indexOf('api.send(frame)') < submit.indexOf('clearPendingAttachments()'))
    assert.ok(submit.indexOf('clearPendingAttachments()') < submit.indexOf('void showWorkPanel()'))
  })

  it('shows readable attachment cards in user bubbles, including mobile-synced blocks', () => {
    assert.match(code, /function renderUserAttachments\(node, attachments\) \{/)
    assert.match(code, /const files = document\.createElement\('div'\)\n\s+files\.className = 'user-attachments'/)
    assert.match(code, /renderUserAttachments\(node, block\.attachments\)/)
    assert.match(code, /if \(block\.kind === 'user'\) \{\n\s+renderUserAttachments\(node, block\.attachments\)\n\s+continue\n\s+\}/)
    assert.match(code, /chip\.dataset\.kind = image \? 'image' : 'file'/)
    assert.match(code, /bubble\.hidden = block\.text === '' && files\.length > 0/)
    assert.match(chatCss, /\.user-attachments \{[\s\S]{0,400}justify-content: flex-end;/)
    assert.match(chatCss, /\.user-attachment\[data-kind="image"\]::before/)
    assert.match(chatCss, /\.user-attachment\[data-kind="file"\]::before/)
    // Notice blocks (background task reports) keep their existing folded card path.
    assert.match(code, /block\.kind === 'notice'/)
  })
})

describe('microphone and phone-sync guards', () => {
  it('a muted mic never renders the listening meter even under command/interject frames', () => {
    assert.match(code, /const listening = micEnabled && \(voiceMode === 'command' \|\| voiceMode === 'interject'\)/)
    assert.match(code, /function applyMicState\(enabled\) \{\n\s+micEnabled = enabled === true\n\s+if \(!micEnabled\) \{\n\s+voiceSpeech = false\n\s+voiceLevel = 0\n\s+\}/)
    assert.match(code, /api\.onMicState\?\.\(\(enabled\) => \{\n\s+applyMicState\(enabled === true\)\n\s+\}\)/)
    assert.match(code, /const next = mode === 'command' \|\| mode === 'interject' \? mode : 'off'/)
    // TTS is not part of this control: the click handler only touches set-mic and mic state.
    const click = code.slice(code.indexOf("voiceToggle.addEventListener('click'"), code.indexOf('dockTab.addEventListener'))
    assert.equal(click.includes('setVoice'), false)
    assert.equal(click.includes('assignPinned'), false)
    assert.equal(click.includes('setExpanded'), false)
  })

  it('phone-synced blocks/turns only update transcript and lock state, never expand or focus', () => {
    const setRunning = code.slice(code.indexOf('function setRunning('), code.indexOf('function applyDirection('))
    assert.equal(setRunning.includes('showWorkPanel'), false)
    assert.equal(setRunning.includes('setExpanded'), false)
    assert.equal(setRunning.includes('pinBall'), false)
    assert.equal(setRunning.includes('focus('), false)
    // Pin/expand host frames remain explicit host commands, not a side effect of block/turn delivery.
    const blockHandler = code.slice(code.indexOf('function upsertBlock('), code.indexOf('function removeBlock('))
    assert.equal(blockHandler.includes('setExpanded'), false)
    assert.equal(blockHandler.includes('showWorkPanel'), false)
    assert.equal(blockHandler.includes('focus('), false)
    assert.match(main, /if \(record\.type === 'block'\) \{\n\s+win\.webContents\.send\('orb:block', message\)/)
    assert.match(main, /if \(record\.type === 'turn'\) \{\n\s+win\.webContents\.send\('orb:turn', message\)/)
    assert.equal(main.includes('.focus('), false)
    assert.equal(main.includes('.show('), false)
  })
})
