import './QuickEditorExtras.css'
import { useCallback } from 'react'
import { Columns2, ExternalLink, Rows2, Search, Sparkles, WrapText } from 'lucide-react'
import { useAppStore } from '../../store'
import { useT } from '../../i18n'
import { quickEditorImperative } from './quickEditorImperative'
import { flushQuickEditorPersist, useQuickEditorStore } from '../../workspace/quickEditor/quickEditorStore'
import { showQuickEditorWindow } from '../../workspace/windowManager/quickEditorWindow'
import { hideLauncherWindow } from '../../workspace/windowManager/launcherWindow'
import { isStandaloneLauncherWindow } from '../launcher/GlobalLauncherHostLifecycle'
import { suppressStandaloneLauncherBlur } from '../../workspace/launcherBlurGuard'

export function QuickEditorBreadcrumbActions({ detached = false }: { detached?: boolean }) {
  const wordWrap = useAppStore((s) => s.settings.wordWrap)
  const updateSetting = useAppStore((s) => s.updateSetting)
  const openQuickEditorCommand = useAppStore((s) => s.openQuickEditorCommand)
  const tEditor = useT('editor')
  const tQuickEditor = useT('quickEditor')
  const isMac = navigator.platform.toLowerCase().includes('mac')
  const commandShortcut = isMac ? '⌘K' : 'Ctrl+K'

  const handleDetach = useCallback(async () => {
    try {
      flushQuickEditorPersist()
      suppressStandaloneLauncherBlur(2_000)
      await showQuickEditorWindow()
      useAppStore.getState().setGlobalLauncherOpen(false)
      if (isStandaloneLauncherWindow()) {
        await hideLauncherWindow({ restoreForeground: 'never' })
      }
    } catch (error) {
      console.warn('[hiven] Failed to detach quick editor:', error)
    }
  }, [])

  return (
    <>
      <div className="editor-topbar-group">
        <button
          type="button"
          className={`editor-topbar-button${wordWrap ? ' is-active' : ''}`}
          onClick={() => updateSetting('wordWrap', !wordWrap)}
          title={tEditor('toggleWordWrap')}
          aria-label={tEditor('toggleWordWrap')}
        >
          <WrapText size={13} />
        </button>
        <button
          type="button"
          className="editor-topbar-button"
          onClick={() => quickEditorImperative.triggerFind()}
          title={tEditor('findReplace')}
          aria-label={tEditor('findReplace')}
        >
          <Search size={13} />
        </button>
        <button
          type="button"
          className="editor-topbar-button"
          onClick={() => useQuickEditorStore.getState().createPane({ direction: 'right' })}
          title={tQuickEditor('actionSplitRight')}
          aria-label={tQuickEditor('actionSplitRight')}
        >
          <Columns2 size={13} />
        </button>
        <button
          type="button"
          className="editor-topbar-button"
          onClick={() => useQuickEditorStore.getState().createPane({ direction: 'bottom' })}
          title={tQuickEditor('actionSplitDown')}
          aria-label={tQuickEditor('actionSplitDown')}
        >
          <Rows2 size={13} />
        </button>
      </div>
      <button
        type="button"
        className="ft-btn ft-btn-ghost ft-btn-sm editor-topbar-run"
        onClick={() => {
          suppressStandaloneLauncherBlur()
          openQuickEditorCommand()
        }}
        title={tQuickEditor('runCommandWithShortcut', { shortcut: commandShortcut })}
      >
        <Sparkles size={13} />
        <span>{tQuickEditor('runCommand')}</span>
        <span className="editor-topbar-shortcut" aria-hidden="true">{commandShortcut}</span>
      </button>
      {!detached && <button
        type="button"
        className="editor-topbar-button"
        title={tQuickEditor('detach')}
        aria-label={tQuickEditor('detach')}
        onClick={handleDetach}
      >
        <ExternalLink size={13} />
      </button>}
    </>
  )
}
