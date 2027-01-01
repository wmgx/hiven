/**
 * hiven Plugin System - definePlugin
 * The public API for plugin authors to declare their plugin.
 *
 * Package identity/metadata (pluginId, displayName, version) live in
 * manifest.json — the single source of truth. The definition only declares
 * runtime contributions.
 *
 * Usage:
 *   export default definePlugin({
 *     tools: [...],
 *     launcher: { items: [...] },
 *     ui: { surfaces: [...] },
 *   })
 */

import type { PluginDefinition } from './pluginTypes'

/**
 * Define a plugin. Returns the definition object unchanged.
 * This function mainly exists to provide TypeScript type checking
 * and serves as a marker for plugin entry points.
 *
 * The TSettings generic connects settings.defaultValue, settings.component props,
 * and launcher item execute ctx.settings to the same type.
 */
export function definePlugin<TSettings = unknown>(
  definition: PluginDefinition<TSettings>
): PluginDefinition<TSettings> {
  const hasContributions =
    Array.isArray(definition.tools) ||
    typeof definition.toolsFor === 'function' ||
    definition.launcher != null ||
    definition.panel != null ||
    definition.settings != null ||
    definition.ui != null ||
    definition.background != null ||
    definition.hooks != null
  if (!hasContributions) {
    throw new Error('[definePlugin] Plugin must declare at least one of tools/toolsFor/launcher/panel/settings/ui/background/hooks')
  }

  return definition
}
