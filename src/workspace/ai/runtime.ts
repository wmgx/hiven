import { invoke } from '@tauri-apps/api/core'
import { translate } from '../../i18n'
import { useAppStore } from '../../store'
import { hasTauriBridge } from '../../utils/runtimeEnv'
import { getPluginPermissionSnapshot, requirePluginPermissions, usePluginPermissionStore } from '../pluginPermissions'
import { pluginRegistry } from '../pluginRegistry'
import type { PluginPermissionSnapshot } from '../pluginTypes'
import { measureLatency } from '../telemetry'
import {
  createOpenAiProfileAdapter,
  deleteOpenAiProfile,
  listOpenAiProfiles,
  subscribeOpenAiProfilesChanged,
  testOpenAiProfile,
  upsertOpenAiProfile,
} from './openaiCompatibleProvider'
import type {
  AiEvent,
  AiOpenAiProfileInput,
  AiOpenAiProfileSummary,
  AiOpenAiProfileTestInput,
  AiOpenAiProfileTestResult,
  AiPreflightRequest,
  AiPreflightResult,
  AiProviderAdapter,
  AiProviderDescriptor,
  AiProviderRequest,
  AiReasoningEffort,
  AiRequest,
  AiUsageQuery,
  AiUsageRecord,
  PluginAiApi,
} from './types'

const providers = new Map<string, AiProviderAdapter>()
const managedOpenAiProfileIds = new Set<string>()
let openAiProfilesSynced = false
let openAiProfilesSyncInFlight: Promise<AiOpenAiProfileSummary[]> | undefined
let openAiProfilesEventBound = false
let latestOpenAiProfiles: AiOpenAiProfileSummary[] = []

function aiText(key: string): string {
  return translate(useAppStore.getState().locale, 'settings', key)
}

function providerDescriptor(adapter: AiProviderAdapter, value: Omit<AiProviderDescriptor, 'isDefault'>): AiProviderDescriptor {
  return {
    ...value,
    id: adapter.id,
    isDefault: false,
    ...(adapter.authentication != null ? { authentication: adapter.authentication } : {}),
  }
}

const activeRuns = new Map<string, {
  pluginId: string
  pluginSource: AiUsageRecord['pluginSource']
  cancel: () => Promise<void>
}>()
const BROWSER_USAGE_KEY = 'hiven-ai-usage'
const PROVIDER_TIMEOUT_MS = 10_000
const PROVIDER_CACHE_MS = 60_000
const RUN_CLEANUP_TIMEOUT_MS = 1_000
const providerCache = new Map<string, { value: AiProviderDescriptor; cachedAt: number }>()
type PreflightMetadata = { value: AiProviderDescriptor; checkedAt: number; timedOut?: boolean }
const preflightCache = new Map<string, PreflightMetadata>()
const preflightInFlight = new Map<string, Promise<PreflightMetadata>>()
const providerRevisions = new Map<string, number>()
const preflightListeners = new Set<() => void>()

function diagnostic(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function unavailableProvider(adapter: Pick<AiProviderAdapter, 'id' | 'authentication'>, error: unknown): AiProviderDescriptor {
  return {
    id: adapter.id,
    kind: adapter.id,
    name: adapter.id,
    status: 'unavailable',
    ...(adapter.authentication != null ? { authentication: adapter.authentication } : {}),
    statusReason: 'metadata_unavailable',
    statusMessage: diagnostic(error),
    capabilities: [],
    agents: [],
    isDefault: false,
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('AI_PROVIDER_TIMEOUT')), ms)
    promise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
}

function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw signal.reason ?? new Error('AI request cancelled')
}

function withSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener('abort', abort)
      reject(signal.reason ?? new Error('AI request cancelled'))
    }
    signal.addEventListener('abort', abort, { once: true })
    promise.then(
      (value) => { signal.removeEventListener('abort', abort); resolve(value) },
      (error) => { signal.removeEventListener('abort', abort); reject(error) },
    )
    if (signal.aborted) abort()
  })
}

