import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PluginSurfaceProps } from '@hiven/plugin'
import type { ClipboardHistoryRepository } from '../storage/clipboardHistoryRepository'
import type { ClipboardHistoryItem, FavoriteField } from '../storage/clipboardHistoryTypes'

export type FavoriteDraft = { title: string; fields: FavoriteField[]; dirty?: boolean; error?: string; savedFields?: FavoriteField[] }

export function useFavoriteEditor(repository: ClipboardHistoryRepository, host: PluginSurfaceProps['host'], t: PluginSurfaceProps['t'], onSaved: (item: ClipboardHistoryItem) => void, selectedId: string | null) {
  const drafts = useRef(new Map<string, FavoriteDraft>())
  const pending = useRef(new Map<string, Promise<void>>())
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [draftSnapshots, setDraftSnapshots] = useState<Record<string, FavoriteDraft>>({})
  const [editingId, setEditingId] = useState<string | null>(null)
  const [lastSelectedId, setLastSelectedId] = useState(selectedId)
  // Moving to another item ends editing; coming back shows the saved fields.
  if (lastSelectedId !== selectedId) {
    setLastSelectedId(selectedId)
    if (editingId !== selectedId) setEditingId(null)
  }
  const [names, setNames] = useState<string[]>([])
  const saveRef = useRef<(id: string) => Promise<void>>(async () => {})
  const syncDraftSnapshot = useCallback((id: string) => {
    const current = drafts.current.get(id)
    if (!current) return
    setDraftSnapshots((prev) => ({ ...prev, [id]: { ...current } }))
  }, [])
  const save = useCallback((id: string): Promise<void> => {
    const running = pending.current.get(id)
    if (running) return running.then(() => saveRef.current(id))
    const draft = drafts.current.get(id)
    if (!draft?.dirty) return Promise.resolve()
    draft.dirty = false
    const missingName = draft.fields.some(field => field.value.trim() && !field.name.trim())
    const fields = draft.fields.flatMap((field, index) => field.value.trim() && !field.name.trim() ? draft.savedFields?.[index] ? [draft.savedFields[index]] : [] : [field])
    const operation = repository.updateFavoriteInfo(id, draft.title, fields).then(item => {
      if (!item?.isFavorite) throw new Error('error.favoriteFailed')
      onSaved(item)
      if (drafts.current.get(id) === draft) { draft.savedFields = item.favoriteFields; draft.error = missingName ? t('favorite.nameRequired') : undefined }
    }).catch(error => {
      const key = error instanceof Error && ['favorite.nameRequired', 'favorite.tooManyFields'].includes(error.message) ? error.message : 'error.favoriteFailed'
      draft.error = t(key)
    }).finally(() => { pending.current.delete(id); syncDraftSnapshot(id) })
    pending.current.set(id, operation)
    return operation
  }, [repository, onSaved, t, syncDraftSnapshot])
  useLayoutEffect(() => {
    saveRef.current = save
  }, [save])
  const flush = useCallback(() => {
    clearTimeout(timer.current)
    for (const id of drafts.current.keys()) void save(id)
  }, [save])
  useEffect(() => { flush() }, [selectedId, flush])
  const {
    subscribeLeaveIntent: hostSubscribeLeaveIntent,
    deliveryFeedbackOwner: hostDeliveryFeedbackOwner,
  } = host
  useEffect(() => {
    const off = hostSubscribeLeaveIntent?.(flush)
    const ownerOff = hostDeliveryFeedbackOwner?.subscribeInvalidation(flush)
    window.addEventListener('pagehide', flush)
    return () => { flush(); off?.(); ownerOff?.(); window.removeEventListener('pagehide', flush) }
  }, [hostSubscribeLeaveIntent, hostDeliveryFeedbackOwner, flush])
  const open = useCallback((item: ClipboardHistoryItem) => {
    if (!drafts.current.has(item.id)) {
      const initial: FavoriteDraft = { title: item.favoriteTitle ?? '', fields: item.favoriteFields ?? [], savedFields: item.favoriteFields ?? [] }
      drafts.current.set(item.id, initial)
      setDraftSnapshots((prev) => ({ ...prev, [item.id]: initial }))
    }
    setEditingId(item.id)
    void repository.getFavoriteFieldNames().then(setNames).catch(() => setNames([]))
  }, [repository])
  const change = (id: string, draft: FavoriteDraft) => {
    const next: FavoriteDraft = { ...draft, dirty: true, error: undefined }
    drafts.current.set(id, next)
    setDraftSnapshots((prev) => ({ ...prev, [id]: next }))
    clearTimeout(timer.current)
    timer.current = setTimeout(() => void save(id), 400)
  }
  return { open, names, flush, close: () => { flush(); setEditingId(null) },
    draft: selectedId && editingId === selectedId ? draftSnapshots[selectedId] : undefined,
    change,
  }
}
