import { useEffect, useState } from 'react'
import { useAppStore } from '../store'
import { getSystemColorScheme, type ResolvedTheme } from '../utils/resolvedTheme'

export function useResolvedTheme(): ResolvedTheme {
  const theme = useAppStore((s) => s.settings.theme)
  const [systemScheme, setSystemScheme] = useState<ResolvedTheme>(getSystemColorScheme)

  useEffect(() => {
    if (theme !== 'system' || typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia('(prefers-color-scheme: dark)')
    const sync = () => setSystemScheme(media.matches ? 'dark' : 'light')
    sync()
    if (typeof media.addEventListener === 'function') {
      media.addEventListener('change', sync)
      return () => media.removeEventListener('change', sync)
    }
    media.addListener?.(sync)
    return () => media.removeListener?.(sync)
  }, [theme])

  return theme === 'system' ? systemScheme : theme === 'light' ? 'light' : 'dark'
}
