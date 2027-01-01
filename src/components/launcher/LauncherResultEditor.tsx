/**
 * Text result well backed by the shared launcher Monaco editor.
 * Edits and selections are recorded as the choice's delivery text.
 */

import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef, useState, type KeyboardEvent } from 'react'
import { useAppStore } from '../../store'
import { useResolvedTheme } from '../useResolvedTheme'
import type { LauncherResultChoice } from '../../workspace/launcher/types'
import { setResultTextOverride } from '../../workspace/launcher/resultTextOverride'
import { useLauncherEscapeInterceptor } from './launcherEscapeInterceptor'
import {
  claimLauncherResultEditor,
  clearLauncherResultEditorExit,
  clearLauncherResultEditorPaste,
  clearLauncherResultEditorSubmit,
  detachLauncherResultEditor,
  getLoadedLauncherResultEditor,
  launcherResultEditorTheme,
  loadLauncherResultEditor,
  releaseLauncherResultEditorOwner,
  setLauncherResultEditorContent,
  setLauncherResultEditorExit,
  setLauncherResultEditorPaste,
  setLauncherResultEditorSubmit,
  type LoadedResultEditor,
} from './sharedResultEditor'

const MIN_HEIGHT = 88
const MAX_HEIGHT = 480
const LINE_HEIGHT = 20

export type LauncherResultEditorHandle = { focus: () => void }

type Props = {
  /** Delivery target; edits are keyed to it. Absent while the text is not deliverable yet. */
  choice?: LauncherResultChoice
  text: string
  language?: string
  label: string
  /** Esc inside the editor: give focus back to the launcher. */
  onExit: () => void
  /** ⌘↵ inside the editor: deliver (edited / selected) text. */
  onSubmit: () => void
  /** ⇧↵ inside the editor: paste (edited / selected) text into foreground app. */
  onPaste?: () => void
}

function estimateHeight(text: string): number {
  let lines = 1
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      lines++
      if (lines * LINE_HEIGHT >= MAX_HEIGHT) return MAX_HEIGHT
    }
  }
  return Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, lines * LINE_HEIGHT))
}

function deliveryText(loaded: LoadedResultEditor, original: string): string | null {
  const { editor } = loaded
  const model = editor.getModel()
  const selection = editor.getSelection()
  if (model && selection && !selection.isEmpty()) return model.getValueInRange(selection)
  const value = model?.getValue() ?? original
  return value === original ? null : value
}

