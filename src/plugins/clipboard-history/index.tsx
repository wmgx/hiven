/**
 * Clipboard History Plugin — Entry Point
 *
 * Only assembles contributions from local modules.
 * No complex JSX, CSS, or business logic here.
 */

import { definePlugin, type LauncherDynamicContext, type LauncherItemContribution, type PluginSurfaceProps } from '@hiven/plugin'
import { lazySurface } from '@hiven/plugin-ui'
import en from './locales/en.json'
import zh from './locales/zh.json'
import type { ClipboardHistorySettings } from './settings/model'
import { DEFAULT_CLIPBOARD_HISTORY_SETTINGS } from './settings/model'
import { clipboardHistoryBackground } from './background/clipboardHistoryBackground'
import { createClipboardHistoryRepository, indexToListItems } from './storage/clipboardHistoryRepository'
import { getCachedIndex } from './storage/clipboardHistoryCache'
import type { ClipboardTextHistoryItem } from './storage/clipboardHistoryTypes'

const renderClipboardHistorySurface = lazySurface<PluginSurfaceProps<ClipboardHistorySettings>>(async () => {
  const module = await import('./surfaces/ClipboardHistorySurface')
  return { default: module.ClipboardHistorySurface }
})

const MB = 1024 * 1024

const CLIPBOARD_HISTORY_SHELL = {
  size: 'large' as const,
  inlineHeight: 640,
  keepOpenOnPaste: false,
  resizable: false,
  // 默认 2 分钟销毁对高频剪贴板场景太短，冷启动会反复加载 webview。
  // 30 分钟内热开：原生 show() 复用已存活 webview，接近瞬时。
  destroyTimeout: 30 * 60 * 1000,
}

export default definePlugin<ClipboardHistorySettings>({
  settings: {
    title: 'Clipboard History',
    titleI18n: { zh: '剪贴板历史' },
    version: 3,
    defaultValue: DEFAULT_CLIPBOARD_HISTORY_SETTINGS,
    schema: {
      sections: [
        {
          id: 'recording',
          title: 'Recording',
          titleI18n: { zh: '记录设置' },
          fields: [
            {
              kind: 'switch',
              key: 'enabled',
              icon: 'Power',
              label: 'Enable clipboard history',
              labelI18n: { zh: '启用剪贴板历史' },
              requires: ['clipboard.watch', 'storage.private'],
            },
            {
              kind: 'switch',
              key: 'automaticQueue',
              icon: 'ListOrdered',
              label: en['settings.automaticQueue'],
              labelI18n: { zh: zh['settings.automaticQueue'] },
              requires: ['clipboard.watch', 'clipboard.write', 'accessibility.paste', 'globalShortcut.register'],
            },
            {
              kind: 'switch',
              key: 'recordText',
              icon: 'FileText',
              label: 'Record text',
              labelI18n: { zh: '记录文本' },
              requires: ['clipboard.read', 'clipboard.watch', 'storage.private'],
            },
            {
              kind: 'switch',
              key: 'recordImages',
              icon: 'Image',
              label: 'Record images',
              labelI18n: { zh: '记录图片' },
              requires: ['clipboard.image', 'clipboard.watch', 'storage.blob'],
            },
            {
              kind: 'switch',
              key: 'recordFiles',
              icon: 'Folder',
              label: 'Record file paths',
              labelI18n: { zh: '记录文件路径' },
              requires: ['clipboard.files', 'clipboard.watch'],
            },
            {
              kind: 'number',
              key: 'retentionMonths',
              label: 'Retention months',
              labelI18n: { zh: '保留月数' },
              icon: 'CalendarDays',
              min: 1,
              max: 12,
              step: 1,
              unit: 'months',
              unitI18n: { zh: '个月' },
            },
            {
              kind: 'number',
              key: 'frequentPasteThreshold',
              label: 'Frequent paste threshold',
              labelI18n: { zh: '常用粘贴次数门槛' },
              icon: 'ListOrdered',
              min: 2,
              max: 20,
              step: 1,
            },
          ],
        },
        {
          id: 'limits',
          title: 'Limits',
          titleI18n: { zh: '容量限制' },
          fields: [
            {
              kind: 'number',
              key: 'maxTextBytes',
              label: 'Max text size',
              labelI18n: { zh: '文本单项大小上限' },
              icon: 'FileText',
              min: 0.01,
              step: 0.25,
              unit: 'MB',
              storageScale: MB,
            },
            {
              kind: 'number',
              key: 'maxImageBytes',
              label: 'Max image size',
              labelI18n: { zh: '图片单项大小上限' },
              icon: 'Image',
              requires: ['storage.blob'],
              min: 1,
              step: 1,
              unit: 'MB',
              storageScale: MB,
            },
          ],
        },
      ],
    },
  },

  launcher: {
    async dynamicItems(ctx: LauncherDynamicContext): Promise<LauncherItemContribution[]> {
      const raw = ctx.query.trim()
      const match = /^(?:cb|clip|剪贴板)\s+(.+)$/i.exec(raw)
      if (!match) return []
      const term = match[1].trim().toLowerCase()
      if (!term) return []
      const repo = createClipboardHistoryRepository(ctx.storage)
      const cached = getCachedIndex()
      const list = cached ? indexToListItems(cached) : await repo.getFreshListItems().catch(() => [])
      if (ctx.signal?.aborted) return []
      const matches = list
        .filter((entry): entry is ClipboardTextHistoryItem =>
          entry.kind === 'text' && (entry.preview.toLowerCase().includes(term) || (entry.favoriteTitle ?? '').toLowerCase().includes(term)),
        )
        .slice(0, 5)
      return matches.map((entry): LauncherItemContribution => {
        const singleLine = (entry.favoriteTitle || entry.preview).replace(/\s+/g, ' ').trim()
        const displayTitle = singleLine.length > 72 ? `${singleLine.slice(0, 72)}…` : singleLine
        return {
          id: `clipboard-quick.${entry.id}`,
          surfaces: ['global-launcher'],
          display: {
            title: displayTitle,
            subtitle: ctx.t('launcher.quickCopyHint'),
            icon: 'Clipboard',
            aliases: [raw, 'cb', 'clip', '剪贴板'],
          },
          behavior: { type: 'perform' },
          async execute(run) {
            const full = await repo.getItem(entry.id).catch(() => undefined)
            const text = full?.kind === 'text' ? full.text : entry.preview
            await run.api.copyText(text)
            return { ok: true }
          },
        }
      })
    },
  },

  ui: {
    surfaces: [
      {
        id: 'main',
        kind: 'custom-view',
        title: en['surface.main.title'],
        titleI18n: { zh: zh['surface.main.title'] },
        icon: 'Clipboard',
        aliases: ['clipboard', 'paste', 'history', '剪贴板', '粘贴板', '剪切板'],
        component: renderClipboardHistorySurface,
        async beforeOpen(ctx) {
          // 同进程内 background 已预热时跳过 IPC。独立 webview 冷启动时缓存必空：
          // 不 await，让 Surface 先挂载（骨架屏），后台写缓存后通过 subscribe 刷新。
          // 仍调用 getFreshListItems，满足预热契约并与 Surface 自身加载路径共享结果。
          if (getCachedIndex()) return
          void createClipboardHistoryRepository(ctx.storage).getFreshListItems()
        },
        entry: {
          launcher: { surfaces: ['global-launcher'] },
          shortcutBindable: true,
          recommendedShortcut: 'CmdOrCtrl+Shift+V',
          shortcutPresentation: 'window',
        },
        shell: CLIPBOARD_HISTORY_SHELL,
      },
    ],
  },

  background: clipboardHistoryBackground,
})
