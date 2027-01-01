import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef, useId, memo, type CSSProperties, type MouseEvent } from 'react'
import type { PluginSurfaceProps } from '@hiven/plugin'
import {
  Button,
  ContextMenu,
  Dialog,
  IconButton,
  type MenuItemSpec,
} from '@hiven/plugin-ui'
import { SurfaceListItem } from './ClipboardHistoryPrimitives'
import { ClipboardIcon, CloseIcon, FileTextIcon, ImageIcon, StarIcon } from '@hiven/plugin-ui/icons'
import { ArrowDown, ArrowUp, Copy, Maximize2, ZoomIn, ZoomOut } from 'lucide-react'
import type { ClipboardHistorySettings } from '../settings/model'
import type { ClipboardHistoryItem } from '../storage/clipboardHistoryTypes'
import type { ClipboardHistorySearchMatchMode } from '../storage/clipboardHistorySearch'
import {
  getClipboardHistoryMatchContext,
  getClipboardHistoryMatchNavigationIndex,
} from './clipboardHistoryMatchContext'
import { formatBytes, formatDateTime } from './clipboardHistoryGrouping'
import { getContentTypeLabel, getItemSubtitle, getItemTitle, getMetaRows } from './clipboardHistoryFormat'

export type SurfaceStorage = PluginSurfaceProps<ClipboardHistorySettings>['host']['storage']
type ImageHistoryItem = Extract<ClipboardHistoryItem, { kind: 'image' }>
export type ClipboardHistoryMatchNavigator = { move: (direction: -1 | 1) => boolean }

export const ClipboardHistoryItemRow = memo(function ClipboardHistoryItemRow({
  item,
  selected,
  locale,
  t,
  storage,
  onSelect,
  onPaste,
  onDelete,
  onFavorite,
  menuItems,
  actionsDisabled,
}: {
  item: ClipboardHistoryItem
  selected: boolean
  locale: string
  t: (key: string) => string
  storage: SurfaceStorage
  onSelect: (id: string, event: MouseEvent) => void
  onPaste: (item: ClipboardHistoryItem) => Promise<void>
  onDelete: (id: string) => void
  onFavorite: (item: ClipboardHistoryItem) => void
  menuItems: MenuItemSpec[]
  actionsDisabled: boolean
}) {
  const pasteCount = item.pasteCount ?? 0
  const title = getItemTitle(item, t)

  return (
    <ContextMenu
      disabled={actionsDisabled}
      items={menuItems}
      trigger={
        <div
          className={`clipboard-history-item-row${selected ? ' is-selected' : ''}${item.isFavorite ? ' is-favorite' : ''}`}
        >
          <SurfaceListItem
            type="button"
            selected={selected}
            className="clipboard-history-item"
            onClick={(event) => onSelect(item.id, event)}
            onDoubleClick={() => { if (!actionsDisabled) void onPaste(item) }}
          >
            {renderItemMedia(item, storage)}
            <span className="clipboard-history-item-text">
              <span className="clipboard-history-item-title">{title}</span>
              <span className="clipboard-history-item-subtitle">
                {getItemSubtitle(item, locale, t)}
                {pasteCount > 0 ? ` · ×${pasteCount}` : ''}
              </span>
            </span>
          </SurfaceListItem>
          <>
          <IconButton
            type="button"
            label={item.isFavorite ? t('action.unfavorite') : t('action.favorite')}
            className={`clipboard-history-item-favorite${item.isFavorite ? ' is-active' : ''}`}
            disabled={actionsDisabled}
            onClick={() => onFavorite(item)}
          >
            <StarIcon size={14} fill={item.isFavorite ? 'currentColor' : 'none'} />
          </IconButton>
          <IconButton
            type="button"
            label={t('action.delete')}
            className="clipboard-history-item-delete"
            disabled={actionsDisabled}
            onClick={() => onDelete(item.id)}
          >
            <CloseIcon size={14} />
          </IconButton>
          </>
        </div>
      }
    />
  )
})

function ClipboardImageThumbnail({ item, storage }: { item: ImageHistoryItem, storage: SurfaceStorage }) {
  const [imageUrl, setImageUrl] = useState('')

  useEffect(() => {
    let disposed = false
    void storage.blob.url(item.previewBlobId).then((url) => {
      if (!disposed) setImageUrl(url)
    })
    return () => {
      disposed = true
      setImageUrl('')
    }
  }, [item.previewBlobId, storage])

  if (!imageUrl) {
    return (
      <span className="clipboard-history-item-icon" aria-hidden="true">
        <ImageIcon size={20} />
      </span>
    )
  }

  return (
    <span className="clipboard-history-item-thumb" aria-hidden="true">
      <img src={imageUrl} alt="" />
    </span>
  )
}

