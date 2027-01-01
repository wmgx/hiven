/**
 * Clipboard History Plugin — Main Surface
 *
 * Host-openable custom-view surface providing:
 * - Search and settings in the host header; type filters above the list
 * - Left panel: grouped clipboard history list
 * - Right panel: preview and metadata for the selected item
 * - Keyboard shortcuts: Enter=paste, Cmd/Ctrl+C=copy selection in preview, Delete=remove
 */

import { useState, useEffect, useLayoutEffect, useCallback, useDeferredValue, useMemo, useRef, type CompositionEvent, type KeyboardEvent, type MouseEvent } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { getPluginHostSdk, type PluginSurfaceProps } from '@hiven/plugin'
import '../style.css'
import {
  Button,
  ContextMenu,
  Menu,
  IconButton,
  SearchField,
  ValueChip,
  ActionBar,
  ShortcutKey,
  SurfaceActionButton,
  SurfaceHeaderActions, SurfaceHeaderField,
  SurfaceStatus,
  useLocalEscapeLayer,
  useImeKeyboard,
  useSurfaceActions,
  type MenuItemSpec,
  type SurfaceActionDefinition,
} from '@hiven/plugin-ui'
import {
  SurfaceEmptyState,
  SurfaceList,
  SurfacePreview,
} from './ClipboardHistoryPrimitives'
import { SettingsIcon } from '@hiven/plugin-ui/icons'
import { Check, ChevronDown, ListFilter } from 'lucide-react'
import type { ClipboardHistorySettings } from '../settings/model'
import { CLIPBOARD_IMAGE_OCR_VERSION, type ClipboardHistoryItem } from '../storage/clipboardHistoryTypes'
import type { ClipboardHistorySearchMatchMode } from '../storage/clipboardHistorySearch'
import {
  getClipboardHistoryCopiedSince,
  getClipboardHistoryLocalDayKey,
  type ClipboardHistoryTimeRange,
} from '../storage/clipboardHistoryTimeRange'
import { subscribeCachedIndex } from '../storage/clipboardHistoryCache'
import { createClipboardHistoryRepository } from '../storage/clipboardHistoryRepository'
import { readMatchingHistoryPage } from './clipboardHistoryPageReader'
import {
  getClipboardHistorySearchDebounceMs,
  getClipboardHistorySearchPresentation,
  type ClipboardHistorySearchLoadState,
} from './clipboardHistorySearchPresentation'
import { createHistoryPointerIntent } from './historyPointerIntent'
import { createHistoryOpenSession, resetHistoryOpenSession } from './historyOpenSession'
import { createHistoryCopyLifecycle } from './historyCopyLifecycle'
import {
  getClipboardHistoryShortcuts,
  observeClipboardHistoryShortcutFocus,
  readClipboardHistoryShortcutFocus,
  type ClipboardHistoryShortcutFocus,
} from './clipboardHistoryShortcuts'
import {
  ClipboardHistoryItemRow,
  ClipboardHistoryMetadata,
  ClipboardHistoryPreviewContent,
  type ClipboardHistoryMatchNavigator,
} from './ClipboardHistoryPreview'

import { FavoriteEditor } from './FavoriteEditor'
import { useFavoriteEditor } from './useFavoriteEditor'
import { groupItemsByDay } from './clipboardHistoryGrouping'

const HISTORY_PAGE_SIZE = 100
const LOAD_MORE_THRESHOLD_ROWS = 12

function appendNewItems(existing: ClipboardHistoryItem[], incoming: ClipboardHistoryItem[]): ClipboardHistoryItem[] {
  if (existing.length === 0) return incoming
  const seen = new Set(existing.map((item) => item.id))
  return [...existing, ...incoming.filter((item) => !seen.has(item.id))]
}

type FilterKind = 'all' | 'text' | 'image' | 'files' | 'frequent' | 'favorite'

function initialFilter(surfaceId: string): FilterKind {
  if (surfaceId === 'text' || surfaceId === 'image' || surfaceId === 'files' || surfaceId === 'frequent' || surfaceId === 'favorite') return surfaceId
  return 'all'
}

type AppliedHistorySearch = {
  key: string
  query: string
  matchMode: ClipboardHistorySearchMatchMode
  filter: FilterKind
}

