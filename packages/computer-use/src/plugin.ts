/**
 * Register Computer Use tools, policy, and first-frame screenshot attachment.
 * @module @deepseek-ai/dsh-experimental-tool-computer-use/src/plugin
 */

import { stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type { PreStepDecision } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, ContextFormed } from '@deepseek-ai/dsh-llm'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'computer-use': { kind: 'computer-use' } & ContextFormed
  }
}
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { GenericCallView, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { Session } from '@deepseek-ai/dsh-session'
import type { CapturedScreen, ClickButton, DesktopBackend, DesktopForeground, ScreenInfo } from './backend.ts'
import type { ResolvedComputerUseConfig } from './config.ts'
import {
  boundsStillMatch,
  coordinateModeOf,
  coordinateOutcome,
  coordinatesRemain,
  firstFrameNotice,
  installCoordinateMode,
  lastAttachedRaster,
  lastObservedBounds,
  lastObservedWindow,
  registerModeTool,
  rememberObservation,
  type CoordinateOutcome,
} from './coordinate-mode.ts'
import {
  assertAllowedHotkey,
  modelPositionToHid,
  requireClickModifiers,
  requireNormalizedPosition,
  requirePixelPosition,
} from './coordinates.ts'
import {
  requireBrowserUrl,
  requireLongPressDuration,
  resolveFinderOpen,
} from './open.ts'
import {
  compactForeground,
  formatForegroundEnvelope,
  observationContent,
  observeDesktop,
  requireScreen,
  type ObservedScreen,
} from './observe.ts'
import { isUsableObservationRaster } from './raster.ts'
import { policyFor, backgroundPolicyFor } from './policy.ts'
import { assertImageCapableRoute, routeAcceptsImages } from './route.ts'
import { withScreenLock } from './gui-lock.ts'
import { registerGlobalSecureRegionsHook } from './capture-privacy.ts'
import { BALL_PRESET, presetOf, screenOwnerId } from './screen-owner.ts'
import { isDesktopSelectionTurn } from './selection-turn.ts'
import { pairScreenshotFiles, writeDesktopScreenshots } from './screenshot.ts'
import { delay } from './wait.ts'
import { LONG_WAIT_SECONDS, WAIT_SECONDS, requireLongWaitSeconds } from './wait-args.ts'
import { registerUiaTools } from './uia-tools.ts'
import { installHistoryImageFolding } from './history-images.ts'
import { installToolAllowlist, isRestrictedOrbPreset } from './tool-allowlist.ts'
import { parseBatchSteps, parseBatchLoop, type BatchStep } from './batch-actions.ts'
import { createSampleSource, executeBatchLoop, runWaitUntilStep } from './act-loop.ts'

import type {} from './overlay-guard.ts'
import type {} from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-tools'

/** Cordis plugin name used as the first-frame notice producer id. */
export const PLUGIN_NAME = 'tool-computer-use'

/** Prompt section sort order: after PTY guidance, before web search. */
export const POLICY_SECTION_ORDER = 1750

/**
 * The ball's conversation style sits after the Computer Use policy: it may change the
 * register, but it must not outrank the tool guidance it is layered on.
 */
export const CHAT_STYLE_SECTION_ORDER = 1760

const SCREEN_IMAGE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: true,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: {
      type: 'string',
      enum: ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
      required: true,
    },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    name: { type: 'string' },
    originalDimensions: {
      type: 'object',
      additionalProperties: false,
      properties: {
        width: { type: 'integer', required: true },
        height: { type: 'integer', required: true },
      },
    },
  },
} as const

const SCREEN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    screenIndex: { type: 'integer', required: true },
    logicalWidth: { type: 'number', required: true },
    logicalHeight: { type: 'number', required: true },
    scale: { type: 'number', required: true },
    // The observed window rides along so the next hotkey can hand keyboard focus back to it.
    windowId: { type: 'integer' },
    transientWindowIds: { type: 'array', items: { type: 'integer' } },
    appName: { type: 'string' },
    image: SCREEN_IMAGE_SCHEMA,
  },
} as const

const SCREENS_FIELD = {
  type: 'array',
  required: true,
  items: SCREEN_SCHEMA,
} as const

const FOREGROUND_FIELD = {
  type: 'object',
  additionalProperties: false,
  required: true,
  properties: {
    appName: { type: 'string', required: true },
    windowTitle: { type: 'string' },
    finderFolder: { type: 'string' },
    focusNote: { type: 'string' },
  },
} as const

const COORDINATE_FIELDS = {
  coordinateMode: {
    type: 'string',
    required: true,
    enum: ['millifraction', 'pixel'],
  },
  attachedWidth: { type: 'integer' },
  attachedHeight: { type: 'integer' },
  viewportChanged: { type: 'boolean' },
} as const

function genericExecute(title: string, rawInput: unknown): GenericCallView {
  return { card: 'generic', title, kind: 'execute', rawInput }
}

function resultBlocks(
  intro: string,
  screens: readonly ObservedScreen[],
  foreground: DesktopForeground,
  outcome: CoordinateOutcome,
): ContentBlock[] {
  return [{ type: 'text', text: intro }, ...observationContent(screens, foreground, outcome.coordinateMode)]
}

function sessionOf(exec: ToolExecution): Session | undefined {
  return exec.agent?.session
}

function validatedPosition(exec: ToolExecution, position: readonly number[]): [number, number] {
  const session = sessionOf(exec)
  const mode = coordinateModeOf(session)
  if (mode === 'millifraction') return requireNormalizedPosition(position)
  const attached = lastAttachedRaster(session)
  if (attached === undefined) {
    throw new Error('computer-use: pixel coordinates require an attached screenshot raster')
  }
  return requirePixelPosition(position, attached)
}

function hidPosition(exec: ToolExecution, position: readonly number[]): [number, number] {
  const session = sessionOf(exec)
  const mode = coordinateModeOf(session)
  return modelPositionToHid(position, mode, mode === 'pixel' ? lastAttachedRaster(session) : undefined)
}

function stripScreenBounds(screens: readonly ObservedScreen[]): ObservedScreen[] {
  return screens.map(({ bounds: _bounds, ...rest }) => rest)
}

function observedFields(
  session: Session | undefined,
  observation: { screens: ObservedScreen[]; foreground: DesktopForeground },
): {
  screens: ObservedScreen[]
  foreground: DesktopForeground
} & CoordinateOutcome {
  return {
    screens: stripScreenBounds(observation.screens),
    foreground: observation.foreground,
    ...coordinateOutcome(session, observation.screens),
  }
}

function viewportChangedText(outcome: CoordinateOutcome): string {
  return `VIEWPORT_CHANGED: the frontmost window moved, resized, or changed after the last screenshot, `
    + `so this action was not sent. Use the fresh screenshot below and try again. ${coordinatesRemain(outcome)}`
}

async function recapture(
  ctx: Context,
  backend: DesktopBackend,
  exec: ToolExecution,
  settleMs = 0,
): Promise<{
  screens: ObservedScreen[]
  foreground: DesktopForeground
  captures: CapturedScreen[]
}> {
  const session = sessionOf(exec)
  const mode = coordinateModeOf(session)
  const observation = await observeDesktop(ctx, backend, exec.signal, {
    settleMs,
    coordinateMode: mode,
  })
  rememberObservation(session, observation.screens)
  return {
    screens: [...observation.screens],
    foreground: compactForeground(observation.foreground),
    captures: [...observation.captures],
  }
}

