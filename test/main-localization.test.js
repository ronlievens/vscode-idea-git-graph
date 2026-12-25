const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

class Node {
  constructor(tag = '') {
    this.tag = tag; this.tagName = tag.toUpperCase(); this.children = []; this.attributes = {}; this.style = {}; this.dataset = {};
    this.className = ''; this.textContent = ''; this.clientHeight = 320; this.scrollTop = 0;
    this.classList = { contains: (name) => this.className.split(' ').includes(name), add: (name) => { this.className += ' ' + name; }, remove: name => { this.className = this.className.split(' ').filter(value => value !== name).join(' '); } };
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
  return { send, byClass, all, messages, window, body };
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

test('startup only fills an underfilled viewport and waits for each page', () => {
  const { send, messages, byClass } = setup();
  const list = byClass('commit-list');
  const state = { hasMore: true, commits: [{ hash: 'a', parents: [] }] };
  list.scrollHeight = list.clientHeight + 20;
  send({ type: 'state', state });
  assert.equal(messages.filter(m => m.type === 'loadMore').length, 0);
  list.scrollHeight = list.clientHeight;
  send({ type: 'state', state });
  list.events.keydown({ key: 'End' });
  assert.equal(messages.filter(m => m.type === 'loadMore').length, 1);
});

test('graph measures each batch and only requests one page near the bottom', () => {
  let draw;
  const { send, messages, byClass } = setup({ clearTimeout, requestAnimationFrame(fn) { draw = fn; return 1; } });
  assert.equal(messages[0].pageSize, 50);
  const list = byClass('commit-list');
  list.clientHeight = 960;
  list.scrollHeight = 3200;
  const commits = Array.from({ length: 100 }, (_, i) => ({ hash: String(i), parents: [] }));
  send({ type: 'state', state: { commits, hasMore: true } });
  list.scrollTop = 2100;
  list.events.scroll();
  draw();
  const status = byClass('page-status'), retry = byClass('page-retry');
  assert.equal(byClass('page-sentinel').attributes['aria-hidden'], 'true');
  assert.equal(status.hidden, false);
  list.events.keydown({ key: 'End' });
  assert.equal(messages.filter(m => m.type === 'loadMore').length, 1);
  assert.equal(messages.at(-1).pageSize, 75);
  list.scrollHeight = 6400;
  send({ type: 'state', state: { commits, hasMore: true } });
  assert.equal(list.scrollTop, 2100);
  list.clientHeight = 4000;
  list.scrollTop = 2400;
  list.events.keydown({ key: 'PageDown' });
  assert.equal(messages.at(-1).pageSize, 250);
  send({ type: 'pageError', message: 'offline' });
  assert.equal(retry.hidden, false);
  retry.events.click({ preventDefault() {} });
  assert.equal(messages.filter(m => m.type === 'loadMore').length, 3);
  send({ type: 'state', state: { commits, hasMore: false } });
  assert.equal(status.hidden, true);
  assert.equal(retry.hidden, true);
});

test('scrolling reuses overlapping graph rows and drops offscreen rows', () => {
  let draw;
  const { send, all, byClass } = setup({ clearTimeout, requestAnimationFrame(fn) { draw = fn; return 1; } });
  const commits = Array.from({ length: 100 }, (_, i) => ({ hash: String(i), parents: [] }));
  send({ type: 'state', state: { commits } });
  const list = byClass('commit-list');
  const rows = () => all(list).filter(node => node.classList.contains('commit-row'));
  const before = rows();
  list.scrollTop = 15 * 32;
  list.events.scroll();
  draw();
  const after = rows();
  assert.equal(after[0], before[5]);
  assert.ok(!after.includes(before[0]));
  assert.ok(after.length < commits.length);
});

test('large ref searches cancel the preceding timer', () => {
  const timers = new Set();
  const { send, byClass, all } = setup({
    setTimeout(fn) { const timer = () => fn(); timers.add(timer); return timer; }, clearTimeout(fn) { timers.delete(fn); }
  });
  const local = Array.from({ length: 501 }, (_, i) => 'topic-' + i);
  send({ type: 'state', state: { refs: { local } } });
  const search = byClass('ref-search-input');
  for (const value of ['topic-4', 'topic-499']) {
    search.value = value;
    search.events.input();
  }
  assert.equal(timers.size, 1);
  [...timers][0]();
  assert.equal(all().filter(node => node.classList.contains('ref-row')).length, 1);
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

test('a single worktree is shown directly below Stashes', () => {
  const { send, all } = setup();
  send({ type: 'state', state: { refs: { stashes: ['stash@{0}: WIP'], worktrees: [{ path: '/repo', branch: 'main' }], submodules: [{ path: 'lib', status: ' ', hash: 'abc' }] } } });
  const headings = all().filter(node => node.classList.contains('group-heading')).map(node => node.children[0].textContent);
  assert.equal(headings.indexOf('Worktrees'), headings.indexOf('Stashes') + 1);
});

test('empty optional sections disappear on refresh', () => {
  const { send, all } = setup();
  const update = refs => send({ type: 'state', state: { refs } });
  const headings = () => all().filter(node => node.classList.contains('ref-group')).map(node => node.children[0].children[0].textContent);
  update({ tags: ['v1'], stashes: ['stash@{0}'], worktrees: [{ path: '/other', branch: 'dev' }] });
  assert.deepEqual(headings(), ['Local', 'Remote', 'Tags', 'Stashes', 'Worktrees']);
  update({ tags: [], stashes: [], worktrees: [] });
  assert.deepEqual(headings(), ['Local', 'Remote']);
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
  const { send, byClass, messages } = setup({ setTimeout: () => 1, clearTimeout() {} });
  const input = byClass('search-input');
  input.value = 'fix';
  input.events.input();
  assert.equal(messages.at(-1).type, 'cancelSearch');
  send({ type: 'state', state: { filters: { text: '' } } });
  assert.equal(input.value, 'fix');
});

test('a 20-parent merge keeps compact lanes inside the message column', () => {
  const { send, byClass } = setup();
  const parents = Array.from({ length: 20 }, (_, i) => 'branch-' + i);
  const subject = 'Merge ' + parents.join(', ');
  send({ type: 'state', state: { commits: [
    { hash: 'merge', parents, subject, author: 'Alice', date: '2026-01-02T10:00:00Z' },
    { hash: parents[19], parents: [] }
  ] } });
  const row = byClass('commit-main');
  assert.deepEqual(row.children.map(child => child.className), ['commit-content', 'commit-author', 'commit-date']);
  const [graph, summary] = row.firstChild.children;
  assert.equal(summary.firstChild.textContent, subject);
  assert.equal(graph.attributes.viewBox, undefined);
  assert.equal(graph.children.filter(child => child.tag === 'path').length, 20);
  assert.equal(Number(graph.attributes.width), 20 * 11 + 5);
});

test('details and splitter follow selection, branch filters and Escape without losing the resized width', () => {
  const { send, byClass, all, window } = setup();
  const layout = byClass('layout');
  const panel = byClass('details');
  const splitter = all().find(node => node.attributes['aria-label'] === 'Resize details panel');
  const hidden = expected => {
    assert.equal(panel.hidden, expected);
    assert.equal(splitter.hidden, expected);
  };
  const state = { commits: ['a', 'b'].map(hash => ({ hash, parents: [] })), refs: { local: ['main'] }, filters: { branch: '' } };
  const click = (index, event = {}) => all().filter(node => node.classList.contains('commit-main'))[index].events.click(event);
  hidden(true);
  send({ type: 'state', state });
  hidden(true);
  click(0);
  hidden(false);
  layout.style['--details-width'] = '350px';
  click(1, { ctrlKey: true });
  hidden(false);
  assert.ok(byClass('comparison'));
  byClass('ref-name').events.click({});
  hidden(true);
  send({ type: 'details', details: { hash: 'a', message: 'late' } });
  hidden(true);
  assert.equal(panel.children.length, 0);
  send({ type: 'state', state: { ...state, filters: { branch: 'main' } } });
  click(1);
  hidden(false);
  assert.equal(layout.style['--details-width'], '350px');
  assert.equal(byClass('comparison'), undefined);
  window.keydown({ key: 'Escape', target: panel, preventDefault() {} });
  hidden(true);
  click(0);
  send({ type: 'state', state });
  hidden(true);
  click(0);
  click(0, { metaKey: true });
  hidden(true);
});

test('filtering a comparison down to one commit requests its own details', () => {
  const { send, all, byClass, messages } = setup();
  const commits = ['a', 'b'].map(hash => ({ hash, parents: [] }));
  send({ type: 'state', state: { commits } });
  byClass('commit-main').events.click({});
  all().filter(node => node.classList.contains('commit-main'))[1].events.click({ ctrlKey: true });
  send({ type: 'state', state: { commits: commits.slice(1) } });
  assert.deepEqual({ ...messages.at(-1) }, { type: 'select', request: 3, hash: 'b' });
  assert.equal(byClass('details').hidden, false);
  send({ type: 'state', state: { commits: [] } });
  assert.equal(byClass('details').hidden, true);
});

test('close button shares the subject header and dismisses single commits and comparisons', () => {
  const { send, byClass, all, messages } = setup();
  send({ type: 'state', state: { commits: ['a', 'b'].map(hash => ({ hash, parents: [] })) } });
  for (const compare of [false, true]) {
    byClass('commit-main').events.click({});
    assert.equal(byClass('details-heading').firstChild.textContent, 'Loading commit details…');
    if (compare) all().filter(node => node.classList.contains('commit-main'))[1].events.click({ ctrlKey: true });
    send({ type: 'details', details: { hash: 'a', message: 'Subject\nBody', files: [] } });
    if (compare) assert.equal(byClass('comparison').firstChild.textContent, 'Clear comparison');
    const heading = byClass('details-heading');
    assert.equal(byClass('details').firstChild, heading);
    assert.equal(heading.firstChild.tag, 'h2');
    assert.equal(heading.firstChild.textContent, 'Subject');
    const close = byClass('details-close');
    assert.equal(close.title, 'Close commit details (Esc)');
    assert.equal(close.attributes['aria-label'], 'Close commit details');
    assert.ok(close.firstChild.classList.contains('codicon-close'));
    assert.equal(byClass('details-heading').children.at(-1), close);
    close.events.click();
    assert.equal(messages.at(-1).type, 'cancelDetails');
    assert.equal(byClass('details').hidden, true);
    assert.equal(all().find(node => node.attributes['aria-label'] === 'Resize details panel').hidden, true);
    assert.ok(!all().some(node => node.classList.contains('selected') || node.classList.contains('comparing')));
  }
});

test('Escape respects editing and open controls, then dismisses from the webview body', () => {
  const { send, byClass, window, body } = setup();
  send({ type: 'state', state: { commits: [{ hash: 'a', parents: [] }] } });
  byClass('commit-main').events.click({});
  const escape = { key: 'Escape', target: body, preventDefault: () => assert.fail('Escape belongs to the active control') };
  for (const target of [byClass('search-input'), new Node('textarea'), new Node('select'), { isContentEditable: true }]) {
    window.keydown({ ...escape, target });
  }
  window.keydown({ ...escape, defaultPrevented: true });
  body.querySelector = () => new Node('dialog');
  window.keydown(escape);
  assert.equal(byClass('details').hidden, false);
  body.querySelector = () => null;
  window.keydown({ ...escape, preventDefault() {} });
  assert.equal(byClass('details').hidden, true);
});

test('double-click and inline checkout preserve the full sidebar name and ref kind', () => {
  const pending = new Set();
  const { send, all, messages } = setup({
    setTimeout(fn) { pending.add(fn); return fn; },
    clearTimeout(fn) { pending.delete(fn); }
  });
  const refs = { local: ['team/local'], remote: ['origin/team/topic'], tags: ['v1'] };
  send({ type: 'state', state: { refs } });
  const rows = all().filter(node => node.classList.contains('ref-row'));
  assert.equal(rows.length, 3);
  for (const row of rows) {
    const { target, kind } = JSON.parse(row.attributes['data-vscode-context']);
    assert.equal(target, refs[kind][0]);
    const [name, checkout] = row.children;
    messages.length = 0;
    name.events.click({ detail: 1 });
    name.events.click({ detail: 2 });
    name.events.dblclick();
    checkout.events.click();
    for (const callback of pending) callback();
    const expected = { type: 'action', action: 'checkout', target, kind };
    assert.deepEqual(messages.map(message => ({ ...message })), [expected, expected]);
  }
});

test('filtered pages reuse sidebar nodes and move the branch highlight', () => {
  const { send, all } = setup();
  const rows = () => all().filter(node => node.classList.contains('ref-row'));
  send({ type: 'state', state: { refs: { local: ['main', 'topic'] }, filters: { branch: 'main' } } });
  const [main, topic] = rows();
  assert.ok(main.classList.contains('selected'));
  send({ type: 'state', state: { filters: { branch: 'topic' }, commits: [] } });
  assert.equal(rows()[0], main);
  assert.equal(rows()[1], topic);
  assert.ok(!main.classList.contains('selected'));
  assert.ok(topic.classList.contains('selected'));
});

test('bisect marks, context menus and focused result follow graph state', () => {
  const {send, byClass, messages} = setup();
  const commits = [{hash:'abc', parents:['def'], bisect:'bad'}, {hash:'def', parents:[], bisect:'good'}];
  send({type:'state', state:{commits, bisectActive:true, focusHash:'abc'}});
  assert.equal(byClass('bisect-bad').title, 'refs/bisect/bad');
  assert.equal(byClass('bisect-good').title, 'refs/bisect/good-def');
  assert.equal(JSON.parse(byClass('commit-row').attributes['data-vscode-context']).bisectActive, true);
  assert.ok(byClass('commit-row').classList.contains('selected'));
  assert.equal(messages.at(-1).type, 'select');
  assert.equal(messages.at(-1).hash, 'abc');
  send({type:'state', state:{commits:[{hash:'abc',parents:[]}], bisectActive:false}});
  assert.equal(byClass('bisect-bad'), undefined);
  assert.equal(JSON.parse(byClass('commit-row').attributes['data-vscode-context']).bisectActive, false);
});

test('segment colors follow merge edges and change at a shared base', () => {
  const { send, all } = setup();
  send({ type: 'state', state: { commits: [
    { hash: 'merge', parents: ['a', 'b'] },
    { hash: 'a', parents: ['base'] },
    { hash: 'b', parents: ['base'], refs: ['refs/heads/topic'] },
    { hash: 'base', parents: ['root'] },
    { hash: 'root', parents: [] }
  ] } });
  const dots = all().filter(node => node.tag === 'circle').map(node => node.attributes.fill);
  const edges = all().filter(node => node.tag === 'path');
  assert.equal(edges[0].attributes.stroke, dots[1]);
  assert.equal(edges[1].attributes.stroke, dots[2]);
  assert.notEqual(dots[1], dots[2]);
  assert.notEqual(dots[1], dots[3]);
  assert.equal(dots[3], dots[4]);
});

test('one badge combines synced branches and retains tags in the tooltip', () => {
  const { send, all, byClass } = setup();
  const refs = ['refs/heads/feature/next', 'refs/remotes/origin/feature/next', 'refs/tags/v1'];
  send({ type: 'state', state: { commits: [{ hash: 'tip', refs }] } });
  assert.equal(all().filter(node => node.classList.contains('commit-refs')).length, 1);
  assert.equal(byClass('ref-name-text').textContent, 'origin & feature/next');
  assert.equal(byClass('commit-refs').title, refs.join('\n'));
  assert.ok(byClass('codicon-tag'));
});

test('details cap files, expand on demand and reject stale replies', () => {
  const frames = [];
  const { send, byClass, messages, all } = setup({ clearTimeout, requestAnimationFrame: fn => frames.push(fn) });
  send({ type: 'state', state: { commits: [{ hash: 'a', parents: [] }] } });
  byClass('commit-main').events.click({});
  const { request } = messages.at(-1);
  const details = { hash: 'a', message: 'Current', total: 1001, files: Array.from({ length: 1000 }, (_, i) => ({ path: String(i) })) };
  send({ type: 'details', request, details });
  send({ type: 'details', request: request - 1, details: { ...details, message: 'Old' } });
  assert.equal(byClass('details-heading').firstChild.textContent, 'Current');
  const count = () => all().filter(node => node.classList.contains('file-row')).length;
  assert.equal(count(), 1000);
  all().find(node => node.title === 'Show all').events.click();
  assert.deepEqual({ ...messages.at(-1) }, { type: 'showAllFiles', request });
  send({ type: 'allFiles', request: request - 1, files: [{ path: 'old' }] });
  assert.equal(count(), 1000);
  send({ type: 'allFiles', request, files: [{ path: 'two' }] });
  assert.equal(count(), 250);
  while (frames.length) frames.shift()();
  assert.equal(count(), 1001);
});

test('a bounded graph refresh keeps the active commit outside the new page', () => {
  const { send, byClass, messages } = setup();
  send({ type: 'state', state: { commits: [{ hash: 'old', parents: [] }] } });
  byClass('commit-main').events.click({});
  send({ type: 'state', state: { commits: [{ hash: 'new', parents: [] }], selection: ['old'], reloadDetails: true } });
  assert.equal(messages.at(-1).hash, 'old');
  assert.equal(byClass('details').hidden, false);
});