function invalidateProvider(providerId: string): void {
  providerCache.delete(providerId)
  preflightCache.delete(providerId)
  preflightInFlight.delete(providerId)
  providerRevisions.set(providerId, (providerRevisions.get(providerId) ?? 0) + 1)
  for (const listener of preflightListeners) listener()
}

export function registerAiProvider(provider: AiProviderAdapter): () => void {
  managedOpenAiProfileIds.delete(provider.id)
  providers.set(provider.id, provider)
  invalidateProvider(provider.id)
  return () => {
    if (providers.get(provider.id) !== provider) return
    providers.delete(provider.id)
    invalidateProvider(provider.id)
  }
}

function applyOpenAiProfiles(profiles: AiOpenAiProfileSummary[]): void {
  latestOpenAiProfiles = profiles
  const nextIds = new Set(profiles.map((item) => item.id))
  const changedIds = new Set<string>()

  for (const oldId of [...managedOpenAiProfileIds]) {
    if (!nextIds.has(oldId)) {
      managedOpenAiProfileIds.delete(oldId)
      providers.delete(oldId)
      changedIds.add(oldId)
    }
  }
  for (const profile of profiles) {
    // Do not overwrite an explicitly registered external/test adapter with the same ID.
    if (providers.has(profile.id) && !managedOpenAiProfileIds.has(profile.id)) continue
    managedOpenAiProfileIds.add(profile.id)
    providers.set(profile.id, createOpenAiProfileAdapter(profile))
    changedIds.add(profile.id)
  }
  for (const id of changedIds) invalidateProvider(id)
}

function needsOpenAiProfileSync(): boolean {
  return isTauri() && !openAiProfilesSynced
}

async function syncOpenAiProfiles(force = false): Promise<AiOpenAiProfileSummary[]> {
  if (!isTauri()) return latestOpenAiProfiles
  if (!openAiProfilesEventBound) {
    openAiProfilesEventBound = true
    void subscribeOpenAiProfilesChanged(() => {
      void syncOpenAiProfiles(true).catch(() => {})
    }).catch(() => {
      openAiProfilesEventBound = false
    })
  }
  if (openAiProfilesSynced && !force) return latestOpenAiProfiles
  if (!force && openAiProfilesSyncInFlight) return openAiProfilesSyncInFlight
  const task = listOpenAiProfiles()
    .then((profiles) => {
      openAiProfilesSynced = true
      applyOpenAiProfiles(profiles)
      return profiles
    })
    .finally(() => {
      if (openAiProfilesSyncInFlight === task) openAiProfilesSyncInFlight = undefined
    })
  openAiProfilesSyncInFlight = task
  return task
}

function preflightSelection(request: AiPreflightRequest) {
  const settings = useAppStore.getState().settings
  const providerId = request.providerId ?? settings.aiDefaultProviderId
  const overridesProvider = request.providerId != null && request.providerId !== settings.aiDefaultProviderId
  const agentId = request.agentId ?? (overridesProvider ? undefined : settings.aiDefaultAgentId)
  const configuredEffort = settings.aiDefaultEffort === 'default' ? undefined : settings.aiDefaultEffort
  const effort = request.effort && request.effort !== 'inherit' ? request.effort : configuredEffort
  const key = JSON.stringify([providerId, agentId, effort, providerRevisions.get(providerId ?? '') ?? 0])
  return { providerId, agentId, effort, key }
}

const FAILED_PREFLIGHT_CACHE_MS = 5_000

