import { lazy, Suspense, useCallback, useRef } from 'react'
import type { LauncherHostSurfaceTarget } from '../../store'
import { useAppStore } from '../../store'
import { t } from '../../i18n'
import { consumeLocalEscapeLayer } from '../../utils/localEscapeLayer'
import { useLauncherEscapeInterceptor } from './launcherEscapeInterceptor'
import { SurfaceShell } from '../pluginSurface/SurfaceShell'
import { QuickEditorBreadcrumbActions } from '../quickEditor/QuickEditorBreadcrumbActions'
import { loadMonacoNls } from '../../workspace/editor/monacoNls'

const BREADCRUMB_HEIGHT = 56
const QuickEditorPanel = lazy(async () => {
  await loadMonacoNls()
  const module = await import('../quickEditor/QuickEditorPanel')
  return { default: module.QuickEditorPanel }
})

const SystemSettingsSurface = lazy(() =>
  import('../SystemSettingsSurface').then((module) => ({ default: module.SystemSettingsSurface })),
)

export function GlobalLauncherSystemSurfaceFrame({
  target,
  height,
  onBack,
  onClose,
}: {
  target: LauncherHostSurfaceTarget
  height: number
  onBack: () => void
  onClose: () => void
}) {
  const locale = useAppStore((s) => s.locale)
  const shellRef = useRef<HTMLDivElement>(null)
  const bodyHeight = height - BREADCRUMB_HEIGHT
  const shellClassName = 'global-launcher-host-surface-shell flex flex-col min-h-0 outline-none'

  const settingsEscapeHandler = useCallback((event: KeyboardEvent): boolean => {
    if (event.key !== 'Escape') return false
    if (consumeLocalEscapeLayer(event, shellRef.current)) return true
    event.preventDefault()
    event.stopPropagation()
    onBack()
    return true
  }, [onBack])
  useLauncherEscapeInterceptor(target !== 'quick-editor' ? settingsEscapeHandler : null)

  if (target === 'quick-editor') {
    return (
      <SurfaceShell
        title={t(locale, 'quickEditor.title')} icon="FileText" onBack={onBack} onClose={onClose} actions={<QuickEditorBreadcrumbActions />}
        className={shellClassName}
        tabIndex={-1}
        style={{ height }}
      >
        <div className="global-launcher-body" style={{ height: bodyHeight, maxHeight: bodyHeight, overflow: 'hidden' }}>
          <Suspense fallback={<div className="quick-editor-loading-skeleton" role="status"><div className="plugin-surface-window-message__indicator" />{t(locale, 'quickEditor.loading')}</div>}>
            <QuickEditorPanel onRequestExit={onBack} />
          </Suspense>
        </div>
      </SurfaceShell>
    )
  }


  return (
    <SurfaceShell
      ref={shellRef}
      title={t(locale, 'systemSettings.title')} icon="Settings" onBack={onBack} onClose={onClose}
      className={shellClassName}
      tabIndex={-1}
      style={{ height }}
    >
      <div className="global-launcher-body" style={{ height: bodyHeight, maxHeight: bodyHeight, overflow: 'hidden' }}>
        <Suspense fallback={null}>
          <SystemSettingsSurface key={target} initialTab={target === 'system-plugins' ? 'plugins' : target === 'system-ai-settings' ? 'ai' : 'settings'} />
        </Suspense>
      </div>
    </SurfaceShell>
  )
}
