import { useCallback, useEffect } from 'react'
import { useAppStore } from '../store'
import { useSyncedPlugins } from '../workspace/useSyncedPlugins'
import { registerBundledPluginPackages } from '../workspace/bundledPluginLoader'
import { registerHostLauncherProviders } from '../workspace/launcher/hostProvider'
import {
  applyQuickEditorPaneRequest,
  isQuickEditorPaneRequest,
  QUICK_EDITOR_CREATE_PANE_EVENT,
} from '../workspace/quickEditor/quickEditorRequests'
import { listenForQuickEditorOverwrites } from '../workspace/quickEditor/quickEditorOverwriteHandoff'
import { useQuickEditorStore } from '../workspace/quickEditor/quickEditorStore'
import { QuickEditorPanel } from '../components/quickEditor/QuickEditorPanel'
import { SurfaceShell } from '../components/pluginSurface/SurfaceShell'
import { QuickEditorBreadcrumbActions } from '../components/quickEditor/QuickEditorBreadcrumbActions'
import { WindowResizeHandles } from '../components/WindowResizeHandles'
import { closeQuickEditorWindow } from '../workspace/windowManager/quickEditorWindow'
import { useAutoCloseCurrentWindowOnBackgroundIdle } from '../components/launcher/GlobalLauncherWindowLifecycle'
import { hasTauriBridge } from '../utils/runtimeEnv'
import { useResolvedTheme } from '../components/useResolvedTheme'
import { useT } from '../i18n'

registerHostLauncherProviders()
registerBundledPluginPackages()

/**
 * Root view for the detached Quick Editor window.
 * Uses the same SurfaceShell chrome and atomic 8-edge resize as all standalone windows.
 */
export function QuickEditorDetachedView() {
  const theme = useResolvedTheme()
  const tQuickEditor = useT('quickEditor')

  useEffect(() => {
    document.documentElement.dataset.theme = theme
    document.body.dataset.theme = theme
  }, [theme])

  useEffect(() => {
    const onFocus = () => {
      void useQuickEditorStore.persist.rehydrate()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      window.removeEventListener('focus', onFocus)
    }
  }, [])

  useSyncedPlugins()

  useEffect(() => {
    if (!hasTauriBridge()) return
    let disposed = false
    let unlistenCreate: (() => void) | undefined
    let unlistenOverwrite: (() => void) | undefined
    import('@tauri-apps/api/event')
      .then(async ({ listen }) => {
        const createCleanup = await listen<unknown>(QUICK_EDITOR_CREATE_PANE_EVENT, (event) => {
          if (!isQuickEditorPaneRequest(event.payload)) return
          applyQuickEditorPaneRequest(event.payload)
        })
        const overwriteCleanup = await listenForQuickEditorOverwrites((text, options) => {
          if (disposed) throw new Error('QuickEditorClosed')
          const paneId = useQuickEditorStore.getState().overwriteActiveText(text, options)
          return { paneId, historyCount: useQuickEditorStore.getState().externalVersionHistory.length }
        })
        if (disposed) {
          createCleanup()
          overwriteCleanup()
          return
        }
        unlistenCreate = createCleanup
        unlistenOverwrite = overwriteCleanup
      })
      .catch((error) => {
        console.warn('[hiven] Failed to listen for quick editor pane requests:', error)
      })
    return () => {
      disposed = true
      unlistenCreate?.()
      unlistenOverwrite?.()
    }
  }, [])

  const handleRequestExit = useCallback(() => {
    void closeQuickEditorWindow().catch((error) => {
      console.warn('[hiven] Failed to close quick editor window:', error)
    })
  }, [])

  const hasNonEmptyOrPendingDraft = useQuickEditorStore((state) => (
    Boolean(state.pendingPaneClose || state.pendingVersionRestore)
    || state.paneOrder.length > 1
    || state.paneOrder.some((id) => Boolean(state.panes[id]?.text?.trim()))
  ))
  const commandOverlayOpen = useAppStore((state) => state.quickEditorCommandOpen)

  // Pause background auto-close whenever the user has draft text, multiple panes,
  // or a pending confirmation/overlay; only idle empty editors auto-close.
  useAutoCloseCurrentWindowOnBackgroundIdle({
    enabled: !hasNonEmptyOrPendingDraft && !commandOverlayOpen,
    onClose: handleRequestExit,
  })

  return (
    <div
      className="quick-editor-detached-window relative h-screen w-screen overflow-hidden flex flex-col"
      data-theme={theme}
    >
      <SurfaceShell title={tQuickEditor('title')} icon="FileText" onClose={handleRequestExit} standalone style={{ height: '100%' }} actions={<QuickEditorBreadcrumbActions detached />}>
        <QuickEditorPanel onRequestExit={handleRequestExit} />
      </SurfaceShell>
      <WindowResizeHandles inset={0} minWidth={560} minHeight={360} />
    </div>
  )
}