/** This cache is exclusively for metadata preflight. Running a model always rechecks describe(). */
function describeForPreflight(provider: AiProviderAdapter, forceRefresh: boolean): Promise<PreflightMetadata> {
  const pending = preflightInFlight.get(provider.id)
  if (pending) return pending
  const cached = preflightCache.get(provider.id)
  const ttl = cached?.value.status === 'ready' ? PROVIDER_CACHE_MS : FAILED_PREFLIGHT_CACHE_MS
  if (!forceRefresh && cached && Date.now() - cached.checkedAt < ttl) return Promise.resolve(cached)
  const revision = providerRevisions.get(provider.id)
  let partial: AiProviderDescriptor | undefined
  const work: Promise<PreflightMetadata> = (async () => {
    let metadata: PreflightMetadata
    try {
      const value = await withTimeout(measureLatency(
        'latency:ai.provider.preflight',
        () => provider.describe((update) => { partial = providerDescriptor(provider, update) }),
        { providerId: provider.id },
      ), PROVIDER_TIMEOUT_MS)
      metadata = { value: providerDescriptor(provider, value), checkedAt: Date.now() }
    } catch (error) {
      metadata = {
        value: partial ?? unavailableProvider(provider, error),
        checkedAt: Date.now(),
        timedOut: !partial && diagnostic(error) === 'AI_PROVIDER_TIMEOUT',
      }
    }
    if (providers.get(provider.id) === provider && providerRevisions.get(provider.id) === revision) {
      preflightCache.set(provider.id, metadata)
      // Share fresh ready descriptors with stream() so sending right after preflight avoids re-probing all providers.
      if (metadata.value.status === 'ready') {
        providerCache.set(provider.id, { value: metadata.value, cachedAt: metadata.checkedAt })
      }
    }
    return metadata
  })().finally(() => {
    if (preflightInFlight.get(provider.id) === work) preflightInFlight.delete(provider.id)
  })
  preflightInFlight.set(provider.id, work)
  return work
}

async function preflight(request: AiPreflightRequest, signal: AbortSignal): Promise<AiPreflightResult> {
  throwIfAborted(signal)
  if (needsOpenAiProfileSync()) {
    await withSignal(syncOpenAiProfiles(), signal)
    throwIfAborted(signal)
  }
  const selection = preflightSelection(request)
  const result: AiPreflightResult = {
    status: 'unknown',
    reason: 'metadata_unavailable',
    checkedAt: Date.now(),
    providerId: selection.providerId,
    agentId: selection.agentId,
    selectionKey: selection.key,
  }
  if (!selection.providerId) return { ...result, status: 'blocked', reason: 'provider_not_configured' }
  const adapter = providers.get(selection.providerId)
  if (!adapter) return { ...result, status: 'blocked', reason: 'provider_not_registered' }
  let selectionChanged = false
  const unwatchSelection = useAppStore.subscribe(() => {
    if (preflightSelection(request).key !== selection.key) selectionChanged = true
  })
  let metadata: PreflightMetadata
  try {
    metadata = await withSignal(describeForPreflight(adapter, request.forceRefresh === true), signal)
  } finally {
    unwatchSelection()
  }
  result.checkedAt = metadata.checkedAt
  if (selectionChanged || preflightSelection(request).key !== selection.key) return { ...result, reason: 'configuration_changed' }
  const provider = metadata.value
  result.providerName = provider.name
  result.message = provider.statusMessage
  const agent = selection.agentId != null
    ? provider.agents.find((item) => item.id === selection.agentId)
    : provider.agents.find((item) => item.isDefault) ?? provider.agents[0]
  if (agent) {
    result.agentId = agent.id
    result.agentName = agent.name
    result.effort = selection.effort && agent.supportedEfforts.includes(selection.effort)
      ? selection.effort : agent.defaultEffort
  }
  result.selectionKey = JSON.stringify([selection.key, result.agentId, result.effort])
  if (provider.status === 'configuration_required') return { ...result, status: 'blocked', reason: 'provider_configuration_required' }
  if (provider.status === 'unavailable') {
    if (provider.statusReason === 'desktop_required' || provider.statusReason === 'cli_missing') {
      return { ...result, status: 'blocked', reason: provider.statusReason }
    }
    return {
      ...result,
      status: 'unknown',
      reason: metadata.timedOut || provider.statusReason === 'metadata_timeout' ? 'metadata_timeout' : 'metadata_unavailable',
    }
  }
  if (provider.modelCatalog === 'fallback') return { ...result, reason: 'model_catalog_fallback' }
  if (provider.modelCatalog === 'partial' && !agent) return { ...result, reason: 'model_catalog_incomplete' }
  if (provider.modelCatalog !== 'complete' && provider.modelCatalog !== 'partial') return { ...result, reason: 'model_catalog_unknown' }
  // A missing catalogue entry cannot prove that a selected model is unusable.
  if (!agent) return { ...result, status: 'unknown', reason: 'agent_unknown' }
  if (request.capabilities?.some((capability) => !provider.capabilities.includes(capability) || !agent.capabilities.includes(capability))) {
    return { ...result, status: 'blocked', reason: 'capability_unavailable' }
  }
  if (request.inputModalities?.some((modality) => !agent.inputModalities.includes(modality))) {
    return { ...result, status: 'blocked', reason: 'input_unavailable' }
  }
  return { ...result, status: 'ready', reason: 'configuration_ready' }
}

