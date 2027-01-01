import type { ReactNode } from 'react'
import { ValueChip } from '../../ui/ValueChip'

export function SettingGroup({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="sgroup">
      <div className="sgroup-label">{title}</div>
      <div className="scard">{children}</div>
    </div>
  )
}

export function SettingsListRow({
  icon,
  name,
  desc,
  children,
  stacked = false,
}: {
  icon: ReactNode
  name: string
  desc?: string
  children: ReactNode
  stacked?: boolean
}) {
  return (
    <div className={`srow${stacked ? ' srow--stacked' : ''}`}>
      <div className="s-ico">{icon}</div>
      <div className="s-main">
        <div className="s-name">{name}</div>
        {desc && <div className="s-desc">{desc}</div>}
      </div>
      <div className="s-ctl">{children}</div>
    </div>
  )
}

export type SettingsOptionSelectProps = {
  label: string
  options: { value: string; label: string }[]
  value: string
  onChange: (value: string) => void
  disabled?: boolean
  emptyLabel?: string
  wide?: boolean
  noResultsLabel?: string
}

export function SettingsOptionSelect(props: SettingsOptionSelectProps) {
  const className = `settings-select-wrap ${props.wide ? 'is-wide' : ''}`
  const options = props.options.length > 0 ? props.options : [{ value: '', label: props.emptyLabel ?? '' }]
  return (
    <span className={className}>
      <ValueChip
        label={props.label}
        hideLabel
        emptyLabel={props.noResultsLabel ?? props.emptyLabel}
        value={props.value}
        options={options}
        disabled={props.disabled}
        onChange={(next) => props.onChange(String(next))}
      />
    </span>
  )
}
