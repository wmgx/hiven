import type { Locale } from '../../i18n'
import type { PluginSurfaceOpenTarget } from '../../store'
import { usePluginSettingsStore, type PluginSettingsDialogTarget } from '../../workspace/pluginSettingsStore'
import type {
  PluginDefinition,
  PluginPermission,
  PluginPermissionSnapshot,
  PluginSurfaceHostApi,
  PluginUiSurfaceContribution,
} from '../../workspace/pluginTypes'

export type ResolvedPluginSurface = {
  target: PluginSurfaceOpenTarget
  definition: PluginDefinition<unknown>
  surface: PluginUiSurfaceContribution<unknown>
  permissions: PluginPermissionSnapshot
  // One handle per resolved definition/permission lifetime, not per host render.
  ai: PluginSurfaceHostApi['ai']
  missingPermissions: PluginPermission[]
}

export type PluginSurfaceRendererState =
  | { status: 'loading-runtime' }
  | { status: 'surface-not-found'; message: string }
  | ({ status: 'permission-gate' } & ResolvedPluginSurface)
  | ({ status: 'before-open' } & ResolvedPluginSurface)
  | ({ status: 'ready' } & ResolvedPluginSurface)
  | { status: 'error'; title: string; message: string }

export type AppSettingsSession = {
  target: PluginSurfaceOpenTarget
  owner: PluginSurfaceRendererState
  promise: Promise<void>
  resolve: () => void
  reject: (error: Error) => void
}

export function settingsInterrupted(): Error {
  return Object.assign(new Error('App settings surface interrupted'), { name: 'AbortError' })
}

export function createSurfaceRuntime(
  initialTarget: PluginSurfaceOpenTarget,
  initialLocale: Locale,
  initialSuspended: boolean,
  initialSuspensionOwner: object,
) {
  let mounted = false
  let hidden = false
  let suspended = initialSuspended
  let suspensionOwner = initialSuspensionOwner
  let target = initialTarget
  let surfaceState: PluginSurfaceRendererState = { status: 'loading-runtime' }
  let locale = initialLocale
  let session: AppSettingsSession | null = null
  let ownedSettingsTarget: PluginSettingsDialogTarget = null
  let interruptSettings: () => void = () => {}
  let openAiSettingsHandler: (() => void) | undefined
  const leaveIntentListeners = new Set<() => void>()
  return {
    syncRender(next: {
      suspensionOwner: object
      suspended: boolean
      target: PluginSurfaceOpenTarget
      surfaceState: PluginSurfaceRendererState
      locale: Locale
      interruptSettings: () => void
    }) {
      suspensionOwner = next.suspensionOwner
      suspended = next.suspended
      target = next.target
      surfaceState = next.surfaceState
      locale = next.locale
      interruptSettings = next.interruptSettings
    },
    setMounted(next: boolean) { mounted = next },
    isMounted: () => mounted,
    setHidden(next: boolean) { hidden = next },
    getTarget: () => target,
    getSurfaceState: () => surfaceState,
    getLocale: () => locale,
    getSession: () => session,
    setSession(next: AppSettingsSession | null) { session = next },
    getOwnedSettingsTarget: () => ownedSettingsTarget,
    setOwnedSettingsTarget(next: PluginSettingsDialogTarget) { ownedSettingsTarget = next },
    setOpenAiSettings(fn: (() => void) | undefined) { openAiSettingsHandler = fn },
    openAiSettings() { openAiSettingsHandler?.() },
    runInterruptSettings() { interruptSettings() },
    addLeaveListener(listener: () => void) { leaveIntentListeners.add(listener) },
    removeLeaveListener(listener: () => void) { leaveIntentListeners.delete(listener) },
    clearLeaveListeners() { leaveIntentListeners.clear() },
    notifyLeaveListeners() {
      for (const listener of leaveIntentListeners) {
        try { listener() } catch { /* Continue notifying and honour the user's exit. */ }
      }
    },
    isLiveFor(expectedTarget: PluginSurfaceOpenTarget, expectedState: PluginSurfaceRendererState, expectedSuspensionOwner: object, lifetime: { active: boolean }): boolean {
      return mounted
        && target === expectedTarget
        && surfaceState === expectedState
        && !hidden
        && !suspended
        && suspensionOwner === expectedSuspensionOwner
        && lifetime.active
    },
    isReadyLiveFor(expectedTarget: PluginSurfaceOpenTarget, expectedState: PluginSurfaceRendererState, expectedSuspensionOwner: object, lifetime: { active: boolean }, checkSession: boolean): boolean {
      return this.isLiveFor(expectedTarget, expectedState, expectedSuspensionOwner, lifetime)
        && expectedState.status === 'ready'
        && expectedState.target === expectedTarget
        && (!checkSession || !session)
    },
    isSaveTextLiveFor(expectedTarget: PluginSurfaceOpenTarget, expectedState: PluginSurfaceRendererState, expectedSuspensionOwner: object, lifetime: { active: boolean }): boolean {
      return this.isReadyLiveFor(expectedTarget, expectedState, expectedSuspensionOwner, lifetime, true)
        && (!ownedSettingsTarget || usePluginSettingsStore.getState().settingsDialogTarget !== ownedSettingsTarget)
    },
    isGateCurrent(): boolean {
      return mounted && !hidden && !suspended
    },
    isStillOwned(expectedTarget: PluginSurfaceOpenTarget, expectedState: PluginSurfaceRendererState): boolean {
      return mounted && target === expectedTarget && surfaceState === expectedState
    },
  }
}
