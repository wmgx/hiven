/**
 * hiven Plugin System - Plugin Runtime
 * Handles loading, installing, enabling, disabling, and side-loading plugins.
 *
 * Spike validations this module assumes:
 *   1. Tauri asset protocol + convertFileSrc can load local ESM (verified in spike)
 *   2. Plugin bundles externalize React/ReactDOM (host provides them via window)
 *   3. Dynamic import with cache-busting timestamp works for dev reload
 *
 * Loading strategy:
 *   - Production plugins: manifest.json + fixed index.* entry loaded from installed folder
 *   - Dev plugins: same, but registered to dev registry only, session-scoped
 *   - Cache busting: append ?t=<timestamp> to entry URL on every reload
 */

import { pluginRegistry } from './pluginRegistry'
import { usePluginStore } from './pluginStore'
import { showToast } from './toast'
import { t as translateHost } from '../i18n'
import { useAppStore } from '../store'
import { parsePluginDefinitionSource } from './pluginDebugRunner.ts'
import { createPluginHostSdk, type PluginHostSdk } from '../pluginHostSdk.ts'
import { registerPluginMessages, unregisterPluginMessages, localizeContributions, type PluginMessages } from '../i18n/pluginI18nRegistry.ts'
import * as pluginBackgroundManager from './pluginBackgroundManager.ts'
import { clearPluginPrivateStorage } from './pluginStorage.ts'
import { usePluginPermissionStore } from './pluginPermissions.ts'
import { usePluginSettingsStore, type PluginSettingsSource } from './pluginSettingsStore.ts'
import { usePluginSurfaceShortcutStore } from './pluginSurfaceShortcuts.ts'
import type {
  PluginDefinition,
  PluginManifest,
  InstalledPlugin,
  PluginPackageSource,
} from './pluginTypes'
import {
  PLUGIN_ENTRY_CANDIDATES,
  comparePluginVersions,
  getInstalledPluginRoot,
  getPluginPackageSummary,
  invokeCommand,
  isPluginDefinition,
  isPluginZipUrl,
  isRemoteZipUrl,
  joinPath,
  loadManifest,
  readFileText,
  toAssetUrl,
  validatePackageRelativePath,
  type PluginPackageSummary,
  type ResolvedPluginManifest,
} from './pluginPackageLoader'

export {
  PLUGIN_ENTRY_CANDIDATES,
  getPluginPackageSummary,
  isPluginZipUrl,
  type PluginPackageSummary,
}

declare global {
  interface Window {
    HivenPlugin?: PluginHostSdk
  }
}

const REMOTE_GITHUB_RAW_BASE_URLS = [
  'https://raw.githubusercontent.com',
  'https://cdn.jsdelivr.net/gh',
]

export type InstalledPluginUpdateResult = {
  status: 'available' | 'up-to-date' | 'error'
  latestVersion?: string
  error?: string
}

/** Maps pluginId → watcher unlisten fn for dev plugins */
const watcherCleanups = new Map<string, () => void>()

// A persisted status describes intent; only the registry proves this runtime loaded it.
// Package identity invalidates stale I/O; display names and update-check metadata do not.
const pluginActivations = new Map<string, { record: InstalledPlugin; promise: Promise<void> }>()
const pluginUninstalls = new Map<string, Promise<void>>()

function installPluginGlobals(): void {
  if (typeof window === 'undefined') return
  window.HivenPlugin = createPluginHostSdk()
}

function hostText(key: string): string {
  return translateHost(useAppStore.getState().locale, `workspace.${key}`)
}

/**
 * Load a plugin package's locale dictionaries from `locales/{en,zh}.json`
 * and register them under the pluginId namespace. Missing files are ignored.
 */
async function loadAndRegisterPluginMessages(
  pluginId: string,
  folderPath: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const messages: PluginMessages = {}
  for (const locale of ['en', 'zh'] as const) {
    try {
      const raw = await readFileText(joinPath(folderPath, 'locales', `${locale}.json`))
      messages[locale] = JSON.parse(raw) as Record<string, string>
    } catch {
      // No locale file for this language; skip.
    }
    if (!isCurrent()) return
  }
  registerPluginMessages(pluginId, messages)
}

function pluginSettingsSourceForRecord(record: InstalledPlugin): 'builtin' | 'installed' {
  return record.source === 'builtin' ? 'builtin' : 'installed'
}

