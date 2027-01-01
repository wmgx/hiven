/**
 * First-party QR Code plugin: generate from text, decode from images.
 * Two launcher surfaces — not text tools — so decode never collects text and
 * generate shows the image instead of a Data URL.
 */

import { definePlugin, type PluginSurfaceProps } from '@hiven/plugin'
import { lazySurface } from '@hiven/plugin-ui'
import en from './locales/en.json'
import zh from './locales/zh.json'

const renderQrSurface = lazySurface<PluginSurfaceProps>(async () => {
  const module = await import('./QrSurface')
  return { default: module.QrSurface }
})

function isImageDataUrl(text: string): boolean {
  return /^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(text.trim())
}

function isHttpUrl(text: string): boolean {
  return /^https?:\/\//i.test(text.trim())
}

const QR_SHELL = {
  size: 'medium' as const,
  inlineHeight: 560,
  resizable: true,
}

const qrCodePlugin = definePlugin({
  tools: [
    {
      // Offered for an attached image Block (e.g. a copied screenshot).
      id: 'decode-image',
      title: 'qr.decode.title',
      icon: 'ScanLine',
      aliases: ['qr decode', 'scan qr', '识别二维码', '扫码'],
      imageInput: true,
      policy: { effect: 'read' },
      async run(ctx) {
        if (!ctx.image) return ctx.output.error(ctx.t('error.empty'))
        const bytes = await ctx.image.readBytes().catch(() => null)
        if (!bytes) return ctx.output.error(ctx.t('error.clipboardRead'))
        const { decodeErrorKey, decodeQrFromBlob } = await import('./qrCore')
        const result = await decodeQrFromBlob(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: ctx.image.contentType }))
        return result.ok ? ctx.output.text(result.text) : ctx.output.error(ctx.t(decodeErrorKey(result.code)))
      },
      surfaces: { launcher: { surfaces: ['global-launcher'] } },
    },
  ],
  ui: {
    surfaces: [
      {
        id: 'main',
        kind: 'custom-view',
        title: en['qr.generate.title'],
        titleI18n: { zh: zh['qr.generate.title'], en: en['qr.generate.title'] },
        icon: 'QrCode',
        aliases: ['qr', 'qrcode', 'qr code', 'generate qr', '二维码', '生成二维码'],
        textMatch: (text) => isHttpUrl(text) && !isImageDataUrl(text),
        component: renderQrSurface,
        entry: { launcher: { surfaces: ['global-launcher'] }, shortcutBindable: true },
        shell: QR_SHELL,
      },
      {
        id: 'scan',
        kind: 'custom-view',
        title: en['qr.decode.title'],
        titleI18n: { zh: zh['qr.decode.title'], en: en['qr.decode.title'] },
        icon: 'ScanLine',
        aliases: ['qr decode', 'scan qr', '识别二维码', '扫码'],
        textMatch: isImageDataUrl,
        component: renderQrSurface,
        entry: { launcher: { surfaces: ['global-launcher'] }, shortcutBindable: true },
        shell: { ...QR_SHELL, mode: 'command', inlineHeight: 640, resizable: false },
      },
    ],
  },
})

export default qrCodePlugin
