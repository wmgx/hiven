#!/usr/bin/env node
/**
 * Least-privilege permission snapshot contract (runs the real pluginPermissions module).
 *
 * Undeclared permissions never default to granted.
 * Builtin declared permissions auto-grant except the denylist (shell.run).
 * Installed/dev declared permissions default denied until user grant.
 * Explicit store grants/denies always win.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import { resolveVmSharedModule } from './helpers/vm-runtime-modules.mjs'

const require = createRequire(import.meta.url)

// Minimal zustand stand-in: enough for create()(persist(initializer)).getState().
const zustand = {
  create: () => (initializer) => {
    let state
    const set = (updater) => { state = { ...state, ...(typeof updater === 'function' ? updater(state) : updater) } }
    state = initializer(set, () => state)
    return { getState: () => state }
  },
}
const middleware = { persist: (initializer) => initializer }

const out = ts.transpileModule(readFileSync('src/workspace/pluginPermissions.ts', 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
}).outputText
const moduleExports = {}
vm.runInNewContext(out, {
  exports: moduleExports,
  module: { exports: moduleExports },
  require: (name) => {
    if (name === 'zustand') return zustand
    if (name === 'zustand/middleware') return middleware
    const shared = resolveVmSharedModule(name, {})
    if (shared) return shared
    throw new Error(`unexpected require: ${name}`)
  },
  Date,
  Set,
})
const perms = moduleExports
const store = perms.usePluginPermissionStore.getState()

// Undeclared permissions are denied, installed declared without grant is denied.
{
  const snap = perms.getPluginPermissionSnapshot('installed', 'p-installed', ['clipboard.read'])
  assert.equal(snap['network.request'].granted, false, 'undeclared network must be denied')
  assert.equal(snap['shell.run'].granted, false, 'undeclared shell must be denied')
  assert.equal(snap['clipboard.read'].granted, false, 'installed declared without grant is denied')
}

// Builtin auto-grants declared non-denylist permissions.
{
  const snap = perms.getPluginPermissionSnapshot('builtin', 'p-builtin', ['clipboard.read', 'network.request', 'shell.run'])
  assert.equal(snap['clipboard.read'].granted, true, 'builtin declared clipboard auto-grants')
  assert.equal(snap['network.request'].granted, true, 'builtin declared network auto-grants')
  assert.equal(snap['shell.run'].granted, false, 'builtin shell stays denylisted')
  assert.equal(snap['storage.private'].granted, false, 'undeclared storage denied for builtin')
}

// Explicit revoke beats builtin auto-grant.
{
  store.revokePermissions('builtin', 'p-revoked', ['clipboard.read'])
  const snap = perms.getPluginPermissionSnapshot('builtin', 'p-revoked', ['clipboard.read'])
  assert.equal(snap['clipboard.read'].granted, false, 'explicit deny wins over builtin auto-grant')
}

// Explicit grant beats installed default deny.
{
  store.grantPermissions('installed', 'p-granted', ['network.request'])
  const snap = perms.getPluginPermissionSnapshot('installed', 'p-granted', ['network.request'])
  assert.equal(snap['network.request'].granted, true, 'explicit grant enables installed plugin')
}

// Cross-window storage sync updates permissions and version without echoing localStorage.setItem.
{
  const values = new Map()
  let setItemCalls = 0
  const sharedLocalStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      setItemCalls += 1
      values.set(key, String(value))
    },
    removeItem: (key) => { values.delete(key) },
  }
  function loadWindow() {
    const listeners = new Map()
    const win = {
      localStorage: sharedLocalStorage,
      addEventListener: (event, fn) => {
        if (!listeners.has(event)) listeners.set(event, new Set())
        listeners.get(event).add(fn)
      },
    }
    const cache = new Map()
    const context = vm.createContext({
      window: win,
      localStorage: sharedLocalStorage,
      console,
      Date,
      Set,
      JSON,
      Object,
      Array,
      Promise,
    })
    function loadInContext(specifier) {
      if (cache.has(specifier)) return cache.get(specifier).exports
      const mod = { exports: {} }
      cache.set(specifier, mod)
      if (specifier === 'react') {
        mod.exports = require('react')
        return mod.exports
      }
      if (specifier.startsWith('.')) {
        const tsPath = `src/workspace/${specifier.replace(/^\.\//, '')}.ts`
        const tsSource = readFileSync(tsPath, 'utf8')
        const transpiled = ts.transpileModule(tsSource, {
          compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
          fileName: tsPath,
        }).outputText
        new vm.Script(`(function(require,module,exports){${transpiled}\n})`, { filename: tsPath })
          .runInContext(context)(loadInContext, mod, mod.exports)
        return mod.exports
      }
      const resolved = require.resolve(specifier)
      const source = readFileSync(resolved, 'utf8')
      new vm.Script(`(function(require,module,exports){${source}\n})`, { filename: resolved })
        .runInContext(context)(loadInContext, mod, mod.exports)
      return mod.exports
    }
    const exportsObj = {}
    new vm.Script(`(function(require,module,exports){${out}\n})`, { filename: 'src/workspace/pluginPermissions.ts' })
      .runInContext(context)(loadInContext, { exports: exportsObj }, exportsObj)
    return {
      api: exportsObj,
      dispatchStorage(key = 'hiven-plugin-permissions') {
        for (const fn of listeners.get('storage') ?? []) {
          fn({ key, storageArea: sharedLocalStorage })
        }
      },
    }
  }
  const writer = loadWindow()
  const reader = loadWindow()
  let notifications = 0
  reader.api.usePluginPermissionStore.subscribe(() => { notifications += 1 })
  const versionBefore = reader.api.usePluginPermissionStore.getState().version

  writer.api.usePluginPermissionStore.getState().grantPermissions('installed', 'p-sync', ['network.request'])
  const writesAfterGrant = setItemCalls
  reader.dispatchStorage('hiven-plugin-permissions')
  await Promise.resolve()
  assert.equal(setItemCalls, writesAfterGrant, 'storage sync must not echo localStorage.setItem back')
  assert.equal(
    reader.api.getPluginPermissionSnapshot('installed', 'p-sync', ['network.request'])['network.request'].granted,
    true,
    'storage sync hydrates grants from another window',
  )
  assert.ok(reader.api.usePluginPermissionStore.getState().version > versionBefore, 'storage sync bumps version for subscribers')
  assert.ok(notifications > 0, 'storage sync wakes store subscribers')

  // Duplicate storage event with identical content must not write or churn subscribers.
  const versionAfterGrant = reader.api.usePluginPermissionStore.getState().version
  const notificationsAfterGrant = notifications
  reader.dispatchStorage('hiven-plugin-permissions')
  await Promise.resolve()
  assert.equal(setItemCalls, writesAfterGrant, 'duplicate storage event must not write')
  assert.equal(reader.api.usePluginPermissionStore.getState().version, versionAfterGrant)
  assert.equal(notifications, notificationsAfterGrant)
}

console.log('test-plugin-permission-least-privilege: ok')
