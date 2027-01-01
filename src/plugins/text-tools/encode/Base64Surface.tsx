import { useCallback, useEffect, useRef, useState } from 'react'
import { getPluginHostSdk, type PluginSurfaceProps } from '@hiven/plugin'
import { ActionBar, CommandInput, EmptyState, SurfaceActionButton, SurfaceError, SurfaceHeaderActions, SurfaceHeaderField, SurfaceStatus, ValueChip, type SurfaceActionDefinition } from '@hiven/plugin-ui'
import { base64Decode, base64Encode } from './core'
import { parseImageBase64 } from './imageBase64'
import '../style.css'

const MAX_DISPLAY_CHARS = 8192

type ImageMeta = { mime: string; width: number; height: number; bytes: number }
type Result = { text: string; preview?: string; png?: Uint8Array; mode?: 'encode' | 'decode'; imageMeta?: ImageMeta }
type Source = { text: string; image?: Uint8Array; material?: boolean }

function hasControlGarbage(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f || code === 0xfffd) {
      return true
    }
  }
  return false
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}

export function Base64Surface({ host, t, initialText }: PluginSurfaceProps) {
  const [clipboard] = useState(() => host.clipboard)
  const [source, setSource] = useState<Source>({ text: initialText ?? '', material: Boolean(initialText) })
  const [direction, setDirection] = useState('auto')
  const [outcome, setOutcome] = useState<{ source: Source; direction: string; result: Result | null; error: string } | null>(null)
  const [actionError, setActionError] = useState('')
  const [copying, setCopying] = useState(false)
  const read = useRef<AbortController | null>(null)
  const work = useRef<AbortController | null>(null)
  const { deliveryFeedbackOwner, subscribeLeaveIntent } = host
  const invalidate = useCallback(() => { read.current?.abort(); work.current?.abort() }, [])
  const currentOutcome = outcome && outcome.source === source && outcome.direction === direction ? outcome : null
  const result = currentOutcome?.result ?? null
  const error = actionError || (currentOutcome?.error ?? '')
  useEffect(() => {
    const stop = deliveryFeedbackOwner?.subscribeInvalidation(invalidate)
    const leave = subscribeLeaveIntent?.(invalidate)
    return () => { invalidate(); stop?.(); leave?.() }
  }, [deliveryFeedbackOwner, subscribeLeaveIntent, invalidate])
  const readImage = async () => {
    invalidate()
    setActionError('')
    const abort = new AbortController(); read.current = abort
    try {
      const image = await clipboard.readImage?.({ signal: abort.signal })
      if (image && !abort.signal.aborted) setSource({ text: '', image: image.bytes })
    } catch { if (!abort.signal.aborted) setActionError(t('base64.readFailed')) }
  }
  useEffect(() => {
    const abort = new AbortController(); work.current = abort
    void (async () => {
      if (!source.text && !source.image) return
      try {
        let image: ReturnType<typeof parseImageBase64> | undefined
        const { decodeRaster, imageDataUri, inspectRaster } = getPluginHostSdk().kits.raster
        if (source.image) image = { bytes: source.image, info: inspectRaster(source.image) }
        else if (direction === 'auto') {
          try { image = parseImageBase64(source.text) }
          catch (err) { if (/^data:image\//i.test(source.text.trim())) throw err }
        }
        if (image) {
          const decoded = await decodeRaster(image.bytes, image.info, abort.signal)
          if (!abort.signal.aborted) {
            setOutcome({
              source,
              direction,
              result: {
                text: imageDataUri(image.bytes, image.info.mime),
                ...decoded,
                imageMeta: {
                  mime: image.info.mime.replace(/^image\//i, '').toUpperCase(),
                  width: image.info.width,
                  height: image.info.height,
                  bytes: image.bytes.byteLength,
                },
              },
              error: '',
            })
          }
        } else {
          let text: string
          let mode: 'encode' | 'decode'
          if (direction === 'encode') { text = base64Encode(source.text); mode = 'encode' }
          else if (direction === 'decode') { text = base64Decode(source.text); mode = 'decode' }
          else {
            try {
              const decoded = base64Decode(source.text)
              if (!decoded || hasControlGarbage(decoded)) throw new Error('binary')
              text = decoded
              mode = 'decode'
            } catch {
              text = base64Encode(source.text)
              mode = 'encode'
            }
          }
          if (!abort.signal.aborted) setOutcome({ source, direction, result: { text, mode }, error: '' })
        }
      } catch { if (!abort.signal.aborted) setOutcome({ source, direction, result: null, error: t('base64.invalid') }) }
    })()
    return () => abort.abort()
  }, [source, direction, t])
  const copyImage = async () => {
    const signal = work.current?.signal
    if (!result?.png || !signal || signal.aborted || copying || host.deliveryFeedbackOwner?.isCurrent() === false) return
    setCopying(true)
    setActionError('')
    try {
      if (signal.aborted || host.deliveryFeedbackOwner?.isCurrent() === false) return
      await host.clipboard.writeImageBytes!(result.png, { signal })
      if (!signal.aborted) host.showMessage(t('base64.copied'), 'success')
    } catch { if (!signal.aborted) setActionError(t('base64.copyFailed')) }
    finally { setCopying(false) }
  }
  const actions: SurfaceActionDefinition[] = [
    { id: 'read-image', label: t('base64.readImage'), disabled: !clipboard.readImage, run: readImage },
    { id: 'copy-image', label: t('base64.copyImage'), disabled: !result?.png || copying, run: copyImage },
  ]
  const isTruncated = Boolean(result && result.text.length > MAX_DISPLAY_CHARS)
  const displayedText = result ? (isTruncated ? `${result.text.slice(0, MAX_DISPLAY_CHARS)}…` : result.text) : ''
  return <section className="base64-surface command-result-surface">
    <SurfaceHeaderField><CommandInput value={source.text} initialMaterial={source.material} placeholder={t('base64.input')}
      onChange={text => { invalidate(); setActionError(''); setOutcome(null); setSource({ text }) }} /></SurfaceHeaderField>
    <SurfaceHeaderActions><ValueChip hideLabel label={t('base64.direction')} value={direction}
      options={['auto', 'encode', 'decode'].map(value => ({ value, label: t(`base64.${value}`) }))}
      onPreview={value => { if (value !== direction) { invalidate(); setActionError(''); setDirection(String(value)) } }}
      onChange={value => { if (value !== direction) { invalidate(); setActionError(''); setDirection(String(value)) } }} /></SurfaceHeaderActions>
    <SurfaceError>{error}</SurfaceError>
    <div data-command-content className="base64-command-result">
      {result?.preview && (
        <div className="base64-preview-stage">
          <img className="base64-preview" src={result.preview} alt={t('base64.preview')} />
          {result.imageMeta && (
            <span className="base64-preview-meta">
              {result.imageMeta.mime} · {result.imageMeta.width}×{result.imageMeta.height} · {formatByteSize(result.imageMeta.bytes)}
            </span>
          )}
        </div>
      )}
      {result ? (
        <>
          <div className="base64-output-card">
            <pre aria-label={t('base64.output')} data-testid="base64-result" tabIndex={0}>{displayedText}</pre>
          </div>
          {isTruncated && (
            <p className="base64-truncated-note">
              {t('base64.truncated', { shown: MAX_DISPLAY_CHARS.toLocaleString(), total: result.text.length.toLocaleString() })}
            </p>
          )}
        </>
      ) : !error && <EmptyState title={t('base64.empty')} hint={t('base64.emptyHint')} />}
    </div>
    <SurfaceStatus>{result && `${result.mode && direction === 'auto' ? `${t(`base64.${result.mode}`)} · ` : ''}${t('base64.characters', { count: result.text.length })}`}</SurfaceStatus>
    <ActionBar>
      {!result && <SurfaceActionButton action={actions[0]} />}
      {result?.png && <SurfaceActionButton action={actions[1]} />}
      {host.OutputActions && (
        <host.OutputActions
          text={result?.text ?? ''}
          more={result && clipboard.readImage ? [{ id: 'read-image', label: t('base64.readImage'), run: readImage }] : undefined}
        />
      )}
    </ActionBar>
  </section>
}
