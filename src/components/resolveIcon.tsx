import { useEffect, useState } from 'react'
import {
  AppWindow,
  ArrowDownUp,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpDown,
  Binary,
  Bomb,
  Bookmark,
  BookOpen,
  Braces,
  Calculator,
  Calendar,
  CalendarDays,
  CaseSensitive,
  ChartBar,
  Check,
  Clipboard,
  ClipboardPaste,
  Clock,
  Code,
  Coins,
  Command,
  Copy,
  CornerDownLeft,
  Cpu,
  Database,
  Dices,
  Download,
  ExternalLink,
  File,
  FileCode,
  FileSymlink,
  FileText,
  Filter,
  Fingerprint,
  Folder,
  GitCompare,
  Globe,
  Hammer,
  Hash,
  History,
  Home,
  IdCard,
  Image,
  Info,
  Key,
  KeyRound,
  Languages,
  Layers,
  Link,
  ListCollapse,
  ListFilter,
  ListOrdered,
  Lock,
  Mail,
  Merge,
  MessageSquare,
  Moon,
  Package,
  Paintbrush,
  Palette,
  PanelBottom,
  PanelRight,
  Pencil,
  Percent,
  Pin,
  Play,
  Plus,
  Power,
  Puzzle,
  QrCode,
  Quote,
  RefreshCw,
  Regex,
  RemoveFormatting,
  RotateCcw,
  Save,
  ScanLine,
  Search,
  Send,
  Settings,
  Share2,
  Shield,
  Sigma,
  SlidersHorizontal,
  Sparkles,
  SquarePen,
  Star,
  StickyNote,
  Sun,
  Table,
  Table2,
  Tag,
  Terminal,
  TextCursorInput,
  TextWrap,
  ToggleLeft,
  Trash2,
  Type,
  Upload,
  User,
  WandSparkles,
  Wrench,
  X,
  Zap,
  type LucideIcon,
} from 'lucide-react'
import { createPluginPrivateStorage } from '../workspace/pluginStorage'
import type { PluginSettingsSource } from '../workspace/pluginSettingsStore'
import { launcherPerfNow, logLauncherPerfDuration } from '../workspace/launcher/perf'

const LUCIDE_ICON_MAP: Record<string, LucideIcon> = {
  AppWindow,
  ArrowDownUp,
  ArrowLeftToLine,
  ArrowRightToLine,
  ArrowUpDown,
  Binary,
  Bomb,
  Bookmark,
  BookOpen,
  Braces,
  Calculator,
  Calendar,
  CalendarDays,
  CaseSensitive,
  ChartBar,
  Check,
  Clipboard,
  ClipboardPaste,
  Clock,
  Code,
  Coins,
  Command,
  Copy,
  CornerDownLeft,
  Cpu,
  Database,
  Dices,
  Download,
  ExternalLink,
  File,
  FileCode,
  FileSymlink,
  FileText,
  Filter,
  Fingerprint,
  Folder,
  GitCompare,
  Globe,
  Hammer,
  Hash,
  History,
  Home,
  IdCard,
  Image,
  Info,
  Key,
  KeyRound,
  Languages,
  Layers,
  Link,
  ListCollapse,
  ListFilter,
  ListOrdered,
  Lock,
  Mail,
  Merge,
  MessageSquare,
  Moon,
  Package,
  Paintbrush,
  Palette,
  PanelBottom,
  PanelRight,
  Pencil,
  Percent,
  Pin,
  Play,
  Plus,
  Power,
  Puzzle,
  QrCode,
  Quote,
  RefreshCw,
  Regex,
  RemoveFormatting,
  RotateCcw,
  Save,
  ScanLine,
  Search,
  Send,
  Settings,
  Share2,
  Shield,
  Sigma,
  SlidersHorizontal,
  Sparkles,
  SquarePen,
  Star,
  StickyNote,
  Sun,
  Table,
  Table2,
  Tag,
  Terminal,
  TextCursorInput,
  TextWrap,
  ToggleLeft,
  Trash2,
  Type,
  Upload,
  User,
  WandSparkles,
  Wrench,
  X,
  Zap,
}

function lookupLucideIcon(iconName: string): LucideIcon | undefined {
  const direct = LUCIDE_ICON_MAP[iconName]
  if (direct) return direct
  if (iconName.includes('-') || /^[a-z]/.test(iconName)) {
    const pascal = iconName
      .split('-')
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join('')
    return LUCIDE_ICON_MAP[pascal]
  }
  return undefined
}

type NativeAppIconUrlResult = string | null

