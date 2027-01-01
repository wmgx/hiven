import { WindowFeedback } from '../../ui/WindowFeedback'
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { t, type Locale } from '../../i18n'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { LauncherHintKey, LauncherHintText } from './LauncherFooterHints'
import { usePasteAvailability } from '../usePasteAvailability'
import { pasteAvailabilityMessageKey } from '../../workspace/pasteAvailability'

export type LauncherCommandMenuAction = { id: string; label: string; run: () => void | Promise<void> }

/**
 * Command footer: "esc 换个操作 … ⇧↵ 粘贴到 X · [↵ 主动作] · ⌘K 更多".
 * ↵ / ⇧↵ are handled by the frame; ⌘K is owned here while the footer is mounted.
 */
export function LauncherCommandFooter({
  locale,
  busy,
  primaryLabel,
  primaryDisabled,
  primaryOnly,
  onPrimary,
  pasteApp,
  onPaste,
  menu,
  onBack,
  hints,
  status,
}: {
  locale: Locale
  busy: boolean
  primaryLabel?: string
  primaryDisabled?: boolean
  primaryOnly?: boolean
  onPrimary?: () => void
  /** Target app name for ⇧↵; falls back to a generic label. */
  pasteApp?: string
  /** Present when ⇧↵ can paste the result into the previous app. */
  onPaste?: () => void
  menu: LauncherCommandMenuAction[]
  onBack: () => void
  /** Extra key hints, such as ⌘E for the Block editor. */
  hints?: ReactNode
  status?: { text: string; running?: boolean }
}) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [inResultEditor, setInResultEditor] = useState(false)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const sync = (target?: EventTarget | null) => {
      const el = target instanceof Element ? target : document.activeElement
      setInResultEditor(Boolean(el?.closest('.launcher-result-editor, .launcher-block-editor')))
    }
    sync(document.activeElement)
    const onFocusIn = (event: FocusEvent) => sync(event.target)
    const onFocusOut = (event: FocusEvent) => {
      sync(event.relatedTarget)
      requestAnimationFrame(() => sync(document.activeElement))
    }
    window.addEventListener('focusin', onFocusIn)
    window.addEventListener('focusout', onFocusOut)
    return () => {
      window.removeEventListener('focusin', onFocusIn)
      window.removeEventListener('focusout', onFocusOut)
    }
  }, [])
  const setMenuOpenWithFocus = (next: boolean | ((open: boolean) => boolean)) => {
    setMenuOpen((prev) => {
      const resolved = typeof next === 'function' ? next(prev) : next
      if (resolved && !prev) {
        previousFocusRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
      } else if (!resolved && prev) {
        const target = previousFocusRef.current
        previousFocusRef.current = null
        if (target?.isConnected) {
          requestAnimationFrame(() => {
            if (target.isConnected && !document.querySelector('[role="menu"][data-open], [role="dialog"][data-open]')) {
              target.focus({ preventScroll: true })
            }
          })
        }
      }
      return resolved
    })
  }
  // Paste falls back to copying when it cannot reach the app; say why up front.
  const pasteBlockedKey = pasteAvailabilityMessageKey(usePasteAvailability(Boolean(onPaste)))
  const hasMenu = useRef(false)
  useLayoutEffect(() => {
    hasMenu.current = menu.length > 0 && !busy
  }, [menu.length, busy])
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.repeat || event.isComposing || event.keyCode === 229 || !(event.metaKey || event.ctrlKey) || event.altKey || event.shiftKey) return
      if (event.key.toLowerCase() !== 'k' || !hasMenu.current) return
      if (document.querySelector('.hiven-value-menu')) return
      event.preventDefault()
      event.stopPropagation()
      setMenuOpenWithFocus((open) => !open)
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])

  return (
    <div className="global-launcher-footer l-foot launcher-command-footer hiven-footer-actions">
      <WindowFeedback mode="status" />
      {!primaryOnly && <button type="button" className="launcher-footer-back-btn" data-no-drag
        onMouseDown={(event) => event.preventDefault()} onClick={onBack}>
        <LauncherHintKey keys="esc" label={t(locale, 'palette.changeAction')} />
      </button>}
      {!primaryOnly && hints}
      <span className={`launcher-command-footer-spacer ${status?.running ? 'anim-running-pulse' : ''}`} role={status ? 'status' : undefined} title={status?.text}>{status?.text}</span>
      {onPaste && pasteBlockedKey && (
        pasteBlockedKey === 'workspace.paste.permissionRequired' ? (
          <button
            type="button"
            className="launcher-footer-back-btn"
            data-no-drag
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              void import('@tauri-apps/api/core')
                .then(({ invoke }) => invoke('open_system_settings_pane', { pane: 'accessibility' }))
                .catch(() => undefined)
            }}
          >
            <LauncherHintText label={t(locale, pasteBlockedKey)} />
          </button>
        ) : (
          <LauncherHintText label={t(locale, pasteBlockedKey)} />
        )
      )}
      {onPaste && !pasteBlockedKey && (
        <button type="button" className="launcher-footer-back-btn" data-no-drag disabled={busy}
          onMouseDown={(event) => event.preventDefault()} onClick={onPaste}>
          <LauncherHintKey keys={inResultEditor ? '⌘⇧↵' : '⇧↵'} label={pasteApp ? t(locale, 'outputActions.pasteTo', { app: pasteApp }) : t(locale, 'outputActions.pasteToForeground')} />
        </button>
      )}
      {primaryLabel && onPrimary && (
        <button type="button" className="l-foot-primary" data-no-drag disabled={busy || primaryDisabled}
          onMouseDown={(event) => event.preventDefault()} onClick={onPrimary}>
          <LauncherHintKey keys={inResultEditor ? '⌘↵' : '↵'} label={primaryLabel} />
        </button>
      )}
      {!primaryOnly && menu.length > 0 && (
        <DropdownMenu open={menuOpen} onOpenChange={setMenuOpenWithFocus}>
          <DropdownMenuTrigger render={<button type="button" className="launcher-footer-back-btn" data-no-drag disabled={busy} onMouseDown={(event) => event.preventDefault()} />}>
            <LauncherHintKey keys="⌘K" label={t(locale, 'outputActions.more')} />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side="top" className="w-auto min-w-44">
            {menu.map((item) => (
              <DropdownMenuItem key={item.id} onClick={() => void item.run()}>{item.label}</DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
}