async function describeProviders(
  onProvider?: (provider: AiProviderDescriptor, completed: number, total: number, index: number) => void,
  onlyProviderId?: string,
): Promise<AiProviderDescriptor[]> {
  if (needsOpenAiProfileSync()) await syncOpenAiProfiles()
  const configuredProviderId = useAppStore.getState().settings.aiDefaultProviderId
  const adapters = [...providers.values()].filter((provider) => onlyProviderId == null || provider.id === onlyProviderId)
  let completed = 0
  const descriptions = await Promise.all(adapters.map(async (provider, index) => {
    const cached = providerCache.get(provider.id)
    if (cached && Date.now() - cached.cachedAt < PROVIDER_CACHE_MS) onProvider?.(cached.value, completed, adapters.length, index)
    let description: AiProviderDescriptor
    let partialDescription: AiProviderDescriptor | undefined
    try {
      const publish = (partial: Omit<AiProviderDescriptor, 'isDefault'>) => {
        const value = providerDescriptor(provider, partial)
        partialDescription = value
        providerCache.set(provider.id, { value, cachedAt: Date.now() })
        onProvider?.(value, completed, adapters.length, index)
      }
      description = providerDescriptor(provider, await withTimeout(measureLatency(
        'latency:ai.provider.describe',
        () => provider.describe(publish),
        { providerId: provider.id },
      ), PROVIDER_TIMEOUT_MS))
    } catch (error) {
      description = partialDescription ?? unavailableProvider(provider, error)
    }
    if (providers.get(provider.id) === provider) {
      providerCache.set(provider.id, { value: description, cachedAt: Date.now() })
    }
    completed += 1
    onProvider?.(description, completed, adapters.length, index)
    return description
  }))
  return markDefaultProvider(descriptions, configuredProviderId)
}

function markDefaultProvider(
  descriptions: AiProviderDescriptor[],
  configuredProviderId: string | undefined,
): AiProviderDescriptor[] {
  const configured = descriptions.find((item) => item.id === configuredProviderId)
  const effectiveDefault = descriptions.find((item) => item.id === configuredProviderId && item.status === 'ready')
    ?? descriptions.find((item) => item.status === 'ready')
    ?? configured
  return descriptions.map((item) => ({ ...item, isDefault: item.id === effectiveDefault?.id }))
}

/**
 * Descriptions for a generation run: reuse fresh cached descriptors instead of
 * re-running every provider's describe() before each request. Returns null when
 * any needed provider has no fresh cache, so the caller falls back to a real describe.
 */
function cachedProviderDescriptions(onlyProviderId?: string): AiProviderDescriptor[] | null {
  const adapters = [...providers.values()].filter((provider) => onlyProviderId == null || provider.id === onlyProviderId)
  if (adapters.length === 0) return null
  const now = Date.now()
  const descriptions: AiProviderDescriptor[] = []
  for (const provider of adapters) {
    const cached = providerCache.get(provider.id)
    if (!cached || now - cached.cachedAt >= PROVIDER_CACHE_MS) return null
    descriptions.push(cached.value)
  }
  const configuredProviderId = useAppStore.getState().settings.aiDefaultProviderId
  return markDefaultProvider(descriptions, configuredProviderId)
}

