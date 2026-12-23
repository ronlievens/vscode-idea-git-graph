const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

class Node {
  constructor(tag = '') {
    this.tag = tag; this.children = []; this.attributes = {}; this.style = {}; this.dataset = {};
    this.className = ''; this.textContent = ''; this.clientHeight = 320; this.scrollTop = 0;
    this.classList = { contains: (name) => this.className.split(' ').includes(name), add: (name) => { this.className += ' ' + name; } };
    this.events = {};
  }
  append(...nodes) { this.children.push(...nodes); }
  prepend(...nodes) { this.children.unshift(...nodes); }
  get firstChild() { return this.children[0]; }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener(name, callback) { this.events[name] = callback; }
  querySelector() { return null; }
}

function setup(timers = { setTimeout, clearTimeout }) {
  const body = new Node('body');
  const document = { body, createElement: (tag) => new Node(tag), createElementNS: (_, tag) => new Node(tag), createDocumentFragment: () => new Node('fragment'), createTextNode: (text) => Object.assign(new Node('#text'), { textContent: text }) };
  const window = { addEventListener: (name, callback) => { window[name] = callback; } };
  const messages = [];
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../media/main.js'), 'utf8'), { document, window, acquireVsCodeApi: () => ({ postMessage(message) { messages.push(message); } }), ResizeObserver: class { observe() {} }, Intl, Date, ...timers });
  const send = (data) => window.message({ data });
  const all = (node = body) => [node, ...node.children.flatMap(all)];
  const byClass = (name) => all().find((node) => node.className.split(' ').includes(name));
  return { send, byClass, all, messages };
}

test('initialization keeps controls in English regardless of locale or overrides', () => {
  const { send, byClass, all } = setup();
  assert.equal(byClass('search-input').placeholder, 'Text or hash');
  send({ type: 'init', locale: 'nl-NL', translations: { 'Search commits': 'Zoeken!', 'Choose {name}': 'Selecteer {name}' } });
  assert.equal(byClass('search-input').placeholder, 'Text or hash');
  assert.equal(byClass('filter-picker').attributes['aria-label'], 'Choose Branch');
  assert.ok(!all().some((node) => node.textContent === 'HEAD (Current Branch)'));
  assert.ok(all().some((node) => node.textContent === 'No commits to display'));
  send({ type: 'init', locale: 'invalid_locale' });
  assert.equal(byClass('search-input').placeholder, 'Text or hash');
});

test('search toggles and native filter controls send their selected values', () => {
  const { send, all, messages } = setup();
  const toggles = all().filter(node => node.classList.contains('search-toggle'));
  toggles[0].events.click();
  toggles[1].events.click();
  assert.equal(toggles[0].attributes['aria-pressed'], 'true');
  assert.equal(messages.at(-1).filters.regex, true);
  assert.equal(messages.at(-1).filters.caseSensitive, true);
  const pickers = all().filter(node => node.classList.contains('filter-picker'));
  pickers[0].events.click();
  assert.equal(messages.at(-1).filter, 'branch');
  send({ type: 'state', state: { filters: { branch: 'feature/test' } } });
  assert.equal(pickers[0].children[0].textContent, 'feature/test');
});

test('pending text filter is sent before opening a native filter picker', () => {
  const pending = new Map();
  let nextId = 0;
  const { send, byClass, messages } = setup({
    setTimeout: (callback) => { const id = ++nextId; pending.set(id, callback); return id; },
    clearTimeout: (id) => pending.delete(id)
  });
  const search = byClass('search-input');
  search.value = 'fix';
  search.events.input();
  byClass('filter-picker').events.click();
  assert.equal(messages.at(-2).type, 'filter');
  assert.equal(messages.at(-2).filters.text, 'fix');
  assert.equal(messages.at(-1).type, 'pickFilter');
  send({ type: 'state', state: { filters: { text: 'fix', branch: 'feature/test' } } });
  for (const callback of pending.values()) callback();
  assert.equal(messages.at(-1).type, 'pickFilter');
  assert.equal(byClass('filter-picker').children[0].textContent, 'feature/test');
});

test('relative and absolute dates stay in English', () => {
  const { send, byClass } = setup();
  const date = new Date(Date.now() - 2 * 86400000).toISOString();
  send({ type: 'state', state: { commits: [{ hash: 'abc', date, parents: [] }] } });
  send({ type: 'init', locale: 'nl-NL' });
  assert.equal(byClass('commit-date').textContent, new Intl.RelativeTimeFormat('en', { numeric: 'auto' }).format(-2, 'day'));
  assert.equal(byClass('commit-date').title, new Date(date).toLocaleString('en'));
  send({ type: 'init', locale: 'en-US' });
  assert.equal(byClass('commit-date').title, new Date(date).toLocaleString('en'));
});

