import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { ActionBar, Button, SurfaceActionButton, SurfaceBreadcrumbs, SurfaceError, SurfaceStatus, TextArea, TextInput, useShortcuts, useSurfaceActions, type SurfaceActionDefinition } from '@hiven/plugin-ui'
import { addData, addSibling, editData, kindById, label, members, newId, replaceRecord, validateDraft, visibleKind, type DataDraft, type MemoDb, type MemoText } from './model'
import { Section, Tags } from './MemoParts'
import { notifyMemo, useBackLayer, type Host, type T } from './useMemoHelpers'
import type { Frame, ViewProps } from './MemoSurface'

const field = (name = '', value = '') => ({ id: newId('f'), name, value })

function initialDraft(db: MemoDb, frame: Extract<Frame, { v: 'edit' }>): DataDraft {
  const source = db.records.find(record => record.id === (frame.id ?? frame.source))
  if (frame.mode === 'edit' && source?.type === 'data') return { fields: source.fields.map(item => ({ ...item, original: item.name })), tags: source.tags, note: source.note }
  // Next of the same kind: names and order only — values, note and tags start empty.
  if (frame.mode === 'sibling' && source?.type === 'data') {
    const kind = visibleKind(db, source)
    return { fields: (kind ? kind.order : source.fields.map(item => item.name)).map(name => field(name)), tags: [], note: null }
  }
  if (frame.mode === 'convert' && source?.type === 'text') return { fields: [{ ...field('', source.text) }], tags: source.tags, note: null }
  return { fields: [field()], tags: [], note: null }
}

/** Unsaved work: report it to the host, and make the first Esc only warn. */
function useDraftExit(host: Host, dirty: boolean, back: () => void) {
  const [armed, setArmed] = useState(false)
  // Report only when dirtiness flips; the host object may be new on every render.
  const hostRef = useRef(host)
  useLayoutEffect(() => { hostRef.current = host }, [host])
  useEffect(() => { hostRef.current.setUnsavedChanges?.(dirty) }, [dirty])
  useEffect(() => () => hostRef.current.setUnsavedChanges?.(false), [])
  useEffect(() => {
    if (!armed) return
    const timer = setTimeout(() => setArmed(false), 3000)
    return () => clearTimeout(timer)
  }, [armed])
  const leave = () => {
    if (dirty && !armed) { setArmed(true); return }
    host.setUnsavedChanges?.(false)
    back()
  }
  return { armed, leave, disarm: () => setArmed(false) }
}

