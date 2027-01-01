#!/usr/bin/env node
// Exercise the real TS modules with controlled provider/native boundaries. No UI or source-pattern checks.
import assert from 'node:assert/strict'
import { load, permissionHarness, registryHarness } from './ai-runtime-test-harness.mjs'
function deferred() {
  let resolve, reject
  const promise = new Promise((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}
const flush = () => new Promise((resolve) => setImmediate(resolve))
async function bounded(promise) {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Cancellation or cleanup did not settle')), 1000)
    })])
  } finally { clearTimeout(timer) }
}
async function collect(iterable) {
  const events = []
  for await (const event of iterable) events.push(event)
  return events
}
let passed = 0
async function check(name, test) {
  if (process.argv.includes('--codex-only') && !name.startsWith('Codex')) return
  try { await test(); passed++ } catch (error) { error.message = `${name}: ${error.message}`; throw error }
}
function descriptor(id = 'selected') {
  return {
    id, kind: id, name: id, status: 'ready', capabilities: ['text.generate'],
    agents: [
      { id: 'default-model', name: 'Default', capabilities: ['text.generate'], inputModalities: ['text'], supportedEfforts: ['low', 'high'], defaultEffort: 'low', isDefault: true },
      { id: 'chosen-model', name: 'Chosen', capabilities: ['text.generate'], inputModalities: ['text'], supportedEfforts: ['low', 'high'], defaultEffort: 'low' },
    ],
  }
}
function runtimeHarness(nativeInvoke) {
  const permissionState = permissionHarness()
  const discovery = []
  const settings = { aiDefaultProviderId: 'selected', aiDefaultAgentId: 'chosen-model', aiDefaultEffort: 'high' }
  const inactive = (id) => ({ id, async describe() { discovery.push(id); return { ...descriptor(id), status: 'unavailable' } } })
  const runtime = load('src/workspace/ai/runtime.ts', {
    '@tauri-apps/api/core': { invoke: nativeInvoke ?? (async () => { throw new Error('Unexpected native call') }) },
    '../../store': { useAppStore: { getState: () => ({ settings }) } },
    '../pluginPermissions': permissionState.permissions,
    '../pluginRegistry': registryHarness(),
    '../telemetry': { measureLatency: (_label, work) => work() },
    './openaiCompatibleProvider': {
      createOpenAiProfileAdapter: () => { throw new Error('Unexpected profile adapter') },
      listOpenAiProfiles: async () => [],
      upsertOpenAiProfile: async () => { throw new Error('Unexpected upsert') },
      deleteOpenAiProfile: async () => { throw new Error('Unexpected delete') },
      testOpenAiProfile: async () => { throw new Error('Unexpected test') },
      subscribeOpenAiProfilesChanged: async () => () => {},
    },
    '../../i18n': { translate: (_locale, _namespace, key) => key },
  }, { ...(nativeInvoke ? { window: { __TAURI_INTERNALS__: {} } } : {}), localStorage: permissionState.storage })
  permissionState.grant('installed', 'translate')
  const owner = runtime.createPluginAi('translate', 'installed', permissionState.snapshot('installed', 'translate'))
  const calls = []
  const h = { runtime, owner, calls, discovery, settings, permissionState }
  h.register = (overrides = {}) => runtime.registerAiProvider({
    id: 'selected',
    async describe() { discovery.push('selected'); return descriptor() },
    async *stream(request) { calls.push(['request', request]); yield { type: 'completed', runId: request.runId, status: 'completed' } },
    async cancel(runId) { calls.push(['cancel', runId]) },
    ...overrides,
  })
  h.request = (overrides = {}) => ({ providerId: 'selected', input: [{ type: 'text', text: 'input' }], ...overrides })
  h.usage = async () => (await owner.usage())[0]
  return h
}

