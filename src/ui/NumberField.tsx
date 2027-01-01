import { NumberField as BaseNumberField } from '@base-ui/react/number-field'
import { Minus, Plus } from 'lucide-react'
import { cn } from 'cn'

export type NumberFieldControlProps = {
  value: number
  onChange: (value: number) => void
  min?: number
  max?: number
  step?: number
  disabled?: boolean
  className?: string
  'aria-label'?: string
  'aria-invalid'?: boolean
  onBlur?: () => void
}

const NUMBER_STEP = 'hiven-ui-number-step flex w-7 items-center justify-center text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50'

export function NumberField({
  value,
  onChange,
  min,
  max,
  step = 1,
  disabled,
  className,
  'aria-label': ariaLabel,
  'aria-invalid': ariaInvalid,
  onBlur,
}: NumberFieldControlProps) {
  return (
    <BaseNumberField.Root
      className={cn('hiven-ui-number inline-flex', className)}
      value={value}
      min={min}
      max={max}
      step={step}
      disabled={disabled}
      onValueChange={(next) => {
        if (typeof next === 'number' && Number.isFinite(next)) onChange(next)
      }}
    >
      <BaseNumberField.Group className="hiven-ui-number-group flex h-7 overflow-hidden rounded-md border border-input focus-within:border-[var(--field-focus-border)] aria-invalid:border-destructive dark:bg-input/30">
        <BaseNumberField.Decrement className={NUMBER_STEP} aria-label="-"><Minus size={12} aria-hidden /></BaseNumberField.Decrement>
        <BaseNumberField.Input
          className="hiven-ui-number-input w-14 min-w-0 bg-transparent text-center text-base tabular-nums outline-none"
          aria-label={ariaLabel}
          aria-invalid={ariaInvalid}
          onBlur={onBlur}
        />
        <BaseNumberField.Increment className={NUMBER_STEP} aria-label="+"><Plus size={12} aria-hidden /></BaseNumberField.Increment>
      </BaseNumberField.Group>
    </BaseNumberField.Root>
  )
}
