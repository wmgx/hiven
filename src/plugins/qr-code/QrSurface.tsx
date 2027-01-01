import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react'
import type { PluginSurfaceProps } from '@hiven/plugin'
import { Button, TextArea, TextInput, ValueChip, SurfaceHeaderActions, SurfaceError, SurfaceStatus, ActionBar, ShortcutKey, useSurfaceActions, type SurfaceActionDefinition } from '@hiven/plugin-ui'
import { saveQrImage } from './saveQrImage'
import { createQrPasteHandlers } from './qrPaste'
import { createQrScanSession, EMPTY_QR_SCAN } from './qrScanSession'
import './style.css'
import {
  DEFAULT_QR_ERROR_LEVEL,
  DEFAULT_QR_SIZE,
  QR_ERROR_LEVELS,
  QR_SIZES,
  copyPngBlobToClipboard,
  dataUrlToBytes,
  dataUrlToPngBlob,
  generateQrDataUrl,
  isImageDataUrl,
  normalizeQrErrorCorrection,
  normalizeQrSize,
  QR_TOO_LONG,
  decodeErrorKey,
  type QrErrorCorrection,
} from './qrCore'

const MAX_AUTO_PASTE_CHARS = 500
const utf8Encoder = new TextEncoder()

type Mode = 'generate' | 'scan'

function initialMode(surfaceId: string, initialText?: string): Mode {
  if (surfaceId === 'scan') return 'scan'
  if (initialText && isImageDataUrl(initialText)) return 'scan'
  return 'generate'
}

