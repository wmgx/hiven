import { create, type StoreApi } from 'zustand'
import { createJSONStorage, persist, type StateStorage } from 'zustand/middleware'
import { attachCrossWindowStorageSync } from '../crossWindowPersist'
import type {
  QuickEditorExternalVersion,
  QuickEditorPaneId,
  QuickEditorPaneState,
  QuickEditorStore,
  QuickEditorState,
  QuickEditorVersionRestoreRequest,
} from './quickEditorTypes'

const DEFAULT_PANE_ID: QuickEditorPaneId = 'quick-pane-1'
/** Cap external-overwrite history; oldest entries drop off. */
export const QUICK_EDITOR_EXTERNAL_VERSION_LIMIT = 20
const QUICK_EDITOR_VERSION_MAX_CHARS = 256 * 1024
const QUICK_EDITOR_HISTORY_BUDGET_CHARS = 1_500_000
const MAX_QUICK_EDITOR_PANES = 3
const VERSION_PREVIEW_CHARS = 80
const PERSIST_DEBOUNCE_MS = 250

type PersistedQuickEditorPaneState = Omit<QuickEditorPaneState, 'cursorPosition' | 'scrollPosition'>
type PersistedQuickEditorState = Omit<
  QuickEditorState,
  'pendingPaneClose' | 'pendingVersionRestore' | 'cursorPosition' | 'scrollPosition' | 'panes'
> & {
  panes: Record<QuickEditorPaneId, PersistedQuickEditorPaneState>
}

function stripVolatilePane(pane: QuickEditorPaneState): PersistedQuickEditorPaneState {
  return {
    id: pane.id,
    text: pane.text,
    revision: pane.revision ?? 0,
    language: pane.language,
    languageSource: pane.languageSource,
  }
}

function stripVolatilePanes(
  panes: Record<QuickEditorPaneId, QuickEditorPaneState> | undefined,
): Record<QuickEditorPaneId, PersistedQuickEditorPaneState> {
  const result: Record<QuickEditorPaneId, PersistedQuickEditorPaneState> = {}
  if (!panes) return result
  for (const [id, pane] of Object.entries(panes)) {
    if (pane) result[id] = stripVolatilePane(pane)
  }
  return result
}

const canDebouncePersist =
  typeof window !== 'undefined' &&
  typeof window.setTimeout === 'function' &&
  typeof window.clearTimeout === 'function' &&
  typeof window.addEventListener === 'function'

let pendingPersistKey: string | null = null
let pendingPersistValue: string | null = null
let pendingPersistTimer: number | null = null
let lastKnownDurableRaw: string | null = null

function cancelPendingPersist(): void {
  if (pendingPersistTimer !== null) {
    window.clearTimeout(pendingPersistTimer)
    pendingPersistTimer = null
  }
  pendingPersistKey = null
  pendingPersistValue = null
}

function flushPendingPersist(options?: { onlyIfUnchanged?: boolean }): void {
  if (pendingPersistKey === null || pendingPersistValue === null) return
  const key = pendingPersistKey
  const value = pendingPersistValue
  cancelPendingPersist()
  try {
    if (options?.onlyIfUnchanged && localStorage.getItem(key) !== lastKnownDurableRaw) {
      return
    }
    localStorage.setItem(key, value)
    lastKnownDurableRaw = value
  } catch {
    // Best-effort flush for debounced typing; durable commits write synchronously via commitReplacement.
  }
}

if (canDebouncePersist) {
  const flushNow = () => flushPendingPersist({ onlyIfUnchanged: true })
  window.addEventListener('pagehide', flushNow)
  window.addEventListener('beforeunload', flushNow)
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') flushNow()
    })
  }
}

const quickEditorStorage: StateStorage = {
  getItem: (name) => {
    cancelPendingPersist()
    const raw = localStorage.getItem(name)
    lastKnownDurableRaw = raw
    return raw
  },
  setItem: (name, value) => {
    if (!canDebouncePersist) {
      localStorage.setItem(name, value)
      lastKnownDurableRaw = value
      return
    }
    pendingPersistKey = name
    pendingPersistValue = value
    if (pendingPersistTimer !== null) window.clearTimeout(pendingPersistTimer)
    pendingPersistTimer = window.setTimeout(() => {
      pendingPersistTimer = null
      flushPendingPersist({ onlyIfUnchanged: true })
    }, PERSIST_DEBOUNCE_MS)
  },
  removeItem: (name) => {
    cancelPendingPersist()
    localStorage.removeItem(name)
    lastKnownDurableRaw = null
  },
}

