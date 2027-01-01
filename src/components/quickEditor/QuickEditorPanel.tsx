import { useCallback, useEffect, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { useShallow } from 'zustand/react/shallow'
import { useQuickEditorStore } from '../../workspace/quickEditor/quickEditorStore'
import { useAppStore } from '../../store'
import { EditorSurface } from '../editor/EditorSurface'
import type { EditorTextBinding } from '../editor/editorSurfaceTypes'
import { QuickEditorCommandOverlay } from './QuickEditorCommandOverlay'
import { suppressStandaloneLauncherBlur } from '../../workspace/launcherBlurGuard'
import { useQuickEditorEscape } from './useQuickEditorEscape'
import { isQuickEditorDetachedWindow } from '../../workspace/windowManager/quickEditorWindow'
import { quickEditorImperative } from './quickEditorImperative'
import { QuickEditorVersionHistory } from './QuickEditorVersionHistory'
import { useT } from '../../i18n'
import type { QuickEditorPaneId } from '../../workspace/quickEditor/quickEditorTypes'
import { X } from 'lucide-react'
import './QuickEditor.css'
import { ConfirmDialog } from '../../ui/ConfirmDialog'
import { captureQuickEditorCommandTarget } from '../../workspace/quickEditor/quickEditorCommandTarget'
import { listenForQuickEditorPaneWrites } from '../../workspace/quickEditor/quickEditorPaneWriteHandoff'
import { isNativeDesktopRuntime } from '../../utils/runtimeEnv'

export function QuickEditorPanel({ onRequestExit }: { onRequestExit: () => void }) {
  const pendingClose = useQuickEditorStore((s) => s.pendingPaneClose)
  const [failedPendingClose, setFailedPendingClose] = useState<typeof pendingClose>(null)
  const closeFailed = Boolean(pendingClose && failedPendingClose === pendingClose)
  useEffect(() => () => {
    const state = useQuickEditorStore.getState()
    if (state.pendingPaneClose) state.cancelPaneClose(state.pendingPaneClose)
  }, [])
  const activePaneId = useQuickEditorStore(s => s.activePaneId)
  const paneOrder = useQuickEditorStore((s) => s.paneOrder)
  const splitDirection = useQuickEditorStore((s) => s.splitDirection)
  const openQuickEditorCommand = useAppStore((s) => s.openQuickEditorCommand)
  const isDetached = isQuickEditorDetachedWindow()

  useEffect(() => {
    if (!isNativeDesktopRuntime()) return
    let disposed = false
    let unlisten: (() => void) | undefined
    void (async () => {
      // A launcher owner may follow a detached window that persisted newer
      // state. It is not eligible to acknowledge writes until hydration ends.
      if (!isDetached) await useQuickEditorStore.persist.rehydrate()
      if (disposed) return
      const cleanup = await listenForQuickEditorPaneWrites({
        getRevision: (paneId) => {
          const pane = useQuickEditorStore.getState().panes[paneId]
          return pane ? pane.revision ?? 0 : undefined
        },
        commit: ({ paneId, text, expectedRevision }) => {
          if (disposed) return undefined
          const pane = useQuickEditorStore.getState().panes[paneId]
          if (!pane || (pane.revision ?? 0) !== expectedRevision) return undefined
          if (!useQuickEditorStore.getState().setPaneText(paneId, text)) return undefined
          return useQuickEditorStore.getState().panes[paneId]?.revision
        },
      })
      if (disposed) cleanup()
      else unlisten = cleanup
    })().catch((error) => {
      console.warn('[hiven] Failed to register quick editor pane-write owner:', error)
    })
    return () => {
      disposed = true
      unlisten?.()
    }
  }, [isDetached])

  const { exitHintVisible } = useQuickEditorEscape(onRequestExit)
  const tQuickEditor = useT('quickEditor')

  // Keep actual Monaco focus synchronized whenever activePaneId changes (split/switch/close).
  useEffect(() => {
    if (useAppStore.getState().quickEditorCommandOpen || useQuickEditorStore.getState().pendingPaneClose) return
    const id = requestAnimationFrame(() => {
      quickEditorImperative.triggerFocus(activePaneId)
    })
    return () => cancelAnimationFrame(id)
  }, [activePaneId, paneOrder.length])

  const handleKeyDownCapture = useCallback((event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.repeat || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (
      quickEditorImperative.isVersionHistoryOpen()
      || useAppStore.getState().quickEditorCommandOpen
      || Boolean(useQuickEditorStore.getState().pendingPaneClose)
    ) {
      const key = event.key.toLowerCase()
      const editorShortcut = ((event.metaKey || event.ctrlKey) && (key === 'w' || key === 'k' || key === '\\'))
        || (event.altKey && (event.key === 'ArrowRight' || event.key === 'ArrowLeft'))
      if (editorShortcut) {
        event.preventDefault()
        event.stopPropagation()
      }
      return
    }
    if (!(event.metaKey || event.ctrlKey)) return
    if (event.key.toLowerCase() === 'w') {
      if (useQuickEditorStore.getState().paneOrder.length <= 1) return
      event.preventDefault()
      event.stopPropagation()
      useQuickEditorStore.getState().closeActivePane()
      return
    }
    if (event.key === '\\' && !event.altKey) {
      event.preventDefault()
      event.stopPropagation()
      useQuickEditorStore.getState().createPane({ direction: event.shiftKey ? 'bottom' : 'right' })
      return
    }
    if (event.altKey && event.key === 'ArrowRight') {
      event.preventDefault()
      event.stopPropagation()
      useQuickEditorStore.getState().focusNextPane()
      return
    }
    if (event.altKey && event.key === 'ArrowLeft') {
      event.preventDefault()
      event.stopPropagation()
      useQuickEditorStore.getState().focusPreviousPane()
      return
    }
    if (event.key.toLowerCase() !== 'k') return
    event.preventDefault()
    event.stopPropagation()
    suppressStandaloneLauncherBlur()
    openQuickEditorCommand()
  }, [openQuickEditorCommand])

  const isHorizontal = splitDirection === 'horizontal'

  return (
    <div className="relative h-full" onKeyDownCapture={handleKeyDownCapture} data-no-drag>
      <div className={`h-full min-h-0 flex ${isHorizontal ? 'flex-row' : 'flex-col'}`}>
        {paneOrder.map((paneId, index) => (
          <div
            key={paneId}
            data-multi-pane={paneOrder.length > 1 ? 'true' : undefined}
            className={`quick-editor-pane min-w-0 min-h-0 flex-1${paneId === activePaneId ? ' is-active' : ''}`}
            style={{
              borderLeft: isHorizontal && index > 0 ? 'var(--hairline) solid var(--border-subtle)' : undefined,
              borderTop: !isHorizontal && index > 0 ? 'var(--hairline) solid var(--border-subtle)' : undefined,
            }}
          >
            <QuickEditorPaneSurface index={index + 1} paneId={paneId} autoFocus={paneId === activePaneId} />
          </div>
        ))}
      </div>
      {exitHintVisible && (
        <div
          className="pointer-events-none absolute bottom-8 left-1/2 -translate-x-1/2 z-40 px-2.5 py-1 rounded text-xs"
          style={{
            background: 'var(--secondary)',
            color: 'var(--muted-foreground)',
            boxShadow: 'var(--shadow-float)',
          }}
        >
          {isDetached ? tQuickEditor('escCloseHint') : tQuickEditor('escExitHint')}
        </div>
      )}
      <QuickEditorCommandOverlay />
      <ConfirmDialog
        open={Boolean(pendingClose)}
        title={tQuickEditor('closePaneTitle')}
        message={closeFailed ? tQuickEditor('closePaneFailed') : tQuickEditor('closePaneMessage', {
          index: pendingClose ? paneOrder.indexOf(pendingClose.paneId) + 1 : 0,
          preview: pendingClose?.text.split(/\r?\n/, 1)[0].slice(0, 60) || tQuickEditor('closePaneBlankPreview'),
        })}
        confirmLabel={tQuickEditor('closePaneConfirm')}
        cancelLabel={tQuickEditor('closePaneKeep')}
        defaultFocus="cancel"
        onConfirm={() => {
          if (pendingClose && !useQuickEditorStore.getState().confirmPaneClose(pendingClose)) {
            setFailedPendingClose(pendingClose)
          } else {
            requestAnimationFrame(() => quickEditorImperative.triggerFocus(useQuickEditorStore.getState().activePaneId))
          }
        }}
        onCancel={() => {
          if (pendingClose) useQuickEditorStore.getState().cancelPaneClose(pendingClose)
          requestAnimationFrame(() => quickEditorImperative.triggerFocus(useQuickEditorStore.getState().activePaneId))
        }}
      />
    </div>
  )
}

function QuickEditorPaneSurface({
  index,
  paneId,
  autoFocus,
}: {
  index: number
  paneId: QuickEditorPaneId
  autoFocus: boolean
}) {
  const pane = useQuickEditorStore(useShallow((s) => {
    const current = s.panes[paneId]
    if (!current) return null
    return {
      id: current.id,
      text: current.text,
      language: current.language,
      languageSource: current.languageSource,
    }
  }))
  const setActivePaneId = useQuickEditorStore((s) => s.setActivePaneId)
  const paneCount = useQuickEditorStore((s) => s.paneOrder.length)
  const closePane = useQuickEditorStore((s) => s.closePane)
  const tEditor = useT('editor')
  const tQuickEditor = useT('quickEditor')
  const [initialCursor] = useState(() => useQuickEditorStore.getState().panes[paneId]?.cursorPosition)
  const [initialScroll] = useState(() => useQuickEditorStore.getState().panes[paneId]?.scrollPosition)

  const updatePane = useCallback((
    targetPaneId: QuickEditorPaneId,
    apply: () => void,
  ) => {
    const store = useQuickEditorStore.getState()
    if (store.activePaneId !== targetPaneId) store.setActivePaneId(targetPaneId)
    apply()
  }, [])

  if (!pane) return null

  const binding: EditorTextBinding = {
    text: pane.text,
    language: pane.language,
    languageSource: pane.languageSource,
    onTextChange: (text) => updatePane(pane.id, () => useQuickEditorStore.getState().setText(text)),
    onDetectedLanguage: (language) => updatePane(pane.id, () => useQuickEditorStore.getState().setDetectedLanguage(language)),
    initialCursor,
    initialScroll,
    onCursorChange: (position) => updatePane(pane.id, () => useQuickEditorStore.getState().setCursorPosition(position)),
    onScrollChange: (position) => {
      const store = useQuickEditorStore.getState()
      if (store.activePaneId === pane.id) store.setScrollPosition(position)
    },
  }

  return (
    <EditorSurface
      binding={binding}
      statusBarLeading={<span className="quick-editor-pane-title">{tQuickEditor('paneTitle', { index })}</span>}
      autoFocus={autoFocus}
      actions={[{
        id: 'quick-editor-command',
        label: tQuickEditor('actionCommand'),
        keybindings: [2048 | 41],
        run: () => {
          suppressStandaloneLauncherBlur()
          useAppStore.getState().openQuickEditorCommand()
        },
      }, {
        id: 'quick-editor-split-right',
        label: tQuickEditor('actionSplitRight'),
        keybindings: [2048 | 93],
        run: () => {
          useQuickEditorStore.getState().createPane({ direction: 'right' })
        },
      }, {
        id: 'quick-editor-split-down',
        label: tQuickEditor('actionSplitDown'),
        keybindings: [2048 | 1024 | 93],
        run: () => {
          useQuickEditorStore.getState().createPane({ direction: 'bottom' })
        },
      }, {
        id: 'quick-editor-focus-next-pane',
        label: tQuickEditor('actionFocusNext'),
        keybindings: [2048 | 512 | 17],
        run: () => {
          useQuickEditorStore.getState().focusNextPane()
        },
      }, {
        id: 'quick-editor-focus-previous-pane',
        label: tQuickEditor('actionFocusPrevious'),
        keybindings: [2048 | 512 | 15],
        run: () => {
          useQuickEditorStore.getState().focusPreviousPane()
        },
      }]}
      onFocus={() => setActivePaneId(pane.id)}
      statusBarTrailing={(
        <div className="flex items-center gap-1 shrink-0 ml-1">
          <QuickEditorVersionHistory />
          {paneCount > 1 && (
            <button
              type="button"
              className="pane-status-close"
              title={tEditor('closePane')}
              onMouseDown={(event) => event.preventDefault()}
              onClick={(event) => {
                event.stopPropagation()
                closePane(pane.id)
              }}
            >
              <X size={11} />
            </button>
          )}
        </div>
      )}
      onReady={(editor) => {
        quickEditorImperative.registerPaneFocus(pane.id, () => editor.focus())
        quickEditorImperative.registerCommandTarget(pane.id, (owner) => (
          captureQuickEditorCommandTarget(owner, editor, pane.id)
        ))
        const registerActiveEditor = () => {
          quickEditorImperative.registerFind(() => {
            editor.getAction('editor.action.startFindReplaceAction')?.run()
          })
          quickEditorImperative.registerFocus(() => {
            editor.focus()
          })
        }
        if (useQuickEditorStore.getState().activePaneId === pane.id) registerActiveEditor()
        const focusSubscription = editor.onDidFocusEditorText(registerActiveEditor)
        return () => {
          focusSubscription.dispose()
          quickEditorImperative.unregisterPaneFocus(pane.id)
          quickEditorImperative.unregisterCommandTarget(pane.id)
          if (useQuickEditorStore.getState().activePaneId === pane.id) {
            quickEditorImperative.unregisterFind()
            quickEditorImperative.unregisterFocus()
          }
        }
      }}
    />
  )
}