function clearPluginHostState(source: PluginSettingsSource, pluginId: string, options: { clearStorage: boolean }): void {
  usePluginSurfaceShortcutStore.getState().clearPluginShortcuts(source, pluginId)
  usePluginPermissionStore.getState().clearPluginPermissions(source, pluginId)
  usePluginSettingsStore.getState().removePluginSettings(source, pluginId)
  if (options.clearStorage) {
    clearPluginPrivateStorage(source, pluginId)
  }
}

function stopPluginBackgroundSafe(pluginId: string, source: PluginSettingsSource): void {
  void pluginBackgroundManager.stopPluginBackground(pluginId, source)
}

function restartPluginBackgroundSafe(pluginId: string, source: PluginSettingsSource): void {
  const restart = (pluginBackgroundManager as {
    restartPluginBackground?: (id: string, src?: PluginSettingsSource) => Promise<void>
  }).restartPluginBackground
  if (typeof restart === 'function') void restart(pluginId, source)
}

// ─── Plugin Entry Loading ─────────────────────────────────────────────────────

/**
 * Dynamically import a plugin entry and get its PluginDefinition.
 * Entry must export a PluginDefinition as default export.
 */
async function loadPluginEntry(folderPath: string, entryFile: string, cacheBust = false): Promise<PluginDefinition> {
  validatePackageRelativePath(entryFile, 'entry')
  const entryPath = joinPath(folderPath, entryFile)
  const url = await toAssetUrl(entryPath, cacheBust)

  installPluginGlobals()
  const mod = await import(/* @vite-ignore */ url)

  const definition: PluginDefinition | undefined = mod.default

  if (!definition) {
    throw new Error(`Plugin entry at "${entryPath}" has no default export`)
  }
  if (!isPluginDefinition(definition)) {
    throw new Error(`Plugin entry at "${entryPath}" default export is not a plugin definition (missing plugin contributions)`)
  }

  return definition
}

async function loadDevPluginEntry(folderPath: string, entryFile: string): Promise<PluginDefinition> {
  validatePackageRelativePath(entryFile, 'entry')
  const entryPath = joinPath(folderPath, entryFile)
  const source = await readFileText(entryPath)
  const definition = parsePluginDefinitionSource(source)

  if (!definition) {
    throw new Error(`Dev plugin entry at "${entryPath}" is not a runnable plugin definition`)
  }
  if (!isPluginDefinition(definition)) {
    throw new Error(`Dev plugin entry at "${entryPath}" is not a plugin definition (missing plugin contributions)`)
  }

  return definition
}

// ─── Validation ───────────────────────────────────────────────────────────────

function validateContributionIds(
  definition: PluginDefinition,
  source: 'production' | 'dev',
  currentPluginId?: string,
): void {
  const allIds = [
    ...(definition.tools?.map((t) => t.id) ?? []),
    ...(definition.launcher?.items?.map((i) => i.id) ?? []),
    ...(definition.ui?.surfaces?.map((s) => s.id) ?? []),
  ]

  for (const id of allIds) {
    if (currentPluginId && id.startsWith(currentPluginId + '.')) continue
    if (!id.includes('.')) continue
    const existingOwner = pluginRegistry.findContributionOwner(id, source, currentPluginId)
    if (existingOwner) {
      throw new Error(
        `Contribution id "${id}" is already registered by "${existingOwner}" in ${source} registry. Use a unique id.`,
      )
    }
  }
}

// ─── Production Plugin Operations ────────────────────────────────────────────

/**
 * Install a plugin from a local folder into production store (disabled state).
 * Does NOT enable the plugin.
 */
