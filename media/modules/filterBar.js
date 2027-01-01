import { el, button, t, icon } from './dom.js';
import { state, session, send, vscode } from './state.js';
import { endJump, viewportPageSize } from './virtualList.js';
import { activity, older, pageStatus, retry, commitList } from './history.js';
import { resetSelection } from './selection.js';
import { renderDetails } from './detailsPane.js';

const filters = el('div', 'filters');
const query = el('input', 'search-input');
const search = el('div', 'search-control');
const placeholder = 'Search commits, hashes, or filters (author:, branch:, is:no-merges)…';
const searchOptions = { mode: 'message', regex: false, caseSensitive: false };
let updateSearchMode;
const expandedRuns = new Set();
const historyToggles = new Map();
const popover = el('div', 'presentation-menu query-menu');
const suggestions = el('div', 'query-suggestions');
popover.hidden = suggestions.hidden = true;
const authors = new Set();
function snapshot() {
  return { ...searchOptions, ...GraphQuery.parse(query.value || '') };
}
function changeQuery(changes) {
  query.value = GraphQuery.format({ ...snapshot(), ...(changes.branch !== undefined ? { branches: undefined } : {}), ...changes });
  emitFilters();
}
const prefixes = ['author:', 'branch:', 'tag:', 'path:', 'message:', 'after:', 'before:', 'hash:', 'user:', 'date:', 'is:', 'code:', 'diff:'];
let selected = -1;
suggestions.id = 'query-suggestions';
suggestions.setAttribute('role', 'listbox');
suggestions.setAttribute('aria-label', 'Search suggestions');
query.setAttribute('aria-expanded', 'false');
query.setAttribute('role', 'combobox');
query.setAttribute('aria-autocomplete', 'list');
query.setAttribute('aria-controls', suggestions.id);
function closeSuggestions() {
  suggestions.hidden = true;
  selected = -1;
  query.setAttribute('aria-expanded', 'false');
  query.removeAttribute?.('aria-activedescendant');
}
closeSuggestions();
query.autocomplete = 'off';
query.addEventListener('focus', suggest);
query.addEventListener('blur', closeSuggestions);
suggestions.addEventListener('mousedown', event => event.preventDefault());