function isTauri(): boolean {
  return hasTauriBridge()
}

async function blobPath(source: string, pluginId: string, blobId: string): Promise<string> {
  if (!isTauri()) throw new Error('AI blob inputs require the desktop app')
  const path = await invoke<string | null>('plugin_blob_path', { source, pluginId, blobId })
  if (!path) throw new Error(`AI input blob not found: ${blobId}`)
  return path
}

async function persistUsage(record: AiUsageRecord): Promise<void> {
  if (isTauri()) {
    await invoke('ai_usage_record_upsert', { record }).catch((error) => {
      console.warn('[hiven] Failed to persist AI usage:', error)
    })
    return
  }
  try {
    const rows = readBrowserUsage().filter((item) => item.runId !== record.runId)
    localStorage.setItem(BROWSER_USAGE_KEY, JSON.stringify([record, ...rows].slice(0, 1000)))
  } catch (error) {
    console.warn('[hiven] Failed to persist AI usage:', error)
  }
}

function readBrowserUsage(): AiUsageRecord[] {
  try {
    const value = JSON.parse(localStorage.getItem(BROWSER_USAGE_KEY) ?? '[]')
    return Array.isArray(value) ? value : []
  } catch {
    return []
  }
}

async function readUsage(pluginId: string, pluginSource: string, query?: AiUsageQuery): Promise<AiUsageRecord[]> {
  if (isTauri()) {
    return invoke<AiUsageRecord[]>('ai_usage_record_list', {
      pluginId,
      pluginSource,
      providerId: query?.providerId ?? null,
      since: query?.since ?? null,
      limit: query?.limit ?? 100,
    })
  }
  return readBrowserUsage()
    .filter((item) => item.pluginId === pluginId && item.pluginSource === pluginSource)
    .filter((item) => !query?.providerId || item.providerId === query.providerId)
    .filter((item) => !query?.since || item.startedAt >= query.since)
    .slice(0, query?.limit ?? 100)
}

function resolveEffort(
  request: AiRequest,
  agent: AiProviderDescriptor['agents'][number],
): AiReasoningEffort | undefined {
  const configured = useAppStore.getState().settings.aiDefaultEffort
  const requested = request.effort && request.effort !== 'inherit'
    ? request.effort
    : configured === 'default' ? undefined : configured
  if (requested && agent.supportedEfforts.includes(requested)) return requested
  return agent.defaultEffort
}

