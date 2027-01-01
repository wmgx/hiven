type Layer = {
  trigger: HTMLElement
  popup: HTMLElement
  isCurrent: () => boolean
  isComposing: () => boolean
  dismiss: () => void
}

const layers = new WeakMap<HTMLElement, Layer>()
const activeLayers = new Set<Layer>()

/** True when a higher-priority portal overlay or Monaco find/suggest widget owns Escape. */
export function hasOpenHostOverlay(event?: KeyboardEvent): boolean {
  if (typeof document === 'undefined') return false
  if (document.querySelector('[role="dialog"][data-open], [role="alertdialog"][data-open], [role="tooltip"][data-open], [role="menu"][data-open], .hiven-value-menu')) {
    return true
  }
  const openSelect = Array.from(
    document.querySelectorAll('.hiven-ui-select-menu[data-open], .hiven-ui-combobox-menu[data-open]'),
  ).some((popup) => popup.getClientRects().length > 0 && getComputedStyle(popup).visibility === 'visible')
  if (openSelect) return true

  const target = (event?.target instanceof Element ? event.target : null) ?? document.activeElement
  const monaco = target instanceof Element ? target.closest('.monaco-editor') : null
  if (monaco?.querySelector('.find-widget.visible, .suggest-widget.visible')) return true
  return false
}

/** A local popup declaration, never a window keyboard subscription. */
export function registerLocalEscapeLayer(layer: Layer): () => void {
  layers.set(layer.trigger, layer)
  layers.set(layer.popup, layer)
  activeLayers.add(layer)
  return () => {
    if (layers.get(layer.trigger) === layer) layers.delete(layer.trigger)
    if (layers.get(layer.popup) === layer) layers.delete(layer.popup)
    activeLayers.delete(layer)
  }
}

function visible(element: HTMLElement): boolean {
  if (!element.isConnected || !element.getClientRects().length) return false
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (node.hidden || node.inert || node.getAttribute('aria-hidden') === 'true') return false
    const style = node.ownerDocument.defaultView?.getComputedStyle(node)
    if (style?.display === 'none' || style?.visibility === 'hidden' || style?.visibility === 'collapse') return false
  }
  return true
}

function triggerLayerDismiss(event: KeyboardEvent, layer: Layer): boolean {
  // Composition owns Escape; don't dismiss the popup or let the host leave.
  if (event.isComposing || event.keyCode === 229 || layer.isComposing()) return true
  event.preventDefault()
  event.stopPropagation()
  if (layers.get(layer.trigger) === layer) layers.delete(layer.trigger)
  if (layers.get(layer.popup) === layer) layers.delete(layer.popup)
  activeLayers.delete(layer)
  layer.dismiss()
  return true
}

/** Only the active host's own focused, visible inline popup can take this Escape. */
export function consumeLocalEscapeLayer(event: KeyboardEvent, scope: HTMLElement | null): boolean {
  if (!scope || event.key !== 'Escape' || event.defaultPrevented) return false
  const focused = scope.ownerDocument.activeElement
  const focusInScope = Boolean(focused && scope.contains(focused))
  const shell = typeof scope.closest === 'function' ? scope.closest('.surface-chrome') : null
  const focusInShellChrome = Boolean(
    focused && shell && shell.contains(focused)
    && typeof focused.closest === 'function'
    && Boolean(focused.closest('.surface-chrome-header, .surface-shell-footer')),
  )

  if (focusInScope && focused && event.target === focused) {
    for (let node: Element | null = focused; node && node !== scope; node = node.parentElement) {
      const layer = layers.get(node as HTMLElement)
      if (!layer || !layer.isCurrent() || !scope.contains(layer.trigger) || !scope.contains(layer.popup)
        || !visible(layer.trigger) || !visible(layer.popup)) continue
      return triggerLayerDismiss(event, layer)
    }
  }

  // SurfaceShell portals breadcrumbs/header/footer outside .surface-chrome-body;
  // allow page-level local escape layers registered inside scope to still unwind first.
  if (focusInShellChrome) {
    const candidates = [...activeLayers].reverse()
    for (const layer of candidates) {
      if (!layer.isCurrent() || !scope.contains(layer.trigger) || !scope.contains(layer.popup)) continue
      if (!visible(layer.trigger) || !visible(layer.popup)) continue
      return triggerLayerDismiss(event, layer)
    }
  }
  return false
}
