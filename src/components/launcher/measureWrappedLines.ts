export function lineHeightOf(style: CSSStyleDeclaration): number {
  return parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.2
}

/** Lines `text` would wrap to inside `field`, measured with the field's own font and width. */
export function measureWrappedLines(field: HTMLElement, text: string): number {
  // Fast-path before any synchronous DOM layout measurement: explicit line breaks
  // or very long strings always exceed the 4-line inline threshold.
  if (text.includes('\n') || text.includes('\r') || text.length > 1200) {
    return 5
  }
  const style = getComputedStyle(field)
  const lineHeight = lineHeightOf(style)
  const measure = document.createElement('div')
  const width = field.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight)
  Object.assign(measure.style, { position: 'absolute', visibility: 'hidden', font: style.font,
    letterSpacing: style.letterSpacing, width: `${width}px`, lineHeight: `${lineHeight}px`,
    whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' })
  measure.textContent = text
  document.body.append(measure)
  const lines = Math.round(measure.getBoundingClientRect().height / lineHeight)
  measure.remove()
  return lines
}
