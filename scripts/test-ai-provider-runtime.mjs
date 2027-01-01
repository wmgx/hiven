import assert from 'node:assert/strict'
import { load } from './ai-runtime-test-harness.mjs'

const provider = load('src/workspace/ai/openaiCompatibleProvider.ts', {
  '@tauri-apps/api/core': { Channel: class {}, invoke: async () => {} },
  '@tauri-apps/api/event': { listen: async () => () => {} },
  '../../i18n': { translate: (_locale, _namespace, key) => key },
  '../../store': { useAppStore: { getState: () => ({ locale: 'en' }) } },
})

const plain = (value) => JSON.parse(JSON.stringify(value))

const regular = provider.mapOpenAiAgent('gpt-4o-mini')
assert.equal(regular.id, 'gpt-4o-mini')
assert.ok(regular.capabilities.includes('text.generate'))
assert.ok(regular.capabilities.includes('image.understand'))
assert.deepEqual(plain(regular.supportedEfforts), ['low', 'medium', 'high', 'xhigh'])
assert.equal(regular.defaultEffort, undefined)

const reasoning = provider.mapOpenAiAgent('o3-mini')
assert.deepEqual(plain(reasoning.supportedEfforts), ['low', 'medium', 'high', 'xhigh'])
assert.equal(reasoning.defaultEffort, undefined)

assert.deepEqual(
  plain(provider.mapOpenAiStreamEvent({ type: 'text.delta', delta: 'hi' }, 'run-1')),
  { type: 'text.delta', runId: 'run-1', delta: 'hi' },
)
assert.deepEqual(
  plain(provider.mapOpenAiStreamEvent({ type: 'reasoning.delta', delta: 'thinking' }, 'run-1')),
  { type: 'reasoning.delta', runId: 'run-1', delta: 'thinking' },
)
assert.deepEqual(
  plain(provider.mapOpenAiStreamEvent({
    type: 'usage.updated',
    metrics: [{ kind: 'input_tokens', amount: 12, unit: 'token' }],
  }, 'run-1')),
  { type: 'usage.updated', runId: 'run-1', metrics: [{ kind: 'input_tokens', amount: 12, unit: 'token' }] },
)
assert.deepEqual(
  plain(provider.mapOpenAiStreamEvent({ type: 'completed', status: 'completed' }, 'run-1')),
  { type: 'completed', runId: 'run-1', status: 'completed' },
)

assert.equal(
  provider.redactSecretText('Incorrect API key provided: sk-secret-1234567890', 'sk-secret-1234567890'),
  'Incorrect API key provided: [REDACTED]',
)
assert.equal(
  provider.redactSecretText('Failed with Bearer mytoken1234 and sk-abc123456'),
  'Failed with Bearer [REDACTED] and [REDACTED]',
)
assert.equal(
  provider.mapOpenAiStreamEvent({ type: 'error', code: 'openai_error', message: 'Bad key sk-abc123456' }, 'run-1').message,
  'Bad key [REDACTED]',
)

console.log('AI provider runtime contract OK')
