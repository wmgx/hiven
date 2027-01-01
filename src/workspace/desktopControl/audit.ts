import { TelemetryEvents, trackBehavior } from '../telemetry'

export type L2AuditEntry = {
  action: string
  targetSummary: string
  at?: number
}

/**
 * Record an L2 confirmation action (close window / terminate process) via unified telemetry.
 * Never logs clipboard or free-form content bodies — only action + short target summary.
 */
export function auditL2Action(entry: L2AuditEntry): void {
  try {
    trackBehavior(TelemetryEvents.desktopControlConfirm, {
      action: entry.action,
      targetSummary: entry.targetSummary,
    })
  } catch {
    // Best-effort telemetry; never throw into execute path.
  }
}