function renderItemMedia(item: ClipboardHistoryItem, storage: SurfaceStorage) {
  if (item.kind === 'image') return <ClipboardImageThumbnail item={item} storage={storage} />
  return (
    <span className="clipboard-history-item-icon" aria-hidden="true">
      {renderItemIcon(item)}
    </span>
  )
}

function renderItemIcon(item: ClipboardHistoryItem) {
  if (item.kind === 'text') return <FileTextIcon size={20} />
  if (item.kind === 'image') return <ImageIcon size={20} />
  return <ClipboardIcon size={20} />
}

function ClipboardOcrImage({ imageUrl, item, t, query, matchMode, className, onOpen, scale }: {
  imageUrl: string
  item: ImageHistoryItem
  t: (key: string) => string
  query: string
  matchMode: ClipboardHistorySearchMatchMode
  className: string
  onOpen?: () => void
  scale?: number
}) {
  const [renderedHeight, setRenderedHeight] = useState(0)
  const [viewerBaseSize, setViewerBaseSize] = useState<{ width: number; height: number } | null>(null)
  const imageRef = useRef<HTMLImageElement>(null)

  useLayoutEffect(() => {
    const image = imageRef.current
    if (!image) return
    const update = () => setRenderedHeight(image.clientHeight)
    update()
    const observer = new ResizeObserver(update)
    observer.observe(image)
    return () => observer.disconnect()
  }, [imageUrl])

  const ocrLines = (item.ocrLines ?? []).filter((line) => line.text
    && [line.x, line.y, line.width, line.height].every(Number.isFinite)
    && line.width > 0 && line.height > 0)
  const viewerSizeReady = scale !== undefined && viewerBaseSize !== null

  return (
    <div className={`${className}${viewerSizeReady ? ' is-scale-ready' : ''}`} style={viewerSizeReady ? {
      width: `${viewerBaseSize.width * scale}px`,
      height: `${viewerBaseSize.height * scale}px`,
    } : undefined} onDoubleClick={onOpen ? (event) => {
      if (!(event.target instanceof Element) || !event.target.closest('.clipboard-history-preview-ocr-line')) onOpen()
    } : undefined}>
      <img ref={imageRef} src={imageUrl} alt={getItemTitle(item, t)} draggable={false} onLoad={(event) => {
        setRenderedHeight(event.currentTarget.clientHeight)
        if (scale !== undefined) setViewerBaseSize({ width: event.currentTarget.clientWidth, height: event.currentTarget.clientHeight })
      }} />
      {ocrLines.length > 0 && <div className="clipboard-history-preview-ocr-layer" aria-label={t('ocr.recognizedText')}>
        {ocrLines.map((line, index) => <span
          key={`${index}:${line.text}`}
          className="clipboard-history-preview-ocr-line"
          style={{
            left: `${line.x * 100}%`, top: `${line.y * 100}%`,
            width: `${line.width * 100}%`, height: `${line.height * 100}%`,
            '--clipboard-history-ocr-scale': `${Math.max(0.375, line.height * renderedHeight * 0.05125)}rem`,
          } as CSSProperties}
        ><ClipboardHistoryHighlightedText text={line.text} query={query} matchMode={matchMode} /></span>)}
      </div>}
    </div>
  )
}

