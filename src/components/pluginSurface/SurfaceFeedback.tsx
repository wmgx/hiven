import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { SurfaceError, SurfaceStatus } from '../../ui/SurfaceHeaderActions'
import { useDismissOnUserInteraction } from '../../ui/useDismissOnUserInteraction'
import { useT } from '../../i18n'
import type { PluginNotifyApi } from '../../workspace/pluginTypes'

type Notice = Parameters<PluginNotifyApi['toast']>[0]
type Item = Notice & { id: number; resolve: () => void }

/** Keep undo alive until it settles; expiry never finalizes an in-flight restore. */
export function useSurfaceFeedback() {
  const [items, setItems] = useState<Item[]>([])
  const live = useRef<Item[]>([])
  const runningById = useRef(new Map<number, Promise<void>>())
  const serial = useRef(0)
  const dismiss = useCallback((item: Item) => {
    if (!live.current.includes(item)) return
    live.current = live.current.filter(entry => entry !== item)
    setItems(live.current)
    const running = runningById.current.get(item.id)
    if (running) void running.then(item.resolve, item.resolve)
    else item.resolve()
  }, [])
  const runAction = useCallback((item: Item): Promise<'done' | 'failed'> | null => {
    if (!item.action || runningById.current.has(item.id)) return null
    const promise = Promise.resolve().then(item.action.run)
    runningById.current.set(item.id, promise)
    return promise.then(
      () => {
        runningById.current.delete(item.id)
        dismiss(item)
        return 'done' as const
      },
      () => {
        runningById.current.delete(item.id)
        return 'failed' as const
      },
    )
  }, [dismiss])
  const clear = useCallback(() => { for (const item of [...live.current]) dismiss(item) }, [dismiss])
  useLayoutEffect(() => clear, [clear])
  const notify = useCallback((notice: Notice) => new Promise<void>(resolve => {
    for (const item of [...live.current]) if (!item.action) dismiss(item)
    if (live.current.length === 2) dismiss(live.current[0])
    live.current = [...live.current, { ...notice, id: ++serial.current, resolve }]
    setItems(live.current)
  }), [dismiss])
  const hasErrorItem = items.some((item) => item.level === 'error')
  useDismissOnUserInteraction(hasErrorItem, '.surface-feedback-inline button', () => {
    for (const item of [...live.current]) if (item.level === 'error') dismiss(item)
  })
  const layer = <>{items.map(item => <SurfaceNotice key={item.id} item={item} dismiss={dismiss} runAction={runAction} />)}</>
  return { notify, clear, layer }
}

function SurfaceNotice({
  item,
  dismiss,
  runAction,
}: {
  item: Item
  dismiss(item: Item): void
  runAction(item: Item): Promise<'done' | 'failed'> | null
}) {
  const t = useT('palette')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (item.level === 'error' || failed || busy) return
    const timer = setTimeout(() => dismiss(item), item.action ? 5000 : 1500)
    return () => clearTimeout(timer)
  }, [item, dismiss, failed, busy])
  const run = () => {
    const execution = runAction(item)
    if (!execution) return
    setBusy(true)
    void execution.then((outcome) => {
      if (outcome === 'failed') {
        setBusy(false)
        setFailed(true)
      }
    })
  }
  const error = failed || item.level === 'error'
  const Slot = error ? SurfaceError : SurfaceStatus
  return <Slot><span className="surface-feedback-inline" data-level={error ? 'error' : item.level} role={error ? 'alert' : 'status'}>
    <span>{failed ? t('surfaceToastActionFailed') : item.message}</span>
    {item.action && <button type="button" disabled={busy} onClick={run}>{item.action.label}</button>}
  </span></Slot>
}
