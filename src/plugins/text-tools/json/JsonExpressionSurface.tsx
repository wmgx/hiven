import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { PluginSurfaceProps } from '@hiven/plugin'
import { ActionBar, Button, SurfaceError, SurfaceHeaderField, SurfaceStatus, TextArea, TextInput } from '@hiven/plugin-ui'
import { evaluateJsonExpression, isJson, jsonCompact, JsonCoreError, jsonPrettify } from './jsonLight'
import '../style.css'

const LARGE_INPUT_THRESHOLD = 30_000
const MAX_QUICK_KEYS = 12
const IDENTIFIER_KEY = /^[A-Za-z_$][A-Za-z0-9_$]*$/

function describeOutputType(output: string, t: PluginSurfaceProps['t']): string {
  if (!output) return ''
  try {
    const parsed = JSON.parse(output) as unknown
    if (parsed === null) return t('expression.type.null')
    if (Array.isArray(parsed)) return t('expression.type.array', { count: parsed.length })
    if (typeof parsed === 'object') return t('expression.type.object', { count: Object.keys(parsed).length })
    if (typeof parsed === 'number') return t('expression.type.number')
    if (typeof parsed === 'boolean') return t('expression.type.boolean')
    return t('expression.type.string')
  } catch {
    return t('expression.type.string')
  }
}

function keyToPath(key: string): string {
  return IDENTIFIER_KEY.test(key) ? `.${key}` : `[${JSON.stringify(key)}]`
}

export function JsonExpressionSurface({ host, t, initialText }: PluginSurfaceProps) {
  const [clipboard] = useState(() => host.clipboard)
  const [text, setText] = useState(initialText ?? '')
  const [expression, setExpression] = useState('')
  const [debouncedLarge, setDebouncedLarge] = useState({ text: initialText ?? '', expression: '' })
  const showMessageRef = useRef(host.showMessage)
  const tRef = useRef(t)
  useLayoutEffect(() => {
    showMessageRef.current = host.showMessage
    tRef.current = t
  })
  useEffect(() => {
    let current = true
    if (!initialText) void clipboard.readText().then(value => {
      if (current && isJson(value)) setText(previous => previous || value)
    }).catch(() => { if (current) showMessageRef.current(tRef.current('expression.readFailed'), 'error') })
    return () => { current = false }
  }, [clipboard, initialText])

  const isLarge = text.length > LARGE_INPUT_THRESHOLD
  useEffect(() => {
    if (!isLarge) return
    const timer = window.setTimeout(() => setDebouncedLarge({ text, expression }), 120)
    return () => window.clearTimeout(timer)
  }, [expression, isLarge, text])

  const activeText = isLarge ? debouncedLarge.text : text
  const activeExpr = isLarge ? debouncedLarge.expression : expression

  const parsedPreview = useMemo(() => {
    const trimmed = activeText.trim()
    if (!trimmed) return { valid: false, paths: [] as string[] }
    try {
      const data = JSON.parse(trimmed) as unknown
      if (Array.isArray(data)) {
        const count = Math.min(data.length, 6)
        return { valid: true, paths: Array.from({ length: count }, (_, index) => `[${index}]`) }
      }
      if (data && typeof data === 'object') {
        return { valid: true, paths: Object.keys(data).slice(0, MAX_QUICK_KEYS).map(keyToPath) }
      }
      return { valid: true, paths: [] as string[] }
    } catch {
      return { valid: false, paths: [] as string[] }
    }
  }, [activeText])

  const result = useMemo(() => {
    if (!activeText.trim() || !activeExpr.trim()) return { output: '', error: '' }
    // Keep the existing expression syntax; expressions are entered by the user, never read from the clipboard.
    try { return { output: evaluateJsonExpression(activeText, activeExpr), error: '' } }
    catch (error) { return { output: '', error: t(error instanceof JsonCoreError ? `error.${error.code}` : 'error.expression') } }
  }, [activeText, activeExpr, t])

  const outputType = useMemo(() => describeOutputType(result.output, t), [result.output, t])

  const formatInput = () => {
    try { setText(jsonPrettify(text, 2, false)) } catch { /* Invalid JSON stays untouched. */ }
  }

  const minifyInput = () => {
    try { setText(jsonCompact(text)) } catch { /* Invalid JSON stays untouched. */ }
  }

  return <section className="json-expression-surface text-tools-converter">
    <SurfaceHeaderField><TextInput aria-label={t('expression.label')} placeholder={t('expression.placeholder')} value={expression} onChange={event => setExpression(event.target.value)} autoFocus data-plugin-surface-autofocus="sticky" /></SurfaceHeaderField>
    <SurfaceError>{result.error}</SurfaceError>
    <SurfaceStatus>{result.output ? t('base64.characters', { count: result.output.length }) : (parsedPreview.valid ? t('expression.ready') : '')}</SurfaceStatus>
    {parsedPreview.paths.length > 0 && (
      <div className="json-expr-keys" role="group" aria-label={t('expression.keys')}>
        {parsedPreview.paths.map((path) => (
          <button
            key={path}
            type="button"
            className={`json-expr-key-chip${expression.trim() === path ? ' is-active' : ''}`}
            onClick={() => setExpression(path)}
          >
            {path}
          </button>
        ))}
      </div>
    )}
    <div className="text-tools-converter-columns">
      <div className="json-expr-pane">
        <div className="json-expr-pane-head">
          <span>{t('expression.input')}</span>
          <div className="json-expr-pane-actions">
            <Button type="button" variant="ghost" disabled={!parsedPreview.valid} onClick={formatInput}>{t('expression.format')}</Button>
            <Button type="button" variant="ghost" disabled={!parsedPreview.valid} onClick={minifyInput}>{t('expression.minify')}</Button>
          </div>
        </div>
        <TextArea variant="editor" className="json-expr-editor" data-launcher-scrollable spellCheck={false} aria-label={t('expression.input')} value={text} onChange={event => setText(event.target.value)} />
      </div>
      <div className="json-expr-pane json-expr-pane--output">
        <div className="json-expr-pane-head">
          <span>{t('expression.output')}</span>
          {outputType && <span className="json-expr-type-badge">{outputType}</span>}
        </div>
        <TextArea variant="editor" className="json-expr-editor" data-launcher-scrollable readOnly aria-label={t('expression.output')} placeholder={t('expression.emptyResult')} value={result.output} />
      </div>
    </div>
    <ActionBar>{host.OutputActions && <host.OutputActions text={result.output} disabled={!!result.error} />}</ActionBar>
  </section>
}
