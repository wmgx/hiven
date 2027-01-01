import { useCallback, useEffect, useRef } from 'react'
import type { PluginSurfaceProps } from '@hiven/plugin'
import { ActionBar, Button, Combobox, SurfaceActionButton, TextInput, useImeKeyboard, useLocalEscapeLayer, useSurfaceActions, type SurfaceActionDefinition } from '@hiven/plugin-ui'
import type { FavoriteField } from '../storage/clipboardHistoryTypes'
import type { FavoriteDraft as Draft } from './useFavoriteEditor'

export function FavoriteEditor({ draft, editing, disabled, names, onChange, onBlur, onExit, onEdit, onCopy, host, t }: {
  host: PluginSurfaceProps['host']; draft: Draft; editing: boolean; disabled: boolean; names: string[]; onChange: (draft: Draft) => void; onBlur: () => void; onExit: () => void; onEdit(): void; onCopy(value: string): void; t: PluginSurfaceProps['t']
}) {
  const ime = useImeKeyboard()
  const title = useRef<HTMLInputElement>(null)
  const lastField = useRef<HTMLInputElement | null>(null)
  const root = useRef<HTMLDivElement>(null)
  useLocalEscapeLayer({ open: editing, triggerRef: root, popupRef: root, owner: host.deliveryFeedbackOwner, composingRef: ime.isImeComposingRef, onDismiss: onExit })
  useEffect(() => { if (editing) title.current?.focus() }, [editing])
  const rows = editing && draft.fields.length < 12 ? [...draft.fields, { name: '', value: '' }] : draft.fields
  const change = (index: number, patch: Partial<FavoriteField>) => {
    const fields = [...draft.fields]
    fields[index] = { ...(fields[index] ?? { name: '', value: '' }), ...patch }
    onChange({ ...draft, fields })
  }
  const nextCell = useCallback((direction = 1) => {
    const inputs = [...(root.current?.querySelectorAll<HTMLInputElement>('input:not([tabindex="-1"]):not([type="hidden"]):not(:disabled)') ?? [])]
    const index = inputs.indexOf(lastField.current ?? document.activeElement as HTMLInputElement)
    inputs[Math.max(0, Math.min(inputs.length - 1, index + direction))]?.focus()
  }, [])
  const nextCellAction: SurfaceActionDefinition = { id: 'favorite-next-cell', label: t('favorite.nextCell'), shortcut: 'enter', run: () => nextCell() }
  const doneAction: SurfaceActionDefinition = { id: 'favorite-done', label: t('favorite.done'), shortcut: 'mod+e', run: onExit }
  const editAction: SurfaceActionDefinition = { id: 'favorite-edit', label: t('action.editFavoriteInfo'), shortcut: 'mod+e', disabled, run: onEdit }
  useSurfaceActions(editing ? [nextCellAction, doneAction] : [editAction])
  return <div ref={root} className={`clipboard-history-favorite-form${editing ? ' is-editing' : ''}`} onBlur={onBlur} onFocus={event => { if (event.target instanceof HTMLInputElement) lastField.current = event.target }}
    onKeyDownCapture={event => {
      if (editing && event.key === 'Tab' && !ime.shouldIgnoreKeyDown(event)) {
        event.preventDefault(); event.stopPropagation(); nextCell(event.shiftKey ? -1 : 1)
      }
    }}
    onCompositionStart={ime.onCompositionStart} onCompositionEnd={ime.onCompositionEnd}
    onKeyDown={event => {
      if (!editing || event.defaultPrevented || ime.shouldIgnoreKeyDown(event)) return
      if ((event.target as HTMLElement).getAttribute('aria-expanded') === 'true') return
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onExit() }
      else if (event.key === 'Backspace') {
        const row = (event.target as HTMLElement).closest<HTMLElement>('[data-favorite-row]')
        const index = Number(row?.dataset.favoriteRow)
        if (row && index < draft.fields.length && !draft.fields[index].name && !draft.fields[index].value) {
          event.preventDefault()
          event.stopPropagation()
          onChange({ ...draft, fields: draft.fields.filter((_, i) => i !== index) })
          requestAnimationFrame(() => {
            if (index > 0) {
              const prevRow = root.current?.querySelector<HTMLElement>(`[data-favorite-row="${index - 1}"]`)
              const prevInputs = prevRow?.querySelectorAll<HTMLInputElement>('input:not([type="hidden"]):not(:disabled)')
              prevInputs?.[prevInputs.length - 1]?.focus()
            } else {
              title.current?.focus()
            }
          })
        }
      }
    }}>
    {editing && <ActionBar>
      <SurfaceActionButton action={nextCellAction} variant="ghost" />
      <SurfaceActionButton action={doneAction} variant="ghost" />
    </ActionBar>}
    <div className="clipboard-history-favorite-title-bar"><span>{t('favorite.info')}</span>{!editing && <SurfaceActionButton action={editAction} variant="ghost" aria-label={t('action.editFavoriteInfo')} />}</div>
    <table className="clipboard-history-favorite-fields"><tbody>
      <tr><td>{t('favorite.titlePlaceholder')}</td><td>{editing ? <TextInput ref={title} aria-label={t('favorite.titlePlaceholder')} placeholder={t('favorite.titlePlaceholder')} value={draft.title} maxLength={80} onChange={event => onChange({ ...draft, title: event.target.value })} /> : <span>{draft.title || '—'}</span>}</td><td /></tr>
      {rows.map((field, index) => <tr data-favorite-row={index} key={index}>
        <td>{editing ? <><Combobox side="top" allowCustomValue maxLength={20} options={names.map(name => ({ label: name, value: name }))}
          aria-label={t('favorite.fieldName')} placeholder={t('favorite.fieldName')} value={field.name} onChange={name => change(index, { name })} />
          {field.value.trim() && !field.name.trim() && <small className="favorite-field-error">{t('favorite.nameRequired')}</small>}</> : field.name}</td>
        <td>{editing ? <TextInput aria-label={t('favorite.fieldValue')} placeholder={t('favorite.fieldValue')} value={field.value} maxLength={500} onChange={event => change(index, { value: event.target.value })} />
          : <Button variant="ghost" disabled={disabled} title={t('favorite.copyValue')} onClick={() => onCopy(field.value)}>{field.value}</Button>}</td>
        <td>{editing && index < draft.fields.length && <Button variant="ghost" aria-label={t('favorite.removeField')} onClick={() => onChange({ ...draft, fields: draft.fields.filter((_, i) => i !== index) })}>×</Button>}</td>
      </tr>)}
    </tbody></table>
    {draft.error && draft.error !== t('favorite.nameRequired') && <p role="alert">{draft.error}</p>}
  </div>
}
