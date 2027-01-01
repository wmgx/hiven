import { useCallback, useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState, useTransition } from 'react'
import { SlidersHorizontal } from 'lucide-react'
import {
  DataGrid,
  type CellCopyArgs,
  type CellKeyDownArgs,
  type CellKeyboardEvent,
  type CellMouseArgs,
  type CellSelectArgs,
  type Column,
} from 'react-data-grid'
import 'react-data-grid/lib/styles.css'
import './style.css'
import type { PluginSurfaceProps } from '@hiven/plugin'
import { ActionBar, SurfaceActionButton, SurfaceHeaderField, SurfaceHeaderActions, SurfaceStatus, SurfaceError, ValueChip, Button, IconButton, Checkbox, SearchField, SegmentedControl, Select, TextArea, TextInput, useImeKeyboard, useLocalEscapeLayer, useSurfaceActions, type SurfaceActionDefinition } from '@hiven/plugin-ui'
import {
  applyTransforms,
  applyTableQuery,
  estimateRowCount,
  outputExtension,
  parseSource,
  processFullSource,
  sliceTable,
  toOutput,
  type DelimiterMode,
  type HeaderMode,
  type OutputMode,
} from './csvCore'
import { columnStatistics, type ColumnStatistics } from './columnStatistics'
import { decodeCsvFileBytes } from './csvFileInput'
import {
  defaultSqlTemplate,
  getSqlCompletions,
  type SqlCompletionItem,
} from './csvSqlFilter'

/** Soft caps keep UI responsive; banner when truncated. */
const PARSE_MAX_ROWS = 8_000
const GRID_MAX_ROWS = 5_000
const OUTPUT_PREVIEW_MAX_ROWS = 1_500
const SOURCE_TEXTAREA_MAX_CHARS = 200_000
/** Above this, skip full JSON re-stringify on every render path. */
const LARGE_SOURCE_CHARS = 512_000
const SAVE_MAX_BYTES = 10 * 1024 * 1024

import {
  blockToTsv,
  fileNameFromPath,
  formatBytes,
  gridColumnIdentities,
  gridColumnKey,
  isInBlock,
  resolveInitialSource,
  type CellBlock,
  type CsvGridRow,
  type FullJobState,
  type GridColumnIdentity,
  type MainView,
  type PositionSort,
} from './csvGridHelpers'
import { IconFolder, IconSortAsc, IconSortDesc, IconSortNone } from './CsvIcons'

const JSON_OUTPUTS: OutputMode[] = ['objects', 'array', 'columns', 'keyed']

