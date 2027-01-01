import { Component, useEffect, type ErrorInfo, type ReactNode } from 'react'
import { AlertTriangle, ShieldCheck } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { PluginIcon } from '../../ui/PluginIcon'
import { t, type Locale } from '../../i18n'
import { describePluginPermission } from '../../workspace/pluginPermissions'
import type { PluginPermission } from '../../workspace/pluginTypes'
import type { IconRef } from '../../workspace/launcher/types'

export function PluginSurfaceCommitted({ onCommit }: { onCommit: () => void }) {
  useEffect(onCommit, [onCommit])
  return null
}

export function PluginSurfacePermissionGate({
  permissions,
  pluginTitle,
  pluginIcon,
  locale,
  onBack,
  onGrant,
}: {
  permissions: PluginPermission[]
  pluginTitle?: string
  pluginIcon?: IconRef
  locale: Locale
  onBack: () => void
  onGrant: () => void
}) {
  return (
    <div className="min-h-full flex flex-col items-center justify-center gap-3.5 p-6 text-center text-muted-foreground">
      {pluginTitle && (
        <div className="inline-flex items-center gap-2 rounded-lg border border-border bg-subtle px-2.5 py-1 text-xs font-medium text-foreground">
          <PluginIcon icon={typeof pluginIcon === 'string' ? pluginIcon : undefined} title={pluginTitle} small />
          <span>{pluginTitle}</span>
        </div>
      )}
      <div className="flex flex-col gap-1">
        <div className="text-[length:var(--text-md)] font-semibold text-foreground">{t(locale, 'palette.pluginPermissionTitle')}</div>
        <div className="max-w-[440px] text-[length:var(--text-xs)] text-muted-foreground">
          {t(locale, 'palette.pluginPermissionDescription')}
        </div>
      </div>
      <ul className="w-full max-w-[440px] rounded-lg border border-border bg-subtle divide-y divide-border text-left text-[length:var(--text-xs)] text-foreground">
        {permissions.map((permission) => (
          <li key={permission} className="flex items-center gap-2.5 px-3 py-2">
            <ShieldCheck size={14} className="shrink-0 text-primary" aria-hidden />
            <span>{describePluginPermission(permission, locale)}</span>
          </li>
        ))}
      </ul>
      <div className="flex gap-2 pt-1">
        <Button type="button" variant="outline" size="sm" onClick={onBack}>
          {t(locale, 'palette.pluginPermissionBack')}
        </Button>
        <Button type="button" variant="default" size="sm" data-permission-allow onClick={onGrant}>
          {t(locale, 'palette.pluginPermissionAllow')}
        </Button>
      </div>
    </div>
  )
}

export function PluginSurfaceMessage({
  title,
  message,
  variant,
  onBack,
  backLabel,
}: {
  title: string
  message?: string
  variant?: 'loading' | 'error'
  onBack?: () => void
  backLabel?: string
}) {
  return (
    <div className="plugin-surface-window-message">
      {variant === 'error' ? (
        <AlertTriangle size={18} style={{ color: 'var(--destructive-text)', flexShrink: 0 }} />
      ) : (
        <div className="plugin-surface-window-message__indicator" />
      )}
      <div>{title}</div>
      {message && <small>{message}</small>}
      {onBack && <Button type="button" variant="outline" size="sm" onClick={onBack}>{backLabel}</Button>}
    </div>
  )
}

type SurfaceErrorBoundaryProps = {
  pluginId: string
  locale: Locale
  onBack: () => void
  onError: () => void
  children: ReactNode
}

type SurfaceErrorBoundaryState = {
  hasError: boolean
  error?: string
}

export class PluginSurfaceErrorBoundary extends Component<SurfaceErrorBoundaryProps, SurfaceErrorBoundaryState> {
  state: SurfaceErrorBoundaryState = { hasError: false }

  static getDerivedStateFromError(error: Error): SurfaceErrorBoundaryState {
    return { hasError: true, error: error.message }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`[hiven] Plugin surface crashed (${this.props.pluginId}):`, error, info)
    this.props.onError()
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="plugin-surface-window-message">
          <div>{t(this.props.locale, 'palette.surfaceCrashed')}</div>
          <Button type="button" variant="outline" size="sm" onClick={this.props.onBack}>{t(this.props.locale, 'palette.back')}</Button>
        </div>
      )
    }
    return this.props.children
  }
}