/**
 * Hold the cross-session screen lock and overlay click-through across one HID or activate call and
 * its recapture. Contention from another Computer Use session fails fast before any cloak IPC.
 * @param backend - desktop backend; Desktop wrap maps this to overlay-guard `withInput`.
 * @param exec - tool execution; its agent id owns the lock and its signal cancels the action.
 * @param run - HID plus recapture.
 * @returns the value `run` resolves to.
 */
function guiTurn<T>(
  backend: DesktopBackend,
  exec: ToolExecution,
  run: () => Promise<T>,
): Promise<T> {
  return withScreenLock(exec.agent?.id, () => backend.withGuiTurn(run, exec.signal))
}

function screenshotIntro(paths: readonly string[], outcome: CoordinateOutcome): string {
  return `Saved screenshot to ${paths[0]} and copied it to the clipboard. The image is ready to paste. ${coordinatesRemain(outcome)}`
}

function clickResultText(value: {
  readonly screenIndex: number
  readonly position: readonly number[]
  readonly button: string
  readonly count: number
  readonly modifiers?: readonly string[]
} & CoordinateOutcome): string {
  const mods = value.modifiers === undefined
    ? ''
    : `, modifiers ${value.modifiers.join(', ')}`
  return `Clicked screen ${String(value.screenIndex)} at [${value.position.join(', ')}] (${value.button}, count ${String(value.count)}${mods}). ${coordinatesRemain(value)}`
}

function foregroundIdentity(foreground: DesktopForeground): string {
  return [foreground.appName, foreground.windowTitle ?? '', foreground.finderFolder ?? ''].join('\u0000')
}

function describeForeground(foreground: DesktopForeground | undefined): string {
  if (foreground === undefined) return 'unknown'
  const title = foreground.windowTitle === undefined || foreground.windowTitle === '' ? '' : ` — ${foreground.windowTitle}`
  return `${foreground.appName}${title}`
}

/**
 * Execute one already-validated batch sub-step against the desktop backend. Mirrors the exact
 * input mapping of the matching single-step tool (same coordinate conversion via hidPosition).
 */
async function runBatchStep(
  backend: DesktopBackend,
  exec: ToolExecution,
  screens: readonly ScreenInfo[],
  step: BatchStep,
): Promise<string> {
  switch (step.action) {
    case 'click': {
      const screen = requireScreen(screens, step.screenIndex!)
      const position = validatedPosition(exec, step.position!)
      const button: ClickButton = step.button ?? 'left'
      const count: 1 | 2 = step.count ?? 1
      const modifiers = requireClickModifiers(step.modifiers)
      await backend.click({
        screen,
        position: hidPosition(exec, position),
        button,
        count,
        ...modifiers === undefined ? {} : { modifiers },
      }, exec.signal)
      return `click [${position.join(', ')}] (${button}${count === 2 ? ' ×2' : ''})`
    }
    case 'input_text': {
      const screen = requireScreen(screens, step.screenIndex!)
      const position = validatedPosition(exec, step.position!)
      await backend.typeText({
        screen,
        position: hidPosition(exec, position),
        text: step.text ?? '',
        replace: step.replace ?? false,
        submit: step.submit ?? false,
      }, exec.signal)
      return `input_text [${position.join(', ')}] (${String((step.text ?? '').length)} chars)`
    }
    case 'hotkey': {
      const observed = lastObservedWindow(sessionOf(exec))
      await backend.hotkey({
        keys: step.keys ?? [],
        ...observed === undefined ? {} : observed,
      }, exec.signal)
      return `hotkey [${(step.keys ?? []).join(', ')}]`
    }
    case 'scroll': {
      const screen = requireScreen(screens, step.screenIndex!)
      const position = validatedPosition(exec, step.position!)
      await backend.scroll({
        screen,
        position: hidPosition(exec, position),
        direction: step.direction ?? 'down',
        scrollLevel: step.scrollLevel ?? 1,
      }, exec.signal)
      return `scroll ${step.direction ?? 'down'} [${position.join(', ')}] (level ${String(step.scrollLevel ?? 1)})`
    }
    case 'drag': {
      const startScreen = requireScreen(screens, step.startScreenIndex!)
      const endScreen = requireScreen(screens, step.endScreenIndex!)
      const startPosition = validatedPosition(exec, step.startPosition!)
      const endPosition = validatedPosition(exec, step.endPosition!)
      await backend.drag({
        startScreen,
        startPosition: hidPosition(exec, startPosition),
        endScreen,
        endPosition: hidPosition(exec, endPosition),
      }, exec.signal)
      return `drag [${startPosition.join(', ')}] → [${endPosition.join(', ')}]`
    }
    case 'wait': {
      const seconds = step.waitSeconds ?? 1
      await delay(seconds * 1000, exec.signal)
      return `wait ${String(seconds)}s`
    }
    case 'wait_until': {
      const { sample } = createSampleSource(backend)
      return runWaitUntilStep(step, sample, exec.signal)
    }
  }
}

/**
 * Register the exclusive GUI tools, the policy section, and first-frame screenshot attachment.
 * @param ctx - registration scope; requires `tools`, `systemPrompt`, and `attachments`.
 * @param backend - desktop capture and input.
 * @param config - resolved tunables.
 */
/** Tool-visible rejection when the real-time reflex engine currently owns physical mouse/keyboard. */
export const REFLEX_MOUSE_BUSY_MESSAGE = '实时反射手正在控制鼠标键盘，请先停止实时操作任务'

function assertReflexNotDrivingMouse(): void {
  if ((globalThis as { __dshOrbReflexMouseActive?: boolean }).__dshOrbReflexMouseActive === true) {
    throw new Error(REFLEX_MOUSE_BUSY_MESSAGE)
  }
}

