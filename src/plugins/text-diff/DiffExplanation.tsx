import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { Loader2 } from 'lucide-react'
import type { PluginSurfaceProps } from '@hiven/plugin'
import { Button, Dialog } from '@hiven/plugin-ui'
import { createDiffExplanation, EXPLAIN_LIMIT, type ExplanationState } from './explainDiff'

type DiffExplanationParams = Pick<PluginSurfaceProps, 'host' | 't'> & {
  original: string
  modified: string
}

export type DiffExplanationAction = {
  id: string
  label: ReactNode
  disabled: boolean
  run(): void
}

/** The host gate checks readiness and confirms; only an approval sends the captured text. */
export function useDiffExplanation({ host, t, original, modified }: DiffExplanationParams): {
  action?: DiffExplanationAction
  dialog: ReactNode
} {
  const [state, setState] = useState<ExplanationState>({ status: 'idle' })
  const session = useRef<ReturnType<typeof createDiffExplanation> | undefined>(undefined)
  const revision = useRef(0)
  const { ai, subscribeLeaveIntent } = host
  const gate = host.aiSendGate
  const bumpRevision = useCallback(() => { revision.current++ }, [])

  useEffect(() => {
    const current = createDiffExplanation(ai, setState)
    session.current = current
    return () => { bumpRevision(); current.dispose(); session.current = undefined }
  }, [ai, bumpRevision])
  useLayoutEffect(() => {
    const invalidate = () => { bumpRevision(); session.current?.invalidate() }
    invalidate()
    return subscribeLeaveIntent?.(invalidate)
  }, [original, modified, subscribeLeaveIntent, bumpRevision])

  const busy = state.status === 'checking' || state.status === 'running'
  const overLimit = original.length + modified.length > EXPLAIN_LIMIT
  const hasContent = Boolean((original + modified).trim())
  const runAction = useCallback(() => {
    if (!gate) return
    if (busy) {
      revision.current++
      session.current?.cancel()
      return
    }
    const current = session.current
    if (!current) return
    const token = ++revision.current
    const text = { original, modified }
    setState({ status: 'checking' })
    void (async () => {
      try {
        const approved = await gate.request({ commandId: 'explain', label: t('explain.action'), text: text.original, extras: [text.modified] })
        if (session.current !== current || token !== revision.current) return
        if (!approved) { setState({ status: 'idle' }); return }
        await current.generate(text.original, text.modified, t('explain.language'), approved.selection)
      } catch {
        if (session.current === current && token === revision.current) {
          setState({ status: 'idle' })
        }
      }
    })()
  }, [busy, gate, modified, original, t])

  if (!gate) return { action: undefined, dialog: null }

  const dialogOpen = state.status === 'running' || state.status === 'ready' || state.status === 'failed'

  return {
    action: {
      id: 'explain',
      label: (
        <span className="td-explain-menu-item">
          <span>{t(busy ? 'explain.cancel' : 'explain.action')}</span>
          {!busy && hasContent && !overLimit && (
            <gate.Disclosure request={{ commandId: 'explain', label: t('explain.action'), text: original, extras: [modified] }} />
          )}
        </span>
      ),
      disabled: !busy && (overLimit || !hasContent),
      run: runAction,
    },
    dialog: (
      <Dialog open={dialogOpen} title={t('explain.action')}
        onOpenChange={open => { if (!open) { revision.current++; session.current?.invalidate() } }}>
        {state.status === 'running' ? (
          <div className="td-explanation-loading" role="status" aria-live="polite">
            <Loader2 size={15} className="animate-spin" aria-hidden="true" />
            <span>{t('explain.loading')}</span>
          </div>
        ) : (
          <div className="td-explanation-result" role={state.status === 'failed' ? 'alert' : 'status'}>
            {state.status === 'ready' ? state.text : state.status === 'failed' ? t(`explain.failure.${state.reason}`) : ''}
          </div>
        )}
        <div className="td-explanation-footer">
          <Button type="button" onClick={() => { revision.current++; session.current?.invalidate() }}>
            {t(state.status === 'running' ? 'explain.cancel' : 'explain.close')}
          </Button>
        </div>
      </Dialog>
    ),
  }
}
