#!/usr/bin/env node
/**
 * Desktop clipboard reads must never call the web Clipboard API in Tauri.
 *
 * WKWebView shows a floating English "Paste" chip when JS calls
 * navigator.clipboard.readText() / .read() without a user gesture.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import ts from 'typescript'
import { resolveVmSharedModule } from './helpers/vm-runtime-modules.mjs'

const nativeSrc = readFileSync('src/workspace/nativeClipboard.ts', 'utf8')

function loadNativeClipboard({ tauri, readTextImpl, navigatorReadText, invokeImpl } = {}) {
  const out = ts.transpileModule(nativeSrc, {
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2023,
      esModuleInterop: true,
    },
  }).outputText
  const moduleExports = {}
  const calls = []
  const sandbox = {
    exports: moduleExports,
    module: { exports: moduleExports },
    console,
    navigator: {
      clipboard: {
        readText: navigatorReadText ?? (async () => {
          calls.push(['navigator.readText'])
          return 'from-web'
        }),
      },
    },
  }
  if (tauri) sandbox.__TAURI_INTERNALS__ = {}
  sandbox.globalThis = sandbox
  sandbox.require = (specifier) => {
    if (specifier === '@tauri-apps/api/image') {
      return { Image: class { constructor(rid) { this.rid = rid } } }
    }
    if (specifier === '@tauri-apps/api/core') {
      return {
        invoke: async (command, args) => {
          if (invokeImpl) return invokeImpl(command, args)
          assert.equal(command, 'clipboard_read_public_text')
          if (readTextImpl) return readTextImpl()
          calls.push(['tauri.readText'])
          return 'from-native'
        },
      }
    }
    const shared = resolveVmSharedModule(specifier, sandbox)
    if (shared) return shared
    throw new Error(`unexpected require: ${specifier}`)
  }
  vm.runInNewContext(out, sandbox, { filename: 'nativeClipboard.ts' })
  return { api: sandbox.module.exports, calls }
}

{
  const { api, calls } = loadNativeClipboard({ tauri: true })
  const text = await api.readNativeClipboardText()
  assert.equal(text, 'from-native')
  assert.deepEqual(calls, [['tauri.readText']], 'Tauri must use the privacy-aware native reader')
}

{
  const { api, calls } = loadNativeClipboard({
    tauri: true,
    readTextImpl: async () => {
      calls.push(['tauri.readText.throw'])
      throw new Error('empty pasteboard')
    },
  })
  const text = await api.readNativeClipboardText()
  assert.equal(text, '', 'native throw must become empty string')
  assert.deepEqual(calls, [['tauri.readText.throw']], 'native throw must not fall back to navigator.clipboard.readText')
}

{
  const { api, calls } = loadNativeClipboard({ tauri: false })
  const text = await api.readNativeClipboardText()
  assert.equal(text, 'from-web')
  assert.deepEqual(calls, [['navigator.readText']], 'web runtime may use navigator.clipboard')
}

{
  const calls = []
  const { api } = loadNativeClipboard({ tauri: true, invokeImpl: async (command, args) => {
    calls.push([command, args])
    return 42
  } })
  await api.writeText('sample')
  const image = await api.readImage()
  assert.equal(image.rid, 42, 'native image resource must remain usable by the Tauri Image API')
  await api.writeImage(image)
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['clipboard_write_text', { text: 'sample' }],
    ['clipboard_read_image', null],
    ['clipboard_write_image', { image: 42 }],
  ], 'clipboard operations must use the host commands that serialize macOS access')
}

{
  // Fast native PNG path returns image or null (no image), and returns undefined on unavailable/error.
  const { api: withPng } = loadNativeClipboard({
    tauri: true,
    invokeImpl: async (command) => {
      assert.equal(command, 'clipboard_read_public_image_png')
      return { dataUrl: 'data:image/png;base64,AA==', width: 2070, height: 1280, hash: 'img:2070x1280:abc', changeCount: 7 }
    },
  })
  const png = await withPng.readNativePublicImagePng()
  assert.deepEqual(png, { dataUrl: 'data:image/png;base64,AA==', width: 2070, height: 1280, hash: 'img:2070x1280:abc', changeCount: 7 })

  const { api: noImg } = loadNativeClipboard({
    tauri: true,
    invokeImpl: async () => null,
  })
  assert.equal(await noImg.readNativePublicImagePng(), null, 'explicit native null means no public image')

  const { api: webApi } = loadNativeClipboard({ tauri: false })
  assert.equal(await webApi.readNativePublicImagePng(), undefined, 'web runtime falls back via undefined')
}

{
  // readLauncherClipboard caches by native changeCount, uses fast native PNG path without
  // touching legacy readImage(), invalidates on changeCount bump, and refuses to cache TOCTOU reads.
  const readerSrc = readFileSync('src/launcher/clipboard/readLauncherClipboard.ts', 'utf8')
  const readerOut = ts.transpileModule(readerSrc, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2023, esModuleInterop: true },
  }).outputText

  let changeCount = 10
  let text = ''
  let fastPngCalls = 0
  let legacyReadImageCalls = 0
  let textCalls = 0
  let fastPngResult = { dataUrl: 'data:image/png;base64,PNG', width: 2070, height: 1280, hash: 'img:2070x1280:1', changeCount: 10 }
  let bumpCountDuringTextRead = false

  const readerExports = {}
  const readerSandbox = { exports: readerExports, module: { exports: readerExports }, console }
  readerSandbox.globalThis = readerSandbox
  readerSandbox.require = (specifier) => {
    if (specifier === './clipboardSnapshot') {
      return {
        detectClipboardFilePath: () => null,
        detectClipboardType: (v) => (v ? 'text' : 'unknown'),
        hashClipboardText: (v) => `h:${v}`,
      }
    }
    if (specifier === '../../workspace/launcher/perf') {
      return { launcherPerfNow: () => 0, logLauncherPerf: () => {}, logLauncherPerfDuration: () => {} }
    }
    if (specifier === '../../workspace/nativeClipboard') {
      return {
        readNativeClipboardChangeCount: async () => changeCount,
        readNativeClipboardText: async () => {
          textCalls += 1
          if (bumpCountDuringTextRead) changeCount += 1
          return text
        },
        readNativePublicImagePng: async () => {
          fastPngCalls += 1
          return fastPngResult
        },
        readImage: async () => {
          legacyReadImageCalls += 1
          throw new Error('legacy readImage should not run on fast path')
        },
      }
    }
    if (specifier === '@tauri-apps/api/core') {
      return { invoke: async () => [] }
    }
    const shared = resolveVmSharedModule(specifier, readerSandbox)
    if (shared) return shared
    throw new Error(`unexpected require: ${specifier}`)
  }
  vm.runInNewContext(readerOut, readerSandbox, { filename: 'readLauncherClipboard.ts' })
  const { readLauncherClipboard, resetLauncherClipboardCache } = readerSandbox.module.exports

  // 1) First open with screenshot uses fast native PNG and caches by changeCount=10.
  const first = await readLauncherClipboard()
  assert.equal(first.detectedType, 'image')
  assert.equal(first.image.width, 2070)
  assert.equal(fastPngCalls, 1)
  assert.equal(legacyReadImageCalls, 0)
  assert.equal(textCalls, 1)

  // 2) Second open with same changeCount=10 hits cache (0 text reads, 0 image reads).
  const second = await readLauncherClipboard()
  assert.equal(second, first)
  assert.equal(fastPngCalls, 1, 'repeat open with unchanged pasteboard must hit cache')
  assert.equal(textCalls, 1, 'repeat open with unchanged pasteboard must skip text IPC')

  // 3) Clipboard change invalidates cache; explicit null skips legacy readImage().
  changeCount = 11
  fastPngResult = null
  const third = await readLauncherClipboard()
  assert.equal(third.detectedType, 'unknown')
  assert.equal(fastPngCalls, 2)
  assert.equal(legacyReadImageCalls, 0, 'explicit native null must skip legacy readImage()')

  // 4) Mid-read changeCount drift (TOCTOU) must not poison the cache.
  resetLauncherClipboardCache()
  changeCount = 20
  text = 'transient'
  bumpCountDuringTextRead = true
  const fourth = await readLauncherClipboard()
  assert.equal(fourth.text, 'transient')
  bumpCountDuringTextRead = false
  text = 'settled'
  // changeCount is now 21, and even if restored to 20, nothing was cached under 20.
  changeCount = 20
  const fifth = await readLauncherClipboard()
  assert.equal(fifth.text, 'settled', 'mid-read pasteboard drift must not populate stale cache entry')
}

console.log('native clipboard read contract passed')
