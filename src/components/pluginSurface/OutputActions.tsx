import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { ChevronDownIcon } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { SurfaceError, SurfaceStatus } from '../../ui/SurfaceHeaderActions'
import { useT } from '../../i18n'
import { flash } from '../../workspace/notify'
import { useAppStore } from '../../store'
import type { PluginObjectBlockInput, PluginOutputActionsProps, PluginPasteResult, PluginSurfaceHostApi } from '../../workspace/pluginTypes'
import { shortcutLabel, type SurfaceActionDefinition } from '../../ui/surfaceActions'
import { useSurfaceActions } from '../../ui/useSurfaceActions'
import { usePasteAvailability } from '../usePasteAvailability'
import { pasteAvailabilityMessageKey } from '../../workspace/pasteAvailability'

/** Host capabilities the shared output actions need; refreshed on every surface render. */
export type OutputActionsDeps = {
  isCurrent(): boolean
  writeText(text: string): Promise<void>
  pasteText(text: string): Promise<PluginPasteResult>
  complete(): void
  returnToLauncher?(block: PluginObjectBlockInput): void | Promise<boolean>
  openInQuickEditor?(text: string): Promise<boolean>
}

type OutputActionsStore = {
  getDeps(): OutputActionsDeps | null
  getCapabilities(): { canReturnToLauncher: boolean; canOpenInQuickEditor: boolean }
  subscribe(listener: () => void): () => void
  bind(next: OutputActionsDeps): void
}

function createOutputActionsStore(): OutputActionsStore {
  let deps: OutputActionsDeps | null = null
  let capabilities = { canReturnToLauncher: true, canOpenInQuickEditor: true }
  const listeners = new Set<() => void>()
  return {
    getDeps: () => deps,
    getCapabilities: () => capabilities,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    bind(next) {
      deps = next
      const nextReturn = Boolean(next.returnToLauncher)
      const nextEditor = Boolean(next.openInQuickEditor)
      if (nextReturn !== capabilities.canReturnToLauncher || nextEditor !== capabilities.canOpenInQuickEditor) {
        capabilities = { canReturnToLauncher: nextReturn, canOpenInQuickEditor: nextEditor }
        for (const listener of [...listeners]) listener()
      }
    },
  }
}

type BuiltInActionKind = 'copy' | 'paste' | 'continue' | 'open-editor'
type MenuEntry = { id: string; label: ReactNode; disabled?: boolean; builtIn?: BuiltInActionKind; customRun?: () => void | Promise<void> }

/** A launcher Block carries at most this much tool output. */
const CONTINUE_MAX_BYTES = 1024 * 1024

/** Completing closes the launcher; notify after it hides so the desktop HUD shows it instead of the closing window. */
function completeThenNotify(complete: () => void, notice: Parameters<typeof flash>[0]) {
  const wasOpen = useAppStore.getState().globalLauncherOpen
  complete()
  if (!wasOpen) { flash(notice); return }
  let done = false
  const finish = () => { if (done) return; done = true; stop(); clearTimeout(timer); flash(notice) }
  const stop = useAppStore.subscribe(state => { if (!state.globalLauncherOpen) finish() })
  const timer = setTimeout(finish, 1000)
}

async function foregroundAppName(): Promise<string | undefined> {
  try { return (await invoke<string | null>('current_foreground_app_name'))?.trim() || undefined } catch { return undefined }
}

function isEditingElement(element: Element | null): boolean {
  if (!element || element.closest('[data-command-input]')) return false
  return Boolean(
    element.closest(
      'textarea, input:not([type="button"]):not([type="submit"]):not([type="checkbox"]):not([type="radio"]), [contenteditable="true"], .monaco-editor, [role="grid"]',
    ),
  )
}

