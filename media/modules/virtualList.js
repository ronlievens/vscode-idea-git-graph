import { el, icon, t, context, button, relativeDate, timestamp } from './dom.js';
import { commitList, pageStatus, retry, older, activity, jumpBanner, jumpLabel, updateTimeline, sentinel } from './history.js';
import { session, state, send } from './state.js';
import { app } from './layout.js';
import { showError } from './sidebar.js';
import { project, select, clearSelection, selectRow } from './selection.js';
import { prepareGraph, canvas, renderGraphRow, paintGraph } from './graphRenderer.js';
import { expandedRuns, query } from './filterBar.js';
import { options } from './toolbar.js';
import { filesPane } from './detailsPane.js';

function viewportPageSize() {
  return Math.min(250, Math.max(50, Math.ceil(commitList.clientHeight / rowHeight * 2.5)));
}

function loadMore() {
  if (session.pendingJump || !state.hasMore || !pageStatus.hidden || session.filterTimer !== undefined) return;
  retry.hidden = true;
  older.hidden = true;
  pageStatus.hidden = false;
  send({ type: 'loadMore', loaded: (session.rawRows || state.commits).length, pageSize: viewportPageSize() });
}
function checkBottom(scrolled = false) {
  if (activity.active) return;
  if (scrolled && session.windowOffset && commitList.scrollTop < 150 && pageStatus.hidden && !session.pendingJump && session.filterTimer === undefined) {
    pageStatus.hidden = false;
    send({ type: 'loadMore', previous: true, loaded: (session.rawRows || state.commits).length });
    return;
  }
  if (!state.hasMore || !retry.hidden || !pageStatus.hidden) return;
  const { clientHeight, scrollHeight, scrollTop } = commitList;
  if (!clientHeight) return;
  if ((!session.rawRows && scrollHeight <= clientHeight) || (scrolled && scrollTop + clientHeight >= scrollHeight - 150)) loadMore();
}
const overscan = 10;

