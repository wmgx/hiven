import {
  getHostAppLauncherDynamicItems,
  getHostAppLauncherStaticItems,
} from '../appLauncher/hostAppLauncher'
import { getKillProcessHostItem } from '../desktopControl/killProcessCommand'
import { getSwitchWindowHostItem } from '../desktopControl/switchWindowCommand'
import { getHostForegroundMenuLauncherDynamicItems } from '../desktopControl/foregroundMenus'
import { getHostWindowLauncherDynamicItems } from '../desktopControl/windows'
import { getDesktopBridgeLauncherDynamicItems } from '../desktopTargets/collectBridgeLauncherItems'
import {
  registerDesktopTargetProvider,
} from '../desktopTargets/registry'
import { hostWindowTargetProvider } from '../desktopTargets/windowProvider'
import {
  setHostLauncherDynamicItemsProvider,
  setHostLauncherItemsProvider,
  type HostDynamicItemsContext,
} from './registry'
import type { LauncherItem } from './types'
import { measureLauncherPerf } from './perf'
import { getDevtoolsHostItems } from './hostDevtoolsItem'
import { getHostPaneControlItems, getHostSystemPowerItems } from './hostActions'

export type HostDynamicSubProviders = {
  apps: (ctx: HostDynamicItemsContext) => Promise<LauncherItem[]>
  windows: (ctx: HostDynamicItemsContext) => Promise<LauncherItem[]>
  bridge: (ctx: HostDynamicItemsContext) => Promise<LauncherItem[]>
  menus: (ctx: HostDynamicItemsContext) => Promise<LauncherItem[]>
}

/**
 * Collect host dynamic items progressively so fast local app search paints
 * immediately instead of waiting on slower desktop-window, browser-bridge, or
 * macOS Accessibility menu scans.
 *
 * Slot order `[apps, windows, bridge, menus]` stays deterministic regardless
 * of which sub-provider finishes first.
 */
export async function collectHostDynamicItemsProgressive(
  ctx: HostDynamicItemsContext,
  providers: HostDynamicSubProviders,
): Promise<LauncherItem[]> {
  const slots: LauncherItem[][] = [[], [], [], []]
  let settledCount = 0
  const totalSlots = slots.length

  const mergeSlots = (): LauncherItem[] => [
    ...slots[0],
    ...slots[1],
    ...slots[2],
    ...slots[3],
  ]

  const runSlot = (
    index: number,
    promise: Promise<LauncherItem[]>,
  ): Promise<LauncherItem[]> =>
    promise.then((items) => {
      slots[index] = items
      settledCount += 1
      // Emit intermediate snapshots as soon as a fast provider (especially local apps)
      // produces results; skip the last slot because registry.ts emits the final result.
      if (
        ctx.onPartial
        && !ctx.signal?.aborted
        && settledCount < totalSlots
        && items.length > 0
      ) {
        ctx.onPartial(mergeSlots())
      }
      return items
    })

  await Promise.all([
    runSlot(0, providers.apps(ctx)),
    runSlot(1, providers.windows(ctx)),
    runSlot(2, providers.bridge(ctx)),
    runSlot(3, providers.menus(ctx)),
  ])

  if (ctx.signal?.aborted) return []
  return mergeSlots()
}

export function registerHostLauncherProviders(): void {
  // Host-owned desktop targets (window). Browser tabs are registered by the
  // first-party Browser plugin (web-open) via desktopTargets.registerProvider.
  registerDesktopTargetProvider(hostWindowTargetProvider)
  setHostLauncherItemsProvider(() => [
    ...getHostPaneControlItems(),
    ...getHostSystemPowerItems(),
    ...getHostAppLauncherStaticItems(),
    ...getDevtoolsHostItems(),
    // Kill Process: first-level command → collect-input second level (suggest list).
    getKillProcessHostItem(),
    // Switch Window: first-level command → collect-input second level (windows only).
    // Individual windows still appear in global mix via getHostWindowLauncherDynamicItems.
    getSwitchWindowHostItem(),
  ])
  setHostLauncherDynamicItemsProvider(async (ctx) => {
    // Process terminate is NOT first-level dynamic. Use getKillProcessHostItem (static).
    // Window focus: both static L2 command and first-level dynamic mix (below).
    // Fast local apps emit via `onPartial` immediately while windows, browser tabs,
    // and macOS AX foreground menus stream in progressively without blocking apps.
    const q = ctx.query.trim()
    return measureLauncherPerf(
      'host-provider:all',
      () => collectHostDynamicItemsProgressive(ctx, {
        apps: (subCtx) => measureLauncherPerf(
          'host-provider:app-items',
          () => getHostAppLauncherDynamicItems(subCtx),
          (items) => ({ queryLength: q.length, itemCount: items.length }),
        ),
        windows: (subCtx) => measureLauncherPerf(
          'host-provider:window-items',
          () => getHostWindowLauncherDynamicItems(subCtx),
          (items) => ({ queryLength: q.length, itemCount: items.length }),
        ),
        // D3: Chromium tabs only (never fan-out to all DesktopTarget providers).
        bridge: (subCtx) => measureLauncherPerf(
          'host-provider:bridge-items',
          () => getDesktopBridgeLauncherDynamicItems(subCtx),
          (items) => ({ queryLength: q.length, itemCount: items.length }),
        ).catch((error) => {
          console.warn('[launcher] desktop bridge dynamic items failed:', error)
          return [] as LauncherItem[]
        }),
        // Foreground app menu commands (macOS AX): skipped on empty open; negative scoreBias.
        menus: (subCtx) => measureLauncherPerf(
          'host-provider:menu-items',
          () => getHostForegroundMenuLauncherDynamicItems(subCtx),
          (items) => ({ queryLength: q.length, itemCount: items.length }),
        ).catch((error) => {
          console.warn('[launcher] foreground menu items failed:', error)
          return [] as LauncherItem[]
        }),
      }),
      (items) => ({
        queryLength: q.length,
        itemCount: items.length,
        emptyOpen: !q,
      }),
    )
  })
}
