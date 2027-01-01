import { useEffect, useRef } from 'react'
import type { PluginSurfaceProps } from '@hiven/plugin'
import { ImageCropPanel } from './ImageCropPanel'
import { ImageRedactionPanel } from './ImageRedactionPanel'
import { ImageResizePanel } from './ImageResizePanel'
import { ImageSavePanel } from './ImageSavePanel'
import './style.css'

const TITLES: Record<string, string> = {
  'image-resize': 'resize.title',
  'image-crop': 'crop.title',
  'image-redact': 'redact.title',
  'image-save': 'image.saveRouteTitle',
}

export function ImageToolsSurface(props: PluginSurfaceProps) {
  const { host, t, surfaceId } = props
  const invalidation = useRef<(() => void) | null>(null)
  const { subscribeLeaveIntent, setUnsavedChanges } = host
  const onDirtyChange = (dirty: boolean) => { setUnsavedChanges?.(dirty) }
  useEffect(() => subscribeLeaveIntent?.(() => invalidation.current?.()), [subscribeLeaveIntent])
  useEffect(() => () => { setUnsavedChanges?.(false) }, [setUnsavedChanges])
  const panelProps = { ...props, onDirtyChange, invalidateRef: invalidation }
  return (
    <section className="image-tools-surface" aria-label={t(TITLES[surfaceId] ?? 'surface.title')}>
      {surfaceId === 'image-crop' ? <ImageCropPanel {...panelProps} />
        : surfaceId === 'image-redact' ? <ImageRedactionPanel {...panelProps} />
        : surfaceId === 'image-save' ? <ImageSavePanel {...props} invalidateRef={invalidation} />
        : <ImageResizePanel {...panelProps} />}
    </section>
  )
}
