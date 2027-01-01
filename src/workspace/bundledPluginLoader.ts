import { pluginRegistry } from './pluginRegistry'
import { registerPluginMessages, localizeContributions, type PluginMessages } from '../i18n/pluginI18nRegistry'
import type { PluginDefinition, PluginManifest } from './pluginTypes'
import { applyPluginProductMetadata } from './pluginProductCatalog'
import type { PluginPackageSummary } from './pluginRuntime'
import { markBundledPluginDefinition } from './bundledPluginIdentity'

type BundledPluginModule = {
  default?: PluginDefinition
}

type BundledPluginPackage = {
  dir: string
  manifest: PluginManifest & { entry: string }
  definition: PluginDefinition
}

const SUPPORTED_BUNDLED_PLUGIN_LOCALES = new Set(['en', 'zh'])

const manifestModules = import.meta.glob('../plugins/*/manifest.json', {
  eager: true,
  query: '?raw',
  import: 'default',
}) as Record<string, string>

const entryModules = import.meta.glob('../plugins/*/index.{ts,tsx}', {
  eager: true,
}) as Record<string, BundledPluginModule>

const localeModules = import.meta.glob('../plugins/*/locales/*.json', {
  eager: true,
  import: 'default',
}) as Record<string, Record<string, string>>

function localeFromPath(path: string): string | null {
  const match = path.match(/\/locales\/([^/]+)\.json$/)
  return match ? match[1] : null
}

function readBundledPluginMessages(dir: string): PluginMessages {
  const messages: PluginMessages = {}
  for (const [path, dict] of Object.entries(localeModules)) {
    if (!path.includes(`/plugins/${dir}/locales/`)) continue
    const locale = localeFromPath(path)
    if (locale && SUPPORTED_BUNDLED_PLUGIN_LOCALES.has(locale)) {
      messages[locale as keyof typeof messages] = dict
    }
  }
  return messages
}

function pluginDirFromPath(path: string): string {
  const match = path.match(/\/plugins\/([^/]+)\//)
  if (!match) throw new Error(`Invalid bundled plugin path: ${path}`)
  return match[1]
}

function readBundledPluginPackages(): BundledPluginPackage[] {
  return Object.entries(manifestModules).flatMap(([manifestPath, rawManifest]) => {
    try {
      const dir = pluginDirFromPath(manifestPath)
      const manifest = JSON.parse(rawManifest) as PluginManifest
      const entryPath = `../plugins/${dir}/index.tsx`
      const fallbackEntryPath = `../plugins/${dir}/index.ts`
      const mod = entryModules[entryPath] ?? entryModules[fallbackEntryPath]
      const entry = entryModules[entryPath] ? 'index.tsx' : 'index.ts'
      const definition = mod?.default

      if (!definition) {
        throw new Error(`Bundled plugin "${manifest.pluginId}" entry "${entry}" has no default export`)
      }

      return [{ dir, manifest: { ...manifest, entry }, definition }]
    } catch (error) {
      console.error(`[hiven] Failed to load bundled plugin from "${manifestPath}":`, error)
      return []
    }
  })
}

let registered = false

// The released directory is a source copy. Its manifest must never override
// the metadata of the implementation compiled into this app.
export function listBundledPluginPackageSummaries(releasedRoot?: string): PluginPackageSummary[] {
  return readBundledPluginPackages().map(({ dir, manifest }) => ({
    pluginId: manifest.pluginId,
    displayName: manifest.displayName ?? manifest.pluginId,
    displayNameI18n: manifest.displayNameI18n,
    version: manifest.version ?? '0.0.0',
    entry: manifest.entry,
    capabilities: manifest.capabilities ?? [],
    permissions: manifest.permissions ?? [],
    folderPath: releasedRoot ? `${releasedRoot}/${manifest.pluginId}` : `src/plugins/${dir}`,
  }))
}

export function registerBundledPluginPackages() {
  if (registered) return
  registered = true

  for (const { dir, manifest, definition } of readBundledPluginPackages()) {
    try {
      registerPluginMessages(manifest.pluginId, readBundledPluginMessages(dir))
      const productDefinition = applyPluginProductMetadata(manifest.pluginId, definition, manifest)
      const localized = localizeContributions(manifest.pluginId, productDefinition)
      markBundledPluginDefinition(manifest.pluginId, localized.definition)
      pluginRegistry.registerProductionPlugin(
        manifest.pluginId,
        localized.definition,
        manifest.permissions ?? [],
        'builtin',
      )
    } catch (error) {
      console.error(`[hiven] Failed to register bundled plugin "${manifest.pluginId}":`, error)
    }
  }
}