await check('pre-abort skips discovery and starting a run', async () => {
  const h = runtimeHarness(); h.register()
  const controller = new AbortController(); controller.abort()
  const events = await collect(h.owner.stream(h.request({ signal: controller.signal })))
  assert.equal(events.length, 1); assert.equal(events[0].status, 'cancelled')
  assert.equal(h.discovery.length, 0); assert.equal(h.calls.length, 0)
})
await check('abort while discovery is pending cannot resume startup later', async () => {
  const h = runtimeHarness(); const gate = deferred(); const entered = deferred()
  h.register({ describe() { entered.resolve(); return gate.promise } })
  const controller = new AbortController()
  const result = collect(h.owner.stream(h.request({ signal: controller.signal })))
  await entered.promise; controller.abort()
  assert.equal((await bounded(result))[0].status, 'cancelled')
  gate.resolve(descriptor()); await flush()
  assert.equal(h.calls.length, 0)
})
await check('explicit provider isolates discovery and preserves chosen agent and effort', async () => {
  const h = runtimeHarness(); h.register()
  await collect(h.owner.stream(h.request()))
  assert.deepEqual(h.discovery, ['selected'])
  const request = h.calls[0][1]
  assert.equal(request.agentId, 'chosen-model'); assert.equal(request.effort, 'high')
  assert.ok(request.signal instanceof AbortSignal)
  assert.equal((await h.usage()).status, 'completed')
})
await check('unavailable explicit provider and agent never fall back', async () => {
  const h = runtimeHarness(); h.register()
  assert.equal((await collect(h.owner.stream(h.request({ providerId: 'missing' }))))[0].code, 'provider_unavailable')
  assert.equal((await collect(h.owner.stream(h.request({ providerId: '' }))))[0].code, 'provider_unavailable')
  assert.equal(h.discovery.length, 0)
  assert.equal((await collect(h.owner.stream(h.request({ agentId: 'missing' }))))[0].code, 'agent_unavailable')
  assert.equal(h.calls.length, 0)
})
await check('abort-caused next rejection is cancelled, with cancel before close', async () => {
  const h = runtimeHarness(); const entered = deferred()
  h.register({ stream(request) { return { [Symbol.asyncIterator]() { return {
    next() { entered.resolve(); return new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(new Error('transport aborted')), { once: true })) },
    async return() { h.calls.push(['close']); return { done: true } },
  } } } } })
  const controller = new AbortController()
  const result = collect(h.owner.stream(h.request({ signal: controller.signal })))
  await entered.promise; controller.abort()
  const events = await bounded(result)
  assert.equal(events.length, 1); assert.equal(events[0].status, 'cancelled')
  assert.deepEqual(h.calls.map(([name]) => name), ['cancel', 'close'])
  assert.equal((await h.usage()).status, 'cancelled'); assert.ok((await h.usage()).finishedAt)
})
await check('only the exact plugin and source owner can cancel; adapter remains pinned', async () => {
  const h = runtimeHarness(); const pending = deferred(); let request
  const unregister = h.register({ stream(value) { request = value; return { [Symbol.asyncIterator]() { let first = true; return {
    async next() { if (first) { first = false; return { value: { type: 'run.started', runId: request.runId, providerId: 'selected', agentId: request.agentId } } } return pending.promise },
    async return() { return { done: true } },
  } } } }, async cancel(id) { h.calls.push(['cancel', id]); pending.resolve({ done: true }) } })
  const iterator = h.owner.stream(h.request())[Symbol.asyncIterator]()
  const first = await iterator.next()
  for (const [id, source] of [['other', 'installed'], ['translate', 'dev']]) {
    h.permissionState.grant(source, id)
    await h.runtime.createPluginAi(id, source, h.permissionState.snapshot(source, id)).cancel(first.value.runId)
  }
  assert.equal(h.calls.length, 0); assert.equal(request.signal.aborted, false)
  unregister()
  const waiting = iterator.next()
  await h.owner.cancel(first.value.runId)
  assert.equal((await bounded(waiting)).value.status, 'cancelled')
  await iterator.next()
  assert.equal(h.calls.length, 1); assert.equal((await h.usage()).status, 'cancelled')
})
await check('first successful terminal wins, late events and cleanup errors cannot turn it into failure', async () => {
  const h = runtimeHarness()
  h.register({ async *stream(request) { try {
    yield { type: 'text.delta', runId: 'another-run', delta: 'wrong' }
    yield { type: 'usage.updated', runId: request.runId, metrics: [{ kind: 'output_tokens', amount: 3, unit: 'token' }] }
    yield { type: 'completed', runId: request.runId, status: 'completed' }
    yield { type: 'text.delta', runId: request.runId, delta: 'late' }
    yield { type: 'error', runId: request.runId, code: 'late', message: 'late' }
  } finally { h.calls.push(['close']); throw new Error('cleanup failed') } } })
  const events = await collect(h.owner.stream(h.request()))
  assert.deepEqual(events.map((event) => event.type), ['usage.updated', 'completed'])
  assert.deepEqual(h.calls.map(([name]) => name), ['close'])
  const usage = await h.usage(); assert.equal(usage.status, 'completed'); assert.equal(usage.metrics[0].amount, 3)
})
for (const outcome of ['eof', 'error', 'throw', 'return']) {
  await check(`${outcome} closes with one final usage status and cancels before return`, async () => {
    const h = runtimeHarness()
    // Observe the outer close invocation, distinct from a generator's own EOF/throw cleanup.
    const adapter = { async describe() { return descriptor() }, id: 'selected', async cancel() { h.calls.push(['cancel']) }, stream(request) {
      let first = true
      return { [Symbol.asyncIterator]() { return {
        async next() {
          if (first) { first = false; return { value: { type: 'text.delta', runId: request.runId, delta: 'partial' } } }
          if (outcome === 'throw') throw new Error('failed')
          if (outcome === 'error') return { value: { type: 'error', runId: request.runId, code: 'failed', message: 'failed' } }
          return { done: true }
        },
        async return() { h.calls.push(['close']); return { done: true } },
      } } }
    } }
    h.runtime.registerAiProvider(adapter)
    const iterator = h.owner.stream(h.request())[Symbol.asyncIterator]()
    assert.equal((await iterator.next()).value.type, 'text.delta')
    if (outcome === 'return') await iterator.return()
    else {
      const events = await collect({ [Symbol.asyncIterator]: () => iterator })
      assert.equal(events.length, 1); assert.equal(events[0].type, 'error')
      if (outcome === 'eof') assert.equal(events[0].code, 'provider_incomplete')
    }
    assert.deepEqual(h.calls.map(([name]) => name), ['cancel', 'close'])
    assert.equal((await h.usage()).status, outcome === 'return' ? 'cancelled' : 'failed')
    assert.ok((await h.usage()).finishedAt)
  })
}

