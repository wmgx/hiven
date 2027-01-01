import { aiTargetName, aiUnavailableReasonKey, decideAiSend } from '../../workspace/ai/sendGate'
import { useCommandMenuActions } from './useCommandMenuActions'
import { WindowFeedback } from '../../ui/WindowFeedback'
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type RefObject } from 'react'
import { CornerDownLeft, History } from 'lucide-react'
// note: lastPreviewRef keeps display text across brief controller gaps
import type { Locale } from '../../i18n'
import { t } from '../../i18n'
import { showToast } from '../../workspace/toast'
import type { CollectInputFrame, LauncherControllerState } from '../../workspace/launcher/controller'
import { resolveDisplayTitle } from '../../workspace/launcher/display'
import type { IconRef, LauncherOutput, LauncherResultChoice, LauncherTextFormat } from '../../workspace/launcher/types'
import { LauncherResultEditor, type LauncherResultEditorHandle } from './LauncherResultEditor'
import { resolveIcon } from '../resolveIcon'
import { Tooltip } from '../Tooltip'
import { LauncherHintKey, LauncherHintText } from './LauncherFooterHints'
import { LauncherCommandTag, LauncherParamChipTrail } from './LauncherCommandTag'
import { LauncherValueChips } from './LauncherValueChips'
import { EmptyState } from '../../ui/EmptyState'
import { ObjectBlockToken } from './ObjectBlockToken'
import { createQueryObjectBlock, type LauncherObjectBlock } from '../../launcher/clipboard/objectBlock'
import { shouldIgnoreImeKeyDown } from '../../utils/imeKeyboard'
import { reconcileMaterialTextInput } from '../../launcher/clipboard/currentMaterial'
import { LauncherCommandFooter, type LauncherCommandMenuAction } from './LauncherCommandFooter'
import { useForegroundAppName } from './useForegroundAppName'
import { LauncherAutoGrowInput } from './LauncherAutoGrowInput'
import { measureWrappedLines } from './measureWrappedLines'
import { shouldPasteAsBlock } from '../../launcher/clipboard/attachPolicy'
import { useLauncherEscapeInterceptor } from './launcherEscapeInterceptor'
import { explicitRunReason } from '../../workspace/launcher/commandPreviewPolicy'
import { getHostOutputIntent } from '../../workspace/launcher/output'
import { getResultTextOverride } from '../../workspace/launcher/resultTextOverride'

/** Suggest row: keep keyboard highlight in view (same as result / mixed list). */
function CollectInputSuggestRow({
  choice,
  selected,
  fallbackIcon,
  disabled,
  onActivateChoice,
  onSecondaryAction,
}: {
  choice: LauncherResultChoice
  selected: boolean
  fallbackIcon?: IconRef
  disabled?: boolean
  onActivateChoice: (choice: LauncherResultChoice) => void
  onSecondaryAction?: (choice: LauncherResultChoice, actionId: string) => void
}) {
  const ref = useRef<HTMLDivElement>(null)
  const secondary = choice.secondaryActions ?? []

  useEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: 'nearest' })
  }, [selected])

  return (
    <div
      ref={ref}
      className={`l-suggest-row ${selected ? 'sel' : ''}`}
    >
      <button
        type="button"
        tabIndex={-1}
        className="l-suggest-row-main"
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => onActivateChoice(choice)}
      >
        <span className="r-ico r-favicon" aria-hidden>
          {resolveIcon(
            choice.icon ?? fallbackIcon,
            18,
            choice.title,
          )}
        </span>
        <div className="r-main">
          <span className="r-title">{choice.title}</span>
          {choice.subtitle ? (
            <span className="r-desc" title={choice.subtitle}>{choice.subtitle}</span>
          ) : null}
        </div>
        {selected ? <span className="r-kbd">↵</span> : null}
      </button>
      {onSecondaryAction && secondary.map((action) => (
        <Tooltip key={action.id} label={action.title}>
          <button
            type="button"
            tabIndex={-1}
            className="l-suggest-row-secondary"
            disabled={disabled}
            aria-label={action.title}
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.preventDefault()
              event.stopPropagation()
              onSecondaryAction(choice, action.id)
            }}
          >
            {action.icon ? resolveIcon(action.icon, 14) : '×'}
          </button>
        </Tooltip>
      ))}
    </div>
  )
}

