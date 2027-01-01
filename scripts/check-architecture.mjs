#!/usr/bin/env node

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, normalize, relative } from 'node:path'
import ts from 'typescript'
import {
  collectFilesWithExtensions,
  expandGlobPattern,
  extractModuleReferences,
  isWithinDir,
  parseSourceAst,
  resolveRepoSpecifier,
} from './lib/ts-module-graph.mjs'

const root = new URL('..', import.meta.url).pathname.replace(/\/$/, '')
const srcDir = join(root, 'src')
const failures = []

const styleExtensions = new Set(['.css'])

function walk(dir) {
  return collectFilesWithExtensions(dir)
}

function walkWithExtensions(dir, extensions) {
  return collectFilesWithExtensions(dir, extensions)
}

function read(file) {
  return readFileSync(file, 'utf8')
}

function rel(file) {
  return relative(root, file)
}

function addFailure(message) {
  failures.push(message)
}

function checkForbiddenPath(path) {
  if (existsSync(join(root, path))) {
    addFailure(`Forbidden framework path exists: ${path}`)
  }
}

function checkForbiddenSourceTerms(dir, terms, label) {
  for (const file of walk(join(root, dir))) {
    const text = read(file)
    for (const term of terms) {
      if (term.test(text)) {
        addFailure(`${label}: ${rel(file)} matches ${term}`)
      }
    }
  }
}

function checkResolvedImportsForbidden(dir, forbiddenDirs, label) {
  const absForbiddenDirs = forbiddenDirs.map((d) => join(root, d))
  for (const file of walk(join(root, dir))) {
    const { imports, globs } = extractModuleReferences(file)
    for (const { specifier } of imports) {
      const resolved = resolveRepoSpecifier(specifier, file, srcDir)
      if (!resolved) continue
      for (const forbiddenDir of absForbiddenDirs) {
        if (isWithinDir(resolved, forbiddenDir)) {
          addFailure(`${label}: ${rel(file)} imports "${specifier}" (-> ${rel(resolved)})`)
          break
        }
      }
    }
    for (const pattern of globs) {
      for (const target of expandGlobPattern(pattern, file, srcDir)) {
        for (const forbiddenDir of absForbiddenDirs) {
          if (isWithinDir(target, forbiddenDir)) {
            addFailure(`${label}: ${rel(file)} globs "${pattern}" (-> ${rel(target)})`)
            break
          }
        }
      }
    }
  }
}

function checkBuiltinPluginNamingAndIndexSync() {
  const pluginsDir = join(srcDir, 'plugins')
  if (!existsSync(pluginsDir)) return

  const indexPath = join(srcDir, 'builtin-plugins/index.json')
  const indexData = existsSync(indexPath) ? JSON.parse(read(indexPath)) : { packages: [] }
  const indexByPluginId = new Map(
    (Array.isArray(indexData.packages) ? indexData.packages : []).map((pkg) => [pkg.pluginId, pkg]),
  )

  const discoveredIds = new Set()
  for (const pluginName of readdirSync(pluginsDir)) {
    const pluginDir = join(pluginsDir, pluginName)
    if (!statSync(pluginDir).isDirectory()) continue

    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(pluginName)) {
      addFailure(`builtin plugin directory must be kebab-case: src/plugins/${pluginName}`)
    }

    const manifestFile = join(pluginDir, 'manifest.json')
    if (!existsSync(manifestFile)) {
      addFailure(`builtin plugin missing manifest.json: src/plugins/${pluginName}`)
      continue
    }

    const manifest = JSON.parse(read(manifestFile))
    if (manifest.pluginId !== pluginName) {
      addFailure(`builtin plugin directory "${pluginName}" must match manifest.pluginId "${manifest.pluginId}"`)
    }
    discoveredIds.add(manifest.pluginId)

    if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(String(manifest.version ?? ''))) {
      addFailure(`builtin plugin "${manifest.pluginId}" has invalid semver version "${manifest.version}"`)
    }
    const indexEntry = indexByPluginId.get(manifest.pluginId)
    if (!indexEntry) {
      addFailure(`src/builtin-plugins/index.json missing entry for "${manifest.pluginId}"`)
      continue
    }
    if (indexEntry.dir !== pluginName) {
      addFailure(`src/builtin-plugins/index.json dir "${indexEntry.dir}" must match "${pluginName}"`)
    }
    if (indexEntry.version !== manifest.version) {
      addFailure(
        `src/builtin-plugins/index.json version "${indexEntry.version}" != manifest.version "${manifest.version}" for "${manifest.pluginId}"`,
      )
    }
  }

  for (const indexedId of indexByPluginId.keys()) {
    if (!discoveredIds.has(indexedId)) {
      addFailure(`src/builtin-plugins/index.json contains non-existent plugin "${indexedId}"`)
    }
  }
}

