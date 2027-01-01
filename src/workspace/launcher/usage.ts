/**
 * Launcher Usage Storage Helpers
 *
 * Usage is recorded only after a successful launcher commit, scoped by surface and by
 * system launcher item key. These are pure helpers; the store owns persistence.
 *
 * Rules (see design doc §4–6):
 *  - Entering parameter/input frames, cancellations, and failures do not count.
 *  - Dynamic items write usage only when they opt in (`recordUsage: true`).
 *  - Failed or cancelled executions do not change usage.
 */

import type {
  LauncherSurfaceId,
  LauncherUsageBySurface,
  LauncherUsageRecord,
  SystemLauncherItemKey,
} from './types'
import { normalizeLauncherSurfaceId } from './types'

export function emptyUsageBySurface(): LauncherUsageBySurface {
  return {
    'global-launcher': {},
    'quick-editor-command': {},
  }
}

/**
 * Return a new usage map with the record for (surface, itemKey) incremented.
 * Immutable: does not mutate the input.
 */
export function recordSelection(
  usage: LauncherUsageBySurface,
  surfaceId: LauncherSurfaceId,
  itemKey: SystemLauncherItemKey,
  now: number,
): LauncherUsageBySurface {
  const normalizedSurfaceId = normalizeLauncherSurfaceId(surfaceId)
  const bucket = usage[normalizedSurfaceId] ?? usage[surfaceId] ?? {}
  const prev = bucket[itemKey]
  const nextRecord: LauncherUsageRecord = {
    count: (prev?.count ?? 0) + 1,
    lastSelectedAt: now,
  }
  return {
    ...usage,
    [normalizedSurfaceId]: { ...bucket, [itemKey]: nextRecord },
  }
}

export function getUsageRecord(
  usage: LauncherUsageBySurface,
  surfaceId: LauncherSurfaceId,
  itemKey: SystemLauncherItemKey,
): LauncherUsageRecord | undefined {
  const normalizedSurfaceId = normalizeLauncherSurfaceId(surfaceId)
  return usage[normalizedSurfaceId]?.[itemKey] ?? usage[surfaceId]?.[itemKey]
}
