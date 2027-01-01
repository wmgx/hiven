import { format as sqlFormat } from 'sql-formatter'
import { compactSql, layoutCss } from './lexical.ts'
import { formatXml } from './xml.ts'

export type FormatterLanguage = 'sql' | 'css' | 'xml'
export type FormatterOperation = 'format' | 'compact'

/** MySQL first (`#` comments, backticks), then PostgreSQL (`::`, `->>`, `$1`), then standard SQL. */
const SQL_DIALECTS = ['mysql', 'postgresql', 'sql'] as const

function formatSql(text: string): string {
  let lastError: unknown
  for (const language of SQL_DIALECTS) {
    try { return sqlFormat(text, { language }) } catch (error) { lastError = error }
  }
  throw lastError
}

export function formatText(language: FormatterLanguage, operation: FormatterOperation, text: string): string {
  if (language === 'sql') return operation === 'format' ? formatSql(text) : compactSql(text)
  if (language === 'css') return layoutCss(text, operation === 'compact')
  return formatXml(text, operation)
}

export function formatterErrorMessage(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n', 1)[0]
}
