// Serialized into the nonce-protected script in each panel. Use browser APIs only.
export function panelKeys() {
  document.addEventListener?.('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.key !== 'F6' ||
        event.altKey || event.ctrlKey || event.metaKey) return;
    const groups = new Map<Element, HTMLElement>();
    const region = (node: Element) => node.closest('header,footer,section,fieldset,nav,aside,[role="toolbar"],.editor,.filters,.details,.sidebar') || document.body;
    document.querySelectorAll<HTMLElement>('button,input,textarea,select,[tabindex="0"]').forEach(node => {
      const area = region(node);
      if (!groups.has(area) && !node.matches(':disabled') && node.getClientRects().length) groups.set(area, node);
    });
    if (!groups.size) return;
    event.preventDefault();
    const current = [...groups.keys()].indexOf(region(document.activeElement || document.body));
    const next = current < 0 ? (event.shiftKey ? groups.size - 1 : 0) :
      (current + (event.shiftKey ? -1 : 1) + groups.size) % groups.size;
    [...groups.values()][next].focus();
  });
}
