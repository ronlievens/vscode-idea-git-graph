(() => {
  'use strict';

  const vscode = acquireVsCodeApi();
  const send = (message) => vscode.postMessage(message);
  const state = { commits: [], refs: {}, filters: {}, selected: null, compare: null, details: null, hasMore: false };
  let selectedHashes = [];
  let selectionAnchor = null;
  const busyKeys = new Map();
  const reviewedKeys = new Map();
  const locale = 'en';
  const t = (key, values = {}) => {
    return key.replace(/\{(\w+)\}/g, (match, name) => Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match);
  };
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  };
  const button = (label, title, handler, className = '') => {
    const node = el('button', className, label);
    node.type = 'button';
    if (title) node.title = title;
    node.addEventListener('click', handler);
    return node;
  };
  const clear = (node) => node.replaceChildren();
  const displayDate = (value) => {
    if (!value) return '';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString(locale);
  };
  const relativeDate = (value) => {
    const time = new Date(value).getTime();
    if (!value || Number.isNaN(time)) return value || '';
    const seconds = (time - Date.now()) / 1000;
    const units = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]];
    const [unit, size] = units.find(([, size]) => Math.abs(seconds) >= size) || units[units.length - 1];
    return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(Math.round(seconds / size), unit);
  };
  const icon = (name) => {
    const node = el('span', 'codicon codicon-' + name);
    node.setAttribute('aria-hidden', 'true');
    return node;
  };
  const fileIcon = (path) => {
    const extension = path.split('.').pop().toLowerCase();
    if (['json', 'jsonc'].includes(extension)) return 'json';
    if (['md', 'markdown'].includes(extension)) return 'markdown';
    if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico'].includes(extension)) return 'file-media';
    if (extension === 'pdf') return 'file-pdf';
    if (['zip', 'gz', 'tar', '7z'].includes(extension)) return 'file-zip';
    if (['js', 'jsx', 'ts', 'tsx', 'css', 'scss', 'html', 'xml', 'py', 'java', 'go', 'rs', 'c', 'cpp', 'h', 'sh'].includes(extension)) return 'file-code';
    return 'file';
  };
  const context = (node, values) => node.setAttribute('data-vscode-context', JSON.stringify(values));
  const collapsed = new Set();
  function pathTree(items, branches = false) {
    const folder = (name, path) => ({ name, path, children: new Map(), entries: [], count: 0 });
    const root = folder('', '');
    for (const item of items) {
      const parts = (branches ? item : item.path).split('/');
      const name = parts.pop();
      let node = root;
      for (const part of parts) {
        if (!node.children.has(part)) {
          const child = folder(part, node.path ? node.path + '/' + part : part);
          node.children.set(part, child);
          if (branches) node.entries.push({ child });
        }
        node = node.children.get(part);
        node.count++;
      }
      node.entries.push(branches ? { ref: item, name } : item);
    }
    return root;
  }

  function group(key, label, count, keys = [key], folderIcon = false) {
    const section = el('details', 'tree-group');
    section.open = !keys.some((item) => collapsed.has(item));
    section.addEventListener('toggle', () => {
      if (key.startsWith('refs:') && refSearch.value.trim()) return;
      for (const item of keys) {
        if (section.open) collapsed.delete(item); else collapsed.add(item);
      }
    });
    const heading = el('summary', 'group-heading');
    if (folderIcon) heading.append(icon('folder'));
    heading.append(el('span', '', label), el('span', 'count', count));
    section.append(heading);
    return section;
  }

  const app = el('main', 'app');
  const error = el('div', 'error');
  error.setAttribute('role', 'alert');
  const layout = el('div', 'layout');
  const sidebar = el('aside', 'sidebar');
  const refSearch = el('input', 'ref-search-input');
  refSearch.type = 'search';
  refSearch.value = '';
  refSearch.placeholder = t('Branch or tag');
  refSearch.setAttribute('aria-label', t('Branch or tag'));
  const refSearchBox = el('div', 'ref-search');
  refSearchBox.append(icon('search'), refSearch, button('+', t('Add Worktree…'), () => send({ type: 'worktree' }), 'text-button'));
  const refTree = el('div', 'ref-tree');
  sidebar.append(refSearchBox, refTree);
  let refSearchTimer;
  refSearch.addEventListener('input', () => {
    clearTimeout(refSearchTimer);
    const refs = state.refs;
    if (refSearch.value && (refs.local?.length || 0) + (refs.remote?.length || 0) + (refs.tags?.length || 0) > 500)
      refSearchTimer = setTimeout(renderRefs, 100);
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
    function resize(width) {
      const other = side === 'left' ? detailsPanel : sidebar;
      const max = Math.max(0, layout.getBoundingClientRect().width - other.getBoundingClientRect().width - 120 - 8);
      const min = Math.min(120, max);
      layout.style.setProperty(side === 'left' ? '--sidebar-width' : '--details-width', `${Math.round(Math.max(min, Math.min(max, width)))}px`);
    }
    let drag;
    handle.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      drag = { x: event.clientX, width: panel.getBoundingClientRect().width, id: event.pointerId };
      handle.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    handle.addEventListener('pointermove', event => {
      if (drag && event.pointerId === drag.id) resize(drag.width + (event.clientX - drag.x) * (side === 'left' ? 1 : -1));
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
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
    if (!presentationMenu.hidden) {
      event.preventDefault();
      return showPresentation(false);
    }
    if (!selectedHashes.length) return;
    if (event.target.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName)) return;
    if (document.body.querySelector('dialog[open], [aria-modal="true"]:not([hidden]), [aria-haspopup][aria-expanded="true"], :popover-open')) return;
    event.preventDefault();
    clearSelection();
  });
  app.append(error, layout);
  document.body.append(app);

  const filters = el('div', 'filters');
  const filterInputs = {};
  const filterPickers = {};
  const filterDefinitions = [
    ['text', 'Text or hash', 'search'], ['branch', 'Branch', 'text'],
    ['user', 'User', 'text'], ['date', 'Date', 'text'], ['path', 'Paths', 'text']
  ];
  const searchOptions = { regex: false, caseSensitive: false };
  let filterTimer;
  const activeBranchFilter = () => state.filters.branch || '';
  const emitFilters = () => {
    endJump(true);
    clearTimeout(filterTimer);
    filterTimer = undefined;
    const values = { ...searchOptions };
    for (const [key] of filterDefinitions) values[key] = key === 'branch' ? activeBranchFilter() : filterInputs[key].value;
    state.filters = values;
    state.hasMore = false;
    pageStatus.hidden = retry.hidden = true;
    send({ type: 'filter', filters: values, pageSize: viewportPageSize() });
  };
  function updateFilterLabels() {
    for (const [key, label] of filterDefinitions.slice(1)) {
      const value = filterInputs[key].value;
      filterPickers[key].replaceChildren(el('span', 'filter-label', value || t(label)), icon('chevron-down'));
      filterPickers[key].title = value || t('Choose {name}', { name: t(label) });
      filterPickers[key].setAttribute('aria-label', t('Choose {name}', { name: t(label) }) + (value ? ': ' + value : ''));
    }
  }
  for (const [key, placeholder, type] of filterDefinitions) {
    const input = el('input', key === 'text' ? 'search-input' : 'filter-input');
    input.type = type;
    input.placeholder = t(placeholder);
    input.setAttribute('aria-label', t(placeholder));
    input.addEventListener('input', () => {
      endJump(true);
      if (filterTimer === undefined) {
        detailRequest++;
        send({ type: 'cancelSearch' });
      }
      clearTimeout(filterTimer);
      filterTimer = setTimeout(emitFilters, 250);
    });
    filterInputs[key] = input;
    if (key === 'text') {
      const search = el('div', 'search-control');
      search.append(icon('search'), input);
      for (const [option, label, title] of [['regex', '.*', 'Use regular expression'], ['caseSensitive', 'Cc', 'Match case']]) {
        const toggle = button(label, title, () => {
          searchOptions[option] = !searchOptions[option];
          toggle.setAttribute('aria-pressed', String(searchOptions[option]));
          emitFilters();
        }, 'search-toggle');
        toggle.setAttribute('aria-label', title);
        toggle.setAttribute('aria-pressed', 'false');
        search.append(toggle);
      }
      filters.append(search);
    }
    else {
      const wrapper = el('div', 'filter-control');
      const picker = button('', t('Choose {name}', { name: t(placeholder) }), () => {
        if (filterTimer !== undefined) emitFilters();
        send({ type: 'pickFilter', filter: key });
      }, 'filter-picker');
      picker.setAttribute('aria-label', picker.title);
      filterPickers[key] = picker;
      input.hidden = true;
      wrapper.append(input, picker);
      filters.append(wrapper);
    }
  }
  const reflog = button('', t('Show Reflog'), () => send({ type: 'showReflog' }), 'text-button');
  reflog.setAttribute('aria-label', reflog.title);
  reflog.append(icon('history'));
  filters.prepend(reflog);
  const toolbar = el('div', 'graph-toolbar');
  const presentationMenu = el('div', 'presentation-menu');
  presentationMenu.hidden = true;
  presentationMenu.setAttribute('role', 'menu');
  const presentation = button('', t('Presentation Settings'), () => showPresentation(presentationMenu.hidden), 'presentation-button');
  presentation.setAttribute('aria-label', presentation.title);
  presentation.setAttribute('aria-haspopup', 'menu');
  presentation.setAttribute('aria-expanded', 'false');
  presentation.append(icon('eye'), icon('chevron-down'));
  presentationMenu.setAttribute('aria-label', presentation.title);
  let collapseLongEdges = true;
  const edgeToggle = button('', '', () => {
    setEdgeMode(!collapseLongEdges);
    send({ type: 'setCollapseLongEdges', collapseLongEdges });
    showPresentation(false);
  }, 'presentation-option');
  edgeToggle.setAttribute('role', 'menuitemcheckbox');
  edgeToggle.setAttribute('aria-checked', 'true');
  edgeToggle.append(icon('check'), document.createTextNode(t('Collapse Long Edges (Jump Arrows)')));
  presentationMenu.append(edgeToggle);
  toolbar.append(filters, presentation, presentationMenu);
  function showPresentation(open, focus = true) {
    presentationMenu.hidden = !open;
    presentation.setAttribute('aria-expanded', String(open));
    if (focus) (open ? edgeToggle : presentation).focus();
  }
  window.addEventListener('pointerdown', event => {
    if (!presentationMenu.hidden && !presentation.contains(event.target) && !presentationMenu.contains(event.target))
      showPresentation(false, false);
  });
  toolbar.addEventListener('focusout', event => {
    if (!presentationMenu.hidden && !presentationMenu.contains(event.relatedTarget) && event.relatedTarget !== presentation)
      showPresentation(false, false);
  });
  function setEdgeMode(collapse) {
    if (collapse === collapseLongEdges) return;
    collapseLongEdges = collapse;
    edgeToggle.setAttribute('aria-checked', String(collapse));
    prepareGraph();
    renderCommits();
  }
  updateFilterLabels();
  const commitList = el('div', 'commit-list');
  commitList.setAttribute('role', 'list');
  const sentinel = el('div', 'page-sentinel');
  sentinel.setAttribute('aria-hidden', 'true');
  const pageStatus = el('div', 'page-status', t('Loading older commits…'));
  pageStatus.setAttribute('role', 'status');
  const retry = el('a', 'page-retry', t('Retry loading older commits'));
  retry.href = '#';
  retry.addEventListener('click', event => { event.preventDefault(); loadMore(); });
  pageStatus.hidden = retry.hidden = true;
  const jumpBanner = el('div', 'jump-banner');
  const jumpLabel = el('span', 'jump-label');
  jumpLabel.setAttribute('role', 'status');
  jumpBanner.hidden = true;
  jumpBanner.append(icon('loading codicon-modifier-spin'), jumpLabel,
    button(t('Cancel'), t('Cancel jump'), () => endJump(true), 'text-button jump-cancel'));
  center.append(toolbar, jumpBanner, commitList, pageStatus, retry);

  function showError(message) {
    error.textContent = message || '';
    error.hidden = !message;
  }

  const refRows = new Map();
  let highlightedRef, selectedSidebarRef;
  function highlightRef() {
    const next = selectedSidebarRef ?? activeBranchFilter();
    if (highlightedRef === next) return;
    for (const row of refRows.get(highlightedRef) || []) row.classList.remove('selected');
    for (const row of refRows.get(next) || []) row.classList.add('selected');
    highlightedRef = next;
  }
  const expandedRefs = new Set();
  function renderRefs() {
    clearTimeout(refSearchTimer);
    const fragment = document.createDocumentFragment();
    refRows.clear();
    highlightedRef = undefined;
    const query = refSearch.value.trim().toLowerCase();
    const groups = [['local', 'Local'], ['remote', 'Remote'], ['tags', 'Tags'], ['stashes', 'Stashes']];
    for (const [key, label] of groups) {
      const allValues = Array.isArray(state.refs[key]) ? state.refs[key] : [];
      const matches = query ? allValues.filter((ref) => key !== 'stashes' && ref.toLowerCase().includes(query)) : allValues;
      const counts = new Map();
      const values = key !== 'remote' ? (expandedRefs.has(key) ? matches : matches.slice(0, 100)) : matches.filter(ref => {
        const remote = ref.split('/', 1)[0];
        const count = (counts.get(remote) || 0) + 1;
        counts.set(remote, count);
        return count <= 50 || expandedRefs.has('remote:' + remote);
      });
      if (!values.length && (query || key === 'tags' || key === 'stashes')) continue;
      const section = group('refs:' + key, t(label), '');
      section.classList.add('ref-group');
      if (query) section.open = true;
      const tracked = new Set(state.refs.tracked);
      function renderRef(ref, parent, displayName = ref) {
        const stashLabel = key === 'stashes' ? ref : '';
        if (key === 'stashes') ref = /^(stash@\{\d+\})(?::|$)/.exec(ref)?.[1] || ref;
        const row = el('div', 'ref-row');
        const isHead = key === 'local' && Boolean(ref) && (ref === state.refs.head || ref === state.branch);
        const filterRef = key === 'tags' ? 'refs/tags/' + ref : ref;
        const fullRef = key === 'local' ? 'refs/heads/' + ref : key === 'remote' ? 'refs/remotes/' + ref : filterRef;
        if (fullRef !== filterRef) refRows.set(fullRef, [row]);
        if (!refRows.has(filterRef)) refRows.set(filterRef, []);
        refRows.get(filterRef).push(row);
        if (isHead) row.classList.add('current-ref');
        context(row, { webviewSection: key === 'tags' ? 'tag' : key === 'stashes' ? 'stash' : 'branch', target: ref, kind: key, isHead, hasUpstream: key === 'local' && tracked.has(ref) });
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
          selectedSidebarRef = fullRef;
          highlightRef();
        }, 'ref-name');
        pick.addEventListener('dblclick', checkout);
        pick.append(icon(key === 'tags' || isHead ? 'tag' : 'git-branch'), document.createTextNode(' ' + displayName));
        const control = button('', t('Check out {ref}', { ref }), checkout, 'text-button ref-checkout');
        control.setAttribute('aria-label', control.title);
        control.append(icon('check'));
        row.append(pick, control);
        parent.append(row);
      }
      if (key === 'local' || key === 'remote') {
        function renderBranchTree(node, parent) {
          for (const { ref, name, child } of node.entries) {
            if (!child) { renderRef(ref, parent, name); continue; }
            const folder = group(`refs:${key}:${child.path}`, child.name, '', undefined, true);
            folder.classList.add('ref-folder');
            if (query) folder.open = true;
            parent.append(folder);
            renderBranchTree(child, folder);
            const count = key === 'remote' && counts.get(child.path);
            if (count > child.count) folder.append(expand('remote:' + child.path, count));
          }
        }
        renderBranchTree(pathTree(values, true), section);
      } else {
        for (const ref of values) renderRef(ref, section);
      }
      function expand(id, count) {
        return button(t('Show all ({count})', { count }), '', () => {
          expandedRefs.add(id);
          renderRefs();
        }, 'text-button');
      }
      if (key === 'remote') {
        if (!query) for (const name of state.refs.emptyRemotes || []) section.append(group('refs:remote:' + name, name, 0));
      } else if (matches.length > values.length) section.append(expand(key, matches.length));
      fragment.append(section);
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
    highlightRef();
  }


  let detailRequest = 0;
  function resetSelection() {
    if (state.selected) {
      detailRequest++;
      send({ type: 'cancelDetails' });
    }
    selectedHashes = [];
    selectionAnchor = null;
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

  function select(hash) {
    endJump(true);
    state.selected = hash;
    state.details = null;
    send({ type: 'select', request: ++detailRequest, hash, ...(state.compare ? { compare: state.compare } : {}) });
    renderCommits();
    renderDetails();
  }
  function setCompare(hash) {
    state.compare = hash;
    if (!hash) selectedHashes = state.selected ? [state.selected] : [];
    if (state.selected) select(state.selected);
    else { renderCommits(); renderDetails(); }
  }

  const svgNS = 'http://www.w3.org/2000/svg';
  const probe = el('div', 'commit-row');
  commitList.append(probe);
  const rowHeight = probe.offsetHeight || 32;
  function viewportPageSize() {
    return Math.min(250, Math.max(50, Math.ceil(commitList.clientHeight / rowHeight * 2.5)));
  }
  function loadMore() {
    if (pendingJump || !state.hasMore || !pageStatus.hidden || filterTimer !== undefined) return;
    retry.hidden = true;
    pageStatus.hidden = false;
    send({ type: 'loadMore', pageSize: viewportPageSize() });
  }
  function checkBottom(scrolled = false) {
    const { clientHeight, scrollHeight, scrollTop } = commitList;
    if (!state.hasMore || !retry.hidden || !clientHeight) return;
    if (scrollHeight <= clientHeight || (scrolled && scrollTop + clientHeight >= scrollHeight - 150)) loadMore();
  }
  const LONG_EDGE_THRESHOLD = 16;
  const laneSpacing = 15;
  const laneX = lane => 8 + lane * laneSpacing;
  const mid = rowHeight / 2;
  let graphWidth = 16;
  const overscan = 10;
  let graphRows = [];
  let visibleRows = new Map();
  let visibleStart = -1;
  let visibleEnd = -1;
  let scrollFrame = 0;
  function svgNode(name, attrs) {
    const node = document.createElementNS(svgNS, name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
  }
  const colors = ['purple', 'blue', 'green', 'orange', 'yellow', 'red'].map(name => `var(--lane-${name})`);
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
  app.append(jumpTip);
  let positions = new Map(), pendingJump, flashHash, jumpSequence = 0;

  function endJump(cancel = false) {
    if (cancel && pendingJump) send({ type: 'cancelJump', jumpId: pendingJump.jumpId });
    pendingJump = undefined;
    jumpBanner.hidden = true;
  }
  function jumpProgress(count) {
    jumpLabel.textContent = t('Loading history to jump to {hash}… ({count} commits loaded)', {
      hash: pendingJump.hash.slice(0, 8), count: count.toLocaleString()
    });
    jumpBanner.hidden = false;
  }
  function scrollToCommit(hash) {
    jumpTip.hidden = true;
    endJump(true);
    showError('');
    const index = positions.get(hash);
    if (index === undefined) {
      pageStatus.hidden = retry.hidden = true;
      pendingJump = { hash, jumpId: ++jumpSequence };
      jumpProgress(state.commits.length);
      send({ type: 'jump', ...pendingJump });
      return;
    }
    selectedHashes = [hash];
    selectionAnchor = flashHash = hash;
    state.compare = null;
    select(hash);
    const top = Math.max(0, (index + .5) * rowHeight - commitList.clientHeight / 2);
    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    commitList.scrollTo({ top, behavior: reducedMotion ? 'auto' : 'smooth' });
  }

  function jumpArrow(cx, { hash, stroke }, slot, up) {
    const target = state.commits[positions.get(hash)];
    const label = target?.subject && target.author
      ? t('Jump to "{subject}" by {author}', { subject: target.subject, author: target.author })
      : t('Jump to {hash}', { hash: hash.slice(0, 8) });
    const dx = (slot + .5) * laneSpacing;
    const direction = up ? -1 : 1;
    const stem = `M ${cx} ${mid} l ${dx} ${direction * (mid - 8)} v ${direction * 5}`;
    const d = `M ${cx + dx} ${up ? 3 : rowHeight - 3} ` + (up ? 'm -3 3 l 3 -3 3 3' : 'm -3 -3 l 3 3 3 -3');
    const group = svgNode('g', { class: 'graph-jump-target', color: stroke, 'data-target': hash,
      role: 'button', tabindex: 0, 'aria-label': label });
    const hit = svgNode('rect', { x: cx + dx - 8, y: up ? 0 : rowHeight - 16, width: 16, height: 16, fill: 'transparent' });
    group.append(svgNode('path', { class: 'edge-break', d: stem, stroke }), hit,
      svgNode('path', { class: 'jump-halo', d }), svgNode('path', { class: 'jump-chevron', d }));
    function showTip() {
      const box = hit.getBoundingClientRect();
      jumpTip.textContent = label;
      jumpTip.hidden = false;
      const width = jumpTip.offsetWidth, height = jumpTip.offsetHeight;
      const left = box.right + 8 + width <= window.innerWidth ? box.right + 8 : box.left - width - 8;
      jumpTip.style.left = Math.max(4, left) + 'px';
      jumpTip.style.top = Math.max(4, Math.min(box.top + 8 - height / 2, window.innerHeight - height - 4)) + 'px';
    }
    function hideTip() {
      if (!group.matches(':hover, :focus-visible')) jumpTip.hidden = true;
    }
    group.addEventListener('pointerenter', showTip);
    group.addEventListener('focus', showTip);
    group.addEventListener('pointerleave', hideTip);
    group.addEventListener('blur', hideTip);
    function jump(event) {
      event.stopPropagation();
      scrollToCommit(hash);
    }
    group.addEventListener('click', jump);
    group.addEventListener('keydown', event => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      if (!event.repeat) jump(event);
    });
    return group;
  }

  function prepareGraph() {
    positions = new Map();
    state.commits.forEach((commit, i) => positions.set(commit.hash, i));
    // Broken edges retain their segment color but never occupy a lane.
    const pending = new Map();
    const lanes = new Map();
    let free = 0;
    function leftmost() {
      while (lanes.has(free)) free++;
      return free;
    }
    let next = 0;
    const fresh = (avoid) => {
      let color = colors[next++ % colors.length];
      if (color === avoid) color = colors[next++ % colors.length];
      return color;
    };
    graphWidth = 16;
    graphRows = state.commits.map((commit, row) => {
      const parents = Array.isArray(commit.parents) ? commit.parents : [];
      const segment = pending.get(commit.hash);
      pending.delete(commit.hash);
      const lane = segment?.lane ?? leftmost();
      lanes.delete(lane);
      free = Math.min(free, lane);
      // Continuous edges can span the whole history. Only snapshot lanes inside the SVG width cap.
      const before = [];
      for (let i = 0; laneX(i) < 140; i++) {
        if (lanes.has(i)) before.push([i, lanes.get(i)]);
      }
      const branch = Array.isArray(commit.refs) && commit.refs.some(ref => /^refs\/(heads|remotes)\//.test(ref));
      const color = !segment || segment.shared || (branch && !segment.split) ? fresh(segment?.color) : segment.color;
      const edges = [];
      const outgoing = [];
      const reconnect = segment?.children ?? [];
      parents.forEach((parent, index) => {
        const distance = (positions.get(parent) ?? state.commits.length) - row;
        // A clock-skewed parent already passed its row and cannot close a new lane.
        if (distance <= 0) {
          if (distance < 0) reconnect.push({ hash: parent, stroke: color });
          return;
        }
        let edge = pending.get(parent);
        if (edge) edge.shared = true;
        else {
          const split = parents.length > 1;
          edge = { color: split ? fresh(color) : color, split };
          pending.set(parent, edge);
        }
        if (collapseLongEdges && distance > LONG_EDGE_THRESHOLD) {
          (edge.children ??= []).push({ hash: commit.hash, stroke: edge.color });
          outgoing.push({ hash: parent, stroke: edge.color });
          return;
        }
        if (edge.lane === undefined) {
          edge.lane = index === 0 ? lane : leftmost();
          lanes.set(edge.lane, edge.color);
        }
        edges.push({ target: edge.lane, stroke: edge.color });
        graphWidth = Math.max(graphWidth, laneX(edge.lane) + 8);
      });
      const slots = Math.max(outgoing.length, reconnect.length);
      graphWidth = Math.max(graphWidth, laneX(lane) + (slots ? slots * laneSpacing + 1 : 8));
      return { lane, color, before, edges, incoming: segment?.lane !== undefined && segment.color, outgoing, reconnect };
    });
    return positions;
  }
  function renderCommits() {
    jumpTip.hidden = true;
    const focused = document.activeElement && document.activeElement.classList.contains('commit-main') ? document.activeElement.dataset.index : null;
    visibleRows.clear();
    visibleStart = visibleEnd = -1;
    renderVisibleCommits();
    if (focused !== null) {
      const target = commitList.querySelector(`.commit-main[data-index="${focused}"]`);
      if (target) target.focus({ preventScroll: true });
    }
  }
  function renderVisibleCommits() {
    const start = Math.min(state.commits.length, Math.max(0, Math.floor(commitList.scrollTop / rowHeight) - overscan));
    const end = Math.min(state.commits.length, Math.ceil((commitList.scrollTop + commitList.clientHeight) / rowHeight) + overscan);
    if (start === visibleStart && end === visibleEnd) return;
    visibleStart = start;
    visibleEnd = end;
    const fragment = document.createDocumentFragment();
    const top = el('div', 'virtual-spacer');
    top.style.height = `${start * rowHeight}px`;
    fragment.append(top);
    const nextRows = new Map();
    for (let index = start; index < end; index++) {
      const cached = visibleRows.get(index);
      if (cached) {
        nextRows.set(index, cached);
        fragment.append(cached);
        continue;
      }
      const commit = state.commits[index];
      const { lane, color, before, edges, incoming, outgoing, reconnect } = graphRows[index];
      // A shared width aligns subjects. Without a viewBox narrow columns clip instead of scaling lanes.
      const graph = svgNode('svg', { width: graphWidth, height: rowHeight, 'aria-hidden': !outgoing.length && !reconnect.length, class: 'graph' });
      const cx = laneX(lane);
      for (const [i, stroke] of before) {
        graph.append(svgNode('path', { d: `M ${laneX(i)} 0 V ${rowHeight}`, stroke }));
      }
      if (incoming) graph.append(svgNode('path', { d: `M ${cx} 0 V ${mid}`, stroke: incoming }));
      for (const { target, stroke } of edges) {
        const line = target === lane ? `v ${mid}` : `l ${laneX(target) - cx} ${mid}`;
        graph.append(svgNode('path', { d: `M ${cx} ${mid} ${line}`, stroke }));
      }
      reconnect.forEach((edge, slot) => graph.append(jumpArrow(cx, edge, slot, true)));
      outgoing.forEach((edge, slot) => graph.append(jumpArrow(cx, edge, slot, false)));
      graph.append(svgNode('circle', { cx, cy: mid, r: 4, fill: color }));
      const row = el('div', 'commit-row' + (selectedHashes.includes(commit.hash) ? ' selected' : '') + (state.compare === commit.hash ? ' comparing' : ''));
      if (flashHash === commit.hash && state.selected === flashHash) {
        row.classList.add('jump-flash');
        flashHash = undefined;
      }
      row.setAttribute('role', 'listitem');
      row.setAttribute('aria-setsize', String(state.commits.length));
      row.setAttribute('aria-posinset', String(index + 1));
      const isHead = Boolean(state.headHash) && commit.hash === state.headHash;
      const multi = selectedHashes.length > 1 && selectedHashes.includes(commit.hash);
      const branchName = commit.refs?.find(ref => ref.startsWith('refs/heads/'))
        ?? commit.refs?.find(ref => ref.startsWith('refs/remotes/'));
      context(row, { webviewSection: multi ? 'commitSelection' : 'commit', target: commit.hash, hash: commit.hash, branchName, isHead, bisectActive: !!state.bisectActive, ...(multi ? { hashes: selectedHashes } : {}) });
      const main = button('', t('Select {hash}', { hash: commit.hash }), (event) => {
        if (event.shiftKey && selectionAnchor && state.commits.some(item => item.hash === selectionAnchor)) {
          const anchor = state.commits.findIndex(item => item.hash === selectionAnchor);
          selectedHashes = state.commits.slice(Math.min(anchor, index), Math.max(anchor, index) + 1).map(item => item.hash);
          state.compare = selectedHashes.length === 2 ? selectedHashes.find(hash => hash !== commit.hash) : null;
          select(commit.hash);
        } else if (event.ctrlKey || event.metaKey) {
          selectedHashes = selectedHashes.includes(commit.hash) ? selectedHashes.filter(hash => hash !== commit.hash) : [...selectedHashes, commit.hash];
          if (!selectedHashes.length) return clearSelection();
          selectionAnchor = commit.hash;
          const active = selectedHashes.includes(state.selected) ? state.selected : selectedHashes[0];
          state.compare = selectedHashes.length === 2 ? selectedHashes.find(hash => hash !== active) : null;
          select(active);
        } else {
          selectedHashes = [commit.hash];
          selectionAnchor = commit.hash;
          state.compare = null;
          select(commit.hash);
        }
      }, 'commit-main');
      main.dataset.index = String(index);
      const summary = el('span', 'commit-summary');
      const title = el('span', 'subject', commit.subject || t('(no subject)'));
      if (commit.bisect === 'good' || commit.bisect === 'bad') {
        const badge = el('span', 'ref-badge bisect-' + commit.bisect, 'bisect: ' + commit.bisect);
        badge.title = 'refs/bisect/' + (commit.bisect === 'bad' ? 'bad' : 'good-' + commit.hash);
        summary.append(badge);
      }
      summary.append(title);
      if (commit.outsideScope) summary.append(el('span', 'ref-badge', t('Outside current history')));
      if (state.compare === commit.hash) summary.append(el('span', 'compare-badge', t('COMPARE')));
      if (Array.isArray(commit.refs) && commit.refs.length) summary.append(refBadge(commit.refs));
      const date = el('span', 'commit-date', relativeDate(commit.date));
      date.title = displayDate(commit.date);
      const content = el('span', 'commit-content');
      // Keep focusable SVG controls beside the row button, aligned with its graph spacer.
      const spacer = el('span', 'graph-space');
      spacer.style.width = graphWidth + 'px';
      content.append(spacer, summary);
      const author = el('span', 'commit-author', commit.author);
      author.title = commit.author;
      title.title = title.textContent;
      main.append(content, author, date);
      row.append(main, graph);
      nextRows.set(index, row);
      fragment.append(row);
    }
    visibleRows = nextRows;
    const bottom = el('div', 'virtual-spacer');
    bottom.style.height = `${(state.commits.length - end) * rowHeight}px`;
    fragment.append(bottom);
    if (!state.commits.length) fragment.append(el('div', 'empty', t('No commits to display')));
    fragment.append(sentinel);
    commitList.replaceChildren(fragment);
  }

  commitList.addEventListener('scroll', () => {
    jumpTip.hidden = true;
    if (!scrollFrame) scrollFrame = requestAnimationFrame(() => { scrollFrame = 0; renderVisibleCommits(); checkBottom(true); });
  });
  new ResizeObserver(() => { renderVisibleCommits(); checkBottom(); }).observe(commitList);

  commitList.addEventListener('keydown', (event) => {
    if (event.key === 'End' || event.key === 'PageDown') checkBottom(true);
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const active = document.activeElement;
    if (!active || !active.classList.contains('commit-main')) return;
    const next = Number(active.dataset.index) + (event.key === 'ArrowDown' ? 1 : -1);
    if (next < 0 || next >= state.commits.length) return;
    event.preventDefault();
    if (next * rowHeight < commitList.scrollTop) commitList.scrollTop = next * rowHeight;
    else if ((next + 1) * rowHeight > commitList.scrollTop + commitList.clientHeight) commitList.scrollTop = (next + 1) * rowHeight - commitList.clientHeight;
    renderVisibleCommits();
    const target = commitList.querySelector(`.commit-main[data-index="${next}"]`);
    if (target) target.focus();
  });

  // Only signed commits and tags get a row; unsigned is the norm and not worth the space.
  const signedCommit = (detail) => Boolean(detail.signature && detail.signature.status && detail.signature.status !== 'N');

  // GPG keys can be fetched or trusted from here; SSH fingerprints and unknown keys cannot.
  const isPgpKey = key => typeof key === 'string' && /^[0-9A-Fa-f]{8,40}$/.test(key);
  function signatureNode(className, iconName, text, title, key, action, email, signature) {
    const node = el('span', className);
    if (title) node.title = title;
    node.append(icon(iconName), el('span', '', text));
    if (state.gpgUnavailable || signature?.protected || !isPgpKey(key)) return node;
    const fingerprint = signature?.fingerprint || reviewedKeys.get(key);
    if (fingerprint) {
      const label = `Remove external public key ${key}`;
      const remove = button('', label, () => send({ type: 'deletePublicKey', keyId: key, fingerprint }), 'key-action key-delete');
      remove.setAttribute('aria-label', label);
      remove.append(icon('trash'));
      node.append(remove);
    } else if (['G', 'U', 'valid', 'untrusted'].includes(signature?.status) && !signature.reason) {
      // Only reveal deletion after an explicit request checks for local secret keys.
      const label = t('Review public key {key} for removal', { key });
      const review = button('', label, () => send({ type: 'reviewPublicKey', keyId: key }), 'text-button key-review');
      review.setAttribute('aria-label', label);
      review.append(icon('key'));
      node.append(review);
    }
    if (!action) return node;
    const busy = busyKeys.get(key);
    const label = action === 'importPublicKey' ? t('Preview public key {key}', { key }) : t('Trust public key {key}', { key });
    const control = button('', label, () => send({ type: action, keyId: key, ...(email ? { email } : {}) }), 'key-action');
    control.setAttribute('aria-label', label);
    control.disabled = Boolean(busy);
    control.append(icon(busy ? 'loading' : action === 'importPublicKey' ? 'cloud-download' : 'shield'));
    node.append(control);
    if (busy) node.append(el('span', 'key-progress', t(busy === 'fetching' ? 'Fetching key {key}…' : 'Importing key {key}…', { key })));
    return node;
  }

  const signatureStyles = {
    'missing-key': ['signature-info', 'info'],
    untrusted: ['signature-warning', 'warning'],
    valid: ['signature-good', 'verified-filled'],
    bad: ['signature-bad', 'error'],
    unknown: ['signature-warning', 'question']
  };

  function renderTagSignatures(box, detail) {
    clear(box);
    let labelled = signedCommit(detail);
    const row = (className, iconName, text, extra, key, action, email, signature) => {
      const badge = signatureNode('signature-badge tag-signature ' + className, iconName, text, extra, key, action, email, signature);
      box.append(el('span', 'meta-label', labelled ? '' : t('Signature')), badge);
      labelled = true;
    };
    if (detail.tags === null) return row('signature-warning', 'question', t('Could not verify tag signatures'));
    for (const tag of detail.tags || []) {
      if (tag.status === 'unsigned') continue;
      const { name, status, signer, key, reason } = tag;
      const labels = {
        valid: 'Good signature',
        untrusted: reason === 'expired' ? 'Signed (expired)' : reason === 'revoked' ? 'Signed (revoked key)' : 'Signed (untrusted key)',
        'missing-key': key ? 'Unverified (no public key {key})' : 'Unverified (cannot verify)',
        bad: 'Bad signature'
      };
      const label = labels[status] || 'Unknown signature status';
      const [className, iconName] = signatureStyles[reason === 'expired' || reason === 'revoked' ? 'bad' : status] || signatureStyles.unknown;
      // The missing-key label already names the key.
      const details = [signer && t('Signer: {signer}', { signer }), key && status !== 'missing-key' && t('Key: {key}', { key })].filter(Boolean);
      const text = [t('Tag {name}: {status}', { name, status: t(label, { key }) }), ...details].join(' · ');
      // An expired or revoked key is not something to trust.
      const action = status === 'missing-key' ? 'importPublicKey' : status === 'untrusted' && !reason ? 'trustPublicKey' : undefined;
      row(className, iconName, text, text, key, action, tag.email, tag);
    }
  }

  function renderSignature(meta, detail) {
    clear(meta);
    if (signedCommit(detail)) {
      const { status, signer, key } = detail.signature;
      const labels = {
        G: 'Good signature', B: 'Bad signature', U: 'Signed (untrusted key)',
        X: 'Good signature, expired', Y: 'Good signature, expired key',
        R: 'Good signature, revoked key', E: 'Unverified (missing key)'
      };
      const kind = { G: 'valid', U: 'untrusted', E: 'missing-key', B: 'bad', X: 'bad', Y: 'bad', R: 'bad' }[status];
      const [className, iconName] = signatureStyles[kind] || signatureStyles.unknown;
      const label = status === 'E' && isPgpKey(key) ? t('Unverified (no public key {key})', { key })
        : t(labels[status] || 'Unknown signature status') + (['G', 'U'].includes(status) && isPgpKey(key) ? ' · ' + key : '');
      const title = [label, signer && t('Signer: {signer}', { signer }), key && t('Key: {key}', { key }), t('Git status: {status}', { status })].filter(Boolean).join('\n');
      const signature = signatureNode('signature-badge ' + className, iconName,
        label, title, key, { E: 'importPublicKey', U: 'trustPublicKey' }[status], status === 'E' ? detail.committer && detail.committer.email : undefined, detail.signature);
      meta.append(el('span', 'meta-label', t('Signature')), signature);
    }
  }

  const detailSash = el('div', 'details-sash');
  detailSash.tabIndex = 0;
  detailSash.setAttribute('role', 'separator');
  detailSash.setAttribute('aria-orientation', 'horizontal');
  detailSash.setAttribute('aria-label', t('Resize changed files'));
  detailSash.setAttribute('aria-valuemin', '15');
  detailSash.setAttribute('aria-valuemax', '85');
  let filesPercent;
  function splitDetails(value, save = true) {
    filesPercent = Math.max(15, Math.min(85, Math.round(value)));
    detailsPanel.style.gridTemplateRows = `${filesPercent}fr 5px ${100 - filesPercent}fr`;
    detailSash.setAttribute('aria-valuenow', String(filesPercent));
    if (save) vscode.setState({ ...vscode.getState(), filesPercent });
  }
  splitDetails(vscode.getState?.()?.filesPercent ?? 55, false);
  detailSash.addEventListener('pointerdown', event => {
    if (event.button !== 0) return;
    detailSash.setPointerCapture(event.pointerId);
    detailSash.classList.add('dragging');
    event.preventDefault();
  });
  detailSash.addEventListener('pointermove', event => {
    if (!detailSash.hasPointerCapture(event.pointerId)) return;
    const { top, height } = detailsPanel.getBoundingClientRect();
    splitDetails(100 * (event.clientY - top - 2.5) / (height - 5), false);
  });
  detailSash.addEventListener('lostpointercapture', () => {
    detailSash.classList.remove('dragging');
    splitDetails(filesPercent);
  });
  detailSash.addEventListener('keydown', event => {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    splitDetails(filesPercent + (event.key === 'ArrowUp' ? -5 : 5));
  });

  function renderDetails() {
    clear(detailsPanel);
    detailsPanel.hidden = detailsSplitter.hidden = selectedHashes.length === 0;
    if (detailsPanel.hidden) return;
    const detail = state.details;
    const heading = el('header', 'details-heading');
    const subject = detail ? (detail.message || t('(no message)')).split('\n')[0] : t('Loading commit details…');
    const close = button('', t('Close commit details (Esc)'), clearSelection, 'details-close');
    close.setAttribute('aria-label', t('Close commit details'));
    close.append(icon('close'));
    const list = Array.isArray(detail?.files) ? detail.files : [];
    const total = detail?.total ?? list.length;
    const top = el('div', 'details-files');
    const content = el('div', 'files-content');
    const info = el('div', 'details-content');
    heading.append(el('h2', 'files-heading', detail ? t('CHANGED FILES · {count}', { count: total }) : subject), close);
    top.append(heading);
    detailsPanel.append(top, detailSash, info);
    if (state.compare) {
      const comparison = el('div', 'comparison', t('Comparing with {hash}', { hash: state.compare.slice(0, 12) }));
      comparison.append(button(t('Clear comparison'), '', () => setCompare(null), 'text-button'));
      top.append(comparison);
    }
    if (!detail) return;
    top.append(content);
    info.append(el('div', 'detail-hash', detail.hash));
    const meta = el('div', 'metadata');
    const field = (label, value) => {
      if (value) meta.append(el('span', 'meta-label', t(label)), el('span', 'meta-value', value));
    };
    const person = (name, email) => [name, email && `<${email}>`].filter(Boolean).join(' ');
    field('Author', person(detail.author, detail.email));
    const committer = detail.committer;
    if (committer) {
      const otherDate = Date.parse(committer.date) !== Date.parse(detail.date);
      field('Committer', [person(committer.name, committer.email), otherDate && displayDate(committer.date)].filter(Boolean).join(' · '));
    }
    field('Date', displayDate(detail.date));
    if (detail.parents?.length) {
      const parents = el('span', 'meta-value parent-links');
      for (const hash of detail.parents) {
        parents.append(button(hash, t('Jump to {hash}', { hash }), () => scrollToCommit(hash), 'text-button parent-link'));
      }
      meta.append(el('span', 'meta-label', t('Parents')), parents);
    }
    field('Refs', (Array.isArray(detail.refs) ? detail.refs : []).join(', '));
    const signatureBox = el('div', 'commit-signature');
    renderSignature(signatureBox, detail);
    const tagBox = el('div', 'tag-signatures');
    renderTagSignatures(tagBox, detail);
    meta.append(signatureBox, tagBox);
    info.append(meta);
    info.append(el('h2', 'details-title', subject));
    // Drop blank lines around the body, but keep the indentation of its first line.
    const body = (detail.message || '').split('\n').slice(1).join('\n').replace(/^(?:[ \t\r]*\n)+/, '').trimEnd();
    if (body) info.append(el('pre', 'message-body', body));
    const files = detail.expanded ? list : list.slice(0, 1000);
    if (state.compare && files.length) {
      content.append(button(t('Open multi-file diff'), t('Show all changes'), () => send({ type: 'multiDiff', hash: detail.hash, compare: state.compare }), 'text-button multi-diff'));
    }
    if (total > files.length) {
      const banner = el('div', 'file-page', t('Showing {count} of {total} files', {
        count: files.length.toLocaleString(), total: total.toLocaleString()
      }));
      const expand = button(t('Show all'), t('Show all'), () => {
        expand.disabled = true;
        if (list.length === total) {
          detail.expanded = true;
          renderDetails();
        } else send({ type: 'showAllFiles', request: detailRequest });
      }, 'text-button');
      banner.append(expand);
      content.append(banner);
    }
    function* renderFolder(node, parent) {
      for (let child of node.children.values()) {
        const names = [child.name];
        const keys = ['files:' + child.path];
        while (!child.entries.length && child.children.size === 1) {
          child = child.children.values().next().value;
          names.push(child.name);
          keys.push('files:' + child.path);
        }
        const folder = group(keys[0], names.join('/'), child.count, keys, true);
        folder.classList.add('file-folder');
        parent.append(folder);
        yield* renderFolder(child, folder);
      }
      for (const file of node.entries) {
        const fileButton = button('', t('Open diff for {path}', { path: file.path }), () => send({ type: 'diff', path: file.path, hash: detail.hash, ...(state.compare ? { compare: state.compare } : {}), ...(file.status ? { status: file.status } : {}) }), 'file-row');
        context(fileButton, { webviewSection: 'file', target: file.path, path: file.path, hash: detail.hash, ...(state.compare ? { compare: state.compare } : {}), ...(file.status ? { status: file.status } : {}), ...(file.oldPath ? { oldPath: file.oldPath } : {}) });
        const status = typeof file.status === 'string' ? file.status.charAt(0).toUpperCase() : '';
        fileButton.append(icon(fileIcon(file.path)), el('span', 'file-path', file.path.split('/').pop()));
        if (status) fileButton.append(el('span', 'file-status status-' + (/^[A-Z]$/.test(status) ? status : 'unknown'), `(${status})`));
        if (file.oldPath) fileButton.title += ` (${file.oldPath} → ${file.path})`;
        parent.append(fileButton);
        yield;
      }
    }
    const rows = renderFolder(pathTree(files), content);
    function drawBatch() {
      if (content.isConnected === false) return;
      const batch = files.length > 1000 ? 250 : files.length + 1;
      for (let i = 0; i < batch; i++) if (rows.next().done) return;
      requestAnimationFrame(drawBatch);
    }
    drawBatch();
  }

  let frameReported = false;
  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.request !== undefined && message.request !== detailRequest) return;
    if (message.type === 'treeIndent') return document.documentElement.style.setProperty('--idea-tree-indent', message.indent + 'px');
    if (message.type === 'jumpProgress' || message.type === 'jumpCancelled' || message.type === 'jumpError') {
      if (message.jumpId !== pendingJump?.jumpId) return;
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
    if (message.type === 'refList') {
      state.refs = message.refs;
      return renderRefs();
    }
    if (message.type === 'graphConfig') return setEdgeMode(message.collapseLongEdges);
    if (message.type === 'init') {
      setEdgeMode(message.collapseLongEdges !== false);
      if (message.refs) state.refs = message.refs;
      selectedSidebarRef = undefined;
      for (const [key, placeholder] of filterDefinitions) {
        filterInputs[key].placeholder = t(placeholder);
        filterInputs[key].setAttribute('aria-label', t(placeholder));
        if (filterPickers[key]) {
          filterPickers[key].title = t('Choose {name}', { name: t(placeholder) });
          filterPickers[key].setAttribute('aria-label', filterPickers[key].title);
        }
      }
      renderRefs(); renderCommits(); renderDetails();
    } else if (message.type === 'preview') {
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
      const destination = pendingJump && incoming.jumpId === pendingJump.jumpId ? incoming.jumpHash : undefined;
      if (incoming.jumpId !== undefined && !destination) return;
      endJump();
      state.bisectActive = Boolean(incoming.bisectActive);
      state.commits = Array.isArray(incoming.commits) ? incoming.commits : [];
      if (incoming.filters && (incoming.filters.branch || '') !== (state.filters.branch || '')) resetSelection();
      const loadedHashes = prepareGraph();
      selectedHashes = selectedHashes.filter(hash => loadedHashes.has(hash) || incoming.selection?.includes(hash));
      if (!selectedHashes.length) resetSelection();
      const active = selectedHashes.includes(state.selected) ? state.selected : selectedHashes[0];
      const compare = selectedHashes.length === 2 ? selectedHashes.find(hash => hash !== active) : null;
      const selectionChanged = active && (active !== state.selected || compare !== state.compare);
      state.compare = compare;
      if (!loadedHashes.has(selectionAnchor)) selectionAnchor = active || null;
      if (incoming.refs) {
        state.refs = incoming.refs;
        state.branch = incoming.branch || '';
        state.headHash = incoming.headHash || '';
        state.dirty = incoming.dirty;
      }
      state.hasMore = Boolean(incoming.hasMore);
      if (incoming.filters) {
        state.filters = incoming.filters;
        // A pending debounce means the user is still typing; keep their text.
        for (const [key] of filterDefinitions) if (key !== 'text' || filterTimer === undefined) filterInputs[key].value = incoming.filters[key] || '';
        updateFilterLabels();
      }
      showError(incoming.error);
      if (incoming.refs) renderRefs();
      else highlightRef();
      if (destination && loadedHashes.has(destination)) return scrollToCommit(destination);
      if (incoming.focusHash && loadedHashes.has(incoming.focusHash)) {
        const hash = incoming.focusHash;
        selectedHashes = [hash];
        selectionAnchor = hash;
        state.compare = null;
        const index = state.commits.findIndex(commit => commit.hash === hash);
        commitList.scrollTop = Math.max(0, index * rowHeight - commitList.clientHeight / 2);
        select(hash);
      } else if (selectionChanged || (active && incoming.reloadDetails)) select(active);
      else { renderCommits(); renderDetails(); }
      checkBottom();
    } else if (message.type === 'gpgUnavailable') {
      state.gpgUnavailable = true;
      renderDetails();
    } else if (message.type === 'externalKey') {
      reviewedKeys.set(message.keyId, message.fingerprint);
      renderDetails();
    } else if (message.type === 'keyImport' || message.type === 'keyTrust' || message.type === 'keyChanged') {
      if (message.state === 'done') reviewedKeys.clear();
      if (message.state === 'fetching' || message.state === 'running') busyKeys.set(message.keyId, message.state);
      else busyKeys.delete(message.keyId);
      renderDetails();
      // Ask for the details again, which re-runs commit and tag verification.
      if (message.state === 'done' && state.selected) send({ type: 'select', request: ++detailRequest, hash: state.selected, ...(state.compare ? { compare: state.compare } : {}) });
    } else if (message.type === 'allFiles' && state.details && !state.details.expanded) {
      state.details.files = state.details.files.concat(message.files);
      state.details.expanded = true;
      renderDetails();
    } else if (message.type === 'commitSignature' && state.details && message.hash === state.selected) {
      state.details.signature = message.signature;
      const box = detailsPanel.querySelector('.commit-signature');
      if (box) renderSignature(box, state.details);
      const tags = detailsPanel.querySelector('.tag-signatures');
      if (tags?.firstChild) tags.firstChild.textContent = signedCommit(state.details) ? '' : t('Signature');
    } else if (message.type === 'tagSignatures' && state.details && message.hash === state.details.hash) {
      state.details.verifyingTags = false;
      state.details.tags = message.tags;
      // Update only the tag rows, so the panel keeps its scroll position and focus.
      const tagBox = detailsPanel.querySelector('.tag-signatures');
      if (tagBox) renderTagSignatures(tagBox, state.details);
    } else if (message.type === 'details' && message.details && message.details.hash === state.selected) {
      state.details = message.details;
      renderDetails();
    } else if (message.type === 'error') showError(message.message);
  });

  showError('');
  renderRefs(); renderCommits(); renderDetails();
  send({ type: 'ready', pageSize: viewportPageSize() });
})();