export async function installLocalPlugin(
  folderPath: string,
  options: {
    source?: PluginPackageSource
    sourceUrl?: string
    status?: InstalledPlugin['status']
  } = {},
): Promise<InstalledPlugin> {
  const packageMeta = await loadManifest(folderPath)
  const pluginId = packageMeta.pluginId

  if (options.source !== 'builtin' && pluginRegistry.isBuiltinPlugin(pluginId)) {
    throw new Error(`Cannot install external plugin "${pluginId}": conflicts with a built-in plugin`)
  }

  const { plugins, installPlugin, updatePluginVersion, updatePluginMetadata } = usePluginStore.getState()

  // Check for existing plugin with same id
  if (plugins[pluginId]) {
    const existing = plugins[pluginId]
    if (existing.folderPath === folderPath) {
      // Re-installing from same folder → update version info only
      updatePluginVersion(pluginId, packageMeta.version, packageMeta.entry, packageMeta.capabilities ?? [])
      updatePluginMetadata(pluginId, {
        displayName: packageMeta.displayName,
        displayNameI18n: packageMeta.displayNameI18n,
        permissions: packageMeta.permissions ?? [],
        source: options.source ?? existing.source,
        sourceUrl: options.sourceUrl ?? existing.sourceUrl,
        folderPath,
        packagePath: folderPath,
      })
      return {
        ...existing,
        version: packageMeta.version,
        entry: packageMeta.entry,
        capabilities: packageMeta.capabilities ?? [],
        permissions: packageMeta.permissions ?? [],
        source: options.source ?? existing.source,
        sourceUrl: options.sourceUrl ?? existing.sourceUrl,
        folderPath,
        packagePath: folderPath,
        updatedAt: Date.now(),
      }
    }
    // Different folder → conflict: caller should ask user to overwrite
    throw new Error(`Plugin "${pluginId}" is already installed from "${existing.folderPath}". Uninstall it first.`)
  }

  const record: InstalledPlugin = {
    pluginId,
    displayName: packageMeta.displayName,
    displayNameI18n: packageMeta.displayNameI18n,
    version: packageMeta.version,
    entry: packageMeta.entry,
    capabilities: packageMeta.capabilities ?? [],
    permissions: packageMeta.permissions ?? [],
    folderPath,
    packagePath: folderPath,
    source: options.source ?? 'local',
    sourceUrl: options.sourceUrl,
    status: options.status ?? 'disabled',
    update: { status: 'idle' },
    installedAt: Date.now(),
    updatedAt: Date.now(),
  }

  installPlugin(record)
  return record
}

function samePluginActivationRecord(current: InstalledPlugin | undefined, expected: InstalledPlugin): boolean {
  if (!current) return false
  return current.status === expected.status
    && current.installedAt === expected.installedAt
    && current.folderPath === expected.folderPath
    && current.packagePath === expected.packagePath
    && current.entry === expected.entry
    && current.version === expected.version
    && current.source === expected.source
    && current.sourceUrl === expected.sourceUrl
    && (current.capabilities ?? []).length === (expected.capabilities ?? []).length
    && (current.capabilities ?? []).every((value, index) => value === expected.capabilities?.[index])
    && (current.permissions ?? []).length === (expected.permissions ?? []).length
    && (current.permissions ?? []).every((value, index) => value === expected.permissions?.[index])
}