function HostOutputActions({ store, text, primaryRef, primary = 'copy', primaryAction: customPrimary, copy, more = [], disabled }: PluginOutputActionsProps & { store: OutputActionsStore }) {
  const t = useT('outputActions')
  const capabilities = useSyncExternalStore(store.subscribe, store.getCapabilities)
  const [app, setApp] = useState<string>()
  const [menuOpen, setMenuOpen] = useState(false)
  const menuReturnFocusRef = useRef<HTMLElement | null>(null)
  const handleMenuOpenChange = useCallback((next: boolean) => {
    if (next) {
      menuReturnFocusRef.current = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
        ? document.activeElement
        : null
      setMenuOpen(true)
      return
    }
    setMenuOpen(false)
    const target = menuReturnFocusRef.current
    menuReturnFocusRef.current = null
    if (target?.isConnected) {
      requestAnimationFrame(() => target.focus({ preventScroll: true }))
    }
  }, [])
  const [error, setError] = useState('')
  const [copiedInline, setCopiedInline] = useState(false)
  const [inlineStatus, setInlineStatus] = useState('')
  const [editing, setEditing] = useState(() => isEditingElement(typeof document !== 'undefined' ? document.activeElement : null))
  const busy = useRef(false)
  const copiedTimer = useRef<number | null>(null)
  const statusTimer = useRef<number | null>(null)
  useEffect(() => () => {
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current)
    if (statusTimer.current !== null) window.clearTimeout(statusTimer.current)
  }, [])
  useEffect(() => {
    if (!error) return
    const clear = () => setError('')
    for (const name of ['input', 'pointerdown', 'keydown']) document.addEventListener(name, clear, true)
    return () => { for (const name of ['input', 'pointerdown', 'keydown']) document.removeEventListener(name, clear, true) }
  }, [error])
  useEffect(() => { let live = true; void foregroundAppName().then(name => { if (live) setApp(name) }); return () => { live = false } }, [])

  const hasText = typeof text === 'function' || Boolean(text)
  const canCopy = !disabled && (hasText || Boolean(copy))
  const canTextAct = !disabled && hasText
  const pasteBlockedKey = pasteAvailabilityMessageKey(usePasteAvailability(canTextAct))

  const showInlineCopied = useCallback(() => {
    setCopiedInline(true)
    if (copiedTimer.current !== null) window.clearTimeout(copiedTimer.current)
    copiedTimer.current = window.setTimeout(() => {
      copiedTimer.current = null
      setCopiedInline(false)
    }, 1500)
  }, [])

  const showInlineStatus = useCallback((message: string) => {
    setInlineStatus(message)
    if (statusTimer.current !== null) window.clearTimeout(statusTimer.current)
    statusTimer.current = window.setTimeout(() => {
      statusTimer.current = null
      setInlineStatus('')
    }, 3000)
  }, [])

  const runBuiltIn = useCallback(async (kind: BuiltInActionKind) => {
    const deps = store.getDeps()
    if (!deps || busy.current || !deps.isCurrent()) return
    busy.current = true
    setError('')
    const resolveText = () => (typeof text === 'function' ? text() : text) ?? null
    try {
      if (kind === 'copy') {
        try {
          if (copy) await copy()
          else {
            const value = resolveText()
            if (value === null) return
            await deps.writeText(value)
          }
        } catch {
          setError(t('copyFailed'))
          return
        }
        const launcherOpen = useAppStore.getState().globalLauncherOpen
        if (launcherOpen) {
          completeThenNotify(deps.complete, { level: 'success', message: t('copied') })
        } else {
          deps.complete()
          showInlineCopied()
        }
        return
      }
      if (kind === 'paste') {
        const value = resolveText()
        if (value === null) return
        const result = await deps.pasteText(value).catch((): PluginPasteResult => ({ ok: false, fallback: 'none', message: '' }))
        if (result.ok) { deps.complete(); return }
        if (result.fallback !== 'copied') {
          try { await deps.writeText(value) } catch { setError(t('copyFailed')); return }
        }
        const fallbackMessage = result.message?.trim() || t('pasteCopied')
        const launcherOpen = useAppStore.getState().globalLauncherOpen
        if (launcherOpen) {
          completeThenNotify(deps.complete, { level: 'info', message: fallbackMessage })
        } else {
          deps.complete()
          showInlineCopied()
          showInlineStatus(fallbackMessage)
        }
        return
      }
      if (kind === 'continue') {
        const value = resolveText()
        if (value === null) return
        if (value.length > CONTINUE_MAX_BYTES || new TextEncoder().encode(value).byteLength > CONTINUE_MAX_BYTES) {
          setError(t('continueTooLarge'))
          return
        }
        const accepted = await deps.returnToLauncher?.({ kind: 'text', text: value, source: 'tool-result' })
        if (accepted === false) setError(t('continueFailed'))
        return
      }
      if (kind === 'open-editor') {
        const value = resolveText()
        if (value !== null && await deps.openInQuickEditor?.(value)) deps.complete()
      }
    } finally {
      busy.current = false
    }
  }, [copy, showInlineCopied, showInlineStatus, store, t, text])

  const runMenuEntry = useCallback((entry: MenuEntry) => {
    if (entry.builtIn) {
      void runBuiltIn(entry.builtIn)
      return
    }
    const deps = store.getDeps()
    if (deps?.isCurrent() && !busy.current) void entry.customRun?.()
  }, [runBuiltIn, store])

  const doCopy = useCallback(() => runBuiltIn('copy'), [runBuiltIn])
  const doPaste = useCallback(() => runBuiltIn('paste'), [runBuiltIn])

  const pasteLabel = app ? t('pasteTo', { app }) : t('pasteToForeground')
  const primaryId: 'custom' | 'paste' | 'copy' = customPrimary ? 'custom' : primary === 'paste' && canTextAct ? 'paste' : 'copy'
  const copyDisplayLabel = copiedInline ? `${t('copied')} ✓` : t('copy')
  const primaryLabel = customPrimary ? customPrimary.label : primaryId === 'paste' ? pasteLabel : copyDisplayLabel
  const runPrimary = useCallback(() => {
    if (customPrimary) return customPrimary.run()
    return runBuiltIn(primaryId === 'paste' ? 'paste' : 'copy')
  }, [customPrimary, primaryId, runBuiltIn])

  const secondaryKind: 'copy' | 'paste' | undefined = primaryId === 'paste' || customPrimary
    ? 'copy'
    : canTextAct ? 'paste' : undefined
  const secondaryLabel = secondaryKind === 'copy' ? copyDisplayLabel : pasteLabel
  const menu: MenuEntry[] = [
    ...(canTextAct && capabilities.canReturnToLauncher ? [{ id: 'continue', label: t('continue'), builtIn: 'continue' as const }] : []),
    ...(canTextAct && capabilities.canOpenInQuickEditor ? [{ id: 'open-editor', label: t('openEditor'), builtIn: 'open-editor' as const }] : []),
    ...more.map(item => ({ id: item.id, label: item.label, disabled: item.disabled, customRun: item.run })),
  ]
  const canOpenMenu = menu.some(item => !item.disabled)
  const canPrimary = customPrimary ? !disabled && !customPrimary.disabled : primaryId === 'copy' ? canCopy : canTextAct
  const primaryShortcut = editing ? 'mod+enter' : 'enter'
  const pasteShortcut = editing ? 'mod+shift+enter' : 'shift+enter'
  const shortcutActions: SurfaceActionDefinition[] = [
    {
      id: 'output-primary',
      label: primaryLabel,
      shortcut: primaryShortcut,
      shortcutAliases: editing ? undefined : ['mod+enter'],
      disabled: !canPrimary,
      run: runPrimary,
    },
    { id: 'output-copy', label: t('copy'), shortcut: 'mod+c', disabled: !canCopy, run: doCopy },
    {
      id: 'output-paste',
      label: pasteLabel,
      shortcut: pasteShortcut,
      shortcutAliases: editing ? undefined : ['mod+shift+enter'],
      disabled: !canTextAct,
      run: doPaste,
    },
    { id: 'output-more', label: t('more'), shortcut: 'mod+k', disabled: !canOpenMenu, run: () => handleMenuOpenChange(!menuOpen) },
  ]
  useSurfaceActions(shortcutActions)
  useEffect(() => {
    const sync = (target?: EventTarget | null) => {
      const el = target instanceof Element ? target : document.activeElement
      setEditing(isEditingElement(el))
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

  return <>
    <SurfaceError>{error}</SurfaceError>
    {inlineStatus && <SurfaceStatus>{inlineStatus}</SurfaceStatus>}
    <div className="hiven-output-actions">
      {secondaryKind && <Button variant="ghost" size="sm" disabled={secondaryKind === 'copy' ? !canCopy : !canTextAct} title={secondaryKind === 'paste' && pasteBlockedKey ? t('pasteCopied') : undefined} onClick={() => void runBuiltIn(secondaryKind)}>{secondaryLabel}<kbd>{shortcutLabel(secondaryKind === 'paste' ? pasteShortcut : 'mod+c')}</kbd></Button>}
      {customPrimary && canTextAct && <Button variant="ghost" size="sm" onClick={() => void doPaste()}>{pasteLabel}<kbd>{shortcutLabel(pasteShortcut)}</kbd></Button>}
      <Button ref={primaryRef} variant="ghost" size="sm" className="hiven-footer-primary" disabled={!canPrimary} onClick={() => void runPrimary()}>{primaryLabel}<kbd>{shortcutLabel(primaryShortcut)}</kbd></Button>
      {menu.length > 0 && <DropdownMenu open={menuOpen} onOpenChange={handleMenuOpenChange}>
        <DropdownMenuTrigger render={<Button variant="ghost" size="sm" disabled={!canOpenMenu} />}>
          {t('more')}<kbd>{shortcutLabel('mod+k')}</kbd><ChevronDownIcon size={14} />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" side="top" className="w-auto min-w-44">
          {menu.map(item => <DropdownMenuItem disabled={item.disabled} key={item.id} onClick={() => runMenuEntry(item)}>{item.label}</DropdownMenuItem>)}
        </DropdownMenuContent>
      </DropdownMenu>}
    </div>
  </>
}

/** Derive the output capabilities from the host object handed to the plugin. */
export function outputActionsDeps(host: PluginSurfaceHostApi): OutputActionsDeps {
  return {
    isCurrent: () => host.deliveryFeedbackOwner?.isCurrent() !== false,
    writeText: text => host.clipboard.writeText(text),
    pasteText: text => host.paste.pasteText(text),
    complete: () => host.complete(),
    returnToLauncher: block => host.returnToLauncherWithObject(block),
    openInQuickEditor: async (text) => {
      try {
        const { overwriteQuickEditorText } = await import('../../workspace/quickEditor/quickEditorRequests')
        await overwriteQuickEditorText(text, { source: 'tool-result' })
        return true
      } catch { return false }
    },
  }
}

/** One stable component per surface renderer; capabilities are read through the store at action time. */
export function useOutputActionsComponent(): { OutputActions: ComponentType<PluginOutputActionsProps>; bind(host: PluginSurfaceHostApi): void } {
  const [store] = useState(createOutputActionsStore)
  const OutputActions = useMemo(() => function OutputActions(props: PluginOutputActionsProps) {
    return <HostOutputActions store={store} {...props} />
  }, [store])
  const bind = useCallback((host: PluginSurfaceHostApi) => {
    store.bind(outputActionsDeps(host))
  }, [store])
  return { OutputActions, bind }
}