function createPaneState(input: Partial<QuickEditorPaneState> & { id: QuickEditorPaneId }): QuickEditorPaneState {
  return {
    id: input.id,
    text: input.text ?? '',
    revision: input.revision ?? 0,
    language: input.language ?? 'plaintext',
    languageSource: input.languageSource ?? 'auto',
    cursorPosition: input.cursorPosition ?? { lineNumber: 1, column: 1 },
    scrollPosition: input.scrollPosition ?? { scrollTop: 0, scrollLeft: 0 },
  }
}

function activePaneSnapshot(state: Pick<QuickEditorState, 'panes' | 'activePaneId'>): QuickEditorPaneState {
  return state.panes[state.activePaneId] ?? state.panes[DEFAULT_PANE_ID] ?? createPaneState({ id: DEFAULT_PANE_ID })
}

function withActivePane(
  state: QuickEditorState,
  patch: Partial<Omit<QuickEditorPaneState, 'id'>>,
): Partial<QuickEditorState> {
  const current = activePaneSnapshot(state)
  const changed = 'text' in patch || 'language' in patch || 'languageSource' in patch
  const pane = { ...current, ...patch, revision: (current.revision ?? 0) + (changed ? 1 : 0) }
  return {
    ...(changed ? { pendingPaneClose: null } : {}),
    panes: { ...state.panes, [pane.id]: pane },
    text: pane.text,
    language: pane.language,
    languageSource: pane.languageSource,
    cursorPosition: pane.cursorPosition,
    scrollPosition: pane.scrollPosition,
  }
}

function previewFromText(text: string): string {
  const firstLine = text.split(/\r?\n/, 1)[0] ?? ''
  const compact = firstLine.replace(/\s+/g, ' ').trim()
  if (!compact) return text.length > 0 ? `(${text.length} chars)` : ''
  return compact.length > VERSION_PREVIEW_CHARS
    ? `${compact.slice(0, VERSION_PREVIEW_CHARS)}…`
    : compact
}