export function applyComputerUse(
  ctx: Context,
  backend: DesktopBackend,
  config: ResolvedComputerUseConfig,
): void {
  registerGlobalSecureRegionsHook()
  installCoordinateMode(ctx)
  ctx.systemPrompt.section({
    name: 'tool:computer-use',
    order: POLICY_SECTION_ORDER,
    text: (context) => {
      // Ownership is read per assembly, so a conversation that becomes — or stops being — the one
      // the ball shows gets the matching capability text on its very next request. Two doors stay
      // open: an absent owner is the unrestricted case (web, CLI, ball switched off), and a session
      // that is not a ball conversation keeps the full policy whatever the owner is.
      const agent = context.agent
      const owner = screenOwnerId()
      if (agent !== undefined && owner !== undefined && owner !== agent.id && presetOf(agent) === BALL_PRESET) {
        return backgroundPolicyFor()
      }
      return policyFor(coordinateModeOf(agent?.session))
    },
  })
  // The ball's conversation style, appended after the policy so it reads as the last word on
  // register without removing any capability. An empty string is dropped at render, which is
  // exactly what the switch being off has to mean.
  ctx.systemPrompt.section({
    name: 'orb:chat-style',
    order: CHAT_STYLE_SECTION_ORDER,
    text: () => {
      try {
        return ctx.get('orbChatStyle')?.prompt() ?? ''
      } catch {
        return ''
      }
    },
  })
  // DSH 0.3.0 declares `PromptPresentation` without `tools` — tool declarations are
  // owned by their providers and reach the model through `PromptAssembly` — so the
  // old `system-prompt/assemble` rewrite could never fire. Pixel copy is applied on
  // the five position-bearing tools at registration time by `registerModeTool`.
  ctx.on('session/event', (_session, event) => {
    if (event.type !== 'turn/end') return
    const guard = ctx.get('computerUseOverlayGuard')
    if (guard === undefined) return
    void guard.setObservationFrame(null).catch(() => {
      // Host IPC already gone or observation-frame ack timed out; hide is best-effort after turn/end.
    })
  })

  ctx.tools.register(registerModeTool(ctx, defineTool({
    name: 'click',
    description:
      'Click at a 0–1000 position on the attached frontmost-window screenshot, then return the post-action screenshot. '
      + 'Use left (default) or right button; count 2 is a double-click. '
      + 'Optional modifiers (shift, cmd, option, control) are held only for this click.',
    parameters: {
      screen_index: { type: 'integer', required: true, description: '0 for the attached frontmost-window screenshot.' },
      position: {
        type: 'array',
        required: true,
        items: { type: 'number' },
        description: '[x, y] as a 0–1000 fraction of that screenshot, not pixels.',
      },
      button: {
        type: 'string',
        enum: ['left', 'right'],
        default: 'left',
        description: 'Mouse button. Default: left.',
      },
      count: {
        type: 'integer',
        enum: [1, 2],
        default: 1,
        description: '1 for a single click, 2 for a double-click. Default: 1.',
      },
      modifiers: {
        type: 'array',
        items: { type: 'string' },
        description:
          'Modifier keys held only for this click, for example ["shift"] or ["cmd"]. Omit for a plain click.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          screenIndex: { type: 'integer', required: true },
          position: { type: 'array', required: true, items: { type: 'number' } },
          button: { type: 'string', required: true, enum: ['left', 'right'] },
          count: { type: 'integer', required: true },
          modifiers: { type: 'array', items: { type: 'string' } },
          ...COORDINATE_FIELDS,
          screens: SCREENS_FIELD,
          foreground: FOREGROUND_FIELD,
        },
      },
      render: (_args, value) => resultBlocks(
        value.viewportChanged === true ? viewportChangedText(value) : clickResultText(value),
        value.screens,
        value.foreground,
        value,
      ),
    },
    isConcurrencySafe: () => false,
    presentCall: args => genericExecute('Click', {
      screen_index: args.screen_index,
      position: args.position,
      ...args.modifiers !== undefined && args.modifiers.length > 0 ? { modifiers: args.modifiers } : {},
    }),
    async execute(args, exec) {
      assertReflexNotDrivingMouse()
      await assertImageCapableRoute(ctx, exec)
      const position = validatedPosition(exec, args.position)
      const button: ClickButton = args.button === 'right' ? 'right' : 'left'
      const count: 1 | 2 = args.count === 2 ? 2 : 1
      const modifiers = requireClickModifiers(args.modifiers)
      return guiTurn(backend, exec, async () => {
        const screens = await backend.listScreens(exec.signal)
        const screen = requireScreen(screens, args.screen_index)
        const session = sessionOf(exec)
        const previousBounds = lastObservedBounds(session)
        if (!boundsStillMatch(previousBounds, screen.bounds)) {
          const observation = await recapture(ctx, backend, exec)
          return {
            screenIndex: args.screen_index,
            position,
            button,
            count,
            ...modifiers === undefined ? {} : { modifiers },
            viewportChanged: true,
            ...observedFields(session, observation),
          }
        }
        await backend.click({
          screen,
          position: hidPosition(exec, position),
          button,
          count,
          ...modifiers === undefined ? {} : { modifiers },
        }, exec.signal)
        const observation = await recapture(ctx, backend, exec, config.postActionWaitMs)
        return {
          screenIndex: args.screen_index,
          position,
          button,
          count,
          ...modifiers === undefined ? {} : { modifiers },
          ...observedFields(session, observation),
        }
      })
    },
  })))

  ctx.tools.register(registerModeTool(ctx, defineTool({
    name: 'input_text',
    description:
      'Click to focus a 0–1000 position on the attached frontmost-window screenshot, type text, optionally replace existing content and press Enter, then return the post-action screenshot.',
    parameters: {
      screen_index: { type: 'integer', required: true, description: '0 for the attached frontmost-window screenshot.' },
      position: {
        type: 'array',
        required: true,
        items: { type: 'number' },
        description: '[x, y] as a 0–1000 fraction of that screenshot, not pixels; the click focuses the field.',
      },
      text: { type: 'string', required: true, description: 'Characters to type after the focus click.' },
      replace: {
        type: 'boolean',
        default: false,
        description: 'When true, select all in the focused field before typing. Default: false.',
      },
      submit: {
        type: 'boolean',
        default: false,
        description: 'When true, press Enter after typing. Default: false.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          screenIndex: { type: 'integer', required: true },
          position: { type: 'array', required: true, items: { type: 'number' } },
          text: { type: 'string', required: true },
          replace: { type: 'boolean', required: true },
          submit: { type: 'boolean', required: true },
          ...COORDINATE_FIELDS,
          screens: SCREENS_FIELD,
          foreground: FOREGROUND_FIELD,
        },
      },
      render: (_args, value) => resultBlocks(
        value.viewportChanged === true
          ? viewportChangedText(value)
          : `Typed on screen ${String(value.screenIndex)} at [${value.position.join(', ')}] (replace=${String(value.replace)}, submit=${String(value.submit)}). ${coordinatesRemain(value)}`,
        value.screens,
        value.foreground,
        value,
      ),
    },
    isConcurrencySafe: () => false,
    presentCall: args => genericExecute('Type text', { screen_index: args.screen_index, text: args.text }),
    async execute(args, exec) {
      assertReflexNotDrivingMouse()
      await assertImageCapableRoute(ctx, exec)
      const position = validatedPosition(exec, args.position)
      const replace = args.replace ?? false
      const submit = args.submit ?? false
      return guiTurn(backend, exec, async () => {
        const screens = await backend.listScreens(exec.signal)
        const screen = requireScreen(screens, args.screen_index)
        const session = sessionOf(exec)
        if (!boundsStillMatch(lastObservedBounds(session), screen.bounds)) {
          const observation = await recapture(ctx, backend, exec)
          return {
            screenIndex: args.screen_index,
            position,
            text: args.text,
            replace,
            submit,
            viewportChanged: true,
            ...observedFields(session, observation),
          }
        }
        await backend.typeText({
          screen,
          position: hidPosition(exec, position),
          text: args.text,
          replace,
          submit,
        }, exec.signal)
        const observation = await recapture(ctx, backend, exec, config.postActionWaitMs)
        return {
          screenIndex: args.screen_index,
          position,
          text: args.text,
          replace,
          submit,
          ...observedFields(session, observation),
        }
      })
    },
  })))

  ctx.tools.register(registerModeTool(ctx, defineTool({
    name: 'scroll',
    description:
      'Scroll up or down at a 0–1000 position on the attached frontmost-window screenshot, then return the post-action screenshot. scroll_level is 1–10.',
    parameters: {
      screen_index: { type: 'integer', required: true, description: '0 for the attached frontmost-window screenshot.' },
      position: {
        type: 'array',
        required: true,
        items: { type: 'number' },
        description: '[x, y] as a 0–1000 fraction of that screenshot, not pixels.',
      },
      direction: {
        type: 'string',
        required: true,
        enum: ['up', 'down'],
        description: 'Scroll direction.',
      },
      scroll_level: {
        type: 'integer',
        required: true,
        description: 'Scroll magnitude from 1 (smallest) to 10 (largest).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          screenIndex: { type: 'integer', required: true },
          position: { type: 'array', required: true, items: { type: 'number' } },
          direction: { type: 'string', required: true, enum: ['up', 'down'] },
          scrollLevel: { type: 'integer', required: true },
          ...COORDINATE_FIELDS,
          screens: SCREENS_FIELD,
          foreground: FOREGROUND_FIELD,
        },
      },
      render: (_args, value) => resultBlocks(
        value.viewportChanged === true
          ? viewportChangedText(value)
          : `Scrolled ${value.direction} on screen ${String(value.screenIndex)} at [${value.position.join(', ')}] (level ${String(value.scrollLevel)}). ${coordinatesRemain(value)}`,
        value.screens,
        value.foreground,
        value,
      ),
    },
    isConcurrencySafe: () => false,
    presentCall: args => genericExecute('Scroll', {
      screen_index: args.screen_index,
      direction: args.direction,
      scroll_level: args.scroll_level,
    }),
    async execute(args, exec) {
      assertReflexNotDrivingMouse()
      await assertImageCapableRoute(ctx, exec)
      const position = validatedPosition(exec, args.position)
      if (!Number.isInteger(args.scroll_level) || args.scroll_level < 1 || args.scroll_level > 10) {
        throw new Error('scroll_level must be an integer from 1 to 10')
      }
      return guiTurn(backend, exec, async () => {
        const screens = await backend.listScreens(exec.signal)
        const screen = requireScreen(screens, args.screen_index)
        const session = sessionOf(exec)
        if (!boundsStillMatch(lastObservedBounds(session), screen.bounds)) {
          const observation = await recapture(ctx, backend, exec)
          return {
            screenIndex: args.screen_index,
            position,
            direction: args.direction,
            scrollLevel: args.scroll_level,
            viewportChanged: true,
            ...observedFields(session, observation),
          }
        }
        await backend.scroll({
          screen,
          position: hidPosition(exec, position),
          direction: args.direction,
          scrollLevel: args.scroll_level,
        }, exec.signal)
        const observation = await recapture(ctx, backend, exec, config.postActionWaitMs)
        return {
          screenIndex: args.screen_index,
          position,
          direction: args.direction,
          scrollLevel: args.scroll_level,
          ...observedFields(session, observation),
        }
      })
    },
  })))

  ctx.tools.register(defineTool({
    name: 'hotkey',
    description:
      'Press a key combination on the desktop, then return the post-action screenshot. '
      + 'System screenshot shortcuts (Cmd/Win+Shift+3/4/5) are rejected.',
    parameters: {
      keys: {
        type: 'array',
        required: true,
        items: { type: 'string' },
        description: 'Key names in order, for example ["cmd", "c"].',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          keys: { type: 'array', required: true, items: { type: 'string' } },
          ...COORDINATE_FIELDS,
          screens: SCREENS_FIELD,
          foreground: FOREGROUND_FIELD,
        },
      },
      render: (_args, value) => resultBlocks(
        `Pressed hotkey [${value.keys.join(', ')}]. ${coordinatesRemain(value)}`,
        value.screens,
        value.foreground,
        value,
      ),
    },
    isConcurrencySafe: () => false,
    presentCall: args => genericExecute('Hotkey', args.keys),
    async execute(args, exec) {
      assertReflexNotDrivingMouse()
      await assertImageCapableRoute(ctx, exec)
      if (args.keys.length === 0) throw new Error('keys must contain at least one key')
      assertAllowedHotkey(args.keys)
      return guiTurn(backend, exec, async () => {
        // The keys go to the window this session last observed, not to whatever capture ran
        // most recently (which may belong to another session).
        const observed = lastObservedWindow(sessionOf(exec))
        await backend.hotkey({
          keys: args.keys,
          ...observed === undefined ? {} : observed,
        }, exec.signal)
        const observation = await recapture(ctx, backend, exec, config.postActionWaitMs)
        return {
          keys: args.keys,
          ...observedFields(sessionOf(exec), observation),
        }
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'wait',
    description:
      'Pause 1 second, then return a fresh frontmost-window screenshot without moving the pointer. '
      + 'Use for page refresh, a loader, or a control that has not appeared yet. '
      + 'Do not use for code_agent.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          waitSeconds: { type: 'number', required: true },
          ...COORDINATE_FIELDS,
          screens: SCREENS_FIELD,
          foreground: FOREGROUND_FIELD,
        },
      },
      render: (_args, value) => resultBlocks(
        `Waited ${String(value.waitSeconds)}s. ${coordinatesRemain(value)}`,
        value.screens,
        value.foreground,
        value,
      ),
    },
    isConcurrencySafe: () => false,
    presentCall: () => genericExecute('Wait', WAIT_SECONDS),
    async execute(_args, exec) {
      await assertImageCapableRoute(ctx, exec)
      await delay(WAIT_SECONDS * 1000, exec.signal)
      const observation = await recapture(ctx, backend, exec)
      return {
        waitSeconds: WAIT_SECONDS,
        ...observedFields(sessionOf(exec), observation),
      }
    },
  }))

  if (config.legacyTools === true) ctx.tools.register(defineTool({
    name: 'long_wait',
    description:
      'Pause 10, 30, 60, or 120 seconds, then return a fresh frontmost-window screenshot without moving the pointer. '
      + 'Only for a visible long job such as a download, installer, export, or on-screen generation. '
      + 'Pick the smallest wait_seconds that covers remaining progress; 120 only when the screenshot already shows a minutes-long job. '
      + 'Ordinary loading uses wait. Do not use for code_agent.',
    parameters: {
      wait_seconds: {
        type: 'integer',
        required: true,
        enum: [...LONG_WAIT_SECONDS],
        description: 'Seconds to pause. Must be 10, 30, 60, or 120.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          waitSeconds: { type: 'number', required: true },
          ...COORDINATE_FIELDS,
          screens: SCREENS_FIELD,
          foreground: FOREGROUND_FIELD,
        },
      },
      render: (_args, value) => resultBlocks(
        `Waited ${String(value.waitSeconds)}s. ${coordinatesRemain(value)}`,
        value.screens,
        value.foreground,
        value,
      ),
    },
    isConcurrencySafe: () => false,
    presentCall: args => genericExecute('Long wait', args.wait_seconds),
    async execute(args, exec) {
      await assertImageCapableRoute(ctx, exec)
      const waitSeconds = requireLongWaitSeconds(args.wait_seconds)
      await delay(waitSeconds * 1000, exec.signal)
      const observation = await recapture(ctx, backend, exec)
      return {
        waitSeconds,
        ...observedFields(sessionOf(exec), observation),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'screenshot',
    description:
      'Save the current frontmost-window screenshot to the user Desktop and copy it to the clipboard. '
      + 'Returns the saved file path. After bash, search, or web_fetch, call this to refresh the frontmost window. '
      + 'After click, type, wait, or open, do not call it again — those results already attach a window. '
      + 'Use when the user asked for a screenshot file or needs the image on the clipboard to paste.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          paths: { type: 'array', required: true, items: { type: 'string' } },
          clipboard: { type: 'boolean', required: true },
          ...COORDINATE_FIELDS,
          screens: SCREENS_FIELD,
          foreground: FOREGROUND_FIELD,
        },
      },
      render: (_args, value) => resultBlocks(
        screenshotIntro(value.paths, value),
        value.screens,
        value.foreground,
        value,
      ),
    },
    isConcurrencySafe: () => false,
    presentCall: () => genericExecute('Screenshot', {}),
    async execute(_args, exec) {
      await assertImageCapableRoute(ctx, exec)
      const session = sessionOf(exec)
      const observation = await observeDesktop(ctx, backend, exec.signal, {
        coordinateMode: coordinateModeOf(session),
        persistCapture: captured => isUsableObservationRaster(captured.data),
      })
      const foreground = compactForeground(observation.foreground)
      if (observation.screens.length === 0) {
        if (observation.captures.length > 0) {
          throw new Error(
            `computer-use: screenshot capture was unusable. Retry screenshot, wait, or open_app.\n${formatForegroundEnvelope(foreground)}`,
          )
        }
        throw new Error('computer-use: screenshot produced no files')
      }
      rememberObservation(session, observation.screens)
      const files = pairScreenshotFiles(observation.captures, observation.screens)
      const paths = await writeDesktopScreenshots(files, { home: homedir() })
      const first = files[0]
      const firstPath = paths[0]
      if (first === undefined || firstPath === undefined) {
        throw new Error('computer-use: screenshot produced no files')
      }
      // The clipboard write holds the screen lock: another session's paste (Ctrl+V plus its
      // restore) could otherwise land between this write and the user's paste. The
      // observation and the file write stay outside the lock — they touch no shared state.
      await withScreenLock(exec.agent?.id, () => backend.copyImageToClipboard(
        { path: firstPath, mediaType: first.mediaType },
        exec.signal,
      ))
      return {
        paths: [...paths],
        clipboard: true,
        ...observedFields(session, { screens: [...observation.screens], foreground }),
      }
    },
  }))

  ctx.tools.register(registerModeTool(ctx, defineTool({
    name: 'long_press',
    description:
      'Press and hold the left button at a 0–1000 position on the attached frontmost-window screenshot, then return the post-action screenshot. '
      + 'duration_seconds defaults to 3 and must be 1–10.',
    parameters: {
      screen_index: { type: 'integer', required: true, description: '0 for the attached frontmost-window screenshot.' },
      position: {
        type: 'array',
        required: true,
        items: { type: 'number' },
        description: '[x, y] as a 0–1000 fraction of that screenshot, not pixels.',
      },
      duration_seconds: {
        type: 'number',
        default: 3,
        description: 'Hold duration in seconds. Default: 3. Must be 1–10.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          screenIndex: { type: 'integer', required: true },
          position: { type: 'array', required: true, items: { type: 'number' } },
          durationSeconds: { type: 'number', required: true },
          ...COORDINATE_FIELDS,
          screens: SCREENS_FIELD,
          foreground: FOREGROUND_FIELD,
        },
      },
      render: (_args, value) => resultBlocks(
        value.viewportChanged === true
          ? viewportChangedText(value)
          : `Long-pressed screen ${String(value.screenIndex)} at [${value.position.join(', ')}] for ${String(value.durationSeconds)}s. ${coordinatesRemain(value)}`,
        value.screens,
        value.foreground,
        value,
      ),
    },
    isConcurrencySafe: () => false,
    presentCall: args => genericExecute('Long press', {
      screen_index: args.screen_index,
      position: args.position,
      duration_seconds: args.duration_seconds ?? 3,
    }),
    async execute(args, exec) {
      assertReflexNotDrivingMouse()
      await assertImageCapableRoute(ctx, exec)
      const position = validatedPosition(exec, args.position)
      const durationSeconds = requireLongPressDuration(args.duration_seconds)
      return guiTurn(backend, exec, async () => {
        const screens = await backend.listScreens(exec.signal)
        const screen = requireScreen(screens, args.screen_index)
        const session = sessionOf(exec)
        if (!boundsStillMatch(lastObservedBounds(session), screen.bounds)) {
          const observation = await recapture(ctx, backend, exec)
          return {
            screenIndex: args.screen_index,
            position,
            durationSeconds,
            viewportChanged: true,
            ...observedFields(session, observation),
          }
        }
        await backend.longPress({
          screen,
          position: hidPosition(exec, position),
          durationSeconds,
        }, exec.signal)
        const observation = await recapture(ctx, backend, exec, config.postActionWaitMs)
        return {
          screenIndex: args.screen_index,
          position,
          durationSeconds,
          ...observedFields(session, observation),
        }
      })
    },
  })))

  ctx.tools.register(registerModeTool(ctx, defineTool({
    name: 'drag',
    description:
      'Drag from a start 0–1000 position to an end 0–1000 position on the attached frontmost-window screenshot, then return the post-action screenshot.',
    parameters: {
      start_screen_index: {
        type: 'integer',
        required: true,
        description: '0 for the attached frontmost-window screenshot.',
      },
      start_position: {
        type: 'array',
        required: true,
        items: { type: 'number' },
        description: '[x, y] start as a 0–1000 fraction of that screenshot, not pixels.',
      },
      end_screen_index: {
        type: 'integer',
        required: true,
        description: '0 for the attached frontmost-window screenshot.',
      },
      end_position: {
        type: 'array',
        required: true,
        items: { type: 'number' },
        description: '[x, y] end as a 0–1000 fraction of that screenshot, not pixels.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          startScreenIndex: { type: 'integer', required: true },
          startPosition: { type: 'array', required: true, items: { type: 'number' } },
          endScreenIndex: { type: 'integer', required: true },
          endPosition: { type: 'array', required: true, items: { type: 'number' } },
          ...COORDINATE_FIELDS,
          screens: SCREENS_FIELD,
          foreground: FOREGROUND_FIELD,
        },
      },
      render: (_args, value) => resultBlocks(
        value.viewportChanged === true
          ? viewportChangedText(value)
          : `Dragged from screen ${String(value.startScreenIndex)} [${value.startPosition.join(', ')}] `
            + `to screen ${String(value.endScreenIndex)} [${value.endPosition.join(', ')}]. ${coordinatesRemain(value)}`,
        value.screens,
        value.foreground,
        value,
      ),
    },
    isConcurrencySafe: () => false,
    presentCall: args => genericExecute('Drag', {
      start_screen_index: args.start_screen_index,
      end_screen_index: args.end_screen_index,
    }),
    async execute(args, exec) {
      assertReflexNotDrivingMouse()
      await assertImageCapableRoute(ctx, exec)
      const startPosition = validatedPosition(exec, args.start_position)
      const endPosition = validatedPosition(exec, args.end_position)
      return guiTurn(backend, exec, async () => {
        const screens = await backend.listScreens(exec.signal)
        const startScreen = requireScreen(screens, args.start_screen_index)
        const endScreen = requireScreen(screens, args.end_screen_index)
        const session = sessionOf(exec)
        if (!boundsStillMatch(lastObservedBounds(session), startScreen.bounds)) {
          const observation = await recapture(ctx, backend, exec)
          return {
            startScreenIndex: args.start_screen_index,
            startPosition,
            endScreenIndex: args.end_screen_index,
            endPosition,
            viewportChanged: true,
            ...observedFields(session, observation),
          }
        }
        await backend.drag({
          startScreen,
          startPosition: hidPosition(exec, startPosition),
          endScreen,
          endPosition: hidPosition(exec, endPosition),
        }, exec.signal)
        const observation = await recapture(ctx, backend, exec, config.postActionWaitMs)
        return {
          startScreenIndex: args.start_screen_index,
          startPosition,
          endScreenIndex: args.end_screen_index,
          endPosition,
          ...observedFields(session, observation),
        }
      })
    },
  })))

  if (config.legacyTools === true) ctx.tools.register(defineTool({
    name: 'open_in_browser',
    description:
      'Open the default browser, or a full http(s) URL in it, then return the post-action screenshot. '
      + 'This is the user-visible browser. Do not use web_fetch as a substitute. '
      + 'Chinese in path or query must be plain text, never CJK percent-encoding such as %E5... / %E8....',
    parameters: {
      url: {
        type: 'string',
        description: 'http(s) URL to open. Omit to launch the default browser with no page.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          url: { type: 'string' },
          ...COORDINATE_FIELDS,
          screens: SCREENS_FIELD,
          foreground: FOREGROUND_FIELD,
        },
      },
      render: (_args, value) => resultBlocks(
        value.url === undefined
          ? `Opened the default browser. ${coordinatesRemain(value)}`
          : `Opened ${value.url} in the default browser. ${coordinatesRemain(value)}`,
        value.screens,
        value.foreground,
        value,
      ),
    },
    isConcurrencySafe: () => false,
    presentCall: args => genericExecute('Open in browser', args.url === undefined ? {} : { url: args.url }),
    async execute(args, exec) {
      await assertImageCapableRoute(ctx, exec)
      const url = args.url === undefined || args.url.trim() === '' ? undefined : requireBrowserUrl(args.url)
      // The browser activation steals the foreground, so it holds the screen lock even though it
      // posts no HID and stays outside the overlay cloak.
      return withScreenLock(exec.agent?.id, async () => {
        await backend.openInBrowser(url === undefined ? {} : { url }, exec.signal)
        const observation = await recapture(ctx, backend, exec, config.postActionWaitMs)
        return {
          ...url === undefined ? {} : { url },
          ...observedFields(sessionOf(exec), observation),
        }
      })
    },
  }))

  if (config.legacyTools === true) ctx.tools.register(defineTool({
    name: 'open_in_finder',
    description:
      'Open a folder in Finder, open a file with its default app, or reveal a file in Finder, then return the post-action screenshot. '
      + 'Omit path to open the Desktop. Use reveal_only only to select a file in Finder (Open With or rename/move). '
      + 'Pass a real path; do not OCR one from the screenshot.',
    parameters: {
      path: {
        type: 'string',
        description: 'Absolute or ~ path. Omit to open the user Desktop.',
      },
      reveal_only: {
        type: 'boolean',
        default: false,
        description: 'When true and path is a file, reveal it in Finder instead of opening it. Default: false.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string', required: true },
          revealOnly: { type: 'boolean', required: true },
          ...COORDINATE_FIELDS,
          screens: SCREENS_FIELD,
          foreground: FOREGROUND_FIELD,
        },
      },
      render: (_args, value) => resultBlocks(
        value.revealOnly
          ? `Revealed ${value.path} in Finder. ${coordinatesRemain(value)}`
          : `Opened ${value.path}. ${coordinatesRemain(value)}`,
        value.screens,
        value.foreground,
        value,
      ),
    },
    isConcurrencySafe: () => false,
    presentCall: args => genericExecute('Open in Finder', {
      ...args.path === undefined ? {} : { path: args.path },
      reveal_only: args.reveal_only ?? false,
    }),
    async execute(args, exec) {
      await assertImageCapableRoute(ctx, exec)
      const requestedReveal = args.reveal_only ?? false
      const target = await resolveFinderOpen(args.path, requestedReveal)
      const info = await stat(target.path)
      const revealOnly = target.revealOnly && info.isFile()
      // Finder activation steals the foreground, so it holds the screen lock even though it posts
      // no HID and stays outside the overlay cloak.
      return withScreenLock(exec.agent?.id, async () => {
        await backend.openInFinder({ path: target.path, revealOnly }, exec.signal)
        const observation = await recapture(ctx, backend, exec, config.postActionWaitMs)
        return {
          path: target.path,
          revealOnly,
          ...observedFields(sessionOf(exec), observation),
        }
      })
    },
  }))

  if (config.legacyTools === true) ctx.tools.register(defineTool({
    name: 'list_apps',
    description:
      'List running regular (Dock-visible) applications by display name, then return the current frontmost-window screenshot. '
      + 'Use this when the attached window is the wrong app.',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          apps: { type: 'array', required: true, items: { type: 'string' } },
          ...COORDINATE_FIELDS,
          screens: SCREENS_FIELD,
          foreground: FOREGROUND_FIELD,
        },
      },
      render: (_args, value) => resultBlocks(
        value.apps.length === 0
          ? `No running regular applications. ${coordinatesRemain(value)}`
          : `Running apps: ${value.apps.join(', ')}. ${coordinatesRemain(value)}`,
        value.screens,
        value.foreground,
        value,
      ),
    },
    isConcurrencySafe: () => false,
    presentCall: () => genericExecute('List apps', {}),
    async execute(_args, exec) {
      await assertImageCapableRoute(ctx, exec)
      const apps = await backend.listApps(exec.signal)
      const observation = await recapture(ctx, backend, exec)
      return {
        apps: [...apps],
        ...observedFields(sessionOf(exec), observation),
      }
    },
  }))

  ctx.tools.register(defineTool({
    name: 'open_app',
    description:
      'Activate a running application or launch it by display name or bundle id, then return the post-action screenshot. '
      + 'Use this when the attached window is the wrong app. Do not click the Dock.',
    parameters: {
      name: {
        type: 'string',
        required: true,
        description: 'Localized application name or bundle identifier, for example Pages or com.apple.TextEdit.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', required: true },
          ok: { type: 'boolean', required: true },
          action: { type: 'string', enum: ['activated', 'launched'] },
          error: { type: 'string' },
          ...COORDINATE_FIELDS,
          screens: SCREENS_FIELD,
          foreground: FOREGROUND_FIELD,
        },
      },
      render: (_args, value) => resultBlocks(
        value.ok
          ? `Opened ${value.name} (${value.action ?? 'activated'}). ${coordinatesRemain(value)}`
          : `Could not open ${value.name}: ${value.error ?? 'unknown error'}. ${coordinatesRemain(value)}`,
        value.screens,
        value.foreground,
        value,
      ),
    },
    isConcurrencySafe: () => false,
    presentCall: args => genericExecute('Open app', { name: args.name }),
    async execute(args, exec) {
      await assertImageCapableRoute(ctx, exec)
      const name = args.name.trim()
      if (name === '') throw new Error('name must be a non-empty application name or bundle id')
      return guiTurn(backend, exec, async () => {
        let action: 'activated' | 'launched' | undefined
        let error: string | undefined
        let settleMs = 0
        try {
          const result = await backend.openApp({ name }, exec.signal)
          action = result.kind
          settleMs = config.postActionWaitMs
        } catch (caught: unknown) {
          if (exec.signal.aborted || (caught instanceof Error && caught.name === 'AbortError')) throw caught
          error = caught instanceof Error ? caught.message : String(caught)
        }
        const observation = await recapture(ctx, backend, exec, settleMs)
        return {
          name,
          ok: error === undefined,
          ...action === undefined ? {} : { action },
          ...error === undefined ? {} : { error },
          ...observedFields(sessionOf(exec), observation),
        }
      })
    },
  }))

  ctx.on('agent/pre-step', async (
    { agent, messages, signal },
    next,
  ): Promise<PreStepDecision> => {
    const decision = await next()
    if (decision.kind === 'reject' || decision.messages.length === 0) return decision
    if (isDesktopSelectionTurn(messages)) return decision
    if (!messages.some(message => message.source.kind === 'user')) return decision
    if (!await routeAcceptsImages(ctx, agent, signal)) return decision
    signal.throwIfAborted()
    const mode = coordinateModeOf(agent.session)
    const observation = await observeDesktop(ctx, backend, signal, { coordinateMode: mode })
    rememberObservation(agent.session, observation.screens)
    signal.throwIfAborted()
    const notice = createUserMessage({
      content: [
        {
          type: 'text',
          text: firstFrameNotice(mode),
        },
        ...observation.blocks,
      ],
      source: {
        kind: 'computer-use',
        form: 'notice',
        summary: 'Frontmost window attached',
      },
    })
    return { ...decision, messages: [...decision.messages, notice] }
  })

  // Text-first GUI: ui_tree / ui_act read the Windows accessibility tree and act on semantic
  // controls, so the ball does not need screenshots or coordinates for ordinary windows. No app
  // authorization prompt is involved — the ball is the user's own agent on this desktop.
  registerUiaTools(ctx)
  installHistoryImageFolding(ctx)

  // The ball's request was carrying every globally registered tool (~195 entries, ~55k tokens:
  // MCP reverse-engineering, image/video providers, connectors, …). Restrict ball agents to the
  // preset's own tools plus the handful of host tools the persona actually uses.

  ctx.tools.register(defineTool({
    name: 'act_batch',
    description:
      '一次连续执行 1–10 个可预判的桌面动作（click/input_text/hotkey/scroll/drag/wait/wait_until），中间不拍截图、只在全部做完后返回一张最新截图和前台窗口信息。'
      + '适合连招、连续点击、填表、确认跳转；需要看中间结果再决定的步骤请拆到下一批。'
      + '子步骤字段沿用单步工具名（click: screen_index/position/button/count/modifiers；input_text: screen_index/position/text/replace/submit；hotkey: keys；scroll: screen_index/position/direction/scroll_level；drag: start_screen_index/start_position/end_screen_index/end_position；wait: wait_seconds，默认 1 秒、最多 30 秒）。'
      + '新增 wait_until 用内存小网格画面采样判断 condition（change 变化比例达 threshold / still 画面静止满 still_ms 毫秒，默认 still），可配 region=[x,y,w,h]（0–1000）、threshold（默认 0.02）、still_ms（100–10000，默认 800）、timeout_seconds（0.2–30，默认 10）、poll_ms（50–1000，默认 250），满足立即进入下一步、超时放行并如实记录，用条件等待代替长 wait_seconds 盲等。'
      + '可选顶层 loop { times, max_seconds } 把 steps 在本地连续重复多轮（times 整数 1–30 默认 1，max_seconds 整数 1–300 到点安全收尾），一次连跑多轮重复动作且期间不回模型、只在最后回一张截图，适合游戏战斗/重复刷本连招；前台切换或用户打断会立即停止。'
      + '每步之后默认停 120ms，可用 delay_ms 覆盖（0–2000）；verify_foreground 默认 true，发现前台窗口变成别的应用/标题就立刻刹车；settle_ms 是最后截图前的等待，默认 postActionWaitMs。',
    parameters: {
      steps: {
        type: 'array',
        required: true,
        description: '1–10 个按顺序执行的子步骤；每个子步骤必有 action，其余字段按 action 取用。',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            action: { type: 'string', required: true, enum: ['click', 'input_text', 'hotkey', 'scroll', 'drag', 'wait', 'wait_until'], description: '子步骤动作；wait_until 为条件等待。' },
            screen_index: { type: 'integer', description: 'click/input_text/scroll 的目标屏幕索引，0 为当前截图。' },
            position: { type: 'array', items: { type: 'number' }, description: 'click/input_text/scroll 的 [x, y]，坐标约定与单步工具一致（0–1000 或像素模式）。' },
            button: { type: 'string', enum: ['left', 'right'], description: 'click 的鼠标键，默认 left。' },
            count: { type: 'integer', enum: [1, 2], description: 'click 次数，1 或 2，默认 1。' },
            modifiers: { type: 'array', items: { type: 'string' }, description: 'click 时按住的修饰键，如 ["shift"]。' },
            text: { type: 'string', description: 'input_text 要输入的文字。' },
            replace: { type: 'boolean', description: 'input_text 是否先全选替换，默认 false。' },
            submit: { type: 'boolean', description: 'input_text 后是否回车，默认 false。' },
            keys: { type: 'array', items: { type: 'string' }, description: 'hotkey 的按键序列，如 ["ctrl", "a"]。' },
            direction: { type: 'string', enum: ['up', 'down'], description: 'scroll 方向。' },
            scroll_level: { type: 'integer', description: 'scroll 幅度，1–10。' },
            start_screen_index: { type: 'integer', description: 'drag 起点屏幕索引。' },
            start_position: { type: 'array', items: { type: 'number' }, description: 'drag 起点 [x, y]。' },
            end_screen_index: { type: 'integer', description: 'drag 终点屏幕索引。' },
            end_position: { type: 'array', items: { type: 'number' }, description: 'drag 终点 [x, y]。' },
            wait_seconds: { type: 'number', description: 'wait 子步骤的秒数，0–30，默认 1。' },
            duration_seconds: { type: 'number', description: 'wait 子步骤的秒数别名（同 wait_seconds）。' },
            condition: { type: 'string', enum: ['change', 'still'], description: 'wait_until 条件：change 画面变化达到 threshold / still 画面静止持续 still_ms，默认 still。' },
            region: { type: 'array', items: { type: 'number' }, description: 'wait_until 可选监测区域 [x, y, w, h]（0–1000，w>0、h>0 且 x+w≤1000、y+h≤1000），省略为全屏。' },
            threshold: { type: 'number', description: 'wait_until 变化像素比例阈值 0.001–1，默认 0.02。' },
            still_ms: { type: 'number', description: 'wait_until condition=still 所需静止毫秒数 100–10000，默认 800。' },
            timeout_seconds: { type: 'number', description: 'wait_until 最长等待秒数 0.2–30，默认 10；超时放行继续下一步并记录。' },
            poll_ms: { type: 'number', description: 'wait_until 采样轮询间隔毫秒 50–1000，默认 250。' },
            delay_ms: { type: 'integer', description: '该子步骤后到下一步之间的停顿毫秒，0–2000，默认 120。' },
          },
        },
      },
      settle_ms: { type: 'integer', description: '最后截图前的等待毫秒，默认 config.postActionWaitMs。' },
      verify_foreground: { type: 'boolean', default: true, description: '子步骤之间轻量检查前台应用/窗口标题是否仍与批前一致，默认 true。' },
      loop: {
        type: 'object',
        additionalProperties: false,
        description: '可选：把 steps 在本地连续重复多轮（期间不回模型、只在最后回一张截图），适合游戏战斗/重复刷本连招',
        properties: {
          times: { type: 'integer', description: '重复轮数 1–30，默认 1' },
          max_seconds: { type: 'integer', description: '宏最长执行秒数 1–300，安全点收尾' },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          executed: { type: 'integer', required: true },
          total: { type: 'integer', required: true },
          elapsedMs: { type: 'integer', required: true },
          ok: { type: 'boolean', required: true },
          roundsCompleted: { type: 'integer' },
          stoppedAtStep: { type: 'integer' },
          stoppedAtRound: { type: 'integer' },
          stopReason: { type: 'string' },
          stepResults: { type: 'array', required: true, items: { type: 'string' } },
          ...COORDINATE_FIELDS,
          screens: SCREENS_FIELD,
          foreground: FOREGROUND_FIELD,
        },
      },
      render: (args, value) => {
        const isLoop = args.loop !== undefined && value.roundsCompleted !== undefined
        const head = isLoop
          ? `Executed ${String(value.executed)}/${String(value.total)} steps across ${String(value.roundsCompleted)} rounds in ${String(value.elapsedMs)}ms`
          : `Executed ${String(value.executed)}/${String(value.total)} steps in ${String(value.elapsedMs)}ms`
        const stop = value.stoppedAtStep === undefined
          ? (value.stopReason === undefined ? '' : `; ${value.stopReason}`)
          : (isLoop && value.stoppedAtRound !== undefined
              ? `; stopped at step ${String(value.stoppedAtStep)} (round ${String(value.stoppedAtRound)}): ${value.stopReason ?? 'stopped'}`
              : `; stopped at step ${String(value.stoppedAtStep)}: ${value.stopReason ?? 'stopped'}`)
        const body = [head + stop, ...value.stepResults].join('\n')
        return resultBlocks(
          body.length > 1100 ? `${body.slice(0, 1100)}…` : body,
          value.screens,
          value.foreground,
          value,
        )
      },
    },
    isConcurrencySafe: () => false,
    presentCall: args => genericExecute('Batch actions', {
      actions: (Array.isArray(args.steps) ? args.steps : []).map(step => (step as { action?: unknown } | null)?.action),
    }),
    async execute(args, exec) {
      assertReflexNotDrivingMouse()
      await assertImageCapableRoute(ctx, exec)
      const steps = parseBatchSteps(args.steps)
      const loopConfig = parseBatchLoop(args.loop)
      // Validate every coordinate-bearing position and key chord up front, so a malformed late
      // sub-step rejects the whole batch before the first click is posted.
      for (const step of steps) {
        if (step.position !== undefined) validatedPosition(exec, step.position)
        if (step.startPosition !== undefined) validatedPosition(exec, step.startPosition)
        if (step.endPosition !== undefined) validatedPosition(exec, step.endPosition)
        if (step.modifiers !== undefined) requireClickModifiers(step.modifiers)
        if (step.keys !== undefined) assertAllowedHotkey(step.keys)
      }
      const rawSettle: unknown = args.settle_ms
      const settleMs = typeof rawSettle !== 'number' || !Number.isFinite(rawSettle)
        ? config.postActionWaitMs
        : Math.min(10_000, Math.max(0, Math.round(rawSettle)))
      const verifyForeground = args.verify_foreground !== false
      const session = sessionOf(exec)
      return guiTurn(backend, exec, async () => {
        const screens = await backend.listScreens(exec.signal)
        // Lightweight identity snapshot: the foreground appName plus its window title. A popup,
        // crash dialog, or a different app taking focus changes this and stops the blind tail.
        const initialForeground = verifyForeground ? compactForeground(await backend.inspectForeground(exec.signal)) : undefined
        let foregroundDetail: string | undefined
        const sampleSource = createSampleSource(backend)
        const loopResult = await executeBatchLoop({
          steps,
          loop: loopConfig,
          verifyForeground,
          signal: exec.signal,
          runStep: step => runBatchStep(backend, exec, screens, step),
          checkForeground: async () => {
            let current: DesktopForeground | undefined
            try {
              current = compactForeground(await backend.inspectForeground(exec.signal))
            } catch (caught: unknown) {
              if (exec.signal.aborted || (caught instanceof Error && caught.name === 'AbortError')) throw caught
            }
            const matches = current !== undefined && initialForeground !== undefined
              && foregroundIdentity(current) === foregroundIdentity(initialForeground)
            if (!matches) {
              foregroundDetail = `expected ${describeForeground(initialForeground)} but saw ${current === undefined ? 'unreadable foreground' : describeForeground(current)}`
            }
            return matches
          },
          sample: sampleSource.sample,
          sampleSupported: sampleSource.sampleSupported,
        })
        // One final observation for the whole batch/loop: no intermediate captures or attachments.
        const observation = await recapture(ctx, backend, exec, settleMs)
        const stopReason = loopResult.stopReason !== undefined && foregroundDetail !== undefined && loopResult.stopReason.startsWith('foreground changed')
          ? `${loopResult.stopReason}: ${foregroundDetail}`
          : loopResult.stopReason
        return {
          executed: loopResult.executed,
          total: loopResult.total,
          elapsedMs: loopResult.elapsedMs,
          ok: loopResult.ok,
          ...loopConfig.times > 1 ? { roundsCompleted: loopResult.roundsCompleted } : {},
          ...loopResult.stoppedAtStep === undefined ? {} : { stoppedAtStep: loopResult.stoppedAtStep },
          ...loopConfig.times > 1 && loopResult.stoppedAtRound !== undefined ? { stoppedAtRound: loopResult.stoppedAtRound } : {},
          ...stopReason === undefined ? {} : { stopReason },
          stepResults: loopResult.stepResults,
          ...observedFields(session, observation),
        }
      })
    },
  }))

  installToolAllowlist(ctx)
  // Hard stop behind the presentation mask: `cua_run_code` is the official CUA program entry and
  // `cua` is the native JSON desktop tool exposed by ui-cua when `agentPreset: false`; neither is
  // a desktop executor in this preset. Even if a provider re-exposes them, a ball/observer call is
  // refused instantly instead of burning a long CODE_RUN or touching the desktop.
  ctx.tools.guard((exec) => {
    if (exec.name !== 'cua_run_code' && exec.name !== 'cua' && exec.name !== 'progress_update') return undefined
    const agent = exec.agent
    if (agent === undefined || !isRestrictedOrbPreset(presetOf(agent))) return undefined
    return exec.name === 'progress_update'
      ? 'progress_update is disabled for the orb foreground: write short progress as ordinary plain-text speech instead.'
      : `${exec.name} is disabled for the orb foreground: use ui_tree/ui_act or click/act_batch/hotkey/input_text/screenshot instead.`
  })
}
