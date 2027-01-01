#!/usr/bin/env node
/** Real host launch/error/controller code, with native IPC stubbed. No UI or app launches. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { resolveVmSharedModule } from './helpers/vm-runtime-modules.mjs'

function load(path, dependencies = {}, globals = {}) {
  const exports = {}
  const compiled = ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const sandbox = {
    exports, module: { exports }, Error, Promise, setTimeout, clearTimeout, console, AbortController,
    ...globals,
  }
  sandbox.require = (id) => {
    if (Object.hasOwn(dependencies, id)) return dependencies[id]
    const shared = resolveVmSharedModule(id, sandbox)
    if (shared) return shared
    assert.fail(`Unexpected import ${id} from ${path}`)
  }
  vm.runInNewContext(compiled, sandbox, { filename: path })
  return exports
}

const i18n = load('src/i18n/registry.ts')
const messages = load('src/i18n/locales/appLauncher.ts').default
i18n.registerMessages('appLauncher', messages)
let locale = 'en'
const appId = 'macos:bundle:org.example.Synthetic'
const launchFailureMessage = 'Application is no longer available'
const nativeCalls = []
let nativeLaunch = async () => {}
const native = {
  async invoke(command, payload) {
    assert.equal(command, 'launch_installed_app')
    assert.equal(payload.appId, appId)
    nativeCalls.push([command, payload.appId])
    return nativeLaunch()
  },
}
const host = load('src/workspace/appLauncher/hostAppLauncher.ts', {
  '../searchRanking': { searchableFieldsMatch: () => true },
  '../launcher/perf': { launcherPerfNow: () => 0, logLauncherPerfDuration() {} },
  '../../i18n': { t: (_locale, key) => key },
  './hostAppIndex': load('src/workspace/appLauncher/hostAppIndex.ts'),
  '../../store': { useAppStore: { getState: () => ({ settings: { appSearchAliases: {} } }) } },
  './appSearchAliases': load('src/workspace/appLauncher/appSearchAliases.ts'),
  '@tauri-apps/api/core': native,
}, {
  window: {
    __TAURI_INTERNALS__: {},
    localStorage: {
      getItem: () => JSON.stringify({
        version: 1, refreshedAt: Date.now(),
        apps: [{ appId, name: 'Synthetic', platform: 'macos', source: 'applications' }],
      }),
    },
  },
})
const { LauncherController } = load('src/workspace/launcher/controller.ts', {
  './pluginLifetime': load('src/workspace/launcher/pluginLifetime.ts'),
  '../../i18n': i18n,
  '../usageJournal': { appendUsageJournal: async () => {} },
  './output': { isOutputResult: (result) => result.ok && Boolean(result.output) },
  './resultTextOverride': { getResultTextOverride: () => undefined },
  './commandPreviewPolicy': load('src/workspace/launcher/commandPreviewPolicy.ts'),
  '../ai/sendGate': { aiSendGrantKey: (pluginId, commandId) => `${pluginId}:${commandId}`, decideAiSend: () => ({ confirm: true, secret: false }) },
  '../telemetry': { TelemetryEvents: {}, itemTelemetryProps: () => ({}), trackBehavior() {}, trackLatencyFrom() {}, telemetryNow: () => 0 },
  '../contentBoundary': { isSafeExperienceIdentifier: () => false },
})
function harness() {
  const h = { closed: 0, selections: 0 }
  h.controller = new LauncherController({
    surfaceId: 'global-launcher', locale, api: { getSelectionText: () => '', getActiveText: () => '' },
    makeT: () => (key) => key, getSettings: () => ({}), onChange() {},
    requestClose: () => { h.closed++ }, recordSelection: () => { h.selections++ },
  })
  return h
}
// Power commands use the same controller result flow before any native action.
i18n.registerMessages('launcherHost', load('src/i18n/locales/launcherHost.ts').default)
const powerCalls = []
const power = load('src/workspace/launcher/hostActions.ts', {
  '../quickEditor/quickEditorStore': {}, '../launcherHostSurfaceBridge': {},
  '../../store': {}, './hostEditorActions': {}, '../windowManager/quickEditorWindow': {},
  '../../i18n': i18n,
  '@tauri-apps/api/core': { invoke: async (_command, payload) => { powerCalls.push(payload.action) } },
})
const powerController = harness().controller
await powerController.selectItem(power.getHostSystemPowerItems()[0])
assert.equal(powerCalls.length, 0, 'selecting restart only opens confirmation')
const confirmation = powerController.getState().frames.at(-1)
assert.equal(confirmation.kind, 'result')
assert.equal(confirmation.output.choices[0].tone, 'danger')
await confirmation.output.choices[0].primaryAction()
assert.deepEqual(powerCalls, ['restart'], 'native action requires explicit confirmation')

const [item] = await host.getHostAppLauncherDynamicItems({ query: '', locale: 'en', surfaceId: 'global-launcher' })
assert.ok(item, 'real app index must produce the tested launcher item')

for (locale of ['en', 'zh']) {
  const before = nativeCalls.length
  nativeLaunch = async () => { throw new Error(launchFailureMessage) }
  const h = harness()
  await h.controller.selectItem(item)
  assert.equal(h.controller.getState().error, launchFailureMessage)
  assert.equal(h.controller.getState().busy, false)
  assert.equal(h.controller.getState().frames.at(-1).kind, 'list')
  assert.equal(h.closed, 0, 'failure keeps the launcher open')
  assert.equal(h.selections, 0, 'failure cannot record successful use')
  assert.equal(nativeCalls.length, before + 1, 'no fallback or automatic retry')
}

locale = 'en'
let rejectPending
nativeLaunch = () => new Promise((_resolve, reject) => { rejectPending = reject })
const pending = harness()
const firstSelection = pending.controller.selectItem(item)
await new Promise((resolve) => setImmediate(resolve))
assert.equal(pending.controller.getState().busy, true)
const pendingCount = nativeCalls.length
await pending.controller.selectItem(item)
assert.equal(nativeCalls.length, pendingCount, 'repeat Enter while waiting cannot launch twice')
rejectPending(new Error(launchFailureMessage))
await firstSelection
await new Promise((resolve) => setImmediate(resolve))
assert.equal(pending.closed, 0)
assert.equal(pending.selections, 0)
assert.equal(nativeCalls.length, pendingCount, 'a failed result never retries on its own')

// Root execution errors belong to the exact highlighted result, not a title/index.
nativeLaunch = async () => { throw new Error(launchFailureMessage) }
const ownedFailure = harness()
ownedFailure.controller.onRootSelectionChanged(item.systemKey)
await ownedFailure.controller.selectItem(item)
assert.equal(ownedFailure.controller.getState().error, launchFailureMessage)
ownedFailure.controller.onRootSelectionChanged(item.systemKey)
assert.equal(ownedFailure.controller.getState().error, launchFailureMessage,
  'same stable identity keeps its execution error across harmless re-renders')
ownedFailure.controller.onRootSelectionChanged('host:other-source:same-title')
assert.equal(ownedFailure.controller.getState().error, null,
  'a different systemKey clears the old execution error even when titles could match')

// A pending failure must not land after a re-rank or deliberate move to another result.
let rejectStaleSelection
nativeLaunch = () => new Promise((_resolve, reject) => { rejectStaleSelection = reject })
const movedSelection = harness()
movedSelection.controller.onRootSelectionChanged(item.systemKey)
const staleSelectionRun = movedSelection.controller.selectItem(item)
await new Promise((resolve) => setImmediate(resolve))
movedSelection.controller.onRootSelectionChanged('host:other-source:same-title')
rejectStaleSelection(new Error(launchFailureMessage))
await staleSelectionRun
assert.equal(movedSelection.controller.getState().error, null,
  'late failure from the previous result cannot overwrite the new selection')
assert.equal(movedSelection.controller.getState().busy, false)

let rejectReturnedSelection
nativeLaunch = () => new Promise((_resolve, reject) => { rejectReturnedSelection = reject })
const returnedSelection = harness()
returnedSelection.controller.onRootSelectionChanged(item.systemKey)
const returnedSelectionRun = returnedSelection.controller.selectItem(item)
await new Promise((resolve) => setImmediate(resolve))
returnedSelection.controller.onRootSelectionChanged('host:other-source:same-title')
returnedSelection.controller.onRootSelectionChanged(item.systemKey)
rejectReturnedSelection(new Error(launchFailureMessage))
await returnedSelectionRun
assert.equal(returnedSelection.controller.getState().error, null,
  'A → B → A cannot revive a failure owned by the earlier A selection generation')

let rejectStaleQuery
nativeLaunch = () => new Promise((_resolve, reject) => { rejectStaleQuery = reject })
const changedQuery = harness()
changedQuery.controller.onRootSelectionChanged(item.systemKey)
const staleQueryRun = changedQuery.controller.selectItem(item)
await new Promise((resolve) => setImmediate(resolve))
changedQuery.controller.onRootQueryChanged()
rejectStaleQuery(new Error(launchFailureMessage))
await staleQueryRun
assert.equal(changedQuery.controller.getState().error, null,
  'late failure from the previous query cannot overwrite the new search state')
assert.equal(changedQuery.controller.getState().busy, false)

// Selection changes only dismiss owned execution failures, not unrelated controller errors.
const nonExecutionError = harness()
await nonExecutionError.controller.selectItem({
  ...item,
  systemKey: 'plugin:inactive:same-title',
  pluginLifetime: { active: false },
})
const unavailableMessage = nonExecutionError.controller.getState().error
assert.ok(unavailableMessage)
nonExecutionError.controller.onRootSelectionChanged('host:other-source:same-title')
assert.equal(nonExecutionError.controller.getState().error, unavailableMessage,
  'selection changes must not clear non-execution controller errors')

const lifetime = { active: true }
nativeLaunch = async () => { throw new Error(launchFailureMessage) }
const revokedAfterFailure = harness()
const lifetimeItem = { ...item, systemKey: 'plugin:lifetime:owned-error', pluginLifetime: lifetime }
revokedAfterFailure.controller.onRootSelectionChanged(lifetimeItem.systemKey)
await revokedAfterFailure.controller.selectItem(lifetimeItem)
assert.equal(revokedAfterFailure.controller.getState().error, launchFailureMessage)
lifetime.active = false
assert.equal(revokedAfterFailure.controller.invalidateUnavailablePlugin(), true)
const revokedMessage = revokedAfterFailure.controller.getState().error
assert.notEqual(revokedMessage, launchFailureMessage)
revokedAfterFailure.controller.onRootSelectionChanged('host:other-source:same-title')
assert.equal(revokedAfterFailure.controller.getState().error, revokedMessage,
  'plugin revocation must replace and detach an older owned execution error')

nativeLaunch = async () => {}
const accepted = harness()
await accepted.controller.selectItem(item)
assert.equal(accepted.closed, 1, 'confirmed launch follows existing close behavior')
assert.equal(accepted.selections, 1)
assert.equal(accepted.controller.getState().error, null)

const pluginDependencies = Object.fromEntries([
  '../openExternalUrl', '../toast', '../launcherHostSurfaceBridge', '../pluginSurfaceOpenRequest',
  '../pluginRegistry', '../pluginStorage', '../pluginPermissions',
  '../quickEditor/quickEditorRequests', '../quickEditor/quickEditorPaneSnapshot',
  '../nativeClipboard', '../pluginPaste', '../pluginClipboard',
].map((name) => [name, {}]))
const { createPluginAppsApi } = load('src/workspace/launcher/pluginApi.ts', {
  ...pluginDependencies, '@tauri-apps/api/core': native,
})
const existingError = new Error('existing platform-specific failure')
nativeLaunch = async () => { throw existingError }
await assert.rejects(createPluginAppsApi().launchApp(appId), (error) => error === existingError)
console.log('app launch feedback: failure ownership, pending deduplication, no automatic retry, success and plugin host passed')
