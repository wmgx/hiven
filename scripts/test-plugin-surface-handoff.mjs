import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
const source = readFileSync('src/workspace/pluginSurfaceWindows.ts', 'utf8')
const code = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText
function host(invoke) {
  const exports = {}
  vm.runInNewContext(code, { exports, setTimeout, Date, require(path) {
    if (path === '@tauri-apps/api/core') return { invoke }
    if (path === './pluginRegistry') return { pluginRegistry: { getPluginDefinition: () => null } }
    if (path === '../surfaces/registry') return { upsertSurfaceInstance() {} }
    if (path === './launcherBlurGuard') return { suppressStandaloneLauncherBlur() {} }
    if (path === '../utils/runtimeEnv') return { isNativeDesktopRuntime: () => true }
    throw Error(path)
  } })
  return exports.requestOpenPluginSurfaceWindow
}
const target = { source: 'builtin', pluginId: 'text-diff', surfaceId: 'main', initialText: '' }
let calls = [], status = 'pending', closed = false
const open = host(async (command, args) => {
  calls.push([command, args])
  if (command.endsWith('_begin')) return { id: 'generation-1' }
  if (command.endsWith('_status')) return status
  if (command.endsWith('_cancel')) return 'rejected'
})
const delivery = open(target).then(() => { closed = true })
await new Promise(r => setTimeout(r, 20))
assert.equal(closed, false, 'showing a window must not acknowledge receipt')
assert.equal(calls[0][1].initialText, '', 'empty text must also be transferred')
status = 'accepted'
await delivery
assert.equal(closed, true)
assert.ok(calls.filter(([c]) => c.endsWith('_status')).every(([,a]) => a.id === 'generation-1'))
status = 'rejected'
await assert.rejects(open(target))
assert.equal(calls.at(-1)[0], 'plugin_surface_handoff_cancel')
calls = []
await assert.rejects(open(target, { signal: AbortSignal.abort() }))
await assert.rejects(open(target, { isCurrent: () => false }))
assert.equal(calls.length, 0, 'expired owners must not begin or show a window')
let current = true
const stale = host(async command => {
  calls.push([command])
  if (command.endsWith('_begin')) { current = false; return { id: 'late' } }
  return 'rejected'
})
await assert.rejects(stale(target, { isCurrent: () => current }))
assert.deepEqual(calls.map(([c]) => c), ['plugin_surface_handoff_begin', 'plugin_surface_handoff_cancel'])
let cancel = new AbortController()
const interrupted = host(async command => {
  if (command.endsWith('_begin')) return { id: 'cancel' }
  if (command === 'show_plugin_surface_window') cancel.abort()
  return command.endsWith('_cancel') ? 'rejected' : 'pending'
})
await assert.rejects(interrupted(target, { signal: cancel.signal }))
console.log('plugin surface handoff receipt and interruption checks passed')
const recovered = host(async command => {
  if (command.endsWith('_begin')) return { id: 'accepted-but-reply-lost' }
  if (command.endsWith('_status')) throw Error('receipt transport interrupted')
  if (command.endsWith('_cancel')) return 'accepted'
})
await recovered(target)

