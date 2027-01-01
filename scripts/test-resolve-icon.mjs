#!/usr/bin/env node
/**
 * Behavioral tests for src/utils/resolveIcon.tsx:
 *  - Every icon declared by host action providers, builtin plugin manifests,
 *    and first-party plugins resolves to a real Lucide component (not text fallback).
 *  - Both PascalCase and kebab-case icon names map to the same Lucide component.
 *  - Unknown icon names gracefully fall back to initials without crashing.
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import vm from 'node:vm'
import ts from 'typescript'

const nodeRequire = createRequire(import.meta.url)
const React = nodeRequire('react')
const jsxRuntime = nodeRequire('react/jsx-runtime')
const lucideReact = nodeRequire('lucide-react')

function loadTsModule(filePath, deps = {}, globals = {}, { dev = false } = {}) {
  const src = readFileSync(filePath, 'utf8').replaceAll('import.meta.env', `({ DEV: ${dev} })`)
  const out = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      jsx: ts.JsxEmit.ReactJSX,
      esModuleInterop: true,
    },
  }).outputText
  const moduleExports = {}
  const sandbox = {
    exports: moduleExports,
    module: { exports: moduleExports },
    console,
    URL,
    Blob,
    Uint8Array,
    require(id) {
      if (Object.hasOwn(deps, id)) return deps[id]
      if (id === 'react') return React
      if (id === 'react/jsx-runtime') return jsxRuntime
      if (id === 'lucide-react') return lucideReact
      throw new Error(`${filePath}: unexpected require("${id}")`)
    },
    ...globals,
  }
  vm.runInNewContext(out, sandbox, { filename: filePath })
  return sandbox.module.exports
}

const { resolveIcon } = loadTsModule('src/components/resolveIcon.tsx', {
  '../workspace/pluginStorage': { createPluginPrivateStorage: () => ({ blob: { url: async () => '' } }) },
  '../workspace/launcher/perf': { launcherPerfNow: () => 0, logLauncherPerfDuration: () => {} },
})

function assertResolvesToLucide(iconName, context) {
  const el = resolveIcon(iconName, 16, 'Fallback')
  assert.ok(React.isValidElement(el), `${context}: "${iconName}" must render a valid React element`)
  assert.notEqual(
    el.type,
    'span',
    `${context}: "${iconName}" fell back to text span instead of a Lucide icon component`,
  )
  assert.equal(el.props.size, 16, `${context}: "${iconName}" must receive size prop`)
  return el.type
}

// 1. Check all builtin plugin manifest.json icon entries (if declared).
const pluginsDir = 'src/plugins'
const pluginDirs = readdirSync(pluginsDir).filter((name) => existsSync(join(pluginsDir, name, 'manifest.json')))
assert.ok(pluginDirs.length >= 16, `Expected at least 16 builtin plugins, found ${pluginDirs.length}`)
for (const dir of pluginDirs) {
  const manifest = JSON.parse(readFileSync(join(pluginsDir, dir, 'manifest.json'), 'utf8'))
  if (typeof manifest.icon === 'string' && manifest.icon.trim()) {
    assertResolvesToLucide(manifest.icon, `manifest(${dir})`)
  }
}

// 2. Check all real host action providers + output secondary action icons.
const launcherHost = loadTsModule('src/i18n/locales/launcherHost.ts')
const languageOptions = loadTsModule('src/workspace/languageOptions.ts', {
  '../i18n/locales/launcherHost': launcherHost,
})
const hostEditorActions = loadTsModule('src/workspace/launcher/hostEditorActions.ts', {
  '../quickEditor/quickEditorStore': { useQuickEditorStore: { getState: () => ({}) } },
  '../languageDetector': { detectEditorLanguage: () => 'plaintext' },
  '../languageOptions': languageOptions,
  '../../i18n/locales/launcherHost': launcherHost,
})
const hostActions = loadTsModule('src/workspace/launcher/hostActions.ts', {
  '../quickEditor/quickEditorStore': { useQuickEditorStore: { getState: () => ({}) } },
  '../launcherHostSurfaceBridge': { requestOpenLauncherHostSurface: async () => {} },
  '../../store': { useAppStore: { getState: () => ({}) } },
  './hostEditorActions': hostEditorActions,
  '../windowManager/quickEditorWindow': { isQuickEditorWindowOpen: async () => false, showQuickEditorWindow: async () => {} },
  '../../i18n': { translate: (_locale, _ns, key) => key },
  '../../i18n/locales/launcherHost': launcherHost,
})
const hostDevtools = loadTsModule('src/workspace/launcher/hostDevtoolsItem.ts', {
  '../launcherBlurGuard': { clearStandaloneLauncherBlurDevtoolsSuppress: () => {}, suppressStandaloneLauncherBlurForDevtools: () => {} },
  '../../i18n/locales/launcherHost': launcherHost,
}, {}, { dev: true })
const outputMod = loadTsModule('src/workspace/launcher/output.ts', {
  '../../i18n': { translate: (_locale, _ns, key) => key },
  './types': { normalizeLauncherSurfaceId: (s) => s },
})

const hostItems = [
  ...hostActions.getHostSystemPowerItems(),
  ...hostActions.getHostPaneControlItems(),
  ...hostEditorActions.getHostEditorActionItems(),
  ...hostDevtools.getDevtoolsHostItems(),
]
assert.ok(hostItems.length > 0, 'Expected host launcher items')
for (const item of hostItems) {
  if (item.display?.icon) {
    assertResolvesToLucide(item.display.icon, `hostItem(${item.systemKey})`)
  }
}

const fakeApi = {
  replaceActiveText: async () => {},
  copyText: async () => {},
  insertText: async () => {},
  returnToLauncher: async () => {},
  showMessage: () => {},
}
for (const result of [outputMod.textResult('x', fakeApi, 'en'), outputMod.replaceActiveTextResult('x', fakeApi, 'en')]) {
  for (const choice of result.output.choices) {
    for (const action of choice.secondaryActions ?? []) {
      if (action.icon) assertResolvesToLucide(action.icon, `outputAction(${action.id})`)
    }
  }
}

// 3. Check the complete set of icons used across first-party plugins & host surfaces.
const pluginAndHostIcons = [
  'AppWindow', 'ArrowDownUp', 'ArrowLeftToLine', 'ArrowRightToLine', 'ArrowUpDown',
  'Binary', 'Bomb', 'Braces', 'Calculator', 'CalendarDays', 'CaseSensitive', 'ChartBar',
  'Clipboard', 'ClipboardPaste', 'Clock', 'Code', 'Copy', 'CornerDownLeft', 'Cpu',
  'Database', 'Dices', 'FileCode', 'FileSymlink', 'FileText', 'Folder',
  'GitCompare', 'Globe', 'Hash', 'History', 'IdCard', 'Image',
  'Key', 'KeyRound', 'Languages', 'Link', 'ListCollapse', 'ListFilter', 'ListOrdered', 'Lock',
  'Merge', 'Paintbrush', 'Palette', 'PanelBottom', 'PanelRight', 'Power', 'Puzzle',
  'QrCode', 'Quote', 'RefreshCw', 'Regex', 'RemoveFormatting', 'RotateCcw',
  'Save', 'ScanLine', 'Search', 'Settings', 'Sigma', 'SquarePen', 'StickyNote',
  'Table', 'Table2', 'Terminal', 'TextCursorInput', 'TextWrap', 'ToggleLeft', 'Type', 'X',
  // Common custom-command icons
  'Star', 'Zap', 'Play', 'Sparkles', 'Wrench',
]
for (const iconName of pluginAndHostIcons) {
  assertResolvesToLucide(iconName, 'catalog')
}

// 4. Verify kebab-case resolves to the exact same Lucide component as PascalCase.
for (const [kebab, pascal] of [
  ['file-text', 'FileText'],
  ['qr-code', 'QrCode'],
  ['arrow-up-down', 'ArrowUpDown'],
  ['table-2', 'Table2'],
  ['refresh-cw', 'RefreshCw'],
  ['globe', 'Globe'],
  ['terminal', 'Terminal'],
]) {
  const kebabType = assertResolvesToLucide(kebab, 'kebab-case')
  const pascalType = assertResolvesToLucide(pascal, 'PascalCase')
  assert.equal(kebabType, pascalType, `"${kebab}" must map to the same Lucide component as "${pascal}"`)
}

// 5. Verify unknown icon falls back safely to initials span without throwing.
const asciiFallback = resolveIcon('NonExistentCustomIcon', 16, 'My Tool')
assert.equal(asciiFallback.type, 'span')
assert.equal(asciiFallback.props.children, 'MY')

const cjkFallback = resolveIcon('non-existent-icon', 16, '测试工具')
assert.equal(cjkFallback.type, 'span')
assert.equal(cjkFallback.props.children, '测')

console.log(`PASS resolveIcon behavioral tests (${pluginAndHostIcons.length} catalog icons, host actions, kebab/PascalCase & fallback)`)
