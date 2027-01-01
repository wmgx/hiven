import * as React from 'react'
import { definePlugin } from './workspace/definePlugin'
import { useAppStore } from './store'
import { makePluginT, type PluginT } from './i18n/pluginI18nRegistry'
import type { Locale } from './i18n'
import { detectContent } from './kits/content'
import * as hash from './kits/hash'
import * as raster from './kits/raster'
import * as textTransforms from './kits/textTransforms'
import {
  createDesktopTargetsHostApi,
  type DesktopTargetsHostApi,
} from './workspace/desktopTargets/pluginApi'
import {
  listRegisteredUrlSchemes,
  registerUrlSchemes,
  unregisterUrlSchemes,
} from './workspace/urlSchemeRegistry'
import { updateOwnPluginSettings } from './workspace/pluginSettingsWrite'
import type { PluginSettingsSource } from './workspace/pluginSettingsStore'
import { hivenEventBus, type HivenEventBusApi, type HivenHostEvents } from './workspace/hostEventBus'

export type {
  DesktopTargetsHostApi,
  DesktopTargetProvider,
  DesktopBridgeEventDto,
  DesktopBridgeHistoryDto,
  DesktopBridgeTargetDto,
  DesktopBridgeSourceConfig,
} from './workspace/desktopTargets/pluginApi'

type HostSettings = ReturnType<typeof useAppStore.getState>['settings']

/**
 * Public kits for all plugins (pure, zero host state).
 */
export type PluginHostKits = {
  /** Pure text transforms shared by local text products; no host I/O. */
  textTransforms: typeof textTransforms
  hash: typeof hash
  raster: typeof raster
  content: {
    detectContent: typeof detectContent
  }
}

/**
 * Public hooks for all plugins (read-only host state).
 */
export type PluginHostHooks = {
  useSettings: () => HostSettings
  useLocale: () => Locale
  /** Namespaced translate bound to the current locale (reactive). */
  useT: (pluginId: string) => PluginT
}

export type { HivenEventBusApi, HivenHostEvents }

export type PluginHostI18n = {
  /** Build a namespaced translate function for a given locale (non-reactive). */
  makeT: (pluginId: string, locale: Locale) => PluginT
}

export type UrlSchemeRegistryApi = {
  /** Register non-http schemes this plugin may open via host openUrl (e.g. a chat app's custom scheme). */
  register: (pluginId: string, schemes: string[]) => void
  unregister: (pluginId: string) => void
  list: () => string[]
}

export type PluginSettingsWriteApi = {
  /**
   * Read-modify-write this plugin's own settings, through the same store the
   * settings UI uses (so migrations, versioning and onChange all still apply).
   */
  update: <T>(
    pluginId: string,
    source: PluginSettingsSource,
    updater: (current: T) => T,
  ) => void
}

export type PluginHostSdk = {
  definePlugin: typeof definePlugin
  react: typeof React
  kits: PluginHostKits
  hooks: PluginHostHooks
  i18n: PluginHostI18n
  /**
   * Desktop Target protocol: plugins register providers (browser tabs, …)
   * that feed Global Launcher mix — not parallel dynamicItems lists.
   */
  desktopTargets: DesktopTargetsHostApi
  /** Typed host events crossing native / WebView boundaries. */
  events: HivenEventBusApi
  /**
   * Plugin-declared URL schemes for host openUrl routing.
   * Custom schemes are opened via open_system_url — not Tauri shell.open scope.
   */
  urlSchemes: UrlSchemeRegistryApi
  /** Persist changes to this plugin's own settings (see PluginSettingsWriteApi). */
  settings: PluginSettingsWriteApi
}

declare global {
  interface Window {
    HivenPlugin?: PluginHostSdk
  }
}

export function createPluginHostSdk(): PluginHostSdk {
  return {
    definePlugin,
    react: React,
    kits: createPluginHostKits(),
    hooks: createPluginHostHooks(),
    i18n: { makeT: makePluginT },
    desktopTargets: createDesktopTargetsHostApi(),
    events: hivenEventBus,
    urlSchemes: {
      register: registerUrlSchemes,
      unregister: unregisterUrlSchemes,
      list: listRegisteredUrlSchemes,
    },
    settings: {
      update: updateOwnPluginSettings,
    },
  }
}

/**
 * Stable SDK accessor for both load-time models:
 *   - Runtime/external plugins: `window.HivenPlugin` already injected by the host.
 *   - Bundled first-party plugins: globals may not be installed yet at module eval,
 *     so build (and cache) the SDK on first access.
 */
export function getPluginHostSdk(): PluginHostSdk {
  if (typeof window !== 'undefined' && window.HivenPlugin) return window.HivenPlugin
  const sdk = createPluginHostSdk()
  if (typeof window !== 'undefined') {
    window.HivenPlugin = sdk
  }
  return sdk
}

function createPluginHostKits(): PluginHostKits {
  return {
    textTransforms,
    hash,
    raster,
    content: {
      detectContent,
    },
  }
}

function createPluginHostHooks(): PluginHostHooks {
  return {
    useSettings: () => useAppStore((s) => s.settings),
    useLocale: () => useAppStore((s) => s.locale),
    useT: (pluginId) => {
      const locale = useAppStore((s) => s.locale)
      return makePluginT(pluginId, locale)
    },
  }
}
