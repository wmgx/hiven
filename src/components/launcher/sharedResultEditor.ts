/**
 * The launcher's single, resident Monaco editor for text results.
 *
 * Loaded lazily on first text result (`loadLauncherResultEditor`) so startup
 * never pulls Monaco into the launcher bundle and Chinese NLS initializes
 * before `edcore.main` executes. Once created, it is moved between result
 * wells by DOM reparenting; only the text and language change between results.
 */

import type { editor as MonacoEditor } from 'monaco-editor'
import { loadMonacoNls } from '../../workspace/editor/monacoNls'

type MonacoNamespace = typeof import('monaco-editor')

export type LoadedResultEditor = {
  container: HTMLDivElement
  editor: MonacoEditor.IStandaloneCodeEditor
  monaco: MonacoNamespace
}

let shared: LoadedResultEditor | null = null
let sharedPromise: Promise<LoadedResultEditor> | null = null
let submitHandler: (() => void) | null = null
let pasteHandler: (() => void) | null = null
let activeOwner: { id: symbol; onEvict: () => void } | null = null

/** Claim exclusive ownership of the shared editor; evicts any previous mounted owner first. */
export function claimLauncherResultEditor(ownerId: symbol, onEvict: () => void): void {
  if (activeOwner && activeOwner.id !== ownerId) {
    const previous = activeOwner
    activeOwner = null
    previous.onEvict()
  }
  activeOwner = { id: ownerId, onEvict }
}

export function releaseLauncherResultEditorOwner(ownerId: symbol): void {
  if (activeOwner?.id === ownerId) activeOwner = null
}

/** ⌘↵ target of whichever well currently hosts the editor. */
export function setLauncherResultEditorSubmit(handler: (() => void) | null): void {
  submitHandler = handler
}

export function clearLauncherResultEditorSubmit(handler: () => void): void {
  if (submitHandler === handler) submitHandler = null
}

/** ⇧↵ paste target of whichever well currently hosts the editor. */
export function setLauncherResultEditorPaste(handler: (() => void) | null): void {
  pasteHandler = handler
}

export function clearLauncherResultEditorPaste(handler: () => void): void {
  if (pasteHandler === handler) pasteHandler = null
}

let exitHandler: (() => void) | null = null

export function setLauncherResultEditorExit(handler: (() => void) | null): void {
  exitHandler = handler
}

export function clearLauncherResultEditorExit(handler: () => void): void {
  if (exitHandler === handler) exitHandler = null
}

function monoFont(): string {
  return getComputedStyle(document.documentElement).getPropertyValue('--font-mono').trim() || 'monospace'
}

export function getLoadedLauncherResultEditor(): LoadedResultEditor | null {
  return shared
}

export function loadLauncherResultEditor(): Promise<LoadedResultEditor> {
  if (shared) return Promise.resolve(shared)
  if (sharedPromise) return sharedPromise
  sharedPromise = (async () => {
    await loadMonacoNls()
    const { configureMonacoRuntime, monaco } = await import('../../workspace/editor/monacoRuntime')
    const { registerFluxMonacoThemes } = await import('../../workspace/editor/monacoTheme')
    configureMonacoRuntime()
    registerFluxMonacoThemes(monaco)
    const container = document.createElement('div')
    container.className = 'launcher-result-editor'
    const editor = monaco.editor.create(container, {
      value: '',
      language: 'plaintext',
      theme: 'flux-vscode-light',
      automaticLayout: true,
      fontFamily: monoFont(),
      fontSize: 13,
      lineHeight: 20,
      lineNumbers: 'off',
      glyphMargin: false,
      folding: false,
      lineDecorationsWidth: 0,
      lineNumbersMinChars: 0,
      minimap: { enabled: false },
      wordWrap: 'on',
      tabFocusMode: true,
      scrollBeyondLastLine: false,
      renderLineHighlight: 'none',
      overviewRulerLanes: 0,
      hideCursorInOverviewRuler: true,
      overviewRulerBorder: false,
      contextmenu: false,
      fixedOverflowWidgets: true,
      quickSuggestions: false,
      suggestOnTriggerCharacters: false,
      occurrencesHighlight: 'off',
      selectionHighlight: false,
      renderWhitespace: 'none',
      guides: { indentation: false },
      stickyScroll: { enabled: false },
      scrollbar: { alwaysConsumeMouseWheel: false, verticalScrollbarSize: 8, horizontalScrollbarSize: 8 },
    })
    // Monaco owns ⌘↵ (insert line below); take it over for "deliver".
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, () => submitHandler?.())
    // ⌘⇧↵ pastes into the foreground app (overrides Monaco insert-line-above).
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.Enter, () => pasteHandler?.())
    // ⇧↵ pastes into the foreground app; ↑ on the first line returns focus to the top input.
    editor.onKeyDown((event) => {
      if (event.browserEvent.isComposing || event.browserEvent.repeat) return
      if (
        pasteHandler
        && event.keyCode === monaco.KeyCode.Enter
        && event.shiftKey
        && !event.altKey
      ) {
        event.preventDefault()
        event.stopPropagation()
        pasteHandler()
        return
      }
      if (
        exitHandler
        && event.keyCode === monaco.KeyCode.UpArrow
        && !event.shiftKey
        && !event.metaKey
        && !event.ctrlKey
        && !event.altKey
      ) {
        const position = editor.getPosition()
        if (position && position.lineNumber <= 1) {
          event.preventDefault()
          event.stopPropagation()
          exitHandler()
        }
      }
    })
    shared = { container, editor, monaco }
    return shared
  })().catch((error) => {
    sharedPromise = null
    throw error
  })
  return sharedPromise
}

import type { AppTheme } from '../../store'
import { resolveAppTheme } from '../../utils/resolvedTheme'

export function launcherResultEditorTheme(theme: AppTheme): string {
  return resolveAppTheme(theme) === 'dark' ? 'flux-vscode-dark' : 'flux-vscode-light'
}

const LARGE_RESULT_DISABLE_WRAP_CHARS = 150_000

export function setLauncherResultEditorContent(loaded: LoadedResultEditor, text: string, language: string): void {
  const { editor, monaco } = loaded
  const model = editor.getModel()
  if (!model) return
  const isLarge = text.length > LARGE_RESULT_DISABLE_WRAP_CHARS
  const known = !isLarge && monaco.languages.getLanguages().some((entry) => entry.id === language)
  const languageId = known ? language : 'plaintext'
  if (model.getLanguageId() !== languageId) monaco.editor.setModelLanguage(model, languageId)
  editor.updateOptions({ wordWrap: isLarge ? 'off' : 'on' })
  if (model.getValue() !== text) {
    model.setValue(text)
    editor.setScrollTop(0)
    editor.setScrollLeft(0)
  }
}

export function detachLauncherResultEditor(loaded: LoadedResultEditor, expectedParent: HTMLElement | null): void {
  const { container, editor, monaco } = loaded
  if (expectedParent && container.parentElement !== expectedParent) return
  try { editor.trigger('detach', 'closeFindWidget', null) } catch { /* ignore */ }
  container.remove()
  const model = editor.getModel()
  if (model) {
    if (model.getLanguageId() !== 'plaintext') monaco.editor.setModelLanguage(model, 'plaintext')
    if (model.getValue() !== '') model.setValue('')
  }
  editor.setScrollTop(0)
  editor.setScrollLeft(0)
  editor.layout({ width: 0, height: 0 })
}
