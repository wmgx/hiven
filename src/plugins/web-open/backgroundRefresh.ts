import { getPluginHostSdk, type PluginDefinition } from '@hiven/plugin'
import {
  CHROMIUM_SOURCE_ID,
  pushChromiumBridgeConfig,
  registerChromiumTabsProvider,
} from './browserProvider'
import { normalizeBrowserTabsSettings } from './browserTabsModel'
import { importBrowserQueryHistory } from './queryHistory'
import type { WebQuickOpenSettings } from './settings/model'

type WebOpenBackground = NonNullable<PluginDefinition<WebQuickOpenSettings>['background']>

export function createWebOpenBackground(
  clearFaviconWarmTimer: () => void,
): WebOpenBackground {
  return {
    async start(ctx) {
      const browser = normalizeBrowserTabsSettings(ctx.settings.browser)
      pushChromiumBridgeConfig(browser)
      if (!ctx.settings.enabled || !browser.enabled) {
        const stopTimer = () => {
          ctx.signal.removeEventListener('abort', stopTimer)
          clearFaviconWarmTimer()
        }
        ctx.signal.addEventListener('abort', stopTimer, { once: true })
        return stopTimer
      }
      if (ctx.signal.aborted) {
        clearFaviconWarmTimer()
        return
      }
      const index = registerChromiumTabsProvider()
      const stops: Array<() => void> = []
      let stopped = false
      const stop = () => {
        if (stopped) return
        stopped = true
        ctx.signal.removeEventListener('abort', stop)
        clearFaviconWarmTimer()
        for (const unsubscribe of stops) unsubscribe()
        index.stop()
      }
      ctx.signal.addEventListener('abort', stop, { once: true })
      const keep = (unsubscribe: () => void) => {
        if (stopped) unsubscribe()
        else stops.push(unsubscribe)
      }
      try {
        const events = getPluginHostSdk().events
        keep(await events.subscribe('browser.snapshot', (event) => {
          if (!stopped && event.source.channel === CHROMIUM_SOURCE_ID) index.refresh()
        }))
        if (stopped) return stop
        keep(await events.subscribe('browser.opened', (event) => {
          if (stopped || event.source.channel !== CHROMIUM_SOURCE_ID || !event.payload.url) return
          void importBrowserQueryHistory(ctx.storage, ctx.settings.entries, [{
            url: event.payload.url,
            lastVisitTime: event.payload.ts,
          }])
          index.refresh()
        }))
        if (stopped) return stop
        keep(await events.subscribe('browser.activated', (event) => {
          if (!stopped && event.source.channel === CHROMIUM_SOURCE_ID) index.refresh()
        }))
        // Subscribe first, then read: a snapshot arriving during setup is not lost.
        if (!stopped) index.refresh()
      } catch (error) {
        stop()
        throw error
      }
      return stop
    },
  }
}
