import { state, session, send } from './state.js';
import { endJump, renderCommits, renderVisibleCommits } from './virtualList.js';
import { renderDetails } from './detailsPane.js';
import { paintGraph } from './graphRenderer.js';
import { expandedRuns } from './filterBar.js';

function resetSelection() {
  if (state.selected) {
    session.detailRequest++;
    send({ type: 'cancelDetails' });
  }
  session.selectedHashes = [];
  session.selectionAnchor = null;
  state.selected = null;
  state.compare = null;
  state.details = null;
}

function clearSelection() {
  endJump(true);
  resetSelection();
  renderCommits();
  renderDetails();
}

function selectRow(hash, keyboard = false) {
  const single = session.selectedHashes.length <= 1;
  session.selectedHashes = [hash];
  session.selectionAnchor = hash;
  state.compare = null;
  select(hash, keyboard, single);
}

function select(hash, keyboard = false, reuseRows = false) {
  endJump(true);
  const previous = state.selected;
  state.selected = hash;
  session.containing = undefined;
  const row = state.commits[session.positions.get(hash)];
  if (row) state.details = { hash, author: row.author, email: row.email, date: row.date, parents: row.parents, message: row.subject };
  else if (previous !== hash) state.details = null;
  const selection = session.selectedHashes.length > 1 && [...session.selectedHashes].sort((a, b) => session.positions.get(a) - session.positions.get(b));
  send({ type: 'select', request: ++session.detailRequest, hash, ...(selection ? { selection } : {}), ...(keyboard ? { keyboard } : {}), ...(state.compare ? { compare: state.compare } : {}) });
  if (reuseRows) {
    // Only multi-selection changes the context menu of an existing row.
    if (previous !== hash) {
      session.visibleRows.get(session.positions.get(previous))?.setAttribute('aria-selected', 'false');
      session.visibleRows.get(session.positions.get(previous))?.classList.remove('selected');
      session.visibleRows.get(session.positions.get(hash))?.setAttribute('aria-selected', 'true');
      session.visibleRows.get(session.positions.get(hash))?.classList.add('selected');
      paintGraph();
    }
    if (keyboard) renderVisibleCommits();
  } else renderCommits();
  renderDetails();
}
function setCompare(hash) {
  state.compare = hash;
  if (!hash) session.selectedHashes = state.selected ? [state.selected] : [];
  if (state.selected) select(state.selected);
  else { renderCommits(); renderDetails(); }
}

function project(extra = []) {
  state.commits = window.collapseRows(session.rawRows, new Set([...session.selectedHashes, state.headHash, ...extra]), expandedRuns);
}

export { clearSelection, resetSelection, selectRow, project, select, setCompare };
