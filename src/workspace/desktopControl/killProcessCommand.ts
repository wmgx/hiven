/**
 * Kill Process as a first-level host command with collect-input second level
 * (same UX as web-open: select command → type to filter suggestions → pick row → L2 confirm).
 */

import { translate, type Locale } from '../../i18n'
import launcherHost from '../../i18n/locales/launcherHost'
import type {
  LauncherExecuteResult,
  LauncherItem,
  LauncherOutput,
  LauncherResultChoice,
  LauncherSuggestContext,
} from '../launcher/types'
import { auditL2Action } from './audit'
import {
  clearDesktopProcessListCache,
  listDesktopProcessesCached,
  QUERY_PROCESS_LIMIT,
  type DesktopProcess,
} from './processes'
import { hasTauriBridge } from '../../utils/runtimeEnv'

function processBaseName(name: string): string {
  const parts = name.split(/[/\\]/)
  return parts[parts.length - 1] || name
}

function formatMemory(bytes: number | undefined): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes <= 0) return '—'
  const mb = bytes / (1024 * 1024)
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`
  if (mb >= 10) return `${Math.round(mb)} MB`
  if (mb >= 1) return `${mb.toFixed(1)} MB`
  return `${Math.round(bytes / 1024)} KB`
}

function formatCpu(cpu: number | undefined): string {
  if (cpu == null || !Number.isFinite(cpu)) return '—'
  return `${cpu.toFixed(1)}%`
}

/** Prefer real app icon via native appId; fall back to lucide heuristics. */
function processIcon(proc: DesktopProcess): string {
  if (proc.appId) return `app-icon:${proc.appId}`
  const base = processBaseName(proc.name).toLowerCase()
  if (base.includes('chrome') || base.includes('helper')) return 'Globe'
  if (base.includes('edge')) return 'Globe'
  if (base.includes('safari')) return 'Globe'
  if (base.includes('code') || base.includes('cursor')) return 'Code'
  if (base.includes('node') || base.includes('npm')) return 'Terminal'
  if (base.includes('python') || base.includes('ruby')) return 'Terminal'
  return 'Cpu'
}

function processSubtitle(proc: DesktopProcess): string {
  const cpu = formatCpu(proc.cpuPercent)
  const mem = formatMemory(proc.memoryBytes)
  return `CPU ${cpu} · MEM ${mem} · pid ${proc.pid}`
}

function isTauriRuntime(): boolean {
  return hasTauriBridge()
}

async function terminateDesktopProcess(pid: number, force = false, locale: Locale = 'en'): Promise<void> {
  if (!isTauriRuntime()) throw new Error(translate(locale, 'launcherHost', 'processTerminateDesktopOnly'))
  const { invoke } = await import('@tauri-apps/api/core')
  await invoke('terminate_desktop_process', { pid, force })
}

function buildTerminateConfirmResult(proc: DesktopProcess, locale: Locale = 'en'): LauncherExecuteResult {
  const base = processBaseName(proc.name)
  const summary = processSubtitle(proc)
  const targetLine = `${base} · ${summary}`
  return {
    ok: true,
    output: {
      choices: [
        {
          id: 'confirm-terminate-process',
          title: launcherHost.en.killProcessConfirmTitle,
          titleI18n: { en: launcherHost.en.killProcessConfirmTitle, zh: launcherHost.zh.killProcessConfirmTitle },
          subtitle: targetLine,
          subtitleI18n: { en: targetLine, zh: targetLine },
          icon: processIcon(proc),
          tone: 'danger',
          primaryAction: async () => {
            try {
              auditL2Action({ action: 'process.terminate', targetSummary: targetLine })
              await terminateDesktopProcess(proc.pid, false, locale)
              clearDesktopProcessListCache()
              return { ok: true as const }
            } catch (error) {
              return {
                ok: false as const,
                message: error instanceof Error ? error.message : String(error),
              }
            }
          },
        },
        {
          id: 'cancel-terminate-process',
          title: launcherHost.en.powerCancel,
          titleI18n: { en: launcherHost.en.powerCancel, zh: launcherHost.zh.powerCancel },
          subtitle: launcherHost.en.killProcessCancelSubtitle,
          subtitleI18n: { en: launcherHost.en.killProcessCancelSubtitle, zh: launcherHost.zh.killProcessCancelSubtitle },
          icon: 'X',
          tone: 'muted',
          primaryAction: async () => ({ ok: true as const, keepOpen: true as const }),
        },
      ],
    },
  }
}

function processToChoice(proc: DesktopProcess, locale: Locale = 'en'): LauncherResultChoice {
  const base = processBaseName(proc.name)
  const subtitle = processSubtitle(proc)
  return {
    id: `process:${proc.pid}`,
    title: base,
    titleI18n: { en: base, zh: base },
    subtitle,
    subtitleI18n: { en: subtitle, zh: subtitle },
    icon: processIcon(proc),
    primaryAction: async () => buildTerminateConfirmResult(proc, locale),
  }
}

async function loadProcessChoices(filter: string, locale: Locale = 'en'): Promise<LauncherResultChoice[]> {
  // One native snapshot + client filter (no re-ps per keystroke).
  const list = await listDesktopProcessesCached(filter.trim() || '*')
  return list.slice(0, QUERY_PROCESS_LIMIT).map((proc) => processToChoice(proc, locale))
}

/**
 * Static first-level host command: "Kill Process".
 * Second level uses collect-input + suggest (same pattern as web-open history).
 */
export function getKillProcessHostItem(): LauncherItem {
  return {
    systemKey: 'host:process:kill-command',
    kind: 'host',
    display: {
      title: launcherHost.en.killProcessTitle,
      titleI18n: { en: launcherHost.en.killProcessTitle, zh: launcherHost.zh.killProcessTitle },
      subtitle: launcherHost.en.killProcessSubtitle,
      subtitleI18n: {
        en: launcherHost.en.killProcessSubtitle,
        zh: launcherHost.zh.killProcessSubtitle,
      },
      icon: 'Cpu',
      aliases: [
        'kill',
        'kill process',
        'terminate',
        'end process',
        '杀',
        '结束',
        '结束进程',
        '杀进程',
        '进程',
        'process',
      ],
      kindLabel: launcherHost.en.killProcessKind,
      kindLabelI18n: { en: launcherHost.en.killProcessKind, zh: launcherHost.zh.killProcessKind },
    },
    behavior: {
      type: 'collect-input',
      input: {
        placeholder: launcherHost.en.killProcessPlaceholder,
        placeholderI18n: {
          en: launcherHost.en.killProcessPlaceholder,
          zh: launcherHost.zh.killProcessPlaceholder,
        },
        allowEmptyInput: true,
        emptyInputMessage: launcherHost.en.killProcessEmptyInput,
        emptyInputMessageI18n: {
          en: launcherHost.en.killProcessEmptyInput,
          zh: launcherHost.zh.killProcessEmptyInput,
        },
      },
    },
    surfaces: ['global-launcher'],
    requiredCapabilities: ['desktop-processes'],
    recordUsage: true,
    // Stable id for usage learning of the command itself.
    suggest: async (ctx: LauncherSuggestContext) => {
      // Empty list → true empty state in CollectInputFrame (no fake selectable row).
      const choices = await loadProcessChoices(ctx.inputText, ctx.locale)
      return { choices } satisfies LauncherOutput
    },
    execute: async (ctx) => {
      // Free-text submit without picking a row: try exact/unique name match → L2 confirm.
      const filter = (ctx.input?.text ?? '').trim()
      const choices = await loadProcessChoices(filter, ctx.locale)
      if (choices.length === 1) {
        const result = await choices[0].primaryAction()
        return (result ?? { ok: true }) as import('../launcher/types').LauncherExecuteResult
      }
      if (choices.length === 0) {
        return {
          ok: false as const,
          message: translate(ctx.locale, 'launcherHost', 'processNoMatch'),
        }
      }
      // Multiple matches: stay on suggest list (caller should select).
      return {
        ok: false as const,
        message: translate(ctx.locale, 'launcherHost', 'processMultiple'),
      }
    },
  }
}

export type { Locale }
