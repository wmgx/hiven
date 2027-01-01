/**
 * Plugin Private Storage — Host Implementation
 *
 * Provides per-plugin isolated KV storage and native blob storage.
 * Desktop KV is persisted by Tauri host SQLite commands. localStorage is only
 * a non-Tauri browser preview fallback.
 */

import type { PluginPrivateStorageApi, PluginBlobRef, PluginBlobSaveResult, PluginStoragePrunePolicy, PluginPermissionSnapshot, PluginKvPageOptions, PluginKvPage, PluginKvArrayPageOptions, PluginKvArrayPage, PluginKvBatch } from './pluginTypes'
import type { PluginSettingsSource } from './pluginSettingsStore'
import { requirePluginPermissions } from './pluginPermissions'
import { createPluginPngSaver, type PluginStorageOwner } from './pluginBlobExport'
import { hasTauriBridge } from '../utils/runtimeEnv'

const KV_PREFIX = 'hiven-plugin-kv:'
const KV_META_PREFIX = 'hiven-plugin-kv-meta:'

function kvKey(source: PluginSettingsSource, pluginId: string, key: string): string {
  return `${KV_PREFIX}${source}:${pluginId}:${key}`
}

function kvMetaKey(source: PluginSettingsSource, pluginId: string, key: string): string {
  return `${KV_META_PREFIX}${source}:${pluginId}:${key}`
}

function kvPrefixForPlugin(source: PluginSettingsSource, pluginId: string): string {
  return `${KV_PREFIX}${source}:${pluginId}:`
}

function kvMetaPrefixForPlugin(source: PluginSettingsSource, pluginId: string): string {
  return `${KV_META_PREFIX}${source}:${pluginId}:`
}

type NativeBlobReadResult = {
  bytes: number[] | Uint8Array
  contentType: string
}

type NativeKvListEntry = {
  key: string
  updatedAt: number
}

type NativeKvUsage = {
  bytes: number
  itemCount: number
}

function shouldUseJsonBlobIpc(): boolean {
  // The browser validation relay can only forward JSON, so it keeps the number-array twins.
  return !!(window as unknown as { __HIVEN_WEB_NATIVE_BRIDGE__?: boolean }).__HIVEN_WEB_NATIVE_BRIDGE__
}

/** Decodes `[u32 BE header length][header JSON][bytes]`; an empty buffer means "no such blob". */
function parseFramedBlob(buffer: ArrayBuffer): NativeBlobReadResult | null {
  if (buffer.byteLength < 4) return null
  const view = new DataView(buffer)
  const headerLength = view.getUint32(0)
  if (4 + headerLength > buffer.byteLength) return null
  const header = JSON.parse(new TextDecoder().decode(new Uint8Array(buffer, 4, headerLength))) as { contentType?: string }
  return { bytes: new Uint8Array(buffer, 4 + headerLength), contentType: header.contentType ?? 'application/octet-stream' }
}

async function readNativeBlob(source: string, pluginId: string, blobId: string): Promise<NativeBlobReadResult | null> {
  if (shouldUseJsonBlobIpc()) return invoke<NativeBlobReadResult | null>('plugin_blob_read_json', { source, pluginId, blobId })
  const { invoke: tauriInvoke } = await import('@tauri-apps/api/core')
  return parseFramedBlob(await tauriInvoke<ArrayBuffer>('plugin_blob_read', { source, pluginId, blobId }))
}

async function saveNativeBlob(
  source: string,
  pluginId: string,
  blobId: string,
  input: { bytes: Uint8Array; contentType: string; extension?: string },
): Promise<void> {
  if (shouldUseJsonBlobIpc()) {
    await invoke('plugin_blob_save_json', {
      source, pluginId, blobId, bytes: Array.from(input.bytes), contentType: input.contentType, extension: input.extension,
    })
    return
  }
  const { invoke: tauriInvoke } = await import('@tauri-apps/api/core')
  await tauriInvoke('plugin_blob_save', input.bytes, {
    headers: {
      'x-hiven-source': source,
      'x-hiven-plugin': pluginId,
      'x-hiven-blob': blobId,
      'x-hiven-content-type': input.contentType,
      'x-hiven-extension': input.extension ?? '',
    },
  })
}

const MAX_BLOB_URL_CACHE_ENTRIES = 200
const blobUrlCache = new Map<string, string>()
let blobCounter = 0

function isTauri(): boolean {
  return hasTauriBridge()
}

async function invoke<T>(command: string, args: Record<string, unknown>): Promise<T> {
  const { invoke: tauriInvoke } = await import('@tauri-apps/api/core')
  return tauriInvoke<T>(command, args)
}

function revokeCachedBlobUrl(blobId: string): void {
  const url = blobUrlCache.get(blobId)
  if (!url) return
  if (url.startsWith('blob:')) URL.revokeObjectURL(url)
  blobUrlCache.delete(blobId)
}

