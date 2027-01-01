import { useCallback, useEffect, useRef } from 'react'
import type { Locale } from '../../i18n'
import { t } from '../../i18n'
import type { PluginPermission } from '../../workspace/pluginTypes'
import type { LauncherItem } from '../../workspace/launcher/types'
import { useLauncherEscapeInterceptor } from './launcherEscapeInterceptor'
import { PluginSurfacePermissionGate } from '../pluginSurface/PluginSurfaceRenderer'
import { LauncherHintKey } from './LauncherFooterHints'

export type GlobalLauncherPermissionFrameState = {
  item: LauncherItem
  permissions: PluginPermission[]
}

export function GlobalLauncherPermissionFrame({
  frame,
  locale,
  onBack,
  onGrant,
}: {
  frame: GlobalLauncherPermissionFrameState
  locale: Locale
  onBack: () => void
  onGrant: () => void
}) {
  const bodyRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const id = requestAnimationFrame(() => {
      const primary = bodyRef.current?.querySelector<HTMLButtonElement>('[data-permission-allow], button.scripts-btn-primary')
      if (primary) primary.focus()
      else bodyRef.current?.focus()
    })
    return () => cancelAnimationFrame(id)
  }, [frame])

  const escapeHandler = useCallback((event: KeyboardEvent): boolean => {
    if (event.key !== 'Escape' || event.repeat) return false
    event.preventDefault()
    event.stopPropagation()
    onBack()
    return true
  }, [onBack])
  useLauncherEscapeInterceptor(escapeHandler)

  const handleKeyDown = useCallback((event: React.KeyboardEvent) => {
    if (event.repeat || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.target instanceof Element && event.target.closest('button')) return
    if (event.key === 'Enter') {
      event.preventDefault()
      onGrant()
    }
  }, [onGrant])

  return (
    <>
      <div ref={bodyRef} className="global-launcher-body" style={{ minHeight: 260, maxHeight: 460, overflowY: 'auto', flex: '0 1 auto' }} onKeyDown={handleKeyDown} tabIndex={-1}>
        <PluginSurfacePermissionGate
          permissions={frame.permissions}
          pluginTitle={frame.item.display.title}
          pluginIcon={frame.item.display.icon}
          locale={locale}
          onBack={onBack}
          onGrant={onGrant}
        />
      </div>
      <div className="global-launcher-footer l-foot hiven-footer-actions">
        <button type="button" className="launcher-footer-back-btn" data-no-drag onMouseDown={(event) => event.preventDefault()} onClick={onBack}>
          <LauncherHintKey keys="esc" label={t(locale, 'palette.pluginPermissionBack')} />
        </button>
        <button type="button" className="l-foot-primary" data-no-drag onMouseDown={(event) => event.preventDefault()} onClick={onGrant}>
          <LauncherHintKey keys="↵" label={t(locale, 'palette.pluginPermissionAllow')} />
        </button>
      </div>
    </>
  )
}
