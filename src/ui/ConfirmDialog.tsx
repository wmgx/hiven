import { useRef } from 'react'
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { translate } from '../i18n'
import { useAppStore } from '../store'

export type ConfirmDialogProps = {
  open: boolean
  title: string
  message?: string
  confirmLabel?: string
  cancelLabel?: string
  defaultFocus?: 'confirm' | 'cancel'
  onConfirm: () => void
  onCancel: () => void
}

export function ConfirmDialog({
  open,
  title,
  message,
  confirmLabel,
  cancelLabel,
  defaultFocus,
  onConfirm,
  onCancel,
}: ConfirmDialogProps) {
  const locale = useAppStore((s) => s.locale)
  const resolvedConfirmLabel = confirmLabel ?? translate(locale, 'workspace', 'dialog.confirm')
  const resolvedCancelLabel = cancelLabel ?? translate(locale, 'workspace', 'dialog.cancel')
  const cancelRef = useRef<HTMLButtonElement>(null)
  return (
    <AlertDialog open={open} onOpenChange={(next) => { if (!next) onCancel() }}>
      <AlertDialogContent
        className="hiven-ui-confirm-panel gap-0 rounded-[var(--radius-lg)] p-0 shadow-(--shadow-float)"
        initialFocus={defaultFocus === 'cancel' ? cancelRef : undefined}
      >
        <AlertDialogHeader className="place-items-start gap-2 px-5 pt-5 pb-4 text-left">
          <AlertDialogTitle className="hiven-ui-confirm-title text-lg leading-5 font-semibold tracking-[-0.01em]">
            {title}
          </AlertDialogTitle>
          {message && (
            <AlertDialogDescription className="hiven-ui-confirm-message max-w-[36ch] text-base leading-5">
              {message}
            </AlertDialogDescription>
          )}
        </AlertDialogHeader>
        <AlertDialogFooter className="hiven-ui-confirm-actions mx-0 mb-0 flex-row justify-end gap-2 rounded-none border-0 bg-transparent px-5 pt-0 pb-5">
          <AlertDialogCancel ref={cancelRef} className="min-w-20 focus-visible:ring-2 focus-visible:ring-ring/35">
            {resolvedCancelLabel}
          </AlertDialogCancel>
          <AlertDialogAction
            className="min-w-20 bg-destructive text-primary-foreground hover:bg-[var(--destructive-hover)] focus-visible:border-destructive focus-visible:ring-2 focus-visible:ring-destructive/25"
            variant="destructive"
            onClick={onConfirm}
          >
            {resolvedConfirmLabel}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
