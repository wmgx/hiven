#!/usr/bin/env node
/** Real controller/registry/tool execution, with in-memory input and delivery only. */
import assert from 'node:assert/strict'
import { createServer } from 'vite'

const values = new Map()
const storage = {
  getItem: (key) => values.get(key) ?? null,
  setItem: (key, value) => { values.set(key, String(value)) },
  removeItem: (key) => { values.delete(key) },
}
globalThis.window = {
  localStorage: storage, sessionStorage: storage, location: { search: '' },
  addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
}
globalThis.localStorage = storage
globalThis.sessionStorage = storage
const originalInfo = console.info
console.info = (...args) => { if (args[0] !== '[hiven:launcher-perf]') originalInfo(...args) }
const vite = await createServer({ server: { middlewareMode: true }, appType: 'custom', logLevel: 'silent' })
const controllers = []
try {
  const { registerBundledPluginPackages } = await vite.ssrLoadModule('/src/workspace/bundledPluginLoader.ts')
  const { collectStaticCandidates } = await vite.ssrLoadModule('/src/workspace/launcher/registry.ts')
  const { LauncherController } = await vite.ssrLoadModule('/src/workspace/launcher/controller.ts')
  const { makePluginT } = await vite.ssrLoadModule('/src/i18n/pluginI18nRegistry.ts')
  const { shouldPasteAsBlock } = await vite.ssrLoadModule('/src/launcher/clipboard/attachPolicy.ts')
  const { explicitRunReason, LIVE_PREVIEW_MAX_BYTES } = await vite.ssrLoadModule('/src/workspace/launcher/commandPreviewPolicy.ts')
  registerBundledPluginPackages()
  const json = collectStaticCandidates('global-launcher').find((item) => item.systemKey === 'plugin:text-tools:tool:json.prettify')
  const random = collectStaticCandidates('quick-editor-command').find((item) => item.systemKey === 'plugin:random:tool:random.integer')
  assert.ok(json)
  assert.ok(random)

  function harness(surfaceId = 'global-launcher') {
    const deliveries = []
    let closed = 0
    const api = {
      getSelectionText: () => '', getActiveText: () => '',
      async getClipboardText() { throw new Error('Unexpected clipboard read') },
      async copyText(text) { deliveries.push(['copy', text]) },
      async replaceActiveText(text) { deliveries.push(['replace', text]) },
      async pasteToForegroundApp() { throw new Error('Unexpected paste') },
    }
    const controller = new LauncherController({
      surfaceId, api, locale: 'en', makeT: (item) => makePluginT(item.pluginId ?? '', 'en'),
      getSettings: () => ({}), recordSelection() {}, requestClose: () => { closed++ },
      onChange() {}, appendExperienceEvent() {},
    })
    controllers.push(controller)
    return { controller, deliveries, top: () => controller.getState().frames.at(-1), closed: () => closed }
  }

  // Leaving edited text is immediate (no discard prompt); late errors cannot own a new visit.
  {
    const h = harness()
    const item = { ...json, params: undefined, executeWithParams: undefined, execute: async () => ({ ok: false, message: 'Synthetic invalid input' }) }
    await h.controller.selectItem(item, { recordUsage: false })
    h.controller.setInputText('{ synthetic invalid')
    await h.controller.submitInput()
    assert.ok(h.controller.getState().error)
    h.controller.back()
    assert.equal(h.top().kind, 'list', 'edited input leaves without confirmation')
    assert.equal('inputDraftLeave' in h.controller.getState(), false)
    await h.controller.selectItem(item, { recordUsage: false })
    h.controller.setInputText('changed')
    h.controller.exitCommand()
    assert.equal(h.top().kind, 'list', 'exitCommand leaves without confirmation')
    let finish
    const slow = { ...item, execute: () => new Promise(resolve => { finish = resolve }) }
    await h.controller.selectItem(slow, { recordUsage: false })
    h.controller.setInputText('pending')
    const running = h.controller.submitInput()
    await Promise.resolve()
    h.controller.back()
    assert.equal(h.top().kind, 'collect-input', 'first Esc stops the run and stays on the command')
    assert.equal(h.controller.getState().busy, false)
    finish({ ok: false, message: 'late synthetic error' }); await running
    assert.equal(h.controller.getState().error, null, 'a stopped run cannot report late')
    h.controller.back()
    assert.equal(h.top().kind, 'list')
  }

  // Real random tool: correcting a failed range must keep the chosen count.
  {
    const h = harness('quick-editor-command')
    await h.controller.selectItem(random, { customizeParams: true, recordUsage: false })
    assert.equal(h.top().kind, 'collect-input')
    for (const [key, value] of Object.entries({ min: 10, max: 5, count: 7 })) h.controller.setCommandParam(key, value)
    await h.controller.previewInput()
    assert.match(h.controller.getState().error, /Max can't be less than min/)
    assert.deepEqual(h.deliveries, [])
    h.controller.setCommandParam('max', 20)
    assert.deepEqual(h.top().params, { min: 10, max: 20, count: 7 })
    await h.controller.previewInput()
    assert.equal(h.controller.getState().error, null)
    assert.deepEqual(h.deliveries, [], 'preview does not deliver')
    await h.controller.submitInput()
    const numbers = h.deliveries[0][1].split('\n').map(Number)
    assert.equal(numbers.length, 7)
    assert.ok(numbers.every(value => Number.isInteger(value) && value >= 10 && value <= 20))
  }

  // A value chip rejects invalid custom numbers without replacing the committed value.
  {
    const h = harness('quick-editor-command')
    await h.controller.selectItem(random, { customizeParams: true, recordUsage: false })
    assert.equal(h.controller.setCommandParam('count', 'invalid-number'), false)
    assert.match(h.controller.getState().error, /valid number/)
    assert.equal(h.top().params.count, 1)
    assert.deepEqual(h.deliveries, [])
    assert.equal(h.controller.setCommandParam('count', '03'), true)
    assert.equal(h.top().params.count, 3)
  }

  // A retained choice is only a draft: changed options and constraints still apply.
  {
    const h = harness('quick-editor-command')
    let executions = 0
    const params = [
      { key: 'group', label: 'Group', type: 'single-select', required: true, options: ['old', 'new'] },
      { key: 'targets', label: 'Targets', type: 'multi-select', options: ['a', 'b', 'c'], minSelect: 1, maxSelect: 2 },
      { key: 'label', label: 'Label', type: 'text', required: true },
    ]
    const item = {
      systemKey: 'host:test:dependent-options', kind: 'host', display: { title: 'Option validation' },
      behavior: { type: 'perform' }, params,
      execute() { throw new Error('Expected executeWithParams') },
      executeWithParams() { executions++; return { ok: false, message: 'Synthetic retryable error' } },
    }
    await h.controller.selectItem(item, { customizeParams: true, recordUsage: false })
    await h.controller.commitCurrentParam('old')
    h.controller.toggleCurrentMultiParamValue('a')
    h.controller.toggleCurrentMultiParamValue('b')
    await h.controller.commitCurrentParam()
    await h.controller.commitCurrentParam('material label')
    assert.equal(executions, 1)
    h.controller.back()
    h.controller.back()
    params[0].options = ['new']
    params[1].options = ['b', 'c']
    await h.controller.submitParams()
    assert.ok(h.controller.getState().error)
    assert.equal(executions, 1, 'current schema rejects a stale single choice')
    await h.controller.commitCurrentParam('new')
    assert.deepEqual(h.top().params.targets, ['b'], 'unavailable multi choices are removed when revisiting the field')
    assert.equal(h.top().params.label, 'material label')
    h.controller.toggleCurrentMultiParamValue('c')
    params[1].maxSelect = 1
    await h.controller.commitCurrentParam()
    assert.ok(h.controller.getState().error)
    assert.equal(executions, 1, 'a reduced maximum cannot be bypassed by retained selections')
    h.controller.toggleCurrentMultiParamValue('c')
    await h.controller.commitCurrentParam()
    assert.equal(h.top().query, 'material label')
    await h.controller.commitCurrentParam(h.top().query)
    assert.equal(executions, 2)
  }

  // Command frame ⌫ order: the Block goes first, then the command itself.
  {
    const h = harness()
    await h.controller.selectItem(json, { objectBlockText: '{"b":1}', recordUsage: false })
    assert.equal(h.top().kind, 'collect-input')
    assert.equal(h.top().blockText, '{"b":1}')
    h.controller.removeBlockMaterial(h.top())
    assert.equal(h.top().kind, 'collect-input', 'removing the Block keeps the command')
    assert.equal(h.top().blockText, undefined)
    h.controller.back()
    assert.equal(h.top().kind, 'list')
  }

  // Paste becomes a Block only when it would not fit the line; side effects and huge material wait for ↵.
  {
    assert.equal(shouldPasteAsBlock('one\ntwo', 1), true)
    assert.equal(shouldPasteAsBlock('fits', 4), false)
    assert.equal(shouldPasteAsBlock('wraps', 5), true)
    assert.equal(explicitRunReason(json, '{}'), undefined)
    assert.equal(explicitRunReason(json, 'x'.repeat(LIVE_PREVIEW_MAX_BYTES + 1)), 'large')
    assert.equal(explicitRunReason({ actionPolicy: { effect: 'read' } }, 'x'), 'effect')
    assert.equal(explicitRunReason({}, 'x'), 'effect', 'an undeclared effect never previews')

    const h = harness()
    await h.controller.selectItem(json, { recordUsage: false })
    h.controller.setBlockMaterial('{"a":1}')
    assert.equal(h.top().blockText, '{"a":1}')
    assert.equal(h.top().inputText, '')
    await h.controller.previewInput()
    assert.equal(h.top().previewOutput.choices[0].preview, '{\n  "a": 1\n}')

    let executions = 0
    const reader = { ...json, actionPolicy: { effect: 'read' }, params: undefined, executeWithParams: undefined,
      execute: async () => { executions++; return { ok: true } } }
    await h.controller.selectItem(reader, { recordUsage: false })
    h.controller.setInputText('material')
    await h.controller.previewInput()
    assert.equal(executions, 0, 'a reading tool does not run while typing')
    await h.controller.submitInput()
    assert.equal(executions, 1, '↵ runs it')
  }

  // ⇥ sublayer: a typed number is parsed on Tab, rejected when invalid, and only refreshes the preview.
  {
    const h = harness()
    await h.controller.selectItem(json, { recordUsage: false })
    h.controller.setInputText('{"b":1,"a":2}')
    assert.equal(h.controller.openParams(h.top()), true)
    h.controller.setParamQuery('abc')
    h.controller.nextParam()
    assert.ok(h.controller.getState().error, 'invalid number stays on the field')
    assert.equal(h.top().paramIndex, 0)
    h.controller.setParamQuery('4')
    h.controller.nextParam()
    assert.equal(h.top().params.indent, 4)
    await h.controller.commitCurrentParam(true)
    assert.equal(h.top().kind, 'collect-input')
    assert.deepEqual(h.top().params, { indent: 4, sortKeys: true })
    assert.deepEqual(h.deliveries, [], 'applying parameters never delivers')
    await h.controller.previewInput()
    assert.equal(h.top().previewOutput.choices[0].preview, '{\n    "a": 2,\n    "b": 1\n}')
    assert.equal(h.top().previewAttemptedText, '{"b":1,"a":2}')

    // Failed preview records previewAttemptedText without overwriting previewInputText so the UI stops retrying.
    h.controller.setInputText('{invalid')
    await h.controller.previewInput()
    assert.ok(h.controller.getState().error, 'invalid JSON surfaces an error')
    assert.equal(h.top().previewInputText, '{"b":1,"a":2}', 'last valid previewInputText is preserved')
    assert.equal(h.top().previewAttemptedText, '{invalid', 'failed input is recorded as attempted to prevent retry loops')
    assert.equal(h.top().previewOutput.choices[0].preview, '{\n    "a": 2,\n    "b": 1\n}')
  }

  console.log('launcher input drafts: real random/JSON recovery, draft lifecycle, stale output and schema validation, command frame Block/explicit run/sublayer passed')
} finally {
  for (const controller of controllers) controller.reset()
  await vite.close()
  console.info = originalInfo
}
