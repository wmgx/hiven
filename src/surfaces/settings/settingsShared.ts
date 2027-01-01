import { useAppStore } from '../../store'
import type { useT } from '../../i18n'
import { redactSecretText } from '../../workspace/ai/openaiCompatibleProvider'

export function formatUserFacingError(
  err: unknown,
  maxLen = 160,
  extraSecret?: string,
): { short: string; full: string } {
  const raw = err instanceof Error ? (err.message || String(err)) : String(err)
  const full = redactSecretText(raw, extraSecret)
  const single = full.replace(/\s+/g, ' ').trim()
  if (single.length <= maxLen) return { short: single, full: single }
  return { short: `${single.slice(0, maxLen - 1)}…`, full: single }
}

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`
  if (tokens >= 1_000) return `${Number((tokens / 1_000).toFixed(0))}K`
  return String(tokens)
}

export function formatHotkeyRegistrationStatus(
  shortcut: ReturnType<typeof useAppStore.getState>['settings']['globalPinnedLauncherShortcut'],
  t: ReturnType<typeof useT>,
): string {
  if (!shortcut) return t('hotkeyStatusPending')
  if (shortcut.registrationError) {
    if (shortcut.registrationError.includes('Accessibility permission is required')) {
      return t('hotkeyAccessibilityRequired')
    }
    if (shortcut.registrationError === 'Could not release previous shortcut') {
      return t('hotkeyRegistrationFailed', { message: t('hotkeyReleaseFailed') })
    }
    if (
      shortcut.registrationError === 'Shortcut is already registered'
      || shortcut.registrationError === 'Shortcut is already used by Global Launcher'
    ) {
      return t('hotkeyRegistrationFailed', { message: t('hotkeyShortcutConflict') })
    }
    return t('hotkeyRegistrationFailed', { message: shortcut.registrationError })
  }
  if (shortcut.kind === 'disabled') return t('hotkeyStatusDisabled')
  const status = shortcut.registrationStatus
  if (!status) return t('hotkeyStatusPending')
  if (status === 'Registered') return t('hotkeyStatusRegistered')
  if (status === 'Disabled') return t('hotkeyStatusDisabled')
  if (status === 'Unregistered') return t('hotkeyStatusUnregistered')
  if (shortcut.kind === 'double-modifier' && status.toLowerCase().includes('registered')) {
    return t('hotkeyStatusDoubleRegistered', { modifier: shortcut.modifier })
  }
  if (status.toLowerCase().includes('accessibility')) return t('hotkeyAccessibilityRequired')
  return t('hotkeyStatusDetail', { status })
}