/** Extract single-text live preview from pure-function preview output. */
function extractLivePreviewText(output?: LauncherOutput): string | null {
  if (!output?.choices?.length) return null
  // Suggest lists are multi-row navigation, not a preview well.
  if (output.choices.length !== 1) return null
  const choice = output.choices[0]
  const text = (choice.preview ?? choice.title ?? '').trim()
  return text || null
}

/** ⌘/Ctrl+A selects only the preview text (not the whole launcher). */
function selectPreviewText(event: KeyboardEvent<HTMLElement>) {
  if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'a') return
  event.preventDefault()
  event.stopPropagation()
  const node = event.currentTarget.querySelector('.launcher-preview-text')
  const sel = window.getSelection()
  if (!node || !sel) return
  const range = document.createRange()
  range.selectNodeContents(node)
  sel.removeAllRanges()
  sel.addRange(range)
}

const LazyLauncherMarkdown = lazy(() =>
  import('./LauncherMarkdown').then((module) => ({ default: module.LauncherMarkdown })),
)

function PreviewText({ text, format, label }: { text: string; format?: LauncherTextFormat; label: string }) {
  if (format === 'markdown') {
    return (
      <div tabIndex={0} aria-label={label} onKeyDown={selectPreviewText}>
        <div className="launcher-preview-text">
          <Suspense fallback={<pre>{text}</pre>}>
            <LazyLauncherMarkdown text={text} />
          </Suspense>
        </div>
      </div>
    )
  }
  return (
    <pre tabIndex={0} aria-label={label} onKeyDown={selectPreviewText}>
      <span className="launcher-preview-text">{text}</span>
    </pre>
  )
}

