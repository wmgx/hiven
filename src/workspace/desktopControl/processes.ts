import { hasTauriBridge } from '../../utils/runtimeEnv'

export type DesktopProcess = {
  pid: number
  name: string
  /** CPU percent, e.g. 12.3 */
  cpuPercent?: number
  /** Resident set size in bytes */
  memoryBytes?: number
  /** Stable installed-app id for `app-icon:` when process belongs to a .app */
  appId?: string
}

/**
 * One full snapshot for kill collect-input.
 * Filtering is always client-side — never re-invoke `ps` per keystroke.
 */
const PROCESS_SNAPSHOT_TTL_MS = 8000
const PROCESS_SNAPSHOT_KEY = '*'
/** After client filter, hard cap rows shown in suggest UI. */
export const QUERY_PROCESS_LIMIT = 40

type ProcessListCache = {
  /** Always PROCESS_SNAPSHOT_KEY — single shared snapshot. */
  key: string
  fetchedAt: number
  processes: DesktopProcess[]
}

let processListCache: ProcessListCache | null = null
let processListInflight: Promise<DesktopProcess[]> | null = null

function isTauriRuntime(): boolean {
  return hasTauriBridge()
}

function processMatchesFilter(proc: DesktopProcess, filter: string): boolean {
  const q = filter.trim().toLowerCase()
  if (!q || q === '*') return true
  const name = proc.name.toLowerCase()
  const base = processBaseName(proc.name).toLowerCase()
  return name.includes(q) || base.includes(q)
}

async function ensureProcessSnapshot(options: { force?: boolean } = {}): Promise<DesktopProcess[]> {
  const now = Date.now()
  if (
    options.force !== true &&
    processListCache &&
    processListCache.key === PROCESS_SNAPSHOT_KEY &&
    now - processListCache.fetchedAt < PROCESS_SNAPSHOT_TTL_MS
  ) {
    return processListCache.processes
  }
  if (processListInflight && options.force !== true) {
    return processListInflight
  }

  if (!isTauriRuntime()) {
    processListCache = { key: PROCESS_SNAPSHOT_KEY, fetchedAt: now, processes: [] }
    return []
  }

  const run = (async () => {
    try {
      const { invoke } = await import('@tauri-apps/api/core')
      // Always full list token; filter happens in JS.
      const processes = (await invoke('list_desktop_processes', {
        query: PROCESS_SNAPSHOT_KEY,
      })) as DesktopProcess[]
      const list = Array.isArray(processes) ? processes : []
      processListCache = {
        key: PROCESS_SNAPSHOT_KEY,
        fetchedAt: Date.now(),
        processes: list,
      }
      return list
    } catch (error) {
      console.warn('[desktop] list_desktop_processes failed:', error)
      // Do not cache failures as empty for TTL.
      return processListCache?.processes ?? []
    } finally {
      processListInflight = null
    }
  })()

  processListInflight = run
  return run
}

/**
 * Kill-mode process list: one native snapshot + JS filter.
 * `query` empty or `*` → top of snapshot; otherwise name/basename substring match.
 */
export async function listDesktopProcessesCached(
  query: string,
  options: { force?: boolean } = {},
): Promise<DesktopProcess[]> {
  const snapshot = await ensureProcessSnapshot(options)
  const filter = query.trim()
  if (!filter || filter === '*') {
    return snapshot.slice(0, QUERY_PROCESS_LIMIT)
  }
  const matched: DesktopProcess[] = []
  for (const proc of snapshot) {
    if (!processMatchesFilter(proc, filter)) continue
    matched.push(proc)
    if (matched.length >= QUERY_PROCESS_LIMIT) break
  }
  return matched
}

/** Test helper: reset in-memory TTL cache. */
export function clearDesktopProcessListCache(): void {
  processListCache = null
  processListInflight = null
}



function processBaseName(name: string): string {
  const parts = name.split(/[/\\]/)
  return parts[parts.length - 1] || name
}
