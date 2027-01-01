import { definePlugin } from './definePlugin'
import type { PluginDefinition } from './pluginTypes'

export function parsePluginDefinitionSource(source: string): PluginDefinition | null {
  const hostGlobal = globalThis as { HivenPlugin?: unknown }
  const previousHivenSdk = hostGlobal.HivenPlugin
  if (!hostGlobal.HivenPlugin) {
    hostGlobal.HivenPlugin = { definePlugin }
  }
  try {
    const code = source
      .replace(/^\s*import\s+.*?['"].*?['"]\s*;?\s*$/gm, '')
      .replace(/^\s*const\s+\{[^}]*\}\s*=\s*globalThis\.HivenPlugin\s*;?\s*$/gm, '')
      .replace(/export\s+default\s+definePlugin\s*\(/, 'return definePlugin(')
      .replace(/export\s+default\s+/, 'return ')
    const value = new Function('definePlugin', code)(definePlugin)
    if (!value || typeof value !== 'object') return null
    const v = value as Record<string, unknown>
    const hasContribution =
      Array.isArray(v.tools) ||
      typeof v.toolsFor === 'function' ||
      (v.launcher != null && typeof v.launcher === 'object') ||
      (v.panel != null && typeof v.panel === 'object') ||
      (v.ui != null && typeof v.ui === 'object') ||
      (v.background != null && typeof v.background === 'object') ||
      (v.hooks != null && typeof v.hooks === 'object') ||
      v.settings != null
    if (!hasContribution) return null
    return value as PluginDefinition
  } catch {
    return null
  } finally {
    if (previousHivenSdk === undefined) {
      delete hostGlobal.HivenPlugin
    } else {
      hostGlobal.HivenPlugin = previousHivenSdk
    }
  }
}
