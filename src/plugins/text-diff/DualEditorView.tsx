import { Suspense, useCallback, useEffect, useMemo, useRef } from 'react'
import {
  TextEditor,
  type EditorSelectionRange,
  type LineDecorationSpec,
  type RangeDecorationSpec,
  type TextEditorHandle,
  type TextEditorProps,
} from '@hiven/plugin-ui'

type EditorInstance = NonNullable<ReturnType<TextEditorHandle['getEditor']>>

const dualOptionOverrides: NonNullable<TextEditorProps['optionOverrides']> = {
  renderLineHighlight: 'none',
  overviewRulerLanes: 0,
  overviewRulerBorder: false,
  matchBrackets: 'never',
  lineNumbersMinChars: 3,
  lineDecorationsWidth: 6,
  glyphMargin: false,
  folding: false,
  minimap: { enabled: false },
  scrollbar: {
    verticalScrollbarSize: 6,
    horizontalScrollbarSize: 6,
    useShadows: false,
  },
}

export type DualEditorLineRevealRequest = {
  requestId: number
  leftLine: number
  rightLine: number
}

export function DualEditorView({
  leftLineDecorations,
  rightLineDecorations,
  leftRangeDecorations,
  rightRangeDecorations,
  leftText,
  rightText,
  leftHighlights,
  rightHighlights,
  leftRanges,
  rightRanges,
  lineRevealRequest,
  layout,
  language = 'plaintext',
  onLeftFocus,
  onRightFocus,
  onLeftChange,
  onRightChange,
  fontSize,
  lineNumbers,
  wordWrap,
  monacoTheme = 'flux-vscode-light',
  leftStickyScrollEnabled = false,
  rightStickyScrollEnabled = false,
  leftAriaLabel,
  onLeftReady,
  rightAriaLabel,
}: {
  leftRangeDecorations?: RangeDecorationSpec[]
  rightRangeDecorations?: RangeDecorationSpec[]
  leftLineDecorations?: LineDecorationSpec[]
  rightLineDecorations?: LineDecorationSpec[]
  leftText: string
  rightText: string
  leftHighlights: number[]
  rightHighlights: number[]
  leftRanges?: EditorSelectionRange[]
  rightRanges?: EditorSelectionRange[]
  lineRevealRequest?: DualEditorLineRevealRequest
  layout: 'side-by-side' | 'inline'
  language?: string
  onLeftFocus?: () => void
  onRightFocus?: () => void
  onLeftChange?: (text: string) => void
  onRightChange?: (text: string) => void
  fontSize: number
  lineNumbers: boolean
  wordWrap: boolean
  monacoTheme?: string
  leftStickyScrollEnabled?: boolean
  rightStickyScrollEnabled?: boolean
  onLeftReady?: (editor: EditorInstance) => (() => void) | void
  leftAriaLabel?: string
  rightAriaLabel?: string
}) {
  const leftRef = useRef<TextEditorHandle | null>(null)
  const rightRef = useRef<TextEditorHandle | null>(null)
  const isSyncing = useRef(false)
  const lineRevealRequestRef = useRef(lineRevealRequest)
  const appliedLeftReveal = useRef<number | null>(null)
  const appliedRightReveal = useRef<number | null>(null)

  const applyLineReveal = useCallback((ready?: {
    side: 'left' | 'right'
    editor: EditorInstance
  }) => {
    const request = lineRevealRequestRef.current
    if (!request) return
    const leftEditor = ready?.side === 'left' ? ready.editor : leftRef.current?.getEditor()
    const rightEditor = ready?.side === 'right' ? ready.editor : rightRef.current?.getEditor()
    const reveal = (editor: EditorInstance | null | undefined, line: number) => {
      const lineCount = editor?.getModel()?.getLineCount()
      if (!editor || !lineCount || !Number.isFinite(line)) return false
      editor.revealLineInCenter(Math.max(1, Math.min(Math.floor(line), lineCount)))
      return true
    }

    isSyncing.current = true
    try {
      if (appliedLeftReveal.current !== request.requestId && reveal(leftEditor, request.leftLine)) {
        appliedLeftReveal.current = request.requestId
      }
      if (appliedRightReveal.current !== request.requestId && reveal(rightEditor, request.rightLine)) {
        appliedRightReveal.current = request.requestId
      }
    } finally {
      isSyncing.current = false
    }
  }, [])

  useEffect(() => {
    lineRevealRequestRef.current = lineRevealRequest
    applyLineReveal()
  }, [applyLineReveal, lineRevealRequest])

  const useLeftRanges = Boolean(leftRanges && leftRanges.length > 0)
  const useRightRanges = Boolean(rightRanges && rightRanges.length > 0)

  const leftDecorations = useMemo<LineDecorationSpec[]>(() => {
    if (useLeftRanges) return []
    return [{
      lines: leftHighlights,
      className: 'ft-left-change-line',
      rulerColor: 'transparent',
    }]
  }, [leftHighlights, useLeftRanges])

  const rightDecorations = useMemo<LineDecorationSpec[]>(() => {
    if (useRightRanges) return []
    return [{
      lines: rightHighlights,
      className: 'ft-right-change-line',
      rulerColor: 'transparent',
    }]
  }, [rightHighlights, useRightRanges])

  const defaultLeftRangeDecorations = useMemo<RangeDecorationSpec[]>(() => {
    if (!useLeftRanges || !leftRanges) return []
    return [{
      ranges: leftRanges,
      className: 'ft-left-change-block',
      rulerColor: 'transparent',
    }]
  }, [leftRanges, useLeftRanges])

  const defaultRightRangeDecorations = useMemo<RangeDecorationSpec[]>(() => {
    if (!useRightRanges || !rightRanges) return []
    return [{
      ranges: rightRanges,
      className: 'ft-right-change-block',
      rulerColor: 'transparent',
    }]
  }, [rightRanges, useRightRanges])

  const handleLeftScroll = useCallback((position: { scrollTop: number; scrollLeft: number }) => {
    if (isSyncing.current) return
    const other = rightRef.current
    if (!other) return
    isSyncing.current = true
    other.setScrollPosition(position)
    isSyncing.current = false
  }, [])

  const handleRightScroll = useCallback((position: { scrollTop: number; scrollLeft: number }) => {
    if (isSyncing.current) return
    const other = leftRef.current
    if (!other) return
    isSyncing.current = true
    other.setScrollPosition(position)
    isSyncing.current = false
  }, [])

  const leftPane = (
    <Suspense fallback={null}>
      <TextEditor
        ref={leftRef}
        value={leftText}
        language={language}
        theme={monacoTheme}
        fontSize={fontSize}
        lineNumbers={lineNumbers}
        wordWrap={wordWrap}
        stickyScroll={leftStickyScrollEnabled}
        optionOverrides={{ ...dualOptionOverrides, ariaLabel: leftAriaLabel }}
        lineDecorations={leftLineDecorations ?? leftDecorations}
        rangeDecorations={leftRangeDecorations ?? defaultLeftRangeDecorations}
        onChange={onLeftChange}
        onFocus={onLeftFocus}
        onReady={(editor) => {
          const cleanup = onLeftReady?.(editor)
          applyLineReveal({ side: 'left', editor })
          return cleanup
        }}
        onScrollChange={handleLeftScroll}
      />
    </Suspense>
  )

  const rightPane = (
    <Suspense fallback={null}>
      <TextEditor
        ref={rightRef}
        value={rightText}
        language={language}
        theme={monacoTheme}
        fontSize={fontSize}
        lineNumbers={lineNumbers}
        wordWrap={wordWrap}
        stickyScroll={rightStickyScrollEnabled}
        optionOverrides={{ ...dualOptionOverrides, ariaLabel: rightAriaLabel }}
        lineDecorations={rightLineDecorations ?? rightDecorations}
        rangeDecorations={rightRangeDecorations ?? defaultRightRangeDecorations}
        onChange={onRightChange}
        onFocus={onRightFocus}
        onReady={(editor) => applyLineReveal({ side: 'right', editor })}
        onScrollChange={handleRightScroll}
      />
    </Suspense>
  )

  if (layout === 'side-by-side') {
    return (
      <div className="td-dual-side-by-side">
        <div className="td-dual-pane td-dual-pane-left">{leftPane}</div>
        <div className="td-dual-pane">{rightPane}</div>
      </div>
    )
  }

  return (
    <div className="td-dual-inline">
      <div className="td-dual-pane td-dual-pane-top">{leftPane}</div>
      <div className="td-dual-pane">{rightPane}</div>
    </div>
  )
}
