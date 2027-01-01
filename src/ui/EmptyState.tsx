import type { ReactNode } from 'react'
import './RowList.css'

export function EmptyState({ title, hint, action, icon, className, testId = 'launcher-empty-well' }: {
  title: string
  hint?: string
  action?: ReactNode
  icon?: ReactNode
  className?: string
  testId?: string
}) {
  return <div className={`hiven-empty-state ${className ?? ''}`} data-testid={testId} data-no-drag role="status">
    {icon && <div className="hiven-empty-state-icon" aria-hidden="true">{icon}</div>}
    <p>{title}</p>{hint && <small>{hint}</small>}{action}
  </div>
}
