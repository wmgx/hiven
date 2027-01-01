import {
  forwardRef,
  lazy,
  Suspense,
  useLayoutEffect,
  useState,
  type ComponentType,
  type ReactNode,
  type RefObject,
} from 'react'
import { cn } from 'cn'
import { Select as UiSelect, SelectContent, SelectItem, SelectTrigger } from '@/components/ui/select'
import { toggleVariants } from '@/components/ui/toggle'
import { Dialog as UiDialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { registerLocalEscapeLayer } from './utils/localEscapeLayer'
import type { SelectOption } from './ui/Combobox'

export { SurfaceHeaderActions, SurfaceHeaderField, SurfaceBreadcrumbs, SurfaceStatus, SurfaceError } from './ui/SurfaceHeaderActions'
export { ActionBar } from './ui/ActionBar'
export { RowList } from './ui/RowList'
export { EmptyState } from './ui/EmptyState'
export { ValueChip } from './ui/ValueChip'
export { PluginIcon } from './ui/PluginIcon'
export { useShortcuts } from './ui/useShortcuts'
export { useSurfaceActions } from './ui/useSurfaceActions'
export type { SurfaceActionDefinition } from './ui/surfaceActions'
export { useImeKeyboard } from './ui/useImeKeyboard'
export { Combobox } from './ui/Combobox'
export { Menu, ContextMenu, type MenuItemSpec } from './ui/Menu'
export {
  Button,
  Checkbox,
  CopyIconButton,
  IconButton,
  SearchField,
  ShortcutKey,
  SurfaceActionButton,
  Switch,
  TextArea,
  TextInput,
} from './ui/controls'
export { CommandInput } from './ui/CommandInput'

export type {
  EditorSelectionRange,
  LineDecorationSpec,
  RangeDecorationSpec,
  TextEditorCoreHandle as TextEditorHandle,
  TextEditorCoreProps as TextEditorProps,
} from './workspace/editor/types'

export function lazySurface<P extends object = Record<string, unknown>>(
  loader: () => Promise<{ default: ComponentType<P> }>,
): ComponentType<P> {
  const LazyComponent = lazy(loader)
  return function LazyPluginSurface(props: P) {
    return (
      <Suspense fallback={null}>
        <LazyComponent {...props} />
      </Suspense>
    )
  }
}

// Load the existing editor only when a plugin mounts it; keep Launcher startup light.
export const TextEditor = lazy(async () => {
  const { loadMonacoNls } = await import('./workspace/editor/monacoNls')
  await loadMonacoNls()
  const { TextEditorCore } = await import('./workspace/editor/TextEditorCore')
  return { default: TextEditorCore }
})

/** Compatible change payload for former native select onChange handlers. */
type SelectChangeEvent = {
  target: { value: string; name?: string }
  currentTarget: { value: string; name?: string }
}

type SelectProps = {
  options: SelectOption[]
  value?: string
  defaultValue?: string
  disabled?: boolean
  className?: string
  name?: string
  id?: string
  'aria-label'?: string
  onChange?: (event: SelectChangeEvent) => void
}

type ToggleOption = {
  label: string
  value: string
}

type SegmentedBaseProps = {
  options: ToggleOption[]
  className?: string
  disabled?: boolean
  'aria-label'?: string
}

type SegmentedControlProps = SegmentedBaseProps & {
  value: string
  onChange: (value: string) => void
}

type DialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  title?: ReactNode
  children: ReactNode
  className?: string
}

/** Scoped inline popup ownership. No global key listener or cross-page interception. */
export function useLocalEscapeLayer({ open, triggerRef, popupRef, owner, composingRef, onDismiss }: {
  open: boolean
  triggerRef: RefObject<HTMLElement | null>
  popupRef: RefObject<HTMLElement | null>
  owner?: { isCurrent(): boolean; subscribeInvalidation(listener: () => void): () => void }
  composingRef: RefObject<boolean>
  onDismiss: () => void
}) {
  useLayoutEffect(() => {
    const trigger = triggerRef.current
    const popup = popupRef.current
    if (!open || !trigger || !popup || !owner?.isCurrent()) return
    const unregister = registerLocalEscapeLayer({
      trigger, popup, isCurrent: () => owner.isCurrent(),
      isComposing: () => composingRef.current,
      dismiss: onDismiss,
    })
    const unsubscribe = owner.subscribeInvalidation(unregister)
    return () => { unregister(); unsubscribe() }
  }, [open, triggerRef, popupRef, owner, composingRef, onDismiss])
}

