import type { LauncherResultChoice } from '../../workspace/launcher/types'
import { getHostOutputIntent } from '../../workspace/launcher/output'

export function isSingleTextResult(choices: LauncherResultChoice[]): boolean {
  if (choices.length !== 1) return false
  const choice = choices[0]
  const text = (choice.preview ?? choice.title ?? '').trim()
  if (!text) return false
  // Confirm dialogs use tone danger/muted — keep list UI.
  if (choice.tone === 'danger' || choice.tone === 'muted') return false
  return ['copy', 'return-to-launcher', 'replace-active-text'].includes(getHostOutputIntent(choice) ?? '')
}