await check('cancelled startup serializes terminal usage after a delayed running upsert', async () => {
  const gate = deferred(); const entered = deferred(); const writes = []; let saved
  const h = runtimeHarness(async (command, args) => {
    if (command === 'ai_usage_record_upsert') {
      writes.push(args.record.status)
      if (args.record.status === 'running') { entered.resolve(); await gate.promise }
      saved = args.record
      return
    }
    if (command === 'ai_usage_record_list') return saved ? [saved] : []
    throw new Error(`Unexpected command ${command}`)
  })
  h.register(); const controller = new AbortController()
  const pending = collect(h.owner.stream(h.request({ signal: controller.signal })))
  await entered.promise; controller.abort()
  assert.equal((await bounded(pending))[0].status, 'cancelled')
  assert.deepEqual(writes, ['running']); assert.equal(h.calls.length, 0)
  gate.resolve(); await flush()
  assert.deepEqual(writes, ['running', 'cancelled']); assert.equal((await h.usage()).status, 'cancelled')
})
await check('an adapter whose cleanup never settles cannot hold a completed run forever', async () => {
  const h = runtimeHarness()
  h.register({ stream(request) { return { [Symbol.asyncIterator]() { return {
    async next() { return { value: { type: 'completed', runId: request.runId, status: 'completed' } } },
    return() { return new Promise(() => {}) },
  } } } } })
  const iterator = h.owner.stream(h.request())[Symbol.asyncIterator]()
  assert.equal((await iterator.next()).value.status, 'completed')
  let timer
  try {
    const result = await Promise.race([iterator.next(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('cleanup stayed pending')), 2500) })])
    assert.equal(result.done, true); assert.equal((await h.usage()).status, 'completed')
  } finally { clearTimeout(timer) }
})

