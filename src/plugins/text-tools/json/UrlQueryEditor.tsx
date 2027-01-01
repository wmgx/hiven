import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { getPluginHostSdk, type PluginSurfaceProps } from '@hiven/plugin'
import { Button, EmptyState, IconButton, SearchField, SurfaceError, SurfaceStatus, TextInput } from '@hiven/plugin-ui'
import { PlusIcon, SparklesIcon, Trash2Icon } from 'lucide-react'
import { addUrlParameter, editUrlParameter, parseUrlQuery, removeUrlParameter, UrlQueryError } from './urlQueryCore'

type Props = Pick<PluginSurfaceProps, 'host'> & { value: string; onChange: (value: string) => void; t: PluginSurfaceProps['t']; disabled?: boolean }

export function UrlQueryEditor({ host, value, onChange, t, disabled }: Props) {
  const [search, setSearch] = useState('')
  const currentRef = useRef(value)
  useLayoutEffect(() => {
    currentRef.current = value
  })
  const parsed = useMemo(() => {
    if (!value.trim()) return { value: null, error: null }
    try { return { value: parseUrlQuery(value), error: null } }
    catch (error) { return { value: null, error: error instanceof UrlQueryError ? error.code : 'urlRequired' } }
  }, [value])
  const tracking = useMemo(() => {
    if (!parsed.value || !parsed.value.base) return null
    const cleaned = getPluginHostSdk().kits.textTransforms.cleanTrackedUrl(value)
    if (!cleaned.ok || !cleaned.changed) return null
    return { url: cleaned.url, keys: new Set(cleaned.removed.map((key) => key.toLowerCase())), count: cleaned.removed.length }
  }, [parsed.value, value])
  const [failure, setFailure] = useState<{ source: string; code: string } | null>(null)
  const needle = search.trim().toLocaleLowerCase()
  const parameters = parsed.value?.parameters
    .map((parameter, index) => ({ parameter, index }))
    .filter(({ parameter }) => !needle || parameter.key.toLocaleLowerCase().includes(needle) || parameter.value.toLocaleLowerCase().includes(needle)) ?? []

  const update = (change: () => string) => {
    try {
      const next = change()
      setFailure(null)
      onChange(next)
    } catch (error) {
      setFailure({ source: value, code: error instanceof UrlQueryError ? error.code : 'urlInvalidText' })
    }
  }

  const removeAt = (index: number) => {
    const before = value
    update(() => {
      const after = removeUrlParameter(before, index)
      host.showToast(t('urlQuery.deleted'), 'info', {
        duration: 5000,
        action: {
          label: t('urlQuery.undo'),
          onClick: () => {
            if (currentRef.current === after) onChange(before)
            else host.showMessage(t('urlQuery.changed'), 'error')
          },
        },
      })
      return after
    })
  }

  const cleanTracking = () => {
    if (!tracking) return
    const before = value
    const after = tracking.url
    const count = tracking.count
    onChange(after)
    host.showToast(t('urlQuery.cleaned', { count }), 'success', {
      duration: 5000,
      action: {
        label: t('urlQuery.undo'),
        onClick: () => {
          if (currentRef.current === after) onChange(before)
          else host.showMessage(t('urlQuery.changed'), 'error')
        },
      },
    })
  }

  return (
    <div className="jt-url-query">
      <SurfaceError>{failure?.source === value ? t(`error.${failure.code}`) : value && !parsed.value ? t(`error.${parsed.error}`) : null}</SurfaceError>
      <SurfaceStatus>
        {parsed.value ? t('urlQuery.parameters', { count: parsed.value.parameters.length }) : ''}
      </SurfaceStatus>
      {!value.trim() ? (
        <EmptyState title={t('urlQuery.emptyTitle')} hint={t('urlQuery.emptyHint')} />
      ) : parsed.value && (
        <section className="jt-url-query-section" aria-label={t('urlQuery.parameters', { count: parsed.value.parameters.length })}>
          {(parsed.value.base || parsed.value.fragment) && (
            <div className="jt-url-query-meta">
              {parsed.value.base && (
                <div className="jt-url-query-meta-item" title={parsed.value.base}>
                  <span className="jt-url-query-meta-label">{t('urlQuery.base')}</span>
                  <code>{parsed.value.base}</code>
                </div>
              )}
              {parsed.value.fragment && (
                <div className="jt-url-query-meta-item" title={parsed.value.fragment}>
                  <span className="jt-url-query-meta-label">{t('urlQuery.hash')}</span>
                  <code>{parsed.value.fragment}</code>
                </div>
              )}
            </div>
          )}
          <div className="jt-url-query-toolbar">
            <div className="jt-url-query-heading">
              <h2>{t('urlQuery.parameters', { count: parsed.value.parameters.length })}</h2>
              {tracking && (
                <Button type="button" variant="ghost" className="jt-url-query-clean" disabled={disabled} onClick={cleanTracking}>
                  <SparklesIcon size={13} />
                  {t('urlQuery.cleanTracking', { count: tracking.count })}
                </Button>
              )}
            </div>
            <SearchField className="jt-url-query-search" value={search} aria-label={t('urlQuery.search')} placeholder={t('urlQuery.search')} onChange={(event) => setSearch(event.currentTarget.value)} />
          </div>
          <div className="jt-url-query-table" data-launcher-scrollable>
            <div className="jt-url-query-columns" aria-hidden="true">
              <span />
              <span>{t('urlQuery.nameColumn')}</span>
              <span>{t('urlQuery.valueColumn')}</span>
              <span />
            </div>
            <div className="jt-url-query-rows">
              {parameters.map(({ parameter, index }) => {
                const isTracking = Boolean(tracking?.keys.has(parameter.key.toLowerCase()))
                return (
                  <div className={`jt-url-query-row${isTracking ? ' is-tracking' : ''}`} key={index}>
                    <span className="jt-url-query-index" aria-hidden="true">{index + 1}</span>
                    <div className="jt-url-query-key-cell">
                      <TextInput value={parameter.key} disabled={disabled} aria-label={t('urlQuery.key', { index: index + 1 })} placeholder={t('urlQuery.keyPlaceholder')} onChange={(event) => update(() => editUrlParameter(value, index, 'key', event.currentTarget.value))} />
                      {isTracking && <span className="jt-url-query-tracking-pill">{t('urlQuery.trackingTag')}</span>}
                    </div>
                    <TextInput className="jt-url-query-value" value={parameter.value} disabled={disabled} aria-label={t('urlQuery.value', { index: index + 1 })} placeholder={t(parameter.hasEquals ? 'urlQuery.emptyValue' : 'urlQuery.noEquals')} onChange={(event) => update(() => editUrlParameter(value, index, 'value', event.currentTarget.value))} />
                    <div className="jt-url-query-actions">
                      <IconButton type="button" className="jt-url-query-remove" disabled={disabled} label={t('urlQuery.remove', { index: index + 1 })} onClick={() => removeAt(index)}><Trash2Icon size={14} /></IconButton>
                    </div>
                    {!parameter.validEncoding ? <span className="jt-url-query-encoding">{t('urlQuery.invalidEncoding')}</span> : null}
                  </div>
                )
              })}
              {parameters.length === 0 ? <p className="jt-url-query-empty">{t(needle ? 'urlQuery.noMatches' : 'urlQuery.empty')}</p> : null}
            </div>
          </div>
          <Button className="jt-url-query-add" type="button" variant="ghost" disabled={disabled} onClick={() => { setSearch(''); update(() => addUrlParameter(value)) }}><PlusIcon size={14} />{t('urlQuery.add')}</Button>
        </section>
      )}
    </div>
  )
}
