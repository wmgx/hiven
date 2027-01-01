import assert from 'node:assert/strict'
import { load, permissionHarness, registryHarness } from './ai-runtime-test-harness.mjs'

let passed = 0
async function check(name, run) {
  await run()
  passed++
}

function createHarness() {
  const p = permissionHarness()
  const registry = registryHarness()
  const profiles = new Map()
  const listeners = new Set()
  const invokeCalls = []
  const settings = {
    aiDefaultProviderId: undefined,
    aiDefaultAgentId: undefined,
    aiDefaultEffort: 'default',
  }
  const storeSubscribers = new Set()
  const store = {
    getState: () => ({ locale: 'en', settings }),
    subscribe: (fn) => {
      storeSubscribers.add(fn)
      return () => storeSubscribers.delete(fn)
    },
  }
  const emitProfilesChanged = () => {
    for (const listener of listeners) listener({ payload: {} })
  }
  const tauriCore = {
    Channel: class {
      constructor() {
        this.onmessage = () => {}
      }
    },
    async invoke(command, args) {
      invokeCalls.push([command, args])
      if (command === 'ai_openai_profiles_list') {
        return [...profiles.values()].map(({ apiKey, ...rest }) => ({
          ...rest,
          hasApiKey: Boolean(apiKey),
        }))
      }
      if (command === 'ai_openai_profile_upsert') {
        const input = args.input
        const id = input.id || `openai-${profiles.size + 1}`
        const existing = profiles.get(id)
        const apiKey = input.clearApiKey ? undefined : (input.apiKey || existing?.apiKey)
        const next = { id, name: input.name, baseUrl: input.baseUrl, models: input.models ?? [], apiKey }
        profiles.set(id, next)
        emitProfilesChanged()
        return {
          id: next.id,
          name: next.name,
          baseUrl: next.baseUrl,
          models: next.models,
          hasApiKey: Boolean(next.apiKey),
        }
      }
      if (command === 'ai_openai_profile_delete') {
        profiles.delete(args.profileId)
        emitProfilesChanged()
        return
      }
      if (command === 'ai_openai_profile_test') {
        const input = args.input
        const existing = input.id ? profiles.get(input.id) : undefined
        const key = input.apiKey || (input.clearApiKey ? undefined : existing?.apiKey)
        if (!key) {
          return { ok: false, reason: 'api_key_missing', message: null, latencyMs: 1, models: [], resolvedBaseUrl: null }
        }
        return {
          ok: false,
          reason: 'auth_failed',
          message: `Upstream rejected ${key}`,
          latencyMs: 10,
          models: [],
          resolvedBaseUrl: null,
        }
      }
      if (command === 'ai_openai_describe') {
        const profile = profiles.get(args.profileId)
        if (!profile) {
          return { status: 'unavailable', statusReason: 'metadata_unavailable', modelCatalog: 'unknown', models: [], hasApiKey: false }
        }
        if (!profile.apiKey) {
          return { status: 'configuration_required', statusReason: 'api_key_missing', modelCatalog: 'unknown', models: profile.models.map((id) => ({ id })), hasApiKey: false }
        }
        const models = profile.models.length ? profile.models : ['gpt-4o-mini', 'o3-mini']
        return { status: 'ready', statusReason: null, modelCatalog: 'complete', models: models.map((id) => ({ id })), hasApiKey: true }
      }
      if (command === 'ai_openai_chat_stream') {
        args.onEvent.onmessage({ type: 'text.delta', delta: `from:${args.profileId}:${args.model}` })
        args.onEvent.onmessage({ type: 'usage.updated', metrics: [{ kind: 'input_tokens', amount: 5, unit: 'token' }] })
        args.onEvent.onmessage({ type: 'completed', status: 'completed' })
        return
      }
      if (command === 'ai_usage_record_upsert' || command === 'ai_openai_cancel') return
      if (command === 'ai_usage_record_list') return []
      throw new Error(`Unexpected invoke: ${command}`)
    },
  }
  const tauriEvent = {
    async listen(eventName, callback) {
      if (eventName === 'hiven://ai-profiles-changed') listeners.add(callback)
      return () => listeners.delete(callback)
    },
  }
  const i18n = { translate: (_locale, _namespace, key) => key }
  const globals = { window: { __TAURI_INTERNALS__: {} }, localStorage: p.storage }
  const openAiProvider = load('src/workspace/ai/openaiCompatibleProvider.ts', {
    '@tauri-apps/api/core': tauriCore,
    '@tauri-apps/api/event': tauriEvent,
    '../../i18n': i18n,
    '../../store': { useAppStore: store },
  }, globals)
  const runtime = load('src/workspace/ai/runtime.ts', {
    '@tauri-apps/api/core': tauriCore,
    '../../i18n': i18n,
    '../../store': { useAppStore: store },
    '../pluginPermissions': p.permissions,
    '../pluginRegistry': registry,
    '../telemetry': { measureLatency: (_label, work) => work() },
    './openaiCompatibleProvider': openAiProvider,
  }, globals)
  p.grant('builtin', 'ai-writing')
  const api = runtime.createPluginAi('ai-writing', 'builtin', p.snapshot('builtin', 'ai-writing'))
  return { runtime, api, profiles, settings, invokeCalls, emitProfilesChanged }
}

