import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import { copyPng } from './copyPng'
import type { PluginSurfaceProps } from '@hiven/plugin'
import { Button, TextInput, SurfaceActionButton, SurfaceHeaderField, SurfaceStatus, SurfaceError, ActionBar, RowList, useImeKeyboard, useLocalEscapeLayer, useSurfaceActions, type SurfaceActionDefinition } from '@hiven/plugin-ui'
import { loadRedactionImage, MAX_IMAGE_BYTES } from './imageRedaction'
import { exportResizedImage, resizeDimensions } from './imageResize'
import './imageCrop.css'

type Props = PluginSurfaceProps & { onDirtyChange(dirty: boolean): void; invalidateRef: { current: (() => void) | null } }
export function ImageResizePanel({ host, t, onDirtyChange, invalidateRef }: Props) {
  const primary = useRef<HTMLButtonElement>(null)
  const [original, setOriginal] = useState<HTMLCanvasElement | null>(null)
  const [width, setWidth] = useState('')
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
  const pending = useRef(false)
  const revision = useRef(0)
  const abort = useRef<AbortController | null>(null)
  const ime = useImeKeyboard()
  const mounted = useRef(true)
  const stateRef = useRef({ original, width })
  useLayoutEffect(() => {
    stateRef.current = { original, width }
  }, [original, width])
  const { deliveryFeedbackOwner, subscribeLeaveIntent, clipboard } = host
  const size = original ? resizeDimensions(width, original.width, original.height) : null
  const presets = useMemo(() => {
    if (!original) return []
    const items: { label: string; value: number }[] = []
    const seen = new Set<number>()
    for (const [label, value] of [
      ['50%', Math.max(1, Math.round(original.width * 0.5))],
      ['75%', Math.max(1, Math.round(original.width * 0.75))],
      ['1280px', 1280],
      ['800px', 800],
      [t('resize.original'), original.width],
    ] as const) {
      if (value <= original.width && value >= 1 && !seen.has(value)) {
        seen.add(value)
        items.push({ label, value })
      }
    }
    return items
  }, [original, t])
  const cancelReplacement = useCallback(() => setReplacement(null), [])
  const invalidate = useCallback(() => {
    revision.current++
    abort.current?.abort()
    abort.current = null
    cancelReplacement()
  }, [cancelReplacement])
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
    // Whole-image preview only; bounded independently of source/output buffers.
    const ratio = Math.min(1, 800 / original.width, 480 / original.height)
    view.width = Math.max(1, Math.round(original.width * ratio))
    view.height = Math.max(1, Math.round(original.height * ratio))
    const context = view.getContext('2d')
    context?.drawImage(original, 0, 0, view.width, view.height)
    return () => { view.width = 0; view.height = 0 }
  }, [original])
  useLocalEscapeLayer({ open: !!replacement, triggerRef: panel, popupRef: panel, owner: deliveryFeedbackOwner, composingRef: ime.isImeComposingRef, onDismiss: cancelReplacement })
  const run = async (operation: (signal: AbortSignal, current: () => boolean) => Promise<void>) => {
    if (pending.current || deliveryFeedbackOwner?.isCurrent() === false) return
    invalidate()
    const token = revision.current
    const controller = new AbortController(); abort.current = controller
    const current = () => mounted.current && token === revision.current && !controller.signal.aborted && deliveryFeedbackOwner?.isCurrent() !== false
    pending.current = true; setBusy(true); setStatus('image.busy')
    try { await operation(controller.signal, current) }
    catch (error) { if (current()) setStatus(error instanceof Error && error.message === 'size' ? 'image.sizeError' : 'resize.failed') }
    finally { pending.current = false; if (mounted.current) { setBusy(false); if (!current()) setStatus('') } }
  }
  const load = (read: (signal: AbortSignal) => Promise<{ bytes: Uint8Array; contentType?: string }>) => run(async (signal, current) => {
    readyRef.current = false; setReady(false)
    const data = await read(signal)
    const image = await loadRedactionImage(data.bytes, signal, data.contentType)
    if (!current()) { image.width = 0; image.height = 0; return }
    if (imageRef.current) { imageRef.current.width = 0; imageRef.current.height = 0 }
    imageRef.current = image; readyRef.current = true; setReady(true)
    setOriginal(image); setWidth(String(image.width)); setDirty(false); setStatus(''); setReplacement(null)
  })
  const loadFile = (selected: File) => {
    void load(async () => {
      if (selected.size > MAX_IMAGE_BYTES) throw new Error('size')
      return { bytes: new Uint8Array(await selected.arrayBuffer()), contentType: selected.type || undefined }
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
  const save = () => {
    if (!readyRef.current || !ready || !original || imageRef.current !== original || stateRef.current.width !== width || !size) return
    void run(async (signal, current) => {
      const bytes = await exportResizedImage(original, width, signal)
      if (!current()) return
      const saved = await host.storage.blob.savePngBytes!(bytes, { suggestedFilename: 'resized.png', isCurrent: current })
      if (current()) { setStatus(saved.status === 'saved' ? 'image.saved' : ''); if (saved.status === 'saved') setDirty(false) }
    })
  }
  const actions: SurfaceActionDefinition[] = [
    { id: 'choose-file', label: t('image.chooseFile'), shortcut: 'mod+o', disabled: busy, run: () => choose('file') },
    { id: 'read-clipboard', label: t('image.readClipboard'), shortcut: 'mod+v', disabled: busy || !host.clipboard.readImage, run: () => choose('clipboard') },
  ]
  useSurfaceActions(actions)
  return <main
    ref={panel}
    className={`image-crop image-resize${fileDragOver ? ' is-drag-over' : ''}`}
    tabIndex={-1}
    onCompositionStart={ime.onCompositionStart}
    onCompositionEnd={ime.onCompositionEnd}
    onBlur={ime.onBlur}
    onDragOver={(event) => { event.preventDefault(); setFileDragOver(true) }}
    onDragLeave={() => setFileDragOver(false)}
    onDrop={onDropFile}
  >
    <TextInput ref={file} type="file" hidden accept="image/png,image/jpeg,image/webp" onChange={event => {
      const selected = event.currentTarget.files?.[0]; event.currentTarget.value = ''
      if (selected) loadFile(selected)
    }} />
    {replacement && <div role="alert" className="image-crop-replace"><span>{t('resize.replace')}</span><Button onClick={() => choose(replacement, true)}>{t('redact.replaceConfirm')}</Button><Button variant="ghost" onClick={cancelReplacement}>{t('redact.keep')}</Button></div>}
    {original && !ready && !busy && <div className="image-crop-replace"><span>{t('resize.previous')}</span><Button variant="ghost" onClick={() => { readyRef.current = true; setReady(true); setStatus('') }}>{t('redact.keep')}</Button></div>}
    <SurfaceHeaderField><TextInput aria-label={t('resize.width')} placeholder={t('resize.width')} data-plugin-surface-autofocus type="number" min={1} max={original?.width} step={1} value={width} disabled={busy || !ready || !original} aria-invalid={!!original && !size} onChange={event => {
      if (pending.current) return
      invalidate(); setWidth(event.target.value); setDirty(true); setStatus('')
    }} /></SurfaceHeaderField>
    {!original ? (
      <div className="image-crop-viewport">
        <div className="image-drop-card">
          <p className="image-crop-empty">{t('crop.empty')}</p>
          <p className="image-drop-hint">{t('image.dropHint')}</p>
          <div className="image-crop-empty-actions">
            <SurfaceActionButton action={actions[0]} autoFocus />
            <SurfaceActionButton action={actions[1]} />
          </div>
        </div>
      </div>
    ) : (
      <>
        {presets.length > 0 && (
          <div className="image-resize-presets" role="group" aria-label={t('resize.presets')}>
            {presets.map((preset) => (
              <button
                key={preset.value}
                type="button"
                className={`image-resize-preset${String(preset.value) === width ? ' is-active' : ''}`}
                disabled={busy || !ready}
                onClick={() => {
                  invalidate()
                  setWidth(String(preset.value))
                  setDirty(preset.value !== original.width)
                  setStatus('')
                }}
              >
                {preset.label}
              </button>
            ))}
          </div>
        )}
        <RowList label={t('resize.title')} selectedId="result" onSelect={() => {}} onActivate={() => primary.current?.click()}
          items={[{ id: 'result', title: size ? `${original.width} × ${original.height} → ${size.width} × ${size.height}` : t('resize.invalid'), description: t('image.copyImage'), disabled: busy || !size || !ready, icon: <canvas ref={canvas} className="image-resize-thumbnail" aria-label={t('resize.preview')} /> }]} />
      </>
    )}
    <SurfaceError>{status && status !== 'image.busy' && status !== 'image.saved' ? t(status) : original && !size ? t('resize.invalid') : null}</SurfaceError>
    <SurfaceStatus>{status === 'image.busy' || status === 'image.saved' ? t(status) : ''}</SurfaceStatus>
    <ActionBar>
      {host.OutputActions && <host.OutputActions primaryRef={primary} disabled={busy || !ready || !size}
        copy={async () => { await copyPng(host, await exportResizedImage(original!, width, new AbortController().signal)); setDirty(false) }}
        more={[{ id: 'file', label: t('image.chooseFile'), run: () => actions[0].run('click') }, { id: 'clipboard', label: t('image.readClipboard'), run: () => actions[1].run('click') }, { id: 'save', label: t('image.save'), run: save }]} />}
    </ActionBar>
  </main>
}
