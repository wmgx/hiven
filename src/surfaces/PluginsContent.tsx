import './PluginsContent.css'
import { useEffect, useMemo, useState } from 'react'
import {
  AlertTriangle,
  ChevronRight,
  MoreHorizontal,
  Package,
  Settings,
} from 'lucide-react'
import { t } from '../i18n'
import { Menu } from '../ui/Menu'
import { Switch } from '../ui/controls'
import { useAppStore } from '../store'
import { EmptyState } from '../ui/EmptyState'
import { PluginsToolbar } from './plugins/PluginsToolbar'
import { hasTauriBridge } from '../utils/runtimeEnv'
import { usePluginPermissionStore } from '../workspace/pluginPermissions'
import { usePluginRegistryVersion } from '../workspace/pluginRegistry'
import {
  isPluginZipUrl,
  pickLocalPluginFolder,
  pickPluginZipFile,
  rejectSingleFileRemoteImport,
  type PluginPackageSummary,
} from '../workspace/pluginRuntime'
import { runLauncherTask } from '../workspace/settingsLauncherTasks'
import { usePluginStore } from '../workspace/pluginStore'
import { usePluginSurfaceShortcutStore } from '../workspace/pluginSurfaceShortcuts'
import type { DevPlugin, InstalledPlugin } from '../workspace/pluginTypes'
import { PluginRemoteImportModal } from './plugins/PluginRemoteImportModal'
import { PluginDetailDrawer } from './plugins/PluginDetailDrawer'
import { PluginRowIcon, PluginsListSkeleton } from './plugins/PluginRowVisuals'
import {
  buildPluginDetailRows,
  getMissingPermissions,
  getPluginDetailDescription,
  hasPluginSettings,
  isPluginEnabled,
  kindTag,
  mergeInstalledPluginCatalog,
  openPluginsSurfaceSettings,
  surfaceShortcutHintForPlugin,
  syncPluginDirectoryCatalog,
  type BusyMap,
  type ErrorMap,
  type PluginDetailRow,
} from './plugins/pluginCatalogModel'

export type PluginsContentProps = Record<string, never>