/** Load once per record, with every async boundary guarded against newer intent. */
function activateInstalledPlugin(pluginId: string, reload: boolean): Promise<void> {
  if (pluginUninstalls.has(pluginId)) {
    return Promise.reject(new Error(`Plugin "${pluginId}" is being uninstalled`))
  }
  const { plugins, updatePluginStatus } = usePluginStore.getState()
  const record = plugins[pluginId]
  if (!record) return Promise.reject(new Error(`Plugin "${pluginId}" is not installed`))

  const pending = pluginActivations.get(pluginId)
  if (!reload && pending && samePluginActivationRecord(record, pending.record)) return pending.promise
  if (!reload && record.status === 'enabled' && pluginRegistry.getPluginDefinition(pluginId, 'production')) {
    return Promise.resolve()
  }
  if (reload) disablePlugin(pluginId)
  if (pluginUninstalls.has(pluginId)) {
    return Promise.reject(new Error(`Plugin "${pluginId}" is being uninstalled`))
  }

  let begin!: () => void
  let fail!: (error: unknown) => void
  const ready = new Promise<void>((resolve, reject) => { begin = resolve; fail = reject })
  const activation = { record, promise: ready }
  const isCurrent = () => pluginActivations.get(pluginId) === activation
    && !pluginUninstalls.has(pluginId)
    && samePluginActivationRecord(usePluginStore.getState().plugins[pluginId], activation.record)
  activation.promise = ready.then(async () => {
    if (!isCurrent()) return
    const manifest = reload ? await loadManifest(record.folderPath) : undefined
    if (!isCurrent()) return
    const definition = await loadPluginEntry(record.folderPath, manifest?.entry ?? record.entry, reload)
    if (!isCurrent()) return
    await loadAndRegisterPluginMessages(pluginId, record.folderPath, isCurrent)
    if (!isCurrent()) return
    validateContributionIds(definition, 'production', reload ? pluginId : undefined)
    const localized = localizeContributions(pluginId, definition)

    if (manifest) {
      usePluginStore.getState().updatePluginVersion(pluginId, manifest.version, manifest.entry, manifest.capabilities)
      usePluginStore.getState().updatePluginMetadata(pluginId, { permissions: manifest.permissions ?? [] })
      activation.record = usePluginStore.getState().plugins[pluginId]
      if (!isCurrent()) return
    }
    pluginRegistry.registerProductionPlugin(
      pluginId,
      localized.definition,
      manifest?.permissions ?? record.permissions ?? [],
    )
    // Registry subscribers may synchronously disable/uninstall the plugin.
    if (!isCurrent()) return
    updatePluginStatus(pluginId, 'enabled')
    if (localized.definition.background) {
      restartPluginBackgroundSafe(pluginId, pluginSettingsSourceForRecord(activation.record))
    }

    if (manifest) {
      const oldCapabilities = record.capabilities ?? []
      const added = manifest.capabilities.filter((c) => !oldCapabilities.includes(c))
      const removed = oldCapabilities.filter((c) => !manifest.capabilities.includes(c))
      if (added.length > 0 || removed.length > 0) {
        const parts: string[] = []
        if (added.length > 0) parts.push(`${hostText('plugin.capabilitiesAdded')}: ${added.join(', ')}`)
        if (removed.length > 0) parts.push(`${hostText('plugin.capabilitiesRemoved')}: ${removed.join(', ')}`)
        showToast(`"${record.displayName}" ${hostText('plugin.capabilitiesChanged')} — ${parts.join(' | ')}`, 'info')
      }
    }
  }).catch((error: unknown) => {
    if (!isCurrent()) return
    pluginRegistry.unregisterProductionPlugin(pluginId)
    if (!pluginRegistry.getPluginDefinition(pluginId, 'dev')) unregisterPluginMessages(pluginId)
    const errMsg = error instanceof Error ? error.message : String(error)
    updatePluginStatus(pluginId, 'error', errMsg)
    throw error
  }).finally(() => {
    if (pluginActivations.get(pluginId) === activation) pluginActivations.delete(pluginId)
  })
  pluginActivations.set(pluginId, activation)
  try {
    updatePluginStatus(pluginId, 'loading')
    activation.record = usePluginStore.getState().plugins[pluginId]
    begin()
  } catch (error) {
    fail(error)
  }
  return activation.promise
}

/** Enable persisted intent only after contributions exist in this runtime. */
export async function enablePlugin(pluginId: string): Promise<void> {
  return activateInstalledPlugin(pluginId, false)
}

/** Disable contributions and invalidate even a still-loading activation. */
export function disablePlugin(pluginId: string): void {
  pluginActivations.delete(pluginId)
  const { plugins, updatePluginStatus } = usePluginStore.getState()
  const record = plugins[pluginId]
  pluginRegistry.unregisterProductionPlugin(pluginId)
  if (!pluginRegistry.getPluginDefinition(pluginId, 'dev')) unregisterPluginMessages(pluginId)
  if (!record) return

  stopPluginBackgroundSafe(pluginId, pluginSettingsSourceForRecord(record))
  updatePluginStatus(pluginId, 'disabled')
  if (record.status === 'enabled') showToast(`"${record.displayName}" ${hostText('plugin.disabled')}`, 'info')
}

/** Reload with a fresh activation, invalidating any preceding load. */
export async function reloadPlugin(pluginId: string): Promise<void> {
  return activateInstalledPlugin(pluginId, true)
}

/**
 * Revoke runtime access immediately. Delete only after synchronous preparation
 * succeeds; keep a disabled store record when deletion fails so users can retry.
 */
