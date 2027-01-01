/**
 * Global shortcut to summon Quick Editor from settings.
 * Supports accelerator + disabled (same shape as globalPinnedLauncherShortcut).
 */
import { registerHotkeyReloadParticipant } from './pageReload'
import { useAppStore, type GlobalPinnedLauncherShortcut } from '../store'
import { showQuickEditorSurface } from '../workspace/quickEditor/quickEditorRequests'
import { createSerialTaskQueue, normalizeTauriAccelerator, shortcutIdentity, toErrorMessage } from './shared'
import { isNativeDesktopRuntime } from '../utils/runtimeEnv'

type GlobalShortcutApi = typeof import('@tauri-apps/plugin-global-shortcut')

let installed = false
let unsubscribeStore: (() => void) | null = null
let currentAccelerator: string | null = null
let currentRegistration: { generation: number } | null = null
let syncGeneration = 0
const enqueueSync = createSerialTaskQueue()

export function installQuickEditorHotkeys(): () => void {
  if (installed) return () => {}
  installed = true

  void syncShortcut(useAppStore.getState().settings.quickEditorShortcut ?? { kind: 'disabled' })
  unsubscribeStore = useAppStore.subscribe((state, previousState) => {
    const next = state.settings.quickEditorShortcut
    const previous = previousState.settings.quickEditorShortcut
    if (shortcutIdentity(next) !== shortcutIdentity(previous)) {
      void syncShortcut(next ?? { kind: 'disabled' })
    }
  })

  return registerHotkeyReloadParticipant('quick-editor', {
    resume: installQuickEditorHotkeys,
    stop: () => {
      installed = false
      syncGeneration += 1
      unsubscribeStore?.()
      unsubscribeStore = null
      return enqueueSync(async () => {
        await unregisterCurrentAccelerator()
        if (currentAccelerator) throw new Error('Could not release Quick Editor shortcut')
      })
    },
  })
}

function syncShortcut(shortcut: GlobalPinnedLauncherShortcut) {
  const generation = ++syncGeneration
  void enqueueSync(() => syncShortcutNow(shortcut, generation))
}

async function syncShortcutNow(shortcut: GlobalPinnedLauncherShortcut, generation: number) {
  if (!isNativeDesktopRuntime()) return

  await unregisterCurrentAccelerator()
  if (generation !== syncGeneration) return
  if (currentAccelerator) {
    if (shortcut.kind === 'accelerator' && normalizeTauriAccelerator(shortcut.accelerator) === currentAccelerator && currentRegistration) {
      currentRegistration.generation = generation
      updateShortcutStatus(shortcut, 'Registered')
    } else {
      updateShortcutStatus(shortcut, 'Registration failed', 'Could not release previous shortcut')
    }
    return
  }

  if (shortcut.kind === 'disabled') {
    updateShortcutStatus(shortcut, 'Disabled')
    return
  }

  if (shortcut.kind === 'double-modifier') {
    updateShortcutStatus(
      shortcut,
      'Registration failed',
      'Quick Editor does not support double-modifier shortcuts; record a key combo instead.',
    )
    return
  }

  await registerAccelerator(shortcut, generation)
}

async function registerAccelerator(
  shortcut: Extract<GlobalPinnedLauncherShortcut, { kind: 'accelerator' }>,
  generation: number,
) {
  try {
    const accelerator = normalizeTauriAccelerator(shortcut.accelerator)
    const { register, isRegistered } = await loadGlobalShortcutApi()

    const launcher = useAppStore.getState().settings.globalPinnedLauncherShortcut
    if (
      launcher.kind === 'accelerator' &&
      normalizeTauriAccelerator(launcher.accelerator) === accelerator
    ) {
      updateShortcutStatus(shortcut, 'Registration failed', 'Shortcut is already used by Global Launcher')
      return
    }

    const occupied = await isRegistered(accelerator)
    if (generation !== syncGeneration) return
    if (occupied) {
      // isRegistered does not identify an owner. Only release our own prior key.
      updateShortcutStatus(shortcut, 'Registration failed', 'Shortcut is already registered')
      return
    }

    const registration = { generation }
    await register(accelerator, (event) => {
      if (!installed || currentRegistration !== registration || registration.generation !== syncGeneration || event.state !== 'Pressed') return
      const current = useAppStore.getState().settings.quickEditorShortcut
      if (shortcutIdentity(current) !== shortcutIdentity(shortcut)) return
      void routeQuickEditorShortcut()
    })
    currentAccelerator = accelerator
    currentRegistration = registration
    if (generation !== syncGeneration) {
      await unregisterCurrentAccelerator()
      return
    }
    const registered = await isRegistered(accelerator)
    if (generation === syncGeneration) {
      updateShortcutStatus(shortcut, registered ? 'Registered' : 'Registration pending')
    }
  } catch (error) {
    if (generation === syncGeneration) {
      updateShortcutStatus(shortcut, 'Registration failed', toErrorMessage(error))
    }
  }
}

export async function routeQuickEditorShortcut(): Promise<void> {
  try {
    await showQuickEditorSurface()
  } catch (error) {
    console.warn('[hiven] Failed to open Quick Editor from global shortcut:', error)
  }
}

async function unregisterCurrentAccelerator() {
  if (!currentAccelerator || !isNativeDesktopRuntime()) return
  const accelerator = currentAccelerator
  try {
    const { unregister } = await loadGlobalShortcutApi()
    await unregister(accelerator)
    if (currentAccelerator === accelerator) {
      currentAccelerator = null
      currentRegistration = null
    }
  } catch (error) {
    console.warn('[hiven] Failed to unregister Quick Editor shortcut:', error)
  }
}

function updateShortcutStatus(
  shortcut: GlobalPinnedLauncherShortcut,
  registrationStatus: string,
  registrationError?: string,
) {
  const current = useAppStore.getState().settings.quickEditorShortcut
  if (shortcutIdentity(current) !== shortcutIdentity(shortcut)) return
  useAppStore.getState().updateSetting('quickEditorShortcut', {
    ...current,
    registrationStatus,
    registrationError,
  })
}

function loadGlobalShortcutApi(): Promise<GlobalShortcutApi> {
  return import('@tauri-apps/plugin-global-shortcut')
}
