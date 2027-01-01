import { invoke } from '@tauri-apps/api/core'
import type { Update } from '@tauri-apps/plugin-updater'
import type { Locale } from '../i18n'
import { useAppStore } from '../store'
import { isSettingsWindow } from './settingsWindow'
import type { ShortcutRecordingClaim } from '../hotkeys/pageReload'

const SETTINGS_TASK_EVENT = 'hiven://settings-task'
const plugins = () => import('./pluginRuntime')

let update: Update | null = null
let shortcutPause: ShortcutRecordingClaim | null = null

/**
 * Work only the launcher window may do, requested from settings. Settings inside
 * the launcher call it directly; the settings window asks the launcher.
 * The names are also listed in `settings_window.rs`.
 */
const tasks = {
  'plugin.enable': async (id: string) => (await plugins()).enablePlugin(id),
  'plugin.disable': async (id: string) => (await plugins()).disablePlugin(id),
  'plugin.reload': async (id: string) => (await plugins()).reloadPlugin(id),
  'plugin.uninstall': async (id: string) => (await plugins()).uninstallPlugin(id),
  'plugin.check-update': async (id: string) => { await (await plugins()).checkInstalledPluginUpdate(id) },
  'plugin.update': async (id: string) => { await (await plugins()).updateInstalledPlugin(id) },
  'plugin.import-folder': async (path: string) => { await (await plugins()).importLocalPluginDirectory(path) },
  'plugin.import-zip': async (path: string) => { await (await plugins()).importPluginZip(path) },
  'plugin.import-zip-url': async (url: string) => { await (await plugins()).importPluginZipUrl(url) },
  'plugin.import-github': async (url: string) => { await (await plugins()).importGithubDirectory(url) },
  'plugin.open-folder': async (path: string) => (await plugins()).openPluginDir(path),
  'plugin.dev-watch': async (id: string) => (await plugins()).watchDevPlugin(id),
  'plugin.dev-unwatch': async (id: string) => (await plugins()).unwatchDevPlugin(id),
  'plugin.dev-reload': async (id: string) => (await plugins()).reloadDevPlugin(id),
  'plugin.dev-remove': async (id: string) => (await plugins()).removeDevPlugin(id),
  'app.check-update': async (): Promise<string | null> => {
    update = await (await import('@tauri-apps/plugin-updater')).check()
    return update?.version ?? null
  },
  'app.install-update': async () => {
    if (!update) throw new Error('Check for updates first')
    await update.downloadAndInstall()
  },
  'app.relaunch': async () => (await import('@tauri-apps/plugin-process')).relaunch(),
  'app.set-locale': async (locale: Locale) => {
    const { changeApplicationLocale } = await import('../changeApplicationLocale')
    // The launcher reloads itself, so answer first.
    window.setTimeout(() => {
      void changeApplicationLocale(locale).catch((error) => console.warn('[hiven] Failed to switch language:', error))
    }, 0)
  },
  'app.permissions': async (): Promise<unknown> => invoke('check_macos_permissions'),
  'hotkeys.pause': async () => {
    const { claimShortcutRecordingLease } = await import('../hotkeys/pageReload')
    shortcutPause?.cancel()
    shortcutPause = claimShortcutRecordingLease()
    await shortcutPause.acquired
  },
  'hotkeys.resume': async () => {
    shortcutPause?.cancel()
    shortcutPause = null
  },
}

type Tasks = typeof tasks
type TaskName = keyof Tasks

export async function runLauncherTask<Name extends TaskName>(
  name: Name,
  ...args: Parameters<Tasks[Name]>
): Promise<Awaited<ReturnType<Tasks[Name]>>> {
  const local = tasks[name] as (...values: unknown[]) => Promise<Awaited<ReturnType<Tasks[Name]>>>
  if (!isSettingsWindow()) return local(...args)
  return invoke<Awaited<ReturnType<Tasks[Name]>>>('settings_task_run', { name, args })
}

const LOCALE_SYNC_TIMEOUT_MS = 5_000

/** The launcher switches first; its saved choice then reaches this window, which reloads too. */
export async function changeLocaleThroughLauncher(locale: Locale): Promise<void> {
  await runLauncherTask('app.set-locale', locale)
  await new Promise<void>((resolve, reject) => {
    let stop: () => void = () => undefined
    const timer = window.setTimeout(() => { stop(); reject(new Error('The launcher did not switch language')) }, LOCALE_SYNC_TIMEOUT_MS)
    const check = () => {
      if (useAppStore.getState().locale !== locale) return
      window.clearTimeout(timer)
      stop()
      resolve()
    }
    stop = useAppStore.subscribe(check)
    check()
  })
  window.location.reload()
}

/** Launcher side: do what the settings window asked for. */
export function serveSettingsTasks(): () => void {
  let disposed = false
  let unlisten: (() => void) | undefined
  const serve = async () => {
    const waiting = await invoke<{ id: number; name: string; args: unknown[] }[]>('settings_tasks_take')
    await Promise.all(waiting.map(async ({ id, name, args }) => {
      try {
        if (!Object.hasOwn(tasks, name)) throw new Error('Unknown settings task')
        const value = await (tasks[name as TaskName] as (...values: unknown[]) => Promise<unknown>)(...args)
        await invoke('settings_task_finish', { id, value: value ?? null })
      } catch (error) {
        await invoke('settings_task_finish', { id, error: error instanceof Error ? error.message : String(error) })
      }
    }))
  }
  const run = () => { void serve().catch((error) => console.warn('[hiven] Could not serve the settings window:', error)) }
  void import('@tauri-apps/api/event')
    .then(({ listen }) => listen(SETTINGS_TASK_EVENT, run))
    .then((stop) => {
      if (disposed) { stop(); return }
      unlisten = stop
      // Anything asked for while the launcher was reloading.
      run()
    })
    .catch((error) => console.warn('[hiven] Could not listen for settings tasks:', error))
  return () => { disposed = true; unlisten?.() }
}