export function CsvSurface(props: PluginSurfaceProps) {
  const { host, t } = props
  // Draft lifetime survives a renewed delivery lease (cancelled exit or handoff).
  // Legacy hosts fall back to their stable export callback.
  const owner = host.subscribeLeaveIntent ?? host.saveText ?? host
  const initial = resolveInitialSource(props.initialText)
  const [sourceText, setSourceText] = useState(initial.source)
  const [linkedFileLabel, setLinkedFileLabel] = useState<string | undefined>(initial.fileLabel)
  const [fileError, setFileError] = useState<string | null>(null)
  const [delimiter, setDelimiter] = useState<DelimiterMode>('auto')
  const [header, setHeader] = useState<HeaderMode>('auto')
  const [output, setOutput] = useState<OutputMode>('objects')
  const [minify, setMinify] = useState(false)
  const [inferTypes, setInferTypes] = useState(false)
  const [indent, setIndent] = useState<2 | 4>(2)
  const [tableName, setTableName] = useState('table')
  const [dropEmpty, setDropEmpty] = useState(false)
  const [dedupe, setDedupe] = useState(false)
  const [transpose, setTranspose] = useState(false)
  const [selectedCell, setSelectedCell] = useState<{ rowId: number; columnKey: string } | null>(null)
  const [selectedColumns, setSelectedColumns] = useState<ReadonlySet<string>>(() => new Set())
  const [cellBlock, setCellBlock] = useState<CellBlock | null>(null)
  const [sortColumns, setSortColumns] = useState<readonly PositionSort[]>([])
  const [prevFinalHeaderKey, setPrevFinalHeaderKey] = useState<string | null>(null)
  const [prevSortHeaderKey, setPrevSortHeaderKey] = useState<string | null>(null)
  const [prevOwner, setPrevOwner] = useState<typeof owner>(() => owner)
  const [filterMode, setFilterMode] = useState<'text' | 'sql'>('text')
  const [globalFilter, setGlobalFilter] = useState('')
  const [sqlFilter, setSqlFilter] = useState('')
  const [sqlCursor, setSqlCursor] = useState(0)
  const [sqlSuggestOpen, setSqlSuggestOpen] = useState(false)
  const [sqlSuggestIndex, setSqlSuggestIndex] = useState(0)
  const [mainView, setMainView] = useState<MainView>('table')
  const [optionsOpen, setOptionsOpen] = useState(false)
  const sqlIme = useImeKeyboard()
  const sqlInputRef = useRef<HTMLInputElement>(null)
  const sqlPopupRef = useRef<HTMLUListElement>(null)
  const dragSelectRef = useRef<{
    active: boolean
    start: { rowId: number; columnKey: string }
  } | null>(null)
  const [sourceEditUnlocked, setSourceEditUnlocked] = useState(
    () => initial.source.length <= SOURCE_TEXTAREA_MAX_CHARS,
  )
  const [isParsing, startParseTransition] = useTransition()
  const [fullJob, setFullJob] = useState<FullJobState>({ status: 'idle' })
  if (prevOwner !== owner) {
    setPrevOwner(() => owner)
    setFullJob({ status: 'idle' })
  }
  const abortRef = useRef<AbortController | null>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const openFileAction: SurfaceActionDefinition = {
    id: 'open-file', label: t('action.openFile'), shortcut: 'mod+o', run: () => fileInputRef.current?.click(),
  }
  useSurfaceActions([openFileAction])
  const [fileReadingOwner, setFileReadingOwner] = useState<typeof owner | null>(null)
  const readingFile = fileReadingOwner === owner
  const fileReadRef = useRef<object | null>(null)
  const [resultRevision, setResultRevision] = useState(0)
  const resultRevisionRef = useRef(0)
  const saveSubmissionRef = useRef<AbortController | null>(null)
  const [saveSubmission, setSaveSubmission] = useState<{ owner: typeof owner; controller: AbortController } | null>(null)
  const surfaceLifetimeRef = useRef({ owner, active: false })
  const pendingCopiesRef = useRef(0)
  const saving = saveSubmission?.owner === owner && !saveSubmission.controller.signal.aborted

  useLayoutEffect(() => {
    const lifetime = { owner, active: true }
    surfaceLifetimeRef.current = lifetime
    return () => {
      lifetime.active = false
      saveSubmissionRef.current?.abort()
      saveSubmissionRef.current = null
      fileReadRef.current = null
      abortRef.current?.abort()
      abortRef.current = null
    }
  }, [owner])

  // Revoke the click snapshot before an edit, file read or exit can race its receipt.
  const cancelSubmissions = useCallback(() => {
    resultRevisionRef.current += 1
    setResultRevision(resultRevisionRef.current)
    saveSubmissionRef.current?.abort()
    saveSubmissionRef.current = null
    setSaveSubmission(null)
  }, [])

  const updateResult = useCallback((update: () => void) => {
    // An edit or exit supersedes an in-flight file selection as well as delivery.
    fileReadRef.current = null
    setFileReadingOwner(null)
    setFileError(null)
    cancelSubmissions()
    abortRef.current?.abort()
    abortRef.current = null
    setFullJob({ status: 'idle' })
    update()
  }, [cancelSubmissions])

  // Retain the exact source separately from the old preview fingerprint: same-length
  // middle edits must never make an earlier full result eligible for a new handoff.
  const resultParameters = JSON.stringify([delimiter, header, output, minify, inferTypes, indent, tableName, dropEmpty, dedupe, transpose, filterMode, globalFilter, sqlFilter, sortColumns])
  const { subscribeLeaveIntent: hostSubscribeLeaveIntent } = host
  // Host Back/Escape revokes pending delivery and in-flight reads before leaving.
  useLayoutEffect(() => hostSubscribeLeaveIntent?.(() => {
    fileReadRef.current = null
    setFileReadingOwner(null)
    cancelSubmissions()
    abortRef.current?.abort()
    abortRef.current = null
    setFullJob((job) => job.status === 'running' ? { status: 'idle' } : job)
  }), [hostSubscribeLeaveIntent, cancelSubmissions])


  const deferredSource = useDeferredValue(sourceText)
  const isSourceStale = deferredSource !== sourceText

  const estimatedLines = useMemo(() => estimateRowCount(deferredSource), [deferredSource])
  const isLargeSource = deferredSource.length > LARGE_SOURCE_CHARS
  const sourceTooBigForEditor = sourceText.length > SOURCE_TEXTAREA_MAX_CHARS

  const jobFingerprint = useMemo(
    () =>
      [
        sourceText.length,
        // sample edges so identity changes when content swaps of same length
        sourceText.slice(0, 64),
        sourceText.slice(-64),
        resultParameters,
      ].join('|'),
    [resultParameters, sourceText],
  )

  const parseLimits = useMemo(() => {
    // Preview path only — full file uses processFullSource on demand
    if (isLargeSource || estimatedLines > PARSE_MAX_ROWS * 1.2) {
      return { maxRows: PARSE_MAX_ROWS }
    }
    if (deferredSource.length > 256_000 || estimatedLines > PARSE_MAX_ROWS) {
      return { maxRows: PARSE_MAX_ROWS }
    }
    return undefined
  }, [deferredSource.length, estimatedLines, isLargeSource])

  const invalidateFullJob = useCallback(() => {
    abortRef.current?.abort()
    abortRef.current = null
    setFullJob({ status: 'idle' })
  }, [])

  const onFilePicked = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    cancelSubmissions()
    const read = {}
    const lifetime = surfaceLifetimeRef.current
    fileReadRef.current = read
    setFileReadingOwner(() => owner)
    setFileError(null)
    try {
      const bytes = await file.arrayBuffer()
      if (fileReadRef.current !== read || !lifetime.active) return
      const decoded = decodeCsvFileBytes(bytes)
      if (!decoded.ok) {
        setFileError(t('error.fileUtf8'))
        return
      }
      const content = decoded.text
      updateResult(() => startParseTransition(() => {
        setSourceText(content)
        setLinkedFileLabel(file.name)
        setSourceEditUnlocked(content.length <= SOURCE_TEXTAREA_MAX_CHARS)
        setSelectedCell(null)
        setMainView('table')
      }))
    } catch (error) {
      if (fileReadRef.current !== read || !lifetime.active) return
      setFileError(error instanceof Error ? error.message : String(error))
    } finally {
      if (fileReadRef.current === read) {
        fileReadRef.current = null
        setFileReadingOwner(null)
      }
    }
  }

  const parsed = useMemo(() => {
    try {
      return parseSource(deferredSource, delimiter, header, parseLimits)
    } catch (error) {
      return {
        ok: false as const,
        message: error instanceof Error ? error.message : String(error),
      }
    }
  }, [delimiter, deferredSource, header, parseLimits])

  const tableFull = useMemo(() => {
    if (!parsed.ok) return null
    try {
      return applyTransforms(parsed.table, { dropEmpty, dedupe, transpose })
    } catch {
      return null
    }
  }, [dedupe, dropEmpty, parsed, transpose])
  if (tableFull) {
    const structure = JSON.stringify(tableFull.headers)
    if (prevSortHeaderKey !== structure) {
      setPrevSortHeaderKey(structure)
      if (prevSortHeaderKey !== null && sortColumns.length > 0) setSortColumns([])
    }
  }

  // A capped parse is only useful for discovering source columns. Do not query
  // that subset or present its row count as the complete result.
  const returnNeedsFullProcess = Boolean(
    parseLimits && parsed.ok && parsed.table.rows.length >= PARSE_MAX_ROWS - 1,
  )
  const needsFullProcess = returnNeedsFullProcess
  const readyFullJob = fullJob.status === 'done'
    && fullJob.jobKey === jobFingerprint
    && fullJob.snapshot.sourceText === sourceText
    && fullJob.snapshot.parameters === resultParameters
    ? fullJob
    : null
  const tableQuery = useMemo(() => ({
    filterMode,
    globalFilter,
    sqlFilter,
    sortColumns: sortColumns.map((sort) => ({ columnKey: sort.header, columnIndex: sort.columnIndex, direction: sort.direction })),
  }), [filterMode, globalFilter, sqlFilter, sortColumns])
  const queryResult = useMemo(() => {
    if (!tableFull || returnNeedsFullProcess) return null
    // Capped JSON and transposed sources may have columns beyond the preview.
    // Their query validation belongs to the full run as well.
    return applyTableQuery(tableFull, tableQuery)
  }, [returnNeedsFullProcess, tableFull, tableQuery])
  const filterError = queryResult && !queryResult.ok ? queryResult.message : null
  const currentInputReady = !isParsing && !isSourceStale && !readingFile
  const finalTable = currentInputReady && !filterError
    ? readyFullJob ? readyFullJob.result.table
      : !returnNeedsFullProcess && queryResult?.ok ? queryResult.table : null
    : null
  const [statistics, setStatistics] = useState<{ table: typeof finalTable; columns: typeof selectedColumns; values: ColumnStatistics[] | null } | null>(null)
  useEffect(() => {
    if (!finalTable || !selectedColumns.size) return
    const controller = new AbortController()
    const indexes = new Set([...selectedColumns].map((key) => Number(key.slice(key.lastIndexOf('-') + 1))))
    void columnStatistics(finalTable, indexes, controller.signal).then((values) => {
      if (!controller.signal.aborted) setStatistics({ table: finalTable, columns: selectedColumns, values })
    }).catch(() => {
      if (!controller.signal.aborted) setStatistics({ table: finalTable, columns: selectedColumns, values: null })
    })
    return () => controller.abort()
  }, [finalTable, selectedColumns])
  const currentStatistics = statistics?.table === finalTable && statistics?.columns === selectedColumns ? statistics.values : null
  const statisticsFailed = statistics?.table === finalTable && statistics?.columns === selectedColumns && statistics.values === null
  const statisticsFiltered = Boolean((filterMode === 'sql' ? sqlFilter : globalFilter).trim())
  const gridSlice = useMemo(() => finalTable ? sliceTable(finalTable, GRID_MAX_ROWS) : null, [finalTable])
  // Keep the same filter controls available for pending, invalid and zero-row results.
  const table = useMemo(
    () => gridSlice?.table ?? (tableFull ? { headers: tableFull.headers, rows: [] } : null),
    [gridSlice, tableFull],
  )
  const totalDataRows = finalTable?.rows.length ?? 0
  const tableHeaders = useMemo(
    () => (readyFullJob ? readyFullJob.result.sourceHeaders : tableFull?.headers ?? []),
    [readyFullJob, tableFull],
  )
  const outputPreviewTable = useMemo(() => finalTable ? sliceTable(finalTable, OUTPUT_PREVIEW_MAX_ROWS).table : null, [finalTable])
  const outputText = useMemo(() => {
    if (!outputPreviewTable || mainView !== 'output') return ''
    try {
      return toOutput(outputPreviewTable, output, { minify, indent, inferTypes }, { tableName })
    } catch {
      return ''
    }
  }, [indent, inferTypes, mainView, minify, output, outputPreviewTable, tableName])
  const canReturnOutput = Boolean(sourceText.trim() && finalTable) && currentInputReady
  const getCompleteOutput = useCallback((): string | null => {
    if (!canReturnOutput || resultRevision !== resultRevisionRef.current || fileReadRef.current) return null
    if (readyFullJob) return readyFullJob.output
    return toOutput(finalTable!, output, { minify, indent, inferTypes }, { tableName })
  }, [canReturnOutput, finalTable, indent, inferTypes, minify, output, readyFullJob, resultRevision, tableName])

  const runFullProcess = useCallback(async () => {
    const lifetime = surfaceLifetimeRef.current
    if (abortRef.current || resultRevision !== resultRevisionRef.current || !currentInputReady
      || !sourceText.trim() || !tableFull || filterError || !lifetime.active || lifetime.owner !== owner) return
    cancelSubmissions()
    const controller = new AbortController()
    abortRef.current = controller
    const isCurrent = () => lifetime.active && lifetime.owner === owner
      && abortRef.current === controller && !controller.signal.aborted
    setFullJob({ status: 'running', ratio: 0, phase: 'parse' })
    try {
      const result = await processFullSource(
        sourceText,
        {
          delimiter,
          header,
          output,
          transforms: { dropEmpty, dedupe, transpose },
          jsonStyle: { minify, indent, inferTypes },
          sqlStyle: { tableName },
          query: tableQuery,
        },
        {
          signal: controller.signal,
          onProgress: (p) => {
            if (isCurrent()) setFullJob({ status: 'running', ratio: p.ratio, phase: p.phase })
          },
        },
      )
      if (!isCurrent()) return
      setFullJob({
        status: 'done',
        rows: result.rowCount,
        cols: result.colCount,
        bytes: new TextEncoder().encode(result.output).byteLength,
        output: result.output,
        result,
        jobKey: jobFingerprint,
        snapshot: { sourceText, parameters: resultParameters },
      })
      setMainView('output')
    } catch (error) {
      if (!isCurrent()) return
      if (error instanceof Error && error.name === 'AbortError') {
        setFullJob({ status: 'idle' })
        return
      }
      setFullJob({
        status: 'error',
        message: error instanceof Error ? error.message : String(error),
      })
    } finally {
      if (abortRef.current === controller) abortRef.current = null
    }
  }, [
    cancelSubmissions,
    currentInputReady,
    dedupe,
    delimiter,
    dropEmpty,
    filterError,
    header,
    indent,
    inferTypes,
    jobFingerprint,
    minify,
    output,
    owner,
    resultParameters,
    resultRevision,
    sourceText,
    tableName,
    tableFull,
    tableQuery,
    transpose,
  ])

  const cancelFullProcess = useCallback(() => {
    cancelSubmissions()
    invalidateFullJob()
  }, [cancelSubmissions, invalidateFullJob])

  const saveFullResult = useCallback(async () => {
    const lifetime = surfaceLifetimeRef.current
    if (!canReturnOutput || !lifetime.active || lifetime.owner !== owner
      || resultRevision !== resultRevisionRef.current || fileReadRef.current
      || saveSubmissionRef.current || pendingCopiesRef.current > 0) return
    if (!host.saveText) {
      host.showMessage(t('toast.saveUnsupported'), 'error')
      return
    }
    // Capture the complete result at the click, including a valid zero-byte result.
    let text: string
    try {
      const snapshot = getCompleteOutput()
      if (snapshot === null) return
      text = snapshot
      if (text.length > SAVE_MAX_BYTES || new TextEncoder().encode(text).byteLength > SAVE_MAX_BYTES) {
        host.showMessage(t('toast.saveTooLarge'), 'error')
        return
      }
    } catch {
      host.showMessage(t('toast.saveFailed'), 'error')
      return
    }
    const submission = new AbortController()
    const revision = resultRevisionRef.current
    const isCurrent = () => lifetime.active && lifetime.owner === owner
      && saveSubmissionRef.current === submission && !submission.signal.aborted
      && resultRevisionRef.current === revision
    saveSubmissionRef.current = submission
    setSaveSubmission({ owner, controller: submission })
    try {
      const receipt = await host.saveText(text, {
        suggestedFilename: `csv-export.${outputExtension(output)}`,
        signal: submission.signal,
      })
      if (!isCurrent()) return
      if (receipt.status !== 'cancelled' && receipt.status !== 'saved') host.showMessage(t('toast.saveFailed'), 'error')
    } catch (error) {
      if (!isCurrent()) return
      const name = error && typeof error === 'object' && 'name' in error ? error.name : undefined
      if (name === 'AbortError') return
      const key = name === 'NotSupportedError' ? 'toast.saveUnsupported'
        : name === 'TextTooLargeError' ? 'toast.saveTooLarge'
          : name === 'BusyError' ? 'toast.saveBusy'
            : name === 'SaveUnavailableError' ? 'toast.saveUnavailable'
              : 'toast.saveFailed'
      host.showMessage(t(key), 'error')
    } finally {
      // An old receipt must not release a newer attempt or change its result.
      if (saveSubmissionRef.current === submission) {
        saveSubmissionRef.current = null
        setSaveSubmission(null)
      }
    }
  }, [canReturnOutput, getCompleteOutput, host, output, owner, resultRevision, t])

  const errorMessage = !parsed.ok
    ? parsed.message === 'JSON input must be an array of objects'
      ? t('error.jsonObjects')
      : t('error.generic', { message: parsed.message })
    : ''

  const cols = finalTable?.headers.length ?? 0
  const outputHintText = finalTable
    ? t('table.previewScope', {
        total: totalDataRows,
        shown: outputPreviewTable?.rows.length ?? 0,
      })
    : !errorMessage && !filterError && tableFull ? t('table.pendingFull') : ''
  const sizeLabel = t('meta.size', {
    rows: totalDataRows,
    cols,
  })

  const delimiterHint =
    parsed.ok && parsed.kind === 'csv' && parsed.delimiter
      ? parsed.delimiter === '\t'
        ? 'TSV'
        : parsed.delimiter === ','
          ? 'CSV (,)'
          : `CSV (${parsed.delimiter})`
      : null

  const showJsonStyle = JSON_OUTPUTS.includes(output)
  const isJsonInput = parsed.ok && parsed.kind === 'json'
  const canCopyOutput = canReturnOutput && !errorMessage

  const gridRows = useMemo((): CsvGridRow[] => {
    if (!table) return []
    return table.rows.map((row, index) => {
      const record: CsvGridRow = { id: index }
      table.headers.forEach((_header, i) => {
        record[gridColumnKey(i)] = row[i] ?? ''
      })
      return record
    })
  }, [table])

  /** Final columns include SQL projection, with source columns kept for completion. */
  const visibleHeaders = useMemo(() => table?.headers ?? [], [table])
  const visibleColumns = useMemo(() => gridColumnIdentities(visibleHeaders, tableFull?.headers), [tableFull, visibleHeaders])

  const sqlCompletions = useMemo(() => {
    if (filterMode !== 'sql') return { items: [] as SqlCompletionItem[], from: 0, to: 0 }
    return getSqlCompletions(sqlFilter, sqlCursor, tableHeaders)
  }, [filterMode, sqlCursor, sqlFilter, tableHeaders])

  const surfaceRef = useRef<HTMLElement>(null)

  useLocalEscapeLayer({
    open: mainView === 'table' && (cellBlock !== null || selectedColumns.size > 0),
    triggerRef: surfaceRef,
    popupRef: surfaceRef,
    owner: host.deliveryFeedbackOwner,
    composingRef: sqlIme.isImeComposingRef,
    onDismiss: () => {
      setCellBlock(null)
      setSelectedColumns(new Set())
    },
  })

  useLocalEscapeLayer({
    open: mainView === 'table' && filterMode === 'sql' && sqlSuggestOpen && sqlCompletions.items.length > 0,
    triggerRef: sqlInputRef,
    popupRef: sqlPopupRef,
    owner: host.deliveryFeedbackOwner,
    composingRef: sqlIme.isImeComposingRef,
    onDismiss: () => setSqlSuggestOpen(false),
  })

  const applySqlCompletion = useCallback(
    (item: SqlCompletionItem) => {
      const { from, to } = sqlCompletions
      const next = sqlFilter.slice(0, from) + item.insertText + sqlFilter.slice(to)
      const caret = from + item.insertText.length
      updateResult(() => setSqlFilter(next))
      setSqlCursor(caret)
      setSqlSuggestOpen(false)
      setSqlSuggestIndex(0)
      requestAnimationFrame(() => {
        const el = sqlInputRef.current
        if (!el) return
        el.focus()
        el.setSelectionRange(caret, caret)
      })
    },
    [sqlCompletions, sqlFilter, updateResult],
  )

  const displayGridRows = gridRows

  const toggleColumnSelected = useCallback((columnKey: string, additive: boolean) => {
    setSelectedColumns((prev) => {
      if (!additive) {
        if (prev.size === 1 && prev.has(columnKey)) return new Set()
        return new Set([columnKey])
      }
      const next = new Set(prev)
      if (next.has(columnKey)) next.delete(columnKey)
      else next.add(columnKey)
      return next
    })
    setCellBlock(null)
  }, [])

  const cycleSort = useCallback((column: GridColumnIdentity) => {
    updateResult(() => setSortColumns((prev) => {
      const existing = prev.find((s) => s.columnKey === column.key)
      if (!existing) return [{ columnKey: column.key, columnIndex: column.sourceIndex, header: column.header, direction: 'ASC' }]
      if (existing.direction === 'ASC') return [{ ...existing, direction: 'DESC' }]
      return prev.filter((s) => s.columnKey !== column.key)
    }))
  }, [updateResult])

  const sortDirFor = useCallback(
    (columnKey: string): 'ASC' | 'DESC' | null => {
      const sc = sortColumns.find((s) => s.columnKey === columnKey)
      return sc?.direction ?? null
    },
    [sortColumns],
  )

  const gridColumns: Column<CsvGridRow>[] = useMemo(() => {
    if (visibleHeaders.length === 0) return []
    return visibleColumns.map((column) => {
      const { key, label } = column
      const dir = sortDirFor(key)
      return {
        key,
        name: label,
        resizable: true,
        sortable: false, // custom sort icon — header click selects column
        minWidth: 108,
        headerCellClass: selectedColumns.has(key)
          ? 'csv-tools-surface__header-cell is-col-selected'
          : 'csv-tools-surface__header-cell',
        cellClass: (row: CsvGridRow) => {
          const classes: string[] = []
          if (selectedColumns.has(key)) classes.push('csv-cell--col-selected')
          if (isInBlock(row.id, key, cellBlock, displayGridRows, visibleColumns)) {
            classes.push('csv-cell--range')
          }
          if (selectedCell?.rowId === row.id && selectedCell.columnKey === key && !cellBlock) {
            classes.push('csv-cell--focus')
          }
          return classes.length > 0 ? classes.join(' ') : undefined
        },
        renderHeaderCell: () => (
          <div className="csv-tools-surface__col-header">
            <Button
              type="button"
              variant="ghost"
              className="csv-tools-surface__col-name"
              title={t('table.clickSelectCol')}
              onClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
                toggleColumnSelected(key, event.shiftKey || event.metaKey || event.ctrlKey)
              }}
            >
              <span className="csv-tools-surface__col-name-text">{label}</span>
            </Button>
            <IconButton
              type="button"
              className={`csv-tools-surface__col-sort${dir ? ' is-on' : ''}`}
              title={t('table.clickSort')}
              label={t('table.clickSort')}
              onClick={(event) => {
                event.preventDefault()
                event.stopPropagation()
                cycleSort(column)
              }}
            >
              {dir === 'ASC' ? <IconSortAsc /> : dir === 'DESC' ? <IconSortDesc /> : <IconSortNone />}
            </IconButton>
          </div>
        ),
        renderCell: ({ row }: { row: CsvGridRow }) => (
          <div
            className="csv-tools-surface__cell"
            onMouseEnter={() => {
              const drag = dragSelectRef.current
              if (!drag?.active) return
              setCellBlock({
                start: drag.start,
                end: { rowId: row.id, columnKey: key },
              })
              setSelectedColumns(new Set())
            }}
          >
            {String(row[key] ?? '')}
          </div>
        ),
      }
    })
  }, [
    cellBlock,
    cycleSort,
    displayGridRows,
    selectedCell,
    selectedColumns,
    sortDirFor,
    t,
    toggleColumnSelected,
    visibleColumns,
    visibleHeaders.length,
  ])

  const delimiterOptions = [
    { value: 'auto', label: t('delimiter.auto') },
    { value: 'comma', label: t('delimiter.comma') },
    { value: 'tab', label: t('delimiter.tab') },
    { value: 'semicolon', label: t('delimiter.semicolon') },
    { value: 'pipe', label: t('delimiter.pipe') },
  ]

  const headerOptions = [
    { value: 'auto', label: t('header.auto') },
    { value: 'first-row', label: t('header.firstRow') },
    { value: 'no-header', label: t('header.none') },
  ]

  const outputOptions = [
    { value: 'objects', label: t('output.objects') },
    { value: 'array', label: t('output.array') },
    { value: 'columns', label: t('output.columns') },
    { value: 'keyed', label: t('output.keyed') },
    { value: 'ndjson', label: t('output.ndjson') },
    { value: 'csv', label: t('output.csv') },
    { value: 'tsv', label: t('output.tsv') },
    { value: 'markdown', label: t('output.markdown') },
    { value: 'sql', label: t('output.sql') },
  ]

  const writeClipboard = useCallback(
    async (text: string, complete = false) => {
      const lifetime = surfaceLifetimeRef.current
      if (!lifetime.active || lifetime.owner !== owner || (complete && pendingCopiesRef.current > 0)) return
      cancelSubmissions()
      const revision = resultRevisionRef.current
      const isCurrent = () => lifetime.active && lifetime.owner === owner && resultRevisionRef.current === revision
      pendingCopiesRef.current += 1
      try {
        await host.clipboard.writeText(text)
        if (!isCurrent()) return
        host.showMessage(t('toast.copied'), 'success')
        if (complete) host.complete()
      } catch {
        if (isCurrent()) host.showMessage(t('toast.copyFailed'), 'error')
      } finally {
        pendingCopiesRef.current -= 1
      }
    },
    [cancelSubmissions, host, owner, t],
  )

  const copySelection = useCallback(async () => {
    if (!table || !canCopyOutput || resultRevision !== resultRevisionRef.current || fileReadRef.current) return
    if (cellBlock) {
      await writeClipboard(blockToTsv(cellBlock, displayGridRows, visibleColumns))
      return
    }
    if (selectedColumns.size > 0) {
      const cols = visibleColumns.filter((column) => selectedColumns.has(column.key))
      const body = displayGridRows.map((row) => cols.map((column) => String(row[column.key] ?? '')).join('\t'))
      await writeClipboard([cols.map((column) => column.header).join('\t'), ...body].join('\n'))
      return
    }
    if (selectedCell) {
      const row = displayGridRows.find((r) => r.id === selectedCell.rowId)
      if (row) await writeClipboard(String(row[selectedCell.columnKey] ?? ''))
    }
  }, [canCopyOutput, cellBlock, displayGridRows, resultRevision, selectedCell, selectedColumns, table, visibleColumns, writeClipboard])

  const handleCellCopy = useCallback(
    (args: CellCopyArgs<CsvGridRow>, event: React.ClipboardEvent<HTMLDivElement>) => {
      event.preventDefault()
      if (!table || !canCopyOutput || resultRevision !== resultRevisionRef.current || fileReadRef.current) return
      if (cellBlock) {
        const tsv = blockToTsv(cellBlock, displayGridRows, visibleColumns)
        event.clipboardData.setData('text/plain', tsv)
        void writeClipboard(tsv)
        return
      }
      if (selectedColumns.size > 0) {
        const cols = visibleColumns.filter((column) => selectedColumns.has(column.key))
        const body = displayGridRows.map((row) => cols.map((column) => String(row[column.key] ?? '')).join('\t'))
        const tsv = [cols.map((column) => column.header).join('\t'), ...body].join('\n')
        event.clipboardData.setData('text/plain', tsv)
        void writeClipboard(tsv)
        return
      }
      const value = String(args.row[args.column.key] ?? '')
      event.clipboardData.setData('text/plain', value)
      void writeClipboard(value)
    },
    [canCopyOutput, cellBlock, displayGridRows, resultRevision, selectedColumns, table, visibleColumns, writeClipboard],
  )

  const handleCellKeyDown = useCallback(
    (_args: CellKeyDownArgs<CsvGridRow>, event: CellKeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c') {
        event.preventGridDefault()
        event.preventDefault()
        void copySelection()
      }
      if (event.key === 'Escape') {
        setCellBlock(null)
        setSelectedColumns(new Set())
      }
    },
    [copySelection],
  )

  const handleCellMouseDown = useCallback(
    (args: CellMouseArgs<CsvGridRow>, event: React.MouseEvent<HTMLDivElement>) => {
      if (event.button !== 0) return
      // Don't start drag-select from interactive controls inside cell
      if ((event.target as HTMLElement).closest('input, button, a, label')) return

      const start = { rowId: args.row.id, columnKey: args.column.key }
      dragSelectRef.current = { active: true, start }
      setSelectedCell(start)
      setCellBlock(null)
      setSelectedColumns(new Set())
    },
    [],
  )

  const handleCellClick = useCallback(
    (args: CellMouseArgs<CsvGridRow>, event: React.MouseEvent<HTMLDivElement>) => {
      const rowId = args.row.id
      const columnKey = args.column.key
      // Shift+click still expands block for power users
      if (event.shiftKey && selectedCell) {
        setCellBlock({
          start: selectedCell,
          end: { rowId, columnKey },
        })
        setSelectedColumns(new Set())
        return
      }
      // If we just finished a drag, keep the block
      if (cellBlock) return
      setSelectedCell({ rowId, columnKey })
    },
    [cellBlock, selectedCell],
  )

  useEffect(() => {
    const endDrag = () => {
      if (dragSelectRef.current) dragSelectRef.current.active = false
    }
    window.addEventListener('mouseup', endDrag)
    window.addEventListener('blur', endDrag)
    return () => {
      window.removeEventListener('mouseup', endDrag)
      window.removeEventListener('blur', endDrag)
    }
  }, [])

  const copyFullOutput = useCallback(() => {
    try {
      const text = getCompleteOutput()
      if (text !== null) void writeClipboard(text, true)
    } catch {
      host.showMessage(t('toast.copyFailed'), 'error')
    }
  }, [getCompleteOutput, host, t, writeClipboard])

  const getPrimaryOutput = () => {
    if (resultRevision !== resultRevisionRef.current || fileReadRef.current) return null
    if (mainView === 'source') return sourceText
    if (!canCopyOutput) return null
    if (mainView === 'table') {
      if (cellBlock) return blockToTsv(cellBlock, displayGridRows, visibleColumns)
      if (selectedColumns.size) {
        const cols = visibleColumns.filter(column => selectedColumns.has(column.key))
        return [cols.map(column => column.header).join('\t'), ...displayGridRows.map(row => cols.map(column => String(row[column.key] ?? '')).join('\t'))].join('\n')
      }
      if (selectedCell) {
        const row = displayGridRows.find(row => row.id === selectedCell.rowId)
        if (row) return String(row[selectedCell.columnKey] ?? '')
      }
    }
    return getCompleteOutput()
  }

  // Row identities belong to the current final result; a query edit must not
  // leave a cell or range pointing at a different row. Column identities survive
  // filtering/sorting so their statistics continue following the current result.
  const [prevCellScope, setPrevCellScope] = useState({ sourceText, resultParameters })
  if (prevCellScope.sourceText !== sourceText || prevCellScope.resultParameters !== resultParameters) {
    setPrevCellScope({ sourceText, resultParameters })
    setSelectedCell(null)
    setCellBlock(null)
  }

  const [prevColScope, setPrevColScope] = useState({ sourceText, delimiter, header, transpose })
  if (
    prevColScope.sourceText !== sourceText
    || prevColScope.delimiter !== delimiter
    || prevColScope.header !== header
    || prevColScope.transpose !== transpose
  ) {
    setPrevColScope({ sourceText, delimiter, header, transpose })
    if (selectedColumns.size > 0) setSelectedColumns(new Set())
  }

  // Keep the selection while a full result is pending or the query is incomplete.
  // A completed projection may reorder same-position columns; invalidate the
  // old positional selection instead of silently rebinding it. Row-only
  // filtering and sorting preserve the same header structure and selection.
  if (finalTable) {
    const structure = JSON.stringify(finalTable.headers)
    if (prevFinalHeaderKey !== structure) {
      setPrevFinalHeaderKey(structure)
      if (prevFinalHeaderKey !== null) {
        if (selectedColumns.size > 0) setSelectedColumns(new Set())
        if (selectedCell !== null) setSelectedCell(null)
        if (cellBlock !== null) setCellBlock(null)
      } else if (selectedColumns.size > 0) {
        const available = new Set(gridColumnIdentities(finalTable.headers).map((column) => column.key))
        const retained = new Set([...selectedColumns].filter((column) => available.has(column)))
        if (retained.size !== selectedColumns.size) setSelectedColumns(retained)
      }
    }
  }

  const showTruncationBanner = needsFullProcess || returnNeedsFullProcess
  const selectedCellPreview = useMemo(() => {
    if (mainView !== 'table' || !selectedCell) return null
    const row = displayGridRows.find((candidate) => candidate.id === selectedCell.rowId)
    if (!row) return null
    const col = gridColumns.find((candidate) => candidate.key === selectedCell.columnKey)
    const raw = row[selectedCell.columnKey]
    return {
      header: typeof col?.name === 'string' ? col.name : selectedCell.columnKey,
      value: raw == null ? '' : String(raw),
    }
  }, [displayGridRows, gridColumns, mainView, selectedCell])

  return (
    <section
      ref={surfaceRef}
      className="csv-tools-surface"
      aria-label={t('surface.title')}
      data-launcher-scrollable
    >
      {linkedFileLabel ? (
        <SurfaceHeaderField>
          <span className="csv-tools-surface__header-file" title={linkedFileLabel}>
            {fileNameFromPath(linkedFileLabel)}
          </span>
        </SurfaceHeaderField>
      ) : null}
      <SurfaceHeaderActions>
        <ValueChip label={t('param.delimiter')} value={delimiter} options={delimiterOptions} disabled={isJsonInput}
          onPreview={value => setDelimiter(value as DelimiterMode)} onChange={value => updateResult(() => setDelimiter(value as DelimiterMode))} />
        <ValueChip label={t('param.header')} value={header} options={headerOptions} disabled={isJsonInput}
          onPreview={value => setHeader(value as HeaderMode)} onChange={value => updateResult(() => setHeader(value as HeaderMode))} />
        <ValueChip hideLabel tabToOpen label={t('param.output')} value={output} options={outputOptions}
          onPreview={value => setOutput(value as OutputMode)} onChange={value => { updateResult(() => setOutput(value as OutputMode)); setMainView('output') }} />
      </SurfaceHeaderActions>
      <TextInput ref={fileInputRef} type="file" accept=".csv,.tsv,.txt,text/csv,text/tab-separated-values,text/plain" hidden onChange={event => void onFilePicked(event)} />
      <SurfaceError>{fileError || errorMessage || (mainView !== 'table' ? filterError : '') || (fullJob.status === 'error' ? t('job.error', { message: fullJob.message }) : '')}</SurfaceError>
      <SurfaceStatus>{fullJob.status === 'running' ? t('job.running', { pct: Math.round(fullJob.ratio * 100), phase: t(`job.phase.${fullJob.phase}`) })
        : isParsing || isSourceStale ? t('meta.updating') : [sizeLabel, delimiterHint, formatBytes(sourceText.length), showTruncationBanner ? t('meta.truncated', { total: estimatedLines, size: formatBytes(sourceText.length) }) : ''].filter(Boolean).join(' · ')}</SurfaceStatus>
      <ActionBar>{host.OutputActions && <host.OutputActions text={getPrimaryOutput} disabled={(mainView === 'source' ? !sourceText || readingFile : !canCopyOutput) || saving}
        more={[
          { id: 'open', label: t('action.openFile'), run: () => openFileAction.run('click') },
          { id: 'save', label: t(saving ? 'job.saving' : 'job.saveFull'), disabled: !canReturnOutput || saving, run: saveFullResult },
          { id: 'detach', label: t('action.detach'), run: () => host.detachToWindow() },
          ...(fullJob.status === 'running' ? [{ id: 'cancel', label: t('job.cancel'), run: cancelFullProcess }]
            : showTruncationBanner ? [{ id: 'full', label: t('job.runFull'), disabled: Boolean(errorMessage || filterError) || !sourceText.trim() || !currentInputReady, run: runFullProcess }] : []),
          ...(fullJob.status === 'done' ? [{ id: 'copyFull', label: t('job.copyFull'), disabled: !canCopyOutput, run: copyFullOutput }] : []),
        ]} />}</ActionBar>

      <div className="csv-tools-surface__viewbar">
        <SegmentedControl
          aria-label={t('pane.view')}
          value={mainView}
          onChange={(value) => setMainView(value as MainView)}
          options={[
            { value: 'table', label: t('pane.table') },
            { value: 'output', label: t('pane.output') },
            { value: 'source', label: t('pane.source') },
          ]}
        />
        {mainView === 'table' && !errorMessage && table && table.headers.length > 0 && (
          <div className="csv-tools-surface__inline-filter">
            <div className="csv-tools-surface__filter-box">
              <button
                type="button"
                className={`csv-tools-surface__mode-pill${filterMode === 'sql' ? ' is-sql' : ''}`}
                aria-label={t('table.filterMode')}
                title={t('table.filterMode')}
                onClick={() => {
                  const next = filterMode === 'text' ? 'sql' : 'text'
                  updateResult(() => {
                    setFilterMode(next)
                    if (next === 'sql' && !sqlFilter.trim()) {
                      const starter = defaultSqlTemplate(tableHeaders)
                      setSqlFilter(starter)
                      setSqlCursor(starter.length)
                      setSqlSuggestOpen(true)
                    }
                  })
                }}
              >
                {filterMode === 'text' ? t('table.filterModeText') : t('table.filterModeSql')}
              </button>
              {filterMode === 'text' ? (
                <SearchField
                  className="csv-tools-surface__filter"
                  value={globalFilter}
                  onChange={(event) => updateResult(() => setGlobalFilter(event.target.value))}
                  placeholder={t('table.filterPlaceholder')}
                  aria-label={t('table.filterPlaceholder')}
                />
              ) : (
                <div className="csv-tools-surface__sql-wrap">
                  <TextInput
                    ref={sqlInputRef}
                    onCompositionStart={sqlIme.onCompositionStart}
                    onCompositionEnd={sqlIme.onCompositionEnd}
                    className="csv-tools-surface__filter csv-tools-surface__filter--sql"
                    value={sqlFilter}
                    onChange={(event) => {
                      const el = event.target
                      updateResult(() => setSqlFilter(el.value))
                      setSqlCursor(el.selectionStart ?? el.value.length)
                      setSqlSuggestOpen(true)
                      setSqlSuggestIndex(0)
                    }}
                    onClick={(event) => {
                      const el = event.currentTarget
                      setSqlCursor(el.selectionStart ?? el.value.length)
                      setSqlSuggestOpen(true)
                    }}
                    onKeyUp={(event) => {
                      const el = event.currentTarget
                      setSqlCursor(el.selectionStart ?? el.value.length)
                    }}
                    onFocus={() => setSqlSuggestOpen(true)}
                    onBlur={() => {
                      sqlIme.onBlur()
                      window.setTimeout(() => setSqlSuggestOpen(false), 120)
                    }}
                    onKeyDown={(event) => {
                      if (sqlIme.shouldIgnoreKeyDown(event)) return
                      if (!sqlSuggestOpen || sqlCompletions.items.length === 0) return
                      if (event.key === 'ArrowDown') {
                        event.preventDefault()
                        setSqlSuggestIndex((i) => (i + 1) % sqlCompletions.items.length)
                        return
                      }
                      if (event.key === 'ArrowUp') {
                        event.preventDefault()
                        setSqlSuggestIndex(
                          (i) => (i - 1 + sqlCompletions.items.length) % sqlCompletions.items.length,
                        )
                        return
                      }
                      if (event.key === 'Enter' || event.key === 'Tab') {
                        const item = sqlCompletions.items[sqlSuggestIndex]
                        if (item) {
                          event.preventDefault()
                          applySqlCompletion(item)
                        }
                        return
                      }
                      if (event.key === 'Escape') {
                        if (sqlIme.isImeComposingRef.current || event.nativeEvent?.isComposing
                          || event.keyCode === 229 || event.nativeEvent?.keyCode === 229) return
                        event.preventDefault()
                        event.stopPropagation()
                        setSqlSuggestOpen(false)
                      }
                    }}
                    placeholder={t('table.sqlPlaceholder')}
                    aria-label={t('table.sqlPlaceholder')}
                    aria-autocomplete="list"
                    aria-expanded={sqlSuggestOpen}
                    spellCheck={false}
                    autoComplete="off"
                  />
                  {sqlSuggestOpen && sqlCompletions.items.length > 0 ? (
                    <ul ref={sqlPopupRef} className="csv-tools-surface__sql-suggest" role="listbox">
                      {sqlCompletions.items.map((item, index) => (
                        <li key={`${item.kind}-${item.label}-${index}`}>
                          <Button
                            type="button"
                            role="option"
                            variant="ghost"
                            aria-selected={index === sqlSuggestIndex}
                            className={
                              index === sqlSuggestIndex
                                ? 'csv-tools-surface__sql-suggest-item is-active'
                                : 'csv-tools-surface__sql-suggest-item'
                            }
                            onMouseDown={(event) => {
                              event.preventDefault()
                              applySqlCompletion(item)
                            }}
                            onMouseEnter={() => setSqlSuggestIndex(index)}
                          >
                            <span className="csv-tools-surface__sql-suggest-label">{item.label}</span>
                            {item.detail ? (
                              <span className="csv-tools-surface__sql-suggest-detail">{item.detail}</span>
                            ) : null}
                          </Button>
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </div>
              )}
            </div>
            {(selectedColumns.size > 0 || cellBlock || globalFilter || sqlFilter || sortColumns.length > 0) && (
              <Button
                type="button"
                variant="ghost"
                className="csv-tools-surface__clear-btn"
                onClick={() => {
                  setSelectedColumns(new Set())
                  setCellBlock(null)
                  setSelectedCell(null)
                  if (globalFilter || sqlFilter || sortColumns.length > 0) {
                    updateResult(() => {
                      setGlobalFilter('')
                      setSqlFilter('')
                      setSortColumns([])
                    })
                  }
                }}
              >
                {t('table.clearSelection')}
              </Button>
            )}
          </div>
        )}
        <Button
          type="button"
          variant="ghost"
          className={`csv-tools-surface__options-trigger${optionsOpen || dropEmpty || dedupe || transpose || minify || inferTypes ? ' is-active' : ''}`}
          aria-expanded={optionsOpen}
          onClick={() => setOptionsOpen((open) => !open)}
        >
          <SlidersHorizontal size={13} aria-hidden="true" />
          <span>{t('toolbar.parameters')}</span>
        </Button>
      </div>

      {optionsOpen && (
        <div className="csv-tools-surface__options-drawer">
          <div className="csv-tools-surface__toolbar-group">
            {showJsonStyle && mainView === 'output' && (
              <Checkbox
                checked={minify}
                onChange={(event) => updateResult(() => setMinify((event.target as HTMLInputElement).checked))}
              >
                {t('param.minify')}
              </Checkbox>
            )}
            {showJsonStyle && mainView === 'output' && (
              <Checkbox
                checked={inferTypes}
                onChange={(event) => updateResult(() => setInferTypes((event.target as HTMLInputElement).checked))}
              >
                {t('param.inferTypes')}
              </Checkbox>
            )}
            {showJsonStyle && mainView === 'output' && !minify && (
              <label className="csv-tools-surface__field">
                <span>{t('param.indent')}</span>
                <Select
                  className="csv-tools-surface__native-select"
                  value={String(indent)}
                  options={[
                    { value: '2', label: '2' },
                    { value: '4', label: '4' },
                  ]}
                  aria-label={t('param.indent')}
                  onChange={(event) => updateResult(() => setIndent(event.target.value === '4' ? 4 : 2))}
                />
              </label>
            )}
            {output === 'sql' && mainView === 'output' && (
              <label className="csv-tools-surface__field">
                <span>{t('param.tableName')}</span>
                <TextInput
                  type="text"
                  className="csv-tools-surface__text"
                  value={tableName}
                  onChange={(event) => updateResult(() => setTableName(event.target.value))}
                  spellCheck={false}
                />
              </label>
            )}
            <Checkbox checked={dropEmpty} onChange={(event) => updateResult(() => setDropEmpty((event.target as HTMLInputElement).checked))}>
              {t('transform.dropEmpty')}
            </Checkbox>
            <Checkbox checked={dedupe} onChange={(event) => updateResult(() => setDedupe((event.target as HTMLInputElement).checked))}>
              {t('transform.dedupe')}
            </Checkbox>
            <Checkbox checked={transpose} onChange={(event) => updateResult(() => setTranspose((event.target as HTMLInputElement).checked))}>
              {t('transform.transpose')}
            </Checkbox>
          </div>
        </div>
      )}

      {showTruncationBanner && fullJob.status !== 'running' && fullJob.status !== 'done' && (
        <div className="csv-tools-surface__truncation-banner" role="status">
          <span>{t('banner.truncatedHint', { size: formatBytes(sourceText.length) })}</span>
          <Button
            type="button"
            variant="primary"
            disabled={Boolean(errorMessage || filterError) || !sourceText.trim() || !currentInputReady}
            onClick={runFullProcess}
          >
            {t('job.runFull')}
          </Button>
        </div>
      )}

      <div className="csv-tools-surface__body csv-tools-surface__body--single">
        {mainView === 'table' ? (
          <div className="csv-tools-surface__grid-wrap" data-launcher-scrollable>
            {errorMessage ? (
              <div className="csv-tools-surface__empty is-error" role="alert">
                {errorMessage}
              </div>
            ) : table && table.headers.length > 0 ? (
              <>
                {filterError ? (
                  <div className="csv-tools-surface__filter-error" role="alert">
                    {t('table.sqlError', { message: filterError })}
                  </div>
                ) : null}
                {selectedColumns.size > 0 ? (
                  <div className="csv-tools-surface__statistics" role="region" aria-label={t('statistics.title')} data-launcher-scrollable>
                    <div className="csv-tools-surface__statistics-scope">
                      {finalTable ? t(statisticsFiltered ? 'statistics.filtered' : 'statistics.all', { count: totalDataRows }) : t('statistics.title')}
                    </div>
                    {!finalTable ? t('statistics.pendingFull') : statisticsFailed ? t('statistics.failed') : !currentStatistics ? t('statistics.calculating') : currentStatistics.length === 0 ? t('statistics.notInResult') : currentStatistics.map((stats) => (
                      <div key={stats.index} className="csv-tools-surface__statistics-row">
                        <strong>{stats.column || t('statistics.emptyHeader')}</strong>
                        <span>{t('statistics.values', { sum: stats.sum ?? '—', average: stats.average === null ? '—' : `${stats.averageRounded ? '≈' : ''}${stats.average}`, distinct: stats.distinct })}</span>
                        <span>{t('statistics.counts', { valid: stats.valid, empty: stats.empty, invalid: stats.invalid, range: stats.outOfRange })}</span>
                      </div>
                    ))}
                  </div>
                ) : null}
                {selectedCellPreview ? (
                  <div className="csv-tools-surface__cell-bar" aria-label={t('cell.preview')}>
                    <span className="csv-tools-surface__cell-bar-col">{selectedCellPreview.header}</span>
                    <span className="csv-tools-surface__cell-bar-val" title={selectedCellPreview.value}>{selectedCellPreview.value || '—'}</span>
                  </div>
                ) : null}
                <div className="csv-tools-surface__grid-host" data-launcher-scrollable>
                  <DataGrid
                    className="csv-tools-surface__grid"
                    columns={gridColumns}
                    rows={displayGridRows}
                    rowKeyGetter={(row: CsvGridRow) => row.id}
                    onCellMouseDown={handleCellMouseDown}
                    onCellClick={handleCellClick}
                    onSelectedCellChange={(args: CellSelectArgs<CsvGridRow>) => {
                      if (!args.row) return
                      if (!cellBlock && !dragSelectRef.current?.active) {
                        setSelectedCell({ rowId: args.row.id, columnKey: args.column.key })
                      }
                    }}
                    onCellCopy={handleCellCopy}
                    onCellKeyDown={handleCellKeyDown}
                    defaultColumnOptions={{ resizable: true, sortable: false }}
                    style={{ height: '100%', width: '100%', blockSize: '100%' }}
                    rowHeight={32}
                    headerRowHeight={36}
                  />
                </div>
              </>
            ) : (
              <div className="csv-tools-surface__empty csv-tools-surface__empty--start">
                <span className="csv-tools-surface__empty-mark" aria-hidden="true">CSV</span>
                <strong>{t('empty.title')}</strong>
                <p>{t('empty.source')}</p>
                <div className="csv-tools-surface__empty-actions">
                  <Button
                    type="button"
                    variant="primary"
                    className="csv-tools-surface__file-btn"
                    onClick={() => setMainView('source')}
                  >
                    {t('empty.enterSource')}
                  </Button>
                  <SurfaceActionButton
                    action={openFileAction}
                    type="button"
                    className="csv-tools-surface__file-btn"
                  >
                    <IconFolder />
                    <span>{t('action.openFile')}</span>
                  </SurfaceActionButton>
                </div>
              </div>
            )}
          </div>
        ) : null}

        {mainView === 'output' ? (
          <div className="csv-tools-surface__output-wrap">
            {outputHintText ? <div className="csv-tools-surface__output-hint">{outputHintText}</div> : null}
            <pre className={errorMessage || filterError ? 'is-error' : undefined}>
              {errorMessage || (filterError ? t('table.sqlError', { message: filterError }) : outputText)}
            </pre>
          </div>
        ) : null}

        {mainView === 'source' ? (
          sourceTooBigForEditor && !sourceEditUnlocked ? (
            <div className="csv-tools-surface__source-guard">
              <div className="csv-tools-surface__source-guard-title">
                {t('source.largeTitle')}
              </div>
              <p className="csv-tools-surface__source-guard-body">
                {t('source.largeBody', { size: formatBytes(sourceText.length) })}
              </p>
              <div className="csv-tools-surface__source-guard-actions">
                <Button
                  type="button"
                  variant="primary"
                  className="csv-tools-surface__file-btn"
                  onClick={() => setSourceEditUnlocked(true)}
                >
                  {t('source.unlockEdit')}
                </Button>
                <Button
                  type="button"
                  className="csv-tools-surface__file-btn"
                  onClick={() => void writeClipboard(sourceText)}
                >
                  {t('source.copyRaw')}
                </Button>
              </div>
            </div>
          ) : (
            <TextArea
              variant="editor"
              value={sourceText}
              onChange={(event) => {
                const next = event.target.value
                updateResult(() => {
                  invalidateFullJob()
                  setSourceText(next)
                  setLinkedFileLabel(undefined)
                })
              }}
              spellCheck={false}
              placeholder={t('empty.source')}
            />
          )
        ) : null}
      </div>
    </section>
  )
}
