import type { PluginImageAnalysisApi, PluginImageAnalysisResult, PluginPermissionSnapshot } from './pluginTypes'
import { requirePluginPermissions } from './pluginPermissions'
import { hasTauriBridge } from '../utils/runtimeEnv'

const MAX_IMAGE_BYTES = 10 * 1024 * 1024

function isMacDesktop(): boolean {
  return hasTauriBridge()
    && /Mac/i.test(navigator.platform)
}

export function createPluginImageAnalysis(
  permissions?: PluginPermissionSnapshot,
): PluginImageAnalysisApi | undefined {
  if (!isMacDesktop()) return undefined
  if (permissions && !permissions['clipboard.image']?.granted) return undefined
  return {
    async recognizeText(bytes) {
      if (permissions) requirePluginPermissions(permissions, ['clipboard.image'])
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0 || bytes.byteLength > MAX_IMAGE_BYTES) {
        throw new TypeError('Image bytes must be between 1 byte and 10 MiB')
      }
      const { invoke } = await import('@tauri-apps/api/core')
      return invoke<PluginImageAnalysisResult>('recognize_image_text', bytes)
    },
  }
}
