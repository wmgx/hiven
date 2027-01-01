/**
 * host.window DesktopTargetProvider — wraps desktopControl/windows listing.
 */

import {
  getHostWindowLauncherDynamicItems,
  focusDesktopWindow,
  stripWindowQueryPrefix,
} from '../desktopControl/windows'
import type { DesktopTarget, DesktopTargetProvider, DesktopTargetQueryContext } from './types'
import launcherHost from '../../i18n/locales/launcherHost'

/**
 * Provider that lists focus targets only (close stays on prefix path via getHostWindowLauncherDynamicItems).
 */
export const hostWindowTargetProvider: DesktopTargetProvider = {
  id: 'host.window',
  title: launcherHost.en.windowProviderTitle,
  titleI18n: { en: launcherHost.en.windowProviderTitle, zh: launcherHost.zh.windowProviderTitle },
  priority: 0,
  async list(ctx: DesktopTargetQueryContext): Promise<DesktopTarget[]> {
    if (ctx.surfaceId !== 'global-launcher') return []
    const { mode } = stripWindowQueryPrefix(ctx.query)
    // Close mode handled by legacy path that emits L2 items (not primary nav targets).
    if (mode === 'close') return []

    // Single list path — no double fetch.
    const items = await getHostWindowLauncherDynamicItems({
      query: ctx.query,
      surfaceId: ctx.surfaceId,
      locale: ctx.locale,
      signal: ctx.signal,
    })
    if (mode === 'search' || mode === 'focus') {
      return items
        .filter((i) => i.systemKey.includes(':focus:'))
        .map((item) => ({
          id: item.systemKey,
          sourceId: 'host.window' as const,
          kind: 'window' as const,
          title: item.display.title,
          subtitle: item.display.subtitle,
          appName: item.display.subtitle,
          actionClass: 'focus' as const,
          icon: item.display.icon,
          keywords: item.display.aliases,
          persistable: item.recordUsage === false ? false : undefined,
        }))
    }
    return []
  },
  async activate(target): Promise<void> {
    const prefix = 'host.window:focus:native:'
    if (!target.id.startsWith(prefix)) throw new Error('No activate handler')
    await focusDesktopWindow(target.id.slice(prefix.length))
  },
}