export function PluginsContent(_props: PluginsContentProps = {}) {
  void _props
  const locale = useAppStore((s) => s.locale)
  const pluginRegistryVersion = usePluginRegistryVersion()
  const pluginSurfaceShortcuts = usePluginSurfaceShortcutStore((s) => s.shortcuts)
  const pluginPermissionVersion = usePluginPermissionStore((s) => s.version)
  const plugins = usePluginStore((s) => s.plugins)
  const devPlugins = usePluginStore((s) => s.devPlugins)
  const [query, setQuery] = useState('')
  const [kindFilter, setKindFilter] = useState<'all' | 'builtin' | 'installed' | 'dev'>('all')
  const [builtinPlugins, setBuiltinPlugins] = useState<PluginPackageSummary[]>([])
  const [installedPackages, setInstalledPackages] = useState<PluginPackageSummary[]>([])
  const [directoryLoading, setDirectoryLoading] = useState(true)
  const [busy, setBusy] = useState<BusyMap>({})
  const [errors, setErrors] = useState<ErrorMap>({})
  const [listError, setListError] = useState('')
  const [remoteUrl, setRemoteUrl] = useState('')
  const [remoteOpen, setRemoteOpen] = useState(false)
  const [updateStatus, setUpdateStatus] = useState<'idle' | 'done'>('idle')
  const [pendingDangerKey, setPendingDangerKey] = useState<string | null>(null)
  const [expandedKey, setExpandedKey] = useState<string | null>(null)
  const [recordingSurfaceKey, setRecordingSurfaceKey] = useState<string | null>(null)
  const grantPermissions = usePluginPermissionStore((s) => s.grantPermissions)
  const setSurfaceShortcut = usePluginSurfaceShortcutStore((s) => s.setShortcut)
  const clearSurfaceShortcut = usePluginSurfaceShortcutStore((s) => s.clearShortcut)

  const installedList = useMemo(() => {
    void pluginRegistryVersion
    return mergeInstalledPluginCatalog(plugins, installedPackages)
  }, [pluginRegistryVersion, plugins, installedPackages])

  const devList = useMemo(() => {
    void pluginRegistryVersion
    return Object.values(devPlugins).filter(Boolean)
  }, [devPlugins, pluginRegistryVersion])

  const normalizedQuery = query.trim().toLowerCase()

  useEffect(() => {
    let cancelled = false
    async function loadDirectoryPlugins() {
      setDirectoryLoading(true)
      try {
        setListError('')
        const synced = await syncPluginDirectoryCatalog(() => cancelled)
        if (!cancelled && synced) {
          setBuiltinPlugins(synced.builtinPlugins)
          setInstalledPackages(synced.installedPackages)
        }
      } catch (error) {
        if (!cancelled) {
          setInstalledPackages([])
          setListError(error instanceof Error ? error.message : String(error))
        }
      } finally {
        if (!cancelled) setDirectoryLoading(false)
      }
    }
    void loadDirectoryPlugins()
    return () => { cancelled = true }
  }, [updateStatus])

  const allPluginDetailRows = useMemo<PluginDetailRow[]>(() => {
    void pluginPermissionVersion
    void pluginRegistryVersion
    return buildPluginDetailRows({
      builtinPlugins,
      installedList,
      devList,
      normalizedQuery,
      locale,
      busy,
      errors,
    })
  }, [builtinPlugins, busy, devList, errors, installedList, locale, normalizedQuery, pluginPermissionVersion, pluginRegistryVersion])

  const pluginDetailRows = useMemo(
    () => (kindFilter === 'all' ? allPluginDetailRows : allPluginDetailRows.filter((row) => row.kind === kindFilter)),
    [allPluginDetailRows, kindFilter],
  )

  const filterCounts = useMemo(() => ({
    all: allPluginDetailRows.length,
    builtin: allPluginDetailRows.filter((row) => row.kind === 'builtin').length,
    installed: allPluginDetailRows.filter((row) => row.kind === 'installed').length,
    dev: allPluginDetailRows.filter((row) => row.kind === 'dev').length,
  }), [allPluginDetailRows])

  const setItemBusy = (key: string, value: boolean) =>
    setBusy((prev) => ({ ...prev, [key]: value }))
  const setItemError = (key: string, message: string) =>
    setErrors((prev) => ({ ...prev, [key]: message }))
  const clearItemError = (key: string) =>
    setErrors((prev) => {
      const next = { ...prev }
      delete next[key]
      return next
    })

  const reloadDirectoryPlugins = () =>
    setUpdateStatus((status) => status === 'idle' ? 'done' : 'idle')

  async function runTask(key: string, task: () => Promise<void>) {
    if (!hasTauriBridge()) {
      setItemError(key, t(locale, 'scripts.desktopRequired'))
      return
    }
    setItemBusy(key, true)
    clearItemError(key)
    try {
      await task()
    } catch (error) {
      console.warn('Plugin action failed', error)
      setItemError(key, t(locale, 'scripts.pluginActionFailed'))
    } finally {
      setItemBusy(key, false)
    }
  }

  function runNow(key: string, task: () => Promise<void>) {
    clearItemError(key)
    task().catch((error) => {
      console.warn('Plugin action failed', error)
      setItemError(key, t(locale, 'scripts.pluginActionFailed'))
    })
  }

  async function handleInstallDirectory() {
    const folder = await pickLocalPluginFolder()
    if (!folder) return
    await runTask('_install-folder', async () => {
      await runLauncherTask('plugin.import-folder', folder)
    })
  }

  async function handleInstallZip() {
    const zipPath = await pickPluginZipFile()
    if (!zipPath) return
    await runTask('_install-zip', async () => {
      await runLauncherTask('plugin.import-zip', zipPath)
    })
  }

  async function handleRemoteInstall() {
    const url = remoteUrl.trim()
    if (!url) return
    await runTask('_remote', async () => {
      rejectSingleFileRemoteImport(url)
      if (isPluginZipUrl(url)) {
        await runLauncherTask('plugin.import-zip-url', url)
      } else {
        await runLauncherTask('plugin.import-github', url)
      }
      setRemoteOpen(false)
      setRemoteUrl('')
    })
  }

  function handleToggleEnabled(row: PluginDetailRow) {
    if (row.kind === 'builtin') return
    const key = row.kind === 'dev' ? `dev:${row.pluginId}` : row.pluginId
    if (isPluginEnabled(row)) {
      runNow(key, () => runLauncherTask('plugin.disable', row.pluginId))
    } else {
      void runTask(key, () => runLauncherTask('plugin.enable', row.pluginId))
    }
  }

  function getDropdownMenuItems(row: PluginDetailRow) {
    const key = row.kind === 'dev' ? `dev:${row.pluginId}` : row.pluginId
    const items: {
      label: string
      danger?: boolean
      confirmKey?: string
      confirmLabel?: string
      action: () => void
    }[] = []

    if (row.kind === 'builtin') return items

    if (row.kind === 'installed') {
      const plugin = row.plugin as InstalledPlugin
      items.push({
        label: isPluginEnabled(row) ? t(locale, 'scripts.actionDisable') : t(locale, 'scripts.actionEnable'),
        action: () => {
          if (isPluginEnabled(row)) runNow(key, () => runLauncherTask('plugin.disable', plugin.pluginId))
          else void runTask(key, () => runLauncherTask('plugin.enable', plugin.pluginId))
        },
      })
      items.push({
        label: t(locale, 'scripts.actionReload'),
        action: () => void runTask(key, () => runLauncherTask('plugin.reload', plugin.pluginId)),
      })
      if (plugin.source === 'github') {
        items.push({
          label: t(locale, 'scripts.actionCheckPluginUpdate'),
          action: () => void runTask(`${key}:check-update`, () => runLauncherTask('plugin.check-update', plugin.pluginId)),
        })
      }
      if (plugin.source === 'github' && plugin.update?.status === 'available') {
        items.push({
          label: t(locale, 'scripts.actionUpdatePlugin').replace('{version}', plugin.update.latestVersion || ''),
          action: () => void runTask(`${key}:update`, () => runLauncherTask('plugin.update', plugin.pluginId)),
        })
      }
      items.push({
        label: t(locale, 'scripts.actionUninstall'),
        danger: true,
        confirmKey: `${key}:uninstall`,
        confirmLabel: t(locale, 'scripts.actionUninstallConfirm'),
        action: () => void runTask(key, async () => {
          await runLauncherTask('plugin.uninstall', plugin.pluginId)
          reloadDirectoryPlugins()
        }),
      })
      return items
    }

    const plugin = row.plugin as DevPlugin
    items.push({
      label: t(locale, 'scripts.actionOpenExternal'),
      action: () => void runTask(key, () => runLauncherTask('plugin.open-folder', plugin.folderPath)),
    })
    items.push({
      label: plugin.watching ? t(locale, 'scripts.actionStopWatching') : t(locale, 'scripts.actionWatchDev'),
      action: () => {
        if (plugin.watching) runNow(key, () => runLauncherTask('plugin.dev-unwatch', plugin.pluginId))
        else void runTask(key, () => runLauncherTask('plugin.dev-watch', plugin.pluginId))
      },
    })
    items.push({
      label: t(locale, 'scripts.actionReloadDev'),
      action: () => void runTask(key, () => runLauncherTask('plugin.dev-reload', plugin.pluginId)),
    })
    items.push({
      label: t(locale, 'scripts.actionRemoveDev'),
      danger: true,
      confirmKey: `${key}:remove-dev`,
      confirmLabel: t(locale, 'scripts.actionRemoveDevConfirm'),
      action: () => runNow(key, () => runLauncherTask('plugin.dev-remove', plugin.pluginId)),
    })
    return items
  }

  function rowMenuItems(row: PluginDetailRow) {
    return getDropdownMenuItems(row).map((item, index) => {
      const isPending = Boolean(item.confirmKey && pendingDangerKey === item.confirmKey)
      return {
        key: `${row.key}-${index}`,
        label: isPending ? (item.confirmLabel ?? item.label) : item.label,
        danger: item.danger,
        closeOnClick: !item.confirmKey || isPending,
        onSelect: () => {
          if (item.confirmKey) {
            if (pendingDangerKey === item.confirmKey) {
              setPendingDangerKey(null)
              item.action()
            } else {
              setPendingDangerKey(item.confirmKey)
            }
            return
          }
          setPendingDangerKey(null)
          item.action()
        },
      }
    })
  }

  function renderRow(row: PluginDetailRow) {
    const shortcutHint = surfaceShortcutHintForPlugin(row.pluginId, row.settingsSource, pluginSurfaceShortcuts)
    const showToggle = row.kind !== 'builtin'
    const showGear = hasPluginSettings(row)
    const menuItems = getDropdownMenuItems(row)
    const showMenu = menuItems.length > 0
    const description = getPluginDetailDescription(row.pluginId, row.settingsSource, locale)
    const missingCount = getMissingPermissions(row.pluginId, row.settingsSource).length
    const isExpanded = expandedKey === row.key

    return (
      <div
        key={row.key}
        className={`plugins-row-wrapper ${isExpanded ? 'is-expanded' : ''} ${row.error ? 'plugins-row-wrapper--error' : ''}`}
      >
        <div
          className="plugins-row"
          role="button"
          tabIndex={0}
          aria-expanded={isExpanded}
          onClick={() => setExpandedKey((prev) => (prev === row.key ? null : row.key))}
          onKeyDown={(event) => {
            if (event.target !== event.currentTarget) return
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              setExpandedKey((prev) => (prev === row.key ? null : row.key))
            }
          }}
        >
          <PluginRowIcon pluginId={row.pluginId} title={row.title} loading={row.loading} />

          <div className="plugins-row-text">
            <div className="plugins-row-title-line">
              <span className="plugins-row-name">{row.title}</span>
              <span className={`plugins-row-kind-tag plugins-row-kind-tag--${row.kind}`}>{kindTag(row.kind, locale)}</span>
            </div>
            {description && description.trim() !== row.title.trim() && <div className="plugins-row-desc">{description}</div>}
          </div>

          <div className="plugins-row-controls" onClick={(event) => event.stopPropagation()}>
            {missingCount > 0 && (
              <span className="plugins-warn-pill">
                {t(locale, 'scripts.permissionsPendingCount').replace('{count}', String(missingCount))}
              </span>
            )}
            {shortcutHint && <kbd className="plugins-shortcut-badge">{shortcutHint}</kbd>}
            {showToggle && (
              <Switch
                className="is-compact"
                checked={isPluginEnabled(row)}
                aria-label={isPluginEnabled(row) ? t(locale, 'scripts.actionDisable') : t(locale, 'scripts.actionEnable')}
                onCheckedChange={(checked) => {
                  if (checked !== isPluginEnabled(row)) handleToggleEnabled(row)
                }}
              />
            )}
            {showGear && (
              <button
                type="button"
                className="plugins-icon-btn"
                title={t(locale, 'scripts.settings')}
                aria-label={t(locale, 'scripts.settings')}
                onClick={() => openPluginsSurfaceSettings(row.pluginId, row.settingsSource)}
              >
                <Settings size={14} />
              </button>
            )}
            {showMenu && (
              <Menu
                align="end"
                onOpenChange={(open) => { if (!open) setPendingDangerKey(null) }}
                trigger={
                  <button type="button" className="plugins-icon-btn" title={t(locale, 'scripts.moreActions')} aria-label={t(locale, 'scripts.moreActions')}>
                    <MoreHorizontal size={14} />
                  </button>
                }
                items={rowMenuItems(row)}
              />
            )}
            <ChevronRight size={14} className={`plugins-row-chevron${isExpanded ? ' is-open' : ''}`} aria-hidden="true" />
          </div>
        </div>
        {isExpanded && (
          <PluginDetailDrawer
            row={row}
            locale={locale}
            errors={errors}
            pluginSurfaceShortcuts={pluginSurfaceShortcuts}
            recordingSurfaceKey={recordingSurfaceKey}
            onSetRecordingSurfaceKey={setRecordingSurfaceKey}
            onGrantPermissions={grantPermissions}
            onSetSurfaceShortcut={setSurfaceShortcut}
            onClearSurfaceShortcut={clearSurfaceShortcut}
          />
        )}
      </div>
    )
  }

  return (
    <div className="plugins-content-inner">
      <PluginsToolbar
        locale={locale}
        query={query}
        onQueryChange={setQuery}
        directoryLoading={directoryLoading}
        kindFilter={kindFilter}
        onKindFilterChange={setKindFilter}
        filterCounts={filterCounts}
        hasDevPlugins={devList.length > 0}
        onOpenRemote={() => setRemoteOpen(true)}
        onInstallZip={() => { void handleInstallZip() }}
        onInstallDirectory={() => { void handleInstallDirectory() }}
      />

      {listError && (
        <div className="plugins-error-banner">
          <AlertTriangle size={12} />
          <span title={listError}>{t(locale, 'scripts.loadPluginsFailed')}</span>
          <button type="button" className="plugins-drawer-link" onClick={reloadDirectoryPlugins}>
            {t(locale, 'scripts.retry')}
          </button>
        </div>
      )}

      <div className="plugins-list">
        {directoryLoading ? (
          <PluginsListSkeleton label={t(locale, 'scripts.loadingPlugins')} />
        ) : pluginDetailRows.length === 0 ? (
          <EmptyState
            className="plugins-empty"
            testId="plugins-empty-well"
            icon={<Package size={28} strokeWidth={1.5} />}
            title={normalizedQuery ? t(locale, 'scripts.noResults') : t(locale, 'scripts.emptyPlugins')}
            hint={normalizedQuery ? t(locale, 'scripts.emptySearchHint') : undefined}
          />
        ) : (
          pluginDetailRows.map(renderRow)
        )}
      </div>

      {(errors['_install-folder'] || errors['_install-zip'] || errors['_dev-folder'] || errors['_new-plugin']) && (
        <div className="plugins-error-banner">
          <AlertTriangle size={12} />
          {errors['_install-folder'] || errors['_install-zip'] || errors['_dev-folder'] || errors['_new-plugin']}
        </div>
      )}

      <PluginRemoteImportModal
        open={remoteOpen}
        busy={Boolean(busy['_remote'])}
        url={remoteUrl}
        error={errors['_remote']}
        locale={locale}
        onUrlChange={(next) => {
          setRemoteUrl(next)
          clearItemError('_remote')
        }}
        onClose={() => setRemoteOpen(false)}
        onConfirm={() => { void handleRemoteInstall() }}
      />
    </div>
  )
}
