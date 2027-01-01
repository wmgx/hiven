#!/usr/bin/env node
/**
 * Behavior tests for Foreground Application Menu Command Search:
 * - Empty query skips menu discovery completely (zero hot-open cost).
 * - Query matches by leaf title, menu breadcrumb path, app name, and explicit `menu ` / `菜单 ` prefix.
 * - Borrowed foreground menu items carry negative `scoreBias` so native commands win equal match tiers.
 * - Native macOS shortcut strings propagate on `display.shortcut`.
 * - Execution presses the menu item via IPC, invalidates cache, and returns localized errors on failure.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import vm from 'node:vm'
import ts from 'typescript'
import { resolveVmSharedModule } from './helpers/vm-runtime-modules.mjs'

const require = createRequire(import.meta.url)

function loadTs(filePath, stubs = {}) {
  const src = readFileSync(filePath, 'utf8')
  const out = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      esModuleInterop: true,
    },
  }).outputText
  const moduleExports = {}
  const sandbox = {
    exports: moduleExports,
    module: { exports: moduleExports },
    console,
    URL,
    Date,
    setTimeout,
    clearTimeout,
  }
  sandbox.require = (id) => {
    if (Object.prototype.hasOwnProperty.call(stubs, id)) return stubs[id]
    if (id === 'pinyin-pro') return require('pinyin-pro')
    const shared = resolveVmSharedModule(id, sandbox)
    if (shared) return shared
    throw new Error(`unexpected require("${id}") in ${filePath}`)
  }
  vm.runInNewContext(out, sandbox)
  return sandbox.module.exports
}

const paletteLocale = loadTs('src/i18n/locales/palette.ts')
const i18nStub = {
  t: (locale, key) => {
    const bare = key.startsWith('palette.') ? key.slice('palette.'.length) : key
    return paletteLocale.default[locale]?.[bare] ?? paletteLocale.default.en?.[bare] ?? key
  },
}
const searchRanking = loadTs('src/workspace/searchRanking.ts')
const display = loadTs('src/workspace/launcher/display.ts', {
  '../../i18n': i18nStub,
})
const usage = loadTs('src/workspace/launcher/usage.ts', {
  './types': {
    normalizeLauncherSurfaceId: (surfaceId) => surfaceId,
  },
})
const intentEngine = loadTs('src/workspace/launcher/intentEngine.ts', {
  './types': {},
  './intentTypes': {},
})
const browserWindowPolicy = loadTs('src/workspace/desktopTargets/browserWindowPolicy.ts', {
  '../launcher/types': {},
})
const ranking = loadTs('src/workspace/launcher/ranking.ts', {
  '../searchRanking': searchRanking,
  '../desktopTargets/browserWindowPolicy': browserWindowPolicy,
  './intentEngine': intentEngine,
  './queryHabits': { getQueryHabitBoost: () => 0 },
  './usage': usage,
  './display': display,
})
const foregroundMenus = loadTs('src/workspace/desktopControl/foregroundMenus.ts', {
  '../../i18n': i18nStub,
  '../searchRanking': searchRanking,
})

const snapshot = {
  pid: 4242,
  appName: 'Safari',
  bundleId: 'com.apple.Safari',
  items: [
    { title: 'New Private Window', path: ['File'], shortcut: '⇧⌘N' },
    { title: 'Reload Page', path: ['View'], shortcut: '⌘R' },
    { title: 'Enter Full Screen', path: ['View'], shortcut: '⌃⌘F' },
    { title: 'Show Web Inspector', path: ['Develop'], shortcut: '⌥⌘I' },
    { title: '导出为 PDF…', path: ['文件'], shortcut: '⇧⌘E' },
  ],
}

// 1. Empty query must return [] without producing noise on hot open.
assert.equal(
  foregroundMenus.buildForegroundMenuLauncherItems(snapshot, '', 'en').length,
  0,
  'empty query returns no foreground menu items',
)
assert.equal(
  foregroundMenus.buildForegroundMenuLauncherItems(snapshot, '   ', 'zh').length,
  0,
  'whitespace-only query returns no foreground menu items',
)
assert.equal(
  (await foregroundMenus.getHostForegroundMenuLauncherDynamicItems({
    query: '',
    surfaceId: 'global-launcher',
    locale: 'en',
  })).length,
  0,
  'dynamic provider short-circuits immediately on empty query',
)
assert.equal(
  (await foregroundMenus.getHostForegroundMenuLauncherDynamicItems({
    query: 'reload',
    surfaceId: 'quick-editor-command',
    locale: 'en',
  })).length,
  0,
  'quick-editor-command surface never queries foreground menus',
)

// 2. Prefix parsing works for both English and Chinese.
assert.deepEqual({ ...foregroundMenus.stripMenuQueryPrefix('menu inspector') }, { rest: 'inspector', explicit: true })
assert.deepEqual({ ...foregroundMenus.stripMenuQueryPrefix('菜单 导出') }, { rest: '导出', explicit: true })
assert.deepEqual({ ...foregroundMenus.stripMenuQueryPrefix('reload page') }, { rest: 'reload page', explicit: false })

// 3. Direct query matches title, preserves shortcut & breadcrumb, sets negative scoreBias and host.menu: key.
const directMatches = foregroundMenus.buildForegroundMenuLauncherItems(snapshot, 'private window', 'en')
assert.equal(directMatches.length, 1)
assert.equal(directMatches[0].display.title, 'New Private Window')
assert.equal(directMatches[0].display.subtitle, 'Safari › File')
assert.equal(directMatches[0].display.shortcut, '⇧⌘N')
assert.equal(directMatches[0].display.kindLabelI18n.zh, '菜单')
assert.equal(directMatches[0].display.kindLabelI18n.en, 'Menu')
assert.equal(directMatches[0].ranking.scoreBias, foregroundMenus.FOREGROUND_MENU_SCORE_BIAS)
assert.ok(directMatches[0].systemKey.startsWith('host.menu:'))
assert.equal(directMatches[0].recordUsage, false)

// 4. Chinese & pinyin queries match localized menu titles.
const zhMatches = foregroundMenus.buildForegroundMenuLauncherItems(snapshot, 'daochu', 'zh')
assert.equal(zhMatches.length, 1)
assert.equal(zhMatches[0].display.title, '导出为 PDF…')
assert.equal(zhMatches[0].display.shortcut, '⇧⌘E')

// 5. Explicit `menu ` prefix lists items even with empty remainder and clears negative bias.
const explicitList = foregroundMenus.buildForegroundMenuLauncherItems(snapshot, 'menu ', 'en')
assert.equal(explicitList.length, snapshot.items.length)
assert.equal(explicitList[0].ranking.scoreBias, 0)

// 6. Real ranking check: native command beats borrowed menu item on identical title match.
const nativeItem = {
  systemKey: 'plugin:demo:launcher:reload-page',
  kind: 'plugin',
  display: { title: 'Reload Page', titleI18n: { en: 'Reload Page', zh: 'Reload Page' } },
  behavior: { type: 'perform' },
  surfaces: ['global-launcher'],
  execute: async () => ({ ok: true }),
}
const [menuReload] = foregroundMenus.buildForegroundMenuLauncherItems(snapshot, 'Reload Page', 'en')
const ranked = ranking.rankLauncherItems(
  {
    query: 'Reload Page',
    locale: 'en',
    surfaceId: 'global-launcher',
    usage: {},
    now: Date.now(),
  },
  [menuReload, nativeItem],
)
assert.equal(
  ranked[0].systemKey,
  nativeItem.systemKey,
  'native command must outrank borrowed foreground menu item on equal match tier',
)
assert.equal(ranked[1].systemKey, menuReload.systemKey)

// 7. Execution delegates to pressItem, invalidates cache, and localizes errors.
const pressed = []
let cacheClears = 0
const [execItem] = foregroundMenus.buildForegroundMenuLauncherItems(snapshot, 'inspector', 'zh', {
  pressItem: async (pid, path, title) => {
    pressed.push({ pid, path, title })
  },
  onAfterPress: () => {
    cacheClears += 1
  },
})
const okResult = await execItem.execute()
assert.equal(okResult.ok, true)
assert.equal(pressed.length, 1)
assert.equal(pressed[0].pid, 4242)
assert.deepEqual(Array.from(pressed[0].path), ['Develop'])
assert.equal(pressed[0].title, 'Show Web Inspector')
assert.equal(cacheClears, 1)

const [failingItem] = foregroundMenus.buildForegroundMenuLauncherItems(snapshot, 'inspector', 'zh', {
  pressItem: async () => {
    throw new Error('menu-item-unavailable')
  },
  onAfterPress: () => {
    cacheClears += 1
  },
})
const errResult = await failingItem.execute()
assert.equal(errResult.ok, false)
assert.equal(errResult.message, '该菜单命令当前不可用')
assert.equal(cacheClears, 2)

// 8. Cap enforces FOREGROUND_MENU_QUERY_LIMIT when many items match.
const hugeSnapshot = {
  pid: 99,
  appName: 'Xcode',
  items: Array.from({ length: 30 }, (_, index) => ({
    title: `Build Target ${index + 1}`,
    path: ['Product'],
  })),
}
const capped = foregroundMenus.buildForegroundMenuLauncherItems(hugeSnapshot, 'Build Target', 'en')
assert.equal(capped.length, foregroundMenus.FOREGROUND_MENU_QUERY_LIMIT)

// 9. Progressive host streaming: fast local apps emit via onPartial immediately
//    while slow AX menu / window / bridge providers are still pending.
const hostProvider = loadTs('src/workspace/launcher/hostProvider.ts', {
  '../appLauncher/hostAppLauncher': {},
  '../desktopControl/killProcessCommand': {},
  '../desktopControl/switchWindowCommand': {},
  '../desktopControl/foregroundMenus': foregroundMenus,
  '../desktopControl/windows': {},
  '../desktopTargets/collectBridgeLauncherItems': {},
  '../desktopTargets/registry': {},
  '../desktopTargets/windowProvider': {},
  './registry': {},
  './perf': { measureLauncherPerf: (_label, fn) => fn() },
  './hostDevtoolsItem': {},
  './hostActions': {},
})

let releaseSlowMenu
let releaseSlowWindow
const partialSnapshots = []
const fastAppItem = { systemKey: 'host:app-launcher:app:safari', kind: 'host', display: { title: 'Safari' } }
const windowItem = { systemKey: 'host.window:focus:native:1', kind: 'host', display: { title: 'Safari Window' } }
const menuItem = directMatches[0]

const progressivePromise = hostProvider.collectHostDynamicItemsProgressive(
  {
    query: 'safari',
    surfaceId: 'global-launcher',
    locale: 'en',
    onPartial: (items) => {
      partialSnapshots.push(items.map((item) => item.systemKey))
    },
  },
  {
    apps: async () => [fastAppItem],
    windows: () => new Promise((resolve) => { releaseSlowWindow = resolve }),
    bridge: async () => [],
    menus: () => new Promise((resolve) => { releaseSlowMenu = resolve }),
  },
)

// Flush microtasks: fast apps must already be emitted while windows & AX menus are still pending!
await Promise.resolve()
await Promise.resolve()
assert.equal(partialSnapshots.length, 1, 'fast local apps emit immediately before slow AX menu resolves')
assert.deepEqual(Array.from(partialSnapshots[0]), [fastAppItem.systemKey])

// Resolve slow AX menu before windows: partial keeps deterministic slot order [apps, ..., menus].
releaseSlowMenu([menuItem])
await Promise.resolve()
await Promise.resolve()
assert.equal(partialSnapshots.length, 2, 'slow AX menu streams in progressively without blocking apps')
assert.deepEqual(Array.from(partialSnapshots[1]), [fastAppItem.systemKey, menuItem.systemKey])

// Resolve final slot (windows): returned list merges all slots in deterministic order [apps, windows, menus].
releaseSlowWindow([windowItem])
const finalHostItems = await progressivePromise
assert.deepEqual(
  Array.from(finalHostItems.map((item) => item.systemKey)),
  [fastAppItem.systemKey, windowItem.systemKey, menuItem.systemKey],
)

// Aborted query must suppress late partial emissions from slow AX menu scans.
const abortController = new AbortController()
let releaseAbortedMenu
const abortedPartials = []
const abortedPromise = hostProvider.collectHostDynamicItemsProgressive(
  {
    query: 'xcode',
    surfaceId: 'global-launcher',
    locale: 'en',
    signal: abortController.signal,
    onPartial: (items) => abortedPartials.push(items.length),
  },
  {
    apps: async () => [fastAppItem],
    windows: async () => [],
    bridge: async () => [],
    menus: () => new Promise((resolve) => { releaseAbortedMenu = resolve }),
  },
)
await Promise.resolve()
await Promise.resolve()
assert.equal(abortedPartials.length, 1)
abortController.abort()
releaseAbortedMenu([menuItem])
const abortedFinal = await abortedPromise
assert.equal(abortedPartials.length, 1, 'aborted query suppresses late partial updates')
assert.equal(abortedFinal.length, 0, 'aborted query resolves empty')

console.log('Foreground menu command search behavior, ranking, and progressive non-blocking streaming tests passed')
