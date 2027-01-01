#!/usr/bin/env node
/**
 * test-launcher-usage.mjs
 * Verifies surface-scoped usage recording.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'

const src = readFileSync('src/workspace/launcher/usage.ts', 'utf8')

// Stub the ./types import (surface ids are used at runtime).
const stubbed = src.replace(
  /import\s*\{[^}]*\}\s*from\s*'\.\/types'\s*;?\s*\n?/,
  "const normalizeLauncherSurfaceId = (surfaceId) => surfaceId;\n",
)
const transpiled = ts.transpileModule(stubbed, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, esModuleInterop: true },
}).outputText
const moduleExports = {}
const sandbox = { exports: moduleExports, module: { exports: moduleExports }, console }
vm.runInNewContext(transpiled, sandbox)
const mod = sandbox.module.exports

// recordSelection increments count and is immutable + surface-scoped
const u0 = mod.emptyUsageBySurface()
const u1 = mod.recordSelection(u0, 'quick-editor-command', 'plugin:p:launcher:a', 1000)
assert.equal(u1['quick-editor-command']['plugin:p:launcher:a'].count, 1)
assert.equal(u1['quick-editor-command']['plugin:p:launcher:a'].lastSelectedAt, 1000)
// global-launcher untouched → different surface scores independently
assert.equal(Object.keys(u1['global-launcher']).length, 0, 'other surface untouched')
// immutability
assert.equal(Object.keys(u0['quick-editor-command']).length, 0, 'input not mutated')

const u2 = mod.recordSelection(u1, 'quick-editor-command', 'plugin:p:launcher:a', 2000)
assert.equal(u2['quick-editor-command']['plugin:p:launcher:a'].count, 2, 'count increments')
assert.equal(u2['quick-editor-command']['plugin:p:launcher:a'].lastSelectedAt, 2000)

// Same item key on the two surfaces tracks separately
const us = mod.recordSelection(u2, 'global-launcher', 'plugin:p:launcher:a', 3000)
assert.equal(us['quick-editor-command']['plugin:p:launcher:a'].count, 2)
assert.equal(us['global-launcher']['plugin:p:launcher:a'].count, 1)

console.log('✓ test-launcher-usage passed')
