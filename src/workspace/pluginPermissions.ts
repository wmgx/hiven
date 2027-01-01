import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import { translate, type Locale } from '../i18n/registry'
import type { PluginPermission, PluginPermissionGrant, PluginPermissionSnapshot } from './pluginTypes'
import type { PluginSettingsSource } from './pluginSettingsStore'
import { attachCrossWindowStorageSync, readPersistedZustandState } from './crossWindowPersist'

export const ALL_PLUGIN_PERMISSIONS: readonly PluginPermission[] = [
  'clipboard.read',
  'clipboard.write',
  'clipboard.watch',
  'clipboard.image',
  'clipboard.files',
  'clipboard.history',
  'storage.private',
  'storage.blob',
  'app.discover',
  'app.launch',
  'globalShortcut.register',
  'accessibility.paste',
  'network.request',
  'context.foreground-app',
  'desktop.windows',
  'desktop.processes',
  'shell.run',
  'ai.use',
]

export type PluginPermissionStore = Record<PluginSettingsSource, Record<string, Partial<Record<PluginPermission, PluginPermissionGrant>>>>

type PluginPermissionStoreState = {
  permissions: PluginPermissionStore
  version: number
  grantPermissions: (source: PluginSettingsSource, pluginId: string, permissions: readonly PluginPermission[]) => void
  revokePermissions: (source: PluginSettingsSource, pluginId: string, permissions: readonly PluginPermission[]) => void
  clearPluginPermissions: (source: PluginSettingsSource, pluginId: string) => void
}

function emptyPermissionStore(): PluginPermissionStore {
  return {
    builtin: {},
    installed: {},
    dev: {},
  }
}

const PLUGIN_PERMISSIONS_KEY = 'hiven-plugin-permissions'

function normalizePermissionStore(
  persisted: unknown,
  fallback?: PluginPermissionStore,
): PluginPermissionStore {
  const merged = emptyPermissionStore()
  if (!persisted || typeof persisted !== 'object') return fallback ?? merged
  const raw = persisted as Partial<PluginPermissionStore>
  for (const source of Object.keys(merged) as PluginSettingsSource[]) {
    const records = raw[source]
    merged[source] = records && typeof records === 'object' && !Array.isArray(records)
      ? records
      : (fallback ? fallback[source] : {})
  }
  return merged
}

function permissionStoresEqual(left: PluginPermissionStore, right: PluginPermissionStore): boolean {
  if (left === right) return true
  try {
    return JSON.stringify(left) === JSON.stringify(right)
  } catch {
    return false
  }
}

/** Read at write time so a stale window cannot overwrite grants or revocations made elsewhere. */
function latestPermissions(current: PluginPermissionStore): PluginPermissionStore {
  const persisted = readPersistedZustandState<PluginPermissionStoreState>(PLUGIN_PERMISSIONS_KEY)?.permissions
  if (!persisted || typeof persisted !== 'object') return current
  return normalizePermissionStore(persisted, current)
}

