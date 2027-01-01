import { useContext } from 'react'
import { createPortal } from 'react-dom'
import { SurfaceHeaderActionsContext } from './surfaceHeaderActionsContext'
import { useDismissOnUserInteraction } from './useDismissOnUserInteraction'
import { dismissToast, useToastStore } from '../workspace/toast'

/** Legacy showMessage callers share the shell's in-place status/error treatment. */
export function WindowFeedback({ mode }: { mode?: 'error' | 'status' } = {}) {
  const items = useToastStore(state => state.toasts)
  const notice = items.filter(item => !item.notify).at(-1)
  const slots = useContext(SurfaceHeaderActionsContext)
  const error = notice?.level === 'error'
  const visible = Boolean(notice) && (!mode || mode === (error ? 'error' : 'status'))
  useDismissOnUserInteraction(visible, '.window-feedback button', () => {
    if (notice) dismissToast(notice.id)
  })
  if (!visible || !notice) return null
  const content = <div className={`window-feedback ${error ? 'is-error' : ''}`} role={error ? 'alert' : 'status'}>
    {notice.message}{notice.progress && ` · ${notice.progress.completed}/${notice.progress.total}`}
    {notice.action && <button type="button" onClick={notice.action.onClick}>{notice.action.label}</button>}
  </div>
  const slot = error ? slots.error : slots.status
  return slot ? createPortal(content, slot) : content
}