export const LauncherResultEditor = forwardRef<LauncherResultEditorHandle, Props>(function LauncherResultEditor(
  { choice, text, language = 'plaintext', label, onExit, onSubmit, onPaste },
  ref,
) {
  const mountRef = useRef<HTMLDivElement>(null)
  const [ready, setReady] = useState(() => getLoadedLauncherResultEditor() !== null)
  const [height, setHeight] = useState(() => estimateHeight(text))
  const [focused, setFocused] = useState(false)
  const theme = useResolvedTheme()
  const fontSize = useAppStore((s) => s.settings.fontSize)
  const choiceRef = useRef(choice)
  const textRef = useRef(text)
  const languageRef = useRef(language)
  const themeRef = useRef(theme)
  const fontSizeRef = useRef(fontSize)
  const submitRef = useRef(onSubmit)
  const pasteRef = useRef(onPaste)
  const exitRef = useRef(onExit)
  const pendingFocusRef = useRef(false)

  useEffect(() => {
    choiceRef.current = choice
    textRef.current = text
    languageRef.current = language
    themeRef.current = theme
    fontSizeRef.current = fontSize
    submitRef.current = onSubmit
    pasteRef.current = onPaste
    exitRef.current = onExit
  }, [choice, text, language, theme, fontSize, onSubmit, onPaste, onExit])

  useImperativeHandle(ref, () => ({
    focus: () => {
      const loaded = getLoadedLauncherResultEditor()
      if (loaded && loaded.container.parentElement === mountRef.current) {
        loaded.editor.focus()
      } else {
        pendingFocusRef.current = true
      }
    },
  }), [])

  // Lazily load and reparent the resident editor into this well.
  useEffect(() => {
    const host = mountRef.current
    if (!host) return
    const ownerId = Symbol('launcher-result-editor')
    let cancelled = false
    let loadedRef: LoadedResultEditor | null = null
    let disposables: Array<{ dispose: () => void }> = []
    let heightFrame: number | null = null

    const releaseListeners = () => {
      if (heightFrame !== null) {
        cancelAnimationFrame(heightFrame)
        heightFrame = null
      }
      disposables.forEach((d) => d.dispose())
      disposables = []
    }

    const submit = () => submitRef.current()
    const paste = () => pasteRef.current?.()
    const exit = () => exitRef.current()

    const evict = () => {
      releaseListeners()
      clearLauncherResultEditorSubmit(submit)
      clearLauncherResultEditorPaste(paste)
      clearLauncherResultEditorExit(exit)
      if (!cancelled) setFocused(false)
      loadedRef = null
    }

    const attach = (loaded: LoadedResultEditor) => {
      if (cancelled) return
      claimLauncherResultEditor(ownerId, evict)
      loadedRef = loaded
      const { container, editor } = loaded
      editor.updateOptions({
        theme: launcherResultEditorTheme(themeRef.current),
        fontSize: Math.max(12, fontSizeRef.current),
      })
      setLauncherResultEditorContent(loaded, textRef.current, languageRef.current)
      host.appendChild(container)
      setLauncherResultEditorSubmit(submit)
      setLauncherResultEditorPaste(pasteRef.current ? paste : null)
      setLauncherResultEditorExit(exit)
      editor.layout()
      const syncHeight = () => {
        if (heightFrame !== null) cancelAnimationFrame(heightFrame)
        heightFrame = requestAnimationFrame(() => {
          heightFrame = null
          if (cancelled) return
          const next = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, editor.getContentHeight()))
          setHeight((prev) => (prev === next ? prev : next))
        })
      }
      syncHeight()
      const recordEdit = () => {
        if (loaded.container.parentElement !== host) return
        const target = choiceRef.current
        if (target) setResultTextOverride(target, deliveryText(loaded, textRef.current))
      }
      disposables = [
        editor.onDidContentSizeChange(syncHeight),
        editor.onDidChangeModelContent(recordEdit),
        editor.onDidChangeCursorSelection(recordEdit),
        editor.onDidFocusEditorText(() => setFocused(true)),
        editor.onDidBlurEditorText(() => setFocused(false)),
      ]
      if (pendingFocusRef.current) {
        pendingFocusRef.current = false
        editor.focus()
      }
    }

    const alreadyLoaded = getLoadedLauncherResultEditor()
    if (alreadyLoaded) {
      attach(alreadyLoaded)
    } else {
      void loadLauncherResultEditor().then((loaded) => {
        if (cancelled) return
        setReady(true)
        attach(loaded)
      }).catch((error) => {
        console.warn('[hiven] Failed to load launcher result editor:', error)
      })
    }

    return () => {
      cancelled = true
      pendingFocusRef.current = false
      releaseListeners()
      clearLauncherResultEditorSubmit(submit)
      clearLauncherResultEditorPaste(paste)
      clearLauncherResultEditorExit(exit)
      releaseLauncherResultEditorOwner(ownerId)
      if (loadedRef) detachLauncherResultEditor(loadedRef, host)
    }
  }, [])

  // New result text resets any edit made to the previous one.
  useEffect(() => {
    if (choice) setResultTextOverride(choice, null)
    const loaded = getLoadedLauncherResultEditor()
    if (loaded && loaded.container.parentElement === mountRef.current) {
      setLauncherResultEditorContent(loaded, text, language)
    } else {
      const next = estimateHeight(text)
      const frame = requestAnimationFrame(() => setHeight((prev) => (prev === next ? prev : next)))
      return () => cancelAnimationFrame(frame)
    }
  }, [choice, text, language])

  useEffect(() => {
    const loaded = getLoadedLauncherResultEditor()
    if (loaded) {
      loaded.editor.updateOptions({
        theme: launcherResultEditorTheme(theme),
        fontSize: Math.max(12, fontSize),
      })
    }
  }, [theme, fontSize])

  useEffect(() => {
    const loaded = getLoadedLauncherResultEditor()
    if (!loaded || loaded.container.parentElement !== mountRef.current) return
    const paste = () => pasteRef.current?.()
    setLauncherResultEditorPaste(onPaste ? paste : null)
    return () => clearLauncherResultEditorPaste(paste)
  }, [onPaste])

  const escape = useCallback((event: globalThis.KeyboardEvent) => {
    event.preventDefault()
    event.stopPropagation()
    onExit()
    return true
  }, [onExit])
  useLauncherEscapeInterceptor(focused ? escape : null)

  // Keys typed in the editor stay in the editor (⌘↵ is a Monaco command, Esc the interceptor).
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Escape') event.stopPropagation()
  }

  return (
    <div
      className="launcher-result-editor-slot"
      role="group"
      aria-label={label}
      style={{ height }}
      onKeyDown={handleKeyDown}
    >
      {!ready && (
        <pre
          className="launcher-result-editor"
          style={{
            margin: 0,
            overflow: 'auto',
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
            fontFamily: 'var(--font-mono, monospace)',
            fontSize: 13,
            lineHeight: `${LINE_HEIGHT}px`,
            color: 'var(--foreground, inherit)',
            background: 'transparent',
            userSelect: 'text',
          }}
        >
          {text}
        </pre>
      )}
      <div
        ref={mountRef}
        className="launcher-result-editor"
        style={{ display: ready ? 'block' : 'none' }}
      />
    </div>
  )
})
