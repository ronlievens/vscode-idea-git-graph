import { emitFilters, activeBranchFilter } from './filterBar.js';
import { collapsed, el, t, refSearch, group, button, context, icon, pathTree } from './dom.js';
import { session, send, state } from './state.js';
import { sidebar, center, error, refTree } from './layout.js';

let previewId = 0, previewRow, previewTimer;
function clearPreview() {
  if (!previewRow) return;
  clearTimeout(previewTimer);
  previewRow.querySelector('.conflict-preview')?.remove();
  previewRow = undefined;
  ++previewId;
  send({ type: 'conflictPreview' });
}

export function showConflictPreview(message) {
  if (message.previewId !== previewId || !previewRow?.isConnected) return;
  const badge = icon('warning');
  badge.classList.add('conflict-preview');
  badge.title = message.warning;
  badge.setAttribute('aria-hidden', 'false');
  badge.setAttribute('aria-label', message.warning);
  previewRow.prepend(badge);
}

function watchTarget(row, target) {
  const start = () => {
    if (previewRow === row) return;
    clearPreview();
    previewRow = row;
    ++previewId;
    previewTimer = setTimeout(() => send({ type: 'conflictPreview', target, previewId }), 150);
  };
  const stop = () => { if (previewRow === row) clearPreview(); };
  row.addEventListener('mouseenter', start);
  row.addEventListener('mouseleave', stop);
  row.addEventListener('focusin', start);
  row.addEventListener('focusout', stop);
}

function rootControls() {
  const input = (label, type = 'text') => {
    const field = el('input');
    field.type = type;
    field.title = field.placeholder = t(label);
    field.setAttribute('aria-label', field.title);
    return field;
  };
  const list = el('div', 'root-scopes');
  for (const [action, title] of [['fetch', 'Fetch'], ['pull', 'Pull'], ['preview', 'Push preview']]) {
    list.append(button(t(title), t(title), () => send({ type: 'rootBatch', action,
      repos: session.rootScopes.flatMap((scope, i) => scope.enabled.checked ? [i] : []) }), 'text-button'));
  }
  session.rootScopes = session.rootNames.map(name => {
    const group = el('div', 'root-scope'), label = el('label', '', name);
    const enabled = input(name, 'checkbox'), branch = el('select'), path = input('Path');
    const status = el('span', 'root-status');
    status.setAttribute('role', 'status');
    enabled.checked = true;
    label.prepend(enabled);
    branch.title = name + ' · ' + t('Branch');
    branch.setAttribute('aria-label', branch.title);
    branch.append(Object.assign(el('option', '', t('All branches')), { value: '' }));
    path.setAttribute('aria-label', name + ' · ' + t('Path'));
    group.append(label, status, branch, path);
    list.append(group);
    return { enabled, branch, path, status };
  });
  list.addEventListener('input', event => {
    if (!['text', 'search'].includes(event.target?.type)) return emitFilters();
    if (session.filterTimer === undefined) send({ type: 'cancelSearch' });
    clearTimeout(session.filterTimer);
    session.filterTimer = setTimeout(emitFilters, 250);
  });

  center.prepend(list);
}

