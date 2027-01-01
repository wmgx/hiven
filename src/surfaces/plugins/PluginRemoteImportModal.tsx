import { AlertTriangle, Globe, Loader2, X } from 'lucide-react'
import { HostModal } from '../../components/ui/dialog'
import { t, type Locale } from '../../i18n'
import { TextInput } from '../../ui/controls'
import { useImeKeyboard } from '../../ui/useImeKeyboard'

export function PluginRemoteImportModal({
  open,
  busy,
  url,
  error,
  locale,
  onUrlChange,
  onClose,
  onConfirm,
}: {
  open: boolean
  busy: boolean
  url: string
  error?: string
  locale: Locale
  onUrlChange: (next: string) => void
  onClose: () => void
  onConfirm: () => void
}) {
  const ime = useImeKeyboard()

  return (
    <HostModal
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !busy) onClose()
      }}
      ariaLabelledBy="plugins-remote-import-title"
      initialFocus={() => document.querySelector<HTMLElement>('[data-remote-import-url]')}
      className="w-[min(480px,calc(100vw-40px))] anim-dropdown"
    >
      <div
        className="flex items-center justify-between px-5 py-3.5"
        style={{ borderBottom: 'var(--hairline) solid var(--border-subtle)' }}
      >
        <div
          id="plugins-remote-import-title"
          className="flex items-center gap-2 text-sm font-semibold"
          style={{ color: 'var(--foreground)' }}
        >
          <Globe size={16} style={{ color: 'var(--primary)' }} />
          {t(locale, 'scripts.remoteImportDirectoryTitle')}
        </div>
        <button
          type="button"
          className="flex h-7 w-7 items-center justify-center rounded-md disabled:opacity-40"
          style={{ color: 'var(--faint-foreground)', background: 'transparent' }}
          disabled={busy}
          onClick={() => {
            if (!busy) onClose()
          }}
          aria-label={t(locale, 'scripts.settingsClose')}
        >
          <X size={16} />
        </button>
      </div>
      <div className="px-5 py-4">
        <div className="mb-4 text-xs leading-relaxed" style={{ color: 'var(--muted-foreground)' }}>
          {t(locale, 'scripts.remoteImportDirectoryDesc')}
        </div>
        <div className="flex gap-2">
          <TextInput
            data-remote-import-url
            style={{ fontFamily: 'var(--font-mono)' }}
            value={url}
            onChange={(event) => onUrlChange(event.target.value)}
            onKeyDown={(event) => {
              if (ime.shouldIgnoreKeyDown(event)) return
              if (event.key === 'Enter' && !busy) onConfirm()
            }}
            onCompositionStart={ime.onCompositionStart}
            onCompositionEnd={ime.onCompositionEnd}
            onBlur={ime.onBlur}
            placeholder={t(locale, 'scripts.remoteImportPlaceholder')}
            disabled={busy}
          />
          <button
            onClick={onConfirm}
            disabled={busy || !url.trim()}
            className="scripts-btn scripts-btn-primary"
          >
            {busy ? <Loader2 size={12} className="animate-spin" /> : t(locale, 'scripts.confirm')}
          </button>
        </div>
        {error && (
          <div className="plugins-error-banner">
            <AlertTriangle size={12} />
            {error}
          </div>
        )}
      </div>
    </HostModal>
  )
}