function checkPluginImportBoundaries() {
  const pluginsDir = join(srcDir, 'plugins')
  if (!existsSync(pluginsDir)) return

  const allowedPublicSdkFiles = new Set([
    join(srcDir, 'plugin-sdk.ts'),
    join(srcDir, 'plugin-ui.tsx'),
    join(srcDir, 'plugin-ui-icons.ts'),
  ])

  for (const pluginName of readdirSync(pluginsDir)) {
    const pluginDir = join(pluginsDir, pluginName)
    if (!statSync(pluginDir).isDirectory()) continue

    for (const file of walk(pluginDir)) {
      const { imports, globs } = extractModuleReferences(file)

      for (const pattern of globs) {
        const globBase = pattern.startsWith('@/')
          ? join(srcDir, pattern.slice(2).replace(/[*{?].*$/, ''))
          : normalize(join(dirname(file), pattern.replace(/[*{?].*$/, '')))
        if (!isWithinDir(globBase, pluginDir)) {
          addFailure(`plugin must not glob outside its own directory: ${rel(file)} globs "${pattern}"`)
        }
      }

      for (const { specifier } of imports) {
        if (/@tauri-apps\//.test(specifier)) {
          addFailure(`plugins must not import Tauri APIs directly: ${rel(file)} imports "${specifier}"`)
          continue
        }
        if (/^@(?:fluxtext|\/)|^(?:fluxtext|hiven)$/.test(specifier) || specifier.startsWith('@/') || specifier === '@hiven/plugin-diff') {
          addFailure(`plugins must not use host or legacy aliases: ${rel(file)} imports "${specifier}"`)
          continue
        }

        const resolved = resolveRepoSpecifier(specifier, file, srcDir)
        if (!resolved) continue

        if (isWithinDir(resolved, pluginDir)) continue

        if (isWithinDir(resolved, pluginsDir)) {
          addFailure(`plugins must not import other plugins: ${rel(file)} imports "${specifier}"`)
          continue
        }

        if (allowedPublicSdkFiles.has(resolved)) continue

        addFailure(`plugins must not import host deep paths: ${rel(file)} imports "${specifier}" (-> ${rel(resolved)})`)
      }
    }
  }
}

function checkPluginIndexBoundaries() {
  const pluginsDir = join(srcDir, 'plugins')
  if (!existsSync(pluginsDir)) return
  for (const pluginName of readdirSync(pluginsDir)) {
    const pluginDir = join(pluginsDir, pluginName)
    if (!statSync(pluginDir).isDirectory()) continue
    for (const fileName of ['index.ts', 'index.tsx', 'index.js', 'index.jsx']) {
      const indexFile = join(pluginDir, fileName)
      if (!existsSync(indexFile)) continue
      const text = read(indexFile)
      const lineCount = text.split('\n').length
      if (lineCount > 305) {
        addFailure(`plugin index must stay declarative and <= 305 lines (extract domain/schema logic into internal modules): ${rel(indexFile)} has ${lineCount} lines`)
      }
      const declaresComplexPluginSurface = /\b(?:ui|background|settings)\s*:/.test(text)
      if (!declaresComplexPluginSurface) continue
      const jsxReturns = (text.match(/return\s*\(/g) ?? []).length
      if (jsxReturns > 2) {
        addFailure(`plugin index must only assemble contributions: ${rel(indexFile)} has ${jsxReturns} JSX return blocks`)
      }
      if ([...text.matchAll(/`(?:\\[\s\S]|[^`\\])*`/g)].some(([literal]) => literal.length >= 242)) {
        addFailure(`plugin index must not contain large CSS/HTML template strings: ${rel(indexFile)}`)
      }
    }
  }
}

function checkPluginCssBoundaries() {
  const pluginsDir = join(srcDir, 'plugins')
  if (!existsSync(pluginsDir)) return
  const forbiddenHostSelectors = /\.(?:surface-chrome|global|command-palette|workspace)-[A-Za-z0-9_-]*/
  const forbiddenHostDomSelectors = /\.(?:surface-chrome-|global-launcher-|command-palette-|workspace-)[A-Za-z0-9_-]*/
  const forbiddenGlobalSelectors = /(^|[}\n]\s*)(?:body|html|:root|button|input|textarea|select)\s*\{/
  for (const file of walkWithExtensions(pluginsDir, styleExtensions)) {
    const text = read(file)
    if (forbiddenHostSelectors.test(text)) {
      addFailure(`plugin CSS must not select host private classes: ${rel(file)}`)
    }
    if (forbiddenGlobalSelectors.test(text)) {
      addFailure(`plugin CSS must not override global element selectors: ${rel(file)}`)
    }
  }
  for (const file of walkWithExtensions(pluginsDir, new Set(['.ts', '.tsx']))) {
    const ast = parseSourceAst(file)
    let matched = null
    function visit(node) {
      if (matched) return
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
        const hit = forbiddenHostDomSelectors.exec(node.text)
        if (hit) {
          matched = hit[0]
          return
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(ast)
    if (matched) {
      addFailure(`plugin source must not query host private class "${matched}": ${rel(file)}`)
    }
  }
}

// Everything under src/ except src/plugins/ is host code: it may not import plugin implementations.
// Bundled plugins reach the host only through the registry; the three loaders below enumerate
// the plugin packages with import.meta.glob and are the only legitimate composition roots.
const hostPluginGlobLoaders = new Set([
  'src/builtinPluginSources.ts',
  'src/configInit.ts',
  'src/workspace/bundledPluginLoader.ts',
])

function checkHostDoesNotDependOnPlugins() {
  const pluginsDir = join(srcDir, 'plugins')
  for (const file of walk(srcDir)) {
    if (isWithinDir(file, pluginsDir)) continue
    const { imports, globs } = extractModuleReferences(file)
    for (const { specifier } of imports) {
      const resolved = resolveRepoSpecifier(specifier, file, srcDir)
      if (resolved && isWithinDir(resolved, pluginsDir)) {
        addFailure(`host code must not depend on plugins: ${rel(file)} imports "${specifier}"`)
      }
    }
    for (const pattern of globs) {
      const globBase = pattern.startsWith('@/')
        ? join(srcDir, pattern.slice(2).replace(/[*{?].*$/, ''))
        : normalize(join(dirname(file), pattern.replace(/[*{?].*$/, '')))
      if (isWithinDir(globBase, pluginsDir) && !hostPluginGlobLoaders.has(rel(file))) {
        addFailure(`host code must not enumerate plugins with import.meta.glob: ${rel(file)} ("${pattern}")`)
      }
    }
  }
}

checkForbiddenPath('src/workspace/jsonDiff.ts')
checkForbiddenPath('src/workspace/lineDiff.ts')
checkForbiddenPath('src/presentations/CoreJsonDiffRenderer.tsx')
checkForbiddenPath('src/presentations/DualEditorView.tsx')

checkForbiddenSourceTerms('src/workspace', [
  /\bjsonDiff\b/i,
  /\blineDiff\b/i,
  /\bsemanticDiff\b/i,
  /\bCompareRenderer\b/,
  /\bDiffSurface\b/,
  /\bregisterCompareRenderer\b/,
  /\bCompareRendererDef\b/,
  /monaco\.diff/,
  /\bDiffEditor\b/,
  /\bdiffEditors?\b/,
], 'workspace must stay product-agnostic')

checkForbiddenSourceTerms('src', [
  /core\.diff/,
  /core\.json-diff/,
  /core\.jsonDiff/,
  /jd-/,
], 'legacy diff naming is not allowed in source')

checkResolvedImportsForbidden(
  'src/kits',
  ['src/workspace', 'src/plugins', 'src/components', 'src/surfaces', 'src/launcher', 'src/store.ts', 'src/i18n', 'src/utils'],
  'kits must stay pure and must not depend on framework, host utils, i18n, or plugins',
)

checkResolvedImportsForbidden(
  'src/utils',
  ['src/store.ts', 'src/workspace', 'src/components', 'src/surfaces', 'src/launcher', 'src/plugins', 'src/i18n'],
  'src/utils must stay pure low-level utilities without upward store/workspace/component/i18n dependencies',
)

checkResolvedImportsForbidden(
  'src/i18n/index.ts',
  ['src/workspace'],
  'src/i18n/index.ts must not import upward into src/workspace',
)

function checkNoRuntimeCircularDependencies() {
  const files = walk(srcDir)
  const fileSet = new Set(files)
  const adjacency = new Map()
  for (const file of files) {
    const { imports } = extractModuleReferences(file)
    const edges = []
    for (const imp of imports) {
      if (imp.typeOnly) continue
      const resolved = resolveRepoSpecifier(imp.specifier, file, srcDir)
      if (resolved && resolved !== file && fileSet.has(resolved)) {
        edges.push(resolved)
      }
    }
    adjacency.set(file, [...new Set(edges)])
  }

  let nextIndex = 0
  const indices = new Map()
  const lowLinks = new Map()
  const stack = []
  const onStack = new Set()

  function strongConnect(node) {
    indices.set(node, nextIndex)
    lowLinks.set(node, nextIndex++)
    stack.push(node)
    onStack.add(node)

    for (const neighbor of adjacency.get(node) ?? []) {
      if (!indices.has(neighbor)) {
        strongConnect(neighbor)
        lowLinks.set(node, Math.min(lowLinks.get(node), lowLinks.get(neighbor)))
      } else if (onStack.has(neighbor)) {
        lowLinks.set(node, Math.min(lowLinks.get(node), indices.get(neighbor)))
      }
    }

    if (lowLinks.get(node) === indices.get(node)) {
      const scc = []
      let member
      do {
        member = stack.pop()
        onStack.delete(member)
        scc.push(rel(member))
      } while (member !== node)
      if (scc.length > 1) {
        addFailure(`runtime circular dependency (${scc.length} files): ${scc.reverse().join(' -> ')}`)
      }
    }
  }

  for (const file of files) {
    if (!indices.has(file)) strongConnect(file)
  }
}

checkNoRuntimeCircularDependencies()
checkBuiltinPluginNamingAndIndexSync()
checkHostDoesNotDependOnPlugins()
checkPluginImportBoundaries()
checkPluginIndexBoundaries()
checkPluginCssBoundaries()

// ─── Clipboard History specific checks ───────────────────────────────────────

// workspace must not contain clipboard-history product terms
checkForbiddenSourceTerms('src/workspace', [
  /\bClipboardHistoryItem\b/,
  /\bClipboardHistorySettings\b/,
  /\bclipboardHistoryStore\b/,
  /\bclipboardHistoryRepository\b/,
], 'workspace must not contain clipboard-history product logic')

// clipboard-history must have required directories
const cbhDir = join(root, 'src/plugins/clipboard-history')
for (const requiredDir of ['surfaces', 'settings', 'background', 'storage']) {
  if (!existsSync(join(cbhDir, requiredDir))) {
    addFailure(`clipboard-history must have ${requiredDir}/ directory`)
  }
}

// ─── B3: Diff product stays out of public SDK ────────────────────────────────
const pluginSdkPublic = read(join(root, 'src/plugin-sdk.ts'))
const pluginHostSdk = read(join(root, 'src/pluginHostSdk.ts'))
if (/export type \{[^}]*\bDiffSource\b/.test(pluginSdkPublic) && !/DiffSourcePayload/.test(pluginSdkPublic)) {
  addFailure('public @hiven/plugin must not export product DiffSource from workspaceStore')
}
if (/import\s*\{[^}]*\bDualEditorView\b|DualEditorView:\s*typeof|buildJsonDiffViewModel|computeTextLineDiff/.test(pluginHostSdk)) {
  addFailure('PluginHostSdk must not expose DualEditorView / kits.diff (use @hiven/plugin-diff for text-diff only)')
}
if (/useWorkspaceActions\s*:|useBoundSourceText\s*:|useActiveFullscreenView\s*:/.test(pluginHostSdk)) {
  addFailure('PluginHostSdk must not expose Diff write-back / fullscreen workspace hooks')
}

// ─── Retired window / editor concepts (moved from source-regex tests) ────────
for (const retired of [
  'src/components/EditorWindow.tsx',
  'src/components/CommandPalette.tsx',
  'src/views/EditorView.tsx',
  'src/surfaces/PluginEditorSurface.tsx',
  'src/workspace/launcher/contextSuggestions.ts',
  'src/workspace/launcher/contextSuggestionsStore.ts',
  'src/launcher/clipboard/index.ts',
  'src/workspace/desktopTargets/index.ts',
  'src/workspace/pluginSurfacePanelProvider.ts',
  'src/components/pluginSurface/PluginSurfacePanel.tsx',
  'src/workspace/types.ts',
  'src/pluginHostCore.ts',
  'src/pluginHostDiff.ts',
  'src/workspace/pluginScaffold.ts',
  'src/workspace/effectRunner.ts',
  'src/kits/editor',
  'src/kits/diff',
  'src/kits/ui',
  'src/currentMaterialCompare.ts',
  'src/historyDiffHandoff.ts',
  'src/ui/toolDeliveryFeedback.ts',
  'src/ui/useToolDeliveryFeedback.ts',
  'src/components/GlobalLauncher.tsx',
  'src/components/launcher/LauncherEmptyWell.tsx',
  'src/plugins/text-tools/hash/md5.ts',
  'src/plugins/image-tools/raster.ts',
  'src/utils/persistMigration.ts',
  'src/workspace/appLauncher/appLaunchError.ts',
  'src/components/launcher/windowTitleExcerpt.ts',
  'src/components/launcher/WindowTitle.tsx',
  'src/utils/resolveIcon.tsx',
  'src/utils/monacoTheme.ts',
  'src/utils/monacoDisposables.ts',
  'src/utils/monacoHoverOverlay.ts',
  'src-tauri/src/linux_app_launch.rs',
  'src-tauri/src/linux_x11_paste.rs',
  'src-tauri/src/linux_x11_windows.rs',
]) {
  checkForbiddenPath(retired)
}

for (const file of walk(srcDir)) {
  if (rel(file) === 'src/kits/jsonLossless.ts') continue
  if (/\\u0001N|\u0001N/.test(read(file))) {
    addFailure(`${rel(file)} leaks private lossless marker \\u0001N; use isLosslessNumber / unwrapLosslessNumber`)
  }
}
checkForbiddenSourceTerms(
  'src',
  [
    /\bisEditorWindowRuntime\b/,
    /\bFluxTextPlugin\b/,
    /fluxtext/i,
    /\bScopedCommandRegistry\b/,
    /\bPanelContributionV2\b/,
    /\b(?:provider_)?login_required\b/,
    /\b(?:linux_x11|appLaunchError|windowTitleExcerpt|get_desktop_window_search_session|release_desktop_window_search_session)\b/,
    /x11-window-|host\.window:focus:native:x11:|desktop-entry|['"]linux['":]/,
  ],
  'retired legacy/Linux/login_required concept',
)

// The host SDK must not reach into plugin implementations.
if (/from\s+['"]\.\/plugins\//.test(pluginHostSdk)) {
  addFailure('pluginHostSdk must not import from ./plugins/')
}

// ─── Canonical runtimeEnv & crossWindowPersist SSOT ──────────────────────────
const allowedTauriInternalsFiles = new Set([
  'src/hiven.d.ts',
  'src/utils/runtimeEnv.ts',
  'src/workspace/sandbox/native.ts',
  'src/workspace/webNativeBridge.ts',
])
for (const file of walk(srcDir)) {
  const relPath = rel(file)
  const source = read(file)
  if (!allowedTauriInternalsFiles.has(relPath) && /\b__TAURI_INTERNALS__\b/.test(source)) {
    addFailure(`${relPath} accesses __TAURI_INTERNALS__ directly; use hasTauriBridge() or isNativeDesktopRuntime() from src/utils/runtimeEnv.ts`)
  }
  if (
    relPath !== 'src/workspace/crossWindowPersist.ts' &&
    /\.persist(?:\?)?\.rehydrate\(\)/.test(source) &&
    /addEventListener\s*\(\s*['"]storage['"]/.test(source)
  ) {
    addFailure(`${relPath} implements a manual storage rehydrate listener; use attachCrossWindowStorageSync from src/workspace/crossWindowPersist.ts`)
  }
}

// ─── Style tokens (doc/history/2026-10-redesign/03-roadmap.md V1) ──────────────────────────────
const STYLE_CEILINGS = { hex: 0, rgb: 0, smallFont: 0, important: 97, uppercase: 0 }
const indexCssLines = read(join(srcDir, 'index.css')).split('\n').length
if (indexCssLines > 50) {
  addFailure(`src/index.css must stay <= 50 lines (import manifest only, currently ${indexCssLines}); put rules in src/styles/*.css`)
}
const styleCounts = { hex: 0, rgb: 0, smallFont: 0, important: 0, uppercase: 0 }
for (const file of walkWithExtensions(srcDir, styleExtensions)) {
  if (rel(file) === 'src/styles/theme.css') continue
  const css = read(file).replace(/\/\*[\s\S]*?\*\//g, '')
  styleCounts.hex += (css.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).length
  styleCounts.rgb += (css.match(/\brgba?\(/g) ?? []).length
  styleCounts.smallFont += [...css.matchAll(/font-size:\s*(\d+(?:\.\d+)?)px/g)].filter((match) => Number(match[1]) < 12).length
  styleCounts.important += (css.match(/!important/g) ?? []).length
  styleCounts.uppercase += (css.match(/text-transform:\s*uppercase/g) ?? []).length
}
for (const [metric, ceiling] of Object.entries(STYLE_CEILINGS)) {
  if (styleCounts[metric] > ceiling) {
    addFailure(`CSS ${metric} literals grew to ${styleCounts[metric]} (ceiling ${ceiling}); use src/styles/theme.css tokens`)
  }
}
console.log('CSS style counts:', styleCounts)

function checkPluginStyleValue(file, property, value) {
  const fontValue = property === 'font' ? String(value).split('/')[0] : String(value)
  for (const [invalid, label] of [
    [/#(?:[0-9a-f]{8}|[0-9a-f]{6}|[0-9a-f]{4}|[0-9a-f]{3})\b|\b(?:rgba?|hsla?)\(/i.test(String(value)), 'literal colour'],
    [/(?:font-size|fontSize|^font)$/.test(property) && (typeof value === 'number' || /\d(?:\.\d+)?px\b/i.test(fontValue)), 'px font size'],
    [/!\s*important\b/i.test(String(value)), '!important'],
    [/^(?:text-transform|textTransform)$/.test(property) && /\buppercase\b/i.test(String(value)), 'uppercase text transform'],
  ]) {
    if (invalid) addFailure(`${rel(file)} uses ${label} in ${property}; use theme tokens`)
  }
}

for (const file of walkWithExtensions(join(root, 'src/plugins'), new Set(['.css', '.tsx']))) {
  const source = read(file)
  if (file.endsWith('.css')) {
    const css = source.replace(/\/\*[\s\S]*?\*\//g, '')
    for (const [, property, value] of css.matchAll(/([\w-]+)\s*:\s*([^;{}]+)/g)) {
      checkPluginStyleValue(file, property, value)
    }
    continue
  }
  const ast = parseSourceAst(file, source)
  function visitStyle(node, property = 'style') {
    if (ts.isPropertyAssignment(node)) property = node.name.getText(ast).replace(/^['"]|['"]$/g, '')
    if (ts.isNumericLiteral(node)) checkPluginStyleValue(file, property, Number(node.text))
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      checkPluginStyleValue(file, property, node.text)
    }
    ts.forEachChild(node, (child) => visitStyle(child, property))
  }
  function visit(node) {
    if (ts.isJsxAttribute(node) && node.name.getText(ast) === 'style' && node.initializer) {
      visitStyle(node.initializer)
    } else {
      ts.forEachChild(node, visit)
    }
  }
  visit(ast)
}

for (const file of [...walk(join(root, 'src/components/ui')), ...walk(join(root, 'src/ui')), join(root, 'src/plugin-ui.tsx')]) {
  const source = read(file)
  for (const [pattern, label] of [
    [/#[0-9a-fA-F]{3,8}\b|\brgba?\(/, 'literal colour'],
    [/\btext-\[\d/, 'arbitrary font size'],
    [/\bshadow-\[/, 'arbitrary shadow'],
  ]) {
    if (pattern.test(source)) addFailure(`${rel(file)} uses a ${label}; use theme tokens`)
  }
}

for (const file of [
  ...walkWithExtensions(join(root, 'src/components'), new Set(['.ts', '.tsx'])),
  ...walkWithExtensions(join(root, 'src/surfaces'), new Set(['.ts', '.tsx'])),
  ...walkWithExtensions(join(root, 'src/views'), new Set(['.ts', '.tsx'])),
  ...walkWithExtensions(join(root, 'src/launcher'), new Set(['.ts', '.tsx'])),
]) {
  if (isWithinDir(file, join(root, 'src/components/ui'))) continue
  const source = read(file)
  if (/#[0-9a-fA-F]{3,8}\b|(?<!\.)\brgba?\(\s*\d/.test(source)) {
    addFailure(`${rel(file)} uses literal colour (#hex/rgb); use theme tokens`)
  }
  if (/\btext-\[\d/.test(source)) {
    addFailure(`${rel(file)} uses arbitrary font size text-[N]; use theme typography tokens`)
  }
  if (/\bz-\[\d+\]/.test(source)) {
    addFailure(`${rel(file)} uses arbitrary z-index z-[N]; use --z-* tokens`)
  }
  if (/from\s+['"]@base-ui\/react\/dialog['"]/.test(source)) {
    addFailure(`${rel(file)} imports @base-ui/react/dialog directly; use HostModal or Dialog from components/ui/dialog`)
  }
}

// Host code must import shared UI primitives from src/ui/* or src/components/ui/*, never src/plugin-ui.tsx
const pluginUiFile = join(srcDir, 'plugin-ui.tsx')
for (const file of walk(srcDir)) {
  if (file === pluginUiFile || isWithinDir(file, join(srcDir, 'plugins'))) continue
  const { imports } = extractModuleReferences(file)
  for (const { specifier } of imports) {
    const resolved = resolveRepoSpecifier(specifier, file, srcDir)
    if (resolved === pluginUiFile) {
      addFailure(`${rel(file)} imports src/plugin-ui.tsx directly; host code must import from src/ui/* or src/components/ui/*`)
    }
  }
}

function extractPlaceholders(value) {
  return [...String(value).matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map((m) => m[1]).sort().join(',')
}

function checkDictSymmetry(label, enDict, zhDict) {
  const enKeys = Object.keys(enDict)
  const zhKeys = Object.keys(zhDict)
  for (const key of enKeys) {
    if (!Object.hasOwn(zhDict, key)) {
      addFailure(`${label} missing zh key "${key}"`)
      continue
    }
    const enVars = extractPlaceholders(enDict[key])
    const zhVars = extractPlaceholders(zhDict[key])
    if (enVars !== zhVars) {
      addFailure(`${label} placeholder mismatch on "${key}": en={${enVars}} vs zh={${zhVars}}`)
    }
  }
  for (const key of zhKeys) {
    if (!Object.hasOwn(enDict, key)) {
      addFailure(`${label} missing en key "${key}"`)
    }
  }
}

function parseTsLocaleDict(filePath) {
  const source = read(filePath)
  const ast = parseSourceAst(filePath, source)
  const out = { en: {}, zh: {} }
  function visit(node) {
    if (ts.isPropertyAssignment(node)) {
      const lang = ts.isIdentifier(node.name) || ts.isStringLiteral(node.name) ? node.name.text : null
      if ((lang === 'en' || lang === 'zh') && ts.isObjectLiteralExpression(node.initializer)) {
        for (const prop of node.initializer.properties) {
          if (!ts.isPropertyAssignment(prop)) continue
          const key = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : null
          if (!key) continue
          const val = ts.isStringLiteralLike(prop.initializer) ? prop.initializer.text : prop.initializer.getText(ast)
          out[lang][key] = val
        }
        return
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  return out
}

for (const file of walkWithExtensions(join(srcDir, 'i18n/locales'), new Set(['.ts']))) {
  const { en, zh } = parseTsLocaleDict(file)
  checkDictSymmetry(rel(file), en, zh)
}

for (const pluginName of readdirSync(join(srcDir, 'plugins'))) {
  const pluginDir = join(srcDir, 'plugins', pluginName)
  if (!statSync(pluginDir).isDirectory()) continue
  const enPath = join(pluginDir, 'locales/en.json')
  const zhPath = join(pluginDir, 'locales/zh.json')
  if (!existsSync(enPath) || !existsSync(zhPath)) {
    addFailure(`plugin "${pluginName}" must provide both locales/en.json and locales/zh.json`)
    continue
  }
  const en = JSON.parse(read(enPath))
  const zh = JSON.parse(read(zhPath))
  checkDictSymmetry(`src/plugins/${pluginName}/locales`, en, zh)
  for (const key of Object.keys(en)) {
    if (/\b(?:provider_)?login_required\b|fluxtext/i.test(key)) {
      addFailure(`src/plugins/${pluginName}/locales uses retired key "${key}"`)
    }
  }
  const manifestPath = join(pluginDir, 'manifest.json')
  const manifest = existsSync(manifestPath) ? JSON.parse(read(manifestPath)) : null
  const declaredPerms = new Set(Array.isArray(manifest?.permissions) ? manifest.permissions : [])
  let usesTextOutputActions = false
  for (const pluginFile of walkWithExtensions(pluginDir, new Set(['.ts', '.tsx']))) {
    const src = read(pluginFile)
    if (/function\s+localizedText\s*\(/.test(src)) {
      addFailure(`${rel(pluginFile)} defines a custom localizedText fallback helper; call t(...) directly`)
    }
    if (/for\s+await\s*\([^)]*\bof\s+[^)]*\.stream\s*\(/.test(src)) {
      addFailure(`${rel(pluginFile)} hand-rolls an ai.stream loop; use canonical runAiTextStream from @hiven/plugin`)
    }
    if (/<host\.OutputActions\b[^>]*\btext=/.test(src)) {
      usesTextOutputActions = true
    }
  }
  if (usesTextOutputActions && (!declaredPerms.has('clipboard.write') || !declaredPerms.has('accessibility.paste'))) {
    addFailure(`src/plugins/${pluginName}/manifest.json renders <host.OutputActions text=...> and must declare both "clipboard.write" and "accessibility.paste"`)
  }
}

// ---------------------------------------------------------------------------
// Native Rust IPC & Crate-Root Architecture Gates
// ---------------------------------------------------------------------------
const cargoTomlPath = join(root, 'src-tauri/Cargo.toml')
if (existsSync(cargoTomlPath)) {
  const cargoToml = read(cargoTomlPath)
  if (/target_os\s*=\s*"linux"|\b(?:gtk|x11rb)\b/.test(cargoToml)) {
    addFailure('src-tauri/Cargo.toml must not reintroduce Linux/GTK/X11 dependencies')
  }
}

const rustSrcDir = join(root, 'src-tauri/src')
if (existsSync(rustSrcDir)) {
  const libRsPath = join(rustSrcDir, 'lib.rs')
  if (existsSync(libRsPath)) {
    const libRsLines = read(libRsPath).split('\n').length
    if (libRsLines > 600) {
      addFailure(`src-tauri/src/lib.rs must stay <= 600 lines (currently ${libRsLines} lines); extract cohesive domain submodules`)
    }
  }

  for (const [surfaceRelPath, maxLines] of [
    ['src/surfaces/SettingsContent.tsx', 350],
    ['src/surfaces/settings/AiServicesSection.tsx', 560],
    ['src/surfaces/PluginsContent.tsx', 515],
    ['src/components/PluginSettingsSchemaRenderer.tsx', 785],
    ['src/components/pluginSurface/PluginSurfaceRenderer.tsx', 780],
    ['src/workspace/pluginClipboard.ts', 580],
    ['src/workspace/pluginRuntime.ts', 880],
    ['src/plugins/clipboard-history/surfaces/ClipboardHistorySurface.tsx', 1175],
    ['src-tauri/src/desktop_bridge.rs', 850],
    ['src-tauri/src/plugin_storage/mod.rs', 60],
    ['src-tauri/src/plugin_storage/db.rs', 300],
    ['src-tauri/src/plugin_storage/kv.rs', 600],
    ['src-tauri/src/plugin_storage/usage.rs', 450],
    ['src-tauri/src/plugin_storage/blob.rs', 620],
  ]) {
    const surfacePath = join(root, surfaceRelPath)
    if (existsSync(surfacePath)) {
      const lines = read(surfacePath).split('\n').length
      if (lines > maxLines) {
        addFailure(`${surfaceRelPath} must stay <= ${maxLines} lines (currently ${lines} lines); extract domain sub-sections`)
      }
    }
  }

  for (const rustFile of walkWithExtensions(rustSrcDir, new Set(['.rs']))) {
    const relativeRustFile = rel(rustFile)
    const stripped = read(rustFile)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '')

    if (
      relativeRustFile !== 'src-tauri/src/ipc_guard.rs' &&
      /\bfn\s+(?:reject_toast_hud(?:_label)?|require_(?:launcher|host|app_surface)_window(?:_label)?|require_own_plugin_surface_or_host(?:_label)?|require_plugin_namespace_access(?:_label)?)\b/.test(stripped)
    ) {
      addFailure(`${relativeRustFile}: window IPC guard helpers must live exclusively in src-tauri/src/ipc_guard.rs`)
    }

    if (relativeRustFile === 'src-tauri/src/telemetry.rs' && /pub(?:\([^)]+\))?\s+use\s+crate::ipc_guard\b/.test(stripped)) {
      addFailure('src-tauri/src/telemetry.rs must not re-export crate::ipc_guard; import guards directly from crate::ipc_guard')
    }

    if (relativeRustFile === 'src-tauri/src/toast_hud.rs' && /==\s*"main"|starts_with\("editor:"\)/.test(stripped)) {
      addFailure('src-tauri/src/toast_hud.rs must not accept retired "main" or "editor:" window labels; delegate to crate::ipc_guard::is_app_surface_label')
    }

    if (
      relativeRustFile !== 'src-tauri/src/macos_ffi.rs' &&
      /\bextern\s+"C"\s*\{[^}]*\b(?:AXUIElement\w+|AXIsProcessTrustedWithOptions|proc_pidpath)\b/s.test(stripped)
    ) {
      addFailure(`${relativeRustFile}: macOS AX/libproc extern "C" declarations must live exclusively in src-tauri/src/macos_ffi.rs`)
    }

    if (/\bextern\s+"C"\s*\{[^}]*\bfn\s+(?:dlopen|dlsym|dlclose)\b/s.test(stripped)) {
      addFailure(`${relativeRustFile}: use libc::{dlopen, dlsym, dlclose} instead of manual extern "C" declarations`)
    }

    if (/fluxtext/i.test(stripped) || /\b(?:provider_)?login_required\b/.test(stripped)) {
      addFailure(`${relativeRustFile}: must not reference retired fluxtext migration or login_required status`)
    }
    if (/target_os\s*=\s*"linux"|\blinux_x11_|\blinux_app_launch\b|\bx11-window-|\bdesktop-entry\b|xdg-open|all\(\s*unix\s*,\s*not\(\s*target_os\s*=\s*"macos"\s*\)\s*\)/.test(stripped)) {
      addFailure(`${relativeRustFile}: must not reintroduce retired Linux/X11 or non-macOS Unix native code`)
    }

    const commandRegex = /#\[tauri::command[^\]]*\](?:\s*#\[[^\]]+\])*\s*(?:pub(?:\([^)]+\))?\s+)?(?:async\s+)?fn\s+(\w+)\s*\(([^)]*)\)/g
    const seenCommands = new Set()
    let match
    while ((match = commandRegex.exec(stripped)) !== null) {
      const [, fnName, params] = match
      if (seenCommands.has(fnName)) {
        addFailure(`${relativeRustFile}: duplicate #[tauri::command] "${fnName}" (unify #[cfg] variants behind a single cross-platform IPC signature)`)
      }
      seenCommands.add(fnName)
      if (!/\b(?:WebviewWindow|Webview)\b/.test(params)) {
        addFailure(`${relativeRustFile}: #[tauri::command] "${fnName}" must bind a tauri::WebviewWindow or tauri::Webview caller parameter`)
      }
    }
  }

  // Bidirectional IPC command registration gate: every registered Rust command must have a live caller
  // (excluding explicit dev-only diagnostic commands), and every literal custom invoke() in src/ must be registered.
  if (existsSync(libRsPath)) {
    const libRs = read(libRsPath)
    const handlerMatch = libRs.match(/tauri::generate_handler!\s*\[([\s\S]*?)\]/)
    if (handlerMatch) {
      const registeredCommands = new Set(
        handlerMatch[1]
          .replace(/\/\/.*$/gm, '')
          .split(',')
          .map((entry) => entry.trim())
          .filter(Boolean)
          .map((entry) => entry.split('::').at(-1)),
      )
      const DEV_ONLY_NATIVE_COMMANDS = new Set(['hiven_debug_snapshot'])
      const invokedCommands = new Set()
      const callStartRegex = /\b(?:invoke|tauriInvoke|invokeCommand)\b/g
      for (const tsFile of walkWithExtensions(srcDir, new Set(['.ts', '.tsx']))) {
        if (rel(tsFile).startsWith('src/workspace/sandbox/')) continue
        const source = read(tsFile)
        callStartRegex.lastIndex = 0
        let m
        while ((m = callStartRegex.exec(source)) !== null) {
          let i = m.index + m[0].length
          while (i < source.length && /\s/.test(source[i])) i++
          if (source[i] === '<') {
            let depth = 0
            while (i < source.length) {
              if (source[i] === '<') depth++
              else if (source[i] === '>' && source[i - 1] !== '=') {
                depth--
                if (depth === 0) {
                  i++
                  break
                }
              }
              i++
            }
            while (i < source.length && /\s/.test(source[i])) i++
          }
          if (source[i] !== '(') continue
          i++
          while (i < source.length && /\s/.test(source[i])) i++
          const quote = source[i]
          if (quote !== "'" && quote !== '"') continue
          const endQuote = source.indexOf(quote, i + 1)
          if (endQuote === -1) continue
          const cmdName = source.slice(i + 1, endQuote)
          if (!/^[a-z][a-z0-9_]+$/.test(cmdName)) continue
          invokedCommands.add(cmdName)
          if (!registeredCommands.has(cmdName)) {
            addFailure(`${rel(tsFile)} invokes unregistered native command "${cmdName}"`)
          }
        }
      }
      for (const cmd of registeredCommands) {
        if (!invokedCommands.has(cmd) && !DEV_ONLY_NATIVE_COMMANDS.has(cmd)) {
          addFailure(`src-tauri/src/lib.rs registers unused native command "${cmd}" with no caller in src/`)
        }
      }
    }
  }
}

if (failures.length > 0) {
  console.error('Architecture boundary check failed:')
  for (const failure of failures) {
    console.error(`- ${failure}`)
  }
  process.exit(1)
}

console.log('Architecture boundary check passed.')