test('branch names form collapsible folders while retaining complete context targets', () => {
  const { send, all } = setup();
  const state = { refs: { local: ['feature/one', 'feature/team/two', 'main'], remote: ['origin/feature/one', 'origin/main'], head: 'feature/one' } };
  send({ type: 'state', state });
  const folders = () => all().filter((node) => node.classList.contains('ref-folder'));
  assert.equal(folders().length, 4);
  const rows = all().filter((node) => node.classList.contains('ref-row'));
  assert.deepEqual(rows.map((row) => JSON.parse(row.attributes['data-vscode-context']).target).sort(), ['feature/one', 'feature/team/two', 'main', 'origin/feature/one', 'origin/main'].sort());
  assert.ok(rows.some((row) => JSON.parse(row.attributes['data-vscode-context']).isHead));
  const folder = folders()[0];
  folder.open = false;
  folder.events.toggle();
  send({ type: 'state', state });
  assert.equal(folders()[0].open, false);
});

test('explorer search filters branch and tag names without changing the commit filter', () => {
  const { send, all, byClass, messages } = setup();
  send({ type: 'state', state: { refs: { local: ['feature/one', 'main'], remote: ['origin/feature/one'], tags: ['v1.0'], head: 'main' } } });
  const search = byClass('ref-search-input');
  const before = messages.length;
  search.value = 'FEATURE';
  search.events.input();
  assert.deepEqual(all().filter(node => node.classList.contains('ref-row')).map(node => JSON.parse(node.attributes['data-vscode-context']).target).sort(), ['feature/one', 'origin/feature/one']);
  assert.equal(messages.length, before);
  search.value = 'v1';
  search.events.input();
  assert.equal(JSON.parse(byClass('ref-row').attributes['data-vscode-context']).target, 'v1.0');
  search.value = '';
  search.events.input();
  assert.equal(all().filter(node => node.classList.contains('ref-row')).length, 4);
});

test('stash creation is not shown in the branch panel', () => {
  const { send, all } = setup();
  send({ type: 'state', state: { refs: { local: [], remote: [], tags: [], stashes: [] }, dirty: true } });
  assert.equal(all().filter(node => node.classList.contains('stash-create')).length, 0);
});

test('panel separators resize both sides by pointer and keyboard', () => {
  const { all, byClass } = setup();
  const layout = byClass('layout');
  const sidebar = byClass('sidebar');
  const details = byClass('details');
  layout.getBoundingClientRect = () => ({ width: 1000 });
  sidebar.getBoundingClientRect = () => ({ width: 220 });
  details.getBoundingClientRect = () => ({ width: 310 });
  layout.style.setProperty = (name, value) => { layout.style[name] = value; };
  const [left, right] = all().filter(node => node.classList.contains('splitter'));
  left.setPointerCapture = () => {};
  left.events.pointerdown({ button: 0, clientX: 220, pointerId: 1, preventDefault() {} });
  left.events.pointermove({ clientX: 320, pointerId: 1 });
  assert.equal(layout.style['--sidebar-width'], '320px');
  left.events.pointerup();
  left.events.pointermove({ clientX: 500, pointerId: 1 });
  assert.equal(layout.style['--sidebar-width'], '320px');
  right.events.keydown({ key: 'ArrowLeft', preventDefault() {} });
  assert.equal(layout.style['--details-width'], '320px');
  assert.equal(right.attributes.role, 'separator');
});

test('stash action tooltips show a readable name while retaining the Git ref', () => {
  const { send, all, messages } = setup();
  send({ type: 'state', state: { refs: { stashes: ['stash@{0}: On main: my saved changes', 'stash@{1}: WIP on main: abc commit', 'stash@{2}'] } } });
  const rows = all().filter(node => node.classList.contains('ref-row'));
  assert.equal(rows[0].children[1].textContent, 'stash@{0}: On main: my saved changes');
  assert.equal(rows[0].children[1].title, 'stash@{0}: On main: my saved changes');
  assert.equal(rows[1].children[1].textContent, 'stash@{1}: WIP on main: abc commit');
  assert.equal(rows[2].children[1].textContent, 'stash@{2}');
  assert.equal(JSON.parse(rows[0].attributes['data-vscode-context']).target, 'stash@{0}');
  const actions = all().filter(node => node.classList.contains('stash-action'));
  assert.deepEqual(actions.slice(0, 3).map(node => node.title), ['Apply Stash 0', 'Pop Stash 0', 'Drop Stash 0']);
  actions[1].events.click();
  assert.equal(messages.at(-1).target, 'stash@{0}');
  actions[3].events.click();
  assert.equal(messages.at(-1).target, 'stash@{1}');
});

