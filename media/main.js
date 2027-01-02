import { session, state, send } from './modules/state.js';
import { mountHistory, activity, pageStatus, retry, commitList, older } from './modules/history.js';
import { renderRootPatch, mountDetailsPane, renderDetails, submoduleLogs, filesPane, renderFiles, renderSignature } from './modules/detailsPane.js';
import { setGraphVisible, mountVirtualList, renderCommits, jumpProgress, endJump, rowHeight, scrollToCommit, checkBottom, viewportPageSize } from './modules/virtualList.js';
import { mountToolbar, showStats, statsStatus, repository, statsToggle, presentationOptions, applyPresentation, setEdgeMode, showBisect } from './modules/toolbar.js';
import { showConflictPreview, mountRefTree, rootStatus, rootControls, showError, renderRefs, tracking, refRows, appendTracking, highlightRef } from './modules/sidebar.js';
import { t, el, context } from './modules/dom.js';
import { query, syncFilters, authors, refresh } from './modules/filterBar.js';
import { prepareGraph, evictPrefix } from './modules/graphRenderer.js';
import { resetSelection, project, select } from './modules/selection.js';
import { sidebar, detailsPanel } from './modules/layout.js';

import { mountBranchSelect } from './modules/branchSelect.js';

mountToolbar();
const branches = mountBranchSelect();
const shortcuts = el('div', 'graph-shortcuts');
for (const [key, label] of [['j/k', 'Navigate'], ['r', 'Rebase'], ['f', 'Fixup'], ['c', 'Cherry-pick']]) {
  shortcuts.append(el('kbd', '', key), el('span', '', t(label)));
}
mountHistory(shortcuts);
mountVirtualList();
mountDetailsPane();

const help = el('div', 'graph-key-help');
help.hidden = true;
for (const [key, title] of [['j / k','Navigate'], ['h / l','Focus pane'], ['Space','Select'], ['/','Filter'],
  ['f','Fixup'], ['b','Create branch'], ['s','Stash'], ['?','Shortcuts'], ['Esc','Dismiss']]) {
  help.append(el('kbd', '', key), el('span', '', t(title)));
}
document.body.append(help);
window.addEventListener('keydown', event => {
  if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey ||
      event.target?.isContentEditable || ['INPUT','TEXTAREA','SELECT'].includes(event.target?.tagName)) return;
  if (event.key === 'Escape' && !help.hidden) {
    help.hidden = true;
    event.preventDefault();
    return;
  }
  if (document.body.querySelector('dialog[open], [aria-modal="true"]:not([hidden]), [aria-haspopup][aria-expanded="true"]')) return;
  if (event.key === '?') help.hidden = !help.hidden;
  else if (event.key === '/') query.focus();
  else if (event.key === 's' && !state.refs.roots) {
    if (!event.repeat) send({ type: 'action', action: 'stash', target: '' });
  } else if (event.key === 'h' || event.key === 'l') {
    const panes = [sidebar, commitList, detailsPanel].filter(node => !node.hidden);
    const index = panes.findIndex(node => node.contains(event.target));
    const pane = panes[index + (event.key === 'h' ? -1 : 1)];
    if (!pane) return;
    (pane.querySelector('[aria-selected="true"] .commit-main, .ref-name, .file-row') || pane.querySelector('button'))?.focus();
  } else return;
  event.preventDefault();
}, true);

