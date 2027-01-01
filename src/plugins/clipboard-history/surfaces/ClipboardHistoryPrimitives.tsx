import { forwardRef, type ButtonHTMLAttributes, type ComponentPropsWithoutRef } from 'react'

type SurfaceListItemProps = ButtonHTMLAttributes<HTMLButtonElement> & {
  selected?: boolean
}

function joinClasses(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(' ')
}

export function SurfaceList({ className, ...props }: ComponentPropsWithoutRef<'div'>) {
  return <div className={joinClasses('hiven-ui-surface-list min-h-0 overflow-auto', className)} {...props} />
}

export const SurfaceListItem = forwardRef<HTMLButtonElement, SurfaceListItemProps>(function SurfaceListItem(
  { className, selected, ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      className={joinClasses(
        'hiven-ui-surface-list-item w-full rounded-md px-2.5 py-1.5 text-left text-base hover:bg-accent',
        selected && 'is-selected bg-primary-soft hover:bg-primary-soft',
        className,
      )}
      {...props}
    />
  )
})

export function SurfacePreview({ className, ...props }: ComponentPropsWithoutRef<'div'>) {
  return <div className={joinClasses('hiven-ui-surface-preview min-h-0 overflow-auto', className)} {...props} />
}

export function SurfaceEmptyState({ className, ...props }: ComponentPropsWithoutRef<'div'>) {
  return <div className={joinClasses('hiven-ui-surface-empty grid place-items-center p-6 text-center text-sm text-muted-foreground', className)} {...props} />
}

export function SurfaceFooterHints({ className, ...props }: ComponentPropsWithoutRef<'div'>) {
  return <div className={joinClasses('hiven-ui-surface-footer-hints flex items-center gap-2 text-sm text-muted-foreground', className)} {...props} />
}
