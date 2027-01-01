import { getPluginHostSdk } from '@hiven/plugin'
import { createClipboardCopyRound } from './clipboardCopyRound'
/**
 * Clipboard History Plugin — Background Lifecycle
 *
 * Starts clipboard watching when settings.enabled is true.
 * Handles text/image/files based on settings toggles.
 * Persists items to plugin storage via repository.
 * Returns a stop function for cleanup.
 */

import type {
  PluginBackgroundContribution,
  PluginBackgroundContext,
  PluginBackgroundStop,
  ClipboardChange,
  ClipboardWatchOptions,
} from '@hiven/plugin'
import type { ClipboardHistorySettings } from '../settings/model'
import { createClipboardHistoryRepository } from '../storage/clipboardHistoryRepository'
import { CLIPBOARD_IMAGE_OCR_VERSION, type AddItemInput, type ClipboardImageHistoryItem } from '../storage/clipboardHistoryTypes'

function buildWatchOptions(settings: ClipboardHistorySettings): ClipboardWatchOptions {
  return {
    text: settings.recordText || settings.automaticQueue,
    pollIntervalMs: 250,
    images: settings.recordImages,
    files: settings.recordFiles || settings.automaticQueue,
    maxTextBytes: settings.automaticQueue ? Math.max(settings.maxTextBytes, 1024 * 1024) : settings.maxTextBytes,
    maxImageBytes: settings.maxImageBytes,
  }
}

function buildAddItemInput(change: ClipboardChange): AddItemInput | null {
  switch (change.kind) {
    case 'text':
      if (!change.text.trim()) return null
      return {
        kind: 'text',
        text: change.text,
        byteSize: change.byteSize,
        hash: change.hash,
        sourceApp: change.sourceApp,
      }
    case 'image':
      return {
        kind: 'image',
        blobId: change.blobId,
        previewBlobId: change.previewBlobId,
        contentType: change.contentType,
        byteSize: change.byteSize,
        width: change.width,
        height: change.height,
        hash: change.hash,
        sourceApp: change.sourceApp,
      }
    case 'files':
      if (change.paths.length === 0) return null
      return {
        kind: 'files',
        paths: change.paths,
        fileNames: change.fileNames,
        byteSize: change.paths.join('\n').length,
        hash: change.hash,
        sourceApp: change.sourceApp,
      }
    default:
      return null
  }
}

export function createClipboardHistoryBackground(): PluginBackgroundContribution<ClipboardHistorySettings> {
  return {
    async start(ctx: PluginBackgroundContext<ClipboardHistorySettings>): Promise<PluginBackgroundStop | void> {
      const repository = createClipboardHistoryRepository(ctx.storage)
      const watchOptions = buildWatchOptions(ctx.settings)
      const containsSecret = (text: string) => getPluginHostSdk().kits.content.detectContent(text)
        .some((item) => item.kind === 'secret' || item.kind === 'secret-like' || item.kind === 'jwt')
      const imageAnalysis = ctx.imageAnalysis
      const pendingOcr = new Set<string>()
      let ocrQueue = Promise.resolve()
      const queueOcr = (item: ClipboardImageHistoryItem) => {
        if (!imageAnalysis || item.ocrVersion === CLIPBOARD_IMAGE_OCR_VERSION || pendingOcr.has(item.id)) return
        pendingOcr.add(item.id)
        const task = ocrQueue.then(async () => {
          if (ctx.signal.aborted) return
          const bytes = await ctx.storage.blob.get(item.blobId)
          if (!bytes || ctx.signal.aborted) return
          const result = await imageAnalysis.recognizeText(bytes)
          if (!ctx.signal.aborted) await repository.setImageOcrResult(item.id, containsSecret(result.text) ? '' : result.text, result.lines, CLIPBOARD_IMAGE_OCR_VERSION)
        })
        ocrQueue = task.catch(() => {}).finally(() => { pendingOcr.delete(item.id) })
      }

      const round = ctx.settings.enabled && ctx.settings.automaticQueue && ctx.pasteQueue
        ? createClipboardCopyRound(ctx.pasteQueue, Date.now, containsSecret) : null
      const stopQueue = round ? ctx.pasteQueue!.subscribe(round.status) : undefined
      const expiryTimer = round ? setInterval(round.expire, 1000) : undefined
      let unwatch: (() => void) | null = null
      const lifecycle = new AbortController()
      let cleaning = false
      const cleanup = async () => {
        if (cleaning || lifecycle.signal.aborted) return
        cleaning = true
        try {
          if (!await ctx.storage.kv.get<boolean>('trash-cleared-s8')) {
            await repository.emptyTrash({ signal: lifecycle.signal })
            await ctx.storage.kv.set('trash-cleared-s8', true)
          }
          // Bounded catch-up on startup/resume and once per minute, independent
          // of new clipboard changes or recording being enabled.
          for (let batch = 0; batch < 8 && !lifecycle.signal.aborted; batch++) {
            const pruned = await repository.pruneItems({ retentionMonths: ctx.settings.retentionMonths }, { signal: lifecycle.signal })
            await repository.purgeExpiredTrash({ signal: lifecycle.signal })
            if (!pruned.hasMore) break
          }
        } catch {
          if (!lifecycle.signal.aborted) ctx.showMessage(ctx.t('error.retentionCleanup'), 'error')
        } finally { cleaning = false }
      }
      void cleanup()
      const cleanupTimer = setInterval(() => { void cleanup() }, 60_000)
      const onResume = () => { void cleanup() }
      if (typeof window !== 'undefined') window.addEventListener('focus', onResume)

      try {
        if (ctx.settings.enabled) unwatch = await ctx.clipboard.watch(watchOptions, async (change: ClipboardChange) => {
          try {
            if (ctx.signal.aborted) return
            round?.change(change)
            // Filter based on settings and never persist secret-shaped / JWT text in plain history.
            if (change.kind === 'text' && (!ctx.settings.recordText || change.byteSize > ctx.settings.maxTextBytes || containsSecret(change.text))) return
            if (change.kind === 'image' && !ctx.settings.recordImages) return
            if (change.kind === 'files' && !ctx.settings.recordFiles) return

            const input = buildAddItemInput(change)
            if (!input) return

            const item = await repository.addItem(input)
            if (item.kind === 'image') queueOcr(item)

            void cleanup()
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            ctx.showMessage(ctx.t('error.background', { message }), 'error')
          }
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        ctx.showMessage(ctx.t('error.watcherStart', { message }), 'error')
      }

      // Return stop function for cleanup
      const stop: PluginBackgroundStop = () => {
        lifecycle.abort()
        clearInterval(expiryTimer)
        round?.stop()
        stopQueue?.()
        clearInterval(cleanupTimer)
        if (typeof window !== 'undefined') window.removeEventListener('focus', onResume)
        if (unwatch) {
          unwatch()
          unwatch = null
        }
      }

      return stop
    },
  }
}

export const clipboardHistoryBackground = createClipboardHistoryBackground()
