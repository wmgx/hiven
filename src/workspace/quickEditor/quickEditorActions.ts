import { openExternalUrl } from '../openExternalUrl'
import { showToast } from '../toast'
import type { PluginLauncherApi } from '../launcher/types'
import { useQuickEditorStore } from './quickEditorStore'
import { readQuickEditorPaneSnapshot } from './quickEditorPaneSnapshot'
import { readNativeClipboardText } from '../nativeClipboard'
import { t } from '../../i18n'
import { useAppStore } from '../../store'
import type { QuickEditorCommandTarget } from './quickEditorCommandTarget'
import {
  insertIntoQuickEditorCommandTarget,
  quickEditorCommandApiText,
  replaceQuickEditorCommandTarget,
} from './quickEditorCommandTarget'

function splitLines(text: string): string[] {
  return text.split(/\r\n|\r|\n/)
}

function offsetAt(text: string, position: { lineNumber: number; column: number }): number {
  const lines = splitLines(text)
  const lineIndex = Math.max(0, Math.min(position.lineNumber - 1, lines.length - 1))
  let offset = 0
  for (let i = 0; i < lineIndex; i += 1) offset += lines[i].length + 1
  return offset + Math.max(0, Math.min(position.column - 1, lines[lineIndex]?.length ?? 0))
}

async function readClipboard(): Promise<string> {
  return readNativeClipboardText()
}

export function createQuickEditorLauncherApi(
  baseApi: PluginLauncherApi,
  target?: QuickEditorCommandTarget,
): PluginLauncherApi {
  const locale = () => useAppStore.getState().locale
  const changedMessage = () => t(locale(), 'quickEditor.commandTargetChanged')
  const multipleMessage = () => t(locale(), 'quickEditor.commandMultipleSelectionsUnsupported')
  const targetText = target ? quickEditorCommandApiText(target) : null
  return {
    ...baseApi,
    ...targetText,
    getActiveText: targetText?.getActiveText ?? (() => useQuickEditorStore.getState().text),
    getSelectionText: targetText?.getSelectionText ?? (() => ''),
    getPaneSnapshot: () => {
      // Prefer the merged host snapshot (editor + quick editor) when available;
      // fall back to live quick-editor panes so diff always sees local panels.
      const merged = baseApi.getPaneSnapshot()
      if (merged.paneIds.length > 0) return merged
      const quick = readQuickEditorPaneSnapshot()
      if (!quick) {
        return {
          activePaneId: '',
          previousActivePaneId: undefined,
          paneIds: [],
          panes: {},
          renderers: {},
        }
      }
      return {
        activePaneId: quick.activePaneId,
        previousActivePaneId: undefined,
        paneIds: quick.paneIds,
        panes: quick.panes,
        renderers: {},
      }
    },
    getClipboardText: () => readClipboard(),
    replaceActiveText: async (text: string) => {
      if (target) {
        replaceQuickEditorCommandTarget(target, text, changedMessage(), multipleMessage())
        return
      }
      useQuickEditorStore.getState().setText(text)
    },
    insertText: async (text: string) => {
      if (target) {
        insertIntoQuickEditorCommandTarget(target, text, changedMessage(), multipleMessage())
        return
      }
      const state = useQuickEditorStore.getState()
      const current = state.text
      const offset = offsetAt(current, state.cursorPosition)
      state.setText(`${current.slice(0, offset)}${text}${current.slice(offset)}`)
    },
    openUrl: async (url: string) => {
      await openExternalUrl(url)
    },
    showMessage: (message: string, level = 'info') => {
      showToast(message, level)
    },
  }
}