function ClipboardImagePreview({ item, storage, t, query, matchMode, onCopyText }: {
  item: ImageHistoryItem
  storage: SurfaceStorage
  t: (key: string) => string
  query: string
  matchMode: ClipboardHistorySearchMatchMode
  onCopyText?: (text: string) => void
}) {
  const [imageUrl, setImageUrl] = useState('')
  const [viewerOpen, setViewerOpen] = useState(false)
  const [viewerScale, setViewerScale] = useState(1)
  const viewerGestureCleanupRef = useRef<() => void>(() => undefined)
  // Page rows only carry the list thumbnail; the full item adds the original.
  const blobId = item.blobId || item.previewBlobId

  useEffect(() => {
    let disposed = false
    void storage.blob.url(blobId).then((url) => {
      if (!disposed) { setImageUrl(url); setViewerOpen(false); setViewerScale(1) }
    })
    return () => {
      disposed = true
    }
  }, [blobId, storage])

  const bindViewerBody = useCallback((body: HTMLDivElement | null) => {
    viewerGestureCleanupRef.current()
    viewerGestureCleanupRef.current = () => undefined
    if (!body) return
    let previousGestureScale = 1
    const start = (event: Event) => {
      previousGestureScale = 1
      event.preventDefault()
    }
    const wheel = (event: WheelEvent) => {
      if (!event.ctrlKey || !(event.target instanceof Node) || !body.contains(event.target)) return
      event.preventDefault()
      const factor = Math.exp(-event.deltaY * 0.004)
      queueMicrotask(() => setViewerScale((current) => Math.min(3, Math.max(0.5, current * factor))))
    }
    const change = (event: Event) => {
      const gestureScale = Number((event as Event & { scale?: number }).scale)
      if (!Number.isFinite(gestureScale) || gestureScale <= 0) return
      event.preventDefault()
      const ratio = gestureScale / previousGestureScale
      previousGestureScale = gestureScale
      setViewerScale((current) => Math.min(3, Math.max(0.5, current * ratio)))
    }
    window.addEventListener('wheel', wheel, { capture: true, passive: false })
    body.addEventListener('gesturestart', start, { passive: false })
    body.addEventListener('gesturechange', change, { passive: false })
    viewerGestureCleanupRef.current = () => {
      window.removeEventListener('wheel', wheel, { capture: true })
      body.removeEventListener('gesturestart', start)
      body.removeEventListener('gesturechange', change)
    }
  }, [])

  const openViewer = () => {
    setViewerScale(1)
    setViewerOpen(true)
  }
  const changeViewerScale = (delta: number) => setViewerScale((current) => Math.min(3, Math.max(0.5, current + delta)))

  if (!imageUrl) {
    return (
      <div className="clipboard-history-preview-asset is-empty">
        <ImageIcon size={36} />
        <span>{getItemTitle(item, t)}</span>
      </div>
    )
  }

  const recognizedText = (item.ocrText?.trim() || (item.ocrLines ?? []).map((line) => line.text).filter(Boolean).join('\n')).trim()

  return (
    <>
      <figure className="clipboard-history-preview-image">
        <IconButton type="button" className="clipboard-history-preview-open-viewer" label={t('ocr.openViewer')} onClick={openViewer}>
          <Maximize2 size={14} />
        </IconButton>
        <div className="clipboard-history-preview-image-viewport">
          <ClipboardOcrImage imageUrl={imageUrl} item={item} t={t} query={query} matchMode={matchMode}
            className="clipboard-history-preview-image-stage" onOpen={openViewer} />
        </div>
        <figcaption>{getItemTitle(item, t)}</figcaption>
      </figure>
      {recognizedText && onCopyText && (
        <div className="clipboard-history-ocr-actions">
          <Button type="button" variant="ghost" onClick={() => onCopyText(recognizedText)}>
            <Copy size={12} aria-hidden="true" />
            <span>{t('ocr.copyRecognizedText')}</span>
          </Button>
        </div>
      )}
      <Dialog open={viewerOpen} onOpenChange={setViewerOpen} title={t('ocr.viewerTitle')} className="clipboard-history-image-viewer">
        <IconButton type="button" className="clipboard-history-image-viewer-close" label={t('ocr.closeViewer')} onClick={() => setViewerOpen(false)}>
          <CloseIcon size={16} />
        </IconButton>
        <div className="clipboard-history-image-viewer-controls" role="group" aria-label={t('ocr.zoomControls')}>
          <IconButton type="button" label={t('ocr.zoomOut')} disabled={viewerScale <= 0.5} onClick={() => changeViewerScale(-0.25)}>
            <ZoomOut size={16} />
          </IconButton>
          <span aria-live="polite">{Math.round(viewerScale * 100)}%</span>
          <IconButton type="button" label={t('ocr.zoomIn')} disabled={viewerScale >= 3} onClick={() => changeViewerScale(0.25)}>
            <ZoomIn size={16} />
          </IconButton>
        </div>
        <div ref={bindViewerBody} className="clipboard-history-image-viewer-body">
          <ClipboardOcrImage imageUrl={imageUrl} item={item} t={t} query={query} matchMode={matchMode}
            className="clipboard-history-image-viewer-stage" scale={viewerScale} />
        </div>
      </Dialog>
    </>
  )
}

