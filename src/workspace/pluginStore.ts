/**
 * hiven Plugin System - Plugin Store
 * Zustand store for installed plugin state (persisted) and dev plugin state (session-only).
 */

import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { InstalledPlugin, DevPlugin, InstalledPluginStatus } from './pluginTypes'
import { attachCrossWindowStorageSync, readPersistedZustandState } from './crossWindowPersist'

const PLUGINS_STORAGE_KEY = 'hiven-plugins'

function normalizeInstalledPlugins(
  persisted: unknown,
  fallback: Record<string, InstalledPlugin> = {},
): Record<string, InstalledPlugin> {
  if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted)) return fallback
  return persisted as Record<string, InstalledPlugin>
}

function installedPluginsEqual(
  left: Record<string, InstalledPlugin>,
  right: Record<string, InstalledPlugin>,
): boolean {
  if (left === right) return true
  try {
    return JSON.stringify(left) === JSON.stringify(right)
  } catch {
    return false
  }
}

/** Read at write time so a stale window cannot overwrite concurrent installs/uninstalls. */
function latestInstalledPlugins(current: Record<string, InstalledPlugin>): Record<string, InstalledPlugin> {
  const persisted = readPersistedZustandState<PluginStoreState>(PLUGINS_STORAGE_KEY)?.plugins
  return persisted !== undefined ? normalizeInstalledPlugins(persisted, current) : current
}

// ─── Store Interface ──────────────────────────────────────────────────────────

interface PluginStoreState {
  /** Installed (production) plugins - persisted */
  plugins: Record<string, InstalledPlugin>

  /** Dev (side-loaded) plugins - session-scoped, NOT persisted */
  devPlugins: Record<string, DevPlugin>

  // ─── Production Plugin Actions ──────────────────────────────────────────────

  installPlugin: (plugin: InstalledPlugin) => void
  updatePluginStatus: (pluginId: string, status: InstalledPluginStatus, error?: string) => void
  updatePluginVersion: (pluginId: string, version: string, entry: string, capabilities: string[]) => void
  updatePluginMetadata: (pluginId: string, patch: Partial<InstalledPlugin>) => void
  uninstallPlugin: (pluginId: string) => void

  // ─── Dev Plugin Actions ─────────────────────────────────────────────────────

  addDevPlugin: (plugin: DevPlugin) => void
  updateDevPluginStatus: (pluginId: string, status: 'active' | 'error', error?: string) => void
  updateDevPluginWatching: (pluginId: string, watching: boolean) => void
  removeDevPlugin: (pluginId: string) => void
}

// ─── Store Implementation ─────────────────────────────────────────────────────

export const usePluginStore = create<PluginStoreState>()(
  persist(
    (set) => ({
      plugins: {},
      devPlugins: {},

      installPlugin: (plugin) =>
        set((state) => {
          const base = latestInstalledPlugins(state.plugins)
          return { plugins: { ...base, [plugin.pluginId]: plugin } }
        }),

      updatePluginStatus: (pluginId, status, error) =>
        set((state) => {
          const base = latestInstalledPlugins(state.plugins)
          const plugin = base[pluginId]
          if (!plugin) return base === state.plugins ? state : { plugins: base }
          return {
            plugins: {
              ...base,
              [pluginId]: { ...plugin, status, error },
            },
          }
        }),

      updatePluginVersion: (pluginId, version, entry, capabilities) =>
        set((state) => {
          const base = latestInstalledPlugins(state.plugins)
          const plugin = base[pluginId]
          if (!plugin) return base === state.plugins ? state : { plugins: base }
          return {
            plugins: {
              ...base,
              [pluginId]: { ...plugin, version, entry, capabilities, updatedAt: Date.now() },
            },
          }
        }),

      updatePluginMetadata: (pluginId, patch) =>
        set((state) => {
          const base = latestInstalledPlugins(state.plugins)
          const plugin = base[pluginId]
          if (!plugin) return base === state.plugins ? state : { plugins: base }
          return {
            plugins: {
              ...base,
              [pluginId]: { ...plugin, ...patch, updatedAt: Date.now() },
            },
          }
        }),

      uninstallPlugin: (pluginId) =>
        set((state) => {
          const base = latestInstalledPlugins(state.plugins)
          if (!base[pluginId]) return base === state.plugins ? state : { plugins: base }
          const next = { ...base }
          delete next[pluginId]
          return { plugins: next }
        }),

      addDevPlugin: (plugin) =>
        set((state) => ({
          devPlugins: { ...state.devPlugins, [plugin.pluginId]: plugin },
        })),

      updateDevPluginStatus: (pluginId, status, error) =>
        set((state) => {
          const plugin = state.devPlugins[pluginId]
          if (!plugin) return state
          return {
            devPlugins: {
              ...state.devPlugins,
              [pluginId]: { ...plugin, status, error },
            },
          }
        }),

      updateDevPluginWatching: (pluginId, watching) =>
        set((state) => {
          const plugin = state.devPlugins[pluginId]
          if (!plugin) return state
          return {
            devPlugins: {
              ...state.devPlugins,
              [pluginId]: { ...plugin, watching },
            },
          }
        }),

      removeDevPlugin: (pluginId) =>
        set((state) => {
          const next = { ...state.devPlugins }
          delete next[pluginId]
          return { devPlugins: next }
        }),
    }),
    {
      name: PLUGINS_STORAGE_KEY,
      // Only persist production plugins, not dev plugins
      partialize: (state) => ({ plugins: state.plugins }),
      merge: (persisted, current) => {
        const nextPlugins = normalizeInstalledPlugins(
          (persisted as Partial<PluginStoreState> | undefined)?.plugins,
        )
        if (installedPluginsEqual(current.plugins, nextPlugins)) return current
        return {
          ...current,
          plugins: nextPlugins,
        }
      },
    }
  )
)

attachCrossWindowStorageSync(PLUGINS_STORAGE_KEY, usePluginStore.persist)