const APP_ICON_MAX_CONCURRENT = 2
const APP_ICON_CACHE_MAX_ENTRIES = 200
const appIconUrlCache = new Map<string, string | null>()
const appIconInflight = new Map<string, Promise<string>>()
const appIconQueue: Array<{ appId: string; resolve: (url: string) => void }> = []
let activeAppIconLoads = 0

function revokeBlobUrl(url: string | null | undefined): void {
  if (url && url.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url)
  }
}

function cacheAppIconUrl(appId: string, url: string | null): void {
  const existing = appIconUrlCache.get(appId)
  if (existing !== undefined) {
    if (existing !== url) revokeBlobUrl(existing)
    appIconUrlCache.delete(appId)
  }
  appIconUrlCache.set(appId, url)
  while (appIconUrlCache.size > APP_ICON_CACHE_MAX_ENTRIES) {
    const oldestKey = appIconUrlCache.keys().next().value
    if (oldestKey === undefined) break
    const oldestUrl = appIconUrlCache.get(oldestKey)
    appIconUrlCache.delete(oldestKey)
    revokeBlobUrl(oldestUrl)
  }
}

function cachedAppIconUrl(appId: string): string {
  if (!appIconUrlCache.has(appId)) return ''
  const value = appIconUrlCache.get(appId) ?? null
  // Refresh LRU recency on hit.
  appIconUrlCache.delete(appId)
  appIconUrlCache.set(appId, value)
  return value ?? ''
}

function scheduleAppIconLoads(): void {
  while (activeAppIconLoads < APP_ICON_MAX_CONCURRENT && appIconQueue.length > 0) {
    const job = appIconQueue.shift()
    if (!job) return
    activeAppIconLoads++
    const startedAt = launcherPerfNow()

    void import('@tauri-apps/api/core')
      .then(async ({ convertFileSrc, invoke }) => {
        if (window.__HIVEN_WEB_NATIVE_BRIDGE__) {
          const bytes = await invoke<number[] | null>('read_installed_app_icon_png', { appId: job.appId })
          return bytes ? URL.createObjectURL(new Blob([new Uint8Array(bytes).buffer], { type: 'image/png' })) : ''
        }
        const path = await invoke<NativeAppIconUrlResult>('read_installed_app_icon_url', { appId: job.appId })
        return path ? convertFileSrc(path) : ''
      })
      .then((url) => {
        logLauncherPerfDuration('app-icon:load', startedAt, {
          appId: job.appId,
          hasUrl: Boolean(url),
          queueLength: appIconQueue.length,
        })
        if (!url) {
          cacheAppIconUrl(job.appId, null)
          job.resolve('')
          return
        }
        cacheAppIconUrl(job.appId, url)
        job.resolve(url)
      })
      .catch((error) => {
        logLauncherPerfDuration('app-icon:load', startedAt, {
          appId: job.appId,
          failed: true,
          message: error instanceof Error ? error.message : String(error),
        })
        if (import.meta.env.DEV) console.warn('[hiven] Failed to read app icon:', job.appId, error)
        cacheAppIconUrl(job.appId, null)
        job.resolve('')
      })
      .finally(() => {
        activeAppIconLoads--
        appIconInflight.delete(job.appId)
        scheduleAppIconLoads()
      })
  }
}

function loadAppIconUrl(appId: string): Promise<string> {
  if (appIconUrlCache.has(appId)) return Promise.resolve(cachedAppIconUrl(appId))
  const inflight = appIconInflight.get(appId)
  if (inflight) return inflight
  const promise = new Promise<string>((resolve) => {
    appIconQueue.push({ appId, resolve })
    logLauncherPerfDuration('app-icon:queued', launcherPerfNow(), {
      appId,
      queueLength: appIconQueue.length,
      activeLoads: activeAppIconLoads,
    })
    scheduleAppIconLoads()
  })
  appIconInflight.set(appId, promise)
  return promise
}

function parsePluginBlobIcon(iconName: string): { source: PluginSettingsSource; pluginId: string; blobId: string } | null {
  const parts = iconName.split(':')
  if (parts.length !== 4 || parts[0] !== 'plugin-blob') return null
  const source = parts[1]
  if (source !== 'builtin' && source !== 'installed' && source !== 'dev') return null
  if (!parts[2] || !parts[3]) return null
  return { source, pluginId: parts[2], blobId: parts[3] }
}

function parseAppIcon(iconName: string): string | null {
  if (!iconName.startsWith('app-icon:')) return null
  const appId = iconName.slice('app-icon:'.length)
  return appId || null
}