export function createPluginAi(
  pluginId: string,
  pluginSource: 'builtin' | 'installed' | 'dev',
  permissions: PluginPermissionSnapshot,
): PluginAiApi {
  const definition = pluginRegistry.getPluginDefinition(pluginId, pluginSource)
  const requireAi = () => {
    // The captured snapshot is a ceiling; a later grant cannot expand this handle.
    requirePluginPermissions(permissions, ['ai.use'])
    if (definition && pluginRegistry.getPluginDefinition(pluginId, pluginSource) !== definition) {
      throw new Error('Plugin permission required: ai.use')
    }
    const requested = definition ? pluginRegistry.getPluginPermissions(pluginId, pluginSource) : ['ai.use'] as const
    requirePluginPermissions(getPluginPermissionSnapshot(pluginSource, pluginId, requested), ['ai.use'])
  }
  const watchAi = (onRevoked: (reason: unknown) => void) => {
    const check = () => {
      try { requireAi() } catch (error) { onRevoked(error) }
    }
    const unwatchPermissions = usePluginPermissionStore.subscribe(check)
    const unwatchDefinition = definition ? pluginRegistry.subscribe(check) : undefined
    return () => { unwatchPermissions(); unwatchDefinition?.() }
  }
  const withAi = async <T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    requireAi()
    const controller = new AbortController()
    // Abort latches revocation even if permission is granted again before the await settles.
    const unwatch = watchAi((reason) => controller.abort(reason))
    try {
      const result = await withSignal(work(controller.signal), controller.signal)
      throwIfAborted(controller.signal)
      requireAi()
      return result
    } finally {
      unwatch()
    }
  }

  return {
    async providers() {
      return withAi(() => describeProviders())
    },

    async preflight(request = {}) {
      // Copy only metadata fields. Extra JS properties are never forwarded or retained.
      return withAi((signal) => preflight({
        providerId: request.providerId,
        agentId: request.agentId,
        effort: request.effort,
        capabilities: request.capabilities?.slice(),
        inputModalities: request.inputModalities?.slice(),
        forceRefresh: request.forceRefresh,
      }, signal))
    },

    subscribePreflight(listener) {
      const identity = () => {
        let allowed = true
        try { requireAi() } catch { allowed = false }
        const settings = useAppStore.getState().settings
        return JSON.stringify([settings.aiDefaultProviderId, settings.aiDefaultAgentId, settings.aiDefaultEffort, allowed])
      }
      let previous = identity()
      const changed = () => {
        const next = identity()
        if (next === previous) return
        previous = next
        listener()
      }
      const unwatchSettings = useAppStore.subscribe(changed)
      const unwatchPermissions = usePluginPermissionStore.subscribe(changed)
      const unwatchRegistry = pluginRegistry.subscribe(changed)
      preflightListeners.add(listener)
      return () => {
        unwatchSettings(); unwatchPermissions(); unwatchRegistry()
        preflightListeners.delete(listener)
      }
    },

    async *stream(request) {
      requireAi()
      const runId = crypto.randomUUID()
      const controller = new AbortController()
      const signal = controller.signal
      let adapter: AiProviderAdapter | undefined
      let iterator: AsyncIterator<AiEvent> | undefined
      let record: AiUsageRecord | undefined
      let terminal = false
      let providerStarted = false
      let cancellation: Promise<void> | undefined
      let usageWrite = Promise.resolve()
      let unwatch = () => {}
      const checkPermission = () => {
        throwIfAborted(signal)
        requireAi()
      }
      const detach = () => {
        unwatch()
        request.signal?.removeEventListener('abort', abortExternal)
        activeRuns.delete(runId)
      }
      const persistRecord = () => {
        if (!record) return usageWrite
        const snapshot = { ...record, metrics: record.metrics.map((metric) => ({ ...metric })) }
        // Keep a delayed running upsert from overwriting a newer terminal record.
        usageWrite = usageWrite.then(() => persistUsage(snapshot))
        return usageWrite
      }
      const finishRecord = (status: AiUsageRecord['status']) => {
        if (!record || record.status !== 'running') return usageWrite
        record.status = status
        record.finishedAt = Date.now()
        return persistRecord()
      }
      const cancelProvider = () => {
        if (!providerStarted || !adapter) return Promise.resolve()
        cancellation ??= withTimeout(
          Promise.resolve().then(() => adapter!.cancel(runId)), RUN_CLEANUP_TIMEOUT_MS,
        ).catch(() => undefined)
        return cancellation
      }
      const abort = (reason?: unknown) => {
        if (terminal) return
        controller.abort(reason)
        detach()
        // A consumer may remain suspended at yield; finalize usage without waiting for its next().
        void finishRecord('cancelled')
        void cancelProvider()
      }
      const abortExternal = () => abort(request.signal?.reason)
      unwatch = watchAi(abort)
      request.signal?.addEventListener('abort', abortExternal, { once: true })
      if (request.signal?.aborted) abortExternal()
      const finish = async (status: AiUsageRecord['status']) => {
        terminal = true
        detach()
        const writing = finishRecord(status)
        // Cancellation must not wait for an already pending storage operation.
        if (!signal.aborted) await writing
      }
      try {
        checkPermission()
        if (needsOpenAiProfileSync()) {
          await withSignal(syncOpenAiProfiles(), signal)
          checkPermission()
        }
        const initialConfiguredProviderId = useAppStore.getState().settings.aiDefaultProviderId
        const selection = preflightSelection(request)
        const initialProviderId = selection.providerId
        const initialAdapter = providers.get(initialProviderId ?? '')
        // A missing configured provider cannot authorize a different provider.
        if (initialProviderId != null && !initialAdapter) {
          await finish('failed')
          yield { type: 'error', runId, code: 'provider_unavailable', message: translate(useAppStore.getState().locale, 'settings', 'aiProviderUnavailable') }
          return
        }
        const targetProviderId = request.providerId ?? (initialAdapter ? initialProviderId : undefined)
        let probedOnlyTarget = targetProviderId != null && request.providerId == null
        const cachedAvailable = cachedProviderDescriptions(targetProviderId)
        let available = cachedAvailable ?? await withSignal(describeProviders(undefined, targetProviderId), signal)
        checkPermission()
        const explicitProvider = request.providerId != null
        const pickDescriptor = () => explicitProvider
          ? available.find((item) => item.id === request.providerId)
          : available.find((item) => item.isDefault)
        let descriptor = pickDescriptor()
        if (cachedAvailable && (!descriptor || descriptor.status !== 'ready')) {
          // A stale cached failure gets one real refresh before failing.
          for (const item of cachedAvailable) invalidateProvider(item.id)
          available = await withSignal(describeProviders(undefined, targetProviderId), signal)
          checkPermission()
          descriptor = pickDescriptor()
        }
        if (probedOnlyTarget && (!descriptor || descriptor.status !== 'ready')) {
          // Default provider was unavailable and fallback is allowed: probe remaining providers now.
          probedOnlyTarget = false
          available = await withSignal(describeProviders(), signal)
          checkPermission()
          descriptor = pickDescriptor()
        }
        if (!descriptor || descriptor.status !== 'ready') {
          await finish('failed')
          yield {
            type: 'error',
            runId,
            code: descriptor?.status === 'configuration_required' ? 'provider_configuration_required' : 'provider_unavailable',
            message: descriptor?.statusMessage ?? (descriptor?.status === 'configuration_required'
              ? aiText('aiProviderConfigurationRequired') : aiText('aiProviderUnavailable')),
          }
          return
        }
        adapter = providers.get(descriptor.id)
        if (!adapter) throw new Error(aiText('aiProviderGone'))
        const configuredAgent = descriptor.id === initialConfiguredProviderId
          ? useAppStore.getState().settings.aiDefaultAgentId
          : undefined
        const selectedAgent = request.agentId ?? configuredAgent
        const agent = request.agentId != null
          ? descriptor.agents.find((item) => item.id === selectedAgent)
          : descriptor.agents.find((item) => item.id === configuredAgent)
            ?? descriptor.agents.find((item) => item.isDefault)
            ?? descriptor.agents[0]
        if (!agent) {
          await finish('failed')
          yield { type: 'error', runId, code: 'agent_unavailable', message: translate(useAppStore.getState().locale, 'settings', 'aiAgentUnavailable') }
          return
        }
        const missingCapability = request.capabilities?.find((item) => !descriptor.capabilities.includes(item) || !agent.capabilities.includes(item))
        if (missingCapability) {
          await finish('failed')
          yield { type: 'error', runId, code: 'capability_unavailable', message: translate(useAppStore.getState().locale, 'settings', 'aiCapabilityUnavailable') }
          return
        }
        if (request.input.length === 0) {
          await finish('failed')
          yield { type: 'error', runId, code: 'invalid_request', message: aiText('aiInputEmpty') }
          return
        }
        const unsupportedInput = request.input.find((item) => item.type !== 'file' && !agent.inputModalities.includes(item.type))
        if (unsupportedInput) {
          await finish('failed')
          yield { type: 'error', runId, code: 'input_unavailable', message: translate(useAppStore.getState().locale, 'settings', 'aiInputUnavailable') }
          return
        }
        const effort = resolveEffort(request, agent)
        record = {
          runId, pluginId, pluginSource, providerId: descriptor.id, agentId: agent.id,
          effort, status: 'running', startedAt: Date.now(), metrics: [],
        }
        activeRuns.set(runId, {
          pluginId, pluginSource,
          cancel: () => {
            abort()
            return cancelProvider()
          },
        })
        await withSignal(persistRecord(), signal)
        const input: AiProviderRequest['input'] = []
        for (const item of request.input) {
          checkPermission()
          if (item.type === 'text') input.push(item)
          else input.push({
            type: item.type === 'image' ? 'localImage' : item.type === 'audio' ? 'localAudio' : 'localFile',
            path: await withSignal(blobPath(pluginSource, pluginId, item.blobId), signal),
          })
        }
        checkPermission()
        providerStarted = true
        iterator = adapter.stream({ runId, agentId: agent.id, effort, input, capabilities: request.capabilities, signal })[Symbol.asyncIterator]()
        while (true) {
          checkPermission()
          const next = await withSignal(Promise.resolve(iterator.next()), signal)
          checkPermission()
          if (next.done) {
            await finish('failed')
            void cancelProvider()
            yield { type: 'error', runId, code: 'provider_incomplete', message: aiText('aiStreamIncomplete') }
            return
          }
          const event = next.value
          if (event.runId !== runId) continue
          if (event.type === 'usage.updated') {
            record.metrics = event.metrics
            await withSignal(persistRecord(), signal)
            checkPermission()
          } else if (event.type === 'completed' || event.type === 'error') {
            await finish(event.type === 'error' ? 'failed' : event.status)
            if (record.status !== 'completed') void cancelProvider()
            yield event
            return
          }
          yield event
        }
      } catch (error) {
        if (!terminal) {
          const cancelled = signal.aborted
          await finish(cancelled ? 'cancelled' : 'failed')
          void cancelProvider()
          yield cancelled
            ? { type: 'completed', runId, status: 'cancelled' }
            : { type: 'error', runId, code: 'provider_error', message: error instanceof Error ? error.message : String(error) }
        }
      } finally {
        detach()
        if (!terminal) await finish('cancelled')
        // Cancel before closing the iterator: return() alone can wait behind a pending next().
        if (record?.status !== 'completed') {
          controller.abort()
          await cancelProvider()
        }
        try {
          if (iterator?.return) await withTimeout(Promise.resolve(iterator.return()), RUN_CLEANUP_TIMEOUT_MS)
        } catch { /* Cleanup must not replace a committed terminal result or block the caller indefinitely. */ }
        activeRuns.delete(runId)
      }
    },

    async cancel(runId) {
      requireAi()
      const active = activeRuns.get(runId)
      if (active?.pluginId === pluginId && active.pluginSource === pluginSource) await active.cancel()
    },

    async usage(query) {
      return withAi(() => readUsage(pluginId, pluginSource, query))
    },
  }
}

export async function listAiProfiles(force = false): Promise<AiOpenAiProfileSummary[]> {
  return syncOpenAiProfiles(force)
}

export async function saveAiProfile(input: AiOpenAiProfileInput): Promise<AiOpenAiProfileSummary> {
  const saved = await upsertOpenAiProfile(input)
  await syncOpenAiProfiles(true)
  return saved
}

export async function deleteAiProfile(profileId: string): Promise<void> {
  await deleteOpenAiProfile(profileId)
  await syncOpenAiProfiles(true)
}

export async function testAiProfile(input: AiOpenAiProfileTestInput): Promise<AiOpenAiProfileTestResult> {
  return testOpenAiProfile(input)
}

export async function listAiProviders(
  onProvider?: (provider: AiProviderDescriptor, completed: number, total: number, index: number) => void,
): Promise<AiProviderDescriptor[]> {
  return describeProviders(onProvider)
}

export async function refreshAiProvider(
  providerId: string,
  onProvider?: (provider: AiProviderDescriptor, completed: number, total: number, index: number) => void,
): Promise<AiProviderDescriptor | undefined> {
  await syncOpenAiProfiles(true)
  invalidateProvider(providerId)
  return (await describeProviders(onProvider, providerId))[0]
}