export const usePluginPermissionStore = create<PluginPermissionStoreState>()(
  persist(
    (set) => ({
      permissions: emptyPermissionStore(),
      version: 0,
      grantPermissions: (source, pluginId, permissions) =>
        set((state) => {
          const base = latestPermissions(state.permissions)
          const current = base[source][pluginId] ?? {}
          const now = Date.now()
          const nextPluginPermissions = { ...current }
          for (const permission of permissions) {
            nextPluginPermissions[permission] = { granted: true, grantedAt: now }
          }
          return {
            permissions: {
              ...base,
              [source]: {
                ...base[source],
                [pluginId]: nextPluginPermissions,
              },
            },
            version: state.version + 1,
          }
        }),
      revokePermissions: (source, pluginId, permissions) =>
        set((state) => {
          const base = latestPermissions(state.permissions)
          const current = base[source][pluginId] ?? {}
          const now = Date.now()
          const nextPluginPermissions = { ...current }
          for (const permission of permissions) {
            nextPluginPermissions[permission] = { granted: false, deniedAt: now }
          }
          return {
            permissions: {
              ...base,
              [source]: {
                ...base[source],
                [pluginId]: nextPluginPermissions,
              },
            },
            version: state.version + 1,
          }
        }),
      clearPluginPermissions: (source, pluginId) =>
        set((state) => {
          const base = latestPermissions(state.permissions)
          if (!base[source][pluginId]) return base === state.permissions ? state : { permissions: base }
          const nextSourcePermissions = { ...base[source] }
          delete nextSourcePermissions[pluginId]
          return {
            permissions: {
              ...base,
              [source]: nextSourcePermissions,
            },
            version: state.version + 1,
          }
        }),
    }),
    {
      name: PLUGIN_PERMISSIONS_KEY,
      partialize: (state) => ({ permissions: state.permissions }),
      merge: (persisted, current) => {
        const nextPermissions = normalizePermissionStore(
          (persisted as Partial<PluginPermissionStoreState> | undefined)?.permissions,
        )
        if (permissionStoresEqual(current.permissions, nextPermissions)) return current
        return {
          ...current,
          permissions: nextPermissions,
          version: current.version + 1,
        }
      },
    },
  ),
)

// Rehydrate updates permissions and bumps version in memory via merge without echoing to storage.
attachCrossWindowStorageSync(PLUGIN_PERMISSIONS_KEY, usePluginPermissionStore.persist)

/**
 * Permissions that first-party / builtin plugins still must not auto-receive.
 * User approval (or an explicit grant record) is always required.
 */
export const BUILTIN_PERMISSION_DENYLIST: ReadonlySet<PluginPermission> = new Set([
  'shell.run',
])

/**
 * Resolve effective grants for a plugin.
 *
 * Semantics (least privilege):
 * - undeclared permission → always denied (even if a stale grant exists in storage)
 * - declared, explicit store grant/deny → wins
 * - declared, no user decision → denied for installed/dev; auto-grant for builtin
 *   unless on BUILTIN_PERMISSION_DENYLIST
 *
 * This is an API convention for trusted plugins, not a sandbox boundary.
 */
export function getPluginPermissionSnapshot(
  source: PluginSettingsSource,
  pluginId: string,
  requestedPermissions: readonly PluginPermission[] = [],
): PluginPermissionSnapshot {
  const stored = usePluginPermissionStore.getState().permissions[source][pluginId] ?? {}
  const declared = new Set(requestedPermissions)
  const snapshot = {} as PluginPermissionSnapshot
  for (const permission of ALL_PLUGIN_PERMISSIONS) {
    if (!declared.has(permission)) {
      snapshot[permission] = { granted: false }
      continue
    }
    const explicit = stored[permission]
    if (explicit) {
      snapshot[permission] = explicit
      continue
    }
    // Declared but no user decision yet.
    if (source === 'builtin' && !BUILTIN_PERMISSION_DENYLIST.has(permission)) {
      snapshot[permission] = { granted: true }
      continue
    }
    snapshot[permission] = { granted: false }
  }
  return snapshot
}

export function missingPluginPermissions(
  snapshot: PluginPermissionSnapshot,
  required: readonly PluginPermission[],
): PluginPermission[] {
  return required.filter((permission) => !snapshot[permission]?.granted)
}

export function requirePluginPermissions(
  snapshot: PluginPermissionSnapshot,
  required: readonly PluginPermission[],
): void {
  const missing = missingPluginPermissions(snapshot, required)
  if (missing.length === 0) return
  throw new Error(`Plugin permission required: ${missing.join(', ')}`)
}

export function describePluginPermission(permission: PluginPermission, locale: Locale): string {
  const key = `permission.${permission}`
  const translated = translate(locale, 'workspace', key)
  return translated && translated !== key ? translated : permission
}
