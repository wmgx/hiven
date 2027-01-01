import { existsSync, statSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const pluginSdkStubUrl = new URL('./plugin-sdk-stub.ts', import.meta.url).href

function tryResolveTsRelative(specifier, parentURL) {
  if (!parentURL || (!specifier.startsWith('./') && !specifier.startsWith('../'))) {
    return null
  }
  const baseUrl = new URL(specifier, parentURL)
  const candidates = [
    new URL(`${baseUrl.href}.ts`),
    new URL(`${baseUrl.href}.mts`),
    new URL(`${baseUrl.href.replace(/\/$/, '')}/index.ts`),
    new URL(`${baseUrl.href.replace(/\/$/, '')}/index.mts`),
  ]
  for (const candidate of candidates) {
    try {
      const fsPath = fileURLToPath(candidate)
      if (existsSync(fsPath) && statSync(fsPath).isFile()) {
        return candidate.href
      }
    } catch {
      // ignore non-file URLs
    }
  }
  return null
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@hiven/plugin') {
      return { url: pluginSdkStubUrl, shortCircuit: true }
    }
    try {
      return nextResolve(specifier, context)
    } catch (error) {
      if (error && (error.code === 'ERR_MODULE_NOT_FOUND' || error.code === 'ERR_UNSUPPORTED_DIR_IMPORT')) {
        const resolved = tryResolveTsRelative(specifier, context.parentURL)
        if (resolved) {
          return { url: resolved, shortCircuit: true }
        }
      }
      throw error
    }
  },
})