const providerRequest = (signal) => ({ runId: 'provider-run', agentId: 'chosen-model', input: [{ type: 'text', text: 'input' }], signal })

function openAiHarness() {
  const invocation = deferred(); const entered = deferred(); const calls = []; let channel
  const api = load('src/workspace/ai/openaiCompatibleProvider.ts', {
    '@tauri-apps/api/core': {
      Channel: class { constructor() { channel = this } },
      invoke(command, args) {
        calls.push([command, args])
        if (command === 'ai_openai_chat_stream') { entered.resolve(); return invocation.promise }
        return Promise.resolve()
      },
    },
    '@tauri-apps/api/event': { listen: async () => () => {} },
    '../../i18n': { translate: (_locale, _namespace, key) => key },
    '../../store': { useAppStore: { getState: () => ({ locale: 'en' }) } },
  })
  const provider = api.createOpenAiProfileAdapter({
    id: 'openai-1', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', models: ['chosen-model'], hasApiKey: true, apiKeyHint: 'sk-...1234',
  })
  return { provider, calls, invocation, entered: entered.promise, emit: (raw) => channel.onmessage(raw) }
}

await check('OpenAI-compatible abort before native start cannot launch a late request', async () => {
  const h = openAiHarness(); const controller = new AbortController()
  const iterator = h.provider.stream(providerRequest(controller.signal))[Symbol.asyncIterator]()
  await iterator.next(); controller.abort()
  assert.equal((await iterator.next()).value.status, 'cancelled'); await iterator.next()
  assert.equal(h.calls.length, 0)
})

for (const outcome of ['cancel', 'complete', 'error', 'return']) {
  await check(`OpenAI-compatible ${outcome} seals the queue despite a late event or transport rejection`, async () => {
    const h = openAiHarness(); const controller = new AbortController()
    const iterator = h.provider.stream(providerRequest(controller.signal))[Symbol.asyncIterator]()
    await iterator.next()
    const waiting = iterator.next(); await h.entered
    if (outcome === 'return') {
      h.emit({ type: 'text.delta', delta: 'partial' }); await waiting
      await iterator.return()
    } else {
      if (outcome === 'cancel') controller.abort()
      else if (outcome === 'complete') {
        h.emit({ type: 'usage.updated', metrics: [{ kind: 'output_tokens', amount: 9, unit: 'token' }] })
        h.emit({ type: 'completed', status: 'completed' })
      } else {
        h.emit({ type: 'error', code: 'openai_response_failed', message: 'backend failure' })
      }
      h.emit({ type: 'text.delta', delta: 'late' })
      const events = [(await bounded(waiting)).value, ...await bounded(collect({ [Symbol.asyncIterator]: () => iterator }))]
      assert.ok(events.every((event) => event.type !== 'text.delta'))
      assert.equal(events.filter((event) => event.type === 'completed' || event.type === 'error').length, 1)
      const terminal = events.at(-1)
      if (outcome === 'cancel') assert.equal(terminal.status, 'cancelled')
      if (outcome === 'complete') { assert.equal(terminal.status, 'completed'); assert.equal(events[0].metrics[0].amount, 9) }
      if (outcome === 'error') assert.equal(terminal.message, 'backend failure')
    }
    h.invocation.reject(new Error('late network failure')); h.emit({ type: 'text.delta', delta: 'later' }); await flush()
    assert.equal(h.calls.filter(([command]) => command === 'ai_openai_cancel').length, outcome === 'complete' ? 0 : 1)
  })
}

await check('OpenAI-compatible EOF without a terminal emits an incomplete error', async () => {
  const h = openAiHarness(); const iterator = h.provider.stream(providerRequest())[Symbol.asyncIterator]()
  await iterator.next(); const waiting = iterator.next(); await h.entered; h.invocation.resolve()
  const event = (await bounded(waiting)).value
  assert.equal(event.type, 'error')
  assert.equal(event.code, 'openai_stream_incomplete')
  assert.equal((await iterator.next()).done, true)
  assert.equal(h.calls.filter(([command]) => command === 'ai_openai_cancel').length, 1)
})

console.log(`AI cancellation behavior passed: ${passed} real runtime/provider cases`)
