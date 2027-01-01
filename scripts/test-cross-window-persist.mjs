#!/usr/bin/env node
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createContext, Script } from 'node:vm'
import ts from 'typescript'
import { sharedStorage, windowStore } from './helpers/app-store-fixture.mjs'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const compiled = new Map()

function createStorage() {
  const values = new Map()
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear(),
  }
}

function loadStoreWindow(storage, entryRelPath) {
  const listeners = new Map()
  const window = {
    localStorage: storage,
    addEventListener(type, listener) {
      if (!listeners.has(type)) listeners.set(type, new Set())
      listeners.get(type).add(listener)
    },
    removeEventListener: (type, listener) => listeners.get(type)?.delete(listener),
  }
  const context = createContext({ window, localStorage: storage, console })
  const modules = new Map()
  function load(file) {
    if (modules.has(file)) return modules.get(file).exports
    const module = { exports: {} }
    modules.set(file, module)
    if (!compiled.has(file)) {
      const source = readFileSync(file, 'utf8')
      compiled.set(file, file.endsWith('.ts') ? ts.transpileModule(source, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
        fileName: file,
      }).outputText : source)
    }
    const scopedRequire = (specifier) => {
      if (specifier === 'react') return require(specifier)
      if (specifier === 'zustand' || specifier.startsWith('zustand/')) return load(require.resolve(specifier))
      if (specifier.startsWith('.')) {
        const base = resolve(dirname(file), specifier)
        const target = [base, `${base}.ts`, `${base}.js`, resolve(base, 'index.ts')].find(existsSync)
        assert.ok(target, `Unresolved module: ${specifier}`)
        return load(target)
      }
      assert.fail(`Unexpected module: ${specifier}`)
    }
    new Script(`(function(require,module,exports){${compiled.get(file)}\n})`, { filename: file })
      .runInContext(context)(scopedRequire, module, module.exports)
    return module.exports
  }
  const mod = load(resolve(root, entryRelPath))
  return {
    mod,
    dispatchStorage(key, extra = {}) {
      for (const listener of listeners.get('storage') ?? []) {
        listener({ key, storageArea: storage, ...extra })
      }
    },
  }
}

test('usePluginSurfaceShortcutStore preserves live registration status across unrelated cross-window edits and bumps version on change', async () => {
  const storage = createStorage()
  const winA = loadStoreWindow(storage, 'src/workspace/pluginSurfaceShortcuts.ts')
  const winB = loadStoreWindow(storage, 'src/workspace/pluginSurfaceShortcuts.ts')
  const { usePluginSurfaceShortcutStore: storeA, pluginSurfaceShortcutKey } = winA.mod
  const { usePluginSurfaceShortcutStore: storeB } = winB.mod

  const targetA = { source: 'builtin', pluginId: 'text-diff', surfaceId: 'main' }
  const targetB = { source: 'builtin', pluginId: 'csv', surfaceId: 'main' }
  const keyA = pluginSurfaceShortcutKey(targetA)
  const keyB = pluginSurfaceShortcutKey(targetB)

  storeA.getState().setShortcut(targetA, 'Cmd+Shift+D')
  storeA.getState().updateRegistration(keyA, { registrationStatus: 'registered' })

  // Window B writes a different shortcut; read-before-write must preserve targetA too.
  storeB.getState().setShortcut(targetB, 'Cmd+Shift+C')
  const versionBefore = storeA.getState().version
  let notifications = 0
  storeA.subscribe(() => { notifications += 1 })

  winA.dispatchStorage('hiven-plugin-surface-shortcuts')
  await Promise.resolve()

  assert.equal(storeA.getState().shortcuts[keyA]?.registrationStatus, 'registered', 'unchanged binding keeps live registration status')
  assert.equal(storeA.getState().shortcuts[keyB]?.accelerator, 'Cmd+Shift+C', 'remote binding hydrated')
  assert.ok(storeA.getState().version > versionBefore, 'version advances on remote change')
  assert.ok(notifications > 0, 'subscribers wake on remote change')

  // Duplicate event must not bump version or churn subscribers.
  const stableVersion = storeA.getState().version
  const stableNotifications = notifications
  winA.dispatchStorage('hiven-plugin-surface-shortcuts')
  await Promise.resolve()
  assert.equal(storeA.getState().version, stableVersion)
  assert.equal(notifications, stableNotifications)

  // Changing targetA accelerator in Window B clears stale registrationStatus in Window A.
  storeB.getState().setShortcut(targetA, 'Cmd+Shift+X')
  winA.dispatchStorage('hiven-plugin-surface-shortcuts')
  await Promise.resolve()
  assert.equal(storeA.getState().shortcuts[keyA]?.accelerator, 'Cmd+Shift+X')
  assert.equal(storeA.getState().shortcuts[keyA]?.registrationStatus, undefined)
})

test('usePluginStore preserves concurrent installs across windows and ignores duplicate storage events', async () => {
  const storage = createStorage()
  const winA = loadStoreWindow(storage, 'src/workspace/pluginStore.ts')
  const winB = loadStoreWindow(storage, 'src/workspace/pluginStore.ts')
  const { usePluginStore: storeA } = winA.mod
  const { usePluginStore: storeB } = winB.mod

  storeA.getState().installPlugin({
    pluginId: 'p-one', name: 'One', version: '1.0.0', entry: 'index.js',
    status: 'active', capabilities: [], installedAt: 1, updatedAt: 1,
  })
  storeB.getState().installPlugin({
    pluginId: 'p-two', name: 'Two', version: '1.0.0', entry: 'index.js',
    status: 'active', capabilities: [], installedAt: 2, updatedAt: 2,
  })

  winA.dispatchStorage('hiven-plugins')
  await Promise.resolve()
  assert.deepEqual(Object.keys(storeA.getState().plugins).sort(), ['p-one', 'p-two'])

  let notifications = 0
  storeA.subscribe(() => { notifications += 1 })
  winA.dispatchStorage('hiven-plugins')
  await Promise.resolve()
  assert.equal(notifications, 0, 'duplicate storage event must not trigger re-render')
})

test('useAppStore reconciles settings.locale and root locale from partial snapshots', () => {
  const storage = sharedStorage({ settings: { locale: 'zh' } })
  const win = windowStore(storage)
  assert.equal(win.state().locale, 'zh')
  assert.equal(win.state().settings.locale, 'zh')

  const storageRootOnly = sharedStorage({ locale: 'zh' })
  const winRootOnly = windowStore(storageRootOnly)
  assert.equal(winRootOnly.state().locale, 'zh')
  assert.equal(winRootOnly.state().settings.locale, 'zh')
})
