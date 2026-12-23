import { FormExtensionAbility, formBindingData, formInfo, formProvider } from '@kit.FormKit'
import { common, Want } from '@kit.AbilityKit'
import { preferences } from '@kit.ArkData'

const WIDGET_STORE: string = 'alan_widget'
const KEY_FORM_IDS: string = 'formIdsJson'
const KEY_STATUS: string = 'statusText'
const KEY_LAST_LINE: string = 'lastLine'
const KEY_UPDATED_AT: string = 'updatedAt'
const DEFAULT_STATUS: string = '正在连接…'
const DEFAULT_LAST_LINE: string = '阿岚会在这里留下最近一句话。'
const MAX_STATUS_CHARS: number = 32
const MAX_LAST_LINE_CHARS: number = 80
const MAX_TIME_CHARS: number = 16

/** The keys are also exposed as @LocalStorageProp fields on WidgetCard. */
interface WidgetSnapshot {
  statusText: string
  lastLine: string
  updatedAt: string
}

function defaultSnapshot(): WidgetSnapshot {
  return { statusText: DEFAULT_STATUS, lastLine: DEFAULT_LAST_LINE, updatedAt: '' }
}

function clipText(value: string, limit: number): string {
  return value.length > limit ? `${value.substring(0, limit - 1)}…` : value
}

/** Keep card copy to a single bounded plain-text line, even if a writer skips normalization. */
function normalizeText(value: string, fallback: string, limit: number): string {
  const clean = value.replace(/\s+/g, ' ').trim()
  if (clean === '') return fallback
  return clipText(clean, limit)
}

function openStore(context: common.Context): preferences.Preferences {
  return preferences.getPreferencesSync(context, { name: WIDGET_STORE })
}

function readString(store: preferences.Preferences, key: string, fallback: string): string {
  try {
    const value = store.getSync(key, fallback)
    return typeof value === 'string' ? value : fallback
  } catch (_) {
    return fallback
  }
}

function parseFormIds(raw: string): string[] {
  const ids: string[] = []
  try {
    const parsed = JSON.parse(raw) as string[]
    if (!Array.isArray(parsed)) return ids
    for (const id of parsed) {
      if (typeof id === 'string' && id !== '' && !ids.includes(id)) ids.push(id)
    }
  } catch (_) {
    // A damaged list must not prevent card creation; subsequent adds rebuild it.
  }
  return ids
}

function readFormIds(context: common.Context): string[] {
  try {
    const store = openStore(context)
    return parseFormIds(readString(store, KEY_FORM_IDS, '[]'))
  } catch (_) {
    return []
  }
}

function rememberForm(context: common.Context, formId: string): void {
  if (formId === '') return
  try {
    const store = openStore(context)
    const ids = parseFormIds(readString(store, KEY_FORM_IDS, '[]'))
    if (ids.includes(formId)) return
    ids.push(formId)
    store.putSync(KEY_FORM_IDS, JSON.stringify(ids))
    store.flush().catch(() => {})
  } catch (_) {
    // Bookkeeping is best effort: the host can still create and update this card.
  }
}

function forgetForm(context: common.Context, formId: string): void {
  if (formId === '') return
  try {
    const store = openStore(context)
    const ids = parseFormIds(readString(store, KEY_FORM_IDS, '[]'))
    const remaining: string[] = []
    for (const id of ids) {
      if (id !== formId) remaining.push(id)
    }
    if (remaining.length === ids.length) return
    store.putSync(KEY_FORM_IDS, JSON.stringify(remaining))
    store.flush().catch(() => {})
  } catch (_) {
    // A destroyed card must never turn its own removal into an ability failure.
  }
}

/** Build fresh binding data for onAddForm/onUpdateForm and main-app pushes. */
export function readWidgetData(context: common.Context): formBindingData.FormBindingData {
  const fallback = defaultSnapshot()
  let snapshot: WidgetSnapshot = fallback
  try {
    const store = openStore(context)
    snapshot = {
      statusText: normalizeText(readString(store, KEY_STATUS, fallback.statusText), fallback.statusText, MAX_STATUS_CHARS),
      lastLine: normalizeText(readString(store, KEY_LAST_LINE, fallback.lastLine), fallback.lastLine, MAX_LAST_LINE_CHARS),
      updatedAt: normalizeText(readString(store, KEY_UPDATED_AT, ''), '', MAX_TIME_CHARS)
    }
  } catch (_) {
    snapshot = fallback
  }
  try {
    return formBindingData.createFormBindingData(JSON.stringify(snapshot))
  } catch (_) {
    return formBindingData.createFormBindingData(JSON.stringify(fallback))
  }
}

/** Push the current snapshot to every card id registered by onAddForm. */
export function refreshAllForms(context: common.Context): void {
  const ids = readFormIds(context)
  if (ids.length === 0) return
  let data: formBindingData.FormBindingData = formBindingData.createFormBindingData(JSON.stringify(defaultSnapshot()))
  try {
    data = readWidgetData(context)
  } catch (_) {
    // Keep the fallback binding data created above.
  }
  for (const formId of ids) {
    try {
      formProvider.updateForm(formId, data).catch(() => {})
    } catch (_) {
      // A stale id or dead host must not block the other home-screen cards.
    }
  }
}

/** Main-app entry point: persist a small plain-text snapshot, then refresh all cards. */
export function publishWidgetData(context: common.Context, statusText: string, lastLine: string, updatedAt: string): void {
  const fallback = defaultSnapshot()
  try {
    const store = openStore(context)
    store.putSync(KEY_STATUS, normalizeText(statusText, fallback.statusText, MAX_STATUS_CHARS))
    store.putSync(KEY_LAST_LINE, normalizeText(lastLine, fallback.lastLine, MAX_LAST_LINE_CHARS))
    store.putSync(KEY_UPDATED_AT, normalizeText(updatedAt, '', MAX_TIME_CHARS))
    store.flush().catch(() => {})
  } catch (_) {
    // Still try to refresh any previously persisted snapshot below.
  }
  refreshAllForms(context)
}

export default class EntryFormAbility extends FormExtensionAbility {
  onAddForm(want: Want): formBindingData.FormBindingData {
    try {
      const params = want.parameters
      if (params !== undefined) {
        const rawId = params[formInfo.FormParam.IDENTITY_KEY]
        if (typeof rawId === 'string' && rawId !== '') rememberForm(this.context, rawId)
      }
    } catch (_) {
      // The form id is only needed for main-app pushes, never for rendering this card.
    }
    try {
      return readWidgetData(this.context)
    } catch (_) {
      return formBindingData.createFormBindingData(JSON.stringify(defaultSnapshot()))
    }
  }

  /** The SDK callback is synchronous and returns void; scheduling an update is asynchronous. */
  onUpdateForm(formId: string): void {
    if (formId === '') return
    try {
      const data = readWidgetData(this.context)
      formProvider.updateForm(formId, data).catch(() => {})
    } catch (_) {
      // A failed refresh leaves the last rendered card untouched.
    }
  }

  onRemoveForm(formId: string): void {
    forgetForm(this.context, formId)
  }
}
