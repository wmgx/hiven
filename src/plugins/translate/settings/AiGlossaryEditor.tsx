import { useEffect, useState } from 'react'
import { Button, ValueChip, TextInput, SurfaceError, SurfaceStatus, useShortcuts } from '@hiven/plugin-ui'
import type { AiGlossary } from './model'
import { GLOSSARY_LANGUAGES, GLOSSARY_LIMITS, validateAiGlossary } from '../ai/glossary'

type GlossaryDraft = { targetLang: string; entries: Array<{ source: string; target: string }> }

function draftFromSaved(saved?: AiGlossary): GlossaryDraft {
  return {
    targetLang: typeof saved?.targetLang === 'string' ? saved.targetLang : '',
    entries: Array.isArray(saved?.entries) ? saved.entries.map((entry) => ({
      source: typeof entry?.source === 'string' ? entry.source : '',
      target: typeof entry?.target === 'string' ? entry.target : '',
    })) : [],
  }
}

/** Mounted by profile ID so unsaved entries cannot follow a different profile. */
export function AiGlossaryEditor({ saved, onCommit, t }: {
  saved?: AiGlossary
  onCommit: (value: AiGlossary | undefined) => void
  t: (key: string) => string
}) {
  const [draft, setDraft] = useState(() => draftFromSaved(saved))
  const [message, setMessage] = useState('')
  const [undo, setUndo] = useState<GlossaryDraft | null>(null)
  useEffect(() => { if (!undo) return; const timer = window.setTimeout(() => setUndo(null), 5000); return () => window.clearTimeout(timer) }, [undo])
  const edit = (next: GlossaryDraft, validateBlank = true) => {
    setDraft(next)
    if (!validateBlank) {
      setMessage('')
      return
    }
    const checked = validateAiGlossary(next.entries.length ? next : undefined)
    if (!checked.ok) { setMessage(t(`ai.glossary.error.${checked.issue.code}`).replace('{row}', String(checked.issue.row ?? ''))); return }
    try { onCommit(checked.value); setMessage('') } catch { setMessage(t('ai.glossary.saveFailed')) }
  }
  const remove = (index: number) => { setUndo(draft); edit({ ...draft, entries: draft.entries.filter((_, row) => row !== index) }) }
  const languageOptions = [
    { value: '', label: t('ai.glossary.chooseLanguage') },
    ...GLOSSARY_LANGUAGES.map((value) => ({ value, label: t(`language.${value}`) })),
  ]
  if (draft.targetLang && !GLOSSARY_LANGUAGES.some((value) => value === draft.targetLang)) {
    languageOptions.push({ value: draft.targetLang, label: t('ai.savedUnavailable').replace('{value}', draft.targetLang) })
  }
  const keys = useShortcuts({
    'mod+backspace': event => {
      const row = (event.target as HTMLElement).closest<HTMLElement>('[data-glossary-row]')
      if (!row) return false
      remove(Number(row.dataset.glossaryRow))
    },
  })

  return (
    <section className="translate-glossary-editor" aria-label={t('ai.glossary.title')} {...keys.handlers}>
      <SurfaceError>{message}</SurfaceError>
      {undo && <SurfaceStatus>{t('ai.glossary.deleted')} · <Button type="button" variant="ghost" onClick={() => { edit(undo); setUndo(null) }}>{t('ai.glossary.undo')}</Button></SurfaceStatus>}
      <header className="translate-glossary-editor__head">
        <h3>{t('ai.glossary.title')}</h3>
        <p>{t('ai.glossary.privacy')}</p>
      </header>
      <div className="translate-glossary-editor__card">
        <div className="translate-ai-settings__row">
          <span className="translate-ai-settings__label">{t('ai.glossary.targetLanguage')}</span>
          <ValueChip label={t('ai.glossary.targetLanguage')} hideLabel value={draft.targetLang} options={languageOptions} onChange={(next) => edit({ ...draft, targetLang: String(next) })} />
        </div>
        <div className="translate-glossary-editor__entries">
          {draft.entries.length === 0 ? (
            <div className="translate-glossary-editor__empty">{t('ai.glossary.empty')}</div>
          ) : (
            <>
              <div className="translate-glossary-editor__cols" aria-hidden="true">
                <span>{t('ai.glossary.sourceCol')}</span>
                <span>{t('ai.glossary.targetCol')}</span>
                <span />
              </div>
              {draft.entries.map((entry, index) => (
                <div key={index} className="translate-glossary-editor__row" data-glossary-row={index}>
                  <TextInput
                    aria-label={t('ai.glossary.source').replace('{row}', String(index + 1))}
                    placeholder={t('ai.glossary.sourceCol')}
                    value={entry.source}
                    onChange={(event) => edit({ ...draft, entries: draft.entries.map((item, row) => row === index ? { ...item, source: event.currentTarget.value } : item) })}
                  />
                  <TextInput
                    aria-label={t('ai.glossary.target').replace('{row}', String(index + 1))}
                    placeholder={t('ai.glossary.targetCol')}
                    value={entry.target}
                    onChange={(event) => edit({ ...draft, entries: draft.entries.map((item, row) => row === index ? { ...item, target: event.currentTarget.value } : item) })}
                  />
                  <button
                    type="button"
                    className="translate-glossary-editor__remove"
                    aria-label={t('ai.glossary.removeRow').replace('{row}', String(index + 1))}
                    onClick={() => remove(index)}
                  >
                    {t('ai.glossary.remove')}
                  </button>
                </div>
              ))}
            </>
          )}
        </div>
        <div className="translate-glossary-editor__actions">
          <Button type="button" disabled={draft.entries.length >= GLOSSARY_LIMITS.entries} onClick={() => edit({ ...draft, entries: [...draft.entries, { source: '', target: '' }] }, false)}>{t('ai.glossary.add')}</Button>
          {draft.entries.length > 0 && (
            <button
              type="button"
              className="translate-glossary-editor__clear"
              onClick={() => { setUndo(draft); edit({ targetLang: draft.targetLang, entries: [] }) }}
            >
              {t('ai.glossary.clear')}
            </button>
          )}
        </div>
      </div>
    </section>
  )
}
