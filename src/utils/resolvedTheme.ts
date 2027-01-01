export type ResolvedTheme = 'dark' | 'light'

export function getSystemColorScheme(): ResolvedTheme {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'dark'
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
}

export function resolveAppTheme(theme: 'dark' | 'light' | 'system' | string | undefined): ResolvedTheme {
  if (theme === 'light') return 'light'
  if (theme === 'dark') return 'dark'
  return getSystemColorScheme()
}
