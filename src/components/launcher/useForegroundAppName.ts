import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'

/** Name of the app that will receive a paste; undefined when the host cannot tell. */
export function useForegroundAppName(): string | undefined {
  const [app, setApp] = useState<string>()
  useEffect(() => {
    let live = true
    void invoke<string | null>('current_foreground_app_name')
      .then((name) => { if (live) setApp(name?.trim() || undefined) })
      .catch(() => {})
    return () => { live = false }
  }, [])
  return app
}