function rootStatus({ repo, status, error, branches }) {
  const scope = session.rootScopes[repo];
  if (!scope) return;
  scope.status.textContent = ({ loading: '…', ready: '✓', disabled: '–', empty: '∅', error: '!' })[status] || status;
  scope.status.title = error || status;
  scope.status.dataset.status = status;
  if (branches) {
    const branch = scope.branch, current = branch.value;
    branch.replaceChildren(Object.assign(el('option', '', t('All branches')), { value: '' }));
    // Large roots use the searchable virtual tree for choosing a branch.
    const options = branches.length <= 200 ? branches : current ? [current] : [];
    for (const ref of options) branch.append(Object.assign(el('option', '', ref.replace(/^refs\/(heads|remotes)\//, '')), { value: ref }));
    if (current && !options.includes(current)) branch.append(Object.assign(el('option', '', current), { value: current }));
    branch.value = current;
  }
}

function showError(message) {
  error.textContent = message || '';
  error.hidden = !message;
}

const refRows = new Map();
let highlightedRef;
function highlightRef() {
  const next = session.selectedSidebarRef ?? activeBranchFilter();
  if (highlightedRef === next) return;
  for (const row of refRows.get(highlightedRef) || []) row.classList.remove('selected');
  for (const row of refRows.get(next) || []) row.classList.add('selected');
  highlightedRef = next;
}
let indexedRefs;
let searchNames = new Map();
function indexSearchNames(names) {
  for (const name of names) if (!searchNames.has(name)) searchNames.set(name, name.toLowerCase());
}
function matchesSearch(name, query) {
  return !query || searchNames.get(name)?.includes(query);
}
function counters({ ahead, behind, gone }) {
  const count = n => n > 99 ? '99+' : n;
  return gone ? '[gone]' : '↙ ' + count(behind) + ' / ↗ ' + count(ahead);
}

function synchronized({ gone, behind, ahead }) {
  return !gone && behind === 0 && ahead === 0;
}

function upstreamLabel(status) {
  return synchronized(status)
    ? status.upstream
    : status.upstream + ' ' + counters(status);
}

let branchMenu;
function closeBranchMenu() {
  const current = branchMenu;
  branchMenu = undefined;
  current?.menu.remove();
}
window.addEventListener('pointerdown', event => {
  if (branchMenu && !branchMenu.menu.contains(event.target)) closeBranchMenu();
});
window.addEventListener('blur', closeBranchMenu);
window.addEventListener('resize', closeBranchMenu);
window.addEventListener('scroll', event => {
  if (branchMenu && event.target !== branchMenu.menu) closeBranchMenu();
}, true);

function openBranchMenu(event, ref, kind, pinned, tracked, status, isHead, row) {
  event.preventDefault();
  event.stopPropagation();
  closeBranchMenu();
  const menu = el('div', 'branch-menu');
  const header = tracked ? el('div', 'branch-upstream', status ? upstreamLabel(status) : 'Loading upstream…') : undefined;
  if (header) menu.append(header, el('hr'));
  branchMenu = { menu, header, ref };
  // Keep focus inside the menu through mouseup, including on the non-focusable header.
  menu.addEventListener('mousedown', e => {
    if (e.button === 0) e.preventDefault();
  });
  const actions = isHead ? [] : [['checkout', 'Checkout...']];
  if (!isHead && kind !== 'tags') actions.push(['compareCurrent', 'Compare with Current']);
  if (kind !== 'tags') actions.push(
    ['merge', 'Merge into Current...'],
    ['rebase', 'Rebase Current onto Here...']
  );
  actions.push(['createBranch', 'Create Branch...']);
  if (kind === 'local' || kind === 'remote') actions.push(
    ['reviewBranch', 'Review Branch / Compare with Base'],
    ['openReviewWorktree', 'Open PR Ref in Worktree']
  );
  if (kind === 'local') actions.push(['renameBranch', 'Rename Branch...']);
  if (kind !== 'tags') actions.push(pinned ? ['unpinBranch', 'Unpin Branch'] : ['pinBranch', 'Pin Branch']);
  if (kind === 'local') actions.push(
    ['pushDialog', 'Push...'], ...(tracked ? [['pushForce', 'Push (Force)...']] : []), ['deleteBranch', 'Delete Branch...']
  );
  else if (kind === 'remote') actions.push(
    ['fetch', 'Fetch'], ['pull', 'Pull...'], ['push', 'Push...'], ['deleteRemoteBranch', 'Delete Remote Branch...']
  );
  else actions.push(['pushTag', 'Push Tag...'], ['deleteTag', 'Delete Tag...'], ['deleteRemoteTag', 'Delete Remote Tag...']);
  const items = actions.map(([action, label]) => button(label, '', () => {
    if (branchMenu?.menu !== menu) return;
    send({ type: 'sidebarCommand', repoPath: state.repoPath, kind, action, target: ref });
    closeBranchMenu();
  }));
  menu.tabIndex = -1;
  menu.append(...items);
  for (const item of items) {
    const hover = () => {
      if (item.disabled) menu.focus();
      else if (document.activeElement !== item) item.focus();
    };
    item.addEventListener('mouseenter', hover);
    item.addEventListener('mousemove', hover);
    item.addEventListener('mouseleave', () => menu.focus());
  }
  menu.addEventListener('mouseleave', () => menu.focus());
  menu.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      closeBranchMenu();
      row.querySelector?.('.ref-name')?.focus();
    } else if (e.key === 'Home' || e.key === 'End') {
      const enabled = items.filter(item => !item.disabled);
      enabled[e.key === 'Home' ? 0 : enabled.length - 1]?.focus();
    }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const enabled = items.filter(item => !item.disabled);
      const index = enabled.indexOf(e.target);
      const next = e.key === 'ArrowDown' ? index + 1 : index <= 0 ? enabled.length - 1 : index - 1;
      enabled[next % enabled.length]?.focus();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  });
  menu.addEventListener('focusout', e => {
    if (e.relatedTarget && !menu.contains(e.relatedTarget)) closeBranchMenu();
  });
  document.body.append(menu);
  menu.style.left = Math.max(0, Math.min(event.clientX, window.innerWidth - menu.offsetWidth)) + 'px';
  menu.style.top = Math.max(0, Math.min(event.clientY, window.innerHeight - menu.offsetHeight)) + 'px';
  menu.focus?.();
}

function appendTracking(row, status) {
  const { ahead, behind, upstream, gone } = status;
  if (!upstream) return;
  const sidebarRow = row.classList.contains('ref-row');
  const title = gone ? upstream + ' [gone]' : 'Tracks ' + upstream + ' (' + behind + ' behind, ' + ahead + ' ahead)';
  if (sidebarRow) {
    row.title = title;
    if (branchMenu?.header && status.ref === 'refs/heads/' + branchMenu.ref) branchMenu.header.textContent = upstreamLabel(status);
    if (synchronized(status)) return;
  }
  const badge = el('span', 'branch-tracking', sidebarRow ? counters(status) : upstream + ' ' + counters(status));
  badge.title = title;
  row.append(badge);
}
let trackingObserver;
const requestedRefs = new Set();
const tracking = new Map();
let paintRefs;
const searchCollapsed = new Set();
let lastQuery;

function refWindow(fragment, query) {
  const rows = [];
  const previous = refTree.querySelector?.('[data-row-key]');
  const anchor = previous?.dataset.rowKey;
  const offset = previous ? Number(previous.dataset.index) * 24 - sidebar.scrollTop : 0;
  let anchorIndex;
  const hidden = query ? searchCollapsed : collapsed;
  const viewport = el('div', 'ref-viewport');
  fragment.append(viewport);
  function heading(id, label, depth, count = '') {
    const open = !hidden.has(id);
    rows.push(parent => {
      const row = button('', label, () => {
        if (open) hidden.add(id); else hidden.delete(id);
        renderRefs();
      }, 'group-heading');
      row.setAttribute('aria-expanded', String(open));
      row.classList.add(depth ? 'ref-folder' : 'ref-group');
      row.dataset.label = label;
      row.append(icon(open ? 'chevron-down' : 'chevron-right'));
      if (depth) row.append(icon('folder'));
      row.append(el('span', '', label), el('span', 'count', count));
      indent(row, depth);
      parent.append(row);
    });
    return open;
  }
  function indent(row, depth) {
    row.style.marginLeft = 'calc(' + depth + ' * var(--idea-tree-indent, 8px))';
  }
  function leaf(depth, draw, key) {
    if (key === anchor) anchorIndex = rows.length;
    rows.push(parent => {
      draw(parent);
      parent.children[parent.children.length - 1].dataset.rowKey = key;
      indent(parent.children[parent.children.length - 1], depth);
    });
  }
  let first, last;
  paintRefs = () => {
    const height = 24;
    if (anchorIndex !== undefined) {
      viewport.style.paddingBottom = rows.length * height + 'px';
      sidebar.scrollTop = anchorIndex * height - offset;
      anchorIndex = undefined;
    }
    const top = sidebar.scrollTop - (refTree.offsetTop || 0);
    const start = Math.min(rows.length, Math.max(0, Math.floor(top / height) - 3));
    const end = Math.min(rows.length, Math.max(start, Math.ceil((top + sidebar.clientHeight) / height) + 3));
    if (first === start && last === end) return;
    first = start;
    last = end;
    trackingObserver?.disconnect();
    refRows.clear();
    highlightedRef = undefined;
    viewport.style.paddingTop = start * height + 'px';
    viewport.style.paddingBottom = (rows.length - end) * height + 'px';
    const visible = document.createDocumentFragment();
    for (let i = start; i < end; i++) {
      rows[i](visible);
      visible.children[visible.children.length - 1].dataset.index = String(i);
    }
    viewport.replaceChildren(visible);
    highlightRef();
  };
  return { heading, leaf };
}

function renderRefs() {
  clearPreview();
  paintRefs = undefined;
  closeBranchMenu();
  trackingObserver?.disconnect();
  const generation = state.refs.trackingGeneration;
  if (generation !== session.trackingGeneration) {
    session.trackingGeneration = generation;
    requestedRefs.clear();
    tracking.clear();
  }
  const tracked = new Set(state.refs.tracked);
  if (generation !== undefined) {
    state.refs.tracking = tracking;
    const request = names => {
      if (generation !== session.trackingGeneration) return;
      const batch = [];
      for (const name of names) {
        if (!requestedRefs.has(name) && name.startsWith('refs/heads/') && tracked.has(name.slice(11))) {
          requestedRefs.add(name);
          batch.push(name);
          if (batch.length === 32) send({ type: 'trackVisible', generation, names: batch.splice(0) });
        }
      }
      if (batch.length) send({ type: 'trackVisible', generation, names: batch });
    };
    trackingObserver = new IntersectionObserver(entries =>
      request(entries.filter(entry => entry.isIntersecting).map(entry => entry.target.dataset.track)));
  }

  clearTimeout(session.refSearchTimer);
  const fragment = document.createDocumentFragment();
  refRows.clear();
  highlightedRef = undefined;
  const query = refSearch.value.trim().toLowerCase();
  if (query !== lastQuery) searchCollapsed.clear();
  lastQuery = query;
  if (indexedRefs !== state.refs) {
    indexedRefs = state.refs;
    searchNames = new Map();
    for (const list of [...(state.refs.roots || []).map(root => root.refs),
      ...['local', 'remote', 'tags', 'pinned', 'stashes'].map(key => state.refs[key] || [])]) {
      indexSearchNames(list);
    }
  }
  const windowed = refWindow(fragment, query);
  if (state.refs.roots) {
    state.refs.roots.forEach(({ name, refs }, repo) => {
      const matches = refs.filter(ref => matchesSearch(ref, query));
      const key = 'root:' + repo;
      if (!windowed.heading(key, name, 0, refs.length)) return;
      function draw(target, section) {
        const label = target.replace(/^refs\//, '');
        const row = button(label, target, () => {
          const scope = session.rootScopes[repo];
          if (!scope) return;
          const branch = scope.branch;
          if (!Array.from(branch.options || []).some(option => option.value === target)) {
            branch.replaceChildren(Object.assign(el('option', '', t('All branches')), { value: '' }),
              Object.assign(el('option', '', label), { value: target }));
          }
          branch.value = target;
          scope.enabled.checked = true;
          emitFilters();
        }, 'ref-row');
        context(row, { webviewSection: 'rootRef', repo, target, local: target.startsWith('refs/heads/') });
        section.append(row);
      }
      for (const target of matches) windowed.leaf(1, parent => draw(target, parent), key + ':' + target);
    });
    refTree.replaceChildren(fragment);
    paintRefs?.();
    return;
  }
  const pinned = new Set(state.refs.pinned);
  const groups = [['pinned', 'Pinned'], ['local', 'Local'], ['remote', 'Remote'], ['tags', 'Tags'], ['stashes', 'Stashes']];
  for (const [groupKey, label] of groups) {
    const key = groupKey;
    let allValues = Array.isArray(state.refs[key]) ? state.refs[key] : [];
    if (state.myRefs && ['local', 'remote', 'pinned'].includes(key)) {
      allValues = allValues.filter(name => key === 'pinned' ? state.myRefs.has(name) ||
        state.myRefs.has('refs/heads/' + name) || state.myRefs.has('refs/remotes/' + name) :
        state.myRefs.has((key === 'local' ? 'refs/heads/' : 'refs/remotes/') + name));
    }
    const values = query ? allValues.filter(ref => matchesSearch(ref, query)) : allValues;
    if (!values.length && (query || key === 'pinned' || key === 'tags' || key === 'stashes')) continue;
    function renderRef(ref, parent, displayName = ref, key = groupKey) {
      const stashLabel = key === 'stashes' ? ref : '';
      if (key === 'stashes') ref = /^(stash@\{\d+\})(?::|$)/.exec(ref)?.[1] || ref;
      const row = el('div', 'ref-row');
      const isHead = key === 'local' && Boolean(ref) && (ref === state.refs.head || ref === state.branch);
      const filterRef = key === 'tags' ? 'refs/tags/' + ref : ref;
      const fullRef = key === 'local' ? 'refs/heads/' + ref : key === 'remote' ? 'refs/remotes/' + ref : filterRef;
      if (fullRef !== filterRef) {
        if (!refRows.has(fullRef)) refRows.set(fullRef, []);
        refRows.get(fullRef).push(row);
      }
      if (!refRows.has(filterRef)) refRows.set(filterRef, []);
      refRows.get(filterRef).push(row);
      if (!isHead && (key === 'local' || key === 'remote')) watchTarget(row, fullRef);
      if (isHead) row.classList.add('current-ref');
      context(row, { webviewSection: key === 'tags' ? 'tag' : key === 'stashes' ? 'stash' : 'branch', target: ref, kind: key, isHead,
        isPinned: pinned.has(fullRef), hasUpstream: key === 'local' && tracked.has(ref) });
      if (key === 'stashes') {
        const name = el('span', 'stash-name', stashLabel);
        name.title = stashLabel;
        row.append(icon('archive'), name);
        for (const [name, action] of [['Apply', 'stashApply'], ['Pop', 'stashPop'], ['Drop', 'stashDrop']]) {
          const displayRef = ref.replace(/^stash@\{(\d+)\}$/, 'Stash $1');
          const control = button(t(name), t('{action} {ref}', { action: t(name), ref: displayRef }), () => send({ type: 'action', action, target: ref }), 'text-button stash-action');
          control.setAttribute('aria-label', control.title);
          row.append(control);
        }
        parent.append(row);
        return;
      }
      const checkout = () => send({ type: 'action', action: 'checkout', target: ref, kind: key });
      const pick = button('', t('Select {ref}', { ref }), () => {
        session.selectedSidebarRef = fullRef;
        highlightRef();
      }, 'ref-name');
      pick.addEventListener('dblclick', checkout);
      pick.append(icon(key === 'tags' ? 'tag' : 'git-branch'), document.createTextNode(' ' + displayName));
      row.append(pick);
      if (isHead && state.refs.review?.branch === ref) {
        const review = button('', state.refs.review.label, () => send({type:'activeReview', branch:ref}), 'text-button');
        review.append(icon('git-pull-request'));
        review.setAttribute('aria-label', state.refs.review.label);
        row.append(review);
      }
      if (generation !== undefined && key === 'local' && tracked.has(ref) && !requestedRefs.has(fullRef)) {
        row.dataset.track = fullRef;
        trackingObserver.observe(row);
      }
      const status = state.refs.tracking?.get(fullRef);
      row.addEventListener('contextmenu', event => {
        const current = state.refs.tracking?.get(fullRef);
        const hasUpstream = key === 'local' && (current?.upstream || tracked.has(ref));
        openBranchMenu(event, ref, key, pinned.has(fullRef), hasUpstream, current, isHead, row);
      });
      if (status) {
        appendTracking(row, status);
      }
      if (!isHead) {
        const control = button('', t('Checkout {ref}', { ref }), checkout, 'text-button ref-checkout');
        control.setAttribute('aria-label', control.title);
        control.append(icon('arrow-swap'));
        row.append(control);
      }
      parent.append(row);
    }
    if (!windowed.heading('refs:' + key, t(label), 0)) continue;
    function visit(node, depth) {
      for (const { ref, name, child } of node.entries) {
        if (!child) windowed.leaf(depth, parent => renderRef(ref, parent, name), key + ':' + ref);
        else if (windowed.heading('refs:' + key + ':' + child.path, child.name, depth)) visit(child, depth + 1);
      }
    }
    if (key === 'local' || key === 'remote') {
      visit(pathTree(values, true), 1);
      if (key === 'remote' && !query) for (const name of state.refs.emptyRemotes || [])
        windowed.heading('refs:remote:' + name, name, 1, 0);
    } else for (const ref of values) {
      if (key === 'pinned') {
        const name = ref.replace(/^refs\/(heads|remotes)\//, '');
        windowed.leaf(1, parent => renderRef(name, parent, name, ref.startsWith('refs/heads/') ? 'local' : 'remote'), key + ':' + ref);
      } else windowed.leaf(1, parent => renderRef(ref, parent), key + ':' + ref);
    }
  }
  // Appended right after the ref groups so it stays directly below Stashes.
  const trees = state.refs.worktrees || [];
  const worktreeName = tree => tree.branch || (tree.bare ? 'bare' : (tree.head || '').slice(0, 8));
  const matches = trees.filter(tree => (worktreeName(tree) + ' ' + tree.path).toLowerCase().includes(query));
  if (matches.length) {
    const section = group('refs:worktrees', t('Worktrees'), '');
    section.classList.add('ref-group');
    if (query) section.open = true;
    for (const tree of matches) {
      const name = worktreeName(tree);
      const row = el('div', 'ref-row');
      const label = name + ' · ' + tree.path;
      const pick = button('', label, () => send({ type: 'worktree', path: tree.path }), 'ref-name worktree-name');
      pick.append(icon('folder'));
      if (tree.locked !== undefined) pick.append(icon('lock'));
      pick.append(el('span', '', name), el('span', 'worktree-path', '· ' + tree.path));
      row.append(pick);
      section.append(row);
    }
    fragment.append(section);
  }
  const modules = (state.refs.submodules || []).filter(item => item.path.toLowerCase().includes(query));
  if (modules.length) {
    const section = group('refs:submodules', t('Submodules'), modules.length);
    for (const item of modules) {
      const row = el('div', 'ref-row');
      const label = el('span', 'stash-name', item.status + item.path);
      label.title = item.path + ' · ' + (item.description || item.hash);
      row.append(label);
      for (const [action, title] of [['update', 'Update'], ['sync', 'Sync'], ['open', 'Open Submodule Folder']]) {
        row.append(button(action === 'open' ? '↗' : t(title), t(title),
          () => send({ type: 'submodule', action, path: item.path }), 'text-button stash-action'));
      }
      section.append(row);
    }
    fragment.append(section);
  }
  if (state.dirty && !query) fragment.append(el('div', 'dirty', t('●  Uncommitted changes')));
  refTree.replaceChildren(fragment);
  paintRefs?.();
  highlightRef();
}

function mountRefTree() {
  sidebar.addEventListener('scroll', () => paintRefs?.());
  new ResizeObserver(() => paintRefs?.()).observe(sidebar);
}

export { mountRefTree, renderRefs, showError, rootStatus, rootControls, tracking, refRows, appendTracking, highlightRef };
