import { openPluginPageWindow } from '../../workspace/pluginPageWindow'
import { useCallback, useRef, useState, type RefObject } from 'react'
import type { LauncherController } from '../../workspace/launcher/controller'
import type { LauncherItem as DomainLauncherItem } from '../../workspace/launcher/types'
import type { GlobalLauncherItem } from './GlobalLauncherItems'
import {
  buildItemPermissionFrame,
  executeGlobalLauncherDomainItem,
  getPluginSurfaceDefinition,
  grantGlobalLauncherItemPermissions,
  resolvePluginSurfaceTarget,
  type LauncherItemPermissionFrame,
  type PluginSurfaceTarget,
} from './GlobalLauncherSelection'
import { detectClipboardFilePath } from '../../launcher/clipboard/clipboardSnapshot'
import { suppressStandaloneLauncherBlur } from '../../workspace/launcherBlurGuard'
import {
  focusKeptPluginSurfaceWindow,
  getPluginSurfaceShortcutPresentation,
  showPluginSurfaceWindow,
} from '../../workspace/windowManager/pluginSurfaceWindows'
import { isNativeDesktopRuntime } from '../../utils/runtimeEnv'
import { showToast } from '../../workspace/toast'
import { t, type Locale } from '../../i18n'
import { useAppStore } from '../../store'
import {
  TelemetryEvents,
  measureLatency,
  trackBehavior,
} from '../../workspace/telemetry'

type UseGlobalLauncherSelectionControllerInput = {
  controllerRef: RefObject<LauncherController | null>
  standaloneLauncher: boolean
  overlay: boolean
  restoreFocus: () => void
  setOpen: (open: boolean) => void
  clearPluginSurfaceTool: () => void
  openPluginSurface: (target: PluginSurfaceTarget) => void | Promise<void>
  grantPluginPermissions: (pluginId: string, permissions: string[]) => void
  focusSearchInputAfterBack: () => void
  objectBlockText?: string
  objectBlockTextIsFileContent?: boolean
  locale: Locale
}

/** Resolve Object Block / clipboard text into surface initialText (load file when payload is a path). */
export async function resolveSurfaceInitialText(raw: string | undefined, alreadyRead = false, mode?: 'literal'): Promise<string | undefined> {
  if (alreadyRead || mode === 'literal') return raw
  if (!raw?.trim()) return undefined
  const text = raw
  const filePath = detectClipboardFilePath(text)
  if (!filePath) return text
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    return await invoke<string>('read_text_material_file', { path: filePath.path })
  } catch (error) {
    console.warn('[hiven] Failed to read clipboard file path for plugin surface:', filePath.path, error)
    // Fall back to path string so surface can still show / allow manual open
    return text
  }
}

