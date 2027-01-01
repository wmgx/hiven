import type { PluginDefinition, PluginManifest } from './pluginTypes'
import type { LauncherItem } from './launcher/types'

export type PluginProductMetadata = {
  productId: string
  provider: string
  providerZh?: string
  mergedPluginIds: string[]
  removed?: boolean
}

const PRODUCT_CATALOG: PluginProductMetadata[] = [
  product('calculator', 'Calculator', ['calculator'], '计算器'),
  product('date-time-assistant', 'Date & Time Assistant', ['date-time-assistant'], '时间助手'),
  product('random', 'Random', ['random'], '随机生成'),
  product('text-diff', 'Text Diff', ['text-diff'], '文本对比'),
  product('regex-tester', 'Regex Tester', ['regex-tester'], '正则测试器'),
  product('clipboard-history', 'Clipboard History', ['clipboard-history'], '剪贴板历史'),
  product('translate', 'Translate', ['translate'], '翻译'),
  product('ai-writing', 'AI Writing', ['ai-writing'], 'AI 写作'),
  product('csv', 'CSV / TSV Converter', ['csv'], 'CSV / TSV 转换'),
  product('text-tools', 'Text tools', ['text-tools'], '文本工具'),
  product('web-open', 'Browser', ['web-open'], '浏览器'),
  product('qr-code', 'QR Code', ['qr-code'], '二维码'),
  product('text-explode', 'Text Explode', ['text-explode'], '大爆炸'),
  product('memo', 'Memo', ['memo'], '备忘录'),
  product('currency-converter', 'Currency Converter', ['currency-converter'], '汇率换算'),
  product('image-tools', 'Image Tools', ['image-tools'], '图片工具'),
]

const PRODUCT_BY_PLUGIN_ID = new Map<string, PluginProductMetadata>()
for (const entry of PRODUCT_CATALOG) {
  for (const pluginId of entry.mergedPluginIds) {
    PRODUCT_BY_PLUGIN_ID.set(pluginId, entry)
  }
}

export function listPluginProductMetadata(): PluginProductMetadata[] {
  return [...PRODUCT_CATALOG]
}

export function resolvePluginProductMetadata(pluginId: string, manifest?: PluginManifest): PluginProductMetadata {
  const catalogEntry = PRODUCT_BY_PLUGIN_ID.get(pluginId)
  if (catalogEntry) return catalogEntry
  const provider = manifest?.displayName || titleFromPluginId(pluginId)
  const providerZh = manifest?.displayNameI18n?.zh
  return product(pluginId, provider, [pluginId], providerZh)
}

export function applyPluginProductMetadata<T extends PluginDefinition>(
  pluginId: string,
  definition: T,
  manifest?: PluginManifest,
): T {
  const metadata = resolvePluginProductMetadata(pluginId, manifest)
  const displayName = metadata.provider
  const displayNameI18n = {
    ...manifest?.displayNameI18n,
    zh: metadata.providerZh ?? manifest?.displayNameI18n?.zh ?? displayName,
  }
  return {
    ...definition,
    launcher: definition.launcher,
    settings: definition.settings ? {
      ...definition.settings,
      title: definition.settings.title ?? displayName,
      titleI18n: { ...displayNameI18n, ...definition.settings.titleI18n },
    } : definition.settings,
  }
}

export function applyProductProviderToLauncherItem(item: LauncherItem): LauncherItem {
  if (!item.pluginId) return item
  const metadata = resolvePluginProductMetadata(item.pluginId)
  const productProvider = metadata.provider
  return {
    ...item,
    display: {
      ...item.display,
      aliases: [...(item.display.aliases ?? []), productProvider, metadata.providerZh ?? productProvider, metadata.productId],
    },
    productProvider,
  } as LauncherItem & { productProvider: string }
}

function product(productId: string, provider: string, mergedPluginIds: string[], providerZh?: string): PluginProductMetadata {
  return { productId, provider, providerZh, mergedPluginIds }
}

function titleFromPluginId(pluginId: string): string {
  return pluginId
    .split(/[-_]/g)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}
