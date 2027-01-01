#!/usr/bin/env node
import assert from 'node:assert/strict'
import { load } from './ai-runtime-test-harness.mjs'

const { isCurrentTranslationOutput: eligible } = load('src/plugins/translate/surfaces/outputEligibility.ts', {})
const view = { identity: 'input-language-profile-model-a', outputText: '  full translation\r\n\n', status: { kind: 'success' } }
const result = { view, aiRevision: 4 }

assert.equal(eligible(result, result, view.identity, 4), true)
assert.equal(eligible(result, { ...result }, view.identity, 4), true, 'an unchanged displayed result survives ordinary renders')
assert.equal(view.outputText, '  full translation\r\n\n', 'eligibility preserves the complete output')

for (const kind of ['idle', 'unconfigured', 'waiting', 'translating', 'stopped', 'secret-blocked', 'error', 'quota-exceeded']) {
  const incomplete = { ...result, view: { ...view, status: { kind } } }
  assert.equal(eligible(incomplete, incomplete, view.identity, 4), false, `${kind} output cannot leave the surface`)
}
for (const text of ['', ' ', '\r\n\t']) {
  const empty = { ...result, view: { ...view, outputText: text } }
  assert.equal(eligible(empty, empty, view.identity, 4), false, 'empty or whitespace-only success is not output')
}

assert.equal(eligible(null, result, view.identity, 4), false, 'a button rendered without a result cannot acquire a later result')
assert.equal(eligible(result, null, view.identity, 4), false, 'cancel, close, back and unmount revoke the output')
assert.equal(eligible(result, result, 'input-language-profile-model-b', 4), false, 'changed input or settings revoke output before cleanup')
assert.equal(eligible(result, result, view.identity, 5), false, 'a new preflight revision revokes an old model result before render')
assert.equal(eligible(result, { ...result, view: { ...view } }, view.identity, 4), false, 'a new view cannot be delivered through an older displayed button')
assert.equal(eligible({ ...result, view: { ...view } }, result, view.identity, 4), false, 'equal content is not proof of the same displayed result')

const nonAi = { view }
assert.equal(eligible(nonAi, nonAi, view.identity, 99), true, 'non-AI output is independent of AI readiness')

// Real content-kit detectContent + real translate sendGuard (no source-string assertions).
const plain = (value) => JSON.parse(JSON.stringify(value))
const { detectContent } = load('src/kits/content/detectContent.ts', {}, { Buffer, TextDecoder })
const sendGuard = load('src/plugins/translate/surfaces/sendGuard.ts', {
  '@hiven/plugin': {
    getPluginHostSdk: () => ({ kits: { content: { detectContent } } }),
  },
})

const secretSamples = [
  ['OpenAI API key', 'sk-proj-A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8S9t0'],
  ['GitHub PAT', 'ghp_1234567890abcdef1234567890abcdef1234'],
  ['PEM private key', '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAtest\n-----END RSA PRIVATE KEY-----'],
  ['JWT token', 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U'],
  ['Bearer header', 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_abcdef123456'],
  ['API key assignment', 'api_key=super_secret_token_value'],
]

const normalSamples = [
  'Hello world, please translate this sentence.',
  '你好，这是一段需要翻译的普通说明文字。',
  'How do I reset my password in settings?',
  '{"greeting":"hello","count":3}',
]

for (const provider of ['baidu', 'deepl', 'tencent']) {
  for (const [label, secret] of secretSamples) {
    assert.deepEqual(
      plain(sendGuard.evaluateTranslateSend({ provider, text: secret, trigger: 'auto' })),
      { allowed: false, reason: 'secret-blocked' },
      `${provider} auto-translate must block ${label}`,
    )
    assert.deepEqual(
      plain(sendGuard.evaluateTranslateSend({ provider, text: secret, trigger: 'manual' })),
      { allowed: false, reason: 'secret-blocked' },
      `${provider} ordinary manual retry must still require explicit secret confirmation for ${label}`,
    )
    assert.deepEqual(
      plain(sendGuard.evaluateTranslateSend({ provider, text: secret, trigger: 'manual-secret-confirmed' })),
      { allowed: true, requireAiGate: false },
      `${provider} explicit user confirmation allows sending ${label}`,
    )
  }
  for (const text of normalSamples) {
    assert.deepEqual(
      plain(sendGuard.evaluateTranslateSend({ provider, text, trigger: 'auto' })),
      { allowed: true, requireAiGate: false },
      `${provider} auto-translate allows normal text: ${text}`,
    )
  }
}

const dummyGate = { Disclosure: () => null, request: async () => null }
const readyResult = { status: 'ready', reason: 'configuration_ready', providerId: 'openai', agentId: 'gpt', selectionKey: 'k', checkedAt: 1 }
const unknownResult = { status: 'unknown', reason: 'metadata_timeout', providerId: 'openai', agentId: 'gpt', selectionKey: 'k', checkedAt: 1 }

// AI provider fails closed whenever aiSendGate is missing (for both secret and normal text).
for (const text of [secretSamples[0][1], normalSamples[0]]) {
  assert.deepEqual(
    plain(sendGuard.evaluateTranslateSend({ provider: 'ai', text, trigger: 'auto', aiSendGate: undefined, aiCheckedResult: readyResult })),
    { allowed: false, reason: 'ai-gate-missing' },
    'AI provider must fail closed when aiSendGate is missing',
  )
}

// AI provider always blocks secret-shaped content regardless of trigger or readiness status.
for (const [label, secret] of secretSamples) {
  for (const trigger of ['auto', 'manual', 'manual-secret-confirmed']) {
    for (const aiCheckedResult of [readyResult, unknownResult, undefined]) {
      assert.deepEqual(
        plain(sendGuard.evaluateTranslateSend({ provider: 'ai', text: secret, trigger, aiSendGate: dummyGate, aiCheckedResult })),
        { allowed: false, reason: 'secret-blocked' },
        `AI provider must block ${label} (${trigger}, ${aiCheckedResult?.status ?? 'none'})`,
      )
    }
  }
}

// AI provider allows normal text through the send gate when ready.
assert.deepEqual(
  plain(sendGuard.evaluateTranslateSend({ provider: 'ai', text: normalSamples[0], trigger: 'auto', aiSendGate: dummyGate, aiCheckedResult: readyResult })),
  { allowed: true, requireAiGate: true, selection: readyResult },
  'AI provider routes normal ready text through aiSendGate',
)

// Fail closed when host content kit is missing.
const brokenSdkGuard = load('src/plugins/translate/surfaces/sendGuard.ts', {
  '@hiven/plugin': { getPluginHostSdk: () => ({ kits: {} }) },
})
assert.deepEqual(
  plain(brokenSdkGuard.evaluateTranslateSend({ provider: 'baidu', text: normalSamples[0], trigger: 'auto' })),
  { allowed: false, reason: 'secret-blocked' },
  'missing host content detector must fail closed',
)

console.log('Translation output eligibility and send guard passed: completion, exact view, identity, preflight revision, cloud secret block and AI fail-closed gate')