function cacheBlobUrl(blobId: string, url: string): void {
  if (blobUrlCache.has(blobId)) {
    const existing = blobUrlCache.get(blobId)
    if (existing && existing !== url && existing.startsWith('blob:')) {
      URL.revokeObjectURL(existing)
    }
    blobUrlCache.delete(blobId)
  } else if (blobUrlCache.size >= MAX_BLOB_URL_CACHE_ENTRIES) {
    const oldest = blobUrlCache.keys().next().value
    if (oldest !== undefined) revokeCachedBlobUrl(oldest)
  }
  blobUrlCache.set(blobId, url)
}

export function clearPluginPrivateStorage(source: PluginSettingsSource, pluginId: string): void {
  const prefixes = [kvPrefixForPlugin(source, pluginId), kvMetaPrefixForPlugin(source, pluginId)]
  for (let i = localStorage.length - 1; i >= 0; i--) {
    const key = localStorage.key(i)
    if (!key || !prefixes.some((prefix) => key.startsWith(prefix))) continue
    localStorage.removeItem(key)
  }

  const blobIdPrefix = `blob-${source}-${pluginId}-`
  for (const blobId of Array.from(blobUrlCache.keys())) {
    if (!blobId.startsWith(blobIdPrefix)) continue
    revokeCachedBlobUrl(blobId)
  }

  if (isTauri()) {
    void invoke<void>('plugin_kv_clear', { source, pluginId }).catch((error) => {
      console.warn('[hiven] Failed to clear plugin KV storage:', error)
    })
    void invoke<void>('plugin_blob_clear', { source, pluginId }).catch((error) => {
      console.warn('[hiven] Failed to clear plugin blob storage:', error)
    })
  }
}