export async function uninstallPlugin(pluginId: string): Promise<void> {
  const pending = pluginUninstalls.get(pluginId)
  if (pending) return pending
  const record = usePluginStore.getState().plugins[pluginId]
  if (!record) return
  const source = pluginSettingsSourceForRecord(record)

  let begin!: () => void
  let fail!: (error: unknown) => void
  const ready = new Promise<void>((resolve, reject) => { begin = resolve; fail = reject })
  const removal = ready.then(async () => {
    if (record.source !== 'builtin') {
      const installedRoot = await getInstalledPluginRoot()
      await invokeCommand<void>('remove_plugin_dir', {
        rootPath: installedRoot,
        pluginId,
      })
      clearPluginHostState(source, pluginId, { clearStorage: true })
    }
    usePluginStore.getState().uninstallPlugin(pluginId)
  }).finally(() => {
    if (pluginUninstalls.get(pluginId) === removal) pluginUninstalls.delete(pluginId)
  })
  pluginUninstalls.set(pluginId, removal)
  try {
    disablePlugin(pluginId)
    begin()
  } catch (error) {
    fail(error)
  }
  return removal
}

// ─── Dev Plugin Operations ────────────────────────────────────────────────────

/**
 * Reload a dev plugin: dispose from dev registry, re-import with cache busting.
 */
export async function reloadDevPlugin(pluginId: string): Promise<void> {
  const { devPlugins, updateDevPluginStatus } = usePluginStore.getState()
  const record = devPlugins[pluginId]

  if (!record) throw new Error(`Dev plugin "${pluginId}" is not loaded`)

  // Remove from registry and stop background
  stopPluginBackgroundSafe(pluginId, 'dev')
  pluginRegistry.unregisterDevPlugin(pluginId)

  try {
    const packageMeta = await loadManifest(record.folderPath)
    const definition = await loadDevPluginEntry(record.folderPath, packageMeta.entry)

    await loadAndRegisterPluginMessages(pluginId, record.folderPath)
    const localized = localizeContributions(pluginId, definition)
    pluginRegistry.registerDevPlugin(
      pluginId,
      localized.definition,
      packageMeta.permissions ?? [],
    )

    updateDevPluginStatus(pluginId, 'active')
    if (localized.definition.background) {
      restartPluginBackgroundSafe(pluginId, 'dev')
    }
  } catch (err: unknown) {
    const errMsg = err instanceof Error ? err.message : String(err)
    updateDevPluginStatus(pluginId, 'error', errMsg)
    throw err
  }
}

/**
 * Start watching a dev plugin folder for file changes.
 * On any change, auto-reloads the dev plugin.
 */
export async function watchDevPlugin(pluginId: string): Promise<void> {
  const { devPlugins } = usePluginStore.getState()
  const record = devPlugins[pluginId]
  if (!record) throw new Error(`Dev plugin "${pluginId}" is not loaded`)

  // Already watching
  if (watcherCleanups.has(pluginId)) return

  const { watch } = await import('@tauri-apps/plugin-fs')

  let reloadTimeout: ReturnType<typeof setTimeout> | null = null

  const unwatch = await watch(
    record.folderPath,
    () => {
      // Debounce: wait 300ms after last change before reloading
      if (reloadTimeout) clearTimeout(reloadTimeout)
      reloadTimeout = setTimeout(async () => {
        reloadTimeout = null
        try {
          await reloadDevPlugin(pluginId)
        } catch (err: unknown) {
          console.error(`[hiven] Watch auto-reload failed for "${pluginId}":`, err)
        }
      }, 300)
    },
    { recursive: true }
  )

  watcherCleanups.set(pluginId, () => {
    if (reloadTimeout) clearTimeout(reloadTimeout)
    unwatch()
  })

  usePluginStore.getState().updateDevPluginWatching(pluginId, true)
  showToast(`"${record.displayName}" ${hostText('plugin.devWatching')}`, 'info')
}

/**
 * Stop watching a dev plugin folder.
 */
export function unwatchDevPlugin(pluginId: string): void {
  const cleanup = watcherCleanups.get(pluginId)
  if (cleanup) {
    cleanup()
    watcherCleanups.delete(pluginId)
  }
  const { devPlugins } = usePluginStore.getState()
  if (devPlugins[pluginId]) {
    usePluginStore.getState().updateDevPluginWatching(pluginId, false)
  }
}

/**
 * Remove a dev plugin from the dev registry.
 */
export function removeDevPlugin(pluginId: string): void {
  const { devPlugins, removeDevPlugin: removeFromStore } = usePluginStore.getState()
  const record = devPlugins[pluginId]
  if (!record) return

  // Stop watching before removing
  unwatchDevPlugin(pluginId)

  stopPluginBackgroundSafe(pluginId, 'dev')
  pluginRegistry.unregisterDevPlugin(pluginId)

  clearPluginHostState('dev', pluginId, { clearStorage: true })
  removeFromStore(pluginId)
}