export function DataEditor({ frame, nav, db, host, t, commit }: ViewProps<Extract<Frame, { v: 'edit' }>>) {
  const [initial] = useState(() => {
    const draft = initialDraft(db, frame)
    // The converted text keeps a localized first field name.
    return frame.mode === 'convert' ? { ...draft, fields: draft.fields.map(item => ({ ...item, name: t('field.content') })) } : draft
  })
  const [draft, setDraft] = useState(initial)
  const [error, setError] = useState<string | null>(null)
  const [focus, setFocus] = useState<{ seq: number; target: { row: number; part: 'name' | 'value' } | 'note' } | null>(() => ({
    seq: 0,
    target: { row: 0, part: frame.mode === 'sibling' ? 'value' : 'name' },
  }))
  const requestFocus = (target: { row: number; part: 'name' | 'value' } | 'note') => {
    setFocus((previous) => ({ seq: (previous?.seq ?? 0) + 1, target }))
  }
  const [saving, setSaving] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial)
  const exit = useDraftExit(host, dirty, nav.back)
  const source = db.records.find(record => record.id === (frame.id ?? frame.source))

  useEffect(() => {
    if (!focus) return
    const selector = focus.target === 'note' ? '[data-memo-note]' : `[data-memo-${focus.target.part}="${focus.target.row}"]`
    root.current?.querySelector<HTMLElement>(selector)?.focus()
  }, [focus])

  const change = (next: DataDraft) => { setDraft(next); setError(null); exit.disarm() }
  const patchField = (index: number, patch: Partial<DataDraft['fields'][number]>) => change({ ...draft, fields: draft.fields.map((item, i) => i === index ? { ...item, ...patch } : item) })
  const addField = () => { change({ ...draft, fields: [...draft.fields, field()] }); requestFocus({ row: draft.fields.length, part: 'name' }) }
  const move = (index: number, step: number) => {
    const to = index + step
    if (to < 0 || to >= draft.fields.length) return
    const fields = [...draft.fields]
    ;[fields[index], fields[to]] = [fields[to], fields[index]]
    change({ ...draft, fields }); requestFocus({ row: to, part: 'value' })
  }
  const removeField = (index: number) => {
    const before = draft
    const fields = draft.fields.filter((_, i) => i !== index)
    change({ ...draft, fields: fields.length ? fields : [field()] })
    notifyMemo(host, t('toast.fieldRemoved', { name: before.fields[index].name || t('field.unnamed') }), 'info', { label: t('action.undo'), run: () => setDraft(before) })
  }

  const save = async () => {
    if (saving) return
    const problem = validateDraft(draft)
    if (problem) { setError(t(`error.${problem}`)); return }
    setSaving(true)
    try {
      if (frame.mode === 'edit' && frame.id) {
        const result = editData(db, frame.id, draft)
        if (!await commit(result.db)) return
        host.setUnsavedChanges?.(false)
        nav.back()
        notifyMemo(host, result.renamed ? t('toast.savedRenamed', { count: result.renamed }) : t('toast.saved'), 'success')
      } else if (frame.mode === 'sibling' && frame.source) {
        const result = addSibling(db, frame.source, draft)
        if (!await commit(result.db)) return
        host.setUnsavedChanges?.(false)
        nav.showKind(result.kindId, result.id)
        const formed = members(result.db, kindById(result.db, result.kindId)!).length === 2
        notifyMemo(host, t(formed ? 'toast.kindFormed' : 'toast.saved'), 'success')
      } else {
        const result = addData(db, draft)
        if (!await commit(result.db)) return
        host.setUnsavedChanges?.(false)
        nav.replace({ v: 'detail', id: result.id, q: '', sel: 0 })
        notifyMemo(host, t(frame.mode === 'convert' ? 'toast.converted' : 'toast.saved'), 'success')
      }
    } finally {
      setSaving(false)
    }
  }

  const rowOf = (target: EventTarget) => Number((target as HTMLElement).closest<HTMLElement>('[data-memo-row]')?.dataset.memoRow ?? -1)
  const keys = useShortcuts({
    'alt+arrowup': event => { const row = rowOf(event.target); if (row < 0) return false; move(row, -1) },
    'alt+arrowdown': event => { const row = rowOf(event.target); if (row < 0) return false; move(row, 1) },
    enter: (event: KeyboardEvent) => {
      const target = event.target as HTMLElement
      const row = rowOf(target)
      if (target.dataset.memoName !== undefined) { requestFocus({ row, part: 'value' }); return }
      // A value that already spans lines keeps Enter as a newline; ⇧↵ starts one.
      if (target.dataset.memoValue === undefined || (target as HTMLTextAreaElement).value.includes('\n')) return false
      if (row + 1 < draft.fields.length) requestFocus({ row: row + 1, part: draft.fields[row + 1].name ? 'value' : 'name' })
      else addField()
    },
  })
  useBackLayer(host, [root], keys.composingRef, true, exit.leave)

  const title = frame.mode === 'edit' && source ? t('editor.editTitle', { name: label(db, source) }) : t(`editor.${frame.mode}`)
  return <div ref={root} className="memo-surface" tabIndex={-1} {...keys.handlers}>
    <SurfaceBreadcrumbs items={[{ label: title, onClick: () => undefined }]} />
    {error && <SurfaceError><span role="alert">{error}</span></SurfaceError>}
    <div className="memo-body memo-page">
      {frame.mode === 'sibling' && source && <p className="memo-hint">{t('editor.siblingHint', { name: label(db, source) })}</p>}
      {frame.mode === 'convert' && <p className="memo-hint">{t('editor.convertHint')}</p>}
      <div className="memo-editor">
        {draft.fields.map((item, index) => <div key={item.id} className="memo-editor-row" data-memo-row={index}>
          <TextInput data-memo-name={index} value={item.name} placeholder={t(index ? 'field.namePlaceholder' : 'field.firstNamePlaceholder')} aria-label={t('field.name')}
            onChange={event => patchField(index, { name: event.target.value })} />
          <TextArea data-memo-value={index} rows={Math.max(1, item.value.split('\n').length)} value={item.value} placeholder={t('field.valuePlaceholder')} aria-label={t('field.value')}
            onChange={event => patchField(index, { value: event.target.value })} />
          <span className="memo-editor-ops">
            <Button variant="ghost" aria-label={t('editor.moveUp')} title={t('editor.moveUp')} onClick={() => move(index, -1)}>↑</Button>
            <Button variant="ghost" aria-label={t('editor.moveDown')} title={t('editor.moveDown')} onClick={() => move(index, 1)}>↓</Button>
            <Button variant="ghost" aria-label={t('editor.removeField')} title={t('editor.removeField')} onClick={() => removeField(index)}>×</Button>
          </span>
        </div>)}
      </div>
      <div className="memo-editor-more">
        <Button variant="ghost" onClick={addField}>+ {t('editor.addField')}</Button>
        {draft.note === null && <Button variant="ghost" onClick={() => { change({ ...draft, note: '' }); requestFocus('note') }}>+ {t('editor.addNote')}</Button>}
      </div>
      {draft.note !== null && <Section title={t('field.note')}>
        <TextArea data-memo-note rows={4} value={draft.note} placeholder={t('field.notePlaceholder')} onChange={event => change({ ...draft, note: event.target.value })} />
      </Section>}
      <Section title={t('field.tags')}>
        <Tags host={host} t={t} own={draft.tags} addLabel={t('tag.add')}
          onRemove={index => change({ ...draft, tags: draft.tags.filter((_, i) => i !== index) })}
          onAdd={tag => { if (!draft.tags.includes(tag)) change({ ...draft, tags: [...draft.tags, tag] }) }} />
      </Section>
    </div>
    <SurfaceStatus><span className={`memo-status${exit.armed ? ' is-warning' : ''}`}>{exit.armed ? t('editor.discardHint') : t('editor.keysHint')}</span></SurfaceStatus>
    <EditorFooter t={t} saving={saving} onCancel={exit.leave} onSave={() => void save()} />
  </div>
}