function ClipboardHistoryHighlightedText({ text, query, matchMode }: {
  text: string
  query: string
  matchMode: ClipboardHistorySearchMatchMode
}) {
  const { segments } = useMemo(
    () => getClipboardHistoryMatchContext(text, query, matchMode),
    [text, query, matchMode],
  )
  return <>{segments.map((segment) => segment.match
    ? <mark key={segment.start} className="clipboard-history-search-match">{segment.text}</mark>
    : segment.text)}</>
}

export function ClipboardHistoryPreviewContent({ item, query, matchMode, t, storage, matchNavigatorRef, onCopyText }: {
  item: ClipboardHistoryItem
  query: string
  matchMode: ClipboardHistorySearchMatchMode
  t: (key: string) => string
  storage: SurfaceStorage
  matchNavigatorRef: { current: ClipboardHistoryMatchNavigator | null }
  onCopyText?: (text: string) => void
}) {
  const contentRef = useRef<HTMLDivElement>(null)
  const alignedRef = useRef<{ id: string, query: string, matchMode: ClipboardHistorySearchMatchMode, bodyVersion: string, fullText: boolean } | null>(null)
  const normalizedQuery = query.trim().toLowerCase()
  const fullText = item.kind === 'text' && Boolean(item.text)
  const bodyVersion = item.kind === 'image'
    ? `${item.hash}:ocr:${item.ocrVersion ?? 0}`
    : `${item.hash}:${fullText ? 'full' : 'preview'}`
  const navigationIdentity = `${item.id}\u0000${normalizedQuery}\u0000${matchMode}\u0000${bodyVersion}`
  const navigationStateRef = useRef({ identity: '', count: 0, currentIndex: -1 })
  const [navigationState, setNavigationState] = useState({ identity: '', count: 0, currentIndex: -1 })

  const applyCurrentMatch = useCallback((matches: readonly HTMLElement[], currentIndex: number) => {
    matches.forEach((match, index) => {
      const current = index === currentIndex
      match.classList.toggle('is-current', current)
      if (current) match.setAttribute('aria-current', 'true')
      else match.removeAttribute('aria-current')
    })
  }, [])

  const alignMatch = useCallback((content: HTMLElement, match: HTMLElement) => {
    const matchTop = match.getBoundingClientRect().top - content.getBoundingClientRect().top + content.scrollTop
    content.scrollTop = Math.max(0, matchTop - Math.max(16, content.clientHeight * 0.3))
  }, [])

  useLayoutEffect(() => {
    const content = contentRef.current
    if (!content) return
    const matches = Array.from(content.querySelectorAll<HTMLElement>('.clipboard-history-search-match'))
    const nextNavigationState = {
      identity: navigationIdentity,
      count: matches.length,
      currentIndex: matches.length > 0 ? 0 : -1,
    }
    navigationStateRef.current = nextNavigationState
    applyCurrentMatch(matches, nextNavigationState.currentIndex)
    setNavigationState(nextNavigationState)

    const previous = alignedRef.current
    const sameSearch = previous?.id === item.id
      && previous.query === normalizedQuery
      && previous.matchMode === matchMode
      && previous.bodyVersion === bodyVersion
    // Loading the full record gets one alignment. Re-reads and background index
    // refreshes must not move a reader who has since scrolled through the text.
    if (sameSearch && (previous.fullText || !fullText)) return
    alignedRef.current = { id: item.id, query: normalizedQuery, matchMode, bodyVersion, fullText }
    const firstMatch = matches[0]
    if (firstMatch) {
      alignMatch(content, firstMatch)
    } else if (!sameSearch) {
      content.scrollTop = 0
    }
  }, [item.id, normalizedQuery, matchMode, bodyVersion, fullText, navigationIdentity, applyCurrentMatch, alignMatch])

  const moveMatch = useCallback((direction: -1 | 1) => {
    const content = contentRef.current
    if (!content) return false
    const matches = Array.from(content.querySelectorAll<HTMLElement>('.clipboard-history-search-match'))
    if (matches.length === 0) return false
    const previous = navigationStateRef.current
    const currentIndex = previous.identity === navigationIdentity ? previous.currentIndex : -1
    const nextIndex = getClipboardHistoryMatchNavigationIndex(currentIndex, matches.length, direction)
    if (nextIndex < 0) return false
    const nextState = { identity: navigationIdentity, count: matches.length, currentIndex: nextIndex }
    navigationStateRef.current = nextState
    applyCurrentMatch(matches, nextIndex)
    alignMatch(content, matches[nextIndex])
    setNavigationState(nextState)
    return true
  }, [navigationIdentity, applyCurrentMatch, alignMatch])

  useLayoutEffect(() => {
    const navigator = { move: moveMatch }
    matchNavigatorRef.current = navigator
    return () => {
      if (matchNavigatorRef.current === navigator) matchNavigatorRef.current = null
    }
  }, [matchNavigatorRef, moveMatch])

  const showNavigation = Boolean(normalizedQuery)
    && navigationState.identity === navigationIdentity
    && navigationState.count > 0

  return (
    <div className="clipboard-history-preview-body">
      {showNavigation && <div className="clipboard-history-match-navigation">
        <span role="status" aria-live="polite">
          {navigationState.currentIndex + 1} / {navigationState.count}
        </span>
        <IconButton type="button" label={t('search.previousMatch')} onClick={() => moveMatch(-1)}>
          <ArrowUp size={13} />
        </IconButton>
        <IconButton type="button" label={t('search.nextMatch')} onClick={() => moveMatch(1)}>
          <ArrowDown size={13} />
        </IconButton>
      </div>}
      <div ref={contentRef} className="clipboard-history-preview-content" data-launcher-scrollable>
        {renderPreview(item, t, storage, query, matchMode, onCopyText)}
      </div>
    </div>
  )
}

