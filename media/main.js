(() => {
  'use strict';

  const vscode = acquireVsCodeApi();
  const send = (message) => vscode.postMessage(message);
  const state = { commits: [], refs: {}, filters: {}, selected: null, compare: null, details: null, hasMore: false };
  let selectedHashes = [];
  let selectionAnchor = null;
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
  refSearchBox.append(icon('search'), refSearch);
  const refTree = el('div', 'ref-tree');
  sidebar.append(refSearchBox, refTree);
  refSearch.addEventListener('input', () => renderRefs());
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
  layout.append(sidebar, splitter(sidebar, 'left', t('Resize branches panel')), center, splitter(detailsPanel, 'right', t('Resize details panel')), detailsPanel);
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
  const emitFilters = () => {
    clearTimeout(filterTimer);
    filterTimer = undefined;
    const values = { ...searchOptions };
    for (const [key] of filterDefinitions) values[key] = filterInputs[key].value;
    state.filters = values;
    send({ type: 'filter', filters: values });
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
  updateFilterLabels();
  const commitList = el('div', 'commit-list');
  commitList.setAttribute('role', 'list');
  const more = button(t('Load more commits'), '', () => send({ type: 'loadMore' }), 'load-more');
  center.append(filters, commitList, more);

  function showError(message) {
    error.textContent = message || '';
    error.hidden = !message;
  }

  function renderRefs() {
    clear(refTree);
    const query = refSearch.value.trim().toLowerCase();
    const groups = [['local', 'Local'], ['remote', 'Remote'], ['tags', 'Tags'], ['stashes', 'Stashes']];
    for (const [key, label] of groups) {
      const allValues = Array.isArray(state.refs[key]) ? state.refs[key] : [];
      const values = query ? allValues.filter((ref) => key !== 'stashes' && ref.toLowerCase().includes(query)) : allValues;
      if (query && !values.length) continue;
      const section = group('refs:' + key, t(label), '');
      section.classList.add('ref-group');
      if (query) section.open = true;
      function renderRef(ref, parent, displayName = ref) {
        const stashLabel = key === 'stashes' ? ref : '';
        if (key === 'stashes') ref = /^(stash@\{\d+\})(?::|$)/.exec(ref)?.[1] || ref;
        const row = el('div', 'ref-row');
        const isHead = key === 'local' && Boolean(ref) && (ref === state.refs.head || ref === state.branch);
        if (ref === filterInputs.branch.value) row.classList.add('selected');
        if (isHead) row.classList.add('current-ref');
        context(row, { webviewSection: key === 'tags' ? 'tag' : key === 'stashes' ? 'stash' : 'branch', target: ref, kind: key, isHead });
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
        const pick = button('', t('Filter by {ref}', { ref }), () => {
          filterInputs.branch.value = ref;
          updateFilterLabels();
          emitFilters();
          renderRefs();
        }, 'ref-name');
        pick.append(icon(key === 'tags' || isHead ? 'tag' : 'git-branch'), document.createTextNode(' ' + displayName));
        row.append(pick);
        parent.append(row);
      }
      if (key === 'local' || key === 'remote') {
        const root = { folders: new Map(), entries: [] };
        for (const ref of values) {
          const parts = ref.split('/');
          let node = root;
          for (const part of parts.slice(0, -1)) {
            if (!node.folders.has(part)) {
              const child = { folders: new Map(), entries: [] };
              node.folders.set(part, child);
              node.entries.push({ name: part, child });
            }
            node = node.folders.get(part);
          }
          node.entries.push({ ref, name: parts[parts.length - 1] });
        }
        function renderBranchTree(node, parent, path = '') {
          for (const { ref, name, child } of node.entries) {
            if (!child) { renderRef(ref, parent, name); continue; }
            const folderPath = path ? path + '/' + name : name;
            const folder = group(`refs:${key}:${folderPath}`, name, '', undefined, true);
            folder.classList.add('ref-folder');
            if (query) folder.open = true;
            parent.append(folder);
            renderBranchTree(child, folder, folderPath);
          }
        }
        renderBranchTree(root, section);
      } else {
        for (const ref of values) renderRef(ref, section);
      }
      refTree.append(section);
    }
    const local = button(t('Local Changes ({count})', { count: state.localCount || 0 }), '', () => {
      selectedHashes = [];
      selectionAnchor = state.selected = state.compare = state.details = null;
      state.showLocal = true;
      renderRefs(); renderCommits(); renderDetails();
    }, 'text-button local-changes');
    local.setAttribute('aria-pressed', String(Boolean(state.showLocal)));
    refTree.prepend(local);
  }


  function select(hash) {
    if (state.showLocal) { state.showLocal = false; renderRefs(); }
    state.selected = hash;
    state.details = null;
    send({ type: 'select', hash, ...(state.compare ? { compare: state.compare } : {}) });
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
  const rowHeight = 32;
  const overscan = 10;
  let graphRows = [];
  let visibleStart = -1;
  let visibleEnd = -1;
  let scrollFrame = 0;
  function svgNode(name, attrs) {
    const node = document.createElementNS(svgNS, name);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    return node;
  }
  function prepareGraph() {
    const lanes = [];
    graphRows = state.commits.map((commit) => {
      const parents = Array.isArray(commit.parents) ? commit.parents : [];
      let lane = lanes.indexOf(commit.hash);
      const incoming = lane >= 0;
      if (lane < 0) { lane = lanes.indexOf(null); if (lane < 0) lane = lanes.length; lanes[lane] = commit.hash; }
      const before = lanes.slice();
      lanes[lane] = null;
      const edges = [];
      parents.forEach((parent, index) => {
        let target = lanes.indexOf(parent);
        if (target < 0) {
          target = index === 0 && lanes[lane] === null ? lane : lanes.indexOf(null);
          if (target < 0) target = lanes.length;
          lanes[target] = parent;
        }
        edges.push(target);
      });
      while (lanes.length && lanes[lanes.length - 1] === null) lanes.pop();
      return { lane, before, after: lanes.slice(), edges, incoming };
    });
  }
  function renderCommits() {
    const focused = document.activeElement && document.activeElement.classList.contains('commit-main') ? document.activeElement.dataset.index : null;
    visibleStart = visibleEnd = -1;
    renderVisibleCommits();
    if (focused !== null) {
      const target = commitList.querySelector(`.commit-main[data-index="${focused}"]`);
      if (target) target.focus({ preventScroll: true });
    }
    more.hidden = !state.hasMore;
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
    const colors = ['var(--vscode-charts-blue)', 'var(--vscode-charts-purple)', 'var(--vscode-charts-yellow)', 'var(--vscode-charts-green)', 'var(--vscode-charts-orange)', 'var(--vscode-charts-red)'];
    for (let index = start; index < end; index++) {
      const commit = state.commits[index];
      const { lane, before, after, edges, incoming } = graphRows[index];
      const width = Math.max(1, before.length, after.length) * 18 + 12;
      const graph = svgNode('svg', { width, height: rowHeight, viewBox: `0 0 ${width} ${rowHeight}`, 'aria-hidden': 'true', class: 'graph' });
      const x = (n) => 12 + n * 18;
      before.forEach((hash, i) => {
        if (hash && i !== lane) graph.append(svgNode('path', { d: `M ${x(i)} 0 V 32`, stroke: colors[i % colors.length], fill: 'none' }));
      });
      if (incoming) graph.append(svgNode('path', { d: `M ${x(lane)} 0 V 16`, stroke: colors[lane % colors.length], fill: 'none' }));
      edges.forEach((target) => graph.append(svgNode('path', { d: `M ${x(lane)} 16 C ${x(lane)} 24 ${x(target)} 24 ${x(target)} 32`, stroke: colors[target % colors.length], fill: 'none' })));
      graph.append(svgNode('circle', { cx: x(lane), cy: 16, r: 4, fill: colors[lane % colors.length] }));
      const row = el('div', 'commit-row' + (selectedHashes.includes(commit.hash) ? ' selected' : '') + (state.compare === commit.hash ? ' comparing' : ''));
      row.setAttribute('role', 'listitem');
      row.setAttribute('aria-setsize', String(state.commits.length));
      row.setAttribute('aria-posinset', String(index + 1));
      const isHead = Boolean(state.headHash) && commit.hash === state.headHash;
      const multi = selectedHashes.length > 1 && selectedHashes.includes(commit.hash);
      context(row, { webviewSection: multi ? 'commitSelection' : 'commit', target: commit.hash, hash: commit.hash, isHead, ...(multi ? { hashes: selectedHashes } : {}) });
      const main = button('', t('Select {hash}', { hash: commit.hash }), (event) => {
        if (event.shiftKey && selectionAnchor && state.commits.some(item => item.hash === selectionAnchor)) {
          const anchor = state.commits.findIndex(item => item.hash === selectionAnchor);
          selectedHashes = state.commits.slice(Math.min(anchor, index), Math.max(anchor, index) + 1).map(item => item.hash);
          state.compare = selectedHashes.length === 2 ? selectedHashes.find(hash => hash !== commit.hash) : null;
          select(commit.hash);
        } else if (event.ctrlKey || event.metaKey) {
          selectedHashes = selectedHashes.includes(commit.hash) ? selectedHashes.filter(hash => hash !== commit.hash) : [...selectedHashes, commit.hash];
          if (!selectedHashes.length) selectedHashes = [commit.hash];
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
      summary.append(title);
      for (const ref of Array.isArray(commit.refs) ? commit.refs : []) summary.append(el('span', 'ref-badge', ref));
      if (state.compare === commit.hash) summary.append(el('span', 'compare-badge', t('COMPARE')));
      const date = el('span', 'commit-date', relativeDate(commit.date));
      date.title = displayDate(commit.date);
      main.append(graph, summary, el('span', 'commit-author', commit.author), date);
      row.append(main);
      fragment.append(row);
    }
    const bottom = el('div', 'virtual-spacer');
    bottom.style.height = `${(state.commits.length - end) * rowHeight}px`;
    fragment.append(bottom);
    if (!state.commits.length) fragment.append(el('div', 'empty', t('No commits to display')));
    commitList.replaceChildren(fragment);
  }

  commitList.addEventListener('scroll', () => {
    if (!scrollFrame) scrollFrame = requestAnimationFrame(() => { scrollFrame = 0; renderVisibleCommits(); });
  });
  new ResizeObserver(() => renderVisibleCommits()).observe(commitList);

  commitList.addEventListener('keydown', (event) => {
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

  function renderDetails() {
    clear(detailsPanel);
    if (state.showLocal) {
      const content = el('div', 'details-content');
      content.append(el('h2', '', t('Local Changes')));
      if (!state.localCount) content.append(el('div', 'empty', t('No local changes')));
      for (const [key, label] of [['conflicts', 'Merge Conflicts'], ['staged', 'Staged Changes'], ['changes', 'Changes'], ['untracked', 'Unversioned Files']]) {
        const files = state.localChanges?.[key];
        if (!files?.length) continue;
        const section = group('local:' + key, t(label), `(${files.length})`);
        section.classList.add('ref-group');
        context(section.firstChild, { webviewSection: 'localChange', localGroup: key, wholeGroup: true });
        renderFileTree(section, files, null, key);
        content.append(section);
      }
      detailsPanel.append(content);
      return;
    }
    if (state.compare) {
      const heading = el('div', 'panel-heading details-heading');
      heading.append(button(t('Clear comparison'), '', () => setCompare(null), 'text-button'));
      detailsPanel.append(heading);
    }
    if (state.compare) detailsPanel.append(el('div', 'comparison', t('Comparing with {hash}', { hash: state.compare.slice(0, 12) })));
    const detail = state.details;
    if (!detail) {
      detailsPanel.append(el('div', 'empty', t(state.selected ? 'Loading commit details…' : 'Select a commit to view details')));
      return;
    }
    const content = el('div', 'details-content');
    content.append(el('h2', '', (detail.message || t('(no message)')).split('\n')[0]));
    content.append(el('div', 'detail-hash', detail.hash));
    const meta = el('div', 'metadata');
    const author = [detail.author, detail.email && `<${detail.email}>`].filter(Boolean).join(' ');
    if (author) meta.append(el('span', 'meta-label', t('Author')), el('span', 'meta-value', author));
    if (detail.signature && typeof detail.signature === 'object') {
      const { status, signer, key } = detail.signature;
      const labels = {
        G: 'Good signature', B: 'Bad signature', U: 'Good signature, unknown validity',
        X: 'Good signature, expired', Y: 'Good signature, expired key',
        R: 'Good signature, revoked key', E: 'Signature verification error', N: 'Not signed'
      };
      const good = status === 'G';
      const label = t(labels[status] || 'Unknown signature status');
      const signature = el('span', 'signature-badge ' + (good ? 'signature-good' : 'signature-warning'));
      signature.append(icon(good ? 'verified-filled' : 'circle-filled'), document.createTextNode(label));
      signature.title = [label, signer && t('Signer: {signer}', { signer }), key && t('Key: {key}', { key }), status && t('Git status: {status}', { status })].filter(Boolean).join('\n');
      meta.append(el('span', 'meta-label'), signature);
    }
    for (const [label, value] of [['Date', displayDate(detail.date)], ['Refs', (Array.isArray(detail.refs) ? detail.refs : []).join(', ')]]) {
      if (value) { meta.append(el('span', 'meta-label', t(label)), el('span', 'meta-value', value)); }
    }
    content.append(meta);
    const body = (detail.message || '').split('\n').slice(1).join('\n').trim();
    if (body) content.append(el('pre', 'message-body', body));
    const files = Array.isArray(detail.files) ? detail.files : [];
    if (state.compare && files.length) {
      content.append(button(t('Open multi-file diff'), t('Open all changed files in a multi-file diff'), () => send({ type: 'multiDiff', hash: detail.hash, compare: state.compare }), 'text-button multi-diff'));
    }
    content.append(el('div', 'files-heading', t('CHANGED FILES · {count}', { count: files.length })));
    if (!files.length) content.append(el('div', 'empty', t('No changed files')));
    renderFileTree(content, files, detail);
    detailsPanel.append(content);
  }

  function renderFileTree(content, files, detail, localGroup) {
    const prefix = localGroup ? 'local:' + localGroup + ':' : 'files:';
    const root = { children: new Map(), files: [], count: 0 };
    for (const file of files) {
      const parts = file.path.split('/');
      let node = root;
      let path = '';
      for (const part of parts.slice(0, -1)) {
        path = path ? path + '/' + part : part;
        if (!node.children.has(part)) node.children.set(part, { name: part, path, children: new Map(), files: [], count: 0 });
        node = node.children.get(part);
        node.count++;
      }
      node.files.push(file);
    }
    function renderFolder(node, parent) {
      for (let child of node.children.values()) {
        const names = [child.name];
        const keys = [prefix + child.path];
        while (!child.files.length && child.children.size === 1) {
          child = child.children.values().next().value;
          names.push(child.name);
          keys.push(prefix + child.path);
        }
        const folder = group(keys[0], names.join('/'), child.count, keys, true);
        folder.classList.add('file-folder');
        parent.append(folder);
        renderFolder(child, folder);
      }
      for (const file of node.files) {
        const data = localGroup ? { localGroup, path: file.path } : {
          path: file.path, hash: detail.hash, ...(state.compare ? { compare: state.compare } : {}), ...(file.status ? { status: file.status } : {})
        };
        const open = localGroup ? { type: 'localChange', action: 'open', ...data } : { type: 'diff', ...data };
        const fileButton = button('', t(localGroup ? 'Open {path}' : 'Open diff for {path}', { path: file.path }), () => send(open), 'file-row');
        context(fileButton, { webviewSection: localGroup ? 'localChange' : 'file', target: file.path, ...data, ...(file.oldPath ? { oldPath: file.oldPath } : {}) });
        const status = typeof file.status === 'string' ? file.status.charAt(0).toUpperCase() : '';
        fileButton.append(icon(fileIcon(file.path)), el('span', 'file-path', file.path.split('/').pop()));
        if (status) fileButton.append(el('span', 'file-status status-' + (/^[A-Z]$/.test(status) ? status : 'unknown'), `(${status})`));
        const oldPath = file.oldPath || file.originalPath;
        if (oldPath) fileButton.title += ` (${oldPath} → ${file.path})`;
        parent.append(fileButton);
      }
    }
    renderFolder(root, content);
  }

  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.type === 'init') {
      for (const [key, placeholder] of filterDefinitions) {
        filterInputs[key].placeholder = t(placeholder);
        filterInputs[key].setAttribute('aria-label', t(placeholder));
        if (filterPickers[key]) {
          filterPickers[key].title = t('Choose {name}', { name: t(placeholder) });
          filterPickers[key].setAttribute('aria-label', filterPickers[key].title);
        }
      }
      more.textContent = t('Load more commits');
      renderRefs(); renderCommits(); renderDetails();
    } else if (message.type === 'state' && message.state) {
      const incoming = message.state;
      state.commits = Array.isArray(incoming.commits) ? incoming.commits : [];
      const loadedHashes = new Set(state.commits.map(commit => commit.hash));
      selectedHashes = selectedHashes.filter(hash => loadedHashes.has(hash));
      if (!selectedHashes.includes(state.selected)) { state.selected = null; state.details = null; }
      if (!selectedHashes.includes(state.compare)) state.compare = null;
      prepareGraph();
      state.refs = incoming.refs && typeof incoming.refs === 'object' ? incoming.refs : {};
      state.branch = incoming.branch || '';
      state.headHash = incoming.headHash || '';
      state.localChanges = incoming.localChanges;
      state.localCount = incoming.localCount;
      state.hasMore = Boolean(incoming.hasMore);
      if (incoming.filters) {
        state.filters = incoming.filters;
        // A pending debounce means the user is still typing; keep their text.
        for (const [key] of filterDefinitions) if (key !== 'text' || filterTimer === undefined) filterInputs[key].value = incoming.filters[key] || '';
        updateFilterLabels();
      }
      showError(incoming.error);
      renderRefs(); renderCommits(); renderDetails();
    } else if (message.type === 'details' && message.details && message.details.hash === state.selected) {
      state.details = message.details;
      renderDetails();
    } else if (message.type === 'error') showError(message.message);
  });

  showError('');
  renderRefs(); renderCommits(); renderDetails();
  send({ type: 'ready' });
})();