(() => {
  'use strict';

  const vscode = acquireVsCodeApi();
  const send = (message) => vscode.postMessage(message);
  const state = { commits: [], refs: {}, filters: {}, selected: null, compare: null, details: null, hasMore: false };
  let selectedHashes = [];
  let multiSelection = new Set();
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
  const timestamp = new Intl.DateTimeFormat(locale, {
    year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric'
  });
  const displayDate = (value) => {
    if (!value) return '';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? String(value) : timestamp.format(date);
  };
  const relativeTime = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
  const timeUnits = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]];
  const relativeDate = (value) => {
    const seconds = (value.getTime() - Date.now()) / 1000;
    const [unit, size] = timeUnits.find(([, size]) => Math.abs(seconds) >= size) || timeUnits.at(-1);
    return relativeTime.format(Math.round(seconds / size), unit);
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
      filterInputs.text.focus();
      return;
    }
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
  const search = el('div', 'search-control');
  const filterPickers = {};
  const filterDefinitions = [
    ['text', 'Search commits, hashes, or filters (author:, branch:, is:no-merges)…', 'search'], ['branch', 'Branch', 'text'],
    ['user', 'User', 'text'], ['date', 'Date', 'text'], ['path', 'Paths', 'text']
  ];
  const searchOptions = { mode: 'message', regex: false, caseSensitive: false };
  let filterTimer, updateSearchMode, rawRows, containing;
  const expandedRuns = new Set();
  const historyToggles = new Map();
  const popover = el('div', 'presentation-menu query-menu');
  const suggestions = el('div', 'presentation-menu query-suggestions');
  popover.hidden = suggestions.hidden = true;
  const authors = new Set();
  function snapshot() {
    return { ...searchOptions, ...GraphQuery.parse(filterInputs.text.value || '') };
  }
  function changeQuery(changes) {
    filterInputs.text.value = GraphQuery.format({ ...snapshot(), ...changes });
    emitFilters();
  }
  function suggest(input) {
    const suffix = input.value.match(/(?:^|\s)([a-z-]+)(?::("[^"]*|[^\s]*))?$/i);
    suggestions.replaceChildren();
    suggestions.hidden = true;
    if (!suffix) return;
    const [, name, raw] = suffix;
    const key = name.toLowerCase();
    const prefix = input.value.slice(0, -suffix[0].trimStart().length);
    const refs = state.refs;
    const choices = raw === undefined ? ['author:', 'user:', 'branch:', 'path:', 'after:', 'before:', 'date:', 'is:', 'code:', 'diff:']
      : key === 'branch' ? [...(refs.local || []), ...(refs.remote || []), ...(refs.roots || []).flatMap(r => r.refs.map(ref => ref.replace(/^refs\/(heads|remotes)\//, '')))]
      : ['author','user'].includes(key) ? authors : key === 'is' ? ['first-parent', 'no-merges', 'collapsed']
      : ['after','before','date'].includes(key) ? ['last-7-days','last-30-days', new Date().toISOString().slice(0,10)]
      : key === 'path' ? (state.details?.files || []).map(f => f.path) : [];
    const needle = (raw ?? key).replace(/^"/, '').toLowerCase();
    let count = 0;
    for (const value of choices) {
      if (typeof value !== 'string' || !value.toLowerCase().includes(needle)) continue;
      const term = raw === undefined ? value : key + ':' + GraphQuery.quote(value);
      suggestions.append(button(term, term, () => {
        input.value = prefix + term + (raw === undefined ? '' : ' ');
        input.focus();
        input.dispatchEvent(new Event('input'));
      }, 'presentation-option'));
      suggestions.hidden = false;
      if (++count === 10) break;
    }
  }
  const activeBranchFilter = () => state.filters.branch || '';
  let generation = 0;
  const singleRepository = document.currentScript?.dataset.unified !== 'true';
  const emitFilters = () => {
    endJump(true);
    clearTimeout(filterTimer);
    filterTimer = undefined;
    state.filters = snapshot();
    syncFilters(state.filters);
    activity.invalidate();
    expandedRuns.clear();
    state.hasMore = false;
    older.hidden = true;
    pageStatus.hidden = retry.hidden = true;
    if (rootScopes.length) {
      resetSelection();
      commitList.scrollTop = 0;
      const f = state.filters;
      send({ ...f, type: 'rootFilters', author: f.user, since: f.date,
        roots: rootScopes.map(({ enabled, branch, path }) => ({
          enabled: enabled.checked, branch: branch.value || f.branch, path: path.value || f.path
        })) });
      return;
    }
    send({ type: 'filter', filters: state.filters, generation: ++generation, pageSize: viewportPageSize() });
  };
  function updateFilterLabels() {
    for (const [key, label] of filterDefinitions.slice(1)) {
      let value = filterInputs[key].value;
      if (key === 'date' && state.filters.until)
        value = [value && t('From {date}', { date: value }), t('To {date}', { date: state.filters.until })].filter(Boolean).join(' · ');
      filterPickers[key].replaceChildren(el('span', 'filter-label', value || t(label)), icon('chevron-down'));
      filterPickers[key].title = value || t('Choose {name}', { name: t(label) });
      filterPickers[key].setAttribute('aria-label', t('Choose {name}', { name: t(label) }) + (value ? ': ' + value : ''));
    }
  }
  function queryKeydown(event) {
    if (event.key === 'Escape') suggestions.hidden = true;
    if (event.key === 'ArrowDown' && !suggestions.hidden) { event.preventDefault(); suggestions.firstChild.focus(); }
    if (event.key === 'Enter') { suggestions.hidden = true; emitFilters(); }
  }
  function scheduleSearch(source) {
    syncSearch();
    updateSearchMode();
    if (source) suggest(source);
    else suggestions.hidden = true;
    activity.invalidate();
    endJump(true);
    if (filterTimer === undefined) {
      detailRequest++;
      send({ type: 'cancelSearch' });
    }
    clearTimeout(filterTimer);
    filterTimer = setTimeout(emitFilters, 250);
  }
  for (const [key, placeholder, type] of filterDefinitions) {
    const input = el('input', key === 'text' ? 'search-input' : 'filter-input');
    input.type = type;
    input.placeholder = t(placeholder);
    input.setAttribute('aria-label', t(placeholder));
    input.addEventListener('input', () => scheduleSearch(key === 'text' && input));
    filterInputs[key] = input;
    if (key === 'text') {
      const modes = [
        ['message', 'Aa', t('Message / Hash'), t('Search commit messages or hash prefixes.')],
        ['literal', '-S', t('Code Literal'), t('Find commits that change the number of occurrences of a string.')],
        ['pattern', '-G', t('Code Regex'), t('Find commits with added or removed lines matching a regular expression.')]
      ];
      let current = 0;
      const mode = button('', '', () => {
        current = (current + 1) % modes.length;
        searchOptions.mode = modes[current][0];
        updateMode();
        emitFilters();
        input.focus?.();
      }, 'search-mode');
      const updateMode = () => {
        const [key, symbol, label, help] = modes[current];
        mode.textContent = symbol;
        mode.title = label + ' — ' + help + ' ' + t('Click to switch search mode.');
        if (current && input.value) mode.title += ' ' + t('Code search is active. Large repositories may take longer.');
        mode.setAttribute('aria-label', mode.title);
        input.placeholder = current ? label : t(placeholder);
        input.setAttribute('aria-label', input.placeholder);
        input.title = mode.title;
        regexToggle.hidden = key !== 'message';
      };
      let regexToggle;
      popover.append(mode);
      search.append(input);
      input.addEventListener('keydown', queryKeydown);
      for (const [option, label, title] of [['regex', '.*', 'Use regular expression'], ['caseSensitive', 'Cc', 'Match case']]) {
        const toggle = button(label, title, () => {
          searchOptions[option] = !searchOptions[option];
          toggle.setAttribute('aria-pressed', String(searchOptions[option]));
          syncSearch();
          emitFilters();
        }, 'search-toggle');
        toggle.setAttribute('aria-label', title);
        toggle.setAttribute('aria-pressed', 'false');
        historyToggles.set(option, toggle);
        if (option === 'regex') regexToggle = toggle;
        search.append(toggle);
      }
      updateSearchMode = (value = searchOptions.mode) => {
        current = Math.max(0, modes.findIndex(([key]) => key === value));
        searchOptions.mode = modes[current][0];
        updateMode();
      };
      updateMode();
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
      popover.append(wrapper);
    }
  }
  const reflog = button('', t('Show Reflog'), () => send({ type: 'showReflog' }), 'text-button');
  reflog.setAttribute('aria-label', reflog.title);
  reflog.append(icon('history'));
  filters.prepend(reflog);
  const graphMode = el('select', 'graph-mode');
  graphMode.setAttribute('aria-label', t('Graph view mode'));
  for (const [value, label] of [['all', 'All Commits'], ['first', 'First Parent'], ['simple', 'Simplified / Branches & Tags']]) {
    const option = el('option', '', t(label));
    option.value = value;
    graphMode.append(option);
  }
  graphMode.addEventListener('change', () => {
    searchOptions.simplified = graphMode.value === 'simple';
    changeQuery({ firstParent: graphMode.value === 'first' });
  });
  filters.prepend(graphMode);
  for (const [key, label] of [['noMerges', 'No Merges'],
    ['collapse', 'Collapse Linear Branches'], ...(singleRepository ? [['highlight', 'Highlight Current Branch'], ['myBranches', 'Show My Branches']] : [])]) {
    const toggle = button(label, label, () => {
      if (['noMerges','collapse'].includes(key)) return changeQuery({ [key]: !snapshot()[key] });
      searchOptions[key] = !searchOptions[key];
      toggle.setAttribute('aria-pressed', String(searchOptions[key]));
      emitFilters();
    }, 'search-toggle');
    toggle.setAttribute('aria-pressed', 'false');
    historyToggles.set(key, toggle);
    popover.append(toggle);
  }
  const toolbar = el('div', 'graph-toolbar');
  const funnel = button('', 'Filters', () => {
    suggestions.hidden = true;
    popover.hidden = !popover.hidden;
    funnel.setAttribute('aria-expanded', String(!popover.hidden));
    if (!popover.hidden && filterTimer !== undefined) emitFilters();
  }, 'query-funnel');
  funnel.append(icon('filter'));
  funnel.setAttribute('aria-label', 'Filters');
  funnel.setAttribute('aria-haspopup', 'dialog');
  popover.setAttribute('role', 'dialog');
  funnel.setAttribute('aria-expanded', 'false');
  toolbar.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      popover.hidden = suggestions.hidden = true;
      funnel.setAttribute('aria-expanded', 'false');
    }
  });
  let rootNames = [];
  const repository = el('select', 'repository-picker');
  repository.hidden = true;
  repository.setAttribute('aria-label', t('Repository'));
  repository.addEventListener('change', () => send({ type: 'repository', repo: Number(repository.value) }));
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
  const options = { highlightOwnCommits: true, dimMergeCommits: true, showCherryPicked: false, showAvatars: false, showTimeline: false };
  const labels = { graph: 'Graph', subject: 'Subject', author: 'Author', date: 'Date', hash: 'Hash', repo: 'Repo' };
  let columns = ['graph', 'subject', 'author', 'date'];
  const presentationOptions = {};
  let userEmail = '', cherryPicked = new Set();
  for (const [key, label] of [['highlightOwnCommits', 'Highlight Own Commits'], ['dimMergeCommits', 'Dim Merge Commits'], ['showCherryPicked', 'Show Cherry-Picked'], ['showAvatars', 'Show Author Avatars'], ['showTimeline', 'Show Timeline']]) {
    const item = button('', t(label), () => {
      send({ type: 'setGraphOption', key, value: !options[key] });
      showPresentation(false);
    }, 'presentation-option');
    item.setAttribute('role', 'menuitemcheckbox');
    item.setAttribute('aria-checked', String(options[key]));
    item.append(icon('check'), document.createTextNode(t(label)));
    presentationMenu.append(item);
    presentationOptions[key] = item;
  }
  const columnMenu = el('div', 'column-menu');
  presentationMenu.append(columnMenu);
  function renderColumns() {
    columnMenu.replaceChildren(el('strong', '', t('Columns')));
    const save = value => send({ type: 'setColumns', columns: value });
    for (const key of [...columns, ...Object.keys(labels).filter(name => !columns.includes(name))]) {
      const row = el('div', 'column-option');
      const index = columns.indexOf(key);
      const toggle = button('', t(labels[key]), () => save(index < 0 ? [...columns, key] : columns.filter(k => k !== key)), 'presentation-option');
      toggle.setAttribute('role', 'menuitemcheckbox');
      toggle.setAttribute('aria-checked', String(index >= 0));
      toggle.disabled = index >= 0 && columns.length === 1;
      toggle.append(icon('check'), document.createTextNode(t(labels[key])));
      row.append(toggle);
      if (index >= 0) for (const step of [-1, 1]) {
        const move = button(step < 0 ? '←' : '→', t(step < 0 ? 'Move column left' : 'Move column right'), () => {
          const order = [...columns];
          order.splice(index, 1);
          order.splice(index + step, 0, key);
          save(order);
        }, 'text-button');
        move.disabled = !columns[index + step];
        row.append(move);
      }
      columnMenu.append(row);
    }
  }
  renderColumns();
  function applyPresentation(values) {
    if (values.columns) { columns = values.columns; renderColumns(); }
    for (const key of Object.keys(options)) {
      if (typeof values[key] !== 'boolean') continue;
      options[key] = values[key];
      if (key === 'showTimeline') timeline.hidden = !options.showTimeline;
      presentationOptions[key].setAttribute('aria-checked', String(values[key]));
    }
  }
  const bisectBar = el('div', 'history-bar');
  const statsPanel = el('section', 'stats-panel');
  bisectBar.hidden = statsPanel.hidden = true;
  function showBisect(info) {
    bisectBar.hidden = !info;
    state.bisectHead = info?.head;
    clear(bisectBar);
    if (!info) return;
    const log = el('select');
    log.title = t('Tested commits');
    log.append(el('option', '', log.title + ' (' + info.tested.length + ')'));
    for (const { status, hash } of info.tested) log.append(el('option', '', status.toUpperCase() + ' ' + hash.slice(0, 8)));
    log.addEventListener('change', () => {
      const entry = info.tested[log.selectedIndex - 1];
      if (entry) scrollToCommit(entry.hash);
      log.selectedIndex = 0;
    });
    bisectBar.append(button(info.label, info.head, () => scrollToCommit(info.head)), log);
    for (const action of ['good', 'bad', 'skip', 'run', 'reset']) {
      const label = action === 'run' ? 'Run Command' : action[0].toUpperCase() + action.slice(1);
      bisectBar.append(button(t(label), '', () => send({ type: 'bisect', action })));
    }
  }
  const scopes = el('div', 'history-bar');
  const statsStatus = el('span');
  const chart = el('div', 'stats-chart');
  const contributors = el('div', 'stats-authors');
  for (const action of ['File', 'Folder', 'Branch']) {
    scopes.append(button(t(action), '', () => {
      statsStatus.textContent = t('Loading…');
      send({ type: 'statistics', action });
    }));
  }
  scopes.append(statsStatus);
  statsPanel.append(scopes, chart, contributors);
  const statsToggle = button('', t('History statistics'), () => {
    statsPanel.hidden = !statsPanel.hidden;
    statsToggle.setAttribute('aria-expanded', String(!statsPanel.hidden));
    if (statsPanel.hidden) send({ type: 'statistics', action: 'close' });
    statsStatus.textContent = '';
  }, 'presentation-button');
  statsToggle.append(icon('graph'));
  statsToggle.setAttribute('aria-label', statsToggle.title);
  function showStats({ stats: { authors, months }, path, branch }) {
    clear(chart);
    const names = items => items.map(([name, count]) => name + ' (' + count + ')').join(' · ');
    const label = branch.replace(/^refs\/(heads|remotes)\//, '') + (path ? ' · ' + path : '');
    scopes.title = label;
    let commits = 1, churn = 1;
    for (const item of months) {
      commits = Math.max(commits, item.commits);
      churn = Math.max(churn, item.added, item.deleted);
    }
    for (const item of months) {
      const { month, added, deleted } = item;
      const title = month + ' · ' + item.commits + ' commits · +' + added + ' −' + deleted + '\n' + names(item.authors);
      const column = button('', title, () => {
        const [year, number] = month.split('-').map(Number);
        changeQuery({ branch, path, date: month + '-01', until: month + '-' + new Date(year, number, 0).getDate() });
      });
      const svg = svgNode('svg', { width: 48, height: 48 });
      for (const [x, value, max, color] of [[2, item.commits, commits, 'blue'], [17, added, churn, 'green'], [32, deleted, churn, 'red']]) {
        const height = value && Math.max(1, value * 48 / max);
        svg.append(svgNode('rect', { x, y: 48 - height, width: 13, height, class: 'series-' + color }));
      }
      column.append(svg, el('span', '', month));
      chart.append(column);
    }
    chart.scrollLeft = chart.scrollWidth;
    contributors.textContent = label + ' · ' + t('Commits / + / −') + ' · ' + (names(authors) || t('No commits'));
  }
  toolbar.append(repository, filters, presentation, statsToggle, funnel, presentationMenu, popover, suggestions);
  function showPresentation(open, focus = true) {
    presentationMenu.hidden = !open;
    presentation.setAttribute('aria-expanded', String(open));
    if (focus) (open ? edgeToggle : presentation).focus();
  }
  window.addEventListener('pointerdown', event => {
    if (!popover.hidden && !popover.contains(event.target) && !funnel.contains(event.target)) {
      popover.hidden = true;
      funnel.setAttribute('aria-expanded', 'false');
    }
    if (!suggestions.hidden && !suggestions.contains(event.target)) suggestions.hidden = true;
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
  const older = button('Load older commits', 'Load older commits', () => loadMore(), 'text-button load-more');
  older.hidden = true;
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
  const timeline = el('label', 'timeline');
  const scrubber = el('input', 'date-scrubber');
  const stamp = el('span', 'scrubber-date');
  timeline.hidden = true;
  scrubber.type = 'range';
  scrubber.min = '0';
  scrubber.setAttribute('aria-label', t('Jump through loaded history'));
  scrubber.addEventListener('input', () => {
    commitList.scrollTop = Number(scrubber.value) * rowHeight;
    updateTimeline(Number(scrubber.value));
  });
  function updateTimeline(index) {
    if (timeline.hidden) return;
    scrubber.max = String(Math.max(0, state.commits.length - 1));
    scrubber.value = String(index);
    stamp.textContent = displayDate(state.commits[index]?.date);
    scrubber.setAttribute('aria-valuetext', stamp.textContent);
  }
  timeline.append(scrubber, stamp);
  const activity = window.mountActivity({ el, button, svgNode, send, filters, center, changeQuery,
    repositoryName: i => rootNames[i] || state.rootName || 'Repository',
    choose(hash) {
      if (!state.refs.roots) return selectRow(hash);
      selectedHashes = [hash];
      state.selected = hash;
      state.details = state.compare = undefined;
      send({ type: 'activityDetail', hash, request: ++detailRequest });
      renderDetails();
    },
    switchView(active) {
      center.classList[active ? 'add' : 'remove']('activity-open');
      if (!active && state.selected && !positions.has(state.selected)) clearSelection();
      if (!active) { renderCommits(); renderDetails(); }
    }
  });
  center.append(toolbar, bisectBar, statsPanel, timeline, jumpBanner, activity.panel, commitList, pageStatus, retry, older);

  let rootScopes = [];
  function rootControls() {
    for (const picker of Object.values(filterPickers)) picker.hidden = true;
    const input = (label, type = 'text') => {
      const field = el('input');
      field.type = type;
      field.title = field.placeholder = t(label);
      field.setAttribute('aria-label', field.title);
      return field;
    };
    for (const [key,label] of [['branch','Branch'],['user','User'],['date','After'],['until','Before'],['path','Paths']]) {
      const field = input(label, ['date','until'].includes(key) ? 'date' : 'text');
      filterInputs[key] = field;
      field.addEventListener('change', () => changeQuery({ [key]: field.value }));
      popover.append(field);
    }
    const list = el('div', 'root-scopes');
    rootScopes = rootNames.map(name => {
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
      if (filterTimer === undefined) send({ type: 'cancelSearch' });
      clearTimeout(filterTimer);
      filterTimer = setTimeout(emitFilters, 250);
    });

    center.prepend(list);
  }

  function rootStatus({ repo, status, error, branches }) {
    const scope = rootScopes[repo];
    if (!scope) return;
    scope.status.textContent = ({ loading: '…', ready: '✓', disabled: '–', empty: '∅', error: '!' })[status];
    scope.status.title = error || status;
    scope.status.dataset.status = status;
    if (branches) {
      const branch = scope.branch, current = branch.value;
      branch.replaceChildren(Object.assign(el('option', '', t('All branches')), { value: '' }));
      for (const ref of branches) branch.append(Object.assign(el('option', '', ref.replace(/^refs\/(heads|remotes)\//, '')), { value: ref }));
      branch.value = current;
    }
  }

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
  function appendTracking(row, status) {
    const { ahead, behind, upstream } = status;
    const badge = el('span', 'branch-tracking', [ahead && '↑' + ahead, behind && '↓' + behind].filter(Boolean).join(' '));
    badge.title = [
      ahead && t('{count} ahead of {upstream}', { count: ahead, upstream }),
      behind && t('{count} behind {upstream}', { count: behind, upstream })
    ].filter(Boolean).join(', ');
    row.append(badge);
  }
  let trackingObserver, trackingGeneration;
  const requestedRefs = new Set();
  const tracking = new Map();
  function renderRefs() {
    trackingObserver?.disconnect();
    const generation = state.refs.trackingGeneration;
    if (generation !== trackingGeneration) {
      trackingGeneration = generation;
      requestedRefs.clear();
      tracking.clear();
    }
    const tracked = new Set(state.refs.tracked);
    if (generation !== undefined) {
      state.refs.tracking = tracking;
      const request = names => {
        if (generation !== trackingGeneration) return;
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
      request(['refs/heads/' + state.refs.head, ...(state.refs.pinned || [])]);
      trackingObserver = new IntersectionObserver(entries =>
        request(entries.filter(entry => entry.isIntersecting).map(entry => entry.target.dataset.track)));
    }

    clearTimeout(refSearchTimer);
    const fragment = document.createDocumentFragment();
    refRows.clear();
    highlightedRef = undefined;
    const query = refSearch.value.trim().toLowerCase();
    if (state.refs.roots) {
      state.refs.roots.forEach(({ name, refs }, repo) => {
        const section = group('root:' + repo, name, refs.length);
        const matches = refs.filter(ref => ref.toLowerCase().includes(query));
        const key = 'root:' + repo;
        for (const target of expandedRefs.has(key) ? matches : matches.slice(0, 100)) {
          const label = target.replace(/^refs\//, '');
          const row = button(label, target, () => send({ type: 'openRoot', repo, target }), 'ref-row');
          context(row, { webviewSection: 'rootRef', repo, target, local: target.startsWith('refs/heads/') });
          section.append(row);
        }
        if (matches.length > 100 && !expandedRefs.has(key))
          section.append(button(t('Show all'), name, () => { expandedRefs.add(key); renderRefs(); }, 'text-button'));
        fragment.append(section);
      });
      refTree.replaceChildren(fragment);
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
      const matches = query ? allValues.filter((ref) => key !== 'stashes' && ref.toLowerCase().includes(query)) : allValues;
      const counts = new Map();
      const values = key !== 'remote' ? (expandedRefs.has(key) ? matches : matches.slice(0, 100)) : matches.filter(ref => {
        const remote = ref.split('/', 1)[0];
        const count = (counts.get(remote) || 0) + 1;
        counts.set(remote, count);
        return count <= 50 || expandedRefs.has('remote:' + remote);
      });
      if (!values.length && (query || key === 'pinned' || key === 'tags' || key === 'stashes')) continue;
      const section = group('refs:' + key, t(label), '');
      section.classList.add('ref-group');
      if (query) section.open = true;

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
          selectedSidebarRef = fullRef;
          highlightRef();
        }, 'ref-name');
        pick.addEventListener('dblclick', checkout);
        pick.append(icon(key === 'tags' || isHead ? 'tag' : 'git-branch'), document.createTextNode(' ' + displayName));
        const control = button('', t('Check out {ref}', { ref }), checkout, 'text-button ref-checkout');
        control.setAttribute('aria-label', control.title);
        control.append(icon('check'));
        row.append(pick);
        if (generation !== undefined && key === 'local' && tracked.has(ref) && !requestedRefs.has(fullRef)) {
          row.dataset.track = fullRef;
          trackingObserver.observe(row);
        }
        const status = state.refs.tracking?.get(fullRef);
        if (status) {
          appendTracking(row, status);
        }
        row.append(control);
        parent.append(row);
      }
      if (key === 'pinned') {
        for (const fullRef of values) {
          const kind = fullRef.startsWith('refs/heads/') ? 'local' : 'remote';
          const name = fullRef.replace(/^refs\/(heads|remotes)\//, '');
          renderRef(name, section, name, kind);
        }
      } else if (key === 'local' || key === 'remote') {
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
  let focusFilesRequest;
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

  function selectRow(hash, keyboard = false) {
    const single = selectedHashes.length <= 1;
    selectedHashes = [hash];
    selectionAnchor = hash;
    state.compare = null;
    select(hash, keyboard, single);
  }

  function select(hash, keyboard = false, reuseRows = false) {
    endJump(true);
    if (state.refs.roots) {
      const [repo, target] = hash.split(':');
      return send({ type: 'openRoot', repo: Number(repo), target });
    }
    const previous = state.selected;
    state.selected = hash;
    containing = undefined;
    const row = state.commits[positions.get(hash)];
    state.details = row && { hash, author: row.author, email: row.email, date: row.date, parents: row.parents, message: row.subject };
    const selection = selectedHashes.length > 1 && [...selectedHashes].sort((a, b) => positions.get(a) - positions.get(b));
    send({ type: 'select', request: ++detailRequest, hash, ...(selection ? { selection } : {}), ...(keyboard ? { keyboard } : {}), ...(state.compare ? { compare: state.compare } : {}) });
    if (reuseRows) {
      // Only multi-selection changes the context menu of an existing row.
      if (previous !== hash) {
        visibleRows.get(positions.get(previous))?.classList.remove('selected');
        visibleRows.get(positions.get(hash))?.classList.add('selected');
        paintGraph();
      }
      if (keyboard) renderVisibleCommits();
    } else renderCommits();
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
  let windowOffset = 0;
  function loadMore() {
    if (pendingJump || !state.hasMore || !pageStatus.hidden || filterTimer !== undefined) return;
    retry.hidden = true;
    older.hidden = true;
    pageStatus.hidden = false;
    send({ type: 'loadMore', loaded: (rawRows || state.commits).length, pageSize: viewportPageSize() });
  }
  function checkBottom(scrolled = false) {
    if (activity.active) return;
    if (scrolled && windowOffset && commitList.scrollTop < 150 && pageStatus.hidden && !pendingJump && filterTimer === undefined) {
      pageStatus.hidden = false;
      send({ type: 'loadMore', previous: true, loaded: (rawRows || state.commits).length });
      return;
    }
    if (!state.hasMore || !retry.hidden || !pageStatus.hidden) return;
    const { clientHeight, scrollHeight, scrollTop } = commitList;
    if (!clientHeight) return;
    if ((!rawRows && scrollHeight <= clientHeight) || (scrolled && scrollTop + clientHeight >= scrollHeight - 150)) loadMore();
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
  const colors = ['purple', 'blue', 'green', 'orange', 'yellow', 'red', 'cyan', 'magenta'].map(name => `var(--lane-${name})`);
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
    if (rawRows && !positions.has(hash) && rawRows.some(row => row.hash === hash)) {
      project([hash]);
      prepareGraph();
      renderCommits();
    }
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
    const hit = svgNode('rect', { x: cx + dx - 8, y: up ? 0 : rowHeight - 16, width: 16, height: 16, fill: 'none' });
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

  const straightRows = new Map();
  let checkpoint;
  function prepareGraph(appendFrom) {
    if (appendFrom === undefined) {
      positions = new Map();
      checkpoint = undefined;
    }
    const commits = state.commits;
    for (let i = appendFrom ?? 0; i < commits.length; i++) positions.set(commits[i].hash, i);
    let { pending, lanes, free, next, width, start } = checkpoint ??
      { pending: new Map(), lanes: new Map(), free: 0, next: 0, width: 16, start: 0 };
    const lanePalette = [];
    function setLane(index, stroke) {
      while (lanePalette.length <= index) lanePalette.push(0);
      lanePalette[index] = colors.indexOf(stroke) + 1;
    }
    for (const [index, stroke] of lanes) setLane(index, stroke);
    graphWidth = width;
    checkpoint = undefined;
    function leftmost() {
      while (lanes.has(free)) free++;
      return free;
    }
    const fresh = (avoid) => {
      let color = colors[next++ % colors.length];
      if (color === avoid) color = colors[next++ % colors.length];
      return color;
    };
    // Only the last threshold rows can change from continuous to broken edges on append.
    const boundary = commits.length - (collapseLongEdges ? LONG_EDGE_THRESHOLD : 0);
    graphRows.length = commits.length;
    for (let row = start; row < commits.length; row++) {
      if (row === boundary) {
        checkpoint = { pending, lanes, free, next, width: graphWidth, start: row };
        lanes = new Map(lanes);
        pending = new Map(pending);
        for (const [hash, edge] of pending) pending.set(hash, { ...edge, children: edge.children?.slice() });
      }
      const commit = commits[row];
      const parents = Array.isArray(commit.parents) ? commit.parents : [];
      const segment = pending.get(commit.hash);
      pending.delete(commit.hash);
      const lane = segment?.lane ?? leftmost();
      if (lanes.delete(lane)) {
        lanePalette[lane] = 0;
        while (lanePalette.length && !lanePalette.at(-1)) lanePalette.pop();
      }
      free = Math.min(free, lane);
      // A single digit per lane avoids retaining an array of pairs per row.
      const before = lanePalette.join('');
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
          setLane(edge.lane, edge.color);
        }
        edges.push({ target: edge.lane, stroke: edge.color });
        graphWidth = Math.max(graphWidth, laneX(edge.lane) + 8);
      });
      const slots = Math.max(outgoing.length, reconnect.length);
      graphWidth = Math.max(graphWidth, laneX(lane) + (slots ? slots * laneSpacing + 1 : 8));
      const incoming = segment?.lane !== undefined && segment.color;
      // Linear runs share one immutable drawing per theme lane.
      const straight = !lane && !slots && !before.length && incoming === color &&
        edges.length === 1 && edges[0].target === 0 && edges[0].stroke === color;
      if (straight && straightRows.has(color)) graphRows[row] = straightRows.get(color);
      else {
        graphRows[row] = { lane, color, before, edges, incoming, outgoing, reconnect };
        if (straight) straightRows.set(color, graphRows[row]);
      }
    }
    if (!collapseLongEdges) checkpoint = { pending, lanes, free, next, width: graphWidth, start: commits.length };
    return positions;
  }
  function renderCommits() {
    jumpTip.hidden = true;
    const focused = document.activeElement && document.activeElement.classList.contains('commit-main') ? document.activeElement.dataset.index : null;
    multiSelection = new Set(selectedHashes.length > 1 ? selectedHashes : []);
    visibleRows.clear();
    visibleStart = visibleEnd = -1;
    renderVisibleCommits();
    if (focused !== null) {
      const target = commitList.querySelector(`.commit-main[data-index="${focused}"]`);
      if (target) target.focus({ preventScroll: true });
    }
  }
  function avatar(commit) {
    const initials = (commit.author || '?').trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join('').toUpperCase();
    const badge = el('span', 'author-avatar', initials);
    badge.setAttribute('aria-hidden', 'true');
    return badge;
  }
  const canvas = el('canvas', 'graph graph-canvas');
  canvas.setAttribute('aria-hidden', 'true');
  const wideX = lane => 8 + lane * laneSpacing * 124 / (graphWidth - 16);
  function paintGraph() {
    if (!canvas.isConnected || !visibleRows.size) return;
    const slot = visibleRows.get(visibleStart).querySelector('.graph');
    const height = visibleRows.size * rowHeight;
    const ratio = window.devicePixelRatio || 1;
    const width = slot.getBoundingClientRect().width;
    canvas.style.left = slot.getBoundingClientRect().left - commitList.getBoundingClientRect().left + 'px';
    canvas.style.top = visibleStart * rowHeight + 'px';
    canvas.style.width = width + 'px';
    canvas.style.height = height + 'px';
    if (canvas.width !== Math.ceil(width * ratio)) canvas.width = Math.ceil(width * ratio);
    if (canvas.height !== Math.ceil(height * ratio)) canvas.height = Math.ceil(height * ratio);
    const ctx = canvas.getContext('2d');
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, width, height);
    const style = getComputedStyle(canvas);
    const palette = new Map(colors.map(value => [value, style.getPropertyValue(value.slice(4, -1)).trim()]));
    const contrast = document.body.matches('.vscode-high-contrast, .vscode-high-contrast-light');
    for (const [index, row] of visibleRows) {
      const { lane, color, before, edges, incoming } = graphRows[index];
      const commit = state.commits[index];
      const selected = row.classList.contains('selected');
      const override = selected || contrast ? getComputedStyle(row).color : '';
      const x = wideX(lane), y = (index - visibleStart) * rowHeight;
      function line(from, top, to, bottom, stroke) {
        ctx.strokeStyle = override || palette.get(stroke);
        ctx.beginPath();
        ctx.moveTo(from, y + top);
        ctx.lineTo(to, y + bottom);
        ctx.stroke();
      }
      ctx.lineWidth = 1;
      ctx.setLineDash([5, 3]);
      for (let i = 0; i < before.length; i++) {
        if (+before[i]) line(wideX(i), 0, wideX(i), rowHeight, colors[before[i] - 1]);
      }
      ctx.setLineDash([]);
      ctx.lineWidth = selected ? 3 : 1.75;
      if (incoming) line(x, 0, x, mid, incoming);
      for (const edge of edges) line(x, mid, wideX(edge.target), rowHeight, edge.stroke);
      ctx.strokeStyle = override || palette.get(color);
      if (commit.hash === state.headHash || commit.suspect) {
        if (commit.suspect) { ctx.setLineDash([3, 2]); ctx.strokeStyle = palette.get(colors[4]); }
        ctx.beginPath();
        ctx.arc(x, y + mid, 7, 0, Math.PI * 2);
        ctx.stroke();
        ctx.setLineDash([]);
      }
      ctx.beginPath();
      ctx.arc(x, y + mid, selected ? 5 : 4, 0, Math.PI * 2);
      ctx.fillStyle = commit.parents?.length > 1 ? style.getPropertyValue('--vscode-editor-background') : palette.get(color);
      ctx.fill();
      ctx.strokeStyle = override || palette.get(color);
      ctx.stroke();
    }
  }
  if (typeof MutationObserver !== 'undefined') new MutationObserver(paintGraph)
    .observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-vscode-theme-id'] });
  function renderVisibleCommits() {
    const wide = graphWidth > 140 && columns.includes('graph') && !!canvas.getContext;
    updateTimeline(Math.floor(commitList.scrollTop / rowHeight));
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
      const isHead = Boolean(state.headHash) && commit.hash === state.headHash;
      const graph = wide && !outgoing.length && !reconnect.length ? el('span', 'graph') :
        svgNode('svg', { width: graphWidth, height: rowHeight, 'aria-hidden': !outgoing.length && !reconnect.length, class: 'graph' });
      const cx = wide ? wideX(lane) : laneX(lane);
      if (!wide) {
        for (let i = 0; i < before.length; i++) {
          const stroke = colors[before[i] - 1];
          if (!stroke) continue;
          graph.append(svgNode('path', { class: 'secondary-lane', d: `M ${laneX(i)} 0 V ${rowHeight}`, stroke }));
        }
        if (incoming) graph.append(svgNode('path', { d: `M ${cx} 0 V ${mid}`, stroke: incoming }));
        for (const { target, stroke } of edges) {
          const line = target === lane ? `v ${mid}` : `l ${laneX(target) - cx} ${mid}`;
          graph.append(svgNode('path', { d: `M ${cx} ${mid} ${line}`, stroke }));
        }
      }
      reconnect.forEach((edge, slot) => graph.append(jumpArrow(cx, edge, slot, true)));
      outgoing.forEach((edge, slot) => graph.append(jumpArrow(cx, edge, slot, false)));
      if (!wide) {
        if (isHead) graph.append(svgNode('circle', { class: 'head-ring', cx, cy: mid, r: 7, fill: 'none', stroke: color }));
        if (commit.suspect) graph.append(svgNode('circle', { cx, cy: mid, r: 7, fill: 'none', stroke: 'var(--lane-yellow)', 'stroke-dasharray': '3 2', 'stroke-width': 2 }));
        const isMerge = commit.parents?.length > 1;
        graph.append(svgNode('circle', {
          class: isMerge ? 'commit-node merge-node' : 'commit-node',
          cx, cy: mid, r: 4, fill: color, stroke: isMerge ? color : 'none'
        }));
      }
      const multi = multiSelection.has(commit.hash);
      const row = el('div', 'commit-row' + (multi || state.selected === commit.hash ? ' selected' : '') + (state.compare === commit.hash ? ' comparing' : ''));
      if (commit.reachable) row.classList.add('reachable');
      if (flashHash === commit.hash && state.selected === flashHash) {
        row.classList.add('jump-flash');
        flashHash = undefined;
      }
      row.setAttribute('role', 'listitem');
      row.setAttribute('aria-setsize', String(state.commits.length));
      row.setAttribute('aria-posinset', String(index + 1));
      const branchName = commit.refs?.find(ref => ref.startsWith('refs/heads/'))
        ?? commit.refs?.find(ref => ref.startsWith('refs/remotes/'));
      if (commit.repo !== undefined)
        context(row, { webviewSection: 'rootCommit', repo: commit.repo, target: commit.hash.split(':')[1] });
      else context(row, { webviewSection: multi ? 'commitSelection' : 'commit', target: commit.hash, hash: commit.hash, branchName, isHead, localCommit: !!commit.localCommit, bisectActive: !!state.bisectActive, ...(multi ? { hashes: selectedHashes } : {}) });
      const main = button('', t('Select {hash}', { hash: commit.hash }), (event) => {
        if (commit.folded) {
          expandedRuns.add(commit.hash);
          project();
          prepareGraph();
          return renderCommits();
        }
        if (commit.repo !== undefined && (event.ctrlKey || event.metaKey || event.shiftKey)) {
          const base = selectedHashes.length === 1 ? selectedHashes[0] : null;
          if (base === commit.hash) return clearSelection();
          if (base && !base.startsWith(commit.repo + ':')) return showError(t('Select two commits from the same repository.'));
          showError('');
          selectedHashes = base ? [base, commit.hash] : [commit.hash];
          state.selected = selectionAnchor = commit.hash;
          state.compare = base;
          renderCommits();
          if (base) send({ type: 'compareRoots', hash: commit.hash, base });
          return;
        }
        if (event.shiftKey && selectionAnchor && positions.has(selectionAnchor)) {
          const anchor = positions.get(selectionAnchor) ?? -1;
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
      if (cherryPicked.has(commit.hash)) {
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
      const repo = commit.repo === undefined ? state.rootName : rootNames[commit.repo];
      const cells = { graph: spacer, subject: summary, author: null, date,
        repo: el('span', 'repo-badge', repo), hash: el('span', 'commit-hash', shortHash) };
      const author = el('span', 'commit-author', commit.author);
      author.title = commit.author;
      if (options.highlightOwnCommits && userEmail && commit.email?.toLowerCase() === userEmail)
        author.classList.add('own-commit');
      title.title = title.textContent;
      if (options.showAvatars && columns.includes('author')) author.prepend(avatar(commit));
      cells.author = author;
      const widths = { graph: 'min(' + Math.min(graphWidth, 140) + 'px, 30%)', subject: 'minmax(0, 3fr)',
        repo: 'minmax(0, 1fr)', author: 'minmax(0, 1fr)', date: 'minmax(0, 1fr)', hash: 'minmax(0, .7fr)' };
      main.style.gridTemplateColumns = row.style.gridTemplateColumns = columns.map(key => widths[key]).join(' ');
      if (commit.folded) {
        const label = '▶ ' + commit.folded + ' commits · Expand';
        main.setAttribute('aria-label', label);
        main.title = label;
        summary.replaceChildren(el('span', 'ref-badge', label));
      } else main.setAttribute('aria-label', commit.subject || shortHash);
      main.append(...columns.map(key => cells[key]));
      row.append(main);
      if (columns.includes('graph')) {
        graph.style.gridColumn = String(columns.indexOf('graph') + 1);
        row.append(graph);
      }
      nextRows.set(index, row);
      fragment.append(row);
    }
    visibleRows = nextRows;
    const bottom = el('div', 'virtual-spacer');
    bottom.style.height = `${(state.commits.length - end) * rowHeight}px`;
    fragment.append(bottom);
    if (!state.commits.length) fragment.append(el('div', 'empty', t('No commits to display')));
    fragment.append(sentinel);
    if (wide) fragment.append(canvas);
    commitList.replaceChildren(fragment);
    if (wide) paintGraph();
  }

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
    if (key === '/') {
      event.preventDefault();
      filterInputs.text.focus();
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'j', 'k'].includes(key)) {
      if (!commit || commit.folded || state.refs.roots || event.shiftKey) return;
      if (key === 'Enter') {
        event.preventDefault();
        if (state.selected !== commit.hash || selectedHashes.length !== 1) selectRow(commit.hash, true);
        const first = filesPane.querySelector('.file-row');
        if (first) first.focus();
        else focusFilesRequest = detailRequest;
        return;
      }
      const action = { c: 'createBranch', r: 'interactiveRebase', f: 'fixup' }[key];
      if (!action && key !== 'u') return;
      event.preventDefault();
      if (!event.repeat && selectedHashes.length <= 1)
        send(action ? { type: 'action', action, target: commit.hash } : { type: 'undoLastAction' });
      return;
    }
    const next = index + (key === 'ArrowDown' || key === 'j' ? 1 : -1);
    if (next < 0 || next >= state.commits.length) return;
    event.preventDefault();
    if (next * rowHeight < commitList.scrollTop) commitList.scrollTop = next * rowHeight;
    else if ((next + 1) * rowHeight > commitList.scrollTop + commitList.clientHeight) commitList.scrollTop = (next + 1) * rowHeight - commitList.clientHeight;
    if (!state.refs.roots && !state.commits[next].folded && selectedHashes.length <= 1 && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
      selectRow(state.commits[next].hash, true);
    } else renderVisibleCommits();
    const target = commitList.querySelector(`.commit-main[data-index="${next}"]`);
    if (target) target.focus();
  });

  // Only signed commits get a row; unsigned is the norm and not worth the space.
  function renderSignature(meta, detail) {
    clear(meta);
    const { status, signer, key } = detail.signature || {};
    if (!status || status === 'N') return;
    const hint = status === 'E' || status === 'U' ? t('Check the local GPG keyring and trust settings or gpg.ssh.allowedSignersFile for the signer and public key.') : '';
    const [label, style, iconName] = {
      G: ['Good signature', 'good', 'pass'],
      U: ['Good signature (unknown trust)', 'good', 'pass'],
      E: ['Cannot verify (key may be missing)', 'info', 'info'],
      B: ['Bad signature', 'bad', 'error'],
      X: ['Good signature, expired', 'bad', 'error'],
      Y: ['Good signature, expired key', 'bad', 'error'],
      R: ['Good signature, revoked key', 'bad', 'error']
    }[status] || ['Unknown signature status', 'warning', 'question'];
    const badge = el('span', 'signature-badge signature-' + style);
    badge.title = [t(label), t('Git status: {status}', { status }), signer, key, hint].filter(Boolean).join(' · ');
    badge.append(icon(iconName));
    badge.append(el('span', '', [t(label), signer, key].filter(Boolean).join(' · ')));
    if (status === 'E' && /^(?:[a-f0-9]{16}|[a-f0-9]{40}|[a-f0-9]{64})$/i.test(key)) {
      badge.append(button(t('Download Key'), t('Download OpenPGP key'), () => {
        send({ type: 'downloadKey', hash: detail.hash, request: detailRequest });
      }, 'download-key'));
    }
    meta.append(el('span', 'meta-label', t('Signature')), badge);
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

  let fileObserver;
  const submoduleLogs = new WeakMap();
  const filesPane = el('div', 'details-files');
  let syntaxOpen = false;
  function renderDetails() {
    if (syntaxOpen) {
      detailsPanel.hidden = detailsSplitter.hidden = false;
      if (detailsPanel.firstChild !== syntax) detailsPanel.replaceChildren(syntax);
      return;
    }
    clear(detailsPanel);
    detailsPanel.hidden = detailsSplitter.hidden = (Boolean(state.refs.roots) && !activity.active) || selectedHashes.length === 0;
    const detail = state.details;
    const info = el('div', 'details-content');
    if (!detailsPanel.hidden) detailsPanel.append(filesPane, detailSash, info);
    renderFiles(detail);
    if (!detail || detailsPanel.hidden) return;
    if (detail.range) {
      info.append(el('strong', '', detail.range));
      if (detail.overlaps.length) info.append(el('div', 'range-warning', t('Potential overlapping edits') + ' · ' + detail.overlaps.join(', ')));
      info.append(el('pre', 'range-patch', detail.patch || t('No changes')));
      return;
    }
    info.append(el('div', 'detail-hash', detail.hash));
    const browseLabel = t('Browse Repository at Revision');
    if (!state.refs.roots) info.append(button(browseLabel, browseLabel, () => send({ type: 'browseRevision', hash: detail.hash }), 'text-button'));
    const meta = el('div', 'metadata');
    const field = (label, value) => {
      if (value) meta.append(el('span', 'meta-label', t(label)), el('span', 'meta-value', value));
    };
    const person = (name, email) => [name, email && `<${email}>`].filter(Boolean).join(' ');
    if (containing) field('Branches', containing.join(', ') || 'None');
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
    meta.append(signatureBox);
    info.append(meta);
    function messageText(tag, cls, parts) {
      const node = el(tag, cls);
      for (const part of parts) {
        if (!part.url || !/^https?:\/\//i.test(part.url)) {
          node.append(document.createTextNode(part.text));
          continue;
        }
        const link = el('a', 'issue-link', part.text);
        link.href = link.title = part.url;
        link.addEventListener('click', event => {
          event.preventDefault();
          event.stopPropagation();
          send({ type: 'openIssue', url: part.url });
        });
        node.append(link);
      }
      info.append(node);
    }
    if (detail.subjectParts) {
      messageText('h2', 'details-title', detail.subjectParts.length ? detail.subjectParts : [{ text: t('(no message)') }]);
      if (detail.bodyParts?.length) messageText('pre', 'message-body', detail.bodyParts);
    } else {
      const [subject, ...lines] = (detail.message || t('(no message)')).split('\n');
      info.append(el('h2', 'details-title', subject));
      const body = lines.join('\n').replace(/^(?:[ \t\r]*\n)+/, '').trimEnd();
      if (body) info.append(el('pre', 'message-body', body));
    }
  }

  function renderFiles(detail) {
    fileObserver?.disconnect();
    fileObserver = undefined;
    clear(filesPane);
    if (detailsPanel.hidden) return;
    const heading = el('header', 'details-heading');
    const close = button('', t('Close commit details (Esc)'), clearSelection, 'details-close');
    close.setAttribute('aria-label', t('Close commit details'));
    close.append(icon('close'));
    const list = Array.isArray(detail?.files) ? detail.files : [];
    const total = detail?.total ?? list.length;
    const count = detail?.fileCount ?? (detail?.more ? total + '+' : total);
    const top = filesPane;
    const content = el('div', 'files-content');
    heading.append(el('h2', 'files-heading', detail?.files ? t('CHANGED FILES · {count}', { count }) : t('Loading commit details…')), close);
    top.append(heading);
    if (state.compare || detail?.range) {
      const comparison = el('div', 'comparison', detail?.range ? t('Selected commits') + ' · ' + selectedHashes.length
        : t('Comparing with {hash}', { hash: state.compare.slice(0, 12) }));
      comparison.append(button(t('Clear comparison'), '', () => setCompare(null), 'text-button'));
      top.append(comparison);
    }
    if (!detail?.files) return;
    top.append(content);
    if (detail.range || state.refs.roots) {
      for (const file of list) content.append(el('div', 'meta-value', file.status + '  ' + file.path));
      return;
    }
    const files = list;
    if (state.compare && files.length) {
      content.append(button(t('Open multi-file diff'), t('Show all changes'), () => send({ type: 'multiDiff', hash: detail.hash, compare: state.compare }), 'text-button multi-diff'));
    }
    if (detail.more || detail.offset) {
      const banner = el('div', 'file-page', (detail.offset + 1) + '–' + total);
      for (const previous of [true,false]) {
        if (previous ? !detail.offset : !detail.more) continue;
        const label = previous ? '←' : '→';
        const remaining = detail.fileCount - total;
        const text = remaining > 0 ? t('Next files ({count} remaining)', { count: remaining }) : t('Next files');
        banner.append(button(previous ? label : text + ' →', label, () => send({ type: 'showAllFiles', request: detailRequest, previous }), 'text-button'));
      }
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
        if (file.submodule) {
          const { old, next } = file.submodule;
          fileButton.title = t('Open submodule graph') + ' · ' + file.path;
          fileButton.append(el('span', 'submodule-hashes', (old || '—') + ' → ' + (next || '—')));
          fileButton.classList.add('submodule-range');
          const log = el('span', 'submodule-log', file.log || '');
          submoduleLogs.set(file, log);
          fileButton.append(log);
        }
        parent.append(fileButton);
        if (focusFilesRequest === detailRequest) {
          focusFilesRequest = undefined;
          if (document.activeElement?.classList.contains('commit-main')) fileButton.focus();
        }
        yield;
      }
    }
    const rows = renderFolder(pathTree(files), content);
    const batch = 100;
    if (files.length <= batch) {
      while (!rows.next().done) {}
      return;
    }
    const sentinel = el('div');
    top.append(sentinel);
    const observer = fileObserver = new IntersectionObserver(entries => {
      if (observer === fileObserver && content.isConnected !== false && entries.some(entry => entry.isIntersecting)) drawBatch();
    }, { root: top, rootMargin: '600px' });
    function drawBatch() {
      observer.unobserve(sentinel);
      for (let i = 0; i < batch; i++) if (rows.next().done) return;
      observer.observe(sentinel);
    }
    drawBatch();
  }

  function syncFilters(values) {
    state.filters = values;
    searchOptions.simplified = Boolean(values.simplified && !values.firstParent);
    graphMode.value = values.firstParent ? 'first' : searchOptions.simplified ? 'simple' : 'all';
    for (const [key, toggle] of historyToggles) {
      searchOptions[key] = Boolean(values[key]);
      toggle.setAttribute('aria-pressed', String(searchOptions[key]));
    }
    // A pending debounce means the user is still typing; keep their text.
    for (const [key] of filterDefinitions) if (key !== 'text' || filterTimer === undefined) filterInputs[key].value = values[key] || '';
    if (filterTimer === undefined) {
      const parsed = GraphQuery.parse(values.query || '');
      const same = Object.keys(parsed).every(key => key === 'query' || parsed[key] === (values[key] || (typeof parsed[key] === 'boolean' ? false : '')));
      filterInputs.text.value = same ? values.query || '' : GraphQuery.format(values);
      if (filterInputs.until) filterInputs.until.value = values.until || '';
      updateSearchMode(values.mode || 'message');
    }
    syncSearch();
    updateFilterLabels();
  }
  function project(extra = []) {
    state.commits = window.collapseRows(rawRows, new Set([...selectedHashes, state.headHash, ...extra]), expandedRuns);
  }
  const query = filterInputs.text;
  function setQuery(value) {
    query.value = value;
    scheduleSearch(query);
    query.focus();
    query.setSelectionRange(value.length, value.length);
  }
  function toggleSyntax() {
    syntaxOpen = !syntaxOpen;
    help.setAttribute('aria-expanded', String(syntaxOpen));
    renderDetails();
    if (!syntaxOpen) help.focus();
  }
  const help = button('', 'Search Syntax & Examples', toggleSyntax, 'search-toggle query-help');
  help.append(icon('info'));
  help.setAttribute('aria-label', help.title);
  help.setAttribute('aria-expanded', 'false');
  search.append(help);

  const syntax = el('section', 'query-reference');
  syntax.id = 'query-reference';
  help.setAttribute('aria-controls', syntax.id);
  const heading = el('h3', '', help.title);
  const close = button('×', 'Close search help', toggleSyntax, 'search-toggle');
  close.setAttribute('aria-label', close.title);
  heading.append(close);
  const table = el('table');
  for (const [label, description, ...examples] of [
    ['Text / hash', 'Match a commit message or hash prefix.', 'fix bug', 'a1b2c3d'],
    ['Author', 'Match the commit author.', 'author:"Ada Test"', 'user:Ada'],
    ['Branch / ref', 'Show history reachable from a ref.', 'branch:main'],
    ['Paths', 'Match any listed path.', 'path:src,media'],
    ['Dates', 'Set a start, end or relative start date.', 'after:2026-01-01', 'before:2026-01-31', 'date:last-7-days'],
    ['Code', 'Find changes in the number of literal matches (-S).', 'code:"oldValue"'],
    ['Diff', 'Match added or removed lines by regex (-G).', 'diff:"foo.*bar"'],
    ['History', 'Exclude merge commits.', 'is:no-merges'],
    ['Parents', 'Follow only the first parent at merges.', 'is:first-parent'],
    ['Display', 'Collapse linear commit chains.', 'is:collapsed']
  ]) {
    const row = el('tr');
    const cell = el('td', '', description);
    const list = el('div');
    for (const example of examples) {
      list.append(button(example, 'Append to search', () =>
        setQuery([query.value.trimEnd(), example].filter(Boolean).join(' ')), 'query-example'));
    }
    cell.append(list);
    row.append(el('th', '', label), cell);
    table.append(row);
  }
  syntax.append(heading, el('p', '', 'Click an example to append it. Different filters combine with AND. Use double quotes for values with spaces. Free text forms one search phrase.'), table);

  function syncSearch() {
    const filters = snapshot();
    const structured = filters.branch || filters.user || filters.path || filters.date || filters.until ||
      filters.pickaxe || filters.simplified || filters.firstParent || filters.noMerges || filters.collapse || filters.highlight ||
      filters.myBranches || filters.mode !== 'message';
    funnel.setAttribute('data-active', String(Boolean(structured)));
  }

  let frameReported = false;
  window.addEventListener('message', (event) => {
    const message = event.data;
    if (!message || typeof message !== 'object') return;
    if (message.generation !== undefined && message.generation !== generation) return;
    if (message.request !== undefined && message.request !== detailRequest) return;
    if (message.type === 'activity') return activity.receive(message);
    if (message.type === 'containing' && message.hash === state.selected) {
      containing = message.branches;
      return renderDetails();
    }
    if (message.type === 'reachable') {
      const hashes = new Set(message.hashes);
      if (rawRows) for (const row of rawRows) if (hashes.has(row.hash)) row.reachable = true;
      for (const row of state.commits) if (hashes.has(row.hash)) row.reachable = true;
      return renderCommits();
    }
    if (message.type === 'statistics') return showStats(message);
    if (message.type === 'statsDone') { statsStatus.textContent = ''; return; }
    if (message.type === 'rootStatus') return rootStatus(message);
    if (message.type === 'repositories') {
      rootNames = message.names;
      repository.hidden = false;
      repository.replaceChildren();
      [t('All Repositories'), ...rootNames].forEach((name, i) => {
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
    if (message.type === 'pins') {
      state.refs.pinned = message.pinned;
      return renderRefs();
    }
    if (message.type === 'tracking') {
      if (message.generation !== trackingGeneration || !message.counts.length) return;
      for (const status of message.counts) {
        if (tracking.has(status.ref)) continue;
        tracking.set(status.ref, status);
        for (const row of refRows.get(status.ref) || []) appendTracking(row, status);
      }
      state.refs.tracking = tracking;
      return;
    }
    if (message.type === 'refList') {
      state.refs = message.refs;
      return renderRefs();
    }
    if (message.type === 'localCommits') {
      if (rawRows) {
        const local = new Set(message.hashes);
        for (const row of rawRows) if (local.has(row.hash)) row.localCommit = true;
      }
      for (const hash of message.hashes) {
        const index = positions.get(hash);
        if (index === undefined) continue;
        state.commits[index].localCommit = true;
        const row = visibleRows.get(index);
        if (row) context(row, { ...JSON.parse(row.getAttribute('data-vscode-context')), localCommit: true });
      }
      return;
    }
    if (message.type === 'repositoryInfo') {
      userEmail = message.email.toLowerCase();
      renderRefs(); renderCommits(); renderDetails();
      return;
    }
    if (message.type === 'cherry') {
      applyPresentation({ showCherryPicked: message.enabled });
      cherryPicked = new Set(message.hashes);
      return renderCommits();
    }
    if (message.type === 'graphConfig') {
      applyPresentation(message);
      if (message.collapseLongEdges === collapseLongEdges) return renderCommits();
      return setEdgeMode(message.collapseLongEdges);
    }
    if (message.type === 'init') {
      state.rootName = message.rootName;
      applyPresentation(message);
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
      if (incoming.bisectBanner || !state.bisectActive && state.bisectHead) showBisect(incoming.bisectBanner);
      const page = Array.isArray(incoming.commits) ? incoming.commits : [];
      const shift = incoming.slide ? windowOffset - (incoming.windowOffset || 0) : 0;
      windowOffset = incoming.windowOffset || 0;
      let appendFrom = incoming.appendFrom;
      if (rawRows) state.commits = rawRows;
      rawRows = undefined;
      if (appendFrom !== undefined) {
        if (appendFrom !== state.commits.length) return send({ type: 'refresh' });
        if (shift > 0) {
          state.commits.splice(-shift);
          state.commits.unshift(...page);
          appendFrom = undefined;
        } else state.commits.push(...page);
      } else state.commits = page;
      if (incoming.filters && (incoming.filters.branch || '') !== (state.filters.branch || '')) resetSelection();
      if (window.collapseRows && (incoming.filters || state.filters).collapse) {
        if (appendFrom !== undefined && shift < 0) state.commits.splice(0, -shift);
        rawRows = state.commits;
        project([destination, incoming.focusHash, incoming.headHash]);
        appendFrom = undefined;
      }
      // Finish the old frontier before evicting the prefix. Keep lanes, colors and
      // reconnect arrows exactly as they were for the overlapping rows.
      const loadedHashes = prepareGraph(appendFrom);
      if (appendFrom !== undefined && shift < 0) {
        state.commits.splice(0, -shift);
        graphRows.splice(0, -shift);
        positions.clear();
        state.commits.forEach((commit,index) => positions.set(commit.hash,index));
        if (checkpoint) {
          checkpoint.start += shift;
          for (const [hash,edge] of checkpoint.pending) {
            if (edge.children) edge.children = edge.children.filter(child => positions.has(child.hash));
            if (!edge.children?.length && edge.lane === undefined) checkpoint.pending.delete(hash);
          }
        }
      }
      if (shift) commitList.scrollTop = Math.max(0, commitList.scrollTop + shift * rowHeight);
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
      older.hidden = !rawRows || !state.hasMore;
      const previousMyRefs = state.myRefs;
      if (incoming.filters) {
        syncFilters(incoming.filters);
        if (!incoming.filters.myBranches) state.myRefs = undefined;
        else if (incoming.myRefs) state.myRefs = new Set(incoming.myRefs);
      }
      for (const row of page) if (row.author && authors.size < 2000) authors.add(row.author);
      if (incoming.appendFrom === undefined && filterTimer === undefined) activity.refresh();
      showError(incoming.error);
      if (incoming.refs || previousMyRefs !== state.myRefs) renderRefs();
      else highlightRef();
      if (destination && loadedHashes.has(destination)) return scrollToCommit(destination);
      if (incoming.focusHash && loadedHashes.has(incoming.focusHash)) {
        const hash = incoming.focusHash;
        selectedHashes = [hash];
        selectionAnchor = hash;
        state.compare = null;
        const index = positions.get(hash);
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
      state.details.total = message.total;
      state.details.fileCount = message.fileCount;
      state.details.more = message.more;
      state.details.offset = message.offset;
      filesPane.scrollTop = 0;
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
  renderRefs(); renderCommits(); renderDetails();
  send({ type: 'ready', pageSize: viewportPageSize() });
})();
