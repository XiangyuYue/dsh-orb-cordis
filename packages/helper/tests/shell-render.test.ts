import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * The ball page is a browser-only module (window/document at import time), so
 * these rendering fixes are pinned at the source level, the way drag-input and
 * transcript-model guard shell.js. Comments are stripped: only live code counts.
 */
const here = fileURLToPath(new URL('.', import.meta.url))

/**
 * An asset as the pins below read it, with its line endings normalized. The patterns anchor on
 * `\n`, and a Windows checkout (`core.autocrlf=true`) has CRLF on disk, which is not what any of
 * them are pinning.
 * @param relative - asset path relative to this test file.
 * @returns the asset text with `\r\n` folded to `\n`.
 */
function source(relative: string): string {
  return readFileSync(join(here, relative), 'utf8').replaceAll('\r\n', '\n')
}

const shell = source('../assets/shell.js')
const code = shell.replaceAll(/\/\*[\s\S]*?\*\//g, '').replaceAll(/^\s*\/\/.*$/gm, '')
const highlight = source('../assets/highlight.js')

describe('ball page render guards', () => {
  it('appends the web-fetch meta without the undefined url reference', () => {
    assert.match(code, /fetch\.append\(meta\)/)
    assert.equal(code.includes('fetch.append(url'), false)
  })

  it('keeps drawing the rest of a frame when one item fails', () => {
    assert.match(code, /for \(const item of list\) \{\s*try \{/)
    assert.match(code, /catch \(error\) \{\s*console\.error\(/)
  })

  it('builds chip icons as nodes instead of innerHTML strings', () => {
    assert.match(code, /status\.replaceChildren\(icon\(/)
    assert.equal(code.includes('status.innerHTML = icon('), false)
  })

  it('keeps the card expander mounted while it toggles the hidden rows', () => {
    assert.equal(code.includes('expand.remove()'), false)
    assert.match(code, /target\.insertBefore\(row, expand\)/)
    assert.match(code, /expand\.textContent = open \? chatLabels\.collapse/)
  })

  it('copies the rows the tool cards show, read at click time', () => {
    // The reader runs on click, so the clipboard follows the cap and the expander.
    assert.match(code, /copyText\(copy, \(\) => terminalCopyText\(/)
    assert.match(code, /querySelectorAll\('\.term-line'\)/)
    assert.match(code, /copyText\(copy, \(\) => readCopyText\(/)
    assert.match(code, /querySelectorAll\('\.read-content'\)/)
    assert.match(code, /copyText\(copy, \(\) => searchCopyText\(/)
    assert.match(code, /querySelectorAll\('\.search-file-path, \.search-line'\)/)
  })

  it('pins the transcript to the latest content and offers a jump pill', () => {
    const html = source('../assets/floating.html')
    const css = source('../assets/floating.css')
    assert.match(html, /id="transcript-jump"/)
    assert.match(css, /#transcript-jump \{/)
    // Sending is an explicit action: it forces the bottom even when the reader had
    // scrolled up, which the old near-bottom gate refused to do.
    assert.match(code, /function pinToLatest/)
    assert.match(code, /pinToLatest\(\)\n\s*api\.send/)
    assert.match(code, /item\.kind === 'user'/)
    assert.equal(code.includes('nearBottom'), false)
    // Late layout (highlighting, math, images, composer growth) re-anchors the view.
    assert.match(code, /new ResizeObserver/)
    assert.match(code, /transcriptResize\.observe\(node\)/)
  })

  it('re-upgrades tracked roots once a lazy grammar lands', () => {
    assert.match(highlight, /const root = ref\.deref\(\)/)
    assert.match(highlight, /upgradeCodeBlocks\(root, \{ track: false \}\)/)
  })

  it('tracks a re-rendered root once instead of once per render', () => {
    assert.match(highlight, /known = new WeakSet\(\)/)
    assert.match(highlight, /if \(track && !known\.has\(root\)\)/)
    assert.equal(highlight.includes('if (track) tracked.add(new WeakRef(root))'), false)
  })

  it('keeps the ball wrapped: only the panel far edge moves for the strip', () => {
    const css = source('../assets/floating.css')
    // The panel is the window minus its chrome, so the ball at the near edge always sits
    // inside it: a stale strip state must never leave the ball outside the panel.
    assert.equal(/--panel-w|width:\s*var\(--panel-w\)/.test(css), false)
    assert.match(css, /#panel \{\s*position: absolute;\s*inset: var\(--chrome\);/)
    // The panel and the strip are placed from the same offset, so they cannot drift apart.
    assert.match(css, /--panel-left:\s*calc\(var\(--chrome\) \+ var\(--strip-w\)\)/)
    assert.match(css, /body\.has-strip\.strip-left #panel \{\s*left:\s*var\(--panel-left\);\s*right: var\(--chrome\);/)
    assert.match(css, /body\.has-strip\.strip-right #panel \{\s*right: var\(--panel-left\);\s*left: var\(--chrome\);/)
    assert.match(css, /body\.has-strip\.strip-left #agent-strip \{\s*left:\s*0;\s*width:\s*calc\(var\(--panel-left\) \+ var\(--strip-tuck\)\)/)
    // The old rules sized the strip from a hard-coded panel width instead of the panel's own.
    assert.equal(css.includes('right: calc(320px'), false)
    // `--panel-left` is declared on the root and computes with `--strip-w`, so the page must
    // set that one on the root too: a body-scoped value would leave the offset at 12px.
    assert.match(code, /document\.documentElement\.style\.setProperty\('--strip-w'/)
    assert.equal(code.includes("document.body.style.setProperty('--strip-w'"), false)
  })

  it('re-syncs the host geometry whenever the reservation and the chips disagree', () => {
    // Both directions, and even while the strip is hidden: the reservation follows the chip
    // list, so a missed message would either cover the chips or leave a gap beside them.
    assert.match(code, /if \(document\.body\.classList\.contains\('has-strip'\) !== \(agentItems\.length > 0\)\) void syncStrip\(\)/)
    assert.match(code, /async function syncStrip\(\)/)
    assert.match(code, /await api\.syncStrip\?\.\(\)/)
    // Once on startup, so a state message lost across a page load heals before the first hover.
    assert.match(code, /syncGif\(\)\n(?:\s*(?:\/\/[^\n]*|reportPinned\(\)|renderVoiceButton\(\))\n)*\s+void syncStrip\(\)\n\}/)
  })

  it('dismisses a finished chip from its own control instead of the chip body', () => {
    const css = source('../assets/floating.css')
    const preload = source('../preload.cjs')
    const main = source('../src/main.ts')
    // A button inside a button is invalid markup and swallows the inner click, so the row is a
    // container and each control is a button of its own.
    assert.match(code, /const chip = document\.createElement\('div'\)/)
    assert.equal(code.includes("const chip = document.createElement('button')"), false)
    assert.match(code, /open\.className = 'agent-chip-open'/)
    assert.match(code, /dismiss\.className = 'agent-chip-dismiss'/)
    assert.match(code, /api\.dismissAgent\?\.\(item\.sessionId\)/)
    // Only a finished stretch has anything to dismiss: while it runs, that chip is the only trace
    // of the task. The × sits exactly where the unread dot used to.
    assert.match(code, /if \(item\.unread === true\) \{\n\s+chip\.dataset\.dismiss = 'true'\n\s+const dismiss = document\.createElement\('button'\)/)
    assert.equal(code.includes('agent-chip-unread'), false)
    assert.equal(css.includes('agent-chip-unread'), false)
    assert.match(css, /\.agent-chip-dismiss \{/)
    // The collapsed row cannot hold status + elapsed + ×, so the elapsed time steps aside instead of
    // being cut into a half glyph beside the ×.
    assert.match(css, /\.agent-chip\[data-dismiss="true"\]:not\(:hover\):not\(:focus-within\) \.agent-chip-time \{\n\s+display: none;/)
    // Hovering — or tabbing into either control — expands the row, which is what reveals both the
    // task name and the ×.
    assert.match(css, /\.agent-chip:hover,\n\.agent-chip:focus-within \{\n\s+width: 100%;/)
    // The click has a bridge: page → preload → helper → host.
    assert.match(preload, /ipcRenderer\.send\('orb:agent-dismiss', id\)/)
    assert.match(main, /ipcMain\.on\('orb:agent-dismiss',[\s\S]{0,160}?type: 'agent-dismiss'/)
  })
})

/**
 * Synced turns (the phone's APP conversation, or any external turn) update the transcript and the
 * working lock without popping the panel or stealing focus. Only local interactions open it:
 * submitComposer() and acceptVoicePrompt() call showWorkPanel() explicitly.
 */
describe('agent work never pops the panel by itself', () => {
  it('updates the running state on turn frames without expanding or pinning', () => {
    const body = code.slice(code.indexOf('function setRunning('), code.indexOf('function applyDirection('))
    assert.equal(body.includes('showWorkPanel'), false)
    assert.equal(body.includes('pinBall'), false)
    assert.equal(body.includes('setExpanded'), false)
    assert.match(code, /else if \(item\.type === 'turn'\) setRunning\(item\.running === true, item\.interrupted === true\)/)
    assert.match(code, /api\.onBlock\(\(block\) => \{ stage\(block\) \}\)/)
    assert.match(code, /api\.onBlockDrop\(\(key\) => \{ stage\(\{ type: 'block-drop', key \}\) \}\)/)
    assert.match(code, /api\.onTurn\(\(turn\) => \{ stage\(\{ type: 'turn', \.\.\.\(turn \?\? \{\}\) \}\) \}\)/)
  })

  it('opens the panel only for local sends, and still promotes a voice prompt', () => {
    assert.match(code, /async function showWorkPanel\(\) \{\n\s+if \(pageClosed\(\)\) return\n(?:\s*\/\/[^\n]*\n)*\s+if \(docked !== undefined\) await unsnapDocked\(\)\n\s+await setExpanded\(true\)\n\s+pinBall\(\)/)
    // Local typed/attachment send.
    const submit = code.slice(code.indexOf('async function submitComposer()'), code.indexOf("prompt.addEventListener('input'"))
    assert.ok(submit.indexOf('promptWire(outgoing, pendingAttachments, clientId)') > 0)
    assert.ok(submit.indexOf('api.send(frame)') > 0)
    assert.ok(submit.indexOf('api.send(frame)') < submit.indexOf('clearPendingAttachments()'))
    assert.ok(submit.indexOf('clearPendingAttachments()') < submit.indexOf('void showWorkPanel()'))
    // Wake-word voice prompt.
    assert.match(code, /api\.send\(\{ type: 'prompt', text: payload \}\)\n(?:\s*\/\/[^\n]*\n)*\s+void showWorkPanel\(\)/)
  })

  it('never collapses or docks while the turn is running', () => {
    // Every collapse path already consults `running`; the dock paths carry it to the main process
    // as `canDock`, which is what stops a release on a screen edge from docking.
    assert.match(code, /function scheduleCollapse\(\) \{\n\s+if \(pinned \|\| running \|\| asking\(\) \|\| dragging \|\| voiceHold\) return/)
    assert.match(code, /if \(!force && \(pinned \|\| running \|\| asking\(\) \|\| voiceHold\)\) return/)
    assert.match(code, /api\.dragEnd\(!\(running \|\| asking\(\)\)\)/)
    assert.match(code, /api\.dragMove\(!\(running \|\| asking\(\)\)\)/)
  })

  it('keeps the panel up for speech, and collapses only when the pointer has left', () => {
    const css = source('../assets/floating.css')
    assert.match(code, /function stopShown\(\) \{\n\s+return expanded && \(running \|\| voiceHold\)/)
    assert.match(code, /function unpinFromHost\(\) \{\n\s+assignPinned\(false\)\n\s+if \(!pointerInside\) scheduleCollapse\(\)/)
    assert.match(code, /if \(!pinned && !running && !asking\(\) && !pointerInside\) scheduleCollapse\(\)/)
    assert.match(code, /document\.body\.classList\.toggle\('voice-hold', voiceHold\)/)
    assert.match(code, /prompt\.addEventListener\('keydown', \(event\) => \{\n\s+if \(typeof api\.reportActivity === 'function'\) api\.reportActivity\(\)/)
    assert.match(css, /body:not\(\.expanded\) #stop,\nbody:not\(\.running\):not\(\.voice-hold\) #stop \{\n\s+display: none;/)
  })

  it('locks only the two conversation-switch controls, and only while running', () => {
    assert.match(code, /function setWorkLocked\(locked\) \{[\s\S]{0,220}document\.body\.classList\.toggle\('work-locked', locked\)/)
    // The lock follows the turn, and a transcript reset (a conversation switch) clears it.
    assert.match(code, /setWorkLocked\(running\)/)
    assert.match(code, /function clearTranscript\(\) \{[\s\S]{0,600}setRunning\(false\)/)
    // Both controls answer a click while locked with the inline notice instead of switching.
    assert.match(code, /historyButton\.addEventListener\('click', \(\) => \{\n\s+if \(workLocked\) \{\n\s+showHint\(messages\.workLocked\)/)
    assert.match(code, /newConversation\.addEventListener\('click', \(\) => \{\n\s+if \(workLocked\) \{\n\s+showHint\(messages\.workLocked\)/)
    // A notice, never a dialog, and it clears itself.
    assert.match(code, /hintTimer = setTimeout\(\(\) => \{\n\s+hintTimer = undefined\n\s+hint\.hidden = true\n\s+\}, HINT_MS\)/)
    assert.equal(code.includes('confirm('), false)
    assert.equal(code.includes('alert('), false)
  })

  it('gives both locked controls a tooltip that explains the refusal', () => {
    assert.match(code, /historyButton\.title = workLocked \? messages\.historyLocked : messages\.history/)
    assert.match(code, /newConversation\.title = workLocked \? messages\.newLocked : messages\.fresh/)
    assert.match(code, /function refreshAllText\(\) \{\n\s+applyStaticText\(\)\n\s+applyLockedLabels\(\)/)
  })

  it('releases a stale running lock locally when stop is clicked', () => {
    assert.match(code, /stop\.addEventListener\('click', \(\) => \{\n[\s\S]{0,300}setRunning\(false, true\)\n\s+api\.stop\(\)/)
  })

  it('ships the notice element and its styles', () => {
    const html = source('../assets/floating.html')
    const css = source('../assets/floating.css')
    assert.match(html, /<p id="hint" role="status" hidden><\/p>/)
    assert.match(css, /body\.work-locked #history,\nbody\.work-locked #new-conversation \{\n\s+opacity: 0\.45;/)
  })

  it('puts a microphone meter on the composer edge while a command is heard', () => {
    const html = source('../assets/floating.html')
    const css = source('../assets/floating.css')
    const preload = source('../preload.cjs')
    const main = source('../src/main.ts')
    assert.match(html, /<div id="voice-meter" aria-hidden="true"><span id="voice-meter-bar"><\/span><span id="voice-meter-dot"><\/span><\/div>\n\s+<div id="prompt"/)
    assert.match(css, /#voice-meter \{\n\s+position: absolute;\n\s+z-index: 3;\n\s+top: 1px;/)
    assert.match(css, /#voice-meter\.active \{\n\s+opacity: 1;/)
    assert.match(css, /#voice-meter-bar \{\n\s+display: block;\n\s+width: 100%;/)
    assert.match(css, /background: #8ec5ff;/)
    // The composer is hidden while the agent works, but the meter inside it must stay
    // visible: transcription is still open during the turn.
    assert.match(css, /body\.running #voice-meter \{\n\s+visibility: visible;/)
    assert.match(code, /const listening = micEnabled && \(voiceMode === 'command' \|\| voiceMode === 'interject'\)/)
    assert.match(code, /const active = listening && expanded && !asking\(\)/)
    assert.match(code, /const next = mode === 'command' \|\| mode === 'interject' \? mode : 'off'/)
    assert.match(code, /if \(!pinned && !pointerInside\) scheduleCollapse\(\)/)
    assert.match(code, /api\.onVoiceMode\?\.\(\(mode\) => \{/)
    assert.match(code, /api\.onVoiceLevel\?\.\(\(level\) => \{/)
    assert.match(preload, /onVoiceMode\(callback\)/)
    assert.match(preload, /onVoiceLevel\(callback\)/)
    assert.match(main, /orb:voice-mode/)
    assert.match(main, /mode === 'interject'/)
    assert.match(main, /orb:voice-level/)
  })

  it('lights the ASR dot only while a speech segment is going to the recognizer', () => {
    const html = source('../assets/floating.html')
    const css = source('../assets/floating.css')
    const preload = source('../preload.cjs')
    const main = source('../src/main.ts')
    assert.match(html, /<div id="voice-meter" aria-hidden="true"><span id="voice-meter-bar"><\/span><span id="voice-meter-dot"><\/span><\/div>/)
    // Dim while the input is merely armed; lit only under `.speech`, which the renderer toggles.
    assert.match(css, /#voice-meter\.speech #voice-meter-dot \{\n\s+background: #8ec5ff;/)
    // The dot sits at the track's far end, opposite the ball on either side.
    assert.match(css, /body\.expand-left #voice-meter-dot \{\n\s+left: -7px;/)
    assert.match(css, /body\.expand-right #voice-meter-dot \{\n\s+right: -7px;/)
    assert.match(code, /voiceMeter\.classList\.toggle\('speech', active && voiceSpeech\)/)
    assert.match(code, /api\.onVoiceSpeech\?\.\(\(open\) => \{/)
    assert.match(code, /if \(next === 'off'\) voiceSpeech = false/)
    assert.match(preload, /onVoiceSpeech\(callback\)/)
    assert.match(preload, /orb:voice-speech/)
    assert.match(main, /orb:voice-speech/)
  })

  it('turns the voice badge into a microphone listening switch with on/muted states', () => {
    const html = source('../assets/floating.html')
    const css = source('../assets/floating.css')
    const preload = source('../preload.cjs')
    const main = source('../src/main.ts')
    const menu = source('../src/menu.ts')
    assert.match(html, /<button id="voice-toggle" type="button" aria-pressed="true"[^>]*data-mic="on">/)
    assert.match(html, /<path class="mic-slash" d="M4 4l16 16"/)
    assert.match(css, /#voice-toggle \{[\s\S]*?cursor: pointer;/)
    assert.match(css, /#voice-toggle \.mic-slash \{\n\s+display: none;\n\}/)
    assert.match(css, /#voice-toggle\.muted \.mic-slash \{\n\s+display: inline;\n\}/)
    assert.match(css, /#voice-toggle\.muted \{\n\s+color: var\(--mic-off\);\n\s+border-color: var\(--mic-off-border\);\n\s+background: var\(--white\);\n\}/)
    assert.match(css, /#voice-toggle\.active \{\n\s+color: var\(--mic-on\);\n\s+border-color: var\(--mic-on-border\);\n\s+background: var\(--white\);\n\}/)
    // The old click behaviour (pin/unpin + wake/command toggle) is gone: the badge toggles the mic only.
    assert.equal(code.includes('voiceToggle.addEventListener(\'click\', async'), false)
    assert.match(code, /voiceToggle\.addEventListener\('click', \(event\) => \{\n\s+event\.preventDefault\(\)\n\s+event\.stopPropagation\(\)\n(?:\s*\/\/[^\n]*\n)*\s+toggleMic\(\)\n\s+\}\)/)
    assert.match(code, /function toggleMic\(\) \{\n\s+const next = !micEnabled\n\s+applyMicState\(next\)\n\s+if \(typeof api\?\.send === 'function'\) api\.send\(\{ type: 'set-mic', enabled: next \}\)\n\s+\}/)
    assert.match(code, /voiceToggle\.setAttribute\('aria-pressed', String\(on\)\)/)
    assert.match(code, /voiceToggle\.classList\.toggle\('muted', !on\)/)
    assert.match(code, /const label = on \? messages\.micOn : messages\.micOff\n\s+voiceToggle\.setAttribute\('aria-label', label\)\n\s+voiceToggle\.title = label/)
    assert.match(code, /api\.onMicState\?\.\(\(enabled\) => \{\n\s+applyMicState\(enabled === true\)\n\s+\}\)/)
    assert.match(preload, /onMicState\(callback\) \{\n\s+ipcRenderer\.on\('orb:mic-state', \(_event, enabled\) => callback\(enabled === true\)\)/)
    assert.match(main, /if \(record\.type === 'mic-state'\) \{[\s\S]{0,400}win\.webContents\.send\('orb:mic-state', enabled\)/)
    assert.match(main, /ipcMain\.on\('orb:set-mic', \(event, enabled\) => \{[\s\S]{0,200}write\(\{ type: 'set-mic', enabled: next \}\)/)
    assert.match(main, /setMic: \(enabled\) => \{\n\s+chrome\.micEnabled = enabled\n\s+write\(\{ type: 'set-mic', enabled \}\)\n\s+\}/)
    assert.match(menu, /label: zh \? '麦克风收音' : 'Microphone listening'[\s\S]{0,150}checked: state\.micEnabled[\s\S]{0,80}actions\.setMic\(item\.checked\)/)
    // Reloaded page still restores pin state (and now the cached mic state too).
    assert.match(main, /win\.webContents\.on\('did-finish-load', \(\) => \{[\s\S]*?lastPinned = false[\s\S]*?write\(\{ type: 'pinned', pinned: false \}\)/)
    assert.match(main, /if \(lastMicState !== undefined\) win\.webContents\.send\('orb:mic-state', lastMicState\)/)
    assert.match(code, /syncGif\(\)\n\s+renderVoiceButton\(\)/)
  })

  it('keeps the collapsed mic badge fully inside the window in every expand direction', () => {
    const css = source('../assets/floating.css')
    const chrome = Number(css.match(/--chrome:\s*(\d+)px/)?.[1])
    const ball = Number(css.match(/--ball:\s*(\d+)px/)?.[1])
    assert.equal(chrome, 12)
    assert.equal(ball, 72)
    const windowSize = 2 * chrome + ball // collapsed window is 96x96
    const block = css.match(/#voice-toggle \{([\s\S]*?)\n\}/)?.[1] ?? ''
    const width = Number(block.match(/\bwidth:\s*(\d+)px/)?.[1])
    const height = Number(block.match(/\bheight:\s*(\d+)px/)?.[1])
    const insetRight = Number(block.match(/\bright:\s*(\d+)px/)?.[1])
    const insetBottom = Number(block.match(/\bbottom:\s*(\d+)px/)?.[1])
    assert.ok(width >= 28 && width <= 32, `badge width ${width}`)
    assert.equal(height, width)
    // Anchored by plain pixel insets from the outer window corner, not by chrome+ball arithmetic.
    assert.equal(block.includes('calc('), false)
    assert.equal(insetRight, 2)
    assert.equal(insetBottom, 2)
    const rightRule = css.match(/body\.expand-right #voice-toggle \{([\s\S]*?)\n\}/)?.[1] ?? ''
    const downRule = css.match(/body\.expand-down #voice-toggle \{([\s\S]*?)\n\}/)?.[1] ?? ''
    const insetLeft = Number(rightRule.match(/\bleft:\s*(\d+)px/)?.[1])
    const insetTop = Number(downRule.match(/\btop:\s*(\d+)px/)?.[1])
    assert.equal(insetLeft, 2)
    assert.equal(insetTop, 2)
    // Four orientations: default / expand-right / expand-down / expand-right + expand-down.
    for (const expandRight of [false, true]) {
      for (const expandDown of [false, true]) {
        const x = expandRight ? insetLeft : windowSize - insetRight - width
        const y = expandDown ? insetTop : windowSize - insetBottom - height
        const label = `expandRight=${expandRight} expandDown=${expandDown}`
        assert.ok(x >= 2, `${label}: left ${x}`)
        assert.ok(y >= 2, `${label}: top ${y}`)
        assert.ok(x + width <= windowSize - 2, `${label}: right ${x + width}`)
        assert.ok(y + height <= windowSize - 2, `${label}: bottom ${y + height}`)
        // The badge's centre sits outside the 36px-radius ball rim so it hugs the corner, not the drag centre.
        const ballCx = expandRight ? chrome + ball / 2 : windowSize - chrome - ball / 2
        const ballCy = expandDown ? chrome + ball / 2 : windowSize - chrome - ball / 2
        const centreDistance = Math.hypot(x + width / 2 - ballCx, y + height / 2 - ballCy)
        assert.ok(centreDistance > ball / 2, `${label}: badge centre ${centreDistance}`)
        assert.ok(centreDistance < ball, `${label}: badge detached from ball (${centreDistance})`)
      }
    }
  })
})
