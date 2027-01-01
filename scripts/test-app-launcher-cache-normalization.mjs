#!/usr/bin/env node

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import ts from 'typescript'
import vm from 'node:vm'
import { resolveVmSharedModule } from './helpers/vm-runtime-modules.mjs'

const root = process.cwd()
const modulePath = join(root, 'src/workspace/appLauncher/hostAppIndex.ts')

assert.ok(existsSync(modulePath), 'host app index normalization module must exist')

const source = readFileSync(modulePath, 'utf8')
const compiled = ts.transpileModule(source, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
  },
})

const sandbox = {
  module: { exports: {} },
  exports: {},
}
sandbox.exports = sandbox.module.exports
vm.runInNewContext(compiled.outputText, sandbox, { filename: modulePath })

const { normalizeHostAppEntries } = sandbox.module.exports
assert.equal(typeof normalizeHostAppEntries, 'function', 'normalizeHostAppEntries must be exported')

const normalized = normalizeHostAppEntries([
  {
    appId: 'macos:path:old-trae',
    name: 'TRAE',
    platform: 'macos',
    source: 'applications',
  },
  {
    appId: 'macos:bundle:com.trae.app',
    name: 'TRAE',
    platform: 'macos',
    source: 'applications',
    displayPath: '/Applications/Trae.app',
    installedAt: 1000,
  },
  {
    appId: 'macos:path:old-work-cn',
    name: 'TRAE Work CN',
    platform: 'macos',
    source: 'applications',
  },
  {
    appId: 'macos:bundle:com.trae.work.cn',
    name: 'TRAE Work CN',
    platform: 'macos',
    source: 'applications',
    displayPath: '/Users/me/Applications/TRAE Work CN.app',
    installedAt: 2000,
  },
])

assert.deepEqual(
  JSON.parse(JSON.stringify(normalized.map((app) => [app.name, app.appId, app.displayPath]))),
  [
    ['TRAE', 'macos:bundle:com.trae.app', '/Applications/Trae.app'],
    ['TRAE Work CN', 'macos:bundle:com.trae.work.cn', '/Users/me/Applications/TRAE Work CN.app'],
  ],
  'same-name historical cache entries should be collapsed and prefer launchable path-backed records',
)

console.log('host app launcher cache normalization checks passed')

