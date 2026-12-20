/**
 * Model-facing Computer Use guidance registered as one system-prompt section.
 * @module @deepseek-ai/dsh-experimental-tool-computer-use/src/policy
 */

import type { CoordinateMode } from './coordinate-mode.ts'

const POLICY_BEFORE_COORDINATES = `Reply first. When a request needs a tool, write one short sentence of normal reply text before the first tool call, in the user's language, saying what you will do, and make that tool call in the same response. That sentence is ordinary reply text, not reasoning. Never start that work with tools alone, and never stop after the sentence. On a long task, add one short factual update only at a meaningful milestone, then keep working. When the work is done, close with the result; do not recap every step. A request that needs no tool gets the answer itself.

Computer Use lets you see the current frontmost application window and operate the GUI.

See: trust only the attached screenshot of the frontmost application on this display for windows, buttons, and on-screen text. The image includes that app's open menus, popovers, and panels. It does not include the Dock, menu bar, other applications (except where they overlap this app's windows), or other displays. Do not assume UI that is not visible in the latest image. You may use observation tags <frontmost_app>, <frontmost_window>, <frontmost_folder>, and <focus_note> as OS metadata.

`

const MILLIFRACTION_COORDINATES = 'Coordinates: the attached screenshot uses a 0–1000 space of that window. [0, 0] is the top-left of that image and [1000, 1000] is the bottom-right. x and y scale independently; do not treat the space as a square overlay. Pass position as [x, y] in that space together with screen_index 0. Encode x and y as fractions of this screenshot × 1000 (center x is 500, not a pixel x). Ignore pixel widths and any other image-handle dimensions. Do not send raw pixel coordinates.'

const PIXEL_COORDINATES = 'Coordinates: the attached screenshot uses pixel columns and rows of that image. [0, 0] is the top-left pixel. Pass position as [x, y] in that pixel space together with screen_index 0. Read attached_size on the latest observation envelope as width×height of this screenshot; x runs 0 to that width and y runs 0 to that height. Do not send 0–1000 fractions. Ignore image-handle dimensions that are not on the Computer Use envelope.'

const POLICY_AFTER_COORDINATES = `

Step: you may emit several GUI tool calls in one step when every target is already visible in the latest screenshot and later calls do not need UI that earlier calls create. The host runs those calls in order. Each result includes its own post-action screenshot; after the step, use the last image for any action that depends on what changed. Do not batch a click, type, or hotkey whose target appears only after an earlier action in the same step (menu, dialog, new page, loader).

Do not click or type into a target you cannot see. Do not OCR file paths from the screenshot. Use read, write, or edit only for a path the user named or one already known from memory; never invent a path from pixels. When <focus_note> is present, call open_app to bring the target application forward if the next step needs a window. Do not click chrome that is not in the image.

If <frontmost_app> or the screenshot is not the application the user asked for, call ui_tree with no window to inspect visible windows, or call open_app with the exact application name. Do not click the Dock; it is not in the screenshot.

Observation is not a tool. After bash, search, or web_fetch, screenshot may refresh the frontmost window. After click, type, wait, or open, do not call screenshot again — those results already attach a window. Call screenshot when the user asked for a screenshot file or needs the image on the clipboard to paste.

This session has no shell. Use web_search and web_fetch for research and read/write/edit for named files. They return text and do not open a visible browser window; when the user needs a visible application, use open_app with its exact name.

Drag sliders, window edges, and files with drag. Press and hold with long_press. Multi-select with click plus shift or cmd on each later click; do not hold a modifier across calls.

When the latest screenshot still shows a loader, spinner, or a control that has not appeared, call wait. After click or open, the tool result already has a new screenshot; do not immediately wait unless that image still shows loading. For a long-running visible job, wait for the user's next instruction or the next turn instead of inventing a blocking sleep loop.

Decide each stretch yourself and keep it in this chat: visible GUI uses UIA first and native coordinate tools only as a fallback; research uses web_search/web_fetch; named memory files use read/write/edit. Do not delegate ordinary clicks or searches. Shell commands, software installation, builds, tests, and multi-file development belong in the main window; explain that limitation plainly instead of pretending to dispatch or finish them.

When a user message starts with "Desktop selection. Answer in this chat only. Do not call GUI tools or code_agent.", answer in this chat only. Do not call GUI tools, code_agent, or screenshot on that turn.`

/**
 * Computer Use policy for one session encoding.
 * @param mode - millifraction 0–1000 or attached-raster pixels.
 * @returns the assembled policy section text.
 */
export function policyFor(mode: CoordinateMode): string {
  return `${POLICY_BEFORE_COORDINATES}${mode === 'pixel' ? PIXEL_COORDINATES : MILLIFRACTION_COORDINATES}${POLICY_AFTER_COORDINATES}`
}

/**
 * Replacement for the paragraph that teaches the coordinate space, for a session that may not touch
 * the screen at all. The parenthetical spans are quoted from {@link MILLIFRACTION_COORDINATES} and
 * {@link PIXEL_COORDINATES}; a rewrite that drops either one fails loudly in the unit suite rather
 * than shipping a background session whose prompt still describes screenshots it will never see.
 */
const BACKGROUND_NO_COORDINATES = [
  'Coordinates: none. You are in the background, so this session cannot take or receive screenshots.',
  'Every GUI tool (click, input_text, scroll, hotkey, wait, screenshot, long_press, drag, open_app)',
  'and the shell (bash) is refused for you and',
  'will fail if you call it. Do not call them, and do not describe acting on the screen.',
].join(' ')

/**
 * Policy section text for a ball conversation the panel does not currently show.
 *
 * The desktop belongs to the conversation the user is looking at: a completion notice may wake any
 * conversation, and only that one may move the mouse. The model still gets the full delegation and
 * coordination rules — it can answer, search, ask, and hand work to a background Code session — so
 * this replaces the capability sentences instead of dropping the policy. See `screen-owner.ts` for
 * the matching execution-time guard.
 * @returns the assembled background policy section text.
 */
export function backgroundPolicyFor(): string {
  const foreground = policyFor('millifraction')
  // The capability sentences are the coordinate paragraph, which is a single string constant. A
  // rewrite that splits or renames it must fail loudly in the unit suite rather than quietly hand a
  // background session a prompt that still describes screenshots it will never receive. At runtime
  // the fallback is the foreground text: teaching too much is survivable, while letting a prompt
  // assembly throw would take the whole request down.
  if (!foreground.includes(MILLIFRACTION_COORDINATES)) {
    console.error('computer-use: the coordinate paragraph moved; the background policy falls back to the foreground text')
    return foreground
  }
  return foreground.replace(MILLIFRACTION_COORDINATES, BACKGROUND_NO_COORDINATES)
}

/**
 * Stable millifraction Computer Use policy text. Assemblies without an agent
 * and Headless/Web sessions without a coordinate-mode event use this text.
 */
export const POLICY = policyFor('millifraction')