function toExternalVersion(
  pane: QuickEditorPaneState,
  source?: string,
): QuickEditorExternalVersion {
  return {
    id: `qe-ver-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    paneId: pane.id,
    text: pane.text,
    language: pane.language,
    languageSource: pane.languageSource,
    at: Date.now(),
    source,
    preview: previewFromText(pane.text),
  }
}

export function flushQuickEditorPersist(): void {
  flushPendingPersist({ onlyIfUnchanged: true })
}

function trimExternalVersionHistory(history: QuickEditorExternalVersion[]): QuickEditorExternalVersion[] {
  const result: QuickEditorExternalVersion[] = []
  let totalChars = 0
  for (const entry of history) {
    if (result.length >= QUICK_EDITOR_EXTERNAL_VERSION_LIMIT) break
    if (entry.text.length > QUICK_EDITOR_VERSION_MAX_CHARS) continue
    if (result.length > 0 && totalChars + entry.text.length > QUICK_EDITOR_HISTORY_BUDGET_CHARS) break
    result.push(entry)
    totalChars += entry.text.length
  }
  return result
}

function pushExternalVersion(
  history: QuickEditorExternalVersion[],
  entry: QuickEditorExternalVersion,
): QuickEditorExternalVersion[] {
  // Skip empty content, oversize blobs, and exact duplicate of the newest entry.
  if (!entry.text || entry.text.length > QUICK_EDITOR_VERSION_MAX_CHARS) return history
  if (history[0]?.text === entry.text
    && history[0]?.paneId === entry.paneId
    && history[0]?.language === entry.language
    && history[0]?.languageSource === entry.languageSource) return history
  return trimExternalVersionHistory([entry, ...history])
}

const initialPane = createPaneState({ id: DEFAULT_PANE_ID })

const INITIAL_STATE: QuickEditorState = {
  pendingPaneClose: null,
  pendingVersionRestore: null,
  panes: { [DEFAULT_PANE_ID]: initialPane },
  paneOrder: [DEFAULT_PANE_ID],
  activePaneId: DEFAULT_PANE_ID,
  splitDirection: 'horizontal',
  text: initialPane.text,
  language: initialPane.language,
  languageSource: initialPane.languageSource,
  cursorPosition: initialPane.cursorPosition,
  scrollPosition: initialPane.scrollPosition,
  externalVersionHistory: [],
}

function mergePersistedState(
  persisted: unknown,
  current: QuickEditorStore,
): QuickEditorStore {
  const source = persisted as Partial<QuickEditorState> | undefined
  if (!source) return current
  const panes: Record<QuickEditorPaneId, QuickEditorPaneState> = source.panes && Object.keys(source.panes).length > 0
    ? Object.fromEntries(
        Object.entries(source.panes).map(([id, pane]) => [id, createPaneState({ ...pane, id })]),
      )
    : {
        [DEFAULT_PANE_ID]: createPaneState({
          id: DEFAULT_PANE_ID,
          text: source.text,
          language: source.language,
          languageSource: source.languageSource,
          cursorPosition: source.cursorPosition,
          scrollPosition: source.scrollPosition,
        }),
      }
  const paneOrder = source.paneOrder?.filter((id) => panes[id]) ?? Object.keys(panes)
  const activePaneId = source.activePaneId && panes[source.activePaneId]
    ? source.activePaneId
    : paneOrder[0] ?? DEFAULT_PANE_ID
  const active = panes[activePaneId] ?? createPaneState({ id: DEFAULT_PANE_ID })

  const externalVersionHistory = Array.isArray(source.externalVersionHistory)
    ? source.externalVersionHistory
    : []

  return {
    ...current,
    ...source,
    pendingPaneClose: null,
    pendingVersionRestore: null,
    panes,
    paneOrder: paneOrder.length > 0 ? paneOrder : [activePaneId],
    activePaneId,
    splitDirection: source.splitDirection ?? 'horizontal',
    text: active.text,
    language: active.language,
    languageSource: active.languageSource,
    cursorPosition: active.cursorPosition,
    scrollPosition: active.scrollPosition,
    externalVersionHistory,
  }
}

let publishCommittedState: StoreApi<QuickEditorStore>['setState']

// External replacement must not publish B before the snapshot containing A is durable.
// This store uses synchronous localStorage; keep the existing persist key and format.
function commitReplacement(state: QuickEditorStore, patch: Partial<QuickEditorState>) {
  if (!useQuickEditorStore.persist.hasHydrated()) throw new Error('QuickEditorStorageUnavailable')
  const options = useQuickEditorStore.persist.getOptions()
  if (!options.name) throw new Error('QuickEditorStorageUnavailable')
  cancelPendingPersist()
  let effectivePatch = patch
  const write = (candidatePatch: Partial<QuickEditorState>) => {
    const next = { ...state, ...candidatePatch }
    const serialized = JSON.stringify({
      state: options.partialize ? options.partialize(next) : next,
      version: options.version ?? 0,
    })
    localStorage.setItem(options.name!, serialized)
    lastKnownDurableRaw = serialized
  }
  try {
    write(effectivePatch)
  } catch (error) {
    // Evict oldest external versions if localStorage quota is full before failing replacement.
    let history = [...(effectivePatch.externalVersionHistory ?? state.externalVersionHistory)]
    let saved = false
    while (history.length > 0) {
      history = history.slice(0, -1)
      effectivePatch = { ...effectivePatch, externalVersionHistory: history }
      try {
        write(effectivePatch)
        saved = true
        break
      } catch {
        // Keep trimming oldest entries.
      }
    }
    if (!saved) throw error
  }
  publishCommittedState(effectivePatch)
}

function readDurableStateMatch(state: QuickEditorStore): 'match' | 'stale' | 'unavailable' {
  if (!useQuickEditorStore.persist.hasHydrated()) return 'unavailable'
  const options = useQuickEditorStore.persist.getOptions()
  if (!options.name) return 'unavailable'
  flushPendingPersist({ onlyIfUnchanged: true })
  try {
    const stored = JSON.parse(localStorage.getItem(options.name) ?? 'null')?.state
    if (!stored) return 'unavailable'
    const normalizedStored = mergePersistedState(stored, state)
    const current = options.partialize ? options.partialize(state) : state
    const durable = options.partialize ? options.partialize(normalizedStored) : normalizedStored
    return JSON.stringify(durable) === JSON.stringify(current) ? 'match' : 'stale'
  } catch {
    return 'unavailable'
  }
}

function sameVersion(
  current: QuickEditorExternalVersion | undefined,
  snapshot: Readonly<QuickEditorExternalVersion>,
): boolean {
  return Boolean(current
    && current.id === snapshot.id
    && current.paneId === snapshot.paneId
    && current.text === snapshot.text
    && current.language === snapshot.language
    && current.languageSource === snapshot.languageSource
    && current.at === snapshot.at
    && current.source === snapshot.source
    && current.preview === snapshot.preview)
}

function samePane(
  current: QuickEditorPaneState | undefined,
  snapshot: Readonly<QuickEditorPaneState> | null,
): boolean {
  if (!snapshot) return current === undefined
  return Boolean(current
    && current.id === snapshot.id
    && (current.revision ?? 0) === (snapshot.revision ?? 0)
    && current.text === snapshot.text
    && current.language === snapshot.language
    && current.languageSource === snapshot.languageSource)
}

function createVersionRestoreRequest(
  state: QuickEditorStore,
  version: QuickEditorExternalVersion,
): QuickEditorVersionRestoreRequest {
  const targetPane = state.panes[version.paneId]
  return {
    version: { ...version },
    targetPane: targetPane ? {
      ...targetPane,
      cursorPosition: { ...targetPane.cursorPosition },
      scrollPosition: { ...targetPane.scrollPosition },
    } : null,
  }
}

/** Delete only after durable state still matches this window's complete pane set. */
function commitPaneClose(state: QuickEditorStore, paneId: QuickEditorPaneId): boolean {
  if (state.paneOrder.length <= 1 || !state.panes[paneId]) return false
  flushPendingPersist({ onlyIfUnchanged: true })
  try {
    const stored = JSON.parse(localStorage.getItem('hiven-quick-editor') ?? 'null')?.state
    if (!stored || JSON.stringify(stripVolatilePanes(stored.panes)) !== JSON.stringify(stripVolatilePanes(state.panes))
      || JSON.stringify(stored.paneOrder) !== JSON.stringify(state.paneOrder)) return false
    const panes = { ...state.panes }
    delete panes[paneId]
    const paneOrder = state.paneOrder.filter((id) => id !== paneId)
    const index = state.paneOrder.indexOf(paneId)
    const activePaneId = state.activePaneId === paneId
      ? paneOrder[Math.max(0, Math.min(index, paneOrder.length - 1))] : state.activePaneId
    const active = panes[activePaneId]
    commitReplacement(state, {
      pendingPaneClose: null, panes, paneOrder, activePaneId,
      splitDirection: paneOrder.length > 1 ? state.splitDirection : 'horizontal',
      text: active.text, language: active.language, languageSource: active.languageSource,
      cursorPosition: active.cursorPosition, scrollPosition: active.scrollPosition,
    })
    return true
  } catch { return false }
}

const quickEditorInitializer = persist<QuickEditorStore, [], [], PersistedQuickEditorState>(
    (set, get) => ({
      ...INITIAL_STATE,

      setText: (text) => set((state) => withActivePane(state, { text })),
      setPaneText: (paneId, text) => {
        const pane = get().panes[paneId]
        if (!pane) return false
        const isActive = get().activePaneId === paneId
        set((state) => ({
          pendingPaneClose: null,
          panes: { ...state.panes, [paneId]: { ...pane, text, revision: (pane.revision ?? 0) + 1 } },
          ...(isActive ? { text } : {}),
        }))
        flushPendingPersist({ onlyIfUnchanged: true })
        return true
      },
      setLanguage: (language) => set((state) => withActivePane(state, { language, languageSource: 'manual' })),
      setDetectedLanguage: (language) => set((state) => withActivePane(state, { language, languageSource: 'auto' })),
      setCursorPosition: (cursorPosition) => {
        const state = get()
        const current = activePaneSnapshot(state).cursorPosition
        if (current.lineNumber === cursorPosition.lineNumber && current.column === cursorPosition.column) return
        // Cursor/scroll are high-frequency in-memory UI state; never trigger localStorage persistence.
        publishCommittedState((prev) => withActivePane(prev, { cursorPosition }))
      },
      setScrollPosition: (scrollPosition) => {
        const state = get()
        const current = activePaneSnapshot(state).scrollPosition
        if (current.scrollTop === scrollPosition.scrollTop && current.scrollLeft === scrollPosition.scrollLeft) return
        publishCommittedState((prev) => withActivePane(prev, { scrollPosition }))
      },
      setActivePaneId: (paneId) => {
        const current = get()
        if (current.activePaneId === paneId || !current.panes[paneId]) return
        set((state) => {
          const pane = state.panes[paneId]
          if (!pane) return {}
          return {
            pendingPaneClose: null,
            activePaneId: paneId,
            text: pane.text,
            language: pane.language,
            languageSource: pane.languageSource,
            cursorPosition: pane.cursorPosition,
            scrollPosition: pane.scrollPosition,
          }
        })
      },
      createPane: (options = {}) => {
        const current = get()
        if (current.paneOrder.length >= MAX_QUICK_EDITOR_PANES) {
          return current.activePaneId
        }
        const id = `quick-pane-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
        set((state) => {
          const activeIndex = Math.max(0, state.paneOrder.indexOf(state.activePaneId))
          const insertIndex = options.direction === 'bottom' ? activeIndex + 1 : activeIndex + 1
          const pane = createPaneState({
            id,
            text: options.text ?? '',
            language: options.language ?? activePaneSnapshot(state).language,
          })
          const paneOrder = [
            ...state.paneOrder.slice(0, insertIndex),
            id,
            ...state.paneOrder.slice(insertIndex),
          ]
          return {
            pendingPaneClose: null,
            panes: { ...state.panes, [id]: pane },
            paneOrder,
            activePaneId: id,
            splitDirection: options.direction === 'bottom' ? 'vertical' : 'horizontal',
            text: pane.text,
            language: pane.language,
            languageSource: pane.languageSource,
            cursorPosition: pane.cursorPosition,
            scrollPosition: pane.scrollPosition,
          }
        })
        flushPendingPersist({ onlyIfUnchanged: true })
        return id
      },
      closePane: (paneId) => {
        const state = get()
        const pane = state.panes[paneId]
        if (state.paneOrder.length <= 1 || !pane) return false
        if (pane.text.length > 0) {
          // Repeated close shortcuts never replace or implicitly approve an intent.
          if (!state.pendingPaneClose) publishCommittedState({ pendingPaneClose: { paneId, revision: pane.revision ?? 0, text: pane.text } })
          return false
        }
        return commitPaneClose(state, paneId)
      },
      confirmPaneClose: (request) => {
        const state = get()
        const pane = state.panes[request.paneId]
        if (state.pendingPaneClose !== request || !pane
          || (pane.revision ?? 0) !== request.revision || pane.text !== request.text) return false
        return commitPaneClose(state, request.paneId)
      },
      cancelPaneClose: (request) => {
        if (get().pendingPaneClose === request) publishCommittedState({ pendingPaneClose: null })
      },
      closeActivePane: () => {
        const { activePaneId, closePane } = get()
        return closePane(activePaneId)
      },
      focusNextPane: () => {
        const { paneOrder, activePaneId, setActivePaneId } = get()
        if (paneOrder.length <= 1) return
        const currentIndex = paneOrder.indexOf(activePaneId)
        const nextIndex = (currentIndex + 1) % paneOrder.length
        setActivePaneId(paneOrder[nextIndex])
      },
      focusPreviousPane: () => {
        const { paneOrder, activePaneId, setActivePaneId } = get()
        if (paneOrder.length <= 1) return
        const currentIndex = paneOrder.indexOf(activePaneId)
        const prevIndex = (currentIndex - 1 + paneOrder.length) % paneOrder.length
        setActivePaneId(paneOrder[prevIndex])
      },
      overwriteActiveText: (text, options = {}) => {
        const state = get()
        const current = activePaneSnapshot(state)
        const language = options.language ?? current.language
        const languageSource = options.language ? 'manual' as const : current.languageSource
        // Archive only the pre-overwrite content. User typing never calls this path.
        const history = pushExternalVersion(
          state.externalVersionHistory,
          toExternalVersion(current, options.source),
        )
        commitReplacement(state, {
          ...withActivePane(state, {
            text,
            language,
            languageSource,
            cursorPosition: { lineNumber: 1, column: 1 },
          }),
          externalVersionHistory: history,
        })
        return current.id
      },
      requestExternalVersionRestore: (versionId) => {
        const state = get()
        const version = state.externalVersionHistory.find((entry) => entry.id === versionId)
        if (!version || state.pendingVersionRestore) return null
        const request = createVersionRestoreRequest(state, version)
        // Preview state is runtime-only and must not cause a persistence write.
        publishCommittedState({ pendingVersionRestore: request })
        return request
      },
      confirmExternalVersionRestore: (request) => {
        const state = get()
        const version = state.externalVersionHistory.find((entry) => entry.id === request.version.id)
        const targetPane = state.panes[request.version.paneId]
        if (state.pendingVersionRestore !== request
          || !sameVersion(version, request.version)
          || !samePane(targetPane, request.targetPane)) return 'stale'

        const durableMatch = readDurableStateMatch(state)
        if (durableMatch === 'stale') return 'stale'
        if (durableMatch === 'unavailable') return 'storage-error'

        const history = targetPane
          ? pushExternalVersion(
              state.externalVersionHistory,
              toExternalVersion(targetPane, 'history-restore'),
            )
          : state.externalVersionHistory
        const basePane = targetPane ?? createPaneState({ id: request.version.paneId })
        const restoredPane: QuickEditorPaneState = {
          ...basePane,
          revision: (basePane.revision ?? 0) + 1,
          id: request.version.paneId,
          text: request.version.text,
          language: request.version.language,
          languageSource: request.version.languageSource,
          cursorPosition: { lineNumber: 1, column: 1 },
        }
        const panes = { ...state.panes, [restoredPane.id]: restoredPane }
        const paneOrder = state.paneOrder.includes(restoredPane.id)
          ? state.paneOrder
          : [...state.paneOrder, restoredPane.id]
        try {
          commitReplacement(state, {
            pendingPaneClose: null,
            pendingVersionRestore: null,
            panes,
            paneOrder,
            activePaneId: restoredPane.id,
            text: restoredPane.text,
            language: restoredPane.language,
            languageSource: restoredPane.languageSource,
            cursorPosition: restoredPane.cursorPosition,
            scrollPosition: restoredPane.scrollPosition,
            externalVersionHistory: history,
          })
          return 'restored'
        } catch {
          return 'storage-error'
        }
      },
      cancelExternalVersionRestore: (request) => {
        if (get().pendingVersionRestore === request) publishCommittedState({ pendingVersionRestore: null })
      },
      clearExternalVersionHistory: () => set({ externalVersionHistory: [] }),
      reset: () => set(INITIAL_STATE),
    }),
    {
      name: 'hiven-quick-editor',
      storage: createJSONStorage(() => quickEditorStorage),
      partialize: (state) => ({
        panes: stripVolatilePanes(state.panes),
        paneOrder: state.paneOrder,
        activePaneId: state.activePaneId,
        splitDirection: state.splitDirection,
        text: state.text,
        language: state.language,
        languageSource: state.languageSource,
        externalVersionHistory: state.externalVersionHistory,
      }),
      merge: mergePersistedState,
    }
)

const withCommittedPublisher: typeof quickEditorInitializer = (set, get, api) => {
  publishCommittedState = set
  return quickEditorInitializer(set, get, api)
}
export const useQuickEditorStore = create<QuickEditorStore>()(withCommittedPublisher)

attachCrossWindowStorageSync('hiven-quick-editor', useQuickEditorStore.persist, {
  shouldRehydrate: () => {
    try {
      return window.localStorage.getItem('hiven-quick-editor') !== lastKnownDurableRaw
    } catch {
      return true
    }
  },
})
