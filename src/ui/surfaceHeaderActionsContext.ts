import { createContext, type RefObject } from 'react'
import type { SurfaceActionDefinition } from './surfaceActions'

export type SurfaceHeaderSlots = {
  actions: HTMLElement | null
  field: HTMLElement | null
  breadcrumbs?: HTMLElement | null
  footer?: HTMLElement | null
  status?: HTMLElement | null
  error?: HTMLElement | null
  registerActions?: (owner: object, actions: RefObject<readonly SurfaceActionDefinition[]>) => () => void
}

export const SurfaceHeaderActionsContext = createContext<SurfaceHeaderSlots>({ actions: null, field: null })