function selectSuggestion(index) {
  const rows = suggestions.children;
  selected = (index + rows.length) % rows.length;
  for (let i = 0; i < rows.length; i++) rows[i].setAttribute('aria-selected', String(i === selected));
  query.setAttribute('aria-activedescendant', rows[selected].id);
  rows[selected].scrollIntoView?.({ block: 'nearest' });
}
function* commitValues(field) {
  for (const row of state.commits) yield row[field];
}
function* refValues(tags) {
  const refs = state.refs;
  if (tags) yield* refs.tags || [];
  else {
    yield* refs.local || [];
    yield* refs.remote || [];
  }
  for (const root of refs.roots || []) {
    for (const ref of root.refs) {
      if (ref.startsWith('refs/tags/') === tags) yield ref.replace(/^refs\/(heads|remotes|tags)\//, '');
    }
  }
}
function suggest() {
  closeSuggestions();
  suggestions.replaceChildren();
  const value = query.value || '';
  const end = query.selectionStart ?? value.length;
  const left = value.slice(0, end);
  const right = value.slice(end);
  const suffix = left.match(/(?:^|\s)([a-z-]*)(?::("(?:\\.|[^"\\])*|[^"\s]*))?$/i);
  if (!suffix || /^\S/.test(right)) return;
  const [, name, raw] = suffix;
  const key = name.toLowerCase();
  const prefix = left.slice(0, -suffix[0].trimStart().length);
  if ((prefix.replace(/\\./g, '').match(/"/g) || []).length % 2) return;
  const choices = raw === undefined ? prefixes
    : key === 'branch' || key === 'tag' ? refValues(key === 'tag')
    : ['author','user'].includes(key) ? authors : key === 'is' ? ['first-parent', 'no-merges', 'collapsed']
    : ['after','before','date'].includes(key) ? ['last-7-days','last-30-days', new Date().toISOString().slice(0,10)]
    : key === 'path' ? (state.details?.files || []).map(f => f.path)
    : key === 'hash' ? commitValues('hash')
    : key === 'message' ? commitValues('subject') : [];
  const needle = (raw ?? key).replace(/^"/, '').toLowerCase();
  const seen = new Set();
  for (const value of choices) {
    if (!value || typeof value !== 'string' || seen.has(value)) continue;
    const candidate = value.toLowerCase();
    if (raw === undefined || key === 'hash' ? !candidate.startsWith(needle) : !candidate.includes(needle)) continue;
    seen.add(value);
    const term = raw === undefined ? value : key + ':' + GraphQuery.quote(value);
    const option = el('div', 'query-option', term);
    option.id = 'query-option-' + seen.size;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', 'false');
    option.addEventListener('click', () => {
      const completed = prefix + term + (raw === undefined || right ? '' : ' ');
      query.value = completed + right;
      query.focus?.();
      query.setSelectionRange?.(completed.length, completed.length);
      scheduleSearch();
    });
    suggestions.append(option);
    if (seen.size === 25) break;
  }
  if (seen.size) {
    suggestions.hidden = false;
    query.setAttribute('aria-expanded', 'true');
  }
}
const activeBranchFilter = () => snapshot().branch;
export function activeBranches() {
  const { branch, branches } = snapshot();
  return branches || (branch ? [branch] : []);
}
export function selectBranch(name) {
  query.value = GraphQuery.withBranch(query.value || '', name);
  closeSuggestions();
  emitFilters();
}

const singleRepository = document.currentScript?.dataset.unified !== 'true';
const emitFilters = () => {
  endJump(true);
  clearTimeout(session.filterTimer);
  session.filterTimer = undefined;
  const next = snapshot();
  if (session.rootScopes.length || JSON.stringify(next.branches) !== JSON.stringify(state.filters.branches) ||
      next.branch !== (state.filters.branch || '')) {
    resetSelection();
    commitList.scrollTop = 0;
  }
  syncFilters(next);
  vscode.setState?.({ ...vscode.getState?.(), query: query.value });
  activity.invalidate();
  expandedRuns.clear();
  state.hasMore = false;
  older.hidden = true;
  pageStatus.hidden = retry.hidden = true;
  if (session.rootScopes.length) {
    const f = state.filters;
    send({ ...f, type: 'rootFilters', author: f.user, since: f.date,
      roots: session.rootScopes.map(({ enabled, branch, path }) => ({
        enabled: enabled.checked, branch: branch.value || f.branches?.join(' ') || f.branch, path: path.value || f.path
      })) });
    return;
  }
  send({ type: 'filter', filters: state.filters, generation: ++session.generation, pageSize: viewportPageSize() });
};
function queryKeydown(event) {
  if (!event.isComposing && event.key === 'Enter' && query.value.startsWith('>')) {
    event.preventDefault();
    closeSuggestions();
    send({type:'gitPalette', query:query.value.slice(1).trim()});
    return;
  }
  if (event.isComposing) return;
  if (!suggestions.hidden) {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || (event.key === 'Tab' && event.shiftKey)) {
      closeSuggestions();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation?.();
      closeSuggestions();
      return;
    }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      selectSuggestion(event.key === 'ArrowDown' ? selected + 1 : selected < 0 ? -1 : selected - 1);
      return;
    }
    if (event.key === 'Tab' || (event.key === 'Enter' && selected >= 0)) {
      event.preventDefault();
      suggestions.children[Math.max(0, selected)].click();
      return;
    }
  }
  if (event.key === 'Enter') { closeSuggestions(); emitFilters(); }
}
function scheduleSearch() {
  syncSearch();
  updateSearchMode();
  suggest();
  activity.invalidate();
  endJump(true);
  if (session.filterTimer === undefined) {
    session.detailRequest++;
    send({ type: 'cancelSearch' });
  }
  clearTimeout(session.filterTimer);
  session.filterTimer = setTimeout(emitFilters, 250);
}
query.type = 'search';
query.addEventListener('input', scheduleSearch);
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
  query.focus?.();
}, 'search-mode');
const updateMode = () => {
  const [key, symbol, label, help] = modes[current];
  mode.textContent = symbol;
  mode.title = label + ' — ' + help + ' ' + t('Click to switch search mode.');
  if (current && query.value) mode.title += ' ' + t('Code search is active. Large repositories may take longer.');
  mode.setAttribute('aria-label', mode.title);
  query.placeholder = current ? label : t(placeholder);
  query.setAttribute('aria-label', query.placeholder);
  query.title = mode.title;
  regexToggle.hidden = key !== 'message';
};
let regexToggle;
popover.append(mode);
search.append(query);
query.addEventListener('keydown', queryKeydown);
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
export const refresh = button('', t('Refresh'), () => send({ type: 'refresh' }), 'text-button');
refresh.setAttribute('aria-label', refresh.title);
refresh.hidden = true;
refresh.append(icon('refresh'));
filters.append(refresh);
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
  closeSuggestions();
  popover.hidden = !popover.hidden;
  funnel.setAttribute('aria-expanded', String(!popover.hidden));
  if (!popover.hidden && session.filterTimer !== undefined) emitFilters();
}, 'query-funnel');
funnel.append(icon('filter'));
funnel.setAttribute('aria-label', 'Filters');
funnel.setAttribute('aria-haspopup', 'dialog');
popover.setAttribute('role', 'dialog');
funnel.setAttribute('aria-expanded', 'false');
toolbar.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    closeSuggestions();
    popover.hidden = true;
    funnel.setAttribute('aria-expanded', 'false');
  }
});
function syncFilters(values) {
  state.filters = values;
  searchOptions.simplified = Boolean(values.simplified && !values.firstParent);
  graphMode.value = values.firstParent ? 'first' : searchOptions.simplified ? 'simple' : 'all';
  for (const [key, toggle] of historyToggles) {
    searchOptions[key] = Boolean(values[key]);
    toggle.setAttribute('aria-pressed', String(searchOptions[key]));
  }
  // A pending debounce means the user is still typing; keep their text.
  if (session.filterTimer === undefined) {
    const parsed = GraphQuery.parse(values.query || '');
    const same = JSON.stringify(parsed.branches) === JSON.stringify(values.branches) &&
      Object.keys(parsed).every(key => key === 'query' || key === 'branches' ||
        parsed[key] === (values[key] || (typeof parsed[key] === 'boolean' ? false : '')));
    query.value = same ? values.query || '' : GraphQuery.format(values);
    updateSearchMode(values.mode || 'message');
  }
  syncSearch();
}
function setQuery(value) {
  query.value = value;
  scheduleSearch();
  query.focus();
  query.setSelectionRange(value.length, value.length);
}
function toggleSyntax() {
  session.syntaxOpen = !session.syntaxOpen;
  help.setAttribute('aria-expanded', String(session.syntaxOpen));
  renderDetails();
  if (!session.syntaxOpen) help.focus();
}
const help = button('', 'Search Syntax & Examples', toggleSyntax, 'search-toggle query-help');
help.append(icon('info'));
help.setAttribute('aria-label', help.title);
help.setAttribute('aria-expanded', 'false');
search.append(suggestions, help);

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
  ['Message', 'Match only commit messages.', 'message:"fix bug"'],
  ['Hash', 'Match a commit ID prefix.', 'hash:a1b2c3d'],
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
  session.syncBranch?.();
  const structured = filters.hash || filters.messageOnly || filters.branch || filters.user || filters.path || filters.date || filters.until ||
    filters.pickaxe || filters.simplified || filters.firstParent || filters.noMerges || filters.collapse || filters.highlight ||
    filters.myBranches || filters.mode !== 'message';
  funnel.setAttribute('data-active', String(Boolean(structured)));
}

export { query, changeQuery, toolbar, filters, search, funnel, popover, emitFilters, activeBranchFilter, expandedRuns, syntax, syncFilters, authors };
