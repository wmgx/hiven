#!/usr/bin/env node
/** Plugin surface window capability contract. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const defaultCapability = JSON.parse(readFileSync(join(process.cwd(), 'src-tauri/capabilities/default.json'), 'utf8'))
const surfaceCapability = JSON.parse(readFileSync(join(process.cwd(), 'src-tauri/capabilities/plugin-surface.json'), 'utf8'))

assert.ok(
  !defaultCapability.windows?.some?.((w) => String(w).includes('plugin-surface')),
  'default capability must not grant host dialog/theme permissions to plugin-surface windows',
)
assert.ok(
  surfaceCapability.windows?.includes?.('plugin-surface:*'),
  'plugin-surface capability allows plugin-surface:*',
)
assert.ok(
  !surfaceCapability.permissions?.includes?.('dialog:allow-open')
    && !surfaceCapability.permissions?.includes?.('core:app:allow-set-app-theme'),
  'plugin-surface capability enforces least-privilege window permissions',
)
console.log('plugin surface window checks passed')