test('branch folders and branches retain the newest-first ref order', () => {
  const { send, all } = setup();
  send({ type: 'state', state: { refs: { local: ['new/one', 'middle', 'new/two', 'old/one'] } } });
  const section = all().find(node => node.classList.contains('ref-group'));
  const children = section.children.filter(node => node.classList.contains('ref-folder') || node.classList.contains('ref-row'));
  assert.deepEqual(children.map(node => node.classList.contains('ref-folder') ? node.children[0].children[1].textContent : JSON.parse(node.attributes['data-vscode-context']).target), ['new', 'middle', 'old']);
});

test('changed files show file icons and status after the name', () => {
  const { send, all, messages } = setup();
  send({ type: 'state', state: { commits: [{ hash: 'abc', parents: [] }] } });
  all().find(node => node.classList.contains('commit-main')).events.click({});
  send({ type: 'details', details: { hash: 'abc', files: [
    { path: 'src/main.js', status: 'M' }, { path: 'src/new.json', status: 'A' },
    { path: 'old.png', status: 'D' }, { path: 'renamed.md', status: 'R100', oldPath: 'old.md' }
  ] } });
  const rows = all().filter(node => node.classList.contains('file-row'));
  assert.deepEqual(rows.map(row => row.children[2].textContent), ['(M)', '(A)', '(D)', '(R)']);
  assert.ok(rows[0].children[0].classList.contains('codicon-file-code'));
  assert.ok(rows[1].children[0].classList.contains('codicon-json'));
  assert.ok(rows[0].children[2].classList.contains('status-M'));
  rows[0].events.click();
  assert.equal(messages.at(-1).path, 'src/main.js');
});

test('commit selection supports ranges and toggling while retaining comparison', () => {
  const { send, all, messages } = setup();
  send({ type: 'state', state: { commits: ['a', 'b', 'c', 'd'].map(hash => ({ hash, parents: [] })) } });
  const rows = () => all().filter(node => node.classList.contains('commit-row'));
  const click = (index, event = {}) => rows()[index].children[0].events.click(event);
  click(0);
  click(1, { metaKey: true });
  assert.equal(messages.at(-1).compare, 'b');
  assert.equal(rows().filter(row => row.classList.contains('selected')).length, 2);
  click(3, { shiftKey: true });
  const selected = rows().filter(row => row.classList.contains('selected'));
  assert.equal(selected.length, 3);
  assert.deepEqual(JSON.parse(selected[0].attributes['data-vscode-context']).hashes, ['b', 'c', 'd']);
  assert.equal(JSON.parse(selected[0].attributes['data-vscode-context']).webviewSection, 'commitSelection');
  click(2, { ctrlKey: true });
  assert.equal(rows().filter(row => row.classList.contains('selected')).length, 2);
  click(0);
  assert.equal(rows().filter(row => row.classList.contains('selected')).length, 1);
  assert.equal(JSON.parse(rows()[0].attributes['data-vscode-context']).webviewSection, 'commit');
});
test('a state update does not overwrite search text that is still being typed', () => {
  const { send, byClass } = setup({ setTimeout: () => 1, clearTimeout() {} });
  const input = byClass('search-input');
  input.value = 'fix';
  input.events.input();
  send({ type: 'state', state: { filters: { text: '' } } });
  assert.equal(input.value, 'fix');
});

test('Local Changes uses separate group and file contexts and stays selected after refresh', () => {
  const { send, byClass, all, messages } = setup();
  const file = { status: '?', path: 'dir/new file' };
  send({ type: 'state', state: { localCount: 1, localChanges: { untracked: [file] } } });
  byClass('local-changes').events.click();
  const heading = all().find(node => node.children.some(child => child.textContent === 'Unversioned Files'));
  assert.equal(JSON.parse(heading.attributes['data-vscode-context']).wholeGroup, true);
  assert.equal(heading.children.at(-1).textContent, '(1)');
  const row = byClass('file-row');
  assert.equal(JSON.parse(row.attributes['data-vscode-context']).path, file.path);
  row.events.click();
  assert.deepEqual({ ...messages.at(-1) }, { type: 'localChange', action: 'open', localGroup: 'untracked', path: file.path });
  send({ type: 'state', state: { localCount: 0, localChanges: {} } });
  assert.ok(all().some(node => node.textContent === 'No local changes'));
});
