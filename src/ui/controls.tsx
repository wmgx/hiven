import {
  forwardRef,
  useEffect,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type InputHTMLAttributes,
  type LabelHTMLAttributes,
  type TextareaHTMLAttributes,
} from 'react'
import { cn } from 'cn'
import { CheckIcon, CopyIcon } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { Switch as UiSwitch } from '@/components/ui/switch'
import { shortcutLabel, type SurfaceActionDefinition } from './surfaceActions'

export type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger'
}

export type IconButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  label?: string
}

export type TextAreaProps = TextareaHTMLAttributes<HTMLTextAreaElement> & {
  /** `editor`: an edit/result area filling its column, drawn without a frame. `field` (default): a form field. */
  variant?: 'field' | 'editor'
}

export type SwitchProps = {
  checked: boolean
  onCheckedChange: (checked: boolean) => void
  disabled?: boolean
  className?: string
  'aria-label'?: string
}

type NativeCheckProps = Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> & LabelHTMLAttributes<HTMLLabelElement>

const BUTTON_VARIANT = { primary: 'default', secondary: 'outline', ghost: 'ghost', danger: 'destructive' } as const
const CHECK_LABEL = 'inline-flex items-center gap-2 text-sm text-muted-foreground has-disabled:opacity-50'

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { className, variant = 'secondary', ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      className={cn(
        buttonVariants({ variant: BUTTON_VARIANT[variant], size: 'sm' }),
        // Neutral buttons never inherit a status colour (e.g. a red notice around them).
        (variant === 'secondary' || variant === 'ghost') && 'text-foreground',
        'hiven-ui-button',
        `hiven-ui-button-${variant}`,
        className,
      )}
      {...props}
    />
  )
})

export function ShortcutKey({ shortcut }: { shortcut?: string }) {
  return shortcut ? <kbd>{shortcutLabel(shortcut)}</kbd> : null
}

export const SurfaceActionButton = forwardRef<HTMLButtonElement, Omit<ButtonProps, 'disabled' | 'onClick'> & {
  action: SurfaceActionDefinition
}>(function SurfaceActionButton({ action, children, ...props }, ref) {
  return <Button {...props} ref={ref} disabled={action.disabled} onClick={() => void action.run('click')}>
    {children ?? action.label}<ShortcutKey shortcut={action.shortcut} />
  </Button>
})

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { className, label, title, ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      className={cn(buttonVariants({ variant: 'ghost', size: 'icon-sm' }), 'hiven-ui-icon-button text-muted-foreground hover:text-foreground', className)}
      aria-label={label ?? title}
      title={title ?? label}
      {...props}
    />
  )
})

/** Field-level copy: the icon turns into ✓ briefly and the surface stays open. */
export function CopyIconButton({ label, copy, disabled, className }: { label: string; copy: () => Promise<void>; disabled?: boolean; className?: string }) {
  const [copied, setCopied] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <IconButton type="button" label={label} disabled={disabled} className={className} onClick={() => {
      void copy().then(() => {
        clearTimeout(timer.current)
        setCopied(true)
        timer.current = setTimeout(() => setCopied(false), 1200)
      }).catch(() => setCopied(false))
    }}>
      {copied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
    </IconButton>
  )
}

export const TextInput = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function TextInput(
  { className, ...props },
  ref,
) {
  return <Input ref={ref} className={cn('hiven-ui-input h-7', className)} {...props} />
})

export const SearchField = forwardRef<HTMLInputElement, InputHTMLAttributes<HTMLInputElement>>(function SearchField(
  { className, ...props },
  ref,
) {
  return <Input ref={ref} className={cn('hiven-ui-input hiven-ui-search h-7', className)} {...props} type="search" />
})

export const TextArea = forwardRef<HTMLTextAreaElement, TextAreaProps>(function TextArea(
  { className, variant = 'field', ...props },
  ref,
) {
  return <Textarea ref={ref} className={cn('hiven-ui-input hiven-ui-textarea field-sizing-fixed resize-y', variant === 'editor' && 'hiven-ui-textarea--editor', className)} {...props} />
})

export function Checkbox({ className, children, ...props }: NativeCheckProps) {
  return (
    <label className={cn('hiven-ui-check', CHECK_LABEL, className)}>
      <input {...props} type="checkbox" className="size-4 shrink-0 accent-primary" />
      <span>{children}</span>
    </label>
  )
}

export function Switch({ checked, onCheckedChange, disabled, className, 'aria-label': ariaLabel }: SwitchProps) {
  const compact = className?.split(/\s+/).includes('is-compact')
  return (
    <UiSwitch
      className={cn('hiven-ui-switch', className)}
      size={compact ? 'sm' : 'default'}
      checked={checked}
      disabled={disabled}
      aria-label={ariaLabel}
      onCheckedChange={onCheckedChange}
    />
  )
}