export function ClipboardHistoryMetadata({ item, locale, t }: {
  item: ClipboardHistoryItem
  locale: string
  t: (key: string) => string
}) {
  const [expanded, setExpanded] = useState(false)
  const detailsId = useId()
  return (
    <div className={`clipboard-history-meta${expanded ? ' is-expanded' : ''}`}>
      <Button
        variant="ghost"
        type="button"
        className="clipboard-history-meta-summary"
        aria-expanded={expanded}
        aria-controls={detailsId}
        onClick={() => setExpanded((current) => !current)}
      >
        <span className="clipboard-history-meta-summary-text">
          {`${getContentTypeLabel(item, t)} · ${formatBytes(item.byteSize)} · ${formatDateTime(item.lastCopiedAt, locale)}`}
        </span>
        <span className="clipboard-history-meta-toggle">{t(expanded ? 'meta.hideDetails' : 'meta.showDetails')}</span>
        <span className="clipboard-history-meta-chevron" aria-hidden="true">⌃</span>
      </Button>
      <div id={detailsId} className="clipboard-history-meta-details" hidden={!expanded}>
        {getMetaRows(item, locale, t).map((row) => (
          <div key={row.label} className="clipboard-history-meta-row">
            <span>{row.label}</span>
            <strong>{row.value}</strong>
          </div>
        ))}
      </div>
    </div>
  )
}

function renderPreview(item: ClipboardHistoryItem, t: (key: string) => string, storage: SurfaceStorage, query: string, matchMode: ClipboardHistorySearchMatchMode, onCopyText?: (text: string) => void) {
  if (item.kind === 'text') {
    // Show preview text while full item is loading
    const displayText = item.text || item.preview
    return (
      <pre className="clipboard-history-preview-text">
        <ClipboardHistoryHighlightedText text={displayText} query={query} matchMode={matchMode} />
      </pre>
    )
  }
  if (item.kind === 'image') {
    return <div className="clipboard-history-preview-image-stack">
      <ClipboardImagePreview item={item} storage={storage} t={t} query={query} matchMode={matchMode} onCopyText={onCopyText} />
    </div>
  }
  if (item.paths.length === 0 && item.fileNames.length > 0) {
    // List item from index — show fileNames as fallback
    return (
      <div className="clipboard-history-preview-files">
        {item.fileNames.map((name, index) => (
          <div key={`${name}-${index}`} className="clipboard-history-preview-path">
            {name}
          </div>
        ))}
      </div>
    )
  }
  return (
    <div className="clipboard-history-preview-files">
      {item.paths.map((path, index) => (
        <div key={`${path}-${index}`} className="clipboard-history-preview-path">
          {path}
        </div>
      ))}
    </div>
  )
}