// ─── Open Local Folder Dialog ─────────────────────────────────────────────────

/**
 * Open a folder picker dialog and return the selected path.
 * Returns null if user cancels.
 */
export async function pickLocalPluginFolder(): Promise<string | null> {
  const { acquireLauncherNativeDialogFocus } = await import('./launcherBlurGuard')
  const releaseFocus = acquireLauncherNativeDialogFocus()
  try {
    const { open } = await import('@tauri-apps/plugin-dialog')
    const result = await open({
      directory: true,
      multiple: false,
      title: hostText('plugin.selectFolderTitle'),
    })
    if (typeof result === 'string') return result
    return null
  } catch {
    return null
  } finally {
    releaseFocus()
  }
}

export async function pickPluginZipFile(): Promise<string | null> {
  const { acquireLauncherNativeDialogFocus } = await import('./launcherBlurGuard')
  const releaseFocus = acquireLauncherNativeDialogFocus()
  try {
    const { open } = await import('@tauri-apps/plugin-dialog')
    const result = await open({
      multiple: false,
      title: hostText('plugin.selectZipTitle'),
      filters: [{ name: hostText('plugin.zipFilterName'), extensions: ['zip'] }],
    })
    if (typeof result === 'string') return result
    return null
  } catch {
    return null
  } finally {
    releaseFocus()
  }
}

export function rejectSingleFileRemoteImport(url: string): void {
  try {
    const pathname = new URL(url).pathname.toLowerCase()
    if (/\.(js|ts)(?:$|\?)/.test(pathname)) {
      throw new Error('Remote single-file plugin import is no longer supported. Install a plugin directory or zip package instead.')
    }
  } catch (error) {
    if (error instanceof Error && error.message.includes('single-file plugin import')) throw error
  }
}

export async function importPluginZip(zipPath: string, destinationRoot?: string): Promise<InstalledPlugin> {
  const root = destinationRoot ?? await getInstalledPluginRoot()
  const folderPath = await invokeCommand<string>('install_plugin_zip', {
    zipPath,
    destinationRoot: root,
  })
  return installLocalPlugin(folderPath, { source: 'zip', sourceUrl: zipPath })
}

export async function importPluginZipUrl(sourceUrl: string, destinationRoot?: string): Promise<InstalledPlugin> {
  rejectSingleFileRemoteImport(sourceUrl)
  if (!isRemoteZipUrl(sourceUrl)) {
    throw new Error('Remote zip plugin import expects an http(s) .zip URL.')
  }
  const root = destinationRoot ?? await getInstalledPluginRoot()
  const folderPath = await invokeCommand<string>('install_plugin_zip_url', {
    url: sourceUrl,
    destinationRoot: root,
  })
  return installLocalPlugin(folderPath, { source: 'zip', sourceUrl })
}

export async function importLocalPluginDirectory(folderPath: string, destinationRoot?: string): Promise<InstalledPlugin> {
  const root = destinationRoot ?? await getInstalledPluginRoot()
  const installedFolderPath = await invokeCommand<string>('install_plugin_dir', {
    sourcePath: folderPath,
    destinationRoot: root,
  })
  return installLocalPlugin(installedFolderPath, { source: 'local', sourceUrl: folderPath })
}

function parseGithubDirectoryUrl(sourceUrl: string): {
  owner: string
  repo: string
  branch: string
  path: string
} {
  rejectSingleFileRemoteImport(sourceUrl)
  const url = new URL(sourceUrl)
  if (url.hostname !== 'github.com') {
    throw new Error('Only github.com directory URLs are supported for remote plugin import.')
  }

  const parts = url.pathname.split('/').filter(Boolean)
  const ref = url.searchParams.get('ref')
  const [owner, repo, marker, branch, ...rest] = parts
  if (!owner || !repo) {
    throw new Error('GitHub URL must include owner and repository.')
  }
  if (!marker) {
    return { owner, repo, branch: ref || 'main', path: '' }
  }
  if (marker !== 'tree') {
    throw new Error('Remote plugin import expects a GitHub repository or /tree/{branch}/{path} directory URL.')
  }
  if (ref) {
    // `/tree/feature/x/dir?ref=feature/x`: the ref names a slashed branch, so drop it from the path.
    const remainder = [branch, ...rest].filter(Boolean).join('/')
    if (remainder === ref) return { owner, repo, branch: ref, path: '' }
    const prefix = `${ref}/`
    return { owner, repo, branch: ref, path: remainder.startsWith(prefix) ? remainder.slice(prefix.length) : remainder }
  }
  return { owner, repo, branch: branch || 'main', path: rest.join('/') }
}

