import { el, refSearch, t, icon, button } from './dom.js';
import { send, session, state } from './state.js';
import { renderRefs } from './sidebar.js';
import { query } from './filterBar.js';
import { presentationMenu, showPresentation } from './toolbar.js';
import { clearSelection } from './selection.js';

const app = el('main', 'app');
const error = el('div', 'error');
error.setAttribute('role', 'alert');
const layout = el('div', 'layout');
const sidebar = el('aside', 'sidebar');
refSearch.type = 'search';
refSearch.value = '';
refSearch.placeholder = t('Branch or tag');
refSearch.setAttribute('aria-label', t('Branch or tag'));
const refSearchBox = el('div', 'ref-search');
refSearchBox.append(icon('search'), refSearch, button('+', t('Add Worktree…'), () => send({ type: 'worktree' }), 'text-button'));
const refTree = el('div', 'ref-tree');
sidebar.append(refSearchBox, refTree);

refSearch.addEventListener('input', () => {
  clearTimeout(session.refSearchTimer);
  const refs = state.refs;
  if (refSearch.value && (refs.local?.length || 0) + (refs.remote?.length || 0) + (refs.tags?.length || 0) > 500)
    session.refSearchTimer = setTimeout(renderRefs, 100);
  else renderRefs();
});
const center = el('section', 'history');
const detailsPanel = el('aside', 'details');
function splitter(panel, side, label) {
  const handle = el('div', 'splitter');
  handle.tabIndex = 0;
  handle.setAttribute('role', 'separator');
  handle.setAttribute('aria-orientation', 'vertical');
  handle.setAttribute('aria-label', label);
  function maxWidth() {
    const other = side === 'left' ? detailsPanel : sidebar;
    return Math.max(0, layout.getBoundingClientRect().width - other.getBoundingClientRect().width - 128);
  }
  function resize(width, max = maxWidth()) {
    const min = Math.min(120, max);
    layout.style.setProperty(side === 'left' ? '--sidebar-width' : '--details-width', `${Math.round(Math.max(min, Math.min(max, width)))}px`);
  }
  let drag;
  handle.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    drag = { max: maxWidth(), x: event.clientX, width: panel.getBoundingClientRect().width, id: event.pointerId };
    handle.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  handle.addEventListener('pointermove', event => {
    if (drag && event.pointerId === drag.id) resize(drag.width + (event.clientX - drag.x) * (side === 'left' ? 1 : -1), drag.max);
  });
  handle.addEventListener('pointerup', () => { drag = undefined; });
  handle.addEventListener('pointercancel', () => { drag = undefined; });
  handle.addEventListener('lostpointercapture', () => { drag = undefined; });
  handle.addEventListener('keydown', event => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const direction = event.key === 'ArrowRight' ? 1 : -1;
    resize(panel.getBoundingClientRect().width + direction * (side === 'left' ? 10 : -10));
    event.preventDefault();
  });
  return handle;
}
const detailsSplitter = splitter(detailsPanel, 'right', t('Resize details panel'));
layout.append(sidebar, splitter(sidebar, 'left', t('Resize branches panel')), center, detailsSplitter, detailsPanel);
window.addEventListener('keydown', event => {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
    event.preventDefault();
    query.focus();
    return;
  }
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
  if (!presentationMenu.hidden) {
    event.preventDefault();
    return showPresentation(false);
  }
  if (!session.selectedHashes.length) return;
  if (event.target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName)) return;
  if (document.body.querySelector('dialog[open], [aria-modal="true"]:not([hidden]), [aria-haspopup][aria-expanded="true"], :popover-open')) return;
  event.preventDefault();
  clearSelection();
});
app.append(error, layout);
document.body.append(app);

export { sidebar, center, error, refTree, app, detailsPanel, detailsSplitter };
