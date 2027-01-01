import { readFileSync } from 'node:fs'
import { resolve, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import ts from 'typescript'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const compiled = new Map()

/**
 * Compile and cache a TypeScript/JavaScript file to CommonJS for VM test harnesses.
 * Accepts either a repo-relative path or an absolute path.
 */
export function compileTsFile(filePath, { esModuleInterop = false } = {}) {
  const absPath = filePath.startsWith('/') ? filePath : resolve(root, filePath)
  const cacheKey = `${esModuleInterop ? 'interop:' : ''}${absPath}`
  let code = compiled.get(cacheKey)
  if (!code) {
    const source = readFileSync(absPath, 'utf8')
    code = absPath.endsWith('.ts') || absPath.endsWith('.tsx')
      ? ts.transpileModule(source, {
          compilerOptions: {
            module: ts.ModuleKind.CommonJS,
            target: ts.ScriptTarget.ES2023,
            ...(esModuleInterop ? { esModuleInterop: true } : {}),
          },
          fileName: absPath,
        }).outputText
      : source
    compiled.set(cacheKey, code)
  }
  return code
}

/**
 * Evaluate canonical runtimeEnv / crossWindowPersist inside a VM test's globals
 * so tests exercise the real production helpers against their synthetic window/localStorage.
 */
export function resolveVmSharedModule(specifier, globals = {}) {
  const normalized = specifier.replace(/\.ts$/, '')
  let relPath = null
  if (normalized.endsWith('/utils/runtimeEnv') || normalized === './utils/runtimeEnv') {
    relPath = 'src/utils/runtimeEnv.ts'
  } else if (normalized.endsWith('/utils/resolvedTheme') || normalized === './utils/resolvedTheme') {
    relPath = 'src/utils/resolvedTheme.ts'
  } else if (normalized.endsWith('/crossWindowPersist') || normalized === './crossWindowPersist') {
    relPath = 'src/workspace/crossWindowPersist.ts'
  } else if (normalized.endsWith('/i18n/registry') || normalized === './i18n/registry') {
    relPath = 'src/i18n/registry.ts'
  } else if (normalized.endsWith('/i18n/locales/launcherHost')) {
    relPath = 'src/i18n/locales/launcherHost.ts'
  } else if (normalized.endsWith('/pluginClipboardWatcher') || normalized === './pluginClipboardWatcher') {
    relPath = 'src/workspace/pluginClipboardWatcher.ts'
  } else if (normalized.endsWith('/pluginPackageLoader') || normalized === './pluginPackageLoader') {
    relPath = 'src/workspace/pluginPackageLoader.ts'
  }
  if (!relPath) return null
  const exports = {}
  const ctx = {}
  for (const [key, desc] of Object.entries(Object.getOwnPropertyDescriptors(globals))) {
    if (key === 'exports' || key === 'module' || key === 'require' || key === 'globalThis') continue
    Object.defineProperty(ctx, key, desc)
  }
  ctx.exports = exports
  ctx.module = { exports }
  ctx.require = (childId) => {
    const resolved = resolveVmSharedModule(childId, globals)
    if (resolved) return resolved
    if (typeof globals.require === 'function') return globals.require(childId)
    throw new Error(`Unexpected require in ${relPath}: ${childId}`)
  }
  vm.runInNewContext(compileTsFile(relPath), ctx, { filename: relPath })
  return exports
}
