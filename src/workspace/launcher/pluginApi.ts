/**
 * Plugin Launcher API (host implementation)
 *
 * The controlled API passed to plugin launcher execute handlers. This is the
 * ONLY way plugin launcher code touches the host: read active/selection/clipboard
 * text, and emit text via copy/insert/replace/open. Plugin item modules never
 * import workspace stores, monaco, or the effect runner — the host injects this.
 *
 * Host-owned launcher items may use richer host APIs directly; this object is the
 * boundary for *plugin* items.
 */

import { openExternalUrl } from '../openExternalUrl'
import { showToast } from '../toast'
import { requestOpenLauncherHostSurface } from '../launcherHostSurfaceBridge'
import { openLauncherHostedPluginSurface } from '../pluginSurfaceOpenRequest'
import { pluginRegistry } from '../pluginRegistry'
import { createPluginPrivateStorage } from '../pluginStorage'
import { getPluginPermissionSnapshot, requirePluginPermissions } from '../pluginPermissions'
import { createQuickEditorPane, overwriteQuickEditorText, showQuickEditorSurface } from '../quickEditor/quickEditorRequests'
import { readQuickEditorPaneSnapshot } from '../quickEditor/quickEditorPaneSnapshot'
import type { PluginPermission } from '../pluginTypes'
import { readNativeClipboardText } from '../nativeClipboard'
import { createPluginPaste } from '../pluginPaste'
import type { PasteRecoveryOwnerSource } from '../pasteRecovery'
import { writeClipboardText } from '../pluginClipboard'
import type { PluginSettingsSource } from '../pluginSettingsStore'
import type { DiscoveredApp, PluginAppsApi, PluginLauncherApi } from './types'

export type PluginLauncherApiOptions = {
  pluginId?: string
  source?: PluginSettingsSource
  requestedPermissions?: readonly PluginPermission[]
  /** Host-private owner captured for this execution API, never a plugin option. */
  pasteOwnerSource?: PasteRecoveryOwnerSource
}

function readActiveText(): string {
  return ''
}

function readSelectionText(): string {
  return ''
}

type PaneSnapshot = ReturnType<PluginLauncherApi['getPaneSnapshot']>

function emptyPaneSnapshot(): PaneSnapshot {
  return {
    activePaneId: '',
    previousActivePaneId: undefined,
    paneIds: [],
    panes: {},
    renderers: {},
  }
}

function buildMergedPaneSnapshot(): PaneSnapshot {
  const quick = readQuickEditorPaneSnapshot()

  const panes: PaneSnapshot['panes'] = {}
  const paneIds: string[] = []

  if (quick) {
    for (const paneId of quick.paneIds) {
      paneIds.push(paneId)
      panes[paneId] = {
        title: quick.panes[paneId]?.title,
        language: quick.panes[paneId]?.language,
        text: quick.panes[paneId]?.text ?? '',
        origin: 'quick-editor',
      }
    }
  }

  const activePaneId = quick?.activePaneId ?? paneIds[0] ?? ''

  return {
    activePaneId,
    previousActivePaneId: undefined,
    paneIds,
    panes,
    renderers: {},
  }
}

async function readClipboard(): Promise<string> {
  return readNativeClipboardText()
}

async function openEditorWindow(): Promise<string | undefined> {
  try {
    await showQuickEditorSurface()
  } catch (error) {
    console.warn('[launcher] failed to show quick editor:', error)
    return undefined
}
}

async function showPluginsPage(): Promise<void> {
  await requestOpenLauncherHostSurface('system-plugins')
}

async function showSettingsPage(): Promise<void> {
  await requestOpenLauncherHostSurface('system-settings')
}

/**
 * Build a PluginLauncherApi. The host owns the implementation, so plugins get a
 * stable, narrow surface. All text targets resolve against the active pane.
 */