export function QrSurface(props: PluginSurfaceProps) {
  const { host, t, initialText, surfaceId } = props
  const startMode = initialMode(surfaceId, initialText)
  const initialIsImage = Boolean(initialText && isImageDataUrl(initialText))
  const edited = useRef(false)
  const [mode] = useState<Mode>(startMode)
  const [text, setText] = useState(() => (startMode === 'generate' && !initialIsImage ? (initialText ?? '') : ''))
  const [ecc, setEcc] = useState<QrErrorCorrection>(DEFAULT_QR_ERROR_LEVEL)
  const [size, setSize] = useState(DEFAULT_QR_SIZE)
  const [generated, setGenerated] = useState<{ payload: string; dataUrl: string; error: string }>({ payload: '', dataUrl: '', error: '' })
  const [scan, setScan] = useState(EMPTY_QR_SCAN)
  const [dragOver, setDragOver] = useState(false)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const mountedRef = useRef(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const scanRef = useRef<ReturnType<typeof createQrScanSession> | null>(null)
  const hostRef = useRef(host)
  const pasteHandlersRef = useRef<ReturnType<typeof createQrPasteHandlers> | null>(null)
  useLayoutEffect(() => {
    hostRef.current = host
  }, [host])
  const trimmedPayload = text.trim()
  const payloadBytes = useMemo(() => (trimmedPayload ? utf8Encoder.encode(trimmedPayload).byteLength : 0), [trimmedPayload])
  const dataUrl = trimmedPayload && generated.payload === trimmedPayload ? generated.dataUrl : ''
  const genError = trimmedPayload && generated.payload === trimmedPayload ? generated.error : ''
  const scanPreview = scan.previewUrl
  const scanResult = scan.result?.ok ? scan.result.text : ''
  const scanError = scan.clipboardError ? t('error.clipboardRead') : scan.result?.ok === false ? t(decodeErrorKey(scan.result.code)) : ''

  useEffect(() => {
    mountedRef.current = true
    const session = createQrScanSession(setScan)
    scanRef.current = session
    return () => {
      mountedRef.current = false
      session.dispose()
      scanRef.current = null
    }
  }, [])

  const { subscribeLeaveIntent, clipboard } = host
  useEffect(() => subscribeLeaveIntent?.(() => scanRef.current?.reset()), [subscribeLeaveIntent])

  useEffect(() => {
    if (!trimmedPayload) return
    let cancelled = false
    void generateQrDataUrl(trimmedPayload, { errorCorrection: ecc, size })
      .then((url) => {
        if (cancelled) return
        setGenerated({ payload: trimmedPayload, dataUrl: url, error: '' })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        setGenerated({
          payload: trimmedPayload,
          dataUrl: '',
          error: t(error instanceof Error && error.message === QR_TOO_LONG ? 'error.tooLong' : 'error.generate'),
        })
      })
    return () => {
      cancelled = true
    }
  }, [ecc, size, t, trimmedPayload])

  const initialMountRef = useRef({ mode, initialText, initialIsImage, clipboard })
  useEffect(() => {
    let live = true
    const init = initialMountRef.current
    if (init.mode === 'generate' && !init.initialText) {
      void init.clipboard.readText().then((value) => {
        const trimmed = value.trim()
        if (live && !edited.current && trimmed && trimmed.length <= MAX_AUTO_PASTE_CHARS) setText(value)
      }).catch(() => {})
    }
    if (init.mode === 'scan' && !init.initialIsImage) {
      void init.clipboard.readImage?.().then(image => {
        if (live) void scanRef.current?.blob(new Blob([Uint8Array.from(image.bytes)], { type: image.contentType || 'image/png' }))
      }).catch(() => {})
    }
    return () => { live = false }
  }, [])

  const decodeBlob = useCallback((blob: Blob) => scanRef.current?.blob(blob), [])

  const triggerPasteShortcut = useCallback(() => {
    pasteHandlersRef.current?.shortcut()
  }, [])

  const pasteAction: SurfaceActionDefinition = {
    id: 'scan-clipboard-image', label: t('scan.drop'), shortcut: 'mod+v',
    shortcutDisabled: mode !== 'scan' || !host.clipboard.readImage,
    run: triggerPasteShortcut,
  }
  useSurfaceActions(mode === 'scan' ? [pasteAction] : [])

  useEffect(() => {
    if (mode === 'scan' && initialIsImage && initialText) void scanRef.current?.dataUrl(initialText)
    return () => scanRef.current?.reset()
  }, [initialIsImage, initialText, mode])

  useEffect(() => {
    if (mode !== 'scan') return
    const handlers = createQrPasteHandlers({
      nativeAvailable: () => typeof hostRef.current.clipboard.readImage === 'function',
      native: () => { void scanRef.current?.clipboard(() => hostRef.current.clipboard) },
      blob: (blob) => { void decodeBlob(blob) },
      dataUrl: (value) => { void scanRef.current?.dataUrl(value) },
      unreadable: () => scanRef.current?.unreadableClipboard(),
    })
    pasteHandlersRef.current = handlers
    window.addEventListener('keyup', handlers.keyup)
    window.addEventListener('paste', handlers.paste)
    window.addEventListener('compositionstart', handlers.compositionstart)
    window.addEventListener('compositionend', handlers.compositionend)
    window.addEventListener('blur', handlers.blur)
    return () => {
      pasteHandlersRef.current = null
      window.removeEventListener('keyup', handlers.keyup)
      window.removeEventListener('paste', handlers.paste)
      window.removeEventListener('compositionstart', handlers.compositionstart)
      window.removeEventListener('compositionend', handlers.compositionend)
      window.removeEventListener('blur', handlers.blur)
    }
  }, [mode, decodeBlob])

  const onDrop = useCallback((event: DragEvent<HTMLElement>) => {
    event.preventDefault()
    setDragOver(false)
    const file = event.dataTransfer.files[0]
    if (file) void decodeBlob(file)
  }, [decodeBlob])

  // Throws on failure; OutputActions reports the result and completes the surface.
  const writeImage = useCallback(async () => {
    if (!dataUrl) throw new Error('empty')
    const bytes = dataUrlToBytes(dataUrl)
    try {
      if (host.clipboard.writeImageBytes) {
        await host.clipboard.writeImageBytes(bytes)
        return
      }
      const ref = await host.storage.blob.put({ bytes, contentType: 'image/png', extension: 'png' })
      try {
        await host.clipboard.writeImage(ref.blobId)
      } finally {
        try { await host.storage.blob.delete(ref.blobId) } catch { /* Delivery result takes priority. */ }
      }
    } catch {
      // Browser / webview fallback when native clipboard image API is unavailable.
      await copyPngBlobToClipboard(dataUrlToPngBlob(dataUrl))
    }
  }, [dataUrl, host])

  const saveImage = useCallback(async () => {
    if (!dataUrl || savingRef.current) return
    savingRef.current = true
    setSaving(true)
    try {
      const saved = await saveQrImage(host.storage, dataUrl)
      if (mountedRef.current && saved?.status === 'saved') {
        host.showMessage(t('toast.saved'), 'success')
      }
    } catch (error) {
      if (mountedRef.current) {
        host.showMessage(t(error instanceof Error && error.name === 'NotSupportedError' ? 'toast.saveUnavailable' : 'toast.saveFailed'), 'error')
      }
    } finally {
      savingRef.current = false
      if (mountedRef.current) setSaving(false)
    }
  }, [dataUrl, host, t])

  return (
    <section className={`qr-surface ${mode === 'scan' ? 'qr-surface--scan' : ''}`} data-command-content={mode === 'scan' ? '' : undefined} aria-label={t('surface.title')}>
      {mode === 'generate' && <SurfaceHeaderActions>
        <ValueChip label={t('param.ecc')} value={ecc} options={QR_ERROR_LEVELS.map(value => ({ value, label: t(`ecc.${value}`) }))} onChange={value => setEcc(normalizeQrErrorCorrection(String(value)))} onPreview={value => setEcc(normalizeQrErrorCorrection(String(value)))} />
        <ValueChip label={t('param.size')} value={String(size)} options={QR_SIZES.map(value => ({ value: String(value), label: t(`param.size.option.${value}`) }))} onChange={value => setSize(normalizeQrSize(String(value)))} onPreview={value => setSize(normalizeQrSize(String(value)))} />
      </SurfaceHeaderActions>}
      <SurfaceError>{mode === 'generate' ? genError : scanError}</SurfaceError>
      <SurfaceStatus>
        {scan.busy
          ? t('scan.working')
          : saving
            ? t('action.saving')
            : mode === 'generate' && payloadBytes > 0
              ? t('generate.bytes', { count: payloadBytes })
              : ''}
      </SurfaceStatus>
      <ActionBar>
        {mode === 'generate' && dataUrl && (
          <Button type="button" variant="ghost" disabled={saving} onClick={() => void saveImage()}>
            {t(saving ? 'action.saving' : 'action.saveImage')}
          </Button>
        )}
        {host.OutputActions && (mode === 'generate'
          ? <host.OutputActions copy={writeImage} disabled={!dataUrl} more={[
            { id: 'copy-data-url', label: t('action.copyDataUrl'), run: async () => {
              await host.clipboard.writeText(dataUrl)
              if (mountedRef.current) host.showMessage(t('toast.copied'), 'success')
            } },
            { id: 'save-image', label: t(saving ? 'action.saving' : 'action.saveImage'), run: saveImage },
          ]} />
          : <host.OutputActions text={scan.busy ? '' : scanResult} />)}
      </ActionBar>

      {mode === 'generate' ? (
        <div className="qr-surface__body">
          <div className="qr-surface__pane">
            <TextArea
              variant="editor"
              className="qr-surface__input"
              data-plugin-surface-autofocus
              aria-label={t('generate.placeholder')}
              value={text}
              spellCheck={false}
              placeholder={t('generate.placeholder')}
              onChange={(event) => { edited.current = true; setText(event.target.value) }}
            />
          </div>
          <div className="qr-surface__pane qr-surface__pane--preview">
            <div className="qr-surface__preview">
              {dataUrl ? (
                <img src={dataUrl} alt={t('surface.title')} draggable={false} />
              ) : (
                <div className={genError ? 'qr-surface__error' : 'qr-surface__placeholder'}>
                  {!genError && t('generate.empty')}
                </div>
              )}
            </div>
            {dataUrl && (
              <div className="qr-surface__caption">
                {t('generate.caption', { size, ecc })}
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="qr-surface__body">
          <div className="qr-surface__pane">
            <TextInput
              ref={fileRef}
              className="qr-surface__file"
              type="file"
              accept="image/*"
              onChange={(event) => {
                const file = event.target.files?.[0]
                if (file) void decodeBlob(file)
                event.target.value = ''
              }}
            />
            <div
              className={`qr-surface__drop${dragOver ? ' is-active' : ''}`}
              onDragOver={(event) => {
                event.preventDefault()
                setDragOver(true)
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={onDrop}
              onClick={() => fileRef.current?.click()}
            >
              {scanPreview ? <img src={scanPreview} alt={t('mode.scan')} /> : null}
              <div className="qr-surface__drop-title">{t('scan.drop')} · <ShortcutKey shortcut={pasteAction.shortcut} /></div>
              <Button
                type="button"
                variant="secondary"
                onClick={(event) => {
                  event.stopPropagation()
                  fileRef.current?.click()
                }}
              >
                {t('action.chooseImage')}
              </Button>
            </div>
          </div>
          <div className="qr-surface__pane qr-surface__pane--preview">
            <div className="qr-surface__result-head">{t('scan.result')}</div>
            <pre className="qr-surface__result">{scanResult}</pre>
            {!scanResult && !scan.busy && (
              <div className="qr-surface__placeholder">{t('scan.emptyResult')}</div>
            )}
          </div>
        </div>
      )}
    </section>
  )
}
