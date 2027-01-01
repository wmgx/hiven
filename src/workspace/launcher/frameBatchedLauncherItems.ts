import { useCallback, useEffect, useRef, useState } from 'react'
import type { LauncherItem } from './types'

export function useFrameBatchedLauncherItems() {
  const [state, setState] = useState<{ inputIdentity: string | null; items: LauncherItem[] }>({
    inputIdentity: null,
    items: [],
  })
  const pendingRef = useRef<{ inputIdentity: string | null; items: LauncherItem[]; isCurrent?: () => boolean } | null>(null)
  const frameRef = useRef<number | null>(null)

  const apply = useCallback((items: LauncherItem[], inputIdentity: string | null) => {
    setState((current) => (
      current.inputIdentity === inputIdentity &&
      current.items.length === items.length &&
      current.items.every((item, index) => item === items[index])
        ? current
        : { inputIdentity, items }
    ))
  }, [])

  const setItems = useCallback((items: LauncherItem[], inputIdentity: string | null = null) => {
    pendingRef.current = null
    if (frameRef.current !== null) {
      cancelAnimationFrame(frameRef.current)
      frameRef.current = null
    }
    apply(items, inputIdentity)
  }, [apply])

  const setItemsNextFrame = useCallback((items: LauncherItem[], inputIdentity: string, isCurrent?: () => boolean) => {
    pendingRef.current = { inputIdentity, items, isCurrent }
    if (frameRef.current !== null) return
    frameRef.current = requestAnimationFrame(() => {
      frameRef.current = null
      const pending = pendingRef.current
      pendingRef.current = null
      if (pending && (!pending.isCurrent || pending.isCurrent())) apply(pending.items, pending.inputIdentity)
    })
  }, [apply])

  useEffect(() => () => {
    if (frameRef.current !== null) cancelAnimationFrame(frameRef.current)
  }, [])

  return [state.items, state.inputIdentity, setItems, setItemsNextFrame] as const
}
