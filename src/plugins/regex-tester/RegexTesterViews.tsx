import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Sparkles } from 'lucide-react'
import type { PluginSurfaceProps } from '@hiven/plugin'
import {
  SurfaceHeaderField,
  SurfaceHeaderActions,
  SurfaceStatus,
  SurfaceError,
  ActionBar,
  Button,
  ValueChip,
  RowList,
  EmptyState,
  TextArea,
  TextInput,
} from '@hiven/plugin-ui'
import { MAX_REGEX_MATCHES, type MatchResult } from './regexCore'
import { useRegexExecution } from './useRegexExecution'
import { extractRegexMatches, type RegexExtractionTarget } from './extractMatches'
import { createAiCandidateSession, type AiCandidateState } from './aiCandidateSession'
import { AiCandidateControls } from './AiCandidateControls'
import './style.css'

const COMMON_FLAGS = ['g', 'i', 'm', 's', 'u', 'd', 'v', 'y'] as const
const IDLE_AI_STATE: AiCandidateState = { status: 'idle' }

function normalizeRegexFlags(prev: string, nextValues: string[]): string {
  const ordered = COMMON_FLAGS.filter((flag) => nextValues.includes(flag))
  // JS RegExp forbids u and v simultaneously; keep whichever was newly toggled on.
  if (ordered.includes('u') && ordered.includes('v')) {
    const removeFlag = prev.includes('u') ? 'u' : 'v'
    return ordered.filter((flag) => flag !== removeFlag).join('')
  }
  return ordered.join('')
}

function buildHighlightedSegments(text: string, matches: readonly MatchResult[], activeMatch: number) {
  if (!text || matches.length === 0 || text.length > 60_000) return null
  const parts: Array<{ text: string; active?: boolean; matched?: boolean; key: number }> = []
  let cursor = 0
  const capped = matches.slice(0, 400)
  for (let i = 0; i < capped.length; i++) {
    const match = capped[i]
    const start = match.index
    const end = match.index + match.text.length
    if (start < cursor || end <= start || end > text.length) continue
    if (start > cursor) parts.push({ text: text.slice(cursor, start), key: cursor })
    parts.push({ text: text.slice(start, end), matched: true, active: i === activeMatch, key: start })
    cursor = end
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), key: cursor })
  return parts
}

function formatMatchDescription(match: MatchResult, t: (key: string) => string): string {
  const parts: string[] = [`${match.line}:${match.col}`]
  const namedEntries = Object.entries(match.namedGroups ?? {})
  if (namedEntries.length > 0) {
    parts.push(namedEntries.map(([name, val]) => `${name}=${val === undefined ? t('surface.missingGroup') : val || t('surface.emptyGroup')}`).join(', '))
  } else if (match.groups.length > 0) {
    parts.push(match.groups.map((group, i) => `$${i + 1}=${group === undefined ? t('surface.missingGroup') : group || t('surface.emptyGroup')}`).join(', '))
  }
  return parts.join(' · ')
}

