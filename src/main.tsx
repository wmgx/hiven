import { StrictMode, type ComponentType } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import { loadMonacoNls } from './workspace/editor/monacoNls'
import { isNativeDesktopRuntime } from './utils/runtimeEnv'
import { installWebNativeBridge } from './workspace/webNativeBridge'

if (await installWebNativeBridge()) {
  document.documentElement.dataset.webNativeBridge = 'true'
}
if (import.meta.env.DEV) {
  void import('./workspace/debugSnapshot').then(({ installNativeDebugSnapshot }) => installNativeDebugSnapshot())
    .catch(() => console.warn('[hiven] DebugSnapshotUnavailable'))
}

const isNativeTauriRuntime = isNativeDesktopRuntime()
const windowType = new URLSearchParams(window.location.search).get('window') ?? (isNativeTauriRuntime ? null : 'launcher')
if (windowType === 'launcher') {
  document.documentElement.dataset.window = 'launcher'
} else if (windowType === 'plugin-surface' || windowType === 'quick-editor' || windowType === 'settings' || windowType === 'toast-hud') {
  document.documentElement.dataset.window = windowType
}

if (isNativeTauriRuntime) {
  document.addEventListener('contextmenu', (e) => e.preventDefault())
}

// Prevent accidental file drops outside explicit dropzones from navigating the WebView.
window.addEventListener('dragover', (event) => {
  if (!event.defaultPrevented) {
    event.preventDefault()
  }
})
window.addEventListener('drop', (event) => {
  if (!event.defaultPrevented) {
    event.preventDefault()
  }
})

// Block native browser/WebView navigation, zoom, reload, print, and stray select-all leaks.
window.addEventListener('keydown', (event) => {
  const mod = event.metaKey || event.ctrlKey
  if (!mod && event.key === 'F5' && !import.meta.env.DEV) {
    event.preventDefault()
    return
  }
  if (!mod) return
  const key = event.key.toLowerCase()
  if ((key === 'r' && !import.meta.env.DEV) || key === '[' || key === ']') {
    event.preventDefault()
    return
  }
  if (key === '=' || key === '+' || key === '-' || key === '_' || key === '0') {
    const target = event.target instanceof Element ? event.target : null
    if (!target?.closest('.monaco-editor')) {
      event.preventDefault()
    }
  }
}, true)

window.addEventListener('keydown', (event) => {
  if (event.defaultPrevented) return
  const mod = event.metaKey || event.ctrlKey
  if (!mod || event.altKey) return
  const key = event.key.toLowerCase()
  if (key === 'p') {
    // Prevent WebKit print dialog when no list/pin handler consumed ⌘P.
    event.preventDefault()
    return
  }
  if (key === 'a') {
    const target = event.target instanceof Element ? event.target : null
    const inEditableOrSelectable = Boolean(
      target?.closest('input, textarea, [contenteditable="true"], .monaco-editor, [data-selectable], pre, code, .launcher-markdown'),
    )
    if (!inEditableOrSelectable) {
      event.preventDefault()
    }
  }
})

// Overlay scrollbars (trackpad Macs) stay native: they float over content and
// fade out after scrolling. Only always-visible legacy bars get the thin style.
function markLegacyScrollbars() {
  const probe = document.createElement('div')
  probe.style.cssText = 'position:absolute;top:-99px;width:50px;height:50px;overflow:scroll'
  document.documentElement.append(probe)
  document.documentElement.toggleAttribute('data-legacy-scrollbars', probe.offsetWidth > probe.clientWidth)
  probe.remove()
}
markLegacyScrollbars()
// Check again only if pointer hardware capability changes, never on every window focus.
window.matchMedia?.('(pointer: fine)')?.addEventListener?.('change', markLegacyScrollbars)

async function loadRootComponent(): Promise<ComponentType> {
  if (import.meta.env.DEV && window.__HIVEN_SANDBOX__) return (await import('./workspace/sandbox/Sandbox')).default
  if (windowType === 'toast-hud') return (await import('./components/ToastHud.tsx')).ToastHud
  if (windowType === 'plugin-surface') {
    const mod = await import('./components/PluginSurfaceWindow.tsx')
    return mod.PluginSurfaceWindow
  }
  if (windowType === 'quick-editor') {
    const mod = await import('./views/QuickEditorDetachedView.tsx')
    return mod.QuickEditorDetachedView
  }
  if (windowType === 'settings') return (await import('./views/SettingsWindowView.tsx')).SettingsWindowView
  const mod = await import('./App.tsx')
  return mod.default
}

function renderRoot(RootComponent: ComponentType) {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <RootComponent />
    </StrictMode>,
  )
}

/**
 * Plugin surface windows (clipboard history, csv, …) open via a dedicated
 * webview. They must not pay Monaco bootstrap cost on first paint — none of
 * the current window-presented surfaces mount an editor, and Monaco's
 * editor.api chunk alone is multi-MB.
 *
 * Surfaces that later need Monaco can still load it lazily via
 * @monaco-editor/react (which falls back to its own loader).
 */
async function initPluginSurfaceWindow() {
  const RootComponent = await loadRootComponent()
  renderRoot(RootComponent)
}

async function initEditorCapableWindow() {
  await loadMonacoNls()

  // Monaco 必须在 NLS 注入后加载，否则内置 tooltip 文案会固定为默认英文。
  // Dynamic import keeps Monaco out of the plugin-surface entry graph.
  const [{ configureMonacoRuntime }, RootComponent] = await Promise.all([
    import('./workspace/editor/monacoRuntime'),
    loadRootComponent(),
  ])
  configureMonacoRuntime()
  renderRoot(RootComponent)
}

async function init() {
  if (windowType === 'plugin-surface' || windowType === 'settings' || windowType === 'toast-hud') {
    await initPluginSurfaceWindow()
    return
  }
  if (windowType === 'launcher') {
    renderRoot(await loadRootComponent())
    return
  }
  await initEditorCapableWindow()
}

init()
