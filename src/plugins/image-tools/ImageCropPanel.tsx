import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { copyPng } from './copyPng'
import type { PluginSurfaceProps } from '@hiven/plugin'
import { Button, TextInput, SurfaceActionButton, SurfaceHeaderField, SurfaceHeaderActions, ValueChip, ActionBar, SurfaceStatus, SurfaceError, useImeKeyboard, useLocalEscapeLayer, useSurfaceActions, type SurfaceActionDefinition } from '@hiven/plugin-ui'
import { loadRedactionImage, MAX_IMAGE_BYTES, type Point } from './imageRedaction'
import { cropFromDrag, moveCrop, exportCrop, parseCrop, type CropRect } from './imageCrop'
import './imageCrop.css'

type Props = PluginSurfaceProps & { onDirtyChange(dirty: boolean): void; invalidateRef: { current: (() => void) | null } }
const emptyFields = { x: '0', y: '0', width: '', height: '' }

export function ImageCropPanel({ host, t, onDirtyChange, invalidateRef }: Props) {
  const [filename, setFilename] = useState('')
  const [original, setOriginal] = useState<HTMLCanvasElement | null>(null)
  const [fields, setFields] = useState(emptyFields)
  const [ratio, setRatio] = useState('free')
  const ratioOrigin = useRef({ ratio, fields })
  const [draft, setDraft] = useState<CropRect | null>(null)
  const [dragActive, setDragActive] = useState(false)
  const [fileDragOver, setFileDragOver] = useState(false)
  const readyRef = useRef(false)
  const [ready, setReady] = useState(false)
  const imageRef = useRef<HTMLCanvasElement | null>(null)
  const [busy, setBusy] = useState(false)
  const [status, setStatus] = useState('')
  const [dirty, setDirty] = useState(false)
  const [replacement, setReplacement] = useState<'file' | 'clipboard' | null>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const file = useRef<HTMLInputElement>(null)
  const drag = useRef<{ start: Point; pointer: number; moving?: CropRect; aspect: number } | null>(null)
  const pending = useRef(false)
  const revision = useRef(0)
  const abort = useRef<AbortController | null>(null)
  const ime = useImeKeyboard()
  const mounted = useRef(true)
  const stateRef = useRef({ original, fields })
  useLayoutEffect(() => {
    stateRef.current = { original, fields }
  }, [original, fields])
  const { deliveryFeedbackOwner, subscribeLeaveIntent, clipboard } = host
  const selection = useMemo(
    () => (original ? parseCrop(fields, original.width, original.height) : null),
    [original, fields],
  )
  const cancelDraft = useCallback(() => {
    const active = drag.current; drag.current = null
    if (active && canvas.current?.hasPointerCapture(active.pointer)) canvas.current.releasePointerCapture(active.pointer)
    setDragActive(false); setDraft(null); setReplacement(null)
  }, [])
  const invalidate = useCallback(() => {
    revision.current++
    abort.current?.abort()
    abort.current = null
    cancelDraft()
  }, [cancelDraft])
  useLayoutEffect(() => () => { if (imageRef.current) { imageRef.current.width = 0; imageRef.current.height = 0; imageRef.current = null } }, [])
  useLayoutEffect(() => { onDirtyChange(dirty) }, [dirty, onDirtyChange])
  useLayoutEffect(() => {
    mounted.current = true
    const stop = deliveryFeedbackOwner?.subscribeInvalidation(invalidate)
    const stopLeave = subscribeLeaveIntent?.(invalidate)
    invalidateRef.current = invalidate
    return () => { mounted.current = false; invalidate(); stop?.(); stopLeave?.(); invalidateRef.current = null }
  }, [deliveryFeedbackOwner, subscribeLeaveIntent, invalidate, invalidateRef])
  useLayoutEffect(() => {
    const view = canvas.current
    if (!view || !original) return
    view.width = original.width; view.height = original.height
    const context = view.getContext('2d')
    if (!context) return
    context.drawImage(original, 0, 0)
    const rect = dragActive ? draft : selection
    if (rect) {
      const scale = original.width / Math.max(1, view.getBoundingClientRect().width)
      context.fillStyle = 'rgba(0,0,0,0.48)'
      context.fillRect(0, 0, original.width, rect.y)
      context.fillRect(0, rect.y, rect.x, rect.height)
      context.fillRect(rect.x + rect.width, rect.y, original.width - rect.x - rect.width, rect.height)
      context.fillRect(0, rect.y + rect.height, original.width, original.height - rect.y - rect.height)
      // Rule-of-thirds guides
      context.strokeStyle = 'rgba(255,255,255,0.28)'
      context.lineWidth = Math.max(1, scale)
      for (const frac of [1 / 3, 2 / 3]) {
        const gx = rect.x + rect.width * frac
        const gy = rect.y + rect.height * frac
        context.beginPath()
        context.moveTo(gx, rect.y); context.lineTo(gx, rect.y + rect.height)
        context.moveTo(rect.x, gy); context.lineTo(rect.x + rect.width, gy)
        context.stroke()
      }
      // Dual-stroke crisp frame visible on both light and dark pixels
      context.strokeStyle = 'rgba(0,0,0,0.45)'; context.lineWidth = Math.max(2, scale * 2.2)
      context.strokeRect(rect.x, rect.y, rect.width, rect.height)
      context.strokeStyle = '#ffffff'; context.lineWidth = Math.max(1, scale * 1.2)
      context.strokeRect(rect.x, rect.y, rect.width, rect.height)
      const handle = Math.max(5, 7 * scale)
      const midX = rect.x + rect.width / 2
      const midY = rect.y + rect.height / 2
      const handles: [number, number][] = [
        [rect.x, rect.y], [rect.x + rect.width, rect.y],
        [rect.x, rect.y + rect.height], [rect.x + rect.width, rect.y + rect.height],
        [midX, rect.y], [midX, rect.y + rect.height],
        [rect.x, midY], [rect.x + rect.width, midY],
      ]
      context.fillStyle = '#ffffff'
      context.strokeStyle = 'rgba(0,0,0,0.55)'
      context.lineWidth = Math.max(1, scale)
      for (const [hx, hy] of handles) {
        context.fillRect(hx - handle / 2, hy - handle / 2, handle, handle)
        context.strokeRect(hx - handle / 2, hy - handle / 2, handle, handle)
      }
    }
  }, [original, selection, draft, dragActive])
  useLocalEscapeLayer({ open: dragActive || !!replacement, triggerRef: panel, popupRef: panel, owner: deliveryFeedbackOwner, composingRef: ime.isImeComposingRef, onDismiss: cancelDraft })
  const run = async (operation: (signal: AbortSignal, current: () => boolean) => Promise<void>) => {
    if (pending.current || deliveryFeedbackOwner?.isCurrent() === false) return
    invalidate()
    const token = revision.current
    const controller = new AbortController(); abort.current = controller
    const current = () => mounted.current && token === revision.current && !controller.signal.aborted && deliveryFeedbackOwner?.isCurrent() !== false
    pending.current = true; setBusy(true); setStatus('image.busy')
    try { await operation(controller.signal, current) }
    catch (error) { if (current()) setStatus(error instanceof Error && error.message === 'size' ? 'image.sizeError' : 'crop.failed') }
    finally { pending.current = false; if (mounted.current) { setBusy(false); if (!current()) setStatus('') } }
  }
  const load = (read: (signal: AbortSignal) => Promise<{ bytes: Uint8Array; contentType?: string; name?: string }>) => run(async (signal, current) => {
    readyRef.current = false; setReady(false)
    const data = await read(signal)
    const image = await loadRedactionImage(data.bytes, signal, data.contentType)
    if (!current()) { image.width = 0; image.height = 0; return }
    if (imageRef.current) { imageRef.current.width = 0; imageRef.current.height = 0 }
    imageRef.current = image; readyRef.current = true; setReady(true)
    setFilename(data.name || t('image.clipboard')); setOriginal(image); setFields(emptyFields); setDirty(false); setStatus(''); setReplacement(null)
  })
  const loadFile = (selected: File) => {
    void load(async () => {
      if (selected.size > MAX_IMAGE_BYTES) throw new Error('size')
      return { bytes: new Uint8Array(await selected.arrayBuffer()), contentType: selected.type || undefined, name: selected.name }
    })
  }
  const onDropFile = (event: DragEvent<HTMLElement>) => {
    event.preventDefault()
    setFileDragOver(false)
    const dropped = event.dataTransfer.files[0]
    if (dropped && dropped.type.startsWith('image/')) loadFile(dropped)
  }
  const initialLoadRef = useRef({ clipboard, load })
  useLayoutEffect(() => {
    initialLoadRef.current = { clipboard, load }
  })
  useEffect(() => {
    const controller = new AbortController(), token = revision.current
    void initialLoadRef.current.clipboard.readImage?.({ signal: controller.signal }).then(data => {
      if (!controller.signal.aborted && revision.current === token) void initialLoadRef.current.load(async () => data)
    }).catch(() => {})
    return () => controller.abort()
  }, [])
  const choose = (kind: 'file' | 'clipboard', confirmed = false) => {
    if (pending.current) return
    if (dirty && !confirmed) { setReplacement(kind); return }
    invalidate(); setReplacement(null)
    if (kind === 'file') file.current?.click()
    else if (host.clipboard.readImage) void load(signal => host.clipboard.readImage!({ signal }))
  }
  const commit = (rect: CropRect | null) => {
    invalidate(); setFields(rect ? { x: String(rect.x), y: String(rect.y), width: String(rect.width), height: String(rect.height) } : emptyFields)
    setDirty(!!rect); setStatus('')
  }
  const point = (event: React.PointerEvent<HTMLCanvasElement>): Point => {
    const box = event.currentTarget.getBoundingClientRect()
    return { x: (event.clientX - box.left) * event.currentTarget.width / box.width, y: (event.clientY - box.top) * event.currentTarget.height / box.height }
  }
  const aspect = (value: string) => value === 'free' ? undefined : Number(value.split(':')[0]) / Number(value.split(':')[1])
  const previewRatio = (value: string | string[]) => {
    const next = String(value); setRatio(next)
    const source = ratioOrigin.current
    if (next === source.ratio) { invalidate(); setFields(source.fields); return }
    const rect = original ? parseCrop(source.fields, original.width, original.height) : null
    if (rect && original) commit(cropFromDrag({ x: rect.x, y: rect.y }, { x: rect.x + rect.width, y: rect.y + rect.height }, original.width, original.height, aspect(next)))
  }
  const dragRect = (event: React.PointerEvent<HTMLCanvasElement>) => {
    const active = drag.current
    if (!active || !original) return null
    const end = point(event)
    return active.moving ? moveCrop(active.moving, end.x - active.start.x, end.y - active.start.y, original.width, original.height)
      : cropFromDrag(active.start, end, original.width, original.height, aspect(ratio) ?? (event.shiftKey ? active.aspect : undefined))
  }
  const displayed = dragActive ? draft : selection
  const save = () => {
    if (!readyRef.current || !ready || !original || imageRef.current !== original || stateRef.current.fields !== fields || !selection || drag.current) return
    void run(async (signal, current) => {
      const bytes = await exportCrop(original, selection, signal)
      if (!current()) return
      const saved = await host.storage.blob.savePngBytes!(bytes, { suggestedFilename: 'cropped.png', isCurrent: current })
      if (current()) { setStatus(saved.status === 'saved' ? 'image.saved' : ''); if (saved.status === 'saved') setDirty(false) }
    })
  }
  const actions: SurfaceActionDefinition[] = [
    { id: 'choose-file', label: t('image.chooseFile'), shortcut: 'mod+o', disabled: busy, run: () => choose('file') },
    { id: 'read-clipboard', label: t('image.readClipboard'), shortcut: 'mod+v', disabled: busy || !host.clipboard.readImage, run: () => choose('clipboard') },
  ]
  useSurfaceActions(actions)
  return <main ref={panel} className="image-crop" tabIndex={-1} onCompositionStart={ime.onCompositionStart} onCompositionEnd={ime.onCompositionEnd} onBlur={ime.onBlur} onKeyDown={event => {
      if (ime.shouldIgnoreKeyDown(event) || event.defaultPrevented) return
      const target = event.target instanceof Element ? event.target : null
      const inControl = Boolean(target?.closest('input, textarea, select, [role="menu"], [role="listbox"], [role="dialog"]'))
      if (selection && original && !busy && !dragActive && !inControl && ['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(event.key)) {
        event.preventDefault(); const step = event.shiftKey ? 10 : 1
        commit(moveCrop(selection, event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0, event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0, original.width, original.height))
      }
    }}>
    <SurfaceHeaderField><span className="image-tools-filename">{filename}</span></SurfaceHeaderField>
    <SurfaceHeaderActions><ValueChip label={t('crop.ratio')} value={ratio} options={['free','1:1','4:3','16:9'].map(value => ({ value, label: value === 'free' ? t('crop.free') : value }))}
      onOpen={() => { ratioOrigin.current = { ratio, fields } }} onPreview={previewRatio} onChange={previewRatio} /></SurfaceHeaderActions>
    <TextInput ref={file} type="file" hidden accept="image/png,image/jpeg,image/webp" onChange={event => {
      const selected = event.currentTarget.files?.[0]; event.currentTarget.value = ''
      if (selected) loadFile(selected)
    }} />
    {replacement && <div role="alert" className="image-crop-replace"><span>{t('crop.replace')}</span><Button onClick={() => choose(replacement, true)}>{t('redact.replaceConfirm')}</Button><Button variant="ghost" onClick={cancelDraft}>{t('redact.keep')}</Button></div>}
    {original && !ready && !busy && <div className="image-crop-replace"><span>{t('crop.previous')}</span><Button variant="ghost" onClick={() => { readyRef.current = true; setReady(true); setStatus('') }}>{t('redact.keep')}</Button></div>}
    <div
      className={`image-crop-viewport${fileDragOver ? ' is-drag-over' : ''}`}
      data-launcher-scrollable
      onDragOver={(event) => { event.preventDefault(); setFileDragOver(true) }}
      onDragLeave={() => setFileDragOver(false)}
      onDrop={onDropFile}
    >
      {original ? <div className="image-crop-stage"><canvas ref={canvas} tabIndex={0} aria-label={t('crop.canvas')} onPointerDown={event => {
        if (!ready || pending.current || event.button !== 0 || !event.isPrimary) return
        event.preventDefault(); event.currentTarget.focus(); event.currentTarget.setPointerCapture(event.pointerId)
        const start = point(event)
        const tolerance = 10 * original.width / event.currentTarget.getBoundingClientRect().width
        const corner = selection && [
          { x: selection.x, y: selection.y }, { x: selection.x + selection.width, y: selection.y },
          { x: selection.x, y: selection.y + selection.height }, { x: selection.x + selection.width, y: selection.y + selection.height },
        ].find(p => Math.hypot(p.x - start.x, p.y - start.y) <= tolerance)
        const moving = !corner && selection && start.x > selection.x && start.x < selection.x + selection.width && start.y > selection.y && start.y < selection.y + selection.height ? selection : undefined
        const anchor = corner && selection ? { x: corner.x === selection.x ? selection.x + selection.width : selection.x, y: corner.y === selection.y ? selection.y + selection.height : selection.y } : start
        drag.current = { start: anchor, pointer: event.pointerId, moving, aspect: selection ? selection.width / selection.height : 1 }; setDragActive(true); setDraft(selection)
      }} onPointerMove={event => {
        if (drag.current?.pointer === event.pointerId) {
          setDraft(dragRect(event))
          return
        }
        if (!selection || !original) {
          event.currentTarget.style.cursor = 'crosshair'
          return
        }
        const hover = point(event)
        const box = event.currentTarget.getBoundingClientRect()
        const tol = 10 * original.width / Math.max(1, box.width)
        const nearL = Math.abs(hover.x - selection.x) <= tol
        const nearR = Math.abs(hover.x - (selection.x + selection.width)) <= tol
        const nearT = Math.abs(hover.y - selection.y) <= tol
        const nearB = Math.abs(hover.y - (selection.y + selection.height)) <= tol
        if ((nearL && nearT) || (nearR && nearB)) event.currentTarget.style.cursor = 'nwse-resize'
        else if ((nearR && nearT) || (nearL && nearB)) event.currentTarget.style.cursor = 'nesw-resize'
        else if (hover.x > selection.x && hover.x < selection.x + selection.width && hover.y > selection.y && hover.y < selection.y + selection.height) event.currentTarget.style.cursor = 'move'
        else event.currentTarget.style.cursor = 'crosshair'
      }} onPointerUp={event => {
        const active = drag.current
        if (!active || active.pointer !== event.pointerId) return
        const rect = dragRect(event)
        cancelDraft(); if (rect) commit(rect)
      }} onPointerCancel={cancelDraft} onLostPointerCapture={() => { if (drag.current) cancelDraft() }} />{displayed && <span className="image-crop-size" data-crop-rect={JSON.stringify(displayed)} style={{ left: `${Math.min(88, Math.max(8, (displayed.x + displayed.width) / original.width * 100))}%`, top: `${Math.min(92, Math.max(8, (displayed.y + displayed.height) / original.height * 100))}%` }}>{t('crop.dimensions', displayed)}</span>}</div> : (
        <div className="image-drop-card">
          <p className="image-crop-empty">{t('crop.empty')}</p>
          <p className="image-drop-hint">{t('image.dropHint')}</p>
          <div className="image-crop-empty-actions">
            <SurfaceActionButton action={actions[0]} autoFocus />
            <SurfaceActionButton action={actions[1]} />
          </div>
        </div>
      )}
    </div>
    <SurfaceError>{status && !['image.busy','image.saved'].includes(status) ? t(status) : null}</SurfaceError>
    <SurfaceStatus>{status === 'image.busy' || status === 'image.saved' ? t(status) : original ? t('crop.hint') : ''}</SurfaceStatus>
    <ActionBar>
      {host.OutputActions && <host.OutputActions disabled={busy || !ready || !selection || dragActive}
        copy={async () => { await copyPng(host, await exportCrop(original!, selection!, new AbortController().signal)); setDirty(false) }}
        more={[{ id: 'file', label: t('image.chooseFile'), run: () => actions[0].run('click') }, { id: 'clipboard', label: t('image.readClipboard'), run: () => actions[1].run('click') }, { id: 'clear', label: t('crop.clear'), run: () => commit(null) }, { id: 'save', label: t('image.save'), run: save }]} />}
    </ActionBar>
  </main>
}