export function TextEditor({ frame, nav, db, host, t, commit }: ViewProps<Extract<Frame, { v: 'textEdit' }>>) {
  const record = frame.id ? db.records.find(item => item.id === frame.id) as MemoText | undefined : undefined
  const [text, setText] = useState(record?.text ?? '')
  const [tags, setTags] = useState<string[]>(record?.tags ?? [])
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const root = useRef<HTMLDivElement>(null)
  const dirty = text !== (record?.text ?? '') || JSON.stringify(tags) !== JSON.stringify(record?.tags ?? [])
  const exit = useDraftExit(host, dirty, nav.back)
  const save = async () => {
    if (saving) return
    if (!text.trim()) { setError(t('error.emptyText')); return }
    setSaving(true)
    try {
      const now = Date.now()
      if (record) {
        if (!await commit(replaceRecord(db, { ...record, text, tags, updated: now }))) return
        host.setUnsavedChanges?.(false)
        nav.back()
      } else {
        const id = newId('t')
        if (!await commit({ ...db, records: [...db.records, { id, type: 'text', text, tags, updated: now }] })) return
        host.setUnsavedChanges?.(false)
        nav.replace({ v: 'text', id, q: '' })
      }
      notifyMemo(host, t('toast.saved'), 'success')
    } finally {
      setSaving(false)
    }
  }
  const keys = useShortcuts({})
  useBackLayer(host, [root], keys.composingRef, true, exit.leave)
  return <div ref={root} className="memo-surface" tabIndex={-1} {...keys.handlers}>
    <SurfaceBreadcrumbs items={[{ label: t(record ? 'editor.editText' : 'editor.newText'), onClick: () => undefined }]} />
    {error && <SurfaceError><span role="alert">{error}</span></SurfaceError>}
    <div className="memo-body memo-page memo-text-editor-page">
      <TextArea variant="editor" autoFocus className="memo-text-editor" value={text} placeholder={t('editor.textPlaceholder')}
        onChange={event => { setText(event.target.value); setError(null); exit.disarm() }} />
      <Section title={t('field.tags')}>
        <Tags host={host} t={t} own={tags} addLabel={t('tag.add')}
          onRemove={index => { setTags(prev => prev.filter((_, i) => i !== index)); exit.disarm() }}
          onAdd={tag => { if (!tags.includes(tag)) { setTags(prev => [...prev, tag]); exit.disarm() } }} />
      </Section>
    </div>
    <SurfaceStatus><span className={`memo-status${exit.armed ? ' is-warning' : ''}`}>{exit.armed ? t('editor.discardHint') : t('editor.textKeysHint')}</span></SurfaceStatus>
    <EditorFooter t={t} saving={saving} onCancel={exit.leave} onSave={() => void save()} />
  </div>
}

function EditorFooter({ t, saving, onCancel, onSave }: { t: T; saving: boolean; onCancel(): void; onSave(): void }) {
  const actions: SurfaceActionDefinition[] = [
    { id: 'cancel', label: t('action.cancel'), shortcut: 'escape', run: onCancel },
    { id: 'save', label: t('action.save'), shortcut: 'mod+s', shortcutAliases: ['mod+enter'], disabled: saving, run: onSave },
  ]
  useSurfaceActions(actions)
  return <ActionBar>
    <SurfaceActionButton action={actions[0]} variant="ghost" onMouseDown={event => event.preventDefault()} />
    <SurfaceActionButton action={actions[1]} variant="primary" onMouseDown={event => event.preventDefault()} />
  </ActionBar>
}