// ── Native installed-apps change event watcher behavior ──────────────────────
function loadHostModule(path, dependencies = {}, globals = {}) {
  const exports = {}
  const compiled = ts.transpileModule(readFileSync(path, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  const sandbox = {
    exports,
    module: { exports },
    console,
    Error,
    Date,
    Set,
    Map,
    Promise,
    setTimeout,
    clearTimeout,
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

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

function createHostHarness({ isTauri = true, initialApps = [] } = {}) {
  const storageMap = new Map()
  if (initialApps.length > 0) {
    storageMap.set(
      'hiven:host-app-launcher:index:v2',
      JSON.stringify({ version: 1, refreshedAt: Date.now(), apps: initialApps }),
    )
  }
  const localStorage = {
    getItem: (key) => (storageMap.has(key) ? storageMap.get(key) : null),
    setItem: (key, value) => { storageMap.set(key, String(value)) },
    removeItem: (key) => { storageMap.delete(key) },
  }

  let discoverCalls = 0
  let discoverImpl = async () => []
  const coreApi = {
    async invoke(command) {
      assert.equal(command, 'discover_installed_apps', `unexpected invoke command: ${command}`)
      discoverCalls += 1
      return discoverImpl(discoverCalls)
    },
  }

  const activeListeners = new Map()
  const allRegisteredHandlers = []
  let listenCalls = 0
  let unlistenCalls = 0
  let listenImpl = async (eventName, handler) => {
    if (!activeListeners.has(eventName)) activeListeners.set(eventName, new Set())
    activeListeners.get(eventName).add(handler)
    allRegisteredHandlers.push({ eventName, handler })
    return () => {
      unlistenCalls += 1
      activeListeners.get(eventName)?.delete(handler)
    }
  }
  const eventApi = {
    listen(eventName, handler) {
      listenCalls += 1
      return listenImpl(eventName, handler)
    },
  }

  const hostAppIndex = loadHostModule(join(root, 'src/workspace/appLauncher/hostAppIndex.ts'))
  const appSearchAliases = loadHostModule(join(root, 'src/workspace/appLauncher/appSearchAliases.ts'))
  const host = loadHostModule(
    join(root, 'src/workspace/appLauncher/hostAppLauncher.ts'),
    {
      '../searchRanking': { searchableFieldsMatch: () => true },
      '../../i18n': { t: (_locale, key) => key },
      '../launcher/perf': { launcherPerfNow: () => 0, logLauncherPerfDuration() {} },
      './hostAppIndex': hostAppIndex,
      '../../store': { useAppStore: { getState: () => ({ settings: { appSearchAliases: {} } }) } },
      './appSearchAliases': appSearchAliases,
      '@tauri-apps/api/core': coreApi,
      '@tauri-apps/api/event': eventApi,
    },
    {
      window: {
        localStorage,
        __TAURI_INTERNALS__: isTauri ? {} : undefined,
      },
    },
  )

  return {
    host,
    get discoverCalls() { return discoverCalls },
    get listenCalls() { return listenCalls },
    get unlistenCalls() { return unlistenCalls },
    allRegisteredHandlers,
    setDiscover(fn) { discoverImpl = fn },
    setListen(fn) { listenImpl = fn },
    emit(eventName, payload = undefined) {
      for (const handler of [...(activeListeners.get(eventName) ?? [])]) {
        handler({ event: eventName, payload })
      }
    },
    async currentAppIds() {
      const items = await host.getHostAppLauncherDynamicItems({
        query: '',
        surfaceId: 'global-launcher',
        locale: 'en',
      })
      return Array.from(items, (item) => item.systemKey.replace('host:app-launcher:app:', ''))
    },
  }
}

const appA = {
  appId: 'macos:bundle:com.example.alpha',
  name: 'Alpha',
  platform: 'macos',
  source: 'applications',
  displayPath: '/Applications/Alpha.app',
}
const appB = {
  appId: 'macos:bundle:com.example.beta',
  name: 'Beta',
  platform: 'macos',
  source: 'applications',
  displayPath: '/Applications/Beta.app',
}
const appC = {
  appId: 'macos:bundle:com.example.gamma',
  name: 'Gamma',
  platform: 'macos',
  source: 'applications',
  displayPath: '/Applications/Gamma.app',
}

// 1. Fresh cache (< 10 min TTL) skips stale refresh, while native change event forces rescan.
{
  const h = createHostHarness({ isTauri: true, initialApps: [appA] })
  assert.equal(h.host.INSTALLED_APPS_CHANGED_EVENT, 'hiven://installed-apps-changed')

  h.host.refreshHostApplicationIndexIfStale()
  await flush()
  assert.equal(h.discoverCalls, 0, 'fresh cache within 10-minute TTL must not rescan on stale check')

  let indexUpdates = 0
  const unsubIndex = h.host.subscribeHostAppIndexUpdated(() => { indexUpdates += 1 })
  h.setDiscover(async () => [appA, appB])

  const unsubscribeEvent = h.host.subscribeInstalledAppsChangedEvent()
  await flush()
  assert.equal(h.listenCalls, 1, 'subscribeInstalledAppsChangedEvent attaches native listener')

  h.emit(h.host.INSTALLED_APPS_CHANGED_EVENT)
  await flush()
  assert.equal(h.discoverCalls, 1, 'installed-apps-changed event must force rescan despite fresh cache TTL')
  assert.equal(indexUpdates, 1, 'forced rescan notifies index listeners')
  assert.deepEqual(await h.currentAppIds(), [appA.appId, appB.appId])

  // 2. Events arriving while a scan is in flight coalesce into one follow-up rescan after completion.
  const scan1 = deferred()
  const scan2 = deferred()
  h.setDiscover((callNumber) => {
    if (callNumber === 2) return scan1.promise
    if (callNumber === 3) return scan2.promise
    throw new Error(`Unexpected extra discovery call #${callNumber}`)
  })

  h.emit(h.host.INSTALLED_APPS_CHANGED_EVENT)
  await flush()
  assert.equal(h.discoverCalls, 2, 'first event starts scan #1')

  // Two more events arrive before scan #1 finishes: must not launch concurrent scans.
  h.emit(h.host.INSTALLED_APPS_CHANGED_EVENT)
  h.emit(h.host.INSTALLED_APPS_CHANGED_EVENT)
  await flush()
  assert.equal(h.discoverCalls, 2, 'events during in-flight scan must not start concurrent duplicate scans')

  // Completing scan #1 updates listeners and triggers one follow-up scan (#2).
  scan1.resolve([appA, appB])
  await flush()
  assert.equal(indexUpdates, 2, 'scan #1 completion notifies index listeners')
  assert.equal(h.discoverCalls, 3, 'pending event triggers exactly one follow-up rescan after scan #1 completes')

  scan2.resolve([appA, appB, appC])
  await flush()
  assert.equal(indexUpdates, 3, 'follow-up scan #2 completion notifies index listeners')
  assert.equal(h.discoverCalls, 3, 'coalesced events must not trigger a third scan')
  assert.deepEqual(await h.currentAppIds(), [appA.appId, appB.appId, appC.appId])

  // 3. After unsubscribing, native unlisten runs and further events do not trigger scans.
  const registeredHandler = h.allRegisteredHandlers[0].handler
  unsubscribeEvent()
  assert.equal(h.unlistenCalls, 1, 'cleanup invokes native unlisten')

  h.emit(h.host.INSTALLED_APPS_CHANGED_EVENT)
  registeredHandler({ event: h.host.INSTALLED_APPS_CHANGED_EVENT, payload: undefined })
  await flush()
  assert.equal(h.discoverCalls, 3, 'events after unsubscribe must not trigger scans')

  unsubIndex()
}

// 4. Unsubscribing before async listen() resolves cleanly unlistens without leaking.
{
  const h = createHostHarness({ isTauri: true, initialApps: [appA] })
  const pendingListen = deferred()
  let resolvedHandler = null
  let earlyUnlistenCalls = 0
  h.setListen((_eventName, handler) => {
    resolvedHandler = handler
    return pendingListen.promise
  })

  const unsubscribeEarly = h.host.subscribeInstalledAppsChangedEvent()
  await flush()
  assert.equal(h.listenCalls, 1, 'listen was initiated')
  unsubscribeEarly()
  pendingListen.resolve(() => { earlyUnlistenCalls += 1 })
  await flush()
  assert.equal(earlyUnlistenCalls, 1, 'resolved unlisten is called immediately when already disposed')

  resolvedHandler?.({ event: h.host.INSTALLED_APPS_CHANGED_EVENT, payload: undefined })
  await flush()
  assert.equal(h.discoverCalls, 0, 'stray callback after early dispose must not trigger scan')
}

// 5. Non-Tauri runtime returns a no-op cleanup and never registers a listener.
{
  const h = createHostHarness({ isTauri: false, initialApps: [appA] })
  const cleanup = h.host.subscribeInstalledAppsChangedEvent()
  await flush()
  assert.equal(h.listenCalls, 0, 'non-Tauri runtime must not listen for native events')
  cleanup()
}

console.log('host app launcher installed-apps-changed event checks passed')
