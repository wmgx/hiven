/**
 * hiven Plugin System - Plugin Registry
 *
 * Single source of truth for active plugin definitions, declared permissions,
 * and registration lifetimes across production (builtin / installed) and dev scopes.
 */

import { useSyncExternalStore } from 'react'
import type {
  ContributionSource,
  PluginDefinition,
  PluginPermission,
} from './pluginTypes'

class PluginRegistryImpl {
  private version = 0
  private listeners = new Set<() => void>()
  private productionDefinitions = new Map<string, PluginDefinition<unknown>>()
  private devDefinitions = new Map<string, PluginDefinition<unknown>>()
  private productionPermissions = new Map<string, PluginPermission[]>()
  private devPermissions = new Map<string, PluginPermission[]>()
  private productionLifetimes = new Map<string, { active: boolean }>()
  private devLifetimes = new Map<string, { active: boolean }>()
  private builtinPluginIds = new Set<string>()
  private readonly missingLifetime = Object.freeze({ active: false })

  private productionKey(origin: 'builtin' | 'installed', pluginId: string): string {
    return `${origin}:${pluginId}`
  }

  private resolveProductionKey(pluginId: string, source: ContributionSource | 'builtin' | 'installed'): string | undefined {
    if (source === 'installed') {
      const installedKey = this.productionKey('installed', pluginId)
      return this.productionDefinitions.has(installedKey) || this.productionPermissions.has(installedKey) || this.productionLifetimes.has(installedKey)
        ? installedKey
        : undefined
    }
    const builtinKey = this.productionKey('builtin', pluginId)
    if (this.productionDefinitions.has(builtinKey) || this.productionPermissions.has(builtinKey) || this.productionLifetimes.has(builtinKey)) {
      return builtinKey
    }
    const installedKey = this.productionKey('installed', pluginId)
    if (this.productionDefinitions.has(installedKey) || this.productionPermissions.has(installedKey) || this.productionLifetimes.has(installedKey)) {
      return installedKey
    }
    return undefined
  }

  isBuiltinPlugin(pluginId: string): boolean {
    return this.builtinPluginIds.has(pluginId)
  }

  /** A registration's identity survives metadata refresh, never removal/reload. */
  getPluginLifetime(pluginId: string, source: ContributionSource | 'builtin' | 'installed'): { readonly active: boolean } {
    if (source === 'dev') {
      return this.devLifetimes.get(pluginId) ?? this.missingLifetime
    }
    const key = this.resolveProductionKey(pluginId, source)
    return (key ? this.productionLifetimes.get(key) : undefined) ?? this.missingLifetime
  }

