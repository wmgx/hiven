import { create } from 'zustand'
import { persist } from 'zustand/middleware'
import type { PluginSurfaceOpenTarget } from '../store'
import { attachCrossWindowStorageSync, readPersistedZustandState } from './crossWindowPersist'

const PLUGIN_SURFACE_SHORTCUTS_KEY = 'hiven-plugin-surface-shortcuts'

export type PluginSurfaceShortcutStatus = 'registered' | 'conflict' | 'failed' | 'disabled' | 'pending'

export type PluginSurfaceShortcut = {
  target: PluginSurfaceOpenTarget
  accelerator: string
  enabled: boolean
  registrationStatus?: PluginSurfaceShortcutStatus
  registrationError?: string
  updatedAt: number
}

type PluginSurfaceShortcutState = {
  shortcuts: Record<string, PluginSurfaceShortcut>
  version: number
  setShortcut: (target: PluginSurfaceOpenTarget, accelerator: string) => void
  clearShortcut: (target: PluginSurfaceOpenTarget) => void
  clearPluginShortcuts: (source: PluginSurfaceOpenTarget['source'], pluginId: string) => void
  setShortcutEnabled: (target: PluginSurfaceOpenTarget, enabled: boolean) => void
  updateRegistration: (key: string, patch: Pick<PluginSurfaceShortcut, 'registrationStatus'> & Partial<Pick<PluginSurfaceShortcut, 'registrationError'>>) => void
}

export function pluginSurfaceShortcutKey(target: PluginSurfaceOpenTarget): string {
  return `${target.source}:${target.pluginId}:${target.surfaceId}`
}

type PersistedPluginSurfaceShortcut = Pick<
  PluginSurfaceShortcut,
  'target' | 'accelerator' | 'enabled' | 'updatedAt'
>

function stripShortcutStatus(shortcut: PluginSurfaceShortcut): PersistedPluginSurfaceShortcut {
  return {
    target: shortcut.target,
    accelerator: shortcut.accelerator,
    enabled: shortcut.enabled,
    updatedAt: shortcut.updatedAt,
  }
}

