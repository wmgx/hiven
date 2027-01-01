import { registerHotkeyReloadParticipant } from './pageReload'
import { runLauncherTask } from '../workspace/settingsLauncherTasks'

/** Global shortcuts live in the launcher: while settings record one, have the launcher pause them. */
export function pauseShortcutsThroughLauncher(): () => void {
  let disposed = false
  let unregister: () => void = () => undefined
  const register = () => {
    unregister = registerHotkeyReloadParticipant('global-launcher', {
      stop: async () => { if (!disposed) await runLauncherTask('hotkeys.pause') },
      resume: () => {
        void runLauncherTask('hotkeys.resume').catch((error) => console.warn('[hiven] Could not resume shortcuts:', error))
        if (!disposed) register()
      },
    })
  }
  register()
  return () => { disposed = true; unregister() }
}