let frameReported = false;
window.addEventListener('message', (event) => {
  const message = event.data;
  if (!message || typeof message !== 'object') return;
  if (message.type !== 'tracking' && message.generation !== undefined && message.generation !== session.generation) return;
  if (message.request !== undefined && message.request !== session.detailRequest) return;
  if (message.type === 'themeProbe') {
    const row = document.querySelector('.commit-row');
    const style = getComputedStyle(document.body);
    send({type:'themeSample', theme:document.body.className, rows:document.querySelectorAll('.commit-row').length,
      visible:!!row?.getClientRects().length, foreground:style.getPropertyValue('--vscode-foreground'),
      background:style.getPropertyValue('--vscode-editor-background'), renderer:document.querySelector('svg.graph circle') ? 'svg' : document.querySelector('canvas.graph') ? 'canvas' : ''});
    return;
  }
  if (message.type === 'trimMemory') return setGraphVisible(false);
  if (message.type === 'restoreViewport') return setGraphVisible(true);
  if (message.type === 'rootPatch' && message.hash === state.selected) return renderRootPatch(message);
  if (message.type === 'conflictPreview') return showConflictPreview(message);
  if (message.type === 'popupShortcut') return branches.shortcut(message.action);
  if (message.type === 'quickSelectBranch') return branches.open();
  if (message.type === 'recentBranches') return branches.setRecent(message.recent);
  if (message.type === 'activity') return activity.receive(message);
  if (message.type === 'containing' && message.hash === state.selected) {
    session.containing = message.branches;
    return renderDetails();
  }
  if (message.type === 'reachable') {
    const hashes = new Set(message.hashes);
    if (session.rawRows) for (const row of session.rawRows) if (hashes.has(row.hash)) row.reachable = true;
    for (const row of state.commits) if (hashes.has(row.hash)) row.reachable = true;
    return renderCommits();
  }
  if (message.type === 'avatarUpdate') {
    const updates = new Map((message.avatars || []).filter(avatar =>
      typeof avatar?.hash === 'string' &&
      /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(avatar.avatarUri || ''))
      .map(avatar => [avatar.hash, avatar.avatarUri]));
    for (const row of session.rawRows || []) if (updates.has(row.hash)) row.avatarUri = updates.get(row.hash);
    for (const row of state.commits) if (updates.has(row.hash)) row.avatarUri = updates.get(row.hash);
    return renderCommits();
  }
  if (message.type === 'statistics') return showStats(message);
  if (message.type === 'statsDone') { statsStatus.textContent = ''; return; }
  if (message.type === 'rootStatus') return rootStatus(message);
  if (message.type === 'repositories') {
    session.rootNames = message.names;
    repository.hidden = false;
    repository.replaceChildren();
    [t('All Repositories'), ...session.rootNames].forEach((name, i) => {
      const option = el('option', '', name);
      option.value = String(i - 1);
      repository.append(option);
    });
    repository.value = String(message.selected);
    if (message.selected === -1) {
      statsToggle.hidden = true;
      rootControls();
      presentationOptions.highlightOwnCommits.hidden = presentationOptions.showCherryPicked.hidden = true;
    }
    return;
  }
  if (message.type === 'treeIndent') return document.documentElement.style.setProperty('--idea-tree-indent', message.indent + 'px');
  if (message.type === 'jumpProgress' || message.type === 'jumpCancelled' || message.type === 'jumpError') {
    if (message.jumpId !== session.pendingJump?.jumpId) return;
    if (message.type === 'jumpProgress') return jumpProgress(message.count);
    endJump();
    if (message.type === 'jumpError') showError(message.message);
    return;
  }
  if (message.type === 'pageError') {
    pageStatus.hidden = true;
    retry.hidden = false;
    retry.title = message.message;
    return;
  }
  if (message.type === 'pins') {
    state.refs = { ...state.refs, pinned: message.pinned };
    return renderRefs();
  }
  if (message.type === 'tracking') {
    if (message.repo !== undefined) return;
    if (message.generation !== session.trackingGeneration || !message.counts.length) return;
    for (const status of message.counts) {
      if (tracking.has(status.ref)) continue;
      tracking.set(status.ref, status);
      for (const row of refRows.get(status.ref) || []) appendTracking(row, status);
    }
    state.refs.tracking = tracking;
    return;
  }
  if (message.type === 'refSplice') {
    state.refs[message.group].splice(message.start, message.count, ...message.values);
    return;
  }
  if (message.type === 'refDelta') {
    if (message.reset) state.refs = { local: [], remote: [], tags: [], pinned: [], head: state.refs.head };
    if (message.pinned?.length) state.refs.pinned.push(...message.pinned);
    for (const name of message.names || []) {
      if (name.startsWith('refs/heads/')) state.refs.local.push(name.slice(11));
      else if (name.startsWith('refs/remotes/')) state.refs.remote.push(name.slice(13));
      else if (name.startsWith('refs/tags/')) state.refs.tags.push(name.slice(10));
    }
    state.refs = { ...state.refs, ...message.metadata };
    if (message.metadata) branches.update();
    if (!session.refFrame) session.refFrame = requestAnimationFrame(() => {
      session.refFrame = undefined;
      renderRefs();
    });
    return;
  }
  if (message.type === 'localCommits') {
    if (session.rawRows) {
      const local = new Set(message.hashes);
      for (const row of session.rawRows) if (local.has(row.hash)) row.localCommit = true;
    }
    for (const hash of message.hashes) {
      const index = session.positions.get(hash);
      if (index === undefined) continue;
      state.commits[index].localCommit = true;
      const row = session.visibleRows.get(index);
      if (row) context(row, { ...JSON.parse(row.getAttribute('data-vscode-context')), localCommit: true });
    }
    return;
  }
  if (message.type === 'repositoryInfo') {
    session.userEmail = message.email.toLowerCase();
    renderRefs(); renderCommits(); renderDetails();
    return;
  }
  if (message.type === 'cherry') {
    applyPresentation({ showCherryPicked: message.enabled });
    session.cherryPicked = new Set(message.hashes);
    return renderCommits();
  }
  if (message.type === 'autoRefresh') {
    refresh.hidden = message.autoRefreshInterval !== 0;
    return;
  }
  if (message.type === 'graphConfig') {
    applyPresentation(message);
    if (message.collapseLongEdges === session.collapseLongEdges) return renderCommits();
    return setEdgeMode(message.collapseLongEdges);
  }
  if (message.type === 'init') {
    state.rootName = message.rootName;
    state.repoPath = message.repoPath;
    applyPresentation(message);
    setEdgeMode(message.collapseLongEdges !== false);
    if (message.refs) state.refs = message.refs;
    branches.update(message.recent);
    shortcuts.hidden = !!state.refs.roots;
    session.selectedSidebarRef = undefined;
    renderRefs(); renderCommits(); renderDetails();
  } else if (message.type === 'preview') {
    session.previewGeneration = session.generation;
    state.commits = message.commits;
    prepareGraph();
    renderCommits();
    if (message.debug && !frameReported) {
      frameReported = true;
      requestAnimationFrame(() => requestAnimationFrame(() => send({ type: 'firstFrame' })));
    }
  } else if (message.type === 'state' && message.state) {
    pageStatus.hidden = retry.hidden = true;
    const incoming = message.state;
    const destination = session.pendingJump && incoming.jumpId === session.pendingJump.jumpId ? incoming.jumpHash : undefined;
    if (incoming.jumpId !== undefined && !destination) return;
    endJump();
    state.bisectActive = Boolean(incoming.bisectActive);
    if (incoming.bisectBanner || !state.bisectActive && state.bisectHead) showBisect(incoming.bisectBanner);
    const page = Array.isArray(incoming.commits) ? incoming.commits : [];
    const anchorIndex = Math.floor(commitList.scrollTop / rowHeight);
    const anchor = state.refs.roots && !incoming.slide && state.commits[anchorIndex]?.hash;
    const shift = incoming.slide ? session.windowOffset - (incoming.windowOffset || 0) : 0;
    session.windowOffset = incoming.windowOffset || 0;
    let appendFrom = incoming.appendFrom;
    if (session.rawRows) state.commits = session.rawRows;
    session.rawRows = undefined;
    if (appendFrom !== undefined) {
      if (appendFrom !== state.commits.length) return send({ type: 'refresh' });
      if (shift > 0) {
        state.commits.splice(-shift);
        state.commits.unshift(...page);
        appendFrom = undefined;
      } else state.commits.push(...page);
    } else state.commits = page;
    const hydratingPreview = session.previewGeneration === session.generation;
    session.previewGeneration = undefined;
    if (incoming.filters && (incoming.filters.branch || '') !== (state.filters.branch || '')) resetSelection();
    if (window.collapseRows && (incoming.filters || state.filters).collapse) {
      if (appendFrom !== undefined && shift < 0) state.commits.splice(0, -shift);
      session.rawRows = state.commits;
      project([destination, incoming.focusHash, incoming.headHash]);
      appendFrom = undefined;
    }
    // Finish the old frontier before evicting the prefix. Keep lanes, colors and
    // reconnect arrows exactly as they were for the overlapping rows.
    const loadedHashes = prepareGraph(appendFrom, message.layout);
    if (appendFrom !== undefined && shift < 0) evictPrefix(-shift);
    if (anchor && session.positions.has(anchor)) commitList.scrollTop += (session.positions.get(anchor) - anchorIndex) * rowHeight;
    if (shift) commitList.scrollTop = Math.max(0, commitList.scrollTop + shift * rowHeight);
    session.selectedHashes = session.selectedHashes.filter(hash => hydratingPreview || incoming.partial || loadedHashes.has(hash) || incoming.selection?.includes(hash));
    if (!session.selectedHashes.length) resetSelection();
    const active = session.selectedHashes.includes(state.selected) ? state.selected : session.selectedHashes[0];
    const compare = session.selectedHashes.length === 2 ? session.selectedHashes.find(hash => hash !== active) : null;
    if (incoming.detailRefs && incoming.detailRefs.hash === state.details?.hash) {
      state.details.refs = incoming.detailRefs.names;
    }
    const selectionChanged = active && (active !== state.selected || compare !== state.compare);
    state.compare = compare;
    if (!loadedHashes.has(session.selectionAnchor)) session.selectionAnchor = active || null;
    if (incoming.refs) {
      if (incoming.authorState && session.authorState !== incoming.authorState) {
        authors.clear();
        session.authorState = incoming.authorState;
      }
      state.refs = incoming.refs.partial ? { ...state.refs, ...incoming.refs } : incoming.refs;
      shortcuts.hidden = !!state.refs.roots;
      state.branch = incoming.branch || '';
      branches.update();
      state.headHash = incoming.headHash || '';
      state.dirty = incoming.dirty;
    }
    state.hasMore = Boolean(incoming.hasMore);
    older.hidden = !session.rawRows || !state.hasMore;
    const previousMyRefs = state.myRefs;
    if (incoming.filters) {
      syncFilters(incoming.filters);
      if (!incoming.filters.myBranches) state.myRefs = undefined;
      else if (incoming.myRefs) state.myRefs = new Set(incoming.myRefs);
    }
    for (const row of page) if (row.author && authors.size < 2000) authors.add(row.author);
    if (incoming.appendFrom === undefined && session.filterTimer === undefined) activity.refresh();
    showError(incoming.error);
    if (incoming.refs || previousMyRefs !== state.myRefs) renderRefs();
    else highlightRef();
    if (destination && loadedHashes.has(destination)) return scrollToCommit(destination);
    if (incoming.focusHash && loadedHashes.has(incoming.focusHash)) {
      const hash = incoming.focusHash;
      session.selectedHashes = [hash];
      session.selectionAnchor = hash;
      state.compare = null;
      const index = session.positions.get(hash);
      commitList.scrollTop = Math.max(0, index * rowHeight - commitList.clientHeight / 2);
      select(hash);
    } else if (!state.refs.roots && (selectionChanged || (active && incoming.reloadDetails))) select(active);
    else { renderCommits(); if (incoming.appendFrom === undefined) renderDetails(); }
    checkBottom();
  } else if (message.type === 'submodulePreview' && message.hash === state.selected && message.offset === state.details?.offset) {
    const file = state.details.files?.find(item => item.path === message.path);
    if (file?.submodule) {
      file.log = message.log;
      const log = submoduleLogs.get(file);
      if (log) log.textContent = file.log;
    }
  } else if (message.type === 'detailFiles' && state.details && message.hash === state.selected) {
    state.details.files = message.files;
    state.details.expanded = message.expanded;
    state.details.total = message.total;
    state.details.fileCount = message.fileCount;
    state.details.more = message.more;
    state.details.truncation = message.truncation;
    state.details.offset = message.offset;
    if (!message.expanded) filesPane.scrollTop = 0;
    renderFiles(state.details);
  } else if (message.type === 'commitSignature' && state.details && message.hash === state.selected) {
    state.details.signature = message.signature;
    const box = detailsPanel.querySelector('.commit-signature');
    if (box) renderSignature(box, state.details);
  } else if (message.type === 'details' && message.details && message.details.hash === state.selected) {
    state.details = message.details;
    renderDetails();
  } else if (message.type === 'error') showError(message.message);
});

showError('');
mountRefTree();
renderRefs(); renderCommits(); renderDetails();
send({ type: 'ready', pageSize: viewportPageSize() });