export function useGlobalLauncherSelectionController({
  controllerRef,
  standaloneLauncher,
  clearPluginSurfaceTool,
  openPluginSurface,
  grantPluginPermissions,
  focusSearchInputAfterBack,
  objectBlockText,
  objectBlockTextIsFileContent,
  locale,
}: UseGlobalLauncherSelectionControllerInput) {
  const [itemPermissionFrame, setItemPermissionFrame] = useState<LauncherItemPermissionFrame | null>(null)
  const openingSurfaceRef = useRef(false)

  const executeDomainItem = useCallback((item: DomainLauncherItem, customizeParams = false) => {
    executeGlobalLauncherDomainItem({
      item,
      controller: controllerRef.current,
      customizeParams,
      objectBlockText,
    })
  }, [controllerRef, objectBlockText])

  const selectItem = useCallback((item: GlobalLauncherItem | undefined, customizeParams = false) => {
    if (!item) return

    if (item.kind === 'domain') {
      // Controller.selectItem records general item_select; here only surface-routing.
      const pluginSurfaceTarget = resolvePluginSurfaceTarget(item.domainItem)
      if (pluginSurfaceTarget) {
        if (openingSurfaceRef.current) return
        openingSurfaceRef.current = true
        const selectionController = controllerRef.current
        void (async () => {
          const surface = getPluginSurfaceDefinition(pluginSurfaceTarget)
          if (!surface) {
            showToast(
              t(locale, 'palette.surfaceUnavailable', {
                pluginId: pluginSurfaceTarget.pluginId,
                surfaceId: pluginSurfaceTarget.surfaceId,
              }),
              'error',
            )
            return
          }
          const initialText = await resolveSurfaceInitialText(objectBlockText, objectBlockTextIsFileContent, surface.surface.initialTextMode)
          const target: PluginSurfaceTarget = {
            ...pluginSurfaceTarget,
            initialText,
          }
          // Window-presentation surfaces (clipboard history) open as independent
          // windows. Suppress + smart blur keep Global Launcher open alongside them.
          if (getPluginSurfaceShortcutPresentation(target) === 'window') {
            if (isNativeDesktopRuntime()) {
              trackBehavior(TelemetryEvents.surfaceWindowOpen, {
                pluginId: target.pluginId,
                surfaceId: target.surfaceId,
              })
              // Cover focus handoff before the companion window is focused/visible.
              suppressStandaloneLauncherBlur(2_000)
              const state = useAppStore.getState()
              const fromLauncherList = standaloneLauncher && state.globalLauncherOpen
                && !state.launcherHostSurfaceTarget && !state.pluginSurfaceToolTarget
              await showPluginSurfaceWindow(target, fromLauncherList ? { pasteTarget: 'launcher' } : undefined)
              selectionController?.recordSuccessfulSelection(item.domainItem)
              return
            }
          }
          if (standaloneLauncher && !target.initialText?.trim() && await focusKeptPluginSurfaceWindow(target)) {
            selectionController?.recordSuccessfulSelection(item.domainItem)
            useAppStore.getState().setGlobalLauncherOpen(false)
            return
          }
          const { globalLauncherSessionId } = useAppStore.getState()
          const isSameSession = () => {
            const current = useAppStore.getState()
            return current.globalLauncherOpen && current.globalLauncherSessionId === globalLauncherSessionId
          }
          if (standaloneLauncher && await openPluginPageWindow(target, isSameSession)) {
            selectionController?.recordSuccessfulSelection(item.domainItem)
            return
          }
          clearPluginSurfaceTool()
          trackBehavior(TelemetryEvents.surfaceOpen, {
            pluginId: target.pluginId,
            surfaceId: target.surfaceId,
            hasInitialText: Boolean(target.initialText?.trim()),
          })
          await measureLatency(TelemetryEvents.surfaceOpenLatency, () => openPluginSurface(target), {
            pluginId: target.pluginId,
            surfaceId: target.surfaceId,
          })
          selectionController?.recordSuccessfulSelection(item.domainItem)
        })().catch((error) => {
          console.error('[hiven] Failed to open plugin surface:', error)
          showToast(t(locale, 'scripts.pluginUnavailable'), 'error')
          focusSearchInputAfterBack()
        }).finally(() => {
          openingSurfaceRef.current = false
        })
        return
      }

      const permissionFrame = buildItemPermissionFrame(item.domainItem, customizeParams)
      if (permissionFrame) {
        setItemPermissionFrame(permissionFrame)
        return
      }

      executeDomainItem(item.domainItem, customizeParams)
      return
    }
  }, [clearPluginSurfaceTool, controllerRef, executeDomainItem, focusSearchInputAfterBack, locale, objectBlockText, objectBlockTextIsFileContent, openPluginSurface, standaloneLauncher])

  const grantItemPermissionsAndRun = useCallback(() => {
    if (!itemPermissionFrame) return
    grantGlobalLauncherItemPermissions(itemPermissionFrame, grantPluginPermissions as never)
    const item = itemPermissionFrame.item
    const customizeParams = itemPermissionFrame.customizeParams
    setItemPermissionFrame(null)
    executeDomainItem(item, customizeParams)
  }, [executeDomainItem, grantPluginPermissions, itemPermissionFrame])

  const cancelItemPermissionPrompt = useCallback(() => {
    setItemPermissionFrame(null)
    focusSearchInputAfterBack()
  }, [focusSearchInputAfterBack])

  return {
    itemPermissionFrame,
    setItemPermissionFrame,
    selectItem,
    grantItemPermissionsAndRun,
    cancelItemPermissionPrompt,
  }
}
