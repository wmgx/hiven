import { ShortcutRecorder } from '../../components/ShortcutRecorder'
import { t, type Locale } from '../../i18n'
import { localized, type PluginSurfaceOpenTarget } from '../../store'
import { formatPluginShortcutLabel } from '../../utils/formatPluginShortcutLabel'
import { describePluginPermission } from '../../workspace/pluginPermissions'
import { requestOpenPluginSurfaceTool } from '../../workspace/pluginSurfaceOpenRequest'
import {
  pluginSurfaceShortcutKey,
  type PluginSurfaceShortcut,
} from '../../workspace/pluginSurfaceShortcuts'
import type { PluginSettingsSource } from '../../workspace/pluginSettingsStore'
import type { PluginPermission } from '../../workspace/pluginTypes'
import {
  getGrantedPermissionCount,
  getMissingPermissions,
  getRequestedPermissions,
  kindTag,
  pluginDetailStatusKey,
  primarySurfaceForPlugin,
  shortcutBindableSurfaces,
  type ErrorMap,
  type PluginDetailRow,
} from './pluginCatalogModel'

export function PluginDetailDrawer({
  row,
  locale,
  errors,
  pluginSurfaceShortcuts,
  recordingSurfaceKey,
  onSetRecordingSurfaceKey,
  onGrantPermissions,
  onSetSurfaceShortcut,
  onClearSurfaceShortcut,
}: {
  row: PluginDetailRow
  locale: Locale
  errors: ErrorMap
  pluginSurfaceShortcuts: Record<string, PluginSurfaceShortcut>
  recordingSurfaceKey: string | null
  onSetRecordingSurfaceKey: (key: string | null) => void
  onGrantPermissions: (source: PluginSettingsSource, pluginId: string, permissions: PluginPermission[]) => void
  onSetSurfaceShortcut: (target: PluginSurfaceOpenTarget, accelerator: string) => void
  onClearSurfaceShortcut: (target: PluginSurfaceOpenTarget) => void
}) {
  const missing = getMissingPermissions(row.pluginId, row.settingsSource)
  const requested = getRequestedPermissions(row.pluginId, row.settingsSource)
  const grantedCount = getGrantedPermissionCount(row.pluginId, row.settingsSource)
  const surfaces = shortcutBindableSurfaces(row.pluginId, row.settingsSource)
  const primarySurface = primarySurfaceForPlugin(row.pluginId, row.settingsSource)
  const statusKey = pluginDetailStatusKey(row)

  return (
    <div className="plugins-drawer" onClick={(event) => event.stopPropagation()}>
      <div className="plugins-drawer-inner">
        <div className="plugins-drawer-line">
          <div className="plugins-drawer-label">{t(locale, 'scripts.drawerPermissions')}</div>
          <div className="plugins-drawer-value">
            {requested.length === 0 ? (
              <span>{t(locale, 'scripts.permissionsNone')}</span>
            ) : (
              <>
                {missing.map((permission) => (
                  <span key={permission} className="plugins-drawer-shortcut-group">
                    <span className="plugins-drawer-perm-label">{describePluginPermission(permission, locale)}</span>
                    <button
                      type="button"
                      className="plugins-drawer-link"
                      onClick={() => onGrantPermissions(row.settingsSource, row.pluginId, [permission])}
                    >
                      {t(locale, 'scripts.permissionsGrant')}
                    </button>
                  </span>
                ))}
                {missing.length > 1 && (
                  <button
                    type="button"
                    className="plugins-drawer-link"
                    onClick={() => onGrantPermissions(row.settingsSource, row.pluginId, missing)}
                  >
                    {t(locale, 'scripts.permissionsGrantAll')}
                  </button>
                )}
                {missing.length === 0 ? (
                  <span>{t(locale, 'scripts.permissionsAllGranted')}</span>
                ) : grantedCount > 0 ? (
                  <span>
                    {t(locale, 'scripts.permissionsGrantedCount').replace('{count}', String(grantedCount))}
                  </span>
                ) : null}
              </>
            )}
          </div>
        </div>

        <div className="plugins-drawer-line">
          <div className="plugins-drawer-label">{t(locale, 'scripts.surfaceShortcutTitle')}</div>
          <div className="plugins-drawer-value">
            {surfaces.length === 0 ? (
              <span>—</span>
            ) : (
              surfaces.map((surface) => {
                const target = { source: row.settingsSource, pluginId: row.pluginId, surfaceId: surface.id }
                const surfaceKey = pluginSurfaceShortcutKey(target)
                const shortcut = pluginSurfaceShortcuts[surfaceKey]
                const title = localized(surface.title, surface.titleI18n, locale)
                const isRecording = recordingSurfaceKey === surfaceKey
                return (
                  <div key={surface.id} className="plugins-drawer-shortcut-group">
                    <span>{title}</span>
                    {shortcut?.accelerator && (
                      <kbd className="plugins-shortcut-badge">{formatPluginShortcutLabel(shortcut.accelerator)}</kbd>
                    )}
                    {(shortcut?.registrationStatus === 'conflict' || shortcut?.registrationStatus === 'failed') && (
                      <span className="plugins-drawer-error" role="status">
                        {t(locale, shortcut.registrationStatus === 'conflict'
                          ? 'settings.hotkeyShortcutConflict'
                          : 'settings.hotkeyRegistrationRetry')}
                      </span>
                    )}
                    {isRecording ? (
                      <div className="plugins-drawer-shortcut-record">
                        <ShortcutRecorder
                          autoStart
                          value={shortcut?.accelerator
                            ? { kind: 'accelerator', accelerator: shortcut.accelerator }
                            : { kind: 'disabled' }}
                          emptyLabel={t(locale, 'scripts.surfaceBindShortcut')}
                          onRecord={(value) => {
                            if (value.kind === 'accelerator') {
                              onSetSurfaceShortcut(target, value.accelerator)
                            }
                            onSetRecordingSurfaceKey(null)
                          }}
                          onClear={() => {
                            onClearSurfaceShortcut(target)
                            onSetRecordingSurfaceKey(null)
                          }}
                          onCancel={() => onSetRecordingSurfaceKey(null)}
                        />
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="plugins-drawer-link"
                        onClick={() => onSetRecordingSurfaceKey(surfaceKey)}
                      >
                        {shortcut?.accelerator
                          ? t(locale, 'scripts.surfaceRerecordShortcut')
                          : t(locale, 'scripts.surfaceBindShortcut')}
                      </button>
                    )}
                    {primarySurface?.id === surface.id && (
                      <button
                        type="button"
                        className="plugins-drawer-link"
                        onClick={() => void requestOpenPluginSurfaceTool(target)}
                      >
                        {t(locale, 'scripts.surfaceOpen')}
                      </button>
                    )}
                  </div>
                )
              })
            )}
          </div>
        </div>

        <div className="plugins-drawer-line">
          <div className="plugins-drawer-label">{t(locale, 'scripts.drawerAbout')}</div>
          <div className="plugins-drawer-value">
            {row.error ? (
              <span className="plugins-drawer-error" title={row.error}>
                {errors[row.key] || t(locale, 'scripts.pluginUnavailable')}
              </span>
            ) : (
              <>
                <span className={`plugins-drawer-status-dot ${statusKey}`} />
                <span>{row.status}</span>
                <span className="plugins-drawer-version">v{row.version}</span>
                <span>·</span>
                <span>{kindTag(row.kind, locale)}</span>
                {row.folderPath && (
                  <span className="plugins-drawer-path" title={row.folderPath}>{row.folderPath}</span>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