export function RegexTesterSurface(props: PluginSurfaceProps) {
  const { host, t } = props
  const [aiOpen, setAiOpen] = useState(false)
  const [rightTab, setRightTab] = useState<'matches' | 'extract'>('matches')
  const [pattern, setPattern] = useState('[a-z]+')
  const [flags, setFlags] = useState('g')
  const [sourceText, setSourceText] = useState(() => props.initialText ?? '')
  const initialMountRef = useRef({ initialText: props.initialText, clipboard: host.clipboard })
  useEffect(() => {
    let live = true
    const init = initialMountRef.current
    if (!init.initialText) void init.clipboard.readText().then(text => { if (live) setSourceText(previous => previous || text) }).catch(() => {})
    return () => { live = false }
  }, [])
  const [aiStateEntry, setAiStateEntry] = useState<{
    ai: PluginSurfaceProps['host']['ai']
    owner: PluginSurfaceProps['host']['deliveryFeedbackOwner']
    state: AiCandidateState
  }>(() => ({ ai: host.ai, owner: host.deliveryFeedbackOwner, state: IDLE_AI_STATE }))
  const aiState = aiStateEntry.ai === host.ai && aiStateEntry.owner === host.deliveryFeedbackOwner ? aiStateEntry.state : IDLE_AI_STATE
  const aiSession = useRef<ReturnType<typeof createAiCandidateSession> | null>(null)
  useLayoutEffect(() => {
    const session = createAiCandidateSession(host.ai, (nextState) => {
      setAiStateEntry({ ai: host.ai, owner: host.deliveryFeedbackOwner, state: nextState })
    })
    aiSession.current = session
    const unsubscribe = host.deliveryFeedbackOwner?.subscribeInvalidation(() => session.invalidate())
    return () => { unsubscribe?.(); session.dispose(); aiSession.current = null }
  }, [host.ai, host.deliveryFeedbackOwner])
  useLayoutEffect(() => { aiSession.current?.invalidate() }, [props.initialText])
  const matchScopeKey = `${flags}\0${pattern}\0${sourceText}`
  const [activeMatchState, setActiveMatchState] = useState<{ key: string; index: number }>({ key: matchScopeKey, index: -1 })
  const activeMatch = activeMatchState.key === matchScopeKey ? activeMatchState.index : -1
  const setActiveMatch = (index: number) => setActiveMatchState({ key: matchScopeKey, index })
  const sourceRef = useRef<HTMLTextAreaElement>(null)
  const backdropRef = useRef<HTMLPreElement>(null)
  const execution = useRegexExecution(pattern, flags, sourceText, host.deliveryFeedbackOwner)
  const result = execution.result
  const [extractionTarget, setExtractionTarget] = useState<RegexExtractionTarget>('whole')
  const extractionOptions = useMemo(() => [
    { value: 'whole', label: t('surface.wholeMatch') },
    ...Array.from({ length: result.matches[0]?.groups.length ?? 0 }, (_, index) => ({
      value: `group:${index + 1}`, label: t('surface.captureGroup', { number: index + 1 }),
    })),
    ...Object.keys(result.matches[0]?.namedGroups ?? {}).map((name) => ({
      value: `name:${name}`, label: t('surface.namedGroup', { name }),
    })),
  ], [result, t])
  const flagOptions = useMemo(() => COMMON_FLAGS.map((flag) => ({
    value: flag,
    label: flag,
    description: t(`flag.${flag}`),
  })), [t])
  const extraction = useMemo(() => result.status === 'ready' ? extractRegexMatches(result, extractionTarget) : { status: 'invalid' as const, text: '' }, [result, extractionTarget])
  const highlightedSegments = useMemo(
    () => (result.status === 'ready' ? buildHighlightedSegments(sourceText, result.matches, activeMatch) : null),
    [result, sourceText, activeMatch],
  )
  const currentResultRef = useRef<typeof result | null>(result)
  useLayoutEffect(() => {
    currentResultRef.current = result
  }, [result])
  const activeRef = useRef(true)
  const actionEpochRef = useRef(0)
  const [actionEpoch, setActionEpoch] = useState(0)
  const sourceLines = sourceText ? sourceText.split('\n').length : 0

  useEffect(() => {
    activeRef.current = true
    return () => { activeRef.current = false }
  }, [])

  const { deliveryFeedbackOwner, subscribeLeaveIntent } = host
  const cancelExecutionRef = useRef(execution.cancel)
  useLayoutEffect(() => {
    cancelExecutionRef.current = execution.cancel
  }, [execution.cancel])

  // Revoke rendered actions immediately, before an input change commits a new render.
  const invalidateResult = useCallback((cancelExecution = true) => {
    aiSession.current?.invalidate()
    if (cancelExecution) cancelExecutionRef.current()
    currentResultRef.current = null
    actionEpochRef.current += 1
    setActionEpoch(actionEpochRef.current)
  }, [])

  useLayoutEffect(() => deliveryFeedbackOwner?.subscribeInvalidation(() => invalidateResult(false)), [deliveryFeedbackOwner, invalidateResult])
  useLayoutEffect(() => subscribeLeaveIntent?.(() => invalidateResult()), [subscribeLeaveIntent, invalidateResult])

  const revealMatch = (match: MatchResult, index: number) => {
    setActiveMatch(index)
    requestAnimationFrame(() => {
      if (!activeRef.current || currentResultRef.current !== result || actionEpochRef.current !== actionEpoch) return
      const textarea = sourceRef.current
      if (!textarea) return
      textarea.focus()
      textarea.setSelectionRange(match.index, match.index + match.text.length)
    })
  }

  const syncBackdropScroll = () => {
    const textarea = sourceRef.current
    const backdrop = backdropRef.current
    if (!textarea || !backdrop) return
    backdrop.scrollTop = textarea.scrollTop
    backdrop.scrollLeft = textarea.scrollLeft
  }

  return (
    <section className="regex-tester-surface" aria-label={t('surface.title')}>
      <SurfaceHeaderField>
        <span className="regex-tester-surface__pattern-wrap">
          <span className="regex-tester-surface__slash" aria-hidden="true">/</span>
          <TextInput
            value={pattern}
            className="regex-tester-surface__pattern"
            onChange={event => { invalidateResult(); setPattern(event.target.value) }}
            placeholder={t('panel.regex.pattern')}
            aria-label={t('panel.regex.pattern')}
            spellCheck={false}
            autoFocus
            data-plugin-surface-autofocus={aiOpen ? undefined : 'sticky'}
          />
          <span className="regex-tester-surface__slash" aria-hidden="true">/</span>
        </span>
      </SurfaceHeaderField>
      <SurfaceHeaderActions>
        <ValueChip
          label={t('surface.quickFlags')}
          hideLabel
          multiple
          emptyLabel="—"
          value={flags ? flags.split('') : []}
          options={flagOptions}
          onChange={values => {
            invalidateResult()
            setFlags(normalizeRegexFlags(flags, Array.isArray(values) ? values : [String(values)]))
          }}
        />
        <ValueChip hideLabel tabToOpen label={t('surface.extractTarget')} value={extractionTarget}
          options={extractionOptions.some(option => option.value === extractionTarget) ? extractionOptions : [...extractionOptions, { value: extractionTarget, label: t('surface.unavailableGroup') }]}
          onChange={value => { invalidateResult(false); setExtractionTarget(value as RegexExtractionTarget) }} onPreview={value => { invalidateResult(false); setExtractionTarget(value as RegexExtractionTarget) }} />
        <Button
          type="button"
          variant="ghost"
          className={`regex-tester-surface__ai-trigger${aiOpen ? ' is-active' : ''}`}
          onClick={() => setAiOpen((prev) => !prev)}
          title={t('ai.title')}
        >
          <Sparkles size={13} aria-hidden="true" />
          <span>{t('surface.aiShort')}</span>
        </Button>
      </SurfaceHeaderActions>
      <SurfaceError>{['invalid','timeout','failed'].includes(result.status) ? <span>{t(result.status === 'invalid' ? 'error.invalid' : `execution.${result.status}`)}{result.status === 'invalid' && <code> · {result.error}</code>}</span>
        : ['missing-group','empty-group','truncated','too-large'].includes(extraction.status) ? t(`extraction.${extraction.status}`, { limit: MAX_REGEX_MATCHES }) : null}</SurfaceError>
      <SurfaceStatus>{result.status === 'running' || result.status === 'cancelled' ? t(`execution.${result.status}`) : extraction.status === 'empty-matches' ? t('surface.emptyMatches') : t('panel.regex.matches', { count: result.matches.length })}</SurfaceStatus>
      <AiCandidateControls open={aiOpen} close={() => { aiSession.current?.invalidate(); setAiOpen(false) }}
        host={host} t={t} state={aiState}
        invalidate={() => aiSession.current?.invalidate()}
        generate={(input, selection) => { if (host.deliveryFeedbackOwner?.isCurrent() !== false) void aiSession.current?.generate(input, selection) }}
        cancel={() => aiSession.current?.cancel()}
        adopt={() => {
          if (host.deliveryFeedbackOwner?.isCurrent() === false) return
          const candidate = aiSession.current?.adopt()
          if (!candidate) return
          invalidateResult()
          setPattern(candidate.pattern)
          setFlags(candidate.flags)
        }}
      />

      <div className="regex-tester-surface__body">
        <label className="regex-tester-surface__pane regex-tester-surface__pane--source">
          <span className="regex-tester-surface__pane-header">
            <strong>{t('surface.sampleText')}</strong>
            <small>{t('surface.sourceStats', { lines: sourceLines, chars: sourceText.length })}</small>
          </span>
          <div className="regex-tester-surface__editor-stack">
            {highlightedSegments && (
              <pre ref={backdropRef} className="regex-tester-surface__backdrop" aria-hidden="true">
                {highlightedSegments.map((segment) => segment.matched
                  ? <mark key={segment.key} className={segment.active ? 'is-active' : undefined}>{segment.text}</mark>
                  : <Fragment key={segment.key}>{segment.text}</Fragment>)}
                {'\n'}
              </pre>
            )}
            <TextArea
              ref={sourceRef}
              variant="editor"
              className="regex-tester-surface__source-textarea"
              value={sourceText}
              onScroll={syncBackdropScroll}
              onChange={(event) => { invalidateResult(); setSourceText(event.target.value) }}
              placeholder={t('surface.samplePlaceholder')}
              spellCheck={false}
            />
          </div>
        </label>
        <div className="regex-tester-surface__pane regex-tester-surface__pane--matches">
          <span className="regex-tester-surface__pane-header">
            <span className="regex-tester-surface__pane-tabs" role="tablist">
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === 'matches'}
                className={`regex-tester-surface__pane-tab${rightTab === 'matches' ? ' is-active' : ''}`}
                onClick={() => setRightTab('matches')}
              >
                {t('surface.viewMatches')}
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={rightTab === 'extract'}
                className={`regex-tester-surface__pane-tab${rightTab === 'extract' ? ' is-active' : ''}`}
                onClick={() => setRightTab('extract')}
              >
                {t('surface.viewExtract')}
              </button>
            </span>
          </span>
          <div className="regex-tester-surface__matches" aria-live="polite" data-launcher-scrollable>
            {result.status === 'running' || result.status === 'cancelled' ? <p role="status">{t(`execution.${result.status}`)}</p> : null}
            {result.status === 'ready' && result.matches.length === 0 && (
              <EmptyState title={pattern ? t('panel.regex.noMatches') : t('surface.enterPattern')} hint={`⌘K · ${t('ai.title')}`} />
            )}
            {result.status === 'ready' && result.matches.length > 0 && rightTab === 'matches' && (
              <>
                <RowList label={t('surface.matches')} selectedId={String(activeMatch)} onSelect={id => setActiveMatch(Number(id))}
                  onActivate={id => { const index = Number(id); const match = result.matches[index]; if (match) revealMatch(match, index) }}
                  items={result.matches.slice(0, 100).map((match, index) => ({
                    id: String(index),
                    title: match.text || t('surface.emptyGroup'),
                    description: formatMatchDescription(match, t),
                  }))} />
                {result.matches.length > 100 ? (
                  <div className="regex-tester-surface__more">
                    {t('panel.regex.more', { count: result.matches.length - 100 })}
                  </div>
                ) : null}
              </>
            )}
            {result.status === 'ready' && result.matches.length > 0 && rightTab === 'extract' && (
              <pre className="regex-tester-surface__extract-pre">
                {extraction.status === 'ready' ? extraction.text : t('surface.emptyMatches')}
              </pre>
            )}
          </div>
        </div>
      </div>
      <ActionBar>{host.OutputActions && <host.OutputActions text={extraction.status === 'ready' ? extraction.text : ''}
        more={[{ id: 'ai', label: t('ai.title'), run: () => setAiOpen(true) }]} />}</ActionBar>
    </section>
  )
}