  private revokeLifetime(lifetimes: Map<string, { active: boolean }>, key: string): void {
    const lifetime = lifetimes.get(key)
    if (lifetime) lifetime.active = false
    lifetimes.delete(key)
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  getVersion(): number {
    return this.version
  }

  private bumpVersion(): void {
    this.version += 1
    for (const listener of this.listeners) listener()
  }

  registerProductionPlugin(
    pluginId: string,
    definition?: PluginDefinition<unknown>,
    permissions: PluginPermission[] = [],
    origin: 'builtin' | 'installed' = 'installed',
  ): void {
    const key = this.productionKey(origin, pluginId)
    if (origin === 'builtin') {
      this.builtinPluginIds.add(pluginId)
    }
    if (definition) {
      if (this.productionDefinitions.get(key) !== definition) {
        this.revokeLifetime(this.productionLifetimes, key)
        this.productionLifetimes.set(key, { active: true })
      }
      this.productionDefinitions.set(key, definition)
    }
    this.productionPermissions.set(key, permissions)
    this.bumpVersion()
  }

  unregisterProductionPlugin(pluginId: string, origin: 'builtin' | 'installed' = 'installed'): void {
    const key = this.productionKey(origin, pluginId)
    if (origin === 'builtin') {
      this.builtinPluginIds.delete(pluginId)
    }
    this.revokeLifetime(this.productionLifetimes, key)
    this.productionDefinitions.delete(key)
    this.productionPermissions.delete(key)
    this.bumpVersion()
  }

  registerDevPlugin(
    pluginId: string,
    definition?: PluginDefinition<unknown>,
    permissions: PluginPermission[] = [],
  ): void {
    if (definition) {
      if (this.devDefinitions.get(pluginId) !== definition) {
        this.revokeLifetime(this.devLifetimes, pluginId)
        this.devLifetimes.set(pluginId, { active: true })
      }
      this.devDefinitions.set(pluginId, definition)
    }
    this.devPermissions.set(pluginId, permissions)
    this.bumpVersion()
  }

  unregisterDevPlugin(pluginId: string): void {
    this.revokeLifetime(this.devLifetimes, pluginId)
    this.devDefinitions.delete(pluginId)
    this.devPermissions.delete(pluginId)
    this.bumpVersion()
  }

  clearAllDev(): void {
    for (const pluginId of this.devLifetimes.keys()) this.revokeLifetime(this.devLifetimes, pluginId)
    this.devDefinitions.clear()
    this.devPermissions.clear()
    this.bumpVersion()
  }

  /** Find an existing owner of a globally-qualified contribution id within the target scope. */
  findContributionOwner(
    contributionId: string,
    source: ContributionSource,
    excludePluginId?: string,
  ): string | undefined {
    const entries: Array<[string, PluginDefinition<unknown>]> = source === 'dev'
      ? Array.from(this.devDefinitions.entries())
      : Array.from(this.productionDefinitions.entries()).map(([key, def]) => {
          const sep = key.indexOf(':')
          return [sep >= 0 ? key.slice(sep + 1) : key, def]
        })

    for (const [ownerId, def] of entries) {
      if (excludePluginId && ownerId === excludePluginId) continue
      const ids = [
        ...(def.tools?.map((t) => t.id) ?? []),
        ...(def.launcher?.items?.map((i) => i.id) ?? []),
        ...(def.ui?.surfaces?.map((s) => s.id) ?? []),
      ]
      if (ids.includes(contributionId)) return ownerId
    }
    return undefined
  }

  getPluginDefinition(pluginId: string, source: ContributionSource | 'builtin' | 'installed' = 'production'): PluginDefinition<unknown> | undefined {
    if (source === 'dev') {
      return this.devDefinitions.get(pluginId)
    }
    const key = this.resolveProductionKey(pluginId, source)
    return key ? this.productionDefinitions.get(key) : undefined
  }

  getAllPluginDefinitions(): Array<{
    definition: PluginDefinition<unknown>
    pluginId: string
    source: ContributionSource
    permissions: PluginPermission[]
  }> {
    const result: Array<{
      definition: PluginDefinition<unknown>
      pluginId: string
      source: ContributionSource
      permissions: PluginPermission[]
    }> = []
    for (const [key, definition] of this.productionDefinitions) {
      const separatorIndex = key.indexOf(':')
      const pluginId = separatorIndex >= 0 ? key.slice(separatorIndex + 1) : key
      result.push({ definition, pluginId, source: 'production', permissions: this.productionPermissions.get(key) ?? [] })
    }
    for (const [pluginId, definition] of this.devDefinitions) {
      result.push({ definition, pluginId, source: 'dev', permissions: this.devPermissions.get(pluginId) ?? [] })
    }
    return result
  }

  getPluginPermissions(pluginId: string, source: ContributionSource | 'builtin' | 'installed' = 'production'): PluginPermission[] {
    if (source === 'dev') return this.devPermissions.get(pluginId) ?? []
    const key = this.resolveProductionKey(pluginId, source)
    return key ? (this.productionPermissions.get(key) ?? []) : []
  }
}

export const pluginRegistry = new PluginRegistryImpl()

export function usePluginRegistryVersion(): number {
  return useSyncExternalStore(
    (listener) => pluginRegistry.subscribe(listener),
    () => pluginRegistry.getVersion(),
    () => pluginRegistry.getVersion(),
  )
}