export function GlobalLauncherCollectInputFrame({
  isImeComposingRef,
  inputRef,
  bindSearchInputRef,
  frame,
  busy,
  deliveryIntent,
  error,
  locale,
  paramChips,
  scopeLabel,
  onInputChange,
  onBack,
  onExitCommand,
  onActivateChoice,
  onSecondaryAction,
  onPastePreviewText,
  onSubmitPrimary,
  onOpenAiSettings,
  attachedBlock,
  onRemoveBlock,
  onParamChange,
  onPasteAsBlock,
  onBlockTextChange,
  onSyncBlock,
  onCopyAll,
}: {
  isImeComposingRef: RefObject<boolean>
  inputRef: RefObject<HTMLInputElement | HTMLTextAreaElement | null>
  bindSearchInputRef?: (node: HTMLInputElement | HTMLTextAreaElement | null) => void
  frame: CollectInputFrame
  busy: boolean
  deliveryIntent?: LauncherControllerState['deliveryIntent']
  error?: string | null
  locale: Locale
  scopeLabel?: string
  paramChips: { label: string; value: string }[]
  onInputChange: (value: string) => void
  /** Empty ⌫ / Esc: stack-style (re-enter last param, then leave command). */
  onBack: () => void
  /** Command-tag ×: exit whole command to search. */
  onExitCommand?: () => void
  onActivateChoice: (choice: LauncherResultChoice) => void
  /** Host wiring: run a secondary action by id (plugin defines the action ids). */
  onSecondaryAction?: (choice: LauncherResultChoice, actionId: string) => void
  /** Paste live-preview text into the frontmost app (package 4 destination). */
  onPastePreviewText?: (choice: LauncherResultChoice) => void | Promise<void>
  /** Enter when no destination chrome — default submit path. */
  onSubmitPrimary?: () => void
  onOpenAiSettings?: () => void
  /** Host Block backing frame.blockText, used for its label. */
  attachedBlock?: LauncherObjectBlock | null
  onRemoveBlock?: () => void
  /** ⇥: edit parameters; absent when the command has none. */
  onParamChange?: (key: string, value: unknown) => boolean | undefined
  /** A paste that does not fit the input line becomes the Block. */
  onPasteAsBlock?: (text: string) => void
  /** ⌘E editing of the Block text. */
  onBlockTextChange?: (text: string) => void
  /** Editing ended with changed text: replace the list Block. */
  onSyncBlock?: (text: string) => void
  /** ⌘↵ on a list of text results. */
  onCopyAll?: () => void
}) {
  const placeholder = frame.input.placeholderI18n?.[locale] ?? frame.input.placeholder ?? ''
  const previewChoices = frame.previewOutput?.choices ?? []
  const selectedIndex = frame.selectedSuggestionIndex ?? -1
  const hasSuggestions = previewChoices.length > 0
  const isSuggestMode = Boolean(frame.item.suggest)
  const livePreviewText = !isSuggestMode ? extractLivePreviewText(frame.previewOutput) : null
  const showLivePreview = !isSuggestMode && !frame.item.metadataInput
  const hasBlock = frame.blockText !== undefined
  const block = useMemo(() => {
    if (frame.blockText === undefined) return null
    return attachedBlock?.payloadText === frame.blockText ? attachedBlock : createQueryObjectBlock({ query: frame.blockText })
  }, [attachedBlock, frame.blockText])
  const materialText = frame.blockText ?? frame.inputText
  const isAi = Boolean(frame.item.aiSend)
  const aiTarget = frame.aiTarget
  const aiTargetLabel = aiTarget ? aiTargetName(aiTarget) : ''
  const aiSecretBlocked = useMemo(
    () => (isAi && materialText ? !decideAiSend({ text: materialText }).allowed : false),
    [isAi, materialText],
  )
  const aiError = aiSecretBlocked ? t(locale, 'aiSendGate.secret')
    : isAi && aiTarget && aiTarget.status !== 'ready' ? t(locale, 'aiSendGate.unavailable', { reason: t(locale, `aiSendGate.${aiUnavailableReasonKey(aiTarget.reason)}`) }) : ''

  // Streamed partial output of the running command.
  const progress = busy ? frame.progress : undefined
  // A running command (not an output delivery) shows its status in the preview well.
  const [expanded, setExpanded] = useState(false)
  const editorRef = useRef<HTMLTextAreaElement>(null)
  const resultEditorRef = useRef<LauncherResultEditorHandle>(null)
  // Markdown results render as Markdown until the user enters the editor.
  const [editingMarkdown, setEditingMarkdown] = useState(false)
  const isExpanded = expanded && hasBlock
  const collapse = useCallback(() => {
    setExpanded(false)
    if (frame.blockText !== undefined && !frame.blockText.trim()) {
      onRemoveBlock?.()
    } else if (frame.blockText !== undefined && frame.blockText !== attachedBlock?.payloadText) {
      onSyncBlock?.(frame.blockText)
    }
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [attachedBlock?.payloadText, frame.blockText, inputRef, onRemoveBlock, onSyncBlock])
  // Esc closes the expanded editor first (one layer back).
  const escapeEditor = useCallback((event: globalThis.KeyboardEvent) => {
    event.preventDefault()
    event.stopPropagation()
    collapse()
    return true
  }, [collapse])
  useLauncherEscapeInterceptor(isExpanded ? escapeEditor : null)
  useEffect(() => {
    if (isExpanded) {
      requestAnimationFrame(() => {
        const el = editorRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange(el.value.length, el.value.length)
      })
    }
  }, [isExpanded])
  const filterText = materialText.trim()
  const hasInput = Boolean(filterText || frame.input.allowEmptyInput)
  // Tools with side effects and very large material wait for ↵; their result then shows until the input changes.
  const explicitReason = showLivePreview && hasInput && frame.previewInputText !== materialText
    ? explicitRunReason(frame.item, materialText)
    : undefined
  // Several text results: a list (↵ copies the selected row, ⌘↵ copies all).
  const isList = showLivePreview && !explicitReason && previewChoices.length > 1
  const listIndex = Math.min(Math.max(0, selectedIndex), previewChoices.length - 1)
  // Local latch: never blank the well while typing — only replace when a new text arrives.
  const [latchedPreviewText, setLatchedPreviewText] = useState<string | null>(null)
  if (!hasInput && latchedPreviewText !== null) {
    setLatchedPreviewText(null)
  } else if (hasInput && livePreviewText && latchedPreviewText !== livePreviewText) {
    setLatchedPreviewText(livePreviewText)
  }
  const displayPreviewText = hasInput && !isList ? (livePreviewText ?? latchedPreviewText) : null
  // Preview is fresh only when it was computed for the current inputText.
  const previewFresh = Boolean(
    (livePreviewText || isList)
    && frame.previewInputText !== undefined
    && frame.previewInputText === materialText,
  )
  // Empty well only when input is empty.
  const showLiveEmpty = showLivePreview && !hasInput
  // Suggest-backed collect-input: empty choices after load = true empty state (not a fake row).
  const showEmptyState = isSuggestMode && !busy && !hasSuggestions && frame.previewInputText !== undefined
  const commandTitle = resolveDisplayTitle(frame.item.display, locale)
  const previewChoice = explicitReason ? undefined : isList ? previewChoices[listIndex] : livePreviewText ? previewChoices[0] : undefined
  const canCopyAll = isList && previewFresh && Boolean(onCopyAll) && previewChoices.every((choice) => getHostOutputIntent(choice) === 'copy')
  const freshChoice = previewChoice && previewFresh ? previewChoice : undefined
  const hasReturn = Boolean(freshChoice?.secondaryActions?.some((a) => a.id === 'return-to-launcher'))
  const canPaste = showLivePreview && Boolean(onPastePreviewText) && (!isAi || previewFresh)
  const app = useForegroundAppName()

  const pastePreview = async () => {
    if (busy) return
    // A stale preview must neither paste old text nor fall through to Copy.
    if (!freshChoice) {
      showToast(t(locale, 'palette.outputPastePreviewPending'), 'info')
      return
    }
    await onPastePreviewText?.(freshChoice)
  }
  const runPrimary = async () => {
    if (busy || (isAi && !freshChoice && (!hasInput || aiError || aiTarget?.status !== 'ready'))) return
    // No fresh preview for the current input → full submit (fresh execute).
    if (!freshChoice) { onSubmitPrimary?.(); return }
    await onActivateChoice(freshChoice)
  }
  const extraMenu = useCommandMenuActions(
    freshChoice ? displayPreviewText : null,
    frame.item.systemKey,
    locale,
    () => (freshChoice ? getResultTextOverride(freshChoice) : undefined) ?? (freshChoice ? displayPreviewText : null),
  )
  const menu: LauncherCommandMenuAction[] = [
    ...(freshChoice && hasReturn
      ? [{ id: 'continue', label: t(locale, 'outputActions.continue'), run: () => onSecondaryAction?.(freshChoice, 'return-to-launcher') }]
      : []),
    ...(freshChoice && displayPreviewText
      ? [{ id: 'open-editor', label: t(locale, 'outputActions.openEditor'), run: async () => {
          const { overwriteQuickEditorText } = await import('../../workspace/quickEditor/quickEditorRequests')
          await overwriteQuickEditorText(getResultTextOverride(freshChoice) ?? displayPreviewText, { source: 'tool-result' })
        } }]
      : []),
    ...extraMenu,
  ]
  const primaryLabel = isAi && !freshChoice ? t(locale, 'aiSendGate.send') : !hasInput
    ? undefined
    : error && !freshChoice
      ? t(locale, 'palette.outputRetry')
      : freshChoice ? t(locale, getHostOutputIntent(freshChoice) === 'replace-active-text' ? 'quickEditor.replace' : 'outputActions.copy') : t(locale, 'palette.quickEntryRun')

  const resultFormat = previewChoices[0]?.previewFormat
  const showResultEditor = Boolean(displayPreviewText) && !progress && !(isAi && !previewFresh)
    && (resultFormat !== 'markdown' || editingMarkdown)
  const canEnterResultEditor = showLivePreview && !isList && Boolean(displayPreviewText) && !progress && !(isAi && !previewFresh)
  const enterResultEditor = () => {
    if (resultFormat === 'markdown') setEditingMarkdown(true)
    requestAnimationFrame(() => resultEditorRef.current?.focus())
  }
  const exitResultEditor = useCallback(() => {
    // Keep the editor mounted if the user edited Markdown output so what is displayed matches what will be copied.
    const edited = freshChoice ? getResultTextOverride(freshChoice) : undefined
    if (edited === undefined) setEditingMarkdown(false)
    requestAnimationFrame(() => inputRef.current?.focus())
  }, [freshChoice, inputRef])

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    if (shouldIgnoreImeKeyDown(event, isImeComposingRef)) return
    if (hasBlock && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'e') {
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat) return
      setExpanded(true)
      return
    }
    if (event.key === 'Backspace' && !frame.inputText) {
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat) return
      // Right to left: the Block first, then the command token.
      if (hasBlock) onRemoveBlock?.()
      else onBack()
      return
    }
    if (event.key === 'Tab') {
      // ⇥ only opens parameters; it never moves focus out to icon buttons.
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat) return
      if (onParamChange && !busy && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.currentTarget.closest('.l-search')?.querySelector<HTMLButtonElement>('[data-value-chip]')?.click()
      }
      return
    }
    if (event.key === 'ArrowDown' && canEnterResultEditor && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const field = event.currentTarget
      if ((field.selectionEnd ?? 0) < field.value.length) return
      event.preventDefault()
      event.stopPropagation()
      enterResultEditor()
      return
    }
    if (event.key === 'Enter') {
      // Suggest mode: panel keyboard owns ↑↓/Enter via controller.
      if (isSuggestMode) return
      event.preventDefault()
      event.stopPropagation()
      if (event.repeat || busy) return
      if (frame.item.metadataInput) {
        if (!event.shiftKey && !event.altKey) onSubmitPrimary?.()
        return
      }
      // ↵ runs the primary action, ⌘↵ copies a whole list; ⇧↵ pastes into the previous app.
      if (event.altKey) return
      if ((event.metaKey || event.ctrlKey) && canCopyAll) { onCopyAll?.(); return }
      if (event.shiftKey) { if (canPaste) void pastePreview(); return }
      void runPrimary()
    }
  }

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (hasBlock || !showLivePreview || !onPasteAsBlock) return
    const pasted = event.clipboardData.getData('text/plain')
    const field = event.currentTarget
    const merged = frame.inputText.slice(0, field.selectionStart ?? frame.inputText.length) + pasted +
      frame.inputText.slice(field.selectionEnd ?? frame.inputText.length)
    if (!shouldPasteAsBlock(pasted, measureWrappedLines(field, merged))) return
    event.preventDefault()
    onPasteAsBlock(merged)
  }

  // The expanded Block is an editor: ↵ breaks lines, ⌘↵ runs, ⌘E collapses.
  const handleEditorKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Escape') return
    event.stopPropagation()
    if (event.key === 'Tab') { event.preventDefault(); return }
    if (shouldIgnoreImeKeyDown(event, isImeComposingRef)) return
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'e') {
      event.preventDefault()
      if (event.repeat) return
      collapse()
      return
    }
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.altKey) {
      event.preventDefault()
      if (event.repeat) return
      if (event.shiftKey) {
        if (canPaste) void pastePreview()
      } else {
        void runPrimary()
      }
      return
    }
    if (event.key === 'Backspace' && !frame.blockText) {
      event.preventDefault()
      if (event.repeat) return
      setExpanded(false)
      onRemoveBlock?.()
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }

  const blockTextNormalized = useMemo(() => (frame.blockText ?? '').replace(/\r\n|\r/g, '\n'), [frame.blockText])
  const blockRows = useMemo(() => {
    let lines = 1
    for (let i = 0; i < blockTextNormalized.length; i += 1) {
      if (blockTextNormalized.charCodeAt(i) === 10) {
        lines += 1
        if (lines >= 10) break
      }
    }
    return Math.min(10, Math.max(3, lines))
  }, [blockTextNormalized])

  return (
    <>
      <div className="global-launcher-header l-search">
        {scopeLabel && <span className="quick-editor-command-scope">{scopeLabel}</span>}
        <LauncherCommandTag
          title={commandTitle}
          icon={frame.item.display.icon}
          locale={locale}
          onRemove={() => {
            if (isExpanded && frame.blockText !== undefined && frame.blockText !== attachedBlock?.payloadText) {
              onSyncBlock?.(frame.blockText)
            }
            ;(onExitCommand ?? onBack)()
          }}
        />
        {block && !isExpanded && (
          <ObjectBlockToken
            block={block}
            locale={locale}
            onEdit={() => setExpanded(true)}
            onRemove={() => onRemoveBlock?.()}
          />
        )}
        {isExpanded && (
          <textarea
            ref={editorRef}
            className="launcher-block-editor mono"
            value={blockTextNormalized}
            rows={blockRows}
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            aria-label={t(locale, 'palette.expandBlock')}
            data-no-drag
            data-launcher-scrollable
            onChange={(event) => onBlockTextChange?.(reconcileMaterialTextInput(frame.blockText ?? '', event.target.value))}
            onKeyDown={handleEditorKeyDown}
            onWheel={(event) => event.stopPropagation()}
          />
        )}
        <LauncherAutoGrowInput
          ref={bindSearchInputRef ?? (inputRef as RefObject<HTMLTextAreaElement | null>)}
          value={frame.inputText}
          autoFocus
          readOnly={hasBlock}
          hidden={isExpanded}
          onChange={(value) => { if (!hasBlock) onInputChange(value) }}
          onKeyDown={handleInputKeyDown}
          onPaste={handlePaste}
          placeholder={hasBlock ? t(locale, 'palette.blockInputHint') : placeholder}
          className="mono"
          style={{ caretColor: 'var(--foreground, currentColor)' }}
        />
        {onParamChange ? <LauncherValueChips frame={frame} locale={locale} disabled={busy} onChange={onParamChange} /> : <LauncherParamChipTrail chips={paramChips} />}
        {busy && !showLivePreview && (
          <span className="meta anim-running-pulse" role="status">{t(locale, deliveryIntent === 'copy' ? 'palette.outputCopying' : deliveryIntent ? 'palette.outputDelivering' : 'palette.outputRunning')}</span>
        )}
      </div>
      <WindowFeedback mode="error" />
      {error && (
        <div role="alert" className="px-3.5 py-2 text-[length:var(--text-xs)]" style={{ color: 'var(--destructive)' }}>
          {error}
        </div>
      )}
      {aiError && <div role="alert" className="launcher-ai-error">{aiError}{aiTarget?.status !== 'ready' && onOpenAiSettings && <button type="button" onClick={onOpenAiSettings}>{t(locale, 'aiSendGate.openSettings')}</button>}</div>}
      {isAi && !previewFresh && !progress && <p className="ai-send-disclosure launcher-ai-disclosure">
        {aiTarget?.status === 'ready' ? t(locale, 'aiSendGate.pressEnter', { target: aiTargetLabel }) : t(locale, 'aiSendGate.checking')}
        {' · '}{t(locale, 'aiSendGate.total', { count: materialText.length })}
      </p>}
      {showLivePreview && (
        <>
          {showLiveEmpty && !isAi ? (
            <EmptyState
              testId="launcher-preview-well"
              title={t(locale, 'palette.livePreviewEmpty')}
            />
          ) : isList ? (
            <div className="global-launcher-body l-results l-suggest-list" data-testid="launcher-preview-list" data-stale={previewFresh ? undefined : 'true'}>
              {previewChoices.map((choice, index) => (
                <CollectInputSuggestRow
                  key={choice.id}
                  choice={choice}
                  selected={index === listIndex}
                  fallbackIcon={frame.item.display.icon}
                  disabled={busy || !previewFresh}
                  onActivateChoice={onActivateChoice}
                />
              ))}
            </div>
          ) : (
            // Always keep the well mounted while typing so window height does not thrash.
            // Text only replaces when a new preview arrives (lastPreviewRef latch).
            <div
              className="launcher-preview-well"
              data-testid="launcher-preview-well"
              data-no-drag
              data-launcher-scrollable
              data-stale={displayPreviewText && !previewFresh ? 'true' : undefined}
              aria-live="polite"
              onMouseDown={(event) => {
                // Keep focus/selection inside the well; don't let panel drag steal the gesture.
                event.stopPropagation()
              }}
              onWheel={(event) => {
                event.stopPropagation()
              }}
            >
              {isAi && !previewFresh && !progress ? (
                aiSecretBlocked || block?.secretMasked ? (
                  <PreviewText text={t(locale, 'aiSendGate.secret')} label={t(locale, 'palette.preview')} />
                ) : (
                  <PreviewText text={materialText} label={t(locale, 'palette.preview')} />
                )
              ) : progress ? (
                <PreviewText text={progress.text} format={progress.format} label={t(locale, 'palette.preview')} />
              ) : showResultEditor && displayPreviewText ? (
                <LauncherResultEditor
                  ref={resultEditorRef}
                  choice={freshChoice}
                  text={displayPreviewText}
                  language={previewChoices[0]?.previewLanguage ?? (resultFormat === 'markdown' ? 'markdown' : undefined)}
                  label={t(locale, 'palette.preview')}
                  onExit={exitResultEditor}
                  onSubmit={() => void runPrimary()}
                  onPaste={canPaste && freshChoice ? () => void pastePreview() : undefined}
                />
              ) : displayPreviewText ? (
                <div onDoubleClick={enterResultEditor}>
                  <PreviewText text={displayPreviewText} format={resultFormat} label={t(locale, 'palette.preview')} />
                </div>
              ) : null}
            </div>
          )}
        </>
      )}
      {isSuggestMode && hasSuggestions && (
        <div className="global-launcher-body l-results l-suggest-list">
          {previewChoices.map((choice, index) => (
            <CollectInputSuggestRow
              key={choice.id}
              choice={choice}
              selected={index === selectedIndex}
              fallbackIcon={frame.item.display.icon}
              disabled={busy}
              onActivateChoice={onActivateChoice}
              onSecondaryAction={onSecondaryAction}
            />
          ))}
        </div>
      )}
      {showEmptyState && (
        <EmptyState
          title={t(locale, filterText ? 'palette.collectInputEmptyTitle' : 'palette.collectInputSuggestEmptyTitle')}
          icon={filterText ? <CornerDownLeft size={24} strokeWidth={1.75} /> : <History size={24} strokeWidth={1.75} />}
          hint={
            filterText
              ? t(locale, 'palette.collectInputEmptyFilterHint', { query: filterText })
              : t(locale, 'palette.collectInputSuggestEmptyHint')
          }
          action={(
            <button
              type="button"
              className="launcher-empty-well-back"
              data-testid="launcher-collect-empty-back"
              data-no-drag
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onBack()}
            >
              {t(locale, 'palette.back')}
              <kbd>esc</kbd>
            </button>
          )}
        />
      )}
      {showLivePreview ? (
        <LauncherCommandFooter
          locale={locale}
          busy={busy}
          primaryDisabled={isAi && !freshChoice && (!hasInput || Boolean(aiError) || aiTarget?.status !== 'ready')}
          primaryOnly={isAi && !freshChoice}
          status={frame.aiDisclosure ? { text: t(locale, 'aiSendGate.sentTo', { target: frame.aiDisclosure.target }), running: busy } : busy
            ? { text: t(locale, deliveryIntent === 'copy' ? 'palette.outputCopying' : deliveryIntent ? 'palette.outputDelivering' : 'palette.runningStop'), running: !deliveryIntent }
            : explicitReason && !isAi ? { text: t(locale, explicitReason === 'large' ? 'palette.largeInputRunHint' : 'palette.explicitRunHint') } : undefined}
          primaryLabel={primaryLabel}
          onPrimary={() => void runPrimary()}
          pasteApp={app}
          onPaste={canPaste && freshChoice ? () => void pastePreview() : undefined}
          menu={menu}
          onBack={onBack}
          hints={(
            <>
              {canCopyAll && <LauncherHintKey keys="⌘↵" label={t(locale, 'palette.copyAll')} />}
              {hasBlock && <LauncherHintKey keys="⌘E" label={t(locale, isExpanded ? 'palette.collapseBlock' : 'palette.expandBlock')} />}
            </>
          )}
        />
      ) : <div className="global-launcher-footer l-foot">
        {isSuggestMode && hasSuggestions ? (
          <LauncherHintText label={t(locale, 'palette.collectInputSuggestHint')} />
        ) : showEmptyState && filterText ? (
          <LauncherHintKey keys="↵" label={t(locale, 'palette.quickEntryRun')} />
        ) : showEmptyState ? (
          <LauncherHintText label={t(locale, 'palette.collectInputEmptyFooter')} />
        ) : (
          <LauncherHintKey keys="↵" label={t(locale, 'palette.quickEntryRun')} />
        )}
        <button
          type="button"
          className="launcher-footer-back-btn"
          data-testid="launcher-collect-footer-back"
          data-no-drag
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onBack()}
          aria-label={t(locale, 'palette.back')}
        >
          <LauncherHintKey keys="esc" label={t(locale, 'palette.back')} />
        </button>
      </div>}
    </>
  )
}
