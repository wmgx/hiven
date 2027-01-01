#!/usr/bin/env node

/**
 * B1 quality gate — mandatory checks for PR / main.
 *
 * Enforces typecheck/lint/build, dependency portability, runtime fallbacks,
 * architecture, reachability, permissions and key boundary contracts.
 *
 * Self-verifies alignment with package.json so deleted or newly added test:* / check:*
 * scripts can never silently drift out of this gate.
 */

import { spawn, spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import { resolve } from 'node:path'

const root = resolve(new URL('..', import.meta.url).pathname)
const pkg = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'))
const packageScripts = pkg.scripts ?? {}

const preCommands = [
  ['npm', ['run', 'check:typecheck']],
  ['npm', ['run', 'check:architecture']],
  ['npm', ['run', 'check:reachability']],
  ['npm', ['run', 'lint']],
]

const parallelTests = [
  ['npm', ['run', 'test:url-cleaning']],
  ['npm', ['run', 'test:query-habits']],
  ['npm', ['run', 'test:local-escape-layer']],
  ['npm', ['run', 'test:settings-field-search']],
  ['npm', ['run', 'test:clipboard-image-save-handoff']],
  ['npm', ['run', 'test:plugin-permission-least-privilege']],
  ['npm', ['run', 'test:launcher-normalize-contribution']],
  ['npm', ['run', 'test:launcher-plugin-lifetime']],
  ['npm', ['run', 'test:intent-engine']],
  ['npm', ['run', 'test:qr-code-plugin']],
  ['npm', ['run', 'test:browser-tabs-bridge-features']],
  ['npm', ['run', 'test:url-tab-match']],
  ['npm', ['run', 'test:launcher-direct-answer']],
  ['npm', ['run', 'test:visit-frecency']],
  ['npm', ['run', 'test:intent-content-recommend']],
  ['npm', ['run', 'test:launcher-intent-ranking']],
  ['npm', ['run', 'test:clipboard-hint-policy']],
  ['npm', ['run', 'test:editor-external-value-sync']],
  ['npm', ['run', 'test:calculator-command-mode']],
  ['npm', ['run', 'test:date-time-assistant']],
  ['npm', ['run', 'test:translate-plugin']],
  ['npm', ['run', 'test:ai-provider-runtime']],
  ['npm', ['run', 'test:plugin-i18n-localization']],
  ['npm', ['run', 'test:plugin-merge-groups']],
  ['npm', ['run', 'test:text-tools-execution']],
  ['npm', ['run', 'test:web-open-dynamic-items']],
  ['npm', ['run', 'test:web-open-rule-consistency']],
  ['npm', ['run', 'test:web-open-query-history']],
  ['npm', ['run', 'test:web-open-browser-template-learning']],
  ['npm', ['run', 'test:app-launcher-cache-normalization']],
  ['npm', ['run', 'test:app-launch-feedback']],
  ['npm', ['run', 'test:app-search-aliases']],
  ['npm', ['run', 'test:quick-editor-overwrite-rollback']],
  ['npm', ['run', 'test:quick-editor-pane-write-owner']],
  ['npm', ['run', 'test:quick-editor-version-restore']],
  ['npm', ['run', 'test:quick-editor-selection-actions']],
  ['npm', ['run', 'test:launcher-object-handoff']],
  ['npm', ['run', 'test:image-base64']],
  ['npm', ['run', 'test:file-paths']],
  ['npm', ['run', 'test:file-path-object-action']],
  ['npm', ['run', 'test:clipboard-paste-queue']],
  ['npm', ['run', 'test:toast-routing']],
  ['npm', ['run', 'test:clipboard-history-settings']],
  ['npm', ['run', 'test:clipboard-history-shortcuts']],
  ['npm', ['run', 'test:clipboard-history-search-presentation']],
  ['npm', ['run', 'test:clipboard-history-copy-lifecycle']],
  ['npm', ['run', 'test:clipboard-history-open-session']],
  ['npm', ['run', 'test:clipboard-history-time-range']],
  ['npm', ['run', 'test:clipboard-history-integration']],
  ['npm', ['run', 'test:ime-enter-confirmation']],
  ['npm', ['run', 'test:standalone-launcher-background-idle']],
  ['npm', ['run', 'test:paste-recovery-controller']],
  ['npm', ['run', 'test:plugin-paste-behavior']],
  ['npm', ['run', 'test:native-clipboard-read']],
  ['npm', ['run', 'test:plugin-clipboard-image-resource']],
  ['npm', ['run', 'test:plugin-clipboard-image-read']],
  ['npm', ['run', 'test:launcher-identity']],
  ['npm', ['run', 'test:launcher-usage']],
  ['npm', ['run', 'test:launcher-ranking']],
  ['npm', ['run', 'test:launcher-candidate-stability']],
  ['npm', ['run', 'test:launcher-favorites']],
  ['npm', ['run', 'test:launcher-r2-clipboard-follow-through']],
  ['npm', ['run', 'test:app-hotkeys']],
  ['npm', ['run', 'test:app-hotkeys-runtime']],
  ['npm', ['run', 'test:surface-actions']],
  ['npm', ['run', 'test:shortcut-ownership-runtime']],
  ['npm', ['run', 'test:shortcut-recording-lease']],
  ['npm', ['run', 'test:search-ranking-match']],
  ['npm', ['run', 'test:launcher-registry']],
  ['npm', ['run', 'test:launcher-input-drafts']],
  ['npm', ['run', 'test:global-launcher-window-height']],
  ['npm', ['run', 'test:launcher-plugin-contract']],
  ['npm', ['run', 'test:window-architecture-phases']],
  ['npm', ['run', 'test:plugin-surface-window']],
  ['npm', ['run', 'test:plugin-surface-shortcut-window']],
  ['npm', ['run', 'test:surface-registry-behavior']],
  ['npm', ['run', 'test:json-semantic-diff']],
  ['npm', ['run', 'test:output-target-expansion']],
  ['npm', ['run', 'test:object-block-expanded-model']],
  ['npm', ['run', 'test:surface-text-save']],
  ['npm', ['run', 'test:csv-core']],
  ['npm', ['run', 'test:csv-entry']],
  ['npm', ['run', 'test:launcher-perf-report']],
  ['npm', ['run', 'test:lockfile-registry']],
  ['npm', ['run', 'test:baseline-runtime-fallbacks']],
  ['npm', ['run', 'test:clipboard-history-match-context']],
  ['npm', ['run', 'test:launcher-visible-items']],
  ['npm', ['run', 'test:launcher-discovery-availability']],
  ['npm', ['run', 'test:launcher-output-recovery']],
  ['npm', ['run', 'test:launcher-current-material']],
  ['npm', ['run', 'test:current-text-delivery']],
  ['npm', ['run', 'test:tool-delivery-feedback']],
  ['npm', ['run', 'test:current-text-export']],
  ['npm', ['run', 'test:launcher-root-query-errors']],
  ['npm', ['run', 'test:formatter-xml']],
  ['npm', ['run', 'test:plugin-blob-export']],
  ['npm', ['run', 'test:plugin-surface-object-origin']],
  ['npm', ['run', 'test:sensitive-material-mask']],
  ['npm', ['run', 'test:plugin-surface-unsaved-changes']],
  ['npm', ['run', 'test:builtin-plugin-release']],
  ['npm', ['run', 'test:builtin-application-updates']],
  ['npm', ['run', 'test:plugin-runtime-lifecycle']],
  ['npm', ['run', 'test:openai-compatible-provider']],
  ['npm', ['run', 'test:ai-preflight']],
  ['npm', ['run', 'test:translate-ai-readiness']],
  ['npm', ['run', 'test:translate-output-eligibility']],
  ['npm', ['run', 'test:regex-ai']],
  ['npm', ['run', 'test:regex-worker']],
  ['npm', ['run', 'test:regex-match-extraction']],
  ['npm', ['run', 'test:text-diff-source-read-lifetime']],
  ['npm', ['run', 'test:text-diff-navigation']],
  ['npm', ['run', 'test:plugin-settings-save']],
  ['npm', ['run', 'test:plugin-settings-sync']],
  ['npm', ['run', 'test:translate-ai-glossary']],
  ['npm', ['run', 'test:launcher-selection-preserve']],
  ['npm', ['run', 'test:file-text-material']],
  ['npm', ['run', 'test:launcher-native-dialog-focus']],
  ['npm', ['run', 'test:ai-writing-summary']],
  ['npm', ['run', 'test:line-list-cleanup']],
  ['npm', ['run', 'test:clean-invisible-characters']],
  ['npm', ['run', 'test:text-list-extraction']],
  ['npm', ['run', 'test:text-transforms']],
  ['npm', ['run', 'test:app-desktop-control-ranking']],
  ['npm', ['run', 'test:browser-snapshot-refresh']],
  ['npm', ['run', 'test:browser-url-presentation']],
  ['npm', ['run', 'test:browser-window-tab-dedup']],
  ['npm', ['run', 'test:calculator-history']],
  ['npm', ['run', 'test:memo-model']],
  ['npm', ['run', 'test:calculator-number-answers']],
  ['npm', ['run', 'test:calculator-thousands']],
  ['npm', ['run', 'test:calculator-units']],
  ['npm', ['run', 'test:clean-agent-text']],
  ['npm', ['run', 'test:clipboard-content-kit-bridge']],
  ['npm', ['run', 'test:clipboard-history-frequent-favorite']],
  ['npm', ['run', 'test:clipboard-history-grouping']],
  ['npm', ['run', 'test:content-kit']],
  ['npm', ['run', 'test:cron-answer']],
  ['npm', ['run', 'test:crypto-hash']],
  ['npm', ['run', 'test:csv-entry-loader']],
  ['npm', ['run', 'test:csv-file-input']],
  ['npm', ['run', 'test:csv-markdown']],
  ['npm', ['run', 'test:csv-statistics']],
  ['npm', ['run', 'test:currency-converter']],
  ['npm', ['run', 'test:current-material-compare']],
  ['npm', ['run', 'test:debug-snapshot']],
  ['npm', ['run', 'test:desktop-target-registry']],
  ['npm', ['run', 'test:diff-explanation']],
  ['npm', ['run', 'test:ai-send-gate']],
  ['npm', ['run', 'test:duplicate-line-locations']],
  ['npm', ['run', 'test:encode-decode-core']],
  ['npm', ['run', 'test:formatter-lexical']],
  ['npm', ['run', 'test:global-launcher-plugin-api']],
  ['npm', ['run', 'test:history-copy-bridge']],
  ['npm', ['run', 'test:history-month-settings']],
  ['npm', ['run', 'test:history-object-block-return']],
  ['npm', ['run', 'test:history-page-reader']],
  ['npm', ['run', 'test:history-pointer-intent']],
  ['npm', ['run', 'test:image-crop']],
  ['npm', ['run', 'test:image-redaction']],
  ['npm', ['run', 'test:image-resize']],
  ['npm', ['run', 'test:json-cursor-path']],
  ['npm', ['run', 'test:json-tools-core']],
  ['npm', ['run', 'test:json-type-inference']],
  ['npm', ['run', 'test:kill-process-collect-input']],
  ['npm', ['run', 'test:launcher-search-recovery']],
  ['npm', ['run', 'test:launcher-secondary-action-icons']],
  ['npm', ['run', 'test:resolve-icon']],
  ['npm', ['run', 'test:list-comparison']],
  ['npm', ['run', 'test:markdown-plain-text']],
  ['npm', ['run', 'test:object-block-tool-result-factory']],
  ['npm', ['run', 'test:pending-object-block-handoff']],
  ['npm', ['run', 'test:persistable-recents']],
  ['npm', ['run', 'test:plugin-kv-paging']],
  ['npm', ['run', 'test:plugin-surface-bootstrap']],
  ['npm', ['run', 'test:plugin-surface-handoff']],
  ['npm', ['run', 'test:quick-editor-pane-close']],
  ['npm', ['run', 'test:regex-core']],
  ['npm', ['run', 'test:regex-escape-and-markdown-urls']],
  ['npm', ['run', 'test:relative-time-answer']],
  ['npm', ['run', 'test:save-clipboard-png']],
  ['npm', ['run', 'test:switch-window-collect-input']],
  ['npm', ['run', 'test:foreground-menus']],
  ['npm', ['run', 'test:text-explode']],
  ['npm', ['run', 'test:url-query-editor']],
  ['npm', ['run', 'test:url-scheme-registry']],
  ['npm', ['run', 'test:ai-cancellation-behavior']],
  ['npm', ['run', 'test:ai-permission-behavior']],
  ['npm', ['run', 'test:clipboard-history-paged']],
  ['npm', ['run', 'test:ime-input-handlers']],
  ['npm', ['run', 'test:launcher-surface-background-idle']],
  ['npm', ['run', 'test:cross-window-persist']],
  ['npm', ['run', 'test:ai-text-stream']],
]

// Isolated / sequential post-steps:
// - test:tauri-debug-runner compiles and signals child processes under repo temp/
// - build + test:startup-source-graph must run sequentially after tests
const postCommands = [
  ['npm', ['run', 'test:tauri-debug-runner']],
  ['npm', ['run', 'build']],
  ['npm', ['run', 'test:startup-source-graph']],
]

const EXEMPT_PACKAGE_SCRIPTS = new Set([
  // Self-reference
  'test:quality-gate',
  // Composite convenience alias whose sub-tests all run in parallelTests
  'test:clipboard-history',
  // Rust Cargo test target executed in the dedicated Rust CI / Cargo test job
  'test:tauri-plugin-dir-commands',
])

function verifyPackageJsonScriptAlignment() {
  const registeredScripts = new Set()
  for (const [cmd, args] of [...preCommands, ...parallelTests, ...postCommands]) {
    if (cmd === 'npm' && args[0] === 'run' && args[1]) {
      registeredScripts.add(args[1])
    }
  }

  const alignmentErrors = []
  for (const scriptName of registeredScripts) {
    if (!(scriptName in packageScripts)) {
      alignmentErrors.push(`quality-gate references missing package.json script: "${scriptName}"`)
    }
  }

  for (const scriptName of Object.keys(packageScripts)) {
    if (!scriptName.startsWith('test:') && !scriptName.startsWith('check:')) continue
    if (EXEMPT_PACKAGE_SCRIPTS.has(scriptName)) continue
    if (!registeredScripts.has(scriptName)) {
      alignmentErrors.push(`package.json script "${scriptName}" is missing from scripts/quality-gate.mjs`)
    }
  }

  if (alignmentErrors.length > 0) {
    console.error('✗ Quality gate script alignment check failed:')
    for (const err of alignmentErrors) console.error(`  - ${err}`)
    process.exit(1)
  }
}

verifyPackageJsonScriptAlignment()

const SHELL_META_RE = /[&|;$<>`'"*?()]/

function resolveCommand(command, args) {
  // Fast path: bypass npm CLI cold-start overhead (~200ms × 190 tests) for simple
  // single-command `node ...` scripts in package.json.
  if (command === 'npm' && args[0] === 'run' && args.length === 2) {
    const script = packageScripts[args[1]]
    if (typeof script === 'string' && script.startsWith('node ') && !SHELL_META_RE.test(script)) {
      const tokens = script.trim().split(/\s+/)
      return { command: process.execPath, args: tokens.slice(1) }
    }
  }
  if (command === 'npm' && process.env.npm_execpath) {
    return { command: process.execPath, args: [process.env.npm_execpath, ...args] }
  }
  return { command, args }
}

const failedSteps = []
const startedAt = Date.now()

function runSequential(command, args) {
  const label = [command, ...args].join(' ')
  console.log(`\n▶ ${label}`)
  const stepStart = Date.now()
  const resolved = resolveCommand(command, args)
  const result = spawnSync(resolved.command, resolved.args, {
    stdio: 'inherit',
    env: process.env,
    cwd: root,
  })
  const elapsed = Date.now() - stepStart
  if (result.status !== 0) {
    console.error(`✗ failed: ${label} (exit ${result.status ?? result.signal ?? 'error'}, ${elapsed}ms)`)
    failedSteps.push(label)
  } else {
    console.log(`✓ ${label} (${elapsed}ms)`)
  }
}

function runBuffered(command, args) {
  const label = [command, ...args].join(' ')
  const stepStart = Date.now()
  const resolved = resolveCommand(command, args)

  return new Promise((resolvePromise) => {
    const chunks = []
    const child = spawn(resolved.command, resolved.args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
      cwd: root,
    })

    child.stdout?.on('data', (chunk) => chunks.push(chunk))
    child.stderr?.on('data', (chunk) => chunks.push(chunk))

    let settled = false
    const finish = (ok, reason) => {
      if (settled) return
      settled = true
      const elapsed = Date.now() - stepStart
      const output = Buffer.concat(chunks).toString('utf8').trim()
      resolvePromise({ label, ok, reason, elapsed, output })
    }

    child.on('error', (error) => {
      chunks.push(Buffer.from(`${error.stack ?? error.message}\n`))
      finish(false, 'error')
    })

    child.on('close', (code, signal) => {
      if (code === 0) {
        finish(true, '0')
      } else {
        finish(false, code !== null ? String(code) : (signal ?? 'signal'))
      }
    })
  })
}

async function runParallelPool(steps, concurrency) {
  console.log(`\n▶ running ${steps.length} test(s) concurrently (concurrency=${concurrency})`)
  let cursor = 0
  let completed = 0

  async function worker() {
    while (cursor < steps.length) {
      const index = cursor++
      const [command, args] = steps[index]
      const res = await runBuffered(command, args)
      completed++
      if (res.ok) {
        console.log(`✓ [${completed}/${steps.length}] ${res.label} (${res.elapsed}ms)`)
      } else {
        console.error(`\n✗ [${completed}/${steps.length}] failed: ${res.label} (exit ${res.reason}, ${res.elapsed}ms)`)
        if (res.output) {
          console.error(res.output)
        }
        failedSteps.push(res.label)
      }
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, steps.length) }, () => worker())
  await Promise.all(workers)
}

for (const [command, args] of preCommands) {
  runSequential(command, args)
}

const cpuCount = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length
const defaultConcurrency = Math.max(2, Math.min(8, cpuCount))
const requestedConcurrency = Number.parseInt(process.env.QUALITY_GATE_CONCURRENCY ?? '', 10)
const concurrency = Number.isFinite(requestedConcurrency) && requestedConcurrency > 0
  ? requestedConcurrency
  : defaultConcurrency

await runParallelPool(parallelTests, concurrency)

for (const [command, args] of postCommands) {
  runSequential(command, args)
}

const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1)
if (failedSteps.length > 0) {
  console.error(`\n✗ Quality gate failed (${failedSteps.length} step(s), ${totalSec}s):`)
  for (const step of failedSteps) {
    console.error(`  - ${step}`)
  }
  process.exit(1)
}

console.log(`\n✓ Quality gate passed (${preCommands.length + parallelTests.length + postCommands.length} checks, ${totalSec}s).`)
