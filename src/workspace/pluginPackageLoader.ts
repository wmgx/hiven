import type { PluginDefinition, PluginManifest } from './pluginTypes'

export type PluginPackageSummary = {
  pluginId: string
  displayName: string
  displayNameI18n?: PluginManifest['displayNameI18n']
  version: string
  entry: string
  capabilities: string[]
  permissions: PluginManifest['permissions']
  folderPath: string
  error?: string
}

export type ResolvedPluginManifest = {
  pluginId: string
  displayName: string
  displayNameI18n?: PluginManifest['displayNameI18n']
  version: string
  entry: string
  capabilities: string[]
  permissions: PluginManifest['permissions']
}

export const PLUGIN_ENTRY_CANDIDATES = ['index.tsx', 'index.ts', 'index.jsx', 'index.js', 'index.mjs'] as const

export async function invokeCommand<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import('@tauri-apps/api/core')
  return invoke<T>(command, args)
}

/** Read a file as text using Tauri FS plugin */
export async function readFileText(path: string): Promise<string> {
  return invokeCommand<string>('read_plugin_file', { path })
}

/** Convert a local file path to a Tauri asset URL for dynamic import */
export async function toAssetUrl(filePath: string, cacheBust = false): Promise<string> {
  try {
    const { convertFileSrc } = await import('@tauri-apps/api/core')
    const url = convertFileSrc(filePath)
    return cacheBust ? `${url}?t=${Date.now()}` : url
  } catch {
    // Fallback for non-Tauri environments (e.g., web development)
    return `file://${filePath}`
  }
}

/** Join path segments (simple cross-platform helper) */
export function joinPath(...parts: string[]): string {
  return parts.join('/').replace(/\/+/g, '/')
}

export function validatePackageRelativePath(value: string, label: string): void {
  const trimmed = value.trim()
  const segments = trimmed.split('/')
  if (
    !trimmed ||
    trimmed.includes('\\') ||
    trimmed.includes('?') ||
    trimmed.includes('#') ||
    trimmed.startsWith('/') ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ||
    segments.some((segment) => !segment || segment === '.' || segment === '..')
  ) {
    throw new Error(`Invalid plugin ${label}: must be a package-relative path`)
  }
}

export function isRemoteZipUrl(url: string): boolean {
  try {
    const parsed = new URL(url)
    return /^https?:$/.test(parsed.protocol) && /\.zip(?:$|\?)/i.test(parsed.pathname)
  } catch {
    return false
  }
}

export function isPluginZipUrl(url: string): boolean {
  return isRemoteZipUrl(url)
}

export function comparePluginVersions(left: string, right: string): number {
  const normalize = (value: string) =>
    value
      .trim()
      .split(/[^0-9A-Za-z]+/)
      .filter(Boolean)
      .map((part) => (/^\d+$/.test(part) ? Number(part) : part.toLowerCase()))
  const a = normalize(left)
  const b = normalize(right)
  const length = Math.max(a.length, b.length)
  for (let i = 0; i < length; i += 1) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    if (x === y) continue
    if (typeof x === 'number' && typeof y === 'number') return x > y ? 1 : -1
    return String(x) > String(y) ? 1 : -1
  }
  return 0
}

export async function resolveFixedPluginEntry(folderPath: string): Promise<string> {
  const tried: string[] = []
  for (const entry of PLUGIN_ENTRY_CANDIDATES) {
    validatePackageRelativePath(entry, 'entry')
    tried.push(entry)
    try {
      await readFileText(joinPath(folderPath, entry))
      return entry
    } catch {
      // Try the next fixed entry candidate.
    }
  }
  throw new Error(`Plugin package must include one fixed entry file: ${tried.join(', ')}`)
}

/**
 * Load and validate a plugin manifest from a folder.
 * Throws if manifest is missing or invalid.
 */
export async function loadManifest(folderPath: string): Promise<ResolvedPluginManifest> {
  const manifestPath = joinPath(folderPath, 'manifest.json')
  const raw = await readFileText(manifestPath)
  const manifest = JSON.parse(raw) as Partial<PluginManifest>

  if (!manifest.pluginId || typeof manifest.pluginId !== 'string') {
    throw new Error(`Invalid manifest: missing pluginId in ${manifestPath}`)
  }
  const version = typeof manifest.version === 'string' && manifest.version.trim()
    ? manifest.version
    : '1.0.0'
  if (typeof manifest.displayName !== 'undefined' && typeof manifest.displayName !== 'string') {
    throw new Error(`Invalid manifest: displayName must be a string in ${manifestPath}`)
  }
  const resolvedEntry = await resolveFixedPluginEntry(folderPath)

  return {
    pluginId: manifest.pluginId,
    displayName: manifest.displayName || manifest.pluginId,
    displayNameI18n: manifest.displayNameI18n,
    version,
    entry: resolvedEntry,
    capabilities: manifest.capabilities || [],
    permissions: manifest.permissions || [],
  }
}

export async function getPluginPackageSummary(folderPath: string): Promise<PluginPackageSummary> {
  const packageMeta = await loadManifest(folderPath)
  return {
    pluginId: packageMeta.pluginId,
    displayName: packageMeta.displayName,
    displayNameI18n: packageMeta.displayNameI18n,
    version: packageMeta.version,
    entry: packageMeta.entry,
    capabilities: packageMeta.capabilities ?? [],
    permissions: packageMeta.permissions ?? [],
    folderPath,
  }
}

export async function getInstalledPluginRoot(): Promise<string> {
  const configDir = await invokeCommand<string>('get_config_dir')
  return joinPath(configDir, 'plugins', 'installed')
}

/**
 * Determine whether a value is a plugin definition (declares at least one
 * contribution kind). Package identity/metadata lives in manifest.json.
 */
export function isPluginDefinition(value: unknown): value is PluginDefinition {
  if (!value || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return (
    Array.isArray(v.tools) ||
    typeof v.toolsFor === 'function' ||
    (v.launcher != null && typeof v.launcher === 'object') ||
    (v.panel != null && typeof v.panel === 'object') ||
    (v.ui != null && typeof v.ui === 'object') ||
    (v.background != null && typeof v.background === 'object') ||
    (v.hooks != null && typeof v.hooks === 'object') ||
    v.settings != null
  )
}
