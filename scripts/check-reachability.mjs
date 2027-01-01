#!/usr/bin/env node

/**
 * Entry reachability check: traverses the TypeScript AST import graph from src/main.tsx
 * and reports source files under src/ that are unreachable.
 *
 * Supports: static imports, re-exports, dynamic import(), import() types,
 * import.meta.glob (single or array, including **), and Vite/@ aliases.
 */

import { existsSync, readFileSync, statSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import {
  collectFilesWithExtensions,
  expandGlobPattern,
  extractModuleReferences,
  resolveRepoSpecifier,
} from './lib/ts-module-graph.mjs'

const root = resolve(new URL('..', import.meta.url).pathname)
const srcDir = join(root, 'src')
const entry = join(srcDir, 'main.tsx')

// White-listed files that are allowed to be unreachable (side-effect-free global ambient types only)
const WHITELIST = new Set([
  'src/hiven.d.ts',
])

function isWhitelisted(relPath) {
  if (WHITELIST.has(relPath)) return true
  if (relPath.endsWith('.d.ts')) return true
  return false
}

function buildReachableSet(entryFile) {
  const reachable = new Set()
  const queue = [entryFile]
  const warnings = []

  while (queue.length > 0) {
    const file = queue.shift()
    if (reachable.has(file)) continue
    reachable.add(file)

    let content
    try {
      content = readFileSync(file, 'utf8')
    } catch {
      continue
    }

    const { imports, globs, dynamicWarnings } = extractModuleReferences(file, content)

    for (const warning of dynamicWarnings) {
      warnings.push(`  ⚠ Dynamic import path in ${relative(root, file)}: ${warning.expression}`)
    }

    for (const pattern of globs) {
      for (const globFile of expandGlobPattern(pattern, file, srcDir)) {
        if (!reachable.has(globFile)) queue.push(globFile)
      }
    }

    for (const { specifier } of imports) {
      const resolved = resolveRepoSpecifier(specifier, file, srcDir, { includeDevAliases: true })
      if (resolved && existsSync(resolved) && statSync(resolved).isFile() && !reachable.has(resolved)) {
        queue.push(resolved)
      }
    }
  }

  return { reachable, warnings }
}

const allFiles = collectFilesWithExtensions(srcDir)
const { reachable, warnings } = buildReachableSet(entry)

const unreachable = []
for (const file of allFiles) {
  if (reachable.has(file)) continue
  const relPath = relative(root, file)
  if (isWhitelisted(relPath)) continue
  unreachable.push(relPath)
}

if (warnings.length > 0) {
  console.log('Warnings (dynamic import paths not followed):')
  for (const w of warnings) console.log(w)
  console.log('')
}

if (unreachable.length === 0) {
  console.log(`Reachability check passed. ${reachable.size} files reachable from entry.`)
  process.exit(0)
} else {
  console.error(`Reachability check failed. ${unreachable.length} unreachable file(s):`)
  unreachable.sort()
  for (const f of unreachable) {
    console.error(`  - ${f}`)
  }
  process.exit(1)
}