await check('multiple OpenAI-compatible profiles register dynamically, omit effort on default, and forward explicit effort for any model', async () => {
  const h = createHarness()
  const p1 = await h.runtime.saveAiProfile({
    id: 'openai-main',
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-openai-1111',
    models: ['gpt-4o-mini', 'o3-mini'],
  })
  const p2 = await h.runtime.saveAiProfile({
    id: 'deepseek',
    name: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: 'sk-deepseek-2222',
    models: ['deepseek-chat'],
  })
  assert.equal(p1.hasApiKey, true)
  assert.equal(p2.hasApiKey, true)
  assert.equal('apiKey' in p1, false)
  assert.equal('apiKeyHint' in p1, false)

  const testResult = await h.runtime.testAiProfile({
    id: 'openai-main',
    baseUrl: 'https://api.openai.com/v1',
    apiKey: 'sk-typed-secret-9999',
  })
  assert.equal(testResult.ok, false)
  assert.equal(testResult.reason, 'auth_failed')
  assert.ok(!testResult.message.includes('sk-typed-secret-9999'))
  assert.ok(testResult.message.includes('[REDACTED]'))

  const providers = await h.runtime.listAiProviders()
  assert.deepEqual(providers.map((item) => item.id), ['openai-main', 'deepseek'])
  assert.equal(providers[0].authentication, 'api_key')
  assert.equal(providers[0].endpoint, 'https://api.openai.com/v1')

  // Default effort ('default') omits reasoning_effort (effort=null) for any model.
  const events = []
  for await (const event of h.api.stream({
    providerId: 'deepseek',
    agentId: 'deepseek-chat',
    input: [{ type: 'text', text: 'hello' }],
  })) {
    events.push(event)
  }
  assert.equal(events.find((e) => e.type === 'text.delta').delta, 'from:deepseek:deepseek-chat')
  const deepseekDefaultCall = h.invokeCalls.find(([cmd, args]) => cmd === 'ai_openai_chat_stream' && args.profileId === 'deepseek')
  assert.equal(deepseekDefaultCall[1].effort, null)

  // Configured default effort ('high') forwards effort='high' for any model (no prefix whitelist).
  h.settings.aiDefaultEffort = 'high'
  for await (const _event of h.api.stream({
    providerId: 'deepseek',
    agentId: 'deepseek-chat',
    input: [{ type: 'text', text: 'think deeply' }],
  })) {
    // drain
  }
  const deepseekCalls = h.invokeCalls.filter(([cmd, args]) => cmd === 'ai_openai_chat_stream' && args.profileId === 'deepseek')
  assert.equal(deepseekCalls.length, 2)
  assert.equal(deepseekCalls[1][1].effort, 'high')

  // Explicit request effort also forwards to OpenAI profile.
  const reasoningEvents = []
  for await (const event of h.api.stream({
    providerId: 'openai-main',
    agentId: 'o3-mini',
    effort: 'medium',
    input: [{ type: 'text', text: 'solve' }],
  })) {
    reasoningEvents.push(event)
  }
  assert.equal(reasoningEvents.find((e) => e.type === 'text.delta').delta, 'from:openai-main:o3-mini')
  const reasoningCall = h.invokeCalls.find(([cmd, args]) => cmd === 'ai_openai_chat_stream' && args.model === 'o3-mini')
  assert.equal(reasoningCall[1].effort, 'medium')

  // Explicit request to another profile without agentId must NOT leak default profile's model ID.
  h.settings.aiDefaultProviderId = 'openai-main'
  h.settings.aiDefaultAgentId = 'o3-mini'
  const overridePreflight = await h.api.preflight({
    providerId: 'deepseek',
    capabilities: ['text.generate'],
    inputModalities: ['text'],
  })
  assert.equal(overridePreflight.status, 'ready')
  assert.equal(overridePreflight.providerId, 'deepseek')
  assert.equal(overridePreflight.agentId, 'deepseek-chat')
})

await check('deleting a profile removes it from runtime and notifies preflight subscribers', async () => {
  const h = createHarness()
  await h.runtime.saveAiProfile({
    id: 'relay',
    name: 'Relay',
    baseUrl: 'https://relay.example.com/v1',
    apiKey: 'sk-relay-9999',
    models: ['gpt-4o-mini'],
  })
  h.settings.aiDefaultProviderId = 'relay'
  h.settings.aiDefaultAgentId = 'gpt-4o-mini'
  let preflightChanges = 0
  const unsub = h.api.subscribePreflight(() => preflightChanges++)
  const before = await h.api.preflight({ capabilities: ['text.generate'], inputModalities: ['text'] })
  assert.equal(before.status, 'ready')

  await h.runtime.deleteAiProfile('relay')
  assert.ok(preflightChanges >= 1)
  const after = await h.api.preflight({ capabilities: ['text.generate'], inputModalities: ['text'] })
  assert.equal(after.status, 'blocked')
  assert.equal(after.reason, 'provider_not_registered')
  unsub()
})

await check('cross-window profile change event syncs newly added profile into runtime', async () => {
  const h = createHarness()
  await h.runtime.listAiProviders()
  h.profiles.set('external-added', {
    id: 'external-added',
    name: 'Added In Another Window',
    baseUrl: 'https://api.example.com/v1',
    models: ['model-x'],
    apiKey: 'sk-other-4321',
  })
  h.emitProfilesChanged()
  await new Promise((resolve) => setTimeout(resolve, 10))
  h.settings.aiDefaultProviderId = 'external-added'
  h.settings.aiDefaultAgentId = 'model-x'
  const preflight = await h.api.preflight({ capabilities: ['text.generate'], inputModalities: ['text'] })
  assert.equal(preflight.status, 'ready')
  assert.equal(preflight.providerName, 'Added In Another Window')
})

console.log(`OpenAI-compatible multi-profile provider tests passed: ${passed} cases`)
