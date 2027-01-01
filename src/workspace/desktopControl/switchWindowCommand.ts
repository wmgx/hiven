/**
 * Switch Window as a first-level host command with collect-input second level
 * (same UX as Kill Process: select command → filter suggestions → pick row → focus).
 *
 * Global mixed ranking of individual windows stays on getHostWindowLauncherDynamicItems.
 */

import launcherHost from '../../i18n/locales/launcherHost'
import type {
  LauncherItem,
  LauncherOutput,
  LauncherResultChoice,
  LauncherSuggestContext,
} from '../launcher/types'
import {
  focusDesktopWindow,
  getDesktopWindowPlatform,
  listSwitchableWindowsForFilter,
  type DesktopWindow,
} from './windows'
import { translate } from '../../i18n'

function windowToChoice(entry: {
  win: DesktopWindow
  title: string
  subtitle: string
  icon: string
}): LauncherResultChoice {
  const { win, title, subtitle, icon } = entry
  return {
    id: `window:${win.id}`,
    title,
    titleI18n: { en: title, zh: title },
    subtitle,
    subtitleI18n: { en: subtitle, zh: subtitle },
    icon,
    primaryAction: async () => {
      try {
        await focusDesktopWindow(win.id)
        return { ok: true as const }
      } catch (error) {
        return {
          ok: false as const,
          message: error instanceof Error ? error.message : String(error),
        }
      }
    },
  }
}

async function loadWindowChoices(
  filter: string,
  locale: LauncherSuggestContext['locale'],
): Promise<LauncherResultChoice[]> {
  const list = await listSwitchableWindowsForFilter(filter, locale)
  return list.map(windowToChoice)
}

/**
 * Static first-level host command: "Switch Window".
 * Second level uses collect-input + suggest — only windows, filterable.
 */
export function getSwitchWindowHostItem(): LauncherItem {
  const item: LauncherItem = {
    systemKey: 'host:window:switch-command',
    kind: 'host',
    display: {
      title: launcherHost.en.switchWindowTitle,
      titleI18n: { en: launcherHost.en.switchWindowTitle, zh: launcherHost.zh.switchWindowTitle },
      subtitle: launcherHost.en.switchWindowSubtitle,
      subtitleI18n: {
        en: launcherHost.en.switchWindowSubtitle,
        zh: launcherHost.zh.switchWindowSubtitle,
      },
      icon: 'AppWindow',
      aliases: [
        'switch window',
        'switch',
        'focus window',
        'window',
        'windows',
        '切换窗口',
        '切窗口',
        '窗口切换',
        '切到',
        '窗口',
      ],
      kindLabel: launcherHost.en.kindWindow,
      kindLabelI18n: { en: launcherHost.en.kindWindow, zh: launcherHost.zh.kindWindow },
    },
    behavior: {
      type: 'collect-input',
      input: {
        placeholder: launcherHost.en.switchWindowPlaceholder,
        placeholderI18n: {
          en: launcherHost.en.switchWindowPlaceholder,
          zh: launcherHost.zh.switchWindowPlaceholder,
        },
        allowEmptyInput: true,
        emptyInputMessage: launcherHost.en.switchWindowEmptyInput,
        emptyInputMessageI18n: {
          en: launcherHost.en.switchWindowEmptyInput,
          zh: launcherHost.zh.switchWindowEmptyInput,
        },
      },
    },
    surfaces: ['global-launcher'],
    requiredCapabilities: ['desktop-windows'],
    recordUsage: true,
    prepare: async () => {
      const platform = await getDesktopWindowPlatform()
      return platform === 'macos' ? item : { ...item, prepare: undefined, recordUsage: false, experienceRecord: false }
    },
    suggest: async (ctx: LauncherSuggestContext) => {
      const choices = await loadWindowChoices(ctx.inputText, ctx.locale)
      return { choices } satisfies LauncherOutput
    },
    execute: async (ctx) => {
      // Free-text submit without picking a row: unique match → focus.
      const filter = (ctx.input?.text ?? '').trim()
      const choices = await loadWindowChoices(filter, ctx.locale)
      if (choices.length === 1) {
        const result = await choices[0].primaryAction()
        return (result ?? { ok: true }) as import('../launcher/types').LauncherExecuteResult
      }
      if (choices.length === 0) {
        return {
          ok: false as const,
          message: translate(ctx.locale, 'launcherHost', 'windowNoMatch'),
        }
      }
      return {
        ok: false as const,
        message: translate(ctx.locale, 'launcherHost', 'windowMultiple'),
      }
    },
  }
  return item
}