export function createPluginAppsApi(options: PluginLauncherApiOptions = {}): PluginAppsApi {
  const permissions = () => options.pluginId && options.source
    ? getPluginPermissionSnapshot(options.source, options.pluginId, options.requestedPermissions ?? [])
    : undefined

  return {
    discoverApps: async () => {
      const snapshot = permissions()
      if (snapshot) requirePluginPermissions(snapshot, ['app.discover'])
      const { invoke } = await import('@tauri-apps/api/core')
      return await invoke('discover_installed_apps') as DiscoveredApp[]
    },
    cacheAppIcons: async (appIds: string[]) => {
      const snapshot = permissions()
      if (snapshot) requirePluginPermissions(snapshot, ['app.discover'])
      const { invoke } = await import('@tauri-apps/api/core')
      return await invoke('cache_installed_app_icons', { appIds }) as number
    },
    launchApp: async (appId: string) => {
      const snapshot = permissions()
      if (snapshot) requirePluginPermissions(snapshot, ['app.launch'])
      const { invoke } = await import('@tauri-apps/api/core')
      await invoke('launch_installed_app', { appId })
    },
  }
}

export function createPluginLauncherApi(options: PluginLauncherApiOptions = {}): PluginLauncherApi {
  const notificationOwner = options.pasteOwnerSource?.capture()
  const permissions = () => options.pluginId && options.source
    ? getPluginPermissionSnapshot(options.source, options.pluginId, options.requestedPermissions ?? [])
    : undefined
  return {
    getActiveText: () => readActiveText(),
    getSelectionText: () => readSelectionText(),
    getPaneSnapshot: () => {
      const snapshot = buildMergedPaneSnapshot()
      if (snapshot.paneIds.length === 0) return emptyPaneSnapshot()
      return snapshot
    },
    getClipboardText: async () => {
      const snapshot = permissions()
      if (snapshot) requirePluginPermissions(snapshot, ['clipboard.read'])
      return readClipboard()
    },
    replaceActiveText: async (text: string) => {
      // Default host path: overwrite Quick Editor active pane with one-step rollback.
      // Pane-bound surfaces (quick-editor-command) override this with real in-place replace.
      await overwriteQuickEditorText(text, { source: 'replace-active' })
    },
    insertText: async (text: string) => {
      await createQuickEditorPane({ text })
    },
    // Real implementation lives in src/launcher/clipboard/globalLauncherApi.ts,
    // injected via useLauncherSession's makeApi for the global-launcher surface
    // (the only surface that ever calls this — see output.ts textResult()).
    // This fallback only exists so the interface is total; unreachable in practice.
    returnToLauncher: async (text: string) => {
      await createQuickEditorPane({ text })
    },
    copyText: async (text, writeOptions) => {
      const snapshot = permissions()
      if (snapshot) requirePluginPermissions(snapshot, ['clipboard.write'])
      await writeClipboardText(text, writeOptions)
    },
    pasteToForegroundApp: async (text: string) => {
      const snapshot = permissions()
      const storage = options.pluginId && options.source
        ? createPluginPrivateStorage(options.source, options.pluginId, snapshot)
        : undefined
      const result = await createPluginPaste(snapshot, storage, { ownerSource: options.pasteOwnerSource }).pasteText(text)
      if (!result.ok) throw new Error(result.message)
    },
    openUrl: async (url: string) => {
      await openExternalUrl(url)
    },
    showEditorWindow: openEditorWindow,
    showPluginsPage,
    showSettingsPage,
    openSurface: (surfaceId, surfaceOptions) => {
      const { pluginId, source } = options
      if (!pluginId || !source) {
        throw new Error('openSurface requires a plugin-scoped launcher API')
      }
      const definition = pluginRegistry.getPluginDefinition(pluginId, source)
      if (!definition?.ui?.surfaces?.some((surface) => surface.id === surfaceId)) {
        throw new Error(`Plugin surface not found: ${pluginId}/${surfaceId}`)
      }
      openLauncherHostedPluginSurface({
        pluginId,
        source,
        surfaceId,
        initialText: surfaceOptions?.initialText,
      })
    },
    createPane: (options) => createQuickEditorPane(options),
    showMessage: (message: string, level = 'info') => {
      if (notificationOwner?.isCurrent() !== false) showToast(message, level)
    },
    apps: createPluginAppsApi(options),
  }
}

export function createPluginLauncherStorage(options: PluginLauncherApiOptions = {}) {
  const source = options.source ?? 'builtin'
  const pluginId = options.pluginId ?? ''
  const permissions = options.pluginId && options.source
    ? getPluginPermissionSnapshot(options.source, options.pluginId, options.requestedPermissions ?? [])
    : undefined
  return createPluginPrivateStorage(source, pluginId, permissions)
}
