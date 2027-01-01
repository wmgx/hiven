#!/usr/bin/env node
/**
 * Tauri Image handles (clipboard-manager readImage, @tauri-apps/api/image) live in the
 * webview ResourceTable until close(). Clipboard image polling runs every few seconds,
 * so any handle it opens and forgets pins a full RGBA buffer in the native process
 * (2026-09-15: 18.4G footprint after ~48h with an image left on the pasteboard).
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { resolveVmSharedModule } from './helpers/vm-runtime-modules.mjs'

const src = readFileSync('src/workspace/pluginClipboard.ts', 'utf8')

function loadPluginClipboard({ readImageImpl, fromBytesImpl, writeImageImpl, writeTextImpl }) {
  const out = ts.transpileModule(src, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      esModuleInterop: true,
    },
  }).outputText
  const moduleExports = {}
  const intervals = []
  const sandbox = {
    exports: moduleExports,
    module: { exports: moduleExports },
    console,
    navigator: { clipboard: { writeText: writeTextImpl } },
    setInterval: (fn) => intervals.push(fn),
    clearInterval: () => undefined,
  }
  sandbox.globalThis = sandbox
  sandbox.require = (specifier) => {
    switch (specifier) {
      case '@tauri-apps/api/image':
        return { Image: { fromBytes: fromBytesImpl } }
      case '@tauri-apps/api/core':
        return { invoke: async () => null }
      case './pluginPermissions':
        return { requirePluginPermissions: () => undefined }
      case './nativeImageHandle':
        return loadHandleHelper()
      case './pluginClipboardImageRead':
        return { createPluginClipboardImageReader: () => undefined, createPluginClipboardReadGuard: () => undefined }
      case './nativeClipboard':
        return { isTauriClipboardRuntime: () => true, readNativeClipboardChangeCount: async () => null, readNativeClipboardText: async () => '', readImage: readImageImpl, writeImage: writeImageImpl, writeText: writeTextImpl ?? (async () => undefined) }
      default: {
        const shared = resolveVmSharedModule(specifier, sandbox)
        if (shared) return shared
        throw new Error(`unexpected require: ${specifier}`)
      }
    }
  }
  vm.runInNewContext(out, sandbox, { filename: 'pluginClipboard.ts' })
  return { api: sandbox.module.exports, intervals }
}

function loadHandleHelper() {
  const out = ts.transpileModule(readFileSync('src/workspace/nativeImageHandle.ts', 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
  }).outputText
  const exports = {}
  vm.runInNewContext(out, { exports }, { filename: 'nativeImageHandle.ts' })
  return exports
}

function fakeImage(log, { failRgba } = {}) {
  return {
    rgba: async () => {
      if (failRgba) throw new Error('rgba failed')
      return new Uint8Array([1, 2, 3, 4])
    },
    size: async () => ({ width: 1, height: 1 }),
    close: async () => {
      log.push('close')
    },
  }
}

const unusedStorage = {
  blob: {
    put: async () => {
      throw new Error('unchanged image must not be stored')
    },
  },
}

{
  const log = []
  const { api, intervals } = loadPluginClipboard({
    readImageImpl: async () => {
      log.push('read')
      return fakeImage(log)
    },
  })
  const clipboard = api.createPluginClipboard('builtin.test', undefined, unusedStorage)
  const stop = await clipboard.watch({ images: true, text: false, imagePollIntervalMs: 0 }, () => undefined)
  assert.deepEqual(log, ['read', 'close'], 'watch init must close the clipboard image handle')

  await intervals[0]()
  await intervals[0]()
  assert.deepEqual(
    log,
    ['read', 'close', 'read', 'close', 'read', 'close'],
    'every poll of an unchanged pasteboard image must close its handle',
  )
  stop()
}

{
  const log = []
  const { api } = loadPluginClipboard({
    readImageImpl: async () => {
      log.push('read')
      return fakeImage(log, { failRgba: true })
    },
  })
  const clipboard = api.createPluginClipboard('builtin.test', undefined, unusedStorage)
  const stop = await clipboard.watch({ images: true, text: false }, () => undefined)
  assert.deepEqual(log, ['read', 'close'], 'a failed rgba/size read must still close the handle')
  stop()
}

{
  const log = []
  const { api } = loadPluginClipboard({
    readImageImpl: async () => {
      throw new Error('unused')
    },
    fromBytesImpl: async () => {
      log.push('fromBytes')
      return fakeImage(log)
    },
    writeImageImpl: async () => {
      log.push('write')
    },
  })
  await api.writeClipboardImageBytes(new Uint8Array([137, 80, 78, 71]))
  assert.deepEqual(log, ['fromBytes', 'write', 'close'], 'image write must close the handle it created')
}

{
  const { api } = loadPluginClipboard({ writeTextImpl: async () => { throw new Error('clipboard unavailable') } })
  await assert.rejects(api.writeClipboardText('failed output'), /clipboard unavailable/, 'failed copy must not be reported as successful completion')
}

console.log('plugin clipboard image resource contract passed')

// Cancel during image creation/write: release an acquired handle, and never
// fall through to another clipboard implementation after ownership is lost.
for (const stage of ['create-resolves', 'create-rejects', 'write-rejects']) {
  const log = []
  let resolve, reject
  const delayed = new Promise((done, fail) => { resolve = done; reject = fail })
  const controller = new AbortController()
  const { api } = loadPluginClipboard({
    fromBytesImpl: async () => stage === 'write-rejects' ? fakeImage(log) : delayed,
    writeImageImpl: async () => { log.push('write'); return delayed },
  })
  const result = api.writeClipboardImageBytes(new Uint8Array([1, 2]), controller.signal)
  for (let i = 0; i < 12; i++) await Promise.resolve()
  controller.abort()
  if (stage === 'create-resolves') resolve(fakeImage(log))
  else reject(new Error('late native failure'))
  await result
  assert.deepEqual(log, stage === 'create-resolves' ? ['close'] : stage === 'create-rejects' ? [] : ['write', 'close'])
}
console.log('Clipboard cancellation passed: delayed decode/write cannot start a fallback and acquired native handles close')

{
  let resolveRead
  let decoded = false
  const { api } = loadPluginClipboard({ fromBytesImpl: async () => { decoded = true; return { close: async () => {} } }, writeImageImpl: async () => assert.fail('cancelled image must not be written') })
  const clipboard = api.createPluginClipboard('encode-decode', undefined, { blob: { get: () => new Promise(resolve => { resolveRead = resolve }) } })
  const controller = new AbortController()
  const result = clipboard.writeImage('synthetic', { signal: controller.signal })
  controller.abort()
  resolveRead(new Uint8Array([1]))
  await assert.rejects(result, error => error.name === 'AbortError')
  assert.equal(decoded, false)
}
console.log('Public image copy cancellation during blob read passed')

{
  const controller = new AbortController()
  const { api } = loadPluginClipboard({ writeTextImpl: async (_text, signal) => { controller.abort(); assert.equal(signal.aborted, true); throw Error('cancelled before native dispatch') } })
  const clipboard = api.createPluginClipboard('line-tools')
  // A cancelled native attempt must not start a browser fallback write.
  await clipboard.writeText('synthetic list', { signal: controller.signal })
  const { api: preCancelled } = loadPluginClipboard({ writeTextImpl: async () => assert.fail('pre-cancelled write') })
  await preCancelled.createPluginClipboard('line-tools').writeText('synthetic', { signal: controller.signal })
}
console.log('Public text copy signal and cancelled fallback checks passed')

// Shared clipboard change ticker + adaptive idle backoff + age tracker unification.
{
  function loadSnapshotModule() {
    const contentOut = ts.transpileModule(readFileSync('src/kits/content/detectContent.ts', 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    }).outputText
    const contentExports = {}
    vm.runInNewContext(contentOut, { exports: contentExports, module: { exports: contentExports } })

    const snapshotOut = ts.transpileModule(readFileSync('src/launcher/clipboard/clipboardSnapshot.ts', 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023 },
    }).outputText
    const snapshotExports = {}
    const memoryStorage = new Map()
    vm.runInNewContext(snapshotOut, {
      exports: snapshotExports,
      module: { exports: snapshotExports },
      Date,
      setTimeout,
      clearTimeout,
      localStorage: {
        getItem: (k) => (memoryStorage.has(k) ? memoryStorage.get(k) : null),
        setItem: (k, v) => memoryStorage.set(k, String(v)),
        removeItem: (k) => memoryStorage.delete(k),
      },
      require: (specifier) => {
        if (specifier === '../../kits/content/index') return contentExports
        throw new Error(`unexpected snapshot require: ${specifier}`)
      },
    })
    return snapshotExports
  }

  const { api } = loadPluginClipboard({})
  const snapshot = loadSnapshotModule()

  // Pure adaptive backoff boundaries
  assert.equal(api.computeClipboardPollIntervalMs({ baseIntervalMs: 250, idleMs: 0, foreground: false }), 250)
  assert.equal(api.computeClipboardPollIntervalMs({ baseIntervalMs: 250, idleMs: 14_999, foreground: false }), 250)
  assert.equal(api.computeClipboardPollIntervalMs({ baseIntervalMs: 250, idleMs: 15_000, foreground: false }), 1000)
  assert.equal(api.computeClipboardPollIntervalMs({ baseIntervalMs: 250, idleMs: 59_999, foreground: false }), 1000)
  assert.equal(api.computeClipboardPollIntervalMs({ baseIntervalMs: 250, idleMs: 60_000, foreground: false }), 1500)
  assert.equal(api.computeClipboardPollIntervalMs({ baseIntervalMs: 250, idleMs: 300_000, foreground: true }), 250)
  assert.equal(api.computeClipboardPollIntervalMs({ baseIntervalMs: 2000, idleMs: 120_000, foreground: false }), 2000)

  // Deterministic fake clock + timer driver for shared ticker + age tracker
  let now = 1_000_000
  let nextTimerId = 0
  const timers = new Map()
  const fakeSetTimeout = (fn, delay) => {
    const id = ++nextTimerId
    timers.set(id, { fn, delay, at: now + delay })
    return id
  }
  const fakeClearTimeout = (id) => { timers.delete(id) }
  const flushMicrotasks = async () => { for (let i = 0; i < 8; i++) await Promise.resolve() }
  const nextTimer = () => [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]
  const fireNextTimer = async () => {
    const entry = nextTimer()
    assert.ok(entry, 'expected a scheduled timeout')
    const [id, timer] = entry
    timers.delete(id)
    now = Math.max(now, timer.at)
    timer.fn()
    await flushMicrotasks()
    return timer
  }

  let nativeChangeCount = 10
  let changeCountReads = 0
  let clipboardText = 'baseline-text'
  let ageTrackerReads = 0
  const watcherTicks = []
  const observedChanges = []

  const ticker = api.createClipboardChangeTicker({
    readChangeCount: async () => {
      changeCountReads += 1
      return nativeChangeCount
    },
    now: () => now,
    setTimeoutFn: fakeSetTimeout,
    clearTimeoutFn: fakeClearTimeout,
  })

  const unsubObserved = snapshot.subscribeClipboardChange((text) => observedChanges.push(text))
  const stopAgeTracker = snapshot.startClipboardAgeTracker(
    async () => {
      ageTrackerReads += 1
      return clipboardText
    },
    {
      intervalMs: 1000,
      subscribeTicker: (opts) => ticker.subscribe(opts),
    },
  )

  assert.equal(timers.size, 1, 'age tracker arms one shared timer')
  assert.equal(nextTimer()[1].delay, 0, 'age tracker seeds baseline immediately via shared ticker')
  await fireNextTimer()
  assert.equal(changeCountReads, 1)
  assert.equal(ageTrackerReads, 1, 'initial tick seeds age tracker baseline once')
  assert.equal(nextTimer()[1].delay, 1000, 'only age tracker subscribed -> 1000ms cadence')

  // Add second subscriber (like clipboard-history at 250ms): shares the SAME single timer!
  const stopWatcher = ticker.subscribe({
    pollIntervalMs: 250,
    onTick: (tick) => { watcherTicks.push(tick) },
  })
  assert.equal(timers.size, 1, 'multiple subscribers still share a single underlying timer')
  assert.equal(nextTimer()[1].delay, 250, 'adding a faster subscriber tightens the shared timer immediately')

  // Idle tick within 15s active window: 1 shared changeCount IPC, 0 redundant ageTracker reads!
  await fireNextTimer()
  assert.equal(changeCountReads, 2, 'single shared changeCount read per tick')
  assert.equal(ageTrackerReads, 1, 'age tracker skips readClipboard when changeCount is unchanged')
  assert.equal(watcherTicks.length, 1)
  assert.equal(watcherTicks[0].changed, false)
  assert.equal(nextTimer()[1].delay, 250, 'stays at 250ms inside 15s active window')

  // Advance past 15s idle while hidden -> backs off to 1000ms
  now += 15_000
  await fireNextTimer()
  assert.equal(changeCountReads, 3)
  assert.equal(ageTrackerReads, 1)
  assert.equal(nextTimer()[1].delay, 1000, 'idle >= 15s while hidden backs off to 1000ms')

  // Advance past 60s idle while hidden -> backs off to 1500ms
  now += 50_000
  await fireNextTimer()
  assert.equal(changeCountReads, 4)
  assert.equal(ageTrackerReads, 1)
  assert.equal(nextTimer()[1].delay, 1500, 'idle >= 60s while hidden backs off to 1500ms')

  // External copy updates changeCount -> both subscribers react and cadence resets to 250ms!
  nativeChangeCount = 11
  clipboardText = 'copied-from-safari'
  await fireNextTimer()
  assert.equal(changeCountReads, 5)
  assert.equal(ageTrackerReads, 2, 'age tracker reads text once when changeCount moves')
  assert.equal(observedChanges.at(-1), 'copied-from-safari')
  assert.equal(watcherTicks.at(-1).changed, true)
  assert.equal(nextTimer()[1].delay, 250, 'changeCount movement resets cadence back to active 250ms')

  // Back off to 1500ms again, then open Launcher (setForeground(true)) -> instant 0ms wakeup!
  now += 65_000
  await fireNextTimer()
  assert.equal(nextTimer()[1].delay, 1500)

  ticker.setForeground(true)
  assert.equal(timers.size, 1)
  assert.equal(nextTimer()[1].delay, 0, 'opening launcher cancels idle sleep and ticks immediately')
  await fireNextTimer()
  assert.equal(nextTimer()[1].delay, 250, 'foreground launcher holds active 250ms cadence')

  // Even after 120s while foreground, stays at 250ms
  now += 120_000
  await fireNextTimer()
  assert.equal(nextTimer()[1].delay, 250, 'foreground launcher never backs off while open')

  // Close launcher -> backs off immediately on next idle tick, then notifyActivity wakes it!
  ticker.setForeground(false)
  await fireNextTimer()
  assert.equal(nextTimer()[1].delay, 1500, 'closing idle launcher re-enters backoff')

  ticker.notifyActivity({ immediate: true })
  assert.equal(nextTimer()[1].delay, 0, 'external/host write activity wakes ticker immediately')
  await fireNextTimer()
  assert.equal(nextTimer()[1].delay, 250, 'activity wakeup restores active 250ms cadence')

  // Unsubscribe all -> zero leaked timers
  stopWatcher()
  assert.equal(timers.size, 1, 'remaining subscriber keeps ticker alive')
  stopAgeTracker()
  unsubObserved()
  assert.equal(timers.size, 0, 'unsubscribing last subscriber clears every timer')
  assert.equal(ticker.getSubscriberCount(), 0)

  // Native push mode: once attached with a numeric changeCount, zero periodic JS timers run while idle.
  let pushHandler = null
  let unlistenCalls = 0
  const foregroundUpdates = []
  let pushReads = 0
  let pushCount = 20
  const pushTicks = []

  const pushTicker = api.createClipboardChangeTicker({
    readChangeCount: async () => {
      pushReads += 1
      return pushCount
    },
    subscribeNativeChange: async (onChange) => {
      pushHandler = onChange
      return () => {
        unlistenCalls += 1
        pushHandler = null
      }
    },
    setNativeForeground: (active) => {
      foregroundUpdates.push(active)
    },
    now: () => now,
    setTimeoutFn: fakeSetTimeout,
    clearTimeoutFn: fakeClearTimeout,
  })

  const stopPush = pushTicker.subscribe({
    pollIntervalMs: 250,
    immediate: true,
    onTick: (tick) => { pushTicks.push(tick) },
  })
  await flushMicrotasks()
  assert.equal(typeof pushHandler, 'function', 'native push listener attaches on first subscriber')
  await fireNextTimer()
  assert.equal(pushReads, 1, 'initial seed tick runs once')
  assert.equal(pushTicker.isNativePushActive(), true)
  assert.equal(timers.size, 0, 'native push mode leaves zero periodic JS timers armed while idle')

  // Native event dispatches directly without invoking readChangeCount IPC again.
  pushCount = 21
  pushHandler(21)
  await flushMicrotasks()
  assert.equal(pushReads, 1, 'pushed native change does not re-read changeCount via IPC')
  assert.equal(pushTicks.at(-1).changeCount, 21)
  assert.equal(pushTicks.at(-1).changed, true)
  assert.equal(timers.size, 0, 'still zero periodic JS timers after native event')

  // Foreground notification forwards to native and triggers one-shot refresh without re-arming polling.
  pushTicker.setForeground(true)
  assert.equal(foregroundUpdates.at(-1), true)
  assert.equal(timers.size, 1, 'foreground wakeup schedules one-shot refresh')
  await fireNextTimer()
  assert.equal(pushReads, 2)
  assert.equal(timers.size, 0, 'one-shot refresh does not re-arm periodic polling in native push mode')

  stopPush()
  assert.equal(unlistenCalls, 1, 'unsubscribing last subscriber detaches native push listener')
  assert.equal(pushTicker.isNativePushActive(), false)

  console.log('Shared clipboard change ticker, native push mode, adaptive idle backoff, and unified age tracker checks passed')
}