const POPUP = 'hiven-ui-select-menu max-h-80 overflow-y-auto p-1'
const TRIGGER = 'hiven-ui-select-trigger h-7 w-full min-w-0 bg-background text-base'

export const Select = forwardRef<HTMLDivElement, SelectProps>(function Select(
  {
    className,
    options,
    value,
    defaultValue,
    disabled,
    name,
    id,
    'aria-label': ariaLabel,
    onChange,
  },
  ref,
) {
  const [uncontrolled, setUncontrolled] = useState(defaultValue ?? options[0]?.value ?? '')
  const current = value ?? uncontrolled
  const selected = options.find((option) => option.value === current) ?? options[0]
  const [open, setOpen] = useState(false)

  const commit = (next: string) => {
    if (value === undefined) setUncontrolled(next)
    const payload: SelectChangeEvent = {
      target: { value: next, name },
      currentTarget: { value: next, name },
    }
    onChange?.(payload)
  }

  return (
    <UiSelect
      value={current}
      onValueChange={(next) => next !== null && commit(next)}
      onOpenChange={setOpen}
      disabled={disabled}
      name={name}
      items={options}
    >
      <div ref={ref} className={cn('hiven-ui-select inline-flex min-w-0', open && 'is-open', disabled && 'is-disabled', className)}>
        <SelectTrigger size="sm" className={TRIGGER} aria-label={ariaLabel} id={id}>
          <span className="hiven-ui-select-label min-w-0 flex-1 truncate text-left">{selected?.label ?? ''}</span>
        </SelectTrigger>
      </div>
      <SelectContent className={POPUP} alignItemWithTrigger={false} sideOffset={6} align="start">
        {options.map((option) => (
          <SelectItem key={option.value} value={option.value} className="hiven-ui-select-option text-base">
            {option.label}
          </SelectItem>
        ))}
      </SelectContent>
    </UiSelect>
  )
})

function SegmentedButtons({
  options,
  isSelected,
  onToggle,
  className,
  disabled,
  'aria-label': ariaLabel,
}: SegmentedBaseProps & {
  isSelected: (value: string) => boolean
  onToggle: (value: string) => void
}) {
  return (
    <div className={cn('hiven-ui-segmented inline-flex items-center gap-0.5 rounded-[7px] bg-(--seg-track) p-0.5', className)} role="group" aria-label={ariaLabel}>
      {options.map((option) => {
        const pressed = isSelected(option.value)
        return (
          <button
            key={option.value}
            type="button"
            className={cn(
              toggleVariants({ size: 'sm' }),
              'hiven-ui-segmented-item h-6 rounded-[5px] px-2.5 text-muted-foreground hover:bg-transparent hover:text-foreground',
              'aria-pressed:bg-(--seg-thumb) aria-pressed:text-foreground aria-pressed:shadow-(--shadow-subtle)',
              pressed && 'is-active',
            )}
            disabled={disabled}
            aria-pressed={pressed}
            onClick={() => onToggle(option.value)}
          >
            {option.label}
          </button>
        )
      })}
    </div>
  )
}

export function SegmentedControl({ options, value, onChange, className, disabled, 'aria-label': ariaLabel }: SegmentedControlProps) {
  return (
    <SegmentedButtons
      options={options}
      isSelected={(optionValue) => optionValue === value}
      onToggle={onChange}
      className={className}
      disabled={disabled}
      aria-label={ariaLabel}
    />
  )
}

export function Dialog({ open, onOpenChange, title, children, className }: DialogProps) {
  return (
    <UiDialog open={open} onOpenChange={onOpenChange}>
      <DialogContent showCloseButton={false} className={cn('hiven-ui-dialog-panel max-h-[calc(100vh-48px)] overflow-auto sm:max-w-lg', className)}>
        {title ? <DialogTitle className="hiven-ui-dialog-title">{title}</DialogTitle> : null}
        {children}
      </DialogContent>
    </UiDialog>
  )
}