// Event-driven handoff monitor in PluginSurfaceWindow: zero 150ms polling in Tauri,
// push-driven checks on matching/missing label, focus/visibility checks, and degraded fallback.
{
  const windowSource = readFileSync('src/components/PluginSurfaceWindow.tsx', 'utf8')
  const windowCode = ts.transpileModule(windowSource, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      jsx: ts.JsxEmit.ReactJSX,
    },
  }).outputText
  const windowExports = {}
  vm.runInNewContext(windowCode, {
    exports: windowExports,
    module: { exports: windowExports },
    require: () => ({}),
  }, { filename: 'PluginSurfaceWindow.tsx' })

  const {
    attachPluginSurfaceHandoffMonitor,
    DEGRADED_HANDOFF_FALLBACK_POLL_MS,
    PLUGIN_SURFACE_HANDOFF_UPDATED_EVENT,
  } = windowExports

  assert.equal(PLUGIN_SURFACE_HANDOFF_UPDATED_EVENT, 'plugin-surface:handoff-updated')
  assert.ok(DEGRADED_HANDOFF_FALLBACK_POLL_MS >= 1000, 'degraded fallback polling must be >= 1000ms')

  function createDomEnv({ hidden = false, focused = true } = {}) {
    const winListeners = new Map()
    const docListeners = new Map()
    const intervals = new Map()
    let nextIntervalId = 0
    const win = {
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, new Set())
        winListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        winListeners.get(type)?.delete(fn)
      },
      setInterval(fn, delay) {
        const id = ++nextIntervalId
        intervals.set(id, { fn, delay })
        return id
      },
      clearInterval(id) {
        intervals.delete(id)
      },
    }
    const doc = {
      hidden,
      hasFocus: () => focused,
      addEventListener(type, fn) {
        if (!docListeners.has(type)) docListeners.set(type, new Set())
        docListeners.get(type).add(fn)
      },
      removeEventListener(type, fn) {
        docListeners.get(type)?.delete(fn)
      },
    }
    return {
      win,
      doc,
      intervals,
      winListeners,
      docListeners,
      emitWin(type) { for (const fn of [...(winListeners.get(type) ?? [])]) fn() },
      emitVisibility(nextHidden) {
        doc.hidden = nextHidden
        for (const fn of [...(docListeners.get('visibilitychange') ?? [])]) fn()
      },
    }
  }

  // 1) Native Tauri runtime: event-driven with ZERO setInterval timers.
  {
    const dom = createDomEnv({ hidden: false, focused: true })
    let alive = true
    let checks = 0
    let handoffHandler = null
    let focusHandler = null
    let handoffUnlistened = 0
    let focusUnlistened = 0

    const detach = attachPluginSurfaceHandoffMonitor({
      expectedWindowLabel: 'plugin-surface:builtin:text-diff:main',
      isTauri: true,
      isWebNativeBridge: false,
      onCheck: () => { checks += 1 },
      isAlive: () => alive,
      win: dom.win,
      doc: dom.doc,
      listenHandoffUpdated: async (handler) => {
        handoffHandler = handler
        return () => { handoffUnlistened += 1 }
      },
      listenWindowFocusChanged: async (handler) => {
        focusHandler = handler
        return () => { focusUnlistened += 1 }
      },
    })

    assert.equal(checks, 1, 'initial mount must trigger one peek check')
    assert.equal(dom.intervals.size, 0, 'native Tauri handoff monitor must not create polling intervals')

    await Promise.resolve()
    await Promise.resolve()
    assert.equal(checks, 2, 'subscribing to handoff-updated performs one catch-up check')
    assert.equal(dom.intervals.size, 0, 'native Tauri stays timer-free after subscription')

    handoffHandler({ payload: { windowLabel: 'plugin-surface:builtin:other:main', id: '1', status: 'pending' } })
    assert.equal(checks, 2, 'events for other plugin surface windows must be ignored')

    handoffHandler({ payload: { windowLabel: 'plugin-surface:builtin:text-diff:main', id: '2', status: 'pending' } })
    assert.equal(checks, 3, 'matching windowLabel event triggers immediate peek')

    handoffHandler({ payload: { id: '3', status: 'rejected' } })
    assert.equal(checks, 4, 'missing windowLabel falls back to triggering peek')

    dom.emitWin('focus')
    assert.equal(checks, 5, 'window focus triggers peek')
    dom.emitWin('blur')
    assert.equal(checks, 5, 'window blur does not trigger peek')

    dom.emitVisibility(true)
    assert.equal(checks, 5, 'becoming hidden does not trigger peek')
    dom.emitVisibility(false)
    assert.equal(checks, 6, 'becoming visible triggers peek')

    focusHandler(false)
    assert.equal(checks, 6, 'native blur does not trigger peek')
    focusHandler(true)
    assert.equal(checks, 7, 'native focus regain triggers peek')

    alive = false
    detach()
    assert.equal(handoffUnlistened, 1, 'unmount unregisters handoff-updated listener')
    assert.equal(focusUnlistened, 1, 'unmount unregisters native focus listener')
    assert.equal(dom.winListeners.get('focus')?.size ?? 0, 0)
    assert.equal(dom.docListeners.get('visibilitychange')?.size ?? 0, 0)
    handoffHandler({ payload: { windowLabel: 'plugin-surface:builtin:text-diff:main' } })
    assert.equal(checks, 7, 'late events after cleanup must not trigger peek')
  }

  // 2) Web Validation bridge degraded fallback: >= 1000ms timer only when visible & focused.
  {
    const dom = createDomEnv({ hidden: false, focused: true })
    let checks = 0
    let listenCalls = 0
    const detach = attachPluginSurfaceHandoffMonitor({
      expectedWindowLabel: 'plugin-surface:builtin:text-diff:main',
      isTauri: true,
      isWebNativeBridge: true,
      onCheck: () => { checks += 1 },
      isAlive: () => true,
      win: dom.win,
      doc: dom.doc,
      listenHandoffUpdated: async () => { listenCalls += 1; return () => {} },
      listenWindowFocusChanged: async () => () => {},
    })

    assert.equal(listenCalls, 0, 'web native bridge does not rely on native window-targeted event push')
    assert.equal(dom.intervals.size, 1, 'degraded mode arms one low-frequency fallback interval while visible+focused')
    const [intervalEntry] = [...dom.intervals.values()]
    assert.ok(intervalEntry.delay >= 1000, 'fallback interval must be >= 1000ms')
    intervalEntry.fn()
    assert.equal(checks, 2)

    dom.emitWin('blur')
    assert.equal(dom.intervals.size, 0, 'blur stops fallback polling')
    dom.emitWin('focus')
    assert.equal(dom.intervals.size, 1, 'focus resumes fallback polling')
    dom.emitVisibility(true)
    assert.equal(dom.intervals.size, 0, 'hidden document stops fallback polling')
    dom.emitVisibility(false)
    assert.equal(dom.intervals.size, 1, 'visible focused document resumes fallback polling')

    detach()
    assert.equal(dom.intervals.size, 0, 'cleanup clears fallback polling interval')
  }

  // 3) Native Tauri event listen failure degrades cleanly to >= 1000ms fallback.
  {
    const dom = createDomEnv({ hidden: false, focused: true })
    const detach = attachPluginSurfaceHandoffMonitor({
      expectedWindowLabel: 'plugin-surface:builtin:text-diff:main',
      isTauri: true,
      isWebNativeBridge: false,
      onCheck: () => {},
      isAlive: () => true,
      win: dom.win,
      doc: dom.doc,
      listenHandoffUpdated: async () => { throw new Error('event plugin unavailable') },
      listenWindowFocusChanged: async () => () => {},
    })

    assert.equal(dom.intervals.size, 0)
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(dom.intervals.size, 1, 'failed listen registration falls back to low-frequency polling')
    const [intervalEntry] = [...dom.intervals.values()]
    assert.ok(intervalEntry.delay >= 1000)
    detach()
    assert.equal(dom.intervals.size, 0)
  }

  console.log('plugin surface event-driven handoff monitor checks passed')
}