function githubRawFileUrls(sourceUrl: string, filePath: string, cacheBust = false): string[] {
  const target = parseGithubDirectoryUrl(sourceUrl)
  validatePackageRelativePath(filePath, 'GitHub plugin file path')
  const packagePath = [target.path, filePath].filter(Boolean).join('/')
  const encodedPath = packagePath.split('/').map(encodeURIComponent).join('/')
  const rawPath = [target.owner, target.repo, target.branch, encodedPath]
    .filter(Boolean)
    .map((part) => String(part).replace(/\/$/, ''))
    .join('/')
  const jsdelivrPath = `${target.owner}/${target.repo}@${target.branch}/${encodedPath}`
  const query = cacheBust ? `?t=${Date.now()}` : ''
  return REMOTE_GITHUB_RAW_BASE_URLS.map((base) => {
    const normalizedBase = base.replace(/\/$/, '')
    const path = normalizedBase.includes('cdn.jsdelivr.net') ? jsdelivrPath : rawPath
    return `${normalizedBase}/${path}${query}`
  })
}

async function fetchTextWithFallback(urls: string[]): Promise<string> {
  let lastError = ''
  for (const url of urls) {
    try {
      return await invokeCommand<string>('fetch_url', { url })
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
  }
  throw new Error(`All remote plugin metadata requests failed. Last error: ${lastError}`)
}

async function fetchGithubManifest(sourceUrl: string, cacheBust = false): Promise<ResolvedPluginManifest> {
  const raw = await fetchTextWithFallback(githubRawFileUrls(sourceUrl, 'manifest.json', cacheBust))
  const manifest = JSON.parse(raw) as Partial<PluginManifest>
  if (!manifest.pluginId) {
    throw new Error('Remote GitHub plugin manifest is missing pluginId')
  }
  return {
    pluginId: manifest.pluginId,
    displayName: manifest.displayName || manifest.pluginId,
    displayNameI18n: manifest.displayNameI18n,
    version: typeof manifest.version === 'string' && manifest.version.trim() ? manifest.version : '1.0.0',
    entry: 'index.*',
    capabilities: manifest.capabilities || [],
    permissions: manifest.permissions || [],
  }
}

export async function fetchGithubDirectory(sourceUrl: string, destinationRoot?: string): Promise<string> {
  const root = destinationRoot ?? await getInstalledPluginRoot()
  const target = parseGithubDirectoryUrl(sourceUrl)
  return invokeCommand<string>('fetch_github_directory', {
    ...target,
    destinationRoot: root,
  })
}

export async function importGithubDirectory(sourceUrl: string, destinationRoot?: string): Promise<InstalledPlugin> {
  const folderPath = await fetchGithubDirectory(sourceUrl, destinationRoot)
  return installLocalPlugin(folderPath, { source: 'github', sourceUrl })
}

export async function checkInstalledPluginUpdate(pluginId: string): Promise<InstalledPluginUpdateResult> {
  const { plugins, updatePluginMetadata } = usePluginStore.getState()
  const record = plugins[pluginId]
  if (!record) throw new Error(`Plugin "${pluginId}" is not installed`)
  if (record.source !== 'github' || !record.sourceUrl) {
    const result: InstalledPluginUpdateResult = { status: 'error', error: 'Only GitHub-installed plugins support update checks.' }
    updatePluginMetadata(pluginId, { update: { ...result, status: 'error', checkedAt: Date.now() } })
    return result
  }

  updatePluginMetadata(pluginId, { update: { status: 'checking', checkedAt: Date.now() } })
  try {
    const remote = await fetchGithubManifest(record.sourceUrl, true)
    if (remote.pluginId !== pluginId) {
      throw new Error(`Remote manifest pluginId mismatch: expected ${pluginId}, got ${remote.pluginId}`)
    }
    const hasUpdate = comparePluginVersions(remote.version, record.version) > 0
    const result: InstalledPluginUpdateResult = {
      status: hasUpdate ? 'available' : 'up-to-date',
      latestVersion: remote.version,
    }
    updatePluginMetadata(pluginId, {
      update: { status: result.status, latestVersion: remote.version, checkedAt: Date.now() },
    })
    return result
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    updatePluginMetadata(pluginId, {
      update: { status: 'error', error: message, checkedAt: Date.now() },
    })
    return { status: 'error', error: message }
  }
}

export async function updateInstalledPlugin(pluginId: string): Promise<InstalledPlugin> {
  const { plugins, updatePluginMetadata, updatePluginVersion } = usePluginStore.getState()
  const record = plugins[pluginId]
  if (!record) throw new Error(`Plugin "${pluginId}" is not installed`)
  if (record.source !== 'github' || !record.sourceUrl) {
    throw new Error('Only GitHub-installed plugins support one-click updates.')
  }

  const wasEnabled = record.status === 'enabled'
  const installedRoot = await getInstalledPluginRoot()
  const stagingPluginId = `.plugin-update-${pluginId}-${Date.now()}`
  const stagingRoot = joinPath(installedRoot, stagingPluginId)
  updatePluginMetadata(pluginId, { update: { status: 'checking', checkedAt: Date.now() } })

  try {
    if (wasEnabled) disablePlugin(pluginId)
    const remote = await fetchGithubManifest(record.sourceUrl, true)
    if (remote.pluginId !== pluginId) {
      throw new Error(`Remote manifest pluginId mismatch: expected ${pluginId}, got ${remote.pluginId}`)
    }
    const stagedFolder = await fetchGithubDirectory(record.sourceUrl, stagingRoot)
    const stagedSummary = await getPluginPackageSummary(stagedFolder)
    if (stagedSummary.pluginId !== pluginId) {
      throw new Error(`Remote manifest pluginId mismatch: expected ${pluginId}, got ${stagedSummary.pluginId}`)
    }
    await invokeCommand<void>('replace_plugin_dir', {
      sourcePath: stagedFolder,
      rootPath: installedRoot,
      pluginId,
    })
    const nextFolderPath = joinPath(installedRoot, pluginId)
    const nextSummary = await getPluginPackageSummary(nextFolderPath)
    updatePluginVersion(pluginId, nextSummary.version, nextSummary.entry, nextSummary.capabilities)
    updatePluginMetadata(pluginId, {
      displayName: nextSummary.displayName,
      displayNameI18n: nextSummary.displayNameI18n,
      permissions: nextSummary.permissions ?? [],
      folderPath: nextFolderPath,
      packagePath: nextFolderPath,
      source: 'github',
      sourceUrl: record.sourceUrl,
      update: { status: 'up-to-date', latestVersion: nextSummary.version, checkedAt: Date.now() },
    })
    if (wasEnabled) await enablePlugin(pluginId)
    return usePluginStore.getState().plugins[pluginId]
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    updatePluginMetadata(pluginId, { update: { status: 'error', error: message, checkedAt: Date.now() } })
    if (wasEnabled && usePluginStore.getState().plugins[pluginId]?.status !== 'enabled') {
      await enablePlugin(pluginId).catch(() => undefined)
    }
    throw error
  } finally {
    await invokeCommand<void>('remove_plugin_dir', {
      rootPath: installedRoot,
      pluginId: stagingPluginId,
    }).catch(() => undefined)
  }
}

export async function loadInstalledPluginsFromStore(): Promise<void> {
  const plugins = Object.values(usePluginStore.getState().plugins)
  for (const plugin of plugins) {
    try {
      await getPluginPackageSummary(plugin.folderPath)
      if (!samePluginActivationRecord(usePluginStore.getState().plugins[plugin.pluginId], plugin)) continue
      if (plugin.status === 'enabled' || plugin.status === 'loading') {
        await enablePlugin(plugin.pluginId)
      }
    } catch (error: unknown) {
      if (!samePluginActivationRecord(usePluginStore.getState().plugins[plugin.pluginId], plugin)) continue
      usePluginStore.getState().updatePluginStatus(
        plugin.pluginId,
        'error',
        error instanceof Error ? error.message : String(error),
      )
    }
  }
}

export async function listPluginDirs(path: string): Promise<PluginPackageSummary[]> {
  return invokeCommand<PluginPackageSummary[]>('list_plugin_dirs', { path })
}

export async function openPluginDir(path: string): Promise<void> {
  await invokeCommand<void>('open_plugin_dir', { path })
}