export function ClipboardHistorySurface(props: PluginSurfaceProps<ClipboardHistorySettings>) {
  const { host, locale, t, settings } = props

  const repository = useMemo(
    () => createClipboardHistoryRepository(host.storage),
    [host.storage]
  )

  const [items, setItems] = useState<ClipboardHistoryItem[]>([])
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selectedIds, setSelectedIds] = useState<string[]>([])
  const selectionAnchor = useRef<string | null>(null)
  const [query, setQuery] = useState('')
  // Telemetry: when this browsing session opened (mount or a genuine reopen); cleared once the first list lands.
  const openStartedAtRef = useRef<number | null>(performance.now())
  // IME: while composing, keep searching with the text from before composition started.
  const [composingFrom, setComposingFrom] = useState<string | null>(null)
  const [searchMatchMode, setSearchMatchMode] = useState<ClipboardHistorySearchMatchMode>('literal')
  const [pasteNotice, setPasteNotice] = useState<string | null>(null)
  const pasteNoticeGenerationRef = useRef(0)
  const [copyLifecycle] = useState(createHistoryCopyLifecycle)
  const matchNavigatorRef = useRef<ClipboardHistoryMatchNavigator | null>(null)
  const [filter, setFilter] = useState<FilterKind>(() => initialFilter(props.surfaceId))
  const [timeRange, setTimeRange] = useState<ClipboardHistoryTimeRange>('all')
  const [localDayAnchor, setLocalDayAnchor] = useState(() => Date.now())
  const copiedSince = useMemo(
    () => getClipboardHistoryCopiedSince(timeRange, localDayAnchor),
    [timeRange, localDayAnchor],
  )
  const [fullTextSearchState, setFullTextSearchState] = useState<ClipboardHistorySearchLoadState>('loading')
  const [appliedSearch, setAppliedSearch] = useState<AppliedHistorySearch | null>(null)
  const {
    deliveryFeedbackOwner: hostDeliveryFeedbackOwner,
    subscribeLeaveIntent: hostSubscribeLeaveIntent,
  } = host
  const hostTelemetryRef = useRef(host.telemetry)
  useLayoutEffect(() => {
    hostTelemetryRef.current = host.telemetry
  }, [host.telemetry])
  useLayoutEffect(() => {
    const unsubscribeOwner = hostDeliveryFeedbackOwner?.subscribeInvalidation(copyLifecycle.cancel)
    const unsubscribeLeave = hostSubscribeLeaveIntent?.(copyLifecycle.cancel)
    return () => {
      copyLifecycle.cancel()
      unsubscribeOwner?.()
      unsubscribeLeave?.()
    }
  }, [copyLifecycle, hostDeliveryFeedbackOwner, hostSubscribeLeaveIntent])
  const [shortcutFocus, setShortcutFocus] = useState<ClipboardHistoryShortcutFocus>({
    withinSurface: false, nativeButton: false, editing: false,
  })
  const containerRef = useRef<HTMLDivElement>(null)
  const [pointerIntent] = useState(createHistoryPointerIntent)
  const [pointerHover, setPointerHover] = useState(false)
  const suspendPointerHover = useCallback(() => { pointerIntent.suspend(); setPointerHover(false) }, [pointerIntent])
  useEffect(() => {
    window.addEventListener('focus', suspendPointerHover)
    window.addEventListener('blur', suspendPointerHover)
    window.addEventListener('pageshow', suspendPointerHover)
    document.addEventListener('visibilitychange', suspendPointerHover)
    return () => {
      window.removeEventListener('focus', suspendPointerHover)
      window.removeEventListener('blur', suspendPointerHover)
      window.removeEventListener('pageshow', suspendPointerHover)
      document.removeEventListener('visibilitychange', suspendPointerHover)
    }
  }, [suspendPointerHover])
  const searchRef = useRef<HTMLInputElement>(null)
  const moreMenuRef = useRef<HTMLButtonElement>(null)
  const imeKeyDown = useImeKeyboard()
  const pendingDeletesRef = useRef(new Set<string>())
  const frequentThreshold = settings.frequentPasteThreshold ?? 3
  useLayoutEffect(() => {
    pasteNoticeGenerationRef.current += 1
    setPasteNotice(null)
    return () => { pasteNoticeGenerationRef.current += 1 }
  }, [query, searchMatchMode, selectedId, selectedIds, filter, timeRange, host, settings.enabled])
  useEffect(() => {
    const surface = containerRef.current
    if (surface) return observeClipboardHistoryShortcutFocus(surface, setShortcutFocus)
  }, [])

  const [refreshEpoch, setRefreshEpoch] = useState(0)
  const [nextCursor, setNextCursor] = useState<string | undefined>()
  /** Pages already appended to the list; a refresh re-reads this many so scrolling is not lost. */
  const pagesLoadedRef = useRef(1)
  const loadMoreAbortRef = useRef<AbortController | null>(null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [loadMoreFailed, setLoadMoreFailed] = useState(false)
  // Deferred so typing stays responsive while the list re-reads.
  const desiredQuery = useDeferredValue(composingFrom ?? query).trim()
  const desiredFilter = filter
  const criteriaKey = JSON.stringify([
    desiredQuery, searchMatchMode, desiredFilter, frequentThreshold, copiedSince ?? null,
  ])
  const requestKey = JSON.stringify([criteriaKey])
  const searchPresentation = getClipboardHistorySearchPresentation({
    desiredKey: requestKey,
    appliedKey: appliedSearch?.key,
    loadState: fullTextSearchState,
  })
  const resultsActionBlocked = searchPresentation.actionsBlocked
  const resultsActionableRef = useRef(false)
  resultsActionableRef.current = !resultsActionBlocked
  const appliedQuery = appliedSearch?.query ?? ''
  const appliedSearchMatchMode = appliedSearch?.matchMode ?? 'literal'
  const appliedFilter = appliedSearch?.filter ?? desiredFilter
  const pageGeneration = useRef(0)
  const lastSettledCriteriaKeyRef = useRef<string | undefined>(undefined)
  const lastRequestedCriteriaKeyRef = useRef<string | undefined>(undefined)
  useLayoutEffect(() => {
    copyLifecycle.cancel()
  }, [requestKey, refreshEpoch, selectedId, selectedIds, copyLifecycle])
  const refreshPage = useCallback(() => {
    setLoadMoreFailed(false)
    setFullTextSearchState('loading')
    setRefreshEpoch((value) => value + 1)
  }, [])
  const clearPage = useCallback(() => {
    setSelectedIds([])
    selectionAnchor.current = null
    pageGeneration.current += 1
    pagesLoadedRef.current = 1
    setLoadMoreFailed(false)
    setFullTextSearchState('loading')
    setRefreshEpoch((value) => value + 1)
  }, [])
  const syncLocalDay = useCallback(() => {
    const now = Date.now()
    if (getClipboardHistoryLocalDayKey(now) !== getClipboardHistoryLocalDayKey(localDayAnchor)) {
      setLocalDayAnchor(now)
      return true
    }
    return false
  }, [localDayAnchor])
  const resetPage = useCallback(() => {
    syncLocalDay()
    clearPage()
  }, [clearPage, syncLocalDay])
  const changeSearchQuery = useCallback((value: string) => {
    if (composingFrom === null && value.trim() !== desiredQuery) resetPage()
    setQuery(value)
  }, [composingFrom, desiredQuery, resetPage])
  const startSearchComposition = useCallback((event: CompositionEvent<HTMLInputElement>) => {
    imeKeyDown.onCompositionStart()
    setComposingFrom(event.currentTarget.value)
  }, [imeKeyDown])
  const endSearchComposition = useCallback((event: CompositionEvent<HTMLInputElement>) => {
    imeKeyDown.onCompositionEnd()
    const value = event.currentTarget.value
    setComposingFrom(null)
    if (value.trim() !== desiredQuery) resetPage()
    setQuery(value)
  }, [desiredQuery, imeKeyDown, resetPage])
  const toggleSearchMatchMode = useCallback(() => {
    resetPage()
    setSearchMatchMode((current) => current === 'literal' ? 'all-terms' : 'literal')
  }, [resetPage])
  const changeFilter = useCallback((value: string) => {
    const next = value as FilterKind
    resetPage()
    setFilter(next)
  }, [resetPage])
  const changeTimeRange = useCallback((value: string) => {
    resetPage()
    setTimeRange(value as ClipboardHistoryTimeRange)
  }, [resetPage])
  useLayoutEffect(() => {
    const generation = ++pageGeneration.current
    suspendPointerHover()
    loadMoreAbortRef.current?.abort()
    loadMoreAbortRef.current = null
    setLoadingMore(false)
    const controller = new AbortController()
    const owner = hostDeliveryFeedbackOwner
    const current = () => generation === pageGeneration.current && !controller.signal.aborted && owner?.isCurrent() !== false
    setFullTextSearchState('loading')
    const requestedQuery = desiredQuery
    const requestedMatchMode = searchMatchMode
    const requestedFilter = desiredFilter
    const requestedKey = requestKey
    // A refresh re-reads every page already on screen; new criteria start from the first page.
    const depth = pagesLoadedRef.current
    const debounceMs = getClipboardHistorySearchDebounceMs(
      lastSettledCriteriaKeyRef.current,
      lastRequestedCriteriaKeyRef.current,
      criteriaKey,
    )
    lastRequestedCriteriaKeyRef.current = criteriaKey
    const timer = window.setTimeout(() => {
      const searchStartedAt = performance.now()
      void (async () => {
        let cursor: string | undefined
        let loaded: ClipboardHistoryItem[] = []
        let pages = 0
        do {
          const page = await readMatchingHistoryPage((next) => repository.getPage({
            query: requestedQuery, matchMode: requestedMatchMode,
            filter: requestedFilter === 'favorite' ? 'favorites' : requestedFilter,
            frequentThreshold, copiedSince, cursor: next, limit: HISTORY_PAGE_SIZE, signal: controller.signal,
          }), cursor, controller.signal, () => {})
          loaded = appendNewItems(loaded, page.items)
          cursor = page.nextCursor
          pages += 1
        } while (cursor && pages < depth)
        return { items: loaded, nextCursor: cursor, pages }
      })()
        .then((page) => {
          if (!current()) return
          const settledAt = performance.now()
          const telemetryDetails = { pages: page.pages, items: page.items.length, hasQuery: Boolean(requestedQuery), filter: requestedFilter }
          hostTelemetryRef.current?.trackLatency(requestedQuery ? 'search' : 'list.read', settledAt - searchStartedAt, telemetryDetails)
          if (openStartedAtRef.current !== null) {
            hostTelemetryRef.current?.trackLatency('open.first-list', settledAt - openStartedAtRef.current, telemetryDetails)
            openStartedAtRef.current = null
          }
          pagesLoadedRef.current = page.pages
          setItems(page.items)
          setNextCursor(page.nextCursor)
          lastSettledCriteriaKeyRef.current = criteriaKey
          setAppliedSearch({
            key: requestedKey,
            query: requestedQuery,
            matchMode: requestedMatchMode,
            filter: requestedFilter,
          })
          setSelectedId((selected) => page.items.some((item) => item.id === selected) ? selected : page.items[0]?.id ?? null)
          setFullTextSearchState('idle')
        }).catch(() => {
          if (!current()) return
          setFullTextSearchState('error')
        })
    }, debounceMs)
    const unsubscribe = owner?.subscribeInvalidation(() => controller.abort())
    return () => { controller.abort(); window.clearTimeout(timer); unsubscribe?.() }
  }, [repository, requestKey, criteriaKey, refreshEpoch, settings.enabled, hostDeliveryFeedbackOwner, suspendPointerHover, desiredQuery, searchMatchMode, desiredFilter, frequentThreshold, copiedSince])

  const loadMore = useCallback(() => {
    if (!nextCursor || loadMoreAbortRef.current || fullTextSearchState !== 'idle' || resultsActionBlocked) return
    const generation = pageGeneration.current
    const owner = host.deliveryFeedbackOwner
    const controller = new AbortController()
    loadMoreAbortRef.current = controller
    setLoadingMore(true)
    setLoadMoreFailed(false)
    const current = () => generation === pageGeneration.current && !controller.signal.aborted && owner?.isCurrent() !== false
    void readMatchingHistoryPage((cursor) => repository.getPage({
      query: appliedQuery, matchMode: appliedSearchMatchMode,
      filter: appliedFilter === 'favorite' ? 'favorites' : appliedFilter,
      frequentThreshold, copiedSince, cursor, limit: HISTORY_PAGE_SIZE, signal: controller.signal,
    }), nextCursor, controller.signal, () => {})
      .then((page) => {
        if (!current()) return
        pagesLoadedRef.current += 1
        setItems((previous) => appendNewItems(previous, page.items))
        setNextCursor(page.nextCursor)
      })
      .catch(() => { if (current()) setLoadMoreFailed(true) })
      .finally(() => {
        if (loadMoreAbortRef.current !== controller) return
        loadMoreAbortRef.current = null
        setLoadingMore(false)
      })
  }, [appliedFilter, appliedQuery, appliedSearchMatchMode, copiedSince, frequentThreshold, fullTextSearchState, host.deliveryFeedbackOwner, nextCursor, repository, resultsActionBlocked])

  useEffect(() => {
    const refreshVisibleDay = () => {
      if (syncLocalDay()) clearPage()
      else refreshPage()
    }
    const unsubscribe = subscribeCachedIndex(refreshVisibleDay)
    const onFocus = () => refreshVisibleDay()
    window.addEventListener('focus', onFocus)
    window.addEventListener('pageshow', onFocus)
    return () => {
      unsubscribe()
      window.removeEventListener('focus', onFocus)
      window.removeEventListener('pageshow', onFocus)
    }
  }, [clearPage, refreshPage, syncLocalDay])

  useEffect(() => {
    // The search lives in the host header and stays mounted while results load.
    const frame = requestAnimationFrame(() => searchRef.current?.focus())
    // WKWebView does not always flip visibilityState when the window is hidden and
    // shown again, so also recover focus whenever the window becomes key with
    // nothing focused (dialogs and editors keep their own focus).
    // A retained window is shown again without remounting: whatever held focus
    // last time (a row, the list) must not keep it. Only another text field
    // (favorite editor) or an open dialog keeps its own focus.
    const onWindowFocus = () => {
      const active = document.activeElement
      if (active instanceof HTMLElement && active !== searchRef.current
        && (active.closest('[role="dialog"]') || active.matches('input, textarea, select, [contenteditable="true"]'))) return
      searchRef.current?.focus()
    }
    window.addEventListener('focus', onWindowFocus)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('focus', onWindowFocus)
    }
  }, [settings.enabled])

  // Repository pages already apply the complete query and category. Never scan
  // every historical body into UI memory or filter only a local preview.
  const filteredItems = items

  useEffect(() => {
    setSelectedId((current) => {
      if (resultsActionBlocked) return current
      if (filteredItems.length === 0) return null
      if (current && filteredItems.some((item) => item.id === current)) return current
      return filteredItems[0].id
    })
  }, [filteredItems, resultsActionBlocked])

  const selectedItem = useMemo(
    () => filteredItems.find((i) => i.id === selectedId) ?? null,
    [filteredItems, selectedId]
  )

  const shortcutHints = getClipboardHistoryShortcuts({
    hasSelection: Boolean(selectedItem),
    loading: resultsActionBlocked,
    enabled: true,
    focus: shortcutFocus,
  })

  const [selectedFullItem, setSelectedFullItem] = useState<ClipboardHistoryItem | null>(null)
  // A selection change renders before the previous read's effect is cleaned up.
  const matchingFullItem = selectedFullItem?.id === selectedItem?.id && selectedFullItem?.hash === selectedItem?.hash
    ? selectedFullItem : null
  const previewItem = useMemo(() => selectedItem?.kind === 'text' && selectedItem.text
    ? selectedItem : matchingFullItem && selectedItem
      ? { ...matchingFullItem, deletedAt: selectedItem.deletedAt, purgeAfter: selectedItem.purgeAfter }
      : selectedItem, [matchingFullItem, selectedItem])

  const previewImage = previewItem?.kind === 'image' ? previewItem : null
  const pendingOcrUpgradesRef = useRef(new Set<string>())
  useEffect(() => {
    const item = previewImage
    const imageAnalysis = host.imageAnalysis
    if (item?.kind !== 'image' || !imageAnalysis || !item.blobId || item.ocrVersion === undefined
      || item.ocrVersion >= CLIPBOARD_IMAGE_OCR_VERSION || pendingOcrUpgradesRef.current.has(item.id)) return
    pendingOcrUpgradesRef.current.add(item.id)
    let current = true
    void host.storage.blob.get(item.blobId).then(async (bytes) => {
      if (!bytes) return
      const result = await imageAnalysis.recognizeText(bytes)
      const sensitive = getPluginHostSdk().kits.content.detectContent(result.text)
        .some((entry) => entry.kind === 'secret' || entry.kind === 'secret-like')
      const updated = await repository.setImageOcrResult(item.id, sensitive ? '' : result.text, result.lines, CLIPBOARD_IMAGE_OCR_VERSION)
      if (current && updated && host.deliveryFeedbackOwner?.isCurrent() !== false) setSelectedFullItem(updated)
    }).catch(() => {}).finally(() => { pendingOcrUpgradesRef.current.delete(item.id) })
    return () => { current = false }
  }, [host.deliveryFeedbackOwner, host.imageAnalysis, host.storage.blob, previewImage, repository])

  useEffect(() => {
    if (!selectedId) {
      setSelectedFullItem(null)
      return
    }
    let cancelled = false
    const owner = host.deliveryFeedbackOwner
    const unsubscribe = owner?.subscribeInvalidation(() => { cancelled = true })
    setSelectedFullItem(null)
    void repository.getItem(selectedId).then((item) => {
      if (!cancelled && owner?.isCurrent() !== false && item) {
        setSelectedFullItem(item)
      }
    }).catch(() => { /* The current row can still be retried by its explicit action. */ })
    return () => { cancelled = true; unsubscribe?.() }
  }, [selectedId, repository, appliedFilter, selectedItem?.hash, host.deliveryFeedbackOwner])

  const groupedItems = useMemo(() => {
    // Frequent / favorite use their own sort; do not re-bucket by day.
    if (appliedFilter === 'frequent' || appliedFilter === 'favorite') {
      return [{ label: '', items: filteredItems }]
    }
    return groupItemsByDay(filteredItems, locale, t)
  }, [filteredItems, appliedFilter, locale, t])

  type VirtualRow =
    | { type: 'group-header'; label: string }
    | { type: 'item'; item: ClipboardHistoryItem }

  const flatRows = useMemo<VirtualRow[]>(() => {
    const rows: VirtualRow[] = []
    for (const group of groupedItems) {
      if (group.label) {
        rows.push({ type: 'group-header', label: group.label })
      }
      for (const item of group.items) {
        rows.push({ type: 'item', item })
      }
    }
    return rows
  }, [groupedItems])

  const listRef = useRef<HTMLDivElement>(null)
  const [openSession] = useState(() => createHistoryOpenSession(document.visibilityState))
  useEffect(() => {
    let focusFrame: number | undefined
    const onVisibilityChange = () => {
      if (!openSession.visibilityChanged(document.visibilityState)) return
      // A standalone surface window is retained while hidden. A genuine reopen
      // starts a fresh browsing session without treating ordinary blur, dialogs,
      // or an internal preview return as a new open.
      setSearchMatchMode('literal')
      openStartedAtRef.current = performance.now()
      resetHistoryOpenSession({
        invalidatePasteNotice: () => { pasteNoticeGenerationRef.current += 1 },
        clearPasteNotice: () => setPasteNotice(null),
        clearSelection: () => { setSelectedId(null); setSelectedIds([]); selectionAnchor.current = null },
        resetPage: () => { pagesLoadedRef.current = 1 },
        clearNextCursor: () => setNextCursor(undefined),
        resetScroll: () => listRef.current?.scrollTo({ top: 0 }),
        clearDomSelection: () => window.getSelection()?.removeAllRanges(),
        suspendPointerHover,
        refreshPage,
        focusSearch: () => { focusFrame = requestAnimationFrame(() => searchRef.current?.focus()) },
      })
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      if (focusFrame !== undefined) cancelAnimationFrame(focusFrame)
    }
  }, [openSession, refreshPage, suspendPointerHover])
  const selectRange = useCallback((id: string) => {
    const anchor = selectionAnchor.current ?? selectedId ?? id
    selectionAnchor.current = anchor
    const from = filteredItems.findIndex((item) => item.id === anchor)
    const to = filteredItems.findIndex((item) => item.id === id)
    if (from >= 0 && to >= 0) setSelectedIds(filteredItems.slice(Math.min(from, to), Math.max(from, to) + 1).map((item) => item.id))
    setSelectedId(id)
  }, [filteredItems, selectedId])
  const selectListItem = useCallback((id: string, event: MouseEvent) => {
    if (event.shiftKey) selectRange(id)
    else if (event.metaKey || event.ctrlKey) {
      const ids = selectedIds.length ? selectedIds : selectedId ? [selectedId] : []
      const next = ids.includes(id) ? ids.filter((value) => value !== id) : [...ids, id]
      setSelectedIds(next)
      selectionAnchor.current = id
      setSelectedId(next.includes(id) ? id : next.at(-1) ?? id)
    } else {
      setSelectedIds([])
      selectionAnchor.current = id
      setSelectedId(id)
    }
    containerRef.current?.focus({ preventScroll: true })
  }, [selectRange, selectedId, selectedIds])

  const resetBrowser = useCallback(() => {
    setQuery('')
    setSelectedIds([])
    selectionAnchor.current = null
    setSearchMatchMode('literal')
    setFilter('all')
    setTimeRange('all')
    setSelectedId(items[0]?.id ?? null)
    if (listRef.current) listRef.current.scrollTop = 0
    window.getSelection()?.removeAllRanges()
  }, [items])

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual returns stateful closures; React Compiler is not enabled in this repo.
  const virtualizer = useVirtualizer({
    count: flatRows.length,
    getScrollElement: () => listRef.current,
    estimateSize: (index) => flatRows[index].type === 'group-header' ? 28 : 44,
    overscan: 8,
  })

  // Scroll loading: ask for the next page once the viewport nears the end of the list.
  const lastVisibleRow = virtualizer.getVirtualItems().at(-1)?.index ?? -1
  useEffect(() => {
    if (lastVisibleRow >= 0 && lastVisibleRow >= flatRows.length - LOAD_MORE_THRESHOLD_ROWS) loadMore()
  }, [flatRows.length, lastVisibleRow, loadMore])

  const actionItems = useCallback((item: ClipboardHistoryItem) => selectedIds.length > 1 && selectedIds.includes(item.id)
    ? filteredItems.filter((entry) => selectedIds.includes(entry.id)) : [item], [filteredItems, selectedIds])
  const selectedItems = selectedItem ? actionItems(selectedItem) : []
  const multiple = selectedItems.length > 1
  const selectionHasNonText = multiple && selectedItems.every((item) => item.kind !== 'text')
  // Mixed selections join only their text; the footer says so before the user acts.
  const skippedCount = multiple ? selectedItems.filter((item) => item.kind !== 'text').length : 0
  const readActionItems = useCallback(async (item: ClipboardHistoryItem, isCurrent: () => boolean) => {
    const picked = actionItems(item)
    if (selectedIds.length > 1 && selectedIds.includes(item.id) && picked.length !== selectedIds.length) throw new Error('error.loadFailed')
    const selection = picked.length > 1 ? picked.filter((entry) => entry.kind === 'text') : picked
    if (selection.length === 0) {
      void host.notify?.toast({ level: 'info', message: t('selection.textOnly') })
      throw new Error('cancelled')
    }
    const full = await Promise.all(selection.map(async (entry) => {
      const value = await repository.getItem(entry.id)
      if (!value || value.hash !== entry.hash) throw new Error('error.loadFailed')
      return value
    }))
    if (!isCurrent() || !resultsActionableRef.current) throw new Error('cancelled')
    return full
  }, [actionItems, repository, selectedIds, host, t])
  const joinedText = (full: ClipboardHistoryItem[]) => {
    const text = full.map((item) => item.kind === 'text' ? item.text : '').join('\n')
    if (new TextEncoder().encode(text).byteLength > 1024 * 1024) throw new Error('selection.tooLarge')
    return text
  }
  const actionError = useCallback((error: unknown, fallback: string) => t(error instanceof Error &&
    ['selection.textOnly', 'selection.tooLarge', 'error.loadFailed'].includes(error.message) ? error.message : fallback), [t])

  const handlePaste = useCallback(async (item: ClipboardHistoryItem, plainTextOnly = false) => {
    if (!resultsActionableRef.current || (plainTextOnly && item.kind !== 'text')) return
    const generation = ++pasteNoticeGenerationRef.current
    setPasteNotice(null)
    try {
      const fullItems = await readActionItems(item, () => generation === pasteNoticeGenerationRef.current && host.deliveryFeedbackOwner?.isCurrent() !== false)
      const fullItem = fullItems[0]
      let result
      if (fullItem.kind === 'text') {
        result = await host.paste.pasteText(fullItems.length > 1 ? joinedText(fullItems) : fullItem.text)
      } else if (fullItem.kind === 'image') {
        result = await host.paste.pasteImage(fullItem.blobId)
      } else if (fullItem.kind === 'files') {
        result = await host.paste.pasteFiles(fullItem.paths)
      }
      if (generation !== pasteNoticeGenerationRef.current) return
      if (!result?.ok) {
        if (result && !result.message) return
        setPasteNotice(result?.message ?? t('error.pasteFailed'))
        return
      }
      // Persist paste count for Frequent tab (window closes; next open reads storage/cache).
      for (const entry of fullItems) void repository.recordPaste(entry.id).catch(() => {})
      resetBrowser()
      host.complete()
    } catch (error) {
      if (generation === pasteNoticeGenerationRef.current && !(error instanceof Error && error.message === 'cancelled')) setPasteNotice(actionError(error, 'error.pasteFailed'))
    }
  }, [actionError, host, t, repository, resetBrowser, readActionItems])
  const runPrimaryPaste = useCallback(async (item: ClipboardHistoryItem) => {
    if (!resultsActionableRef.current) return
    await handlePaste(item)
  }, [handlePaste])

  const handleCopy = useCallback(async (item: ClipboardHistoryItem) => {
    if (!resultsActionableRef.current) return
    pasteNoticeGenerationRef.current += 1
    setPasteNotice(null)
    const submission = copyLifecycle.begin(() => host.deliveryFeedbackOwner?.isCurrent() !== false)
    try {
      const fullItems = await readActionItems(item, submission.isCurrent)
      const fullItem = fullItems[0]
      if (fullItem.kind === 'text') {
        await host.clipboard.writeText(fullItems.length > 1 ? joinedText(fullItems) : fullItem.text, { signal: submission.signal })
      } else if (fullItem.kind === 'image') {
        await host.clipboard.writeImage(fullItem.blobId, { signal: submission.signal })
      } else {
        await host.clipboard.writeFiles(fullItem.paths, { signal: submission.signal })
      }
      if (!submission.isCurrent()) return
      submission.commit()
      resetBrowser()
      host.complete()
    } catch (error) {
      if (submission.isCurrent()) host.showMessage(actionError(error, 'error.copyFailed'), 'error')
    } finally {
      submission.finish()
    }
  }, [actionError, copyLifecycle, host, resetBrowser, readActionItems])

  const applyItemUpdate = useCallback((updated: ClipboardHistoryItem) => {
    setItems((current) =>
      current.map((entry) => {
        if (entry.id !== updated.id) return entry
        // Keep list-friendly payloads (preview / empty text) when full item is loaded.
        if (entry.kind === 'text' && updated.kind === 'text') {
          return {
            ...updated,
            text: '',
            preview: updated.preview,
          }
        }
        if (entry.kind === 'image' && updated.kind === 'image') {
          return {
            ...updated,
            blobId: updated.blobId || entry.blobId,
            previewBlobId: updated.previewBlobId || entry.previewBlobId,
          }
        }
        if (entry.kind === 'files' && updated.kind === 'files') {
          return {
            ...updated,
            paths: updated.paths.length > 0 ? updated.paths : entry.paths,
            fileNames: updated.fileNames.length > 0 ? updated.fileNames : entry.fileNames,
          }
        }
        return updated
      }),
    )
    setSelectedFullItem((current) => (current?.id === updated.id ? updated : current))
  }, [])

  const favoriteEditor = useFavoriteEditor(repository, host, t, applyItemUpdate, selectedId)
  const { open: openFavoriteDraft, flush: flushFavoriteDraft } = favoriteEditor
  const openFavoriteEditor = useCallback((item: ClipboardHistoryItem) => {
    if (!resultsActionableRef.current) return
    setSelectedId(item.id)
    openFavoriteDraft(item)
  }, [openFavoriteDraft])
  const handleFavoriteClick = useCallback((item: ClipboardHistoryItem) => {
    if (!resultsActionableRef.current) return
    flushFavoriteDraft()
    void repository.setFavorite(item.id, !item.isFavorite).then(updated => {
      if (!updated) throw new Error('unavailable')
      applyItemUpdate(updated)
      if (updated.isFavorite) void host.notify?.toast({ level: 'success', message: t('message.favorited'),
        action: { label: t('action.edit'), run: () => openFavoriteEditor(updated) },
      })
    }).catch(() => host.showMessage(t('error.favoriteFailed'), 'error'))
  }, [repository, applyItemUpdate, host, t, flushFavoriteDraft, openFavoriteEditor])

  const handleCopyField = async (value: string) => {
    if (!resultsActionableRef.current) return
    const submission = copyLifecycle.begin(() => host.deliveryFeedbackOwner?.isCurrent() !== false)
    if (!submission.isCurrent()) return
    try {
      await host.clipboard.writeText(value, { signal: submission.signal })
      if (submission.isCurrent()) host.showMessage(t('message.copied'), 'success')
    } catch {
      if (submission.isCurrent()) host.showMessage(t('error.copyFailed'), 'error')
    } finally { submission.finish() }
  }

  const handleDelete = useCallback(async (id: string) => {
    if (!resultsActionableRef.current || pendingDeletesRef.current.has(id)) return
    try {
      await repository.deleteItem(id)
      refreshPage()
      pendingDeletesRef.current.add(id)
      let restored = false
      void host.notify?.toast({
        level: 'success', message: t('message.deleted.toast'), durationMs: 5000,
        action: { label: t('message.undo'), run: async () => {
          const item = await repository.restoreItem(id)
          if (!item) throw new Error('unavailable')
          restored = true
          refreshPage()
          setSelectedId(id)
        } },
      }).then(async () => {
        pendingDeletesRef.current.delete(id)
        if (!restored) await repository.purgeTrashItem(id)
      }).catch(() => host.showMessage(t('retention.failed'), 'error'))
    } catch { host.showMessage(t('retention.failed'), 'error') }
  }, [repository, refreshPage, host, t])

  const itemContextMenuItems = useCallback((item: ClipboardHistoryItem): MenuItemSpec[] => [
    { key: 'paste', label: t('action.paste'), onSelect: () => void handlePaste(item) },
    ...(item.kind === 'text' ? [
      { key: 'plainPaste', label: t('action.pastePlain'), onSelect: () => void handlePaste(item, true) },
    ] : []),
    { key: 'copy', label: t('action.copy'), onSelect: () => void handleCopy(item) },
    { key: 'favorite', label: item.isFavorite ? t('action.unfavorite') : t('action.favorite'), onSelect: () => handleFavoriteClick(item) },
    ...(item.isFavorite ? [{ key: 'editFavorite', label: t('action.editFavoriteInfo'), onSelect: () => openFavoriteEditor(item) }] : []),
    { key: 'delete', label: t('action.delete'), danger: true, onSelect: () => handleDelete(item.id) },
  ], [handlePaste, handleCopy, handleFavoriteClick, handleDelete, openFavoriteEditor, t])

  const handleReturnToLauncher = useCallback(async (item: ClipboardHistoryItem) => {
    if (!resultsActionableRef.current) return
    const generation = ++pasteNoticeGenerationRef.current
    setPasteNotice(null)
    try {
      const full = await readActionItems(item, () => generation === pasteNoticeGenerationRef.current && host.deliveryFeedbackOwner?.isCurrent() !== false)
      const first = full[0]
      const object = first.kind === 'text' ? { kind: 'text' as const, text: joinedText(full) }
        : first.kind === 'image' ? { kind: 'image' as const, blobId: first.blobId, contentType: first.contentType, width: first.width, height: first.height }
          : { kind: 'files' as const, paths: first.paths, fileNames: first.fileNames }
      if (!await host.returnToLauncherWithObject(object)) throw new Error('error.returnFailed')
    } catch (error) {
      if (generation === pasteNoticeGenerationRef.current) setPasteNotice(actionError(error, 'error.returnFailed'))
    }
  }, [actionError, host, readActionItems])
  useLocalEscapeLayer({
    open: selectedIds.length > 0,
    triggerRef: containerRef,
    popupRef: containerRef,
    owner: host.deliveryFeedbackOwner,
    composingRef: imeKeyDown.isImeComposingRef,
    onDismiss: () => {
      setSelectedIds([])
      selectionAnchor.current = null
    },
  })

  const handleKeyDown = useCallback((e: KeyboardEvent) => {
    if (e.defaultPrevented || imeKeyDown.shouldIgnoreKeyDown(e)) return
    const inFavoriteForm = e.target instanceof Element && Boolean(e.target.closest('.clipboard-history-favorite-form'))
    if (!inFavoriteForm && (e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'e' && selectedItem?.isFavorite) {
      e.preventDefault(); e.stopPropagation(); openFavoriteEditor(selectedItem); return
    }
    if (e.key === 'Escape' && selectedIds.length) {
      e.preventDefault()
      e.stopPropagation()
      setSelectedIds([])
      selectionAnchor.current = null
      return
    }
    if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'g') {
      if (imeKeyDown.shouldIgnoreKeyDown(e)) return
      const target = e.target instanceof Element ? e.target : null
      // Search input focus is intentionally preserved. Editors and transient
      // overlays keep their own native/application key handling.
      if (target?.closest('textarea, [contenteditable]:not([contenteditable="false"]), .monaco-editor, [role="dialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]')) return
      if (matchNavigatorRef.current?.move(e.shiftKey ? -1 : 1)) {
        e.preventDefault()
        e.stopPropagation()
      }
      return
    }
    const focus = readClipboardHistoryShortcutFocus(e.currentTarget as HTMLElement, e.target instanceof Element ? e.target : null, document.activeElement)
    if (focus.nativeButton) return
    if (!selectedItem) return
    const shortcuts = getClipboardHistoryShortcuts({
      hasSelection: true,
      loading: resultsActionBlocked,
      enabled: true,
      focus,
    })
    if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.code === 'KeyP' || e.key.toLowerCase() === 'p')) {
      if (!shortcuts.paste || imeKeyDown.shouldIgnoreKeyDown(e)) return
      e.preventDefault()
      handleFavoriteClick(selectedItem)
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault()
      const index = filteredItems.findIndex((item) => item.id === selectedId)
      const next = filteredItems[Math.max(0, Math.min(filteredItems.length - 1, index + (e.key === 'ArrowDown' ? 1 : -1)))]
      if (!next) return
      if (e.shiftKey) selectRange(next.id)
      else { setSelectedIds([]); selectionAnchor.current = next.id; setSelectedId(next.id) }
      const row = flatRows.findIndex((entry) => entry.type === 'item' && entry.item.id === next.id)
      if (row >= 0) virtualizer.scrollToIndex(row, { align: 'auto' })
    }
  }, [selectedItem, selectedId, filteredItems, flatRows, virtualizer, imeKeyDown, handleFavoriteClick, resultsActionBlocked, selectedIds, selectRange, openFavoriteEditor])

  const actionDisabled = !selectedItem || resultsActionBlocked
  const footerActions: SurfaceActionDefinition[] = favoriteEditor.draft ? [] : [
    {
      id: 'paste', label: t('action.paste'), shortcut: 'enter', disabled: actionDisabled,
      shortcutDisabled: !shortcutHints.paste,
      run: () => { if (selectedItem) return runPrimaryPaste(selectedItem) },
    },
    {
      id: 'paste-plain', label: t('action.pastePlain'), shortcut: 'shift+enter',
      disabled: actionDisabled || selectedItem?.kind !== 'text',
      shortcutDisabled: !shortcutHints.paste || selectedItem?.kind !== 'text',
      run: () => { if (selectedItem) return handlePaste(selectedItem, true) },
    },
    {
      id: 'continue', label: t('action.continue'), shortcut: 'tab',
      disabled: actionDisabled || selectionHasNonText,
      shortcutDisabled: !shortcutHints.returnToLauncher || selectionHasNonText,
      run: () => { if (selectedItem) return handleReturnToLauncher(selectedItem) },
    },
    {
      id: 'copy', label: t('action.copy'), shortcut: 'mod+c', disabled: actionDisabled,
      shortcutDisabled: !shortcutHints.paste,
      run: () => { if (selectedItem) return handleCopy(selectedItem) },
    },
    {
      id: 'delete', label: t('action.delete'), shortcut: 'backspace', shortcutAliases: ['delete', 'mod+backspace'],
      disabled: actionDisabled, shortcutDisabled: !shortcutHints.delete,
      run: () => { if (selectedItem) return handleDelete(selectedItem.id) },
    },
    {
      id: 'more', label: t('action.more'), shortcut: 'mod+k',
      disabled: actionDisabled,
      run: () => { moreMenuRef.current?.click() },
    },
  ]
  useSurfaceActions(footerActions)

  const filterOptionLabel = (checked: boolean, text: string) => (
    <span className="clipboard-history-filter-option">
      <Check size={13} aria-hidden="true" style={{ visibility: checked ? 'visible' : 'hidden' }} />
      {text}
    </span>
  )
  const filterMenuItems: MenuItemSpec[] = [
      { key: 'time-all', label: filterOptionLabel(timeRange === 'all', t('filter.timeAll')), onSelect: () => changeTimeRange('all') },
      { key: 'time-today', label: filterOptionLabel(timeRange === 'today', t('filter.today')), onSelect: () => changeTimeRange('today') },
      { key: 'time-last7Days', label: filterOptionLabel(timeRange === 'last7Days', t('filter.last7Days')), onSelect: () => changeTimeRange('last7Days') },
    { key: 'all-terms', label: filterOptionLabel(searchMatchMode === 'all-terms', t('search.allTerms')), onSelect: toggleSearchMatchMode, closeOnClick: false },
  ]
  const filterActive = (timeRange !== 'all') || searchMatchMode === 'all-terms'
  const filterMenu = (
    <Menu
      items={filterMenuItems}
      trigger={<IconButton
        type="button"
        className="clipboard-history-filter-trigger"
        label={t('filter.options')}
        data-active={filterActive ? 'true' : undefined}
      ><ListFilter size={17} /></IconButton>}
    />
  )

  const renderContent = () => {
    if (searchPresentation.showInitialSkeleton) {
      return (
        <div className="clipboard-history-main">
          <div className="clipboard-history-list-pane">
            <div className="clipboard-history-list" style={{ overflow: 'hidden', flex: 1 }}>
              {Array.from({ length: 7 }, (_, i) => (
                <div key={i} className="clipboard-history-skeleton-item" style={{ animationDelay: `calc(var(--duration-normal) * ${i * 0.4})` }} />
              ))}
            </div>
          </div>
          <div className="clipboard-history-skeleton-preview">
            <div className="clipboard-history-skeleton-bar clipboard-history-skeleton-preview-title" />
            <div className="clipboard-history-skeleton-bar clipboard-history-skeleton-preview-body" />
          </div>
        </div>
      )
    }

    return (
      <>
        <div className="clipboard-history-main">
          <div className="clipboard-history-list-pane">
            <div ref={listRef} className="clipboard-history-list" data-launcher-scrollable aria-busy={fullTextSearchState === 'loading'} style={{ overflow: 'auto', flex: 1 }}
              onScrollCapture={(event) => {
                if (event.target !== event.currentTarget) return
                // WebKit native scrolling can emit scroll without wheel.
                suspendPointerHover()
                if (event.currentTarget.contains(document.activeElement)) containerRef.current?.focus({ preventScroll: true })
              }}>
              <SurfaceList aria-label={t('surface.main.title')} data-launcher-scrollable>
                {filteredItems.length === 0 ? fullTextSearchState === 'loading' ? null : (
                  <SurfaceEmptyState>
                    {fullTextSearchState === 'error'
                        ? t('error.loadFailed')
                      : appliedFilter === 'frequent'
                      ? t('state.emptyFrequent')
                      : appliedFilter === 'favorite'
                        ? t('state.emptyFavorite')
                        : t('state.empty')}
                  </SurfaceEmptyState>
                ) : (
                  <div style={{ height: virtualizer.getTotalSize(), width: '100%', position: 'relative' }}>
                    {virtualizer.getVirtualItems().map((virtualRow) => {
                      const row = flatRows[virtualRow.index]
                      if (row.type === 'group-header') {
                        return (
                          <div
                            key={`group:${row.label}`}
                            className="clipboard-history-group-title"
                            style={{
                              position: 'absolute',
                              top: 0,
                              left: 0,
                              width: '100%',
                              height: `${virtualRow.size}px`,
                              transform: `translateY(${virtualRow.start}px)`,
                            }}
                          >
                            {row.label}
                          </div>
                        )
                      }
                      return (
                        <div
                          key={row.item.id}
                          style={{
                            position: 'absolute',
                            top: 0,
                            left: 0,
                            width: '100%',
                            height: `${virtualRow.size}px`,
                            transform: `translateY(${virtualRow.start}px)`,
                          }}
                        >
                          <ClipboardHistoryItemRow
                            item={row.item}
                            selected={selectedIds.length ? selectedIds.includes(row.item.id) : row.item.id === selectedId}
                            locale={locale}
                            t={t}
                            storage={host.storage}
                            onSelect={selectListItem}
                            onPaste={runPrimaryPaste}
                            onDelete={handleDelete}
                            onFavorite={handleFavoriteClick}
                            menuItems={itemContextMenuItems(row.item)}
                            actionsDisabled={resultsActionBlocked}
                          />
                        </div>
                      )
                    })}
                  </div>
                )}
              </SurfaceList>
            </div>
          </div>

          <ContextMenu
            disabled={!selectedItem || resultsActionBlocked}
            items={previewItem ? itemContextMenuItems(previewItem) : []}
            trigger={
              <SurfacePreview className="clipboard-history-preview" data-launcher-scrollable>
                {/* No placeholder text: it flashes while the selection's full item loads. */}
                {!previewItem ? null : (
                  <>
                    <ClipboardHistoryMetadata key={previewItem.id} item={previewItem} locale={locale} t={t} />
                    <ClipboardHistoryPreviewContent
                      item={previewItem}
                      query={appliedQuery}
                      matchMode={appliedSearchMatchMode}
                      t={t}
                      storage={host.storage}
                      matchNavigatorRef={matchNavigatorRef}
                      onCopyText={(text) => void handleCopyField(text)}
                    />
                    {previewItem.isFavorite && (
                      <div className="clipboard-history-favorite-info" aria-label={t('favorite.info')}>
                        <FavoriteEditor key={previewItem.id} disabled={resultsActionBlocked} editing={Boolean(favoriteEditor.draft)}
                          draft={favoriteEditor.draft ?? { title: previewItem.favoriteTitle ?? '', fields: previewItem.favoriteFields ?? [] }} names={favoriteEditor.names}
                          onChange={draft => favoriteEditor.change(previewItem.id, draft)} onBlur={favoriteEditor.flush} onExit={favoriteEditor.close}
                          onEdit={() => openFavoriteEditor(previewItem)} onCopy={value => void handleCopyField(value)} host={host} t={t} />
                      </div>
                    )}
                  </>
                )}
              </SurfacePreview>
            }
          />
        </div>

        <SurfaceStatus>
          <span role="status">{t(loadingMore ? 'paging.loadingMore' : 'paging.loaded', { count: items.length })}</span>
          {loadMoreFailed && <>
            <span role="alert">{t('error.loadFailed')}</span>
            <Button type="button" onClick={loadMore}>{t('paging.retry')}</Button>
          </>}
          {fullTextSearchState === 'error' && <>
            <span role="alert">{t('error.loadFailed')}</span>
            <Button type="button" onClick={refreshPage}>{t('paging.retry')}</Button>
          </>}
          {!favoriteEditor.draft && multiple && (
            <span role="status">{t('selection.count', { count: selectedItems.length })}{skippedCount > 0 && ` · ${t('selection.skipped', { count: skippedCount })}`}</span>
          )}
          {!favoriteEditor.draft && pasteNotice && (
            <span role="status" style={{ color: 'var(--foreground)' }}>{pasteNotice}</span>
          )}
        </SurfaceStatus>

        {!favoriteEditor.draft && <ActionBar className="clipboard-history-footer-actions">
          {selectedItem?.kind === 'text' && <SurfaceActionButton action={footerActions[1]} variant="ghost" onMouseDown={(event) => event.preventDefault()} />}
          <SurfaceActionButton action={footerActions[0]} variant="primary" onMouseDown={(event) => event.preventDefault()} />
          <Menu align="end" items={selectedItem ? itemContextMenuItems(selectedItem) : []} trigger={
            <Button ref={moreMenuRef} type="button" variant="ghost" disabled={actionDisabled} onMouseDown={(event) => event.preventDefault()}>
              <span>{t('action.more')}</span><ShortcutKey shortcut="mod+k" /><ChevronDown size={12} aria-hidden="true" />
            </Button>
          } />
        </ActionBar>}
      </>
    )
  }

  const surfaceContent = (
    <div
      ref={containerRef}
      className={`clipboard-history-surface${pointerHover ? ' has-pointer-hover' : ''}`}
      onPointerMoveCapture={(event) => setPointerHover(pointerIntent.move(event.screenX, event.screenY, event.pointerType))}
      onPointerLeave={suspendPointerHover}
      onWheelCapture={suspendPointerHover}
      onKeyDownCapture={suspendPointerHover}
      onKeyDown={handleKeyDown}
      tabIndex={-1}
    >
      <SurfaceHeaderField>
        <SearchField
          ref={searchRef}
          data-plugin-surface-autofocus
          data-clipboard-history-search
          autoFocus
          value={query}
          onChange={(e) => changeSearchQuery(e.target.value)}
          onCompositionStart={startSearchComposition}
          onCompositionEnd={endSearchComposition}
          placeholder={t('search.placeholder')}
        />
      </SurfaceHeaderField>
      <SurfaceHeaderActions>
        <ValueChip
          label={t('filter.label')}
          hideLabel
          value={filter}
          options={['all', 'favorite', 'frequent', 'text', 'image', 'files'].map(value => ({ value, label: t(`filter.${value}`) }))}
          onPreview={(value) => changeFilter(String(value) as FilterKind)}
          onChange={(value) => changeFilter(String(value) as FilterKind)}
        />
        {filterMenu}
        <IconButton
          type="button"
          label={t('action.openSettings')}
            onClick={() => host.openSettings({ preserveSurface: true })}
        >
          <SettingsIcon size={17} />
        </IconButton>
      </SurfaceHeaderActions>

      {/* No scanning row while searching: inserting it above the list shifts the whole layout. */}
      {renderContent()}

    </div>
  )

  return surfaceContent
}