let visibleEnd = -1;
let scrollFrame = 0;
function refBadge(refs) {
  const locals = [], remotes = [], tags = [];
  for (const ref of refs) {
    const group = ref.startsWith('refs/tags/') ? tags : ref.startsWith('refs/remotes/') ? remotes : locals;
    group.push(ref.replace(/^refs\/(heads|remotes|tags)\//, ''));
  }
  const badge = el('span', 'ref-badge commit-refs');
  badge.title = refs.join('\n');
  if (locals.length || remotes.length) {
    const first = locals.includes(state.refs.head) ? state.refs.head : locals[0] || remotes[0];
    const extra = locals.length + remotes.length - 1;
    const synced = locals.length === 1 && remotes.length === 1 && remotes[0].slice(remotes[0].indexOf('/') + 1) === first;
    const label = synced ? remotes[0].split('/')[0] + ' & ' + first : first + (extra ? ' +' + extra : '');
    badge.append(icon('git-branch'), el('span', 'ref-name-text', label));
  }
  if (tags.length) {
    badge.append(icon('tag'));
    if (!locals.length && !remotes.length) badge.append(el('span', 'ref-name-text', tags[0] + (tags.length > 1 ? ' +' + (tags.length - 1) : '')));
  }
  return badge;
}
const jumpTip = el('div', 'jump-tip');
jumpTip.hidden = true;
jumpTip.setAttribute('role', 'tooltip');
let flashHash, jumpSequence = 0;

function endJump(cancel = false) {
  if (cancel && session.pendingJump) send({ type: 'cancelJump', jumpId: session.pendingJump.jumpId });
  session.pendingJump = undefined;
  jumpBanner.hidden = true;
}
function jumpProgress(count) {
  jumpLabel.textContent = t('Loading history to jump to {hash}… ({count} commits loaded)', {
    hash: session.pendingJump.hash.slice(0, 8), count: count.toLocaleString()
  });
  jumpBanner.hidden = false;
}
function scrollToCommit(hash) {
  jumpTip.hidden = true;
  endJump(true);
  showError('');
  if (session.rawRows && !session.positions.has(hash) && session.rawRows.some(row => row.hash === hash)) {
    project([hash]);
    prepareGraph();
    renderCommits();
  }
  const index = session.positions.get(hash);
  if (index === undefined) {
    pageStatus.hidden = retry.hidden = true;
    session.pendingJump = { hash, jumpId: ++jumpSequence };
    jumpProgress(state.commits.length);
    send({ type: 'jump', ...session.pendingJump });
    return;
  }
  session.selectedHashes = [hash];
  session.selectionAnchor = flashHash = hash;
  state.compare = null;
  select(hash);
  const top = Math.max(0, (index + .5) * rowHeight - commitList.clientHeight / 2);
  const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  commitList.scrollTo({ top, behavior: reducedMotion ? 'auto' : 'smooth' });
}

function renderCommits() {
  jumpTip.hidden = true;
  const focused = document.activeElement && document.activeElement.classList.contains('commit-main') ? document.activeElement.dataset.index : null;
  session.multiSelection = new Set(session.selectedHashes.length > 1 ? session.selectedHashes : []);
  session.visibleRows.clear();
  session.visibleStart = visibleEnd = -1;
  renderVisibleCommits();
  if (focused !== null) {
    const target = commitList.querySelector(`.commit-main[data-index="${focused}"]`);
    if (target) target.focus({ preventScroll: true });
  }
}
function avatar(commit, options) {
  if (!commit.avatarUri && !options.showLocalAvatars) return undefined;
  const initials = (commit.avatarName || commit.author || '?').trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase();
  const badge = el('span', 'author-avatar', (commit.avatarName || commit.author) ? initials : undefined);
  if (!(commit.avatarName || commit.author)) badge.append(el('span', 'codicon codicon-account'));
  if (commit.avatarUri) {
    const image = el('img', '');
    image.width = image.height = 20;
    image.alt = '';
    image.onload = () => badge.replaceChildren(image);
    image.src = commit.avatarUri;
  }
  badge.title = commit.avatarName || commit.author || '';
  badge.setAttribute('aria-hidden', 'true');
  return badge;
}
let trimmed = false;
export function setGraphVisible(visible) {
  if (trimmed === !visible) return;
  trimmed = !visible;
  if (visible) return renderCommits();
  session.visibleRows.clear();
  session.visibleStart = visibleEnd = -1;
  canvas.width = canvas.height = 0;
  const spacer = el('div', 'virtual-spacer');
  spacer.style.height = state.commits.length * rowHeight + 'px';
  commitList.replaceChildren(spacer);
}

function renderVisibleCommits() {
  if (trimmed) return;
  const wide = session.graphWidth > 140 && session.columns.includes('graph') && !!canvas.getContext;
  updateTimeline(Math.floor(commitList.scrollTop / rowHeight));
  const start = Math.min(state.commits.length, Math.max(0, Math.floor(commitList.scrollTop / rowHeight) - overscan));
  const end = Math.min(state.commits.length, Math.ceil((commitList.scrollTop + commitList.clientHeight) / rowHeight) + overscan);
  if (start === session.visibleStart && end === visibleEnd) return;
  session.visibleStart = start;
  visibleEnd = end;
  const fragment = document.createDocumentFragment();
  const top = el('div', 'virtual-spacer');
  top.style.height = `${start * rowHeight}px`;
  fragment.append(top);
  commitList.setAttribute("aria-rowcount", state.hasMore ? "-1" : String(state.commits.length));
  const nextRows = new Map();
  for (let index = start; index < end; index++) {
    const cached = session.visibleRows.get(index);
    if (cached) {
      nextRows.set(index, cached);
      fragment.append(cached);
      continue;
    }
    const commit = state.commits[index];
    const isHead = Boolean(state.headHash) && commit.hash === state.headHash;
    const graph = renderGraphRow(index, commit, isHead, wide);
    const multi = session.multiSelection.has(commit.hash);
    const row = el('div', 'commit-row' + (multi || state.selected === commit.hash ? ' selected' : '') + (state.compare === commit.hash ? ' comparing' : ''));
    if (commit.reachable) row.classList.add('reachable');
    if (flashHash === commit.hash && state.selected === flashHash) {
      row.classList.add('jump-flash');
      flashHash = undefined;
    }
    row.setAttribute('role', 'row');
    row.setAttribute('aria-selected', String(multi || state.selected === commit.hash));
    row.setAttribute('aria-rowindex', String(index + 1));
    const branchName = commit.refs?.find(ref => ref.startsWith('refs/heads/'))
      ?? commit.refs?.find(ref => ref.startsWith('refs/remotes/'));
    if (commit.repo !== undefined)
      context(row, { webviewSection: 'rootCommit', repo: commit.repo, target: commit.hash.split(':')[1] });
    else context(row, { webviewSection: multi ? 'commitSelection' : 'commit', repoPath: state.repoPath, target: commit.hash, hash: commit.hash, branchName, isHead, localCommit: !!commit.localCommit, bisectActive: !!state.bisectActive, ...(multi ? { hashes: session.selectedHashes } : {}) });
    const main = button('', t('Select {hash}', { hash: commit.hash }), (event) => {
      if (commit.folded) {
        expandedRuns.add(commit.hash);
        project();
        prepareGraph();
        return renderCommits();
      }
      if (commit.repo !== undefined && (event.ctrlKey || event.metaKey || event.shiftKey)) {
        const base = session.selectedHashes.length === 1 ? session.selectedHashes[0] : null;
        if (base === commit.hash) return clearSelection();
        if (base && !base.startsWith(commit.repo + ':')) return showError(t('Select two commits from the same repository.'));
        showError('');
        session.selectedHashes = base ? [base, commit.hash] : [commit.hash];
        state.selected = session.selectionAnchor = commit.hash;
        state.compare = base;
        renderCommits();
        if (base) send({ type: 'compareRoots', hash: commit.hash, base });
        return;
      }
      if (event.shiftKey && session.selectionAnchor && session.positions.has(session.selectionAnchor)) {
        const anchor = session.positions.get(session.selectionAnchor) ?? -1;
        session.selectedHashes = state.commits.slice(Math.min(anchor, index), Math.max(anchor, index) + 1).map(item => item.hash);
        state.compare = session.selectedHashes.length === 2 ? session.selectedHashes.find(hash => hash !== commit.hash) : null;
        select(commit.hash);
      } else if (event.ctrlKey || event.metaKey) {
        session.selectedHashes = session.selectedHashes.includes(commit.hash) ? session.selectedHashes.filter(hash => hash !== commit.hash) : [...session.selectedHashes, commit.hash];
        if (!session.selectedHashes.length) return clearSelection();
        session.selectionAnchor = commit.hash;
        const active = session.selectedHashes.includes(state.selected) ? state.selected : session.selectedHashes[0];
        state.compare = session.selectedHashes.length === 2 ? session.selectedHashes.find(hash => hash !== active) : null;
        select(active);
      } else selectRow(commit.hash);
    }, 'commit-main');
    if (commit.repo !== undefined) main.title = t('Open commit · Ctrl/Cmd-click two commits to compare');
    main.dataset.index = String(index);
    const summary = el('span', 'commit-summary');
    const title = el('span', 'subject', commit.subject || t('(no subject)'));
    if (commit.hash === state.bisectHead) summary.append(el('span', 'ref-badge bisect-head', t('BISECT HEAD')));
    if (commit.bisect) {
      const badge = el('span', 'ref-badge bisect-' + commit.bisect, commit.bisect.toUpperCase());
      badge.title = 'refs/bisect/' + (commit.bisect === 'bad' ? 'bad' : commit.bisect + '-' + commit.hash);
      summary.append(badge);
    }
    if (options.dimMergeCommits && commit.parents?.length > 1) row.classList.add('merge-commit');
    if (session.cherryPicked.has(commit.hash)) {
      const applied = icon('check-all');
      applied.classList.add('cherry-picked');
      applied.title = t('An equivalent patch is already in HEAD.');
      applied.setAttribute('aria-label', applied.title);
      summary.append(applied);
    }
    summary.append(title);
    if (commit.outsideScope) summary.append(el('span', 'ref-badge', t('Outside current history')));
    if (state.compare === commit.hash) summary.append(el('span', 'compare-badge', t('COMPARE')));
    if (Array.isArray(commit.refs) && commit.refs.length) summary.append(refBadge(commit.refs));
    const parsed = commit.date && new Date(commit.date);
    const valid = parsed && !Number.isNaN(parsed.getTime());
    const date = el('span', 'commit-date', valid ? relativeDate(parsed) : commit.date || '');
    date.title = valid ? timestamp.format(parsed) : commit.date || '';
    // Keep focusable SVG controls beside the row button, aligned with its graph spacer.
    const spacer = el('span', 'graph-space');
    const shortHash = commit.hash.split(':').pop().slice(0, 8);
    const repo = commit.repo === undefined ? state.rootName : session.rootNames[commit.repo];
    const cells = { graph: spacer, subject: summary, author: null, date,
      repo: el('span', 'repo-badge', repo), hash: el('span', 'commit-hash', shortHash) };
    const author = el('span', 'commit-author', commit.author);
    author.title = commit.author;
    if (options.highlightOwnCommits && session.userEmail && commit.email?.toLowerCase() === session.userEmail)
      author.classList.add('own-commit');
    title.title = title.textContent;
    if ((options.showAvatars || options.showLocalAvatars || options.showRemoteAvatars) && session.columns.includes('author')) {
      const badge = avatar(commit, options);
      if (badge) author.prepend(badge);
    }
    cells.author = author;
    const widths = { graph: 'min(' + Math.min(session.graphWidth, 140) + 'px, 30%)', subject: 'minmax(0, 3fr)',
      repo: 'minmax(0, 1fr)', author: 'minmax(0, 1fr)', date: 'minmax(0, 1fr)', hash: 'minmax(0, .7fr)' };
    main.style.gridTemplateColumns = row.style.gridTemplateColumns = session.columns.map(key => widths[key]).join(' ');
    if (commit.folded) {
      const label = '▶ ' + commit.folded + ' commits · Expand';
      main.setAttribute('aria-label', label);
      main.title = label;
      summary.replaceChildren(el('span', 'ref-badge', label));
    } else main.setAttribute('aria-label', commit.subject || shortHash);
    main.append(...session.columns.map(key => cells[key]));
    const cell = el('div', 'commit-cell');
    cell.setAttribute('role', 'gridcell');
    cell.append(main);
    row.append(cell);
    if (session.columns.includes('graph')) {
      graph.style.gridColumn = String(session.columns.indexOf('graph') + 1);
      row.append(graph);
    }
    nextRows.set(index, row);
    fragment.append(row);
  }
  session.visibleRows = nextRows;
  const bottom = el('div', 'virtual-spacer');
  bottom.style.height = `${(state.commits.length - end) * rowHeight}px`;
  fragment.append(bottom);
  if (!state.commits.length) fragment.append(el('div', 'empty', t('No commits to display')));
  fragment.append(sentinel);
  if (wide) fragment.append(canvas);
  commitList.replaceChildren(fragment);
  if (wide) paintGraph();
}

let rowHeight;

export function mountVirtualList() {
  document.addEventListener?.('visibilitychange', () => setGraphVisible(!document.hidden));
  const probe = el('div', 'commit-row');
  commitList.append(probe);
  rowHeight = probe.offsetHeight || 32;
  app.append(jumpTip);
  commitList.addEventListener('scroll', () => {
    jumpTip.hidden = true;
    if (!scrollFrame) scrollFrame = requestAnimationFrame(() => { scrollFrame = 0; checkBottom(true); renderVisibleCommits(); });
  });
  new ResizeObserver(() => { checkBottom(); renderVisibleCommits(); paintGraph(); }).observe(commitList);

  commitList.addEventListener('keydown', (event) => {
    if (event.key === 'End' || event.key === 'PageDown') checkBottom(true);
    if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey) return;
    const active = document.activeElement;
    if (!active || !active.classList.contains('commit-main')) return;
    const index = Number(active.dataset.index);
    const commit = state.commits[index];
    const key = event.key;
    if (key === ' ' && commit && !commit.folded) {
      event.preventDefault();
      if (!event.repeat) {
        if (state.selected === commit.hash && session.selectedHashes.length === 1) clearSelection();
        else selectRow(commit.hash, true);
      }
      return;
    }
    if (key === '/') {
      event.preventDefault();
      query.focus();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'j', 'k'].includes(key)) {
      if (!commit || commit.folded || state.refs.roots || event.shiftKey) return;
      if (key === 'Enter') {
        event.preventDefault();
        if (state.selected !== commit.hash || session.selectedHashes.length !== 1) selectRow(commit.hash, true);
        const first = filesPane.querySelector('.file-row');
        if (first) first.focus();
        else session.focusFilesRequest = session.detailRequest;
        return;
      }
      const action = { c: 'cherryPick', b: 'createBranch', r: 'interactiveRebase', f: 'fixup' }[key];
      if (!action && key !== 'u') return;
      event.preventDefault();
      if (!event.repeat && session.selectedHashes.length <= 1)
        send(action ? { type: 'action', action, target: commit.hash } : { type: 'undoLastAction' });
      return;
    }
    const next = index + (key === 'ArrowDown' || key === 'j' ? 1 : -1);
    if (next < 0 || next >= state.commits.length) return;
    event.preventDefault();
    if (next * rowHeight < commitList.scrollTop) commitList.scrollTop = next * rowHeight;
    else if ((next + 1) * rowHeight > commitList.scrollTop + commitList.clientHeight) commitList.scrollTop = (next + 1) * rowHeight - commitList.clientHeight;
    if (!state.commits[next].folded && session.selectedHashes.length <= 1 && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      selectRow(state.commits[next].hash, true);
    } else renderVisibleCommits();
    const target = commitList.querySelector(`.commit-main[data-index="${next}"]`);
    if (target) target.focus();
  });
}

export { endJump, viewportPageSize, scrollToCommit, renderCommits, loadMore, rowHeight, renderVisibleCommits, jumpTip, jumpProgress, checkBottom };
