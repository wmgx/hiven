/**
 * LauncherCommandTag — blue command label in the shared input-row protocol (package 4).
 * Visual cousin of ObjectBlockToken; not clipboard semantics.
 */

import { ArrowLeft } from 'lucide-react'
import type { Locale } from '../../i18n'
import { t } from '../../i18n'
import type { IconRef } from '../../workspace/launcher/types'
import { PluginIcon } from '../../ui/PluginIcon'

export function LauncherCommandTag({
  title,
  icon,
  onRemove,
  locale,
}: {
  title: string
  icon?: IconRef
  onRemove: () => void
  locale: Locale
}) {
  return (
    <button
      type="button"
      className="launcher-command-tag"
      data-testid="launcher-command-tag"
      title={`${title} · ${t(locale, 'palette.commandTagRemove')}`}
      onClick={onRemove}
      aria-label={`${title} · ${t(locale, 'palette.commandTagRemove')}`}
    >
      <ArrowLeft size={12} className="launcher-command-tag-back" aria-hidden />
      {icon != null && (
        <span className="launcher-command-tag-ico" aria-hidden>
          <PluginIcon icon={icon} title={title} small />
        </span>
      )}
      <span className="launcher-command-tag-title">{title}</span>
    </button>
  )
}

/** Compact parameter summary chip shown in command header trail. */
function LauncherParamValueChip({
  label,
  value,
}: {
  label: string
  value: string
}) {
  const text = label ? `${label}: ${value}` : value
  const contents = label ? (
    <>
      <span className="launcher-param-chip-label">{label}</span>
      <span className="launcher-param-chip-sep" aria-hidden>:</span>
      <span className="launcher-param-chip-value">{value}</span>
    </>
  ) : value
  return (
    <span
      className="launcher-param-chip"
      data-testid="launcher-param-chip"
      title={text}
    >
      {contents}
    </span>
  )
}

const MAX_VISIBLE_PARAM_CHIPS = 2

/**
 * Committed param trail: keep the row single-line.
 * Shows the most recent chips; older ones collapse into +N (title lists all).
 */
export function LauncherParamChipTrail({
  chips,
  maxVisible = MAX_VISIBLE_PARAM_CHIPS,
}: {
  chips: Array<{ label: string; value: string }>
  maxVisible?: number
}) {
  if (chips.length === 0) return null
  const limit = Math.max(1, maxVisible)
  const overflow = chips.length > limit ? chips.slice(0, chips.length - limit) : []
  const visible = chips.length > limit ? chips.slice(-limit) : chips
  const overflowTitle = overflow.map((chip) => `${chip.label}: ${chip.value}`).join('\n')

  return (
    <span className="launcher-param-chip-trail" data-testid="launcher-param-chip-trail">
      {overflow.length > 0 && (
        <span
          className="launcher-param-chip launcher-param-chip-more"
          data-testid="launcher-param-chip-more"
          title={overflowTitle}
        >
          +{overflow.length}
        </span>
      )}
      {visible.map((chip) => (
        <LauncherParamValueChip key={`${chip.label}:${chip.value}`} label={chip.label} value={chip.value} />
      ))}
    </span>
  )
}