export function createPluginPrivateStorage(
  source: PluginSettingsSource,
  pluginId: string,
  permissions?: PluginPermissionSnapshot,
  owner?: PluginStorageOwner,
): PluginPrivateStorageApi {
  const requireKv = () => {
    if (permissions) requirePluginPermissions(permissions, ['storage.private'])
  }
  const requireBlob = () => {
    if (permissions) requirePluginPermissions(permissions, ['storage.blob'])
  }
  const savePng = createPluginPngSaver(source, pluginId, permissions, owner)
  const putBlob = async (input: { bytes: Uint8Array; contentType: string; extension?: string }): Promise<PluginBlobRef> => {
    requireBlob()
    if (!isTauri()) {
      throw new Error('Plugin blob storage requires the desktop app')
    }
    const blobId = `blob-${source}-${pluginId}-${++blobCounter}-${Date.now().toString(36)}`
    await saveNativeBlob(source, pluginId, blobId, input)
    return { blobId, byteSize: input.bytes.length, contentType: input.contentType }
  }
  const deleteBlob = async (blobId: string): Promise<void> => {
    requireBlob()
    if (isTauri()) {
      await invoke<void>('plugin_blob_delete', { source, pluginId, blobId })
    }
    revokeCachedBlobUrl(blobId)
  }

  return {
    kv: {
      async page<T = unknown>(options: PluginKvPageOptions): Promise<PluginKvPage<T>> {
        requireKv()
        if (!isTauri()) throw new Error('Bounded storage requires native storage')
        const result = await invoke<{ entries: Array<{ key: string; valueJson: string; updatedAt: number }>; nextCursor?: string }>('plugin_kv_page', { source, pluginId, options })
        return { ...result, entries: result.entries.map(({ valueJson, ...entry }) => ({ ...entry, value: JSON.parse(valueJson) as T })) }
      },

      async arrayPage<T = unknown>(options: PluginKvArrayPageOptions): Promise<PluginKvArrayPage<T>> {
        requireKv()
        if (!isTauri()) throw new Error('Bounded storage requires native storage')
        const result = await invoke<{ entries: Array<{ index: number; valueJson: string }>; nextIndex?: number }>('plugin_kv_array_page', { source, pluginId, options })
        return { ...result, entries: result.entries.map(({ valueJson, ...entry }) => ({ ...entry, value: JSON.parse(valueJson) as T })) }
      },

      async batch(input: PluginKvBatch): Promise<{ committed: boolean }> {
        requireKv()
        if (!isTauri()) throw new Error('Atomic storage requires native storage')
        const serialize = (value: unknown) => {
          const json = JSON.stringify(value)
          if (json === undefined) throw new Error('Plugin KV value must be JSON serializable')
          return json
        }
        return invoke('plugin_kv_batch', { source, pluginId, input: {
          checks: (input.checks ?? []).map(check => ({ key: check.key, expectedJson: check.expected === undefined ? null : serialize(check.expected) })),
          operations: input.operations.map(operation => operation.type === 'set'
            ? { type: 'set', key: operation.key, valueJson: serialize(operation.value) }
            : { type: 'delete', key: operation.key }),
        } })
      },

      async get<T = unknown>(key: string): Promise<T | undefined> {
        requireKv()
        const raw = isTauri()
          ? await invoke<string | null>('plugin_kv_get', { source, pluginId, key })
          : localStorage.getItem(kvKey(source, pluginId, key))
        if (raw === null) return undefined
        try {
          return JSON.parse(raw) as T
        } catch {
          return undefined
        }
      },

      async getMany<T = unknown>(keys: readonly string[]): Promise<Array<{ key: string; value: T }>> {
        requireKv()
        if (keys.length === 0) return []
        if (keys.length > 128) throw new Error('Plugin KV batch read is limited to 128 keys')
        const result = isTauri()
          ? await invoke<Array<{ key: string; valueJson: string }>>('plugin_kv_get_many', { source, pluginId, keys })
          : keys.flatMap((key) => {
              const valueJson = localStorage.getItem(kvKey(source, pluginId, key))
              return valueJson === null ? [] : [{ key, valueJson }]
            })
        return result.flatMap(({ key, valueJson }) => {
          try { return [{ key, value: JSON.parse(valueJson) as T }] } catch { return [] }
        })
      },

      async relatedSearch<T = unknown>(options: import('./pluginTypes').PluginKvRelatedSearchOptions) {
        requireKv()
        if (!isTauri()) throw new Error('Bounded storage search requires native storage')
        const result = await invoke<{ entries: Array<{ key: string; valueJson: string }>; nextCursor?: string; scanned: number }>('plugin_kv_related_search', { source, pluginId, options })
        return { ...result, entries: result.entries.map(({ key, valueJson }) => ({ key, value: JSON.parse(valueJson) as T })) }
      },

      async set<T = unknown>(key: string, value: T): Promise<void> {
        requireKv()
        const valueJson = JSON.stringify(value)
        if (valueJson === undefined) {
          throw new Error('Plugin KV value must be JSON serializable')
        }
        if (isTauri()) {
          await invoke<void>('plugin_kv_set', { source, pluginId, key, valueJson })
          return
        }
        localStorage.setItem(kvKey(source, pluginId, key), valueJson)
        localStorage.setItem(kvMetaKey(source, pluginId, key), JSON.stringify({ updatedAt: Date.now() }))
      },

      async delete(key: string): Promise<void> {
        requireKv()
        if (isTauri()) {
          await invoke<void>('plugin_kv_delete', { source, pluginId, key })
          return
        }
        localStorage.removeItem(kvKey(source, pluginId, key))
        localStorage.removeItem(kvMetaKey(source, pluginId, key))
      },

      async list(prefix?: string): Promise<Array<{ key: string; updatedAt: number }>> {
        requireKv()
        if (isTauri()) {
          return await invoke<NativeKvListEntry[]>('plugin_kv_list', { source, pluginId, prefix })
        }
        const pluginPrefix = kvPrefixForPlugin(source, pluginId)
        const fullPrefix = prefix ? `${pluginPrefix}${prefix}` : pluginPrefix
        const results: Array<{ key: string; updatedAt: number }> = []

        for (let i = 0; i < localStorage.length; i++) {
          const storageKey = localStorage.key(i)
          if (!storageKey || !storageKey.startsWith(fullPrefix)) continue
          // Strip the plugin prefix to get the user-facing key
          const userKey = storageKey.slice(pluginPrefix.length)
          const metaRaw = localStorage.getItem(kvMetaKey(source, pluginId, userKey))
          let updatedAt = 0
          if (metaRaw) {
            try { updatedAt = JSON.parse(metaRaw).updatedAt ?? 0 } catch { /* ignore */ }
          }
          results.push({ key: userKey, updatedAt })
        }
        return results
      },
    },

    blob: {
      savePng,
      async savePngBytes(
        bytes: Uint8Array,
        options?: { suggestedFilename?: string; copyPathToClipboard?: boolean; isCurrent?: () => boolean },
      ): Promise<PluginBlobSaveResult> {
        if (options?.isCurrent && !options.isCurrent()) return { status: 'cancelled' }
        const ref = await putBlob({ bytes, contentType: 'image/png', extension: 'png' })
        try {
          if (options?.isCurrent && !options.isCurrent()) return { status: 'cancelled' }
          return await savePng(ref.blobId, {
            suggestedFilename: options?.suggestedFilename,
            copyPathToClipboard: options?.copyPathToClipboard,
          })
        } finally {
          await deleteBlob(ref.blobId).catch(() => {})
        }
      },
      put: putBlob,

      async get(blobId: string): Promise<Uint8Array | undefined> {
        requireBlob()
        if (!isTauri()) return undefined
        const result = await readNativeBlob(source, pluginId, blobId)
        if (!result) return undefined
        return result.bytes instanceof Uint8Array ? result.bytes : new Uint8Array(result.bytes)
      },

      delete: deleteBlob,

      async url(blobId: string): Promise<string> {
        requireBlob()
        const cached = blobUrlCache.get(blobId)
        if (cached) {
          blobUrlCache.delete(blobId)
          blobUrlCache.set(blobId, cached)
          return cached
        }
        if (!isTauri()) return ''
        if (window.__HIVEN_WEB_NATIVE_BRIDGE__) {
          const result = await readNativeBlob(source, pluginId, blobId)
          if (!result) return ''
          // A concurrent caller may already be showing its URL; replacing it would revoke it.
          const ready = blobUrlCache.get(blobId)
          if (ready) return ready
          const bytes = result.bytes instanceof Uint8Array ? result.bytes : new Uint8Array(result.bytes)
          const url = URL.createObjectURL(new Blob([bytes.slice().buffer], { type: result.contentType }))
          cacheBlobUrl(blobId, url)
          return url
        }
        const path = await invoke<string | null>('plugin_blob_path', { source, pluginId, blobId })
        if (!path) return ''
        const { convertFileSrc } = await import('@tauri-apps/api/core')
        const ready = blobUrlCache.get(blobId)
        if (ready) return ready
        const url = convertFileSrc(path)
        cacheBlobUrl(blobId, url)
        return url
      },
    },

    quota: {
      async usage(): Promise<{ bytes: number; itemCount: number }> {
        requireKv()
        if (isTauri()) {
          return await invoke<NativeKvUsage>('plugin_kv_usage', { source, pluginId })
        }
        const pluginPrefix = kvPrefixForPlugin(source, pluginId)
        let bytes = 0
        let itemCount = 0
        for (let i = 0; i < localStorage.length; i++) {
          const key = localStorage.key(i)
          if (!key || !key.startsWith(pluginPrefix)) continue
          const value = localStorage.getItem(key)
          if (value) {
            bytes += value.length * 2 // approximate: UTF-16
            itemCount++
          }
        }
        return { bytes, itemCount }
      },

      async prune(policy: PluginStoragePrunePolicy): Promise<{ removedBytes: number; removedItems: number }> {
        requireKv()
        if (isTauri()) {
          return await invoke<{ removedBytes: number; removedItems: number }>('plugin_kv_prune', {
            source,
            pluginId,
            maxItems: policy.maxItems,
            maxBytes: policy.maxBytes,
            maxAgeDays: policy.maxAgeDays,
          })
        }
        // Simple prune: remove oldest KV items if over limits
        let removedBytes = 0
        let removedItems = 0
        const pluginPrefix = kvPrefixForPlugin(source, pluginId)
        const collectItems = () => {
          const items: Array<{ key: string; size: number; updatedAt: number }> = []
          for (let i = 0; i < localStorage.length; i++) {
            const storageKey = localStorage.key(i)
            if (!storageKey || !storageKey.startsWith(pluginPrefix)) continue
            const value = localStorage.getItem(storageKey)
            const userKey = storageKey.slice(pluginPrefix.length)
            const metaRaw = localStorage.getItem(kvMetaKey(source, pluginId, userKey))
            let updatedAt = 0
            if (metaRaw) {
              try { updatedAt = JSON.parse(metaRaw).updatedAt ?? 0 } catch { /* ignore */ }
            }
            items.push({ key: userKey, size: (value?.length ?? 0) * 2, updatedAt })
          }
          return items
        }

        if (policy.maxAgeDays != null) {
          const cutoff = Date.now() - policy.maxAgeDays * 24 * 60 * 60 * 1000
          for (const item of collectItems()) {
            if (item.updatedAt >= cutoff) continue
            localStorage.removeItem(kvKey(source, pluginId, item.key))
            localStorage.removeItem(kvMetaKey(source, pluginId, item.key))
            removedBytes += item.size
            removedItems++
          }
        }

        if (policy.maxItems || policy.maxBytes) {
          const items = collectItems()

          // Sort by updatedAt descending (keep newest)
          items.sort((a, b) => b.updatedAt - a.updatedAt)

          let totalBytes = items.reduce((sum, item) => sum + item.size, 0)
          let totalItems = items.length

          for (let i = items.length - 1; i >= 0; i--) {
            const shouldRemove =
              (policy.maxItems && totalItems > policy.maxItems) ||
              (policy.maxBytes && totalBytes > policy.maxBytes)
            if (!shouldRemove) break
            const item = items[i]
            localStorage.removeItem(kvKey(source, pluginId, item.key))
            localStorage.removeItem(kvMetaKey(source, pluginId, item.key))
            removedBytes += item.size
            removedItems++
            totalBytes -= item.size
            totalItems--
          }
        }

        return { removedBytes, removedItems }
      },
    },
  }
}