function normalizePersistedShortcuts(
  persisted: unknown,
): Record<string, PersistedPluginSurfaceShortcut> {
  if (!persisted || typeof persisted !== 'object' || Array.isArray(persisted)) return {}
  const result: Record<string, PersistedPluginSurfaceShortcut> = {}
  for (const [key, raw] of Object.entries(persisted as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = raw as Partial<PluginSurfaceShortcut>
    const target = item.target
    if (
      !target || typeof target !== 'object'
      || (target.source !== 'builtin' && target.source !== 'installed' && target.source !== 'dev')
      || typeof target.pluginId !== 'string' || !target.pluginId
      || typeof target.surfaceId !== 'string' || !target.surfaceId
      || typeof item.accelerator !== 'string'
    ) continue
    result[key] = {
      target: { source: target.source, pluginId: target.pluginId, surfaceId: target.surfaceId },
      accelerator: item.accelerator,
      enabled: item.enabled !== false,
      updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : 0,
    }
  }
  return result
}

function sameShortcutDefinition(
  left: PersistedPluginSurfaceShortcut | PluginSurfaceShortcut | undefined,
  right: PersistedPluginSurfaceShortcut | PluginSurfaceShortcut | undefined,
): boolean {
  if (!left || !right) return left === right
  return left.target.source === right.target.source
    && left.target.pluginId === right.target.pluginId
    && left.target.surfaceId === right.target.surfaceId
    && left.accelerator === right.accelerator
    && left.enabled === right.enabled
}

function mergeShortcutMap(
  current: Record<string, PluginSurfaceShortcut>,
  incoming: Record<string, PersistedPluginSurfaceShortcut>,
): { shortcuts: Record<string, PluginSurfaceShortcut>; changed: boolean } {
  const currentKeys = Object.keys(current)
  const incomingKeys = Object.keys(incoming)
  let changed = currentKeys.length !== incomingKeys.length
  const next: Record<string, PluginSurfaceShortcut> = {}
  for (const [key, item] of Object.entries(incoming)) {
    const existing = current[key]
    if (existing && sameShortcutDefinition(existing, item)) {
      // Preserve this window's live OS registrationStatus/registrationError when the persisted binding did not change.
      next[key] = existing.updatedAt === item.updatedAt
        ? existing
        : { ...existing, updatedAt: item.updatedAt }
      if (existing.updatedAt !== item.updatedAt) changed = true
    } else {
      next[key] = item
      changed = true
    }
  }
  return { shortcuts: next, changed }
}

/** Read at write time so a stale window does not overwrite shortcuts bound in another window. */
function latestShortcuts(current: Record<string, PluginSurfaceShortcut>): Record<string, PluginSurfaceShortcut> {
  const persisted = readPersistedZustandState<PluginSurfaceShortcutState>(PLUGIN_SURFACE_SHORTCUTS_KEY)?.shortcuts
  if (persisted === undefined) return current
  const merged = mergeShortcutMap(current, normalizePersistedShortcuts(persisted))
  return merged.changed ? merged.shortcuts : current
}

export const usePluginSurfaceShortcutStore = create<PluginSurfaceShortcutState>()(
  persist(
    (set) => ({
      shortcuts: {},
      version: 0,
      setShortcut: (target, accelerator) => set((state) => {
        const key = pluginSurfaceShortcutKey(target)
        const base = latestShortcuts(state.shortcuts)
        return {
          shortcuts: {
            ...base,
            [key]: {
              target,
              accelerator: accelerator.trim(),
              enabled: true,
              registrationStatus: 'pending',
              updatedAt: Date.now(),
            },
          },
          version: state.version + 1,
        }
      }),
      clearShortcut: (target) => set((state) => {
        const key = pluginSurfaceShortcutKey(target)
        const base = latestShortcuts(state.shortcuts)
        const next = { ...base }
        delete next[key]
        return { shortcuts: next, version: state.version + 1 }
      }),
      clearPluginShortcuts: (source, pluginId) => set((state) => {
        const base = latestShortcuts(state.shortcuts)
        const next = { ...base }
        let changed = false
        for (const [key, shortcut] of Object.entries(base)) {
          if (shortcut.target.source !== source || shortcut.target.pluginId !== pluginId) continue
          delete next[key]
          changed = true
        }
        return changed ? { shortcuts: next, version: state.version + 1 } : state
      }),
      setShortcutEnabled: (target, enabled) => set((state) => {
        const key = pluginSurfaceShortcutKey(target)
        const base = latestShortcuts(state.shortcuts)
        const current = base[key]
        if (!current) return state
        return {
          shortcuts: {
            ...base,
            [key]: {
              ...current,
              enabled,
              registrationStatus: enabled ? 'pending' : 'disabled',
              registrationError: undefined,
              updatedAt: Date.now(),
            },
          },
          version: state.version + 1,
        }
      }),
      updateRegistration: (key, patch) => set((state) => {
        const current = state.shortcuts[key]
        if (!current) return state
        return {
          shortcuts: {
            ...state.shortcuts,
            [key]: {
              ...current,
              ...patch,
            },
          },
          version: state.version + 1,
        }
      }),
    }),
    {
      name: PLUGIN_SURFACE_SHORTCUTS_KEY,
      partialize: (state) => ({
        shortcuts: Object.fromEntries(
          Object.entries(state.shortcuts).map(([key, shortcut]) => [key, stripShortcutStatus(shortcut)]),
        ),
      }),
      merge: (persisted, current) => {
        const incoming = normalizePersistedShortcuts(
          (persisted as Partial<PluginSurfaceShortcutState> | undefined)?.shortcuts,
        )
        const merged = mergeShortcutMap(current.shortcuts, incoming)
        if (!merged.changed) return current
        return {
          ...current,
          shortcuts: merged.shortcuts,
          version: current.version + 1,
        }
      },
    },
  ),
)

attachCrossWindowStorageSync(PLUGIN_SURFACE_SHORTCUTS_KEY, usePluginSurfaceShortcutStore.persist)