function PluginBlobIcon({ iconName, size, fallbackName }: { iconName: string; size: number; fallbackName?: string }) {
  const [url, setUrl] = useState('')

  useEffect(() => {
    const parsed = parsePluginBlobIcon(iconName)
    if (!parsed) return
    let cancelled = false
    void createPluginPrivateStorage(parsed.source, parsed.pluginId)
      .blob
      .url(parsed.blobId)
      .then((nextUrl) => {
        if (!cancelled) setUrl(nextUrl)
      })
      .catch(() => {
        if (!cancelled) setUrl('')
      })
    return () => {
      cancelled = true
    }
  }, [iconName])

  if (!url) return resolveIcon('AppWindow', size, fallbackName)
  return (
    <img
      src={url}
      alt=""
      width={size}
      height={size}
      style={{ width: size, height: size, objectFit: 'contain', borderRadius: 3 }}
      draggable={false}
    />
  )
}

function AppIcon({ iconName, size, fallbackName }: { iconName: string; size: number; fallbackName?: string }) {
  const appId = parseAppIcon(iconName)
  const cachedUrl = appId ? cachedAppIconUrl(appId) : ''
  const [loaded, setLoaded] = useState<{ appId: string; url: string } | null>(null)

  useEffect(() => {
    if (!appId) return
    let cancelled = false
    void loadAppIconUrl(appId)
      .then((nextUrl) => {
        if (!cancelled) setLoaded({ appId, url: nextUrl })
      })
      .catch(() => {
        if (!cancelled) setLoaded({ appId, url: '' })
      })
    return () => {
      cancelled = true
    }
  }, [appId])

  const url = appId && loaded?.appId === appId ? loaded.url : cachedUrl
  if (!url) return resolveIcon('AppWindow', size, fallbackName)
  return (
    <img
      src={url}
      alt=""
      width={size}
      height={size}
      style={{ width: size, height: size, objectFit: 'contain', borderRadius: 6 }}
      draggable={false}
    />
  )
}

function isRemoteImageIcon(iconName: string): boolean {
  return (
    iconName.startsWith('https://') ||
    iconName.startsWith('http://') ||
    iconName.startsWith('data:image/')
  )
}

function isCircularRemoteIcon(src: string): boolean {
  // Person/chat avatars & generated initials look better circular.
  if (src.startsWith('data:image/svg+xml')) return true
  if (/avatar/i.test(src)) {
    return true
  }
  return false
}

function RemoteImageIcon({
  src,
  size,
  fallbackName,
}: {
  src: string
  size: number
  fallbackName?: string
}) {
  const [failed, setFailed] = useState(false)
  if (failed) {
    // Prefer stable initials over a faint Globe glyph when the row title exists.
    if (fallbackName?.trim()) {
      return resolveIcon(undefined, size, fallbackName)
    }
    return resolveIcon('Globe', size, fallbackName)
  }
  const round = isCircularRemoteIcon(src)
  return (
    <img
      src={src}
      alt=""
      width={size}
      height={size}
      className={round ? 'r-avatar-img' : 'r-remote-img'}
      style={{
        width: size,
        height: size,
        objectFit: 'cover',
        borderRadius: round ? '50%' : 3,
        display: 'block',
        flex: 'none',
      }}
      draggable={false}
      onError={() => setFailed(true)}
    />
  )
}

/**
 * 根据 icon 名称解析 lucide 图标组件
 * fallback 为 name 前两个字母大写
 */
export function resolveIcon(iconName?: string, size = 16, fallbackName?: string) {
  if (iconName) {
    if (isRemoteImageIcon(iconName)) {
      return <RemoteImageIcon src={iconName} size={size} fallbackName={fallbackName} />
    }
    if (parsePluginBlobIcon(iconName)) {
      return <PluginBlobIcon iconName={iconName} size={size} fallbackName={fallbackName} />
    }
    if (parseAppIcon(iconName)) {
      return <AppIcon iconName={iconName} size={size} fallbackName={fallbackName} />
    }
    const IconComponent = lookupLucideIcon(iconName)
    if (IconComponent) return <IconComponent size={size} />
  }
  // fallback: 取 name 前两个字母
  // 针对中文等宽字符避免拥挤偏移，只取第一个字符
  const raw = (fallbackName || '??').trim()
  const firstChar = raw[0] || '?'
  const isWideChar = (firstChar.codePointAt(0) ?? 0) > 0x7f // 非 ASCII 认为宽字符（中文、日文等）
  const letters = isWideChar ? firstChar : raw.slice(0, 2).toUpperCase()
  const fontSize = isWideChar ? size * 0.8 : size * 0.65
  return <span style={{ fontSize, fontWeight: 600, lineHeight: 1 }}>{letters}</span>
}
