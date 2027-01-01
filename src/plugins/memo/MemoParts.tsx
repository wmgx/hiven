import { Fragment, useCallback, useRef, useState, type ReactNode, type RefObject } from 'react'
import { ChevronDown } from 'lucide-react'
import { ActionBar, Button, CopyIconButton, Menu, ShortcutKey, SurfaceActionButton, TextInput, useImeKeyboard, useLocalEscapeLayer, useSurfaceActions, type MenuItemSpec, type SurfaceActionDefinition } from '@hiven/plugin-ui'
import type { Host, T } from './useMemoHelpers'

export type { Host, T } from './useMemoHelpers'

/** Mark every occurrence of the query words, case-insensitively. */
export function Hl({ text, words }: { text: string; words: string[] }) {
  if (!words.length || !text) return <>{text}</>
  const lower = text.toLowerCase()
  const marked = new Array<boolean>(text.length).fill(false)
  for (const word of words) {
    for (let at = lower.indexOf(word); at >= 0; at = lower.indexOf(word, at + word.length)) marked.fill(true, at, at + word.length)
  }
  const parts: Array<{ text: string; on: boolean }> = []
  for (let i = 0; i < text.length; i++) {
    const last = parts[parts.length - 1]
    if (last && last.on === marked[i]) last.text += text[i]
    else parts.push({ text: text[i], on: marked[i] })
  }
  return <>{parts.map((part, i) => part.on ? <mark key={i}>{part.text}</mark> : <Fragment key={i}>{part.text}</Fragment>)}</>
}

export function CopyButton({ label, copy }: { label: string; copy: () => Promise<void> }) {
  return <CopyIconButton className="memo-copy" label={label} copy={copy} />
}

export type FooterAction = SurfaceActionDefinition

function assignButtonRef(ref: RefObject<HTMLButtonElement | null>, node: HTMLButtonElement | null) {
  ;(ref as { current: HTMLButtonElement | null }).current = node
}

/** Footer actions plus the ⌘K menu; when `host.OutputActions` and `outputText` are provided,
 * delegates primary Copy / ⇧↵ Paste / ⌘K More directly to the unified host OutputActions SDK. */
export function Footer({ actions, menu, menuRef, t, host, outputText }: {
  actions: FooterAction[]
  menu: MenuItemSpec[]
  menuRef: RefObject<HTMLButtonElement | null>
  t: T
  host?: Host
  outputText?: () => string | null
}) {
  const [triggerEl, setTriggerEl] = useState<HTMLButtonElement | null>(null)
  const openMenu = useCallback(() => {
    triggerEl?.click()
  }, [triggerEl])
  const useOutputActions = Boolean(host?.OutputActions && outputText)
  const more: SurfaceActionDefinition | undefined = !useOutputActions && menu.length ? {
    id: 'more', label: t('action.more'), shortcut: 'mod+k', run: openMenu,
  } : undefined
  useSurfaceActions(more ? [...actions, more] : actions)
  if (useOutputActions && host?.OutputActions && outputText) {
    const outputMore = menu.map(item => ({
      id: item.key,
      label: item.label,
      danger: item.danger,
      disabled: item.disabled,
      run: () => item.onSelect?.(),
    }))
    return <ActionBar>
      {actions.map(action => <SurfaceActionButton key={action.id} action={action} variant="ghost" onMouseDown={event => event.preventDefault()} />)}
      <host.OutputActions text={outputText} more={outputMore} />
    </ActionBar>
  }
  return <ActionBar>
    {actions.map((action, index) => <SurfaceActionButton key={action.id} action={action} variant={index === 0 ? 'primary' : 'ghost'} onMouseDown={event => event.preventDefault()} />)}
    {menu.length > 0 && <Menu align="end" items={menu}
      trigger={<Button ref={(node) => { setTriggerEl(node); assignButtonRef(menuRef, node) }} variant="ghost" onMouseDown={event => event.preventDefault()}>{more!.label}<ShortcutKey shortcut={more!.shortcut} /><ChevronDown size={12} aria-hidden="true" /></Button>} />}
  </ActionBar>
}

export function Tags({ host, own, shared, sharedHint, onRemove, onAdd, addLabel, t }: {
  host: Host; own: string[]; shared?: string[]; sharedHint?: string; onRemove?: (index: number) => void; onAdd?: (tag: string) => void; addLabel: string; t: T
}) {
  const [adding, setAdding] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const ime = useImeKeyboard()
  // Esc in the tag field closes the field, not the page.
  useLocalEscapeLayer({ open: adding, triggerRef: input, popupRef: input, owner: host.deliveryFeedbackOwner, composingRef: ime.isImeComposingRef, onDismiss: () => setAdding(false) })
  return <div className="memo-tags">
    {shared?.map(tag => <span key={`s-${tag}`} className="memo-chip is-shared" title={sharedHint}>{tag}</span>)}
    {own.map((tag, index) => <span key={`o-${tag}`} className="memo-chip">{tag}
      {onRemove && <Button type="button" variant="ghost" aria-label={t('tag.remove', { tag })} onClick={() => onRemove(index)}>×</Button>}</span>)}
    {onAdd && (adding
      ? <TextInput ref={input} autoFocus className="memo-tag-input" placeholder={t('tag.placeholder')}
        onCompositionStart={ime.onCompositionStart} onCompositionEnd={ime.onCompositionEnd}
        onBlur={() => { ime.onBlur(); setAdding(false) }}
        onKeyDown={event => {
          if (ime.shouldIgnoreKeyDown(event)) return
          if (event.key === 'Enter') {
            event.preventDefault(); event.stopPropagation()
            const tag = event.currentTarget.value.trim()
            if (tag) { onAdd(tag); event.currentTarget.value = '' }
          }
        }} />
      : <Button type="button" variant="ghost" className="memo-add" onClick={() => setAdding(true)}>+ {addLabel}</Button>)}
  </div>
}

export function Section({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return <section className="memo-section"><header>{title}{action}</header>{children}</section>
}
