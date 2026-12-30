const test = require('node:test');
const assert = require('node:assert/strict');
const { Node, setup, wideGraph } = require('./graphHarness.cjs');

test('initialization keeps controls in English regardless of locale or overrides', () => {
  const { send, byClass, all } = setup();
  assert.equal(byClass('search-input').placeholder, 'Search commits, hashes, or filters (author:, branch:, is:no-merges)…');
  send({ type: 'init', locale: 'nl-NL', translations: { 'Search commits': 'Zoeken!', 'Choose {name}': 'Selecteer {name}' } });
  assert.equal(byClass('search-input').placeholder, 'Search commits, hashes, or filters (author:, branch:, is:no-merges)…');
  assert.equal(byClass('filter-picker'), undefined);
  assert.ok(!all().some((node) => node.textContent === 'HEAD (Current Branch)'));
  assert.ok(all().some((node) => node.textContent === 'No commits to display'));
  send({ type: 'init', locale: 'invalid_locale' });
  assert.equal(byClass('search-input').placeholder, 'Search commits, hashes, or filters (author:, branch:, is:no-merges)…');
});

test('search toggles send their selected values and incoming filters restore the query', () => {
  const { send, all, messages } = setup();
  const toggles = all().filter(node => node.classList.contains('search-toggle'));
  toggles[0].events.click();
  toggles[1].events.click();
  assert.equal(toggles[0].attributes['aria-pressed'], 'true');
  assert.equal(messages.at(-1).filters.regex, true);
  assert.equal(messages.at(-1).filters.caseSensitive, true);
  send({ type: 'state', state: { filters: { branch: 'feature/test' } } });
  assert.equal(all().find(node => node.classList.contains('search-input')).value, 'branch:feature/test');
});

test('focus opens prefixes and keyboard completion limits matching refs', () => {
  const { send, byClass, messages } = setup({ setTimeout: () => 1, clearTimeout() {} });
  const names = Array.from({ length: 40 }, (_, i) => 'release-' + i);
  send({ type: 'init', refs: { local: ['main', ...names], tags: ['old', ...names] } });
  const input = byClass('search-input');
  const list = byClass('query-suggestions');
  const key = key => input.events.keydown({ key, preventDefault() {} });
  input.value = '';
  input.events.focus();
  assert.equal(list.hidden, false);
  assert.equal(list.firstChild.textContent, 'author:');
  input.value = 'br';
  input.events.input();
  key('Tab');
  assert.equal(input.value, 'branch:');
  assert.equal(list.children.length, 25);
  key('ArrowDown');
  key('Enter');
  assert.equal(input.value, 'branch:main ');
  input.value = 'ta';
  input.events.input();
  key('Tab');
  assert.equal(input.value, 'tag:');
  input.value += 'rel';
  input.events.input();
  assert.equal(list.children.length, 25);
  key('ArrowUp');
  key('Enter');
  assert.equal(input.value, 'tag:release-24 ');
  key('Enter');
  assert.equal(messages.at(-1).filters.branch, 'refs/tags/release-24');
});

test('autocomplete wraps, accepts prefixes and quoted values, dismisses and submits', () => {
  const { send, byClass, messages } = setup({ setTimeout: () => 1, clearTimeout() {} });
  send({ type: 'state', state: { commits: [{ hash: 'ab12345', author: 'Ada Test', subject: 'Fix bug', parents: [] }] } });
  const input = byClass('search-input');
  const list = byClass('query-suggestions');
  const key = key => input.events.keydown({ key, preventDefault() {} });
  input.value = 'branch:main a';
  input.events.input();
  key('ArrowUp');
  assert.equal(list.children[1].attributes['aria-selected'], 'true');
  key('ArrowDown');
  assert.equal(input.attributes['aria-activedescendant'], list.firstChild.id);
  key('Enter');
  assert.equal(input.value, 'branch:main author:');
  key('Tab');
  assert.equal(input.value, 'branch:main author:"Ada Test" ');
  input.value += 'hash:ab';
  input.events.input();
  assert.equal(list.firstChild.textContent, 'hash:ab12345');
  key('Escape');
  assert.equal(list.hidden, true);
  assert.equal(input.attributes['aria-expanded'], 'false');
  key('Enter');
  assert.equal(messages.at(-1).filters.hash, 'ab');
  assert.equal(messages.at(-1).filters.user, 'Ada Test');
  input.value = 'message:Fi';
  input.events.input();
  list.firstChild.click();
  assert.equal(input.value, 'message:"Fix bug" ');
});

test('branch completion preserves following terms and ignores quoted prose', () => {
  const { send, byClass } = setup({ setTimeout: () => 1, clearTimeout() {} });
  send({ type: 'init', refs: { local: ['main'] } });
  const input = byClass('search-input');
  const list = byClass('query-suggestions');
  input.value = 'message:"look at branch:ma';
  input.events.input();
  assert.equal(list.hidden, true);
  input.value = 'branch:ma path:src';
  input.selectionStart = 'branch:ma'.length;
  input.events.input();
  list.firstChild.click();
  assert.equal(input.value, 'branch:main path:src');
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
  folder.events.click();
  send({ type: 'state', state });
  assert.equal(folders()[0].attributes['aria-expanded'], 'false');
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
  assert.equal(messages.at(-1).loaded, 100);
  list.scrollHeight = 6400;
  send({ type: 'state', state: { appendFrom: 100, commits: [{ hash: '100', parents: [] }], hasMore: true } });
  assert.equal(list.scrollTop, 2100);
  list.clientHeight = 4000;
  list.scrollTop = 2400;
  list.events.keydown({ key: 'PageDown' });
  assert.equal(messages.at(-1).loaded, 101);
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

test('startup paints commits before refs and bounds large sidebar groups', () => {
  const { send, all, byClass } = setup();
  const commits = [{ hash: 'abc', parents: [], subject: 'preview' }];
  send({ type: 'preview', commits });
  assert.ok(byClass('commit-row'));
  const tags = Array.from({ length: 101 }, (_, i) => 'v' + i);
  send({ type: 'state', state: { commits, refs: { tags } } });
  const rows = () => all().filter(node => node.classList.contains('ref-row'));
  assert.ok(rows().length > 0 && rows().length <= 20);
  const sidebar = byClass('sidebar');
  sidebar.scrollTop = 2180;
  sidebar.events.scroll();
  assert.ok(rows().length <= 20);
  assert.ok(rows().some(row => row.dataset.rowKey === 'tags:v100'));
});

test('remote viewport includes unfetched remotes at the end', () => {
  const { send, all, byClass } = setup();
  const remote = ['origin', 'upstream'].flatMap(name => Array.from({ length: 60 }, (_, i) => name + '/team/b' + i));
  send({ type: 'init', refs: { remote, emptyRemotes: ['empty'] } });
  const rows = () => all().filter(node => node.classList.contains('ref-row'));
  assert.ok(rows().length > 0 && rows().length <= 20);
  const sidebar = byClass('sidebar');
  sidebar.scrollTop = 2780;
  sidebar.events.scroll();
  assert.ok(all().some(node => node.textContent === 'empty'));
  assert.ok(rows().length <= 20);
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
  const headings = all().filter(node => node.classList.contains('group-heading')).map(node => node.dataset.label || node.children[0].textContent);
  assert.equal(headings.indexOf('Worktrees'), headings.indexOf('Stashes') + 1);
});

test('empty optional sections disappear on refresh', () => {
  const { send, all } = setup();
  const update = refs => send({ type: 'state', state: { refs } });
  const headings = () => all().filter(node => node.classList.contains('ref-group')).map(node => node.dataset.label || node.children[0].children[0].textContent);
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
  const children = all().filter(node => node.classList.contains('ref-folder') || node.dataset.rowKey === 'local:middle');
  assert.deepEqual(children.map(node => node.dataset.label || JSON.parse(node.attributes['data-vscode-context']).target), ['new', 'middle', 'old']);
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
  const click = (index, event = {}) => rows()[index].firstChild.firstChild.events.click(event);
  click(0);
  assert.equal(rows()[0].attributes.role, 'row');
  assert.equal(rows()[0].firstChild.attributes.role, 'gridcell');
  assert.equal(rows()[0].attributes['aria-selected'], 'true');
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
  assert.deepEqual(row.children.map(child => child.className), ['graph-space', 'commit-summary', 'commit-author', 'commit-date']);
  const graph = byClass('commit-row').children[1];
  const summary = byClass('commit-summary');
  assert.equal(summary.firstChild.textContent, subject);
  assert.equal(graph.attributes.viewBox, undefined);
  assert.equal(graph.children.filter(child => child.tag === 'path').length, 20);
  assert.equal(Number(graph.attributes.width), 19 * 15 + 16);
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
  hidden(false);
  send({ type: 'state', state: { ...state, filters: { branch: 'main' } } });
  hidden(true);
  send({ type: 'details', details: { hash: 'a', message: 'late' } });
  hidden(true);
  assert.equal(panel.children.length, 0);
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

test('details split persists drag and keyboard changes alongside other webview state', () => {
  let saved = { filesPercent: 40, other: true };
  const { send, byClass, all } = setup({ setTimeout, clearTimeout, acquireVsCodeApi: () => ({
    postMessage() {}, getState: () => saved, setState: value => { saved = value; }
  }) });
  send({ type: 'state', state: { commits: [{ hash: 'a', parents: [] }] } });
  byClass('commit-main').events.click({});
  send({ type: 'details', details: { hash: 'a', parents: ['p1', 'p2'], message: 'Title' } });
  const panel = byClass('details');
  const sash = byClass('details-sash');
  assert.deepEqual(panel.children.map(n => n.className), ['details-files', 'details-sash', 'details-content']);
  assert.deepEqual(all(panel.children[2]).filter(n => n.classList.contains('parent-link')).map(n => n.textContent), ['p1', 'p2']);
  assert.equal(sash.attributes['aria-valuenow'], '40');
  panel.getBoundingClientRect = () => ({ top: 10, height: 405 });
  sash.setPointerCapture = id => { sash.hasPointerCapture = pointer => pointer === id; };
  sash.events.pointerdown({ button: 0, pointerId: 1, preventDefault() {} });
  sash.events.pointermove({ pointerId: 1, clientY: 252.5 });
  sash.events.lostpointercapture();
  assert.equal(saved.filesPercent, 60);
  sash.events.keydown({ key: 'ArrowUp', preventDefault() {} });
  assert.equal(saved.filesPercent, 55);
  assert.equal(saved.other, true);
});

test('close button shares the files header and dismisses single commits and comparisons', () => {
  const { send, byClass, all, messages } = setup();
  send({ type: 'state', state: { commits: ['a', 'b'].map(hash => ({ hash, parents: [] })) } });
  for (const compare of [false, true]) {
    byClass('commit-main').events.click({});
    assert.equal(byClass('details-heading').firstChild.textContent, 'Loading commit details…');
    if (compare) all().filter(node => node.classList.contains('commit-main'))[1].events.click({ ctrlKey: true });
    send({ type: 'details', details: { hash: 'a', message: 'Subject\nBody', files: [] } });
    if (compare) assert.equal(byClass('comparison').firstChild.textContent, 'Clear comparison');
    const heading = byClass('details-heading');
    assert.equal(byClass('details-files').firstChild, heading);
    assert.equal(heading.firstChild.tag, 'h2');
    assert.deepEqual(byClass('details-content').children.map(node => node.className),
      ['detail-hash', 'text-button', 'metadata', 'details-title', 'message-body']);
    assert.equal(byClass('details-content').children[1].title, 'Browse Repository at Revision');
    assert.equal(byClass('details-title').textContent, 'Subject');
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

test('sidebar selection keeps subsequent log queries on all branches', () => {
  const { send, messages, byClass } = setup();
  send({ type: 'init' });
  send({ type: 'state', state: { refs: { local: ['topic'] }, filters: { branch: '' } } });
  messages.length = 0;
  byClass('ref-name').events.click({ detail: 1 });
  assert.ok(byClass('ref-row').classList.contains('selected'));
  assert.equal(messages.length, 0);
  byClass('search-toggle').events.click({});
  assert.equal(messages.at(-1).type, 'filter');
  assert.equal(messages.at(-1).filters.branch, '');
});

test('sidebar clicks preserve the branch chosen in the top filter bar', () => {
  const { send, all, messages, byClass } = setup();
  const refs = { local: ['main'], remote: ['origin/main'], tags: ['v1'] };
  const rows = () => all().filter(node => node.classList.contains('ref-row'));
  send({ type: 'init' });
  send({ type: 'state', state: { refs, filters: { branch: 'main' } } });
  messages.length = 0;
  for (const row of rows()) {
    row.children[0].events.click({ detail: 1 });
    assert.ok(row.classList.contains('selected'));
    assert.equal(rows().filter(r => r.classList.contains('selected')).length, 1);
  }
  assert.equal(messages.length, 0);
  assert.match(byClass('search-input').value, /branch:main/);
  byClass('search-toggle').events.click({});
  assert.equal(messages.at(-1).filters.branch, 'main');
  send({ type: 'state', state: { filters: { branch: '' } } });
  byClass('search-toggle').events.click({});
  assert.equal(messages.at(-1).filters.branch, '');
  assert.ok(rows()[2].classList.contains('selected'));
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
    assert.ok(checkout.classList.contains('ref-checkout'));
    assert.ok(checkout.firstChild.classList.contains('codicon-arrow-swap'));
    assert.equal(checkout.title, 'Checkout ' + target);
    messages.length = 0;
    name.events.click({ detail: 1 });
    name.events.click({ detail: 2 });
    name.events.dblclick();
    checkout.events.click();
    for (const callback of pending) callback();
    const expected = { type: 'action', action: 'checkout', target, kind };
    assert.deepEqual(messages.map(message => ({ ...message })), [expected, expected]);
  }
  send({ type: 'state', state: { refs: { ...refs, head: 'team/local' } } });
  const head = all().find(node => node.classList.contains('current-ref'));
  assert.ok(head);
  assert.ok(!head.children.some(node => node.classList.contains('ref-checkout')));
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

test('toolbar and live settings switch long edges without requesting history', () => {
  const { send, all, byClass, messages, window } = setup();
  const commits = Array.from({ length: 18 }, (_, i) => ({ hash: String(i), parents: i ? [] : ['17'] }));
  const graphs = () => all().filter(node => node.attributes.class === 'graph');
  const arrows = () => all().filter(node => node.attributes.class === 'graph-jump-target');
  const toggle = byClass('presentation-option');
  const eye = byClass('presentation-button');
  const menu = byClass('presentation-menu');
  let focused;
  eye.focus = () => { focused = eye; };
  toggle.focus = () => { focused = toggle; };
  eye.contains = node => all(eye).includes(node);
  menu.contains = node => all(menu).includes(node);
  assert.equal(toggle.attributes['aria-checked'], 'true');
  assert.equal(menu.hidden, true);
  eye.events.click();
  assert.equal(menu.hidden, false);
  assert.equal(focused, toggle);
  window.keydown({ key: 'Escape', preventDefault() {} });
  assert.equal(menu.hidden, true);
  assert.equal(focused, eye);
  eye.events.click();
  window.pointerdown({ target: byClass('commit-list') });
  assert.equal(menu.hidden, true);
  send({ type: 'init', collapseLongEdges: false });
  send({ type: 'state', state: { commits } });
  messages.length = 0;
  assert.equal(toggle.attributes['aria-checked'], 'false');
  assert.equal(arrows().length, 0);
  assert.equal(graphs()[0].firstChild.attributes.d, 'M 8 16 v 16');
  for (const graph of graphs().slice(1, -1)) assert.equal(graph.firstChild.attributes.d, 'M 8 0 V 32');
  assert.equal(graphs()[17].firstChild.attributes.d, 'M 8 0 V 16');
  eye.events.click();
  toggle.events.click();
  assert.equal(menu.hidden, true);
  assert.deepEqual({ ...messages.pop() }, { type: 'setCollapseLongEdges', collapseLongEdges: true });
  assert.equal(toggle.attributes['aria-checked'], 'true');
  assert.equal(arrows().length, 2);
  assert.equal(graphs()[1].firstChild.tag, 'circle');
  send({ type: 'graphConfig', collapseLongEdges: false });
  assert.equal(arrows().length, 0);
  send({ type: 'graphConfig', collapseLongEdges: true });
  assert.equal(arrows().length, 2);
  assert.equal(messages.length, 0);
});

test('clock-skewed parents above their children never leave phantom lanes in either mode', () => {
  const { send, all } = setup();
  const commits = [
    { hash: 'parent', parents: [] },
    { hash: 'child', parents: ['parent'] },
    { hash: 'next', parents: [] },
    { hash: 'last', parents: [] }
  ];
  send({ type: 'state', state: { commits } });
  for (const collapseLongEdges of [true, false]) {
    send({ type: 'graphConfig', collapseLongEdges });
    const graphs = all().filter(node => node.attributes.class === 'graph');
    const arrow = graphs[1].firstChild;
    assert.equal(arrow.attributes['data-target'], 'parent');
    assert.ok(arrow.firstChild.attributes.d.endsWith('v -5'));
    for (const graph of graphs.slice(2)) {
      assert.equal(graph.children.length, 1);
      assert.equal(graph.firstChild.tag, 'circle');
      assert.equal(graph.firstChild.attributes.cx, '8');
    }
  }
});

test('long edges release lanes immediately and reconnect with bidirectional chevrons', () => {
  const { send, all, byClass } = setup();
  byClass('commit-list').clientHeight = 1600;
  const commits = Array.from({ length: 40 }, (_, i) => ({
    hash: String(i), parents: i < 20 ? [String(i + 20)] : []
  }));
  send({ type: 'state', state: { commits } });
  const graphs = all().filter(node => node.attributes.class === 'graph');
  assert.equal(graphs.length, 40);
  for (const row of all().filter(node => node.classList.contains('commit-row'))) {
    assert.equal(row.firstChild.firstChild.tag, 'button');
    assert.equal(row.children[1].tag, 'svg');
    assert.ok(!all(row.firstChild).some(node => node.attributes.role === 'button'));
  }
  for (const [i, graph] of graphs.entries()) {
    assert.equal(graph.attributes.width, '24');
    assert.equal(graph.children.length, 2);
    const [arrow, dot] = graph.children;
    const [stub, hit, halo, glyph] = arrow.children;
    assert.equal(hit.attributes.width, '16');
    assert.equal(hit.attributes.height, '16');
    assert.equal(hit.attributes.fill, 'none');
    assert.equal(arrow.attributes.tabindex, '0');
    assert.equal(halo.attributes.d, glyph.attributes.d);
    assert.equal(arrow.attributes.color, dot.attributes.fill);
    assert.equal(arrow.attributes['data-target'], String((i + 20) % 40));
    assert.equal(dot.attributes.cx, '8');
    assert.equal(stub.attributes.class, 'edge-break');
    assert.equal(stub.attributes.stroke, dot.attributes.fill);
    assert.equal(stub.attributes.stroke, graphs[i % 20].firstChild.firstChild.attributes.stroke);
    assert.ok(stub.attributes.d.startsWith('M 8 16 l 7.5 '));
    assert.ok(glyph.attributes.d.endsWith(i < 20 ? 'l 3 3 3 -3' : 'l 3 -3 3 3'));
  }
});

test('16-row edges stay continuous and a nearby child can share a broken parent', () => {
  const { send, all } = setup();
  const commits = Array.from({ length: 18 }, (_, i) => ({
    hash: String(i), parents: i < 2 ? ['17'] : []
  }));
  send({ type: 'state', state: { commits } });
  const graphs = all().filter(node => node.attributes.class === 'graph');
  assert.equal(graphs[0].firstChild.attributes.class, 'graph-jump-target');
  assert.equal(graphs[1].firstChild.attributes.d, 'M 8 16 v 16');
  assert.equal(graphs[2].firstChild.attributes.d, 'M 8 0 V 32');
  assert.equal(graphs[17].firstChild.attributes.d, 'M 8 0 V 16');
  assert.equal(graphs[17].children[1].attributes.class, 'graph-jump-target');
  assert.equal(graphs[17].children[1].firstChild.attributes.stroke, graphs[0].firstChild.firstChild.attributes.stroke);
});

test('jump arrows load missing parents, select and scroll both ways without selecting the source', () => {
  const { send, all, byClass, messages, window } = setup();
  Object.assign(window, { innerWidth: 600, innerHeight: 400 });
  const commits = Array.from({ length: 18 }, (_, i) => ({ hash: String(i), parents: [] }));
  commits[0] = { hash: 'child', subject: 'Fix', author: 'Sam', parents: ['abcdef1234'] };
  const list = byClass('commit-list');
  let reduced = false;
  window.matchMedia = query => ({ matches: reduced && query === '(prefers-reduced-motion: reduce)' });
  const scrolls = [];
  list.scrollTo = options => scrolls.push({ ...options });
  const arrow = hash => all().find(node => node.attributes['data-target'] === hash);
  let stopped = 0;
  const click = hash => arrow(hash).events.click({ stopPropagation() { stopped++; } });
  send({ type: 'state', state: { commits, hasMore: true } });
  const tip = byClass('jump-tip');
  Object.assign(tip, { offsetWidth: 100, offsetHeight: 24 });
  const bounds = () => ({ left: 40, right: 56, top: 100 });
  arrow('abcdef1234').children[1].getBoundingClientRect = bounds;
  arrow('abcdef1234').events.pointerenter();
  assert.equal(tip.style.left, '64px');
  assert.equal(tip.style.top, '96px');
  assert.equal(byClass('jump-tip').textContent, 'Jump to abcdef12');
  click('abcdef1234');
  const { jumpId } = messages.at(-1);
  assert.equal(messages.at(-1).type, 'jump');
  assert.equal(byClass('jump-banner').hidden, false);
  assert.match(byClass('jump-label').textContent, /abcdef12… .*18 commits loaded/);
  send({ type: 'jumpProgress', jumpId, count: 918 });
  assert.match(byClass('jump-label').textContent, /918 commits loaded/);
  send({ type: 'state', state: { jumpId, jumpHash: 'abcdef1234', commits: [...commits, { hash: 'abcdef1234', parents: [] }] } });
  assert.equal(byClass('jump-banner').hidden, true);
  assert.equal(messages.at(-1).hash, 'abcdef1234');
  assert.equal(byClass('jump-flash').classList.contains('selected'), true);
  arrow('child').children[1].getBoundingClientRect = bounds;
  arrow('child').events.focus();
  assert.equal(tip.hidden, false);
  assert.equal(byClass('jump-tip').textContent, 'Jump to "Fix" by Sam');
  reduced = true;
  arrow('child').events.keydown({ key: 'Enter', preventDefault() {}, stopPropagation() { stopped++; } });
  assert.equal(stopped, 2);
  assert.deepEqual(messages.filter(m => m.type === 'select').map(m => m.hash), ['abcdef1234', 'child']);
  assert.deepEqual(scrolls, [{ top: 432, behavior: 'smooth' }, { top: 0, behavior: 'auto' }]);
});

test('parent links seek even without more pages and cancellation ignores late results', () => {
  const { send, byClass, messages } = setup();
  const commits = [{ hash: 'child', parents: [] }];
  send({ type: 'state', state: { commits, hasMore: false } });
  byClass('commit-main').events.click({});
  send({ type: 'details', details: { hash: 'child', parents: ['parent'] } });
  byClass('parent-link').events.click();
  const { jumpId } = messages.at(-1);
  assert.deepEqual({ ...messages.at(-1) }, { type: 'jump', jumpId, hash: 'parent' });
  byClass('jump-cancel').events.click();
  assert.deepEqual({ ...messages.at(-1) }, { type: 'cancelJump', jumpId });
  send({ type: 'jumpProgress', jumpId, count: 500 });
  send({ type: 'state', state: { jumpId, jumpHash: 'parent', commits: [...commits, { hash: 'parent' }] } });
  assert.equal(byClass('jump-banner').hidden, true);
  assert.deepEqual(messages.filter(m => m.type === 'select').map(m => m.hash), ['child']);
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
  const graphs = all().filter(node => node.tag === 'svg' && node.attributes.class === 'graph');
  assert.equal(graphs.length, 5);
  assert.ok(graphs.every(node => node.attributes.width === '31'));
  assert.ok(all().filter(node => node.tag === 'circle').every(node => node.attributes.r === '4' && node.attributes.cy === '16'));
  assert.equal(edges[0].attributes.d, 'M 8 16 v 16');
  assert.equal(edges[1].attributes.d, 'M 8 16 l 15 16');
  assert.ok(edges.some(edge => edge.attributes.d === 'M 23 16 l -15 16'));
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
  let intersect;
  class IntersectionObserver {
    constructor(callback) { this.callback = callback; }
    observe() { intersect = () => this.callback([{ isIntersecting: true }]); }
    unobserve() { intersect = undefined; }
    disconnect() { intersect = undefined; }
  }
  const { send, byClass, messages, all } = setup({ clearTimeout, IntersectionObserver });
  send({ type: 'state', state: { commits: [{ hash: 'a', parents: [] }] } });
  byClass('commit-main').events.click({});
  const { request } = messages.at(-1);
  const details = { hash: 'a', message: 'Current', total: 1000, more: true, offset: 0, files: Array.from({ length: 1000 }, (_, i) => ({ path: String(i) })) };
  send({ type: 'details', request, details });
  send({ type: 'details', request: request - 1, details: { ...details, message: 'Old' } });
  assert.equal(byClass('details-title').textContent, 'Current');
  const count = () => all().filter(node => node.classList.contains('file-row')).length;
  assert.equal(count(), 100);
  all().find(node => node.title === '→').events.click();
  assert.deepEqual({ ...messages.at(-1) }, { type: 'showAllFiles', request, previous: false });
  send({ type: 'detailFiles', hash: 'a', request: request - 1, files: [{ path: 'old' }] });
  assert.equal(count(), 100);
  send({ type: 'detailFiles', hash: 'a', request, files: [{ path: 'two' }], offset: 1000, total: 1001 });
  while (intersect) intersect();
  assert.equal(count(), 1);
  all().find(node => node.title === '←').events.click();
  assert.deepEqual({ ...messages.at(-1) }, { type: 'showAllFiles', request, previous: true });
});

test('a bounded graph refresh keeps the active commit outside the new page', () => {
  const { send, byClass, messages } = setup();
  send({ type: 'state', state: { commits: [{ hash: 'old', parents: [] }] } });
  byClass('commit-main').events.click({});
  send({ type: 'state', state: { commits: [{ hash: 'new', parents: [] }], selection: ['old'], reloadDetails: true } });
  assert.equal(messages.at(-1).hash, 'old');
  assert.equal(byClass('details').hidden, false);
});

test('pinned rows retain checkout targets and display tracking on both local copies', () => {
  const { send, all, messages } = setup();
  send({ type: 'state', state: { refs: { local: ['topic'], remote: ['origin/topic'],
    pinned: ['refs/heads/topic', 'refs/remotes/origin/topic'] } } });
  send({ type: 'tracking', counts: [{ ref: 'refs/heads/topic', upstream: 'origin/topic', ahead: 2, behind: 1 }] });
  const badges = all().filter(node => node.classList.contains('branch-tracking'));
  assert.deepEqual(badges.map(node => node.textContent), ['↙ 1 / ↗ 2', '↙ 1 / ↗ 2']);
  assert.match(badges[0].title, /origin\/topic/);
  const rows = all().filter(node => node.classList.contains('ref-row'));
  const local = rows.find(row => JSON.parse(row.attributes['data-vscode-context']).kind === 'local');
  assert.equal(local.title, 'Tracks origin/topic (1 behind, 2 ahead)');
  assert.equal(rows.length, 4);
  for (const row of rows.slice(0, 2)) {
    const data = JSON.parse(row.attributes['data-vscode-context']);
    assert.equal(data.isPinned, true);
    row.children[0].events.dblclick();
    assert.equal(messages.at(-1).target, data.target);
    assert.equal(messages.at(-1).kind, data.kind);
  }
  send({ type: 'pins', pinned: [] });
  assert.equal(all().filter(node => node.classList.contains('ref-row')).length, 2);
});

test('a To-only date remains visible and survives a text filter change', () => {
  const { send, all, messages } = setup();
  send({ type: 'state', state: { filters: { until: '2025-06-30' } } });
  assert.equal(all().find(node => node.classList.contains('search-input')).value, 'before:2025-06-30');
  all().find(node => node.classList.contains('search-toggle')).events.click();
  assert.equal(messages.at(-1).filters.until, '2025-06-30');
});

test('search mode cycles through pickaxe modes and cancels edits immediately', () => {
  const { byClass, messages } = setup();
  const mode = byClass('search-mode'), input = byClass('search-input');
  input.value = 'abcd';
  for (const [value, symbol] of [['literal', '-S'], ['pattern', '-G'], ['message', 'Aa']]) {
    mode.events.click();
    assert.equal(messages.at(-1).filters.mode, value);
    assert.equal(mode.textContent, symbol);
    if (value !== 'message') assert.match(mode.title, /Large repositories/);
  }
  mode.events.click();
  input.value = '';
  input.events.input();
  assert.equal(messages.at(-1).type, 'cancelSearch');
  mode.events.click();
});

test('graph highlights authors by email, dims merges and marks only applied patches', () => {
  const { send, byClass, all, messages } = setup();
  send({ type:'state', state:{ commits:[{ hash:'topic', parents:['a','b'], author:'Example', email:'ME@example.com', subject:'Merge' }] } });
  send({ type:'repositoryInfo', email:'me@example.com' });
  send({ type:'cherry', enabled:true, hashes:['topic'] });
  assert.ok(byClass('own-commit'));
  assert.ok(byClass('merge-commit'));
  assert.match(byClass('cherry-picked').title, /HEAD/);
  byClass('presentation-button').focus = () => {};
  all().filter(node => node.classList.contains('presentation-option'))[2].events.click();
  assert.deepEqual({...messages.at(-1)}, { type:'setGraphOption', key:'dimMergeCommits', value:false });
  send({ type:'graphConfig', collapseLongEdges:true, highlightOwnCommits:false, dimMergeCommits:false });
  send({ type:'cherry', enabled:false, hashes:[] });
  assert.ok(!byClass('own-commit') && !byClass('merge-commit') && !byClass('cherry-picked'));
});

test('incremental graph layout matches full layout across the long-edge boundary', () => {
  const { send, all } = setup();
  const commits = Array.from({ length: 36 }, (_, i) => ({
    hash: String(i), parents: i === 0 || i === 4 ? ['21', '33'] : [String(i + 1)]
  }));
  function graphs() {
    const attributes = node => [node.attributes, node.children.map(attributes)];
    return all().filter(node => node.attributes.class === 'graph').map(attributes);
  }
  send({ type: 'state', state: { commits: commits.slice(0, 20) } });
  send({ type: 'state', state: { appendFrom: 20, commits: commits.slice(20, 23) } });
  send({ type: 'state', state: { appendFrom: 23, commits: commits.slice(23) } });
  const incremental = graphs();
  send({ type: 'state', state: { commits } });
  assert.deepEqual(incremental, graphs());
});

test('sliding the graph keeps merge lanes and reconnect arrows across the page boundary', () => {
  const { send, all, byClass } = setup();
  const list = byClass('commit-list');
  list.clientHeight = 1600;
  const rows = Array.from({length: 40}, (_,i) => ({
    hash:String(i), parents:i === 8 ? ['9','36'] : [String(i+1)]
  }));
  function graphs() {
    const attributes = node => [node.attributes, node.children.map(attributes)];
    return all().filter(node => node.attributes.class === 'graph').map(attributes);
  }
  send({type:'state', state:{commits:rows.slice()}});
  const expected = graphs();
  send({type:'state', state:{commits:rows.slice(0,32)}});
  list.scrollTop = 256;
  send({type:'state', state:{commits:rows.slice(32),appendFrom:32,slide:true,windowOffset:8}});
  assert.equal(list.scrollTop,0);
  assert.deepEqual(graphs(), expected.slice(8));
  send({type:'state',state:{commits:rows.slice(0,8),appendFrom:32,slide:true,windowOffset:0}});
  assert.equal(list.scrollTop,256);
  assert.equal(graphs().length,32);
});

test('unified graph dispatches a commit to the root owning its row', () => {
  const { send, byClass, messages } = setup();
  send({ type: 'init', columns: ['graph', 'repo', 'subject'] });
  send({ type: 'repositories', names: ['alpha', 'beta'], selected: -1 });
  send({ type: 'state', state: { refs: { roots: [{ name: 'beta', refs: ['refs/heads/main'] }] },
    commits: [{ hash: '1:abc', repo: 1, subject: 'Demo', parents: [] }] } });
  assert.equal(byClass('repo-badge').textContent, 'beta');
  byClass('commit-main').events.click({});
  assert.deepEqual({ ...messages.at(-1) }, { type: 'select', hash: '1:abc', request: 1 });
});

test('only details link issue tokens and clicks leave graph selection alone', () => {
  const { send, byClass, messages, all } = setup();
  const subject = 'Fix #123';
  send({ type: 'state', state: { commits: [{ hash: 'a', subject, parents: [] }] } });
  assert.equal(byClass('subject').textContent, subject);
  assert.equal(byClass('issue-link'), undefined);
  byClass('commit-main').events.click({});
  const issue = { text: '#123', url: 'https://github.com/team/repo/issues/123' };
  const team = { text: 'TEAM-42', url: 'https://tracker.test/42' };
  const literal = '<script>alert(1)</script> & "quotes"\n';
  send({ type: 'details', request: messages.at(-1).request, details: { hash: 'a',
    subjectParts: [{ text: 'Fix ' }, issue], bodyParts: [{ text: literal }, team, { text: 'bad', url: 'javascript:alert(1)' }] } });
  assert.equal(byClass('message-body').firstChild.tag, '#text');
  assert.equal(byClass('message-body').firstChild.textContent, literal);
  assert.equal(all(byClass('commit-main')).some(node => node.tag === 'a'), false);
  assert.equal(all().filter(node => node.tag === 'a' && node.className === 'issue-link').length, 2);
  for (const [section, part] of [['details-title', issue], ['message-body', team]]) {
    const link = byClass(section).children[1];
    assert.equal(link.href, part.url);
    assert.equal(link.textContent, part.text);
    const count = messages.length;
    let prevented = false, stopped = false;
    link.events.click({ preventDefault() { prevented = true; }, stopPropagation() { stopped = true; } });
    assert.ok(prevented && stopped);
    assert.equal(messages.length, count + 1);
    assert.deepEqual({ ...messages.at(-1) }, { type: 'openIssue', url: part.url });
  }
});

test('custom columns, local avatars and timeline update without reloading history', () => {
  const { send, byClass, messages } = setup();
  send({ type: 'state', state: { commits: [{ hash: '0123456789', author: 'Ada Lovelace', subject: 'Demo', parents: [] },
    { hash: 'b', author: 'Grace Hopper', parents: [] }] } });
  send({ type: 'graphConfig', collapseLongEdges: true, columns: ['hash', 'author', 'subject'], showAvatars: true, showTimeline: true });
  assert.deepEqual(byClass('commit-main').children.map(cell => cell.className), ['commit-hash', 'commit-author', 'commit-summary']);
  assert.equal(byClass('commit-hash').textContent, '01234567');
  assert.equal(byClass('author-avatar').textContent, 'AL');
  assert.equal(byClass('timeline').hidden, false);
  const slider = byClass('date-scrubber');
  slider.value = '1';
  slider.events.input();
  assert.equal(byClass('commit-list').scrollTop, 32);
  byClass('column-option').children[2].events.click();
  assert.equal(messages.at(-1).type, 'setColumns');
  assert.deepEqual([...messages.at(-1).columns], ['author', 'hash', 'subject']);
});

test('keyboard navigation previews the row and file batches preserve the current message', () => {
  const { send, byClass, messages, document } = setup();
  send({ type: 'state', state: { commits: ['a', 'b'].map(hash => ({ hash, subject: 'Subject ' + hash, parents: [] })) } });
  byClass('commit-main').events.click({});
  assert.equal(byClass('details-title').textContent, 'Subject a');
  document.activeElement = byClass('commit-main');
  byClass('commit-list').events.keydown({ key: 'ArrowDown', preventDefault() {} });
  const { request } = messages.at(-1);
  assert.deepEqual({ ...messages.at(-1) }, { type: 'select', hash: 'b', request, keyboard: true });
  assert.equal(byClass('details-title').textContent, 'Subject b');
  send({ type: 'details', request, details: { hash: 'b', message: 'Subject b\nBody' } });
  const body = byClass('message-body');
  assert.equal(body.textContent, 'Body');
  send({ type: 'detailFiles', request: request - 1, hash: 'b', files: [{ path: 'stale' }], total: 1 });
  assert.equal(byClass('file-row'), undefined);
  send({ type: 'detailFiles', request, hash: 'b', files: [{ path: 'current' }], total: 1 });
  assert.equal(byClass('file-path').textContent, 'current');
  assert.equal(byClass('message-body'), body);
});

test('bisect banner targets HEAD and shows skipped suspects', () => {
  const {send, byClass, messages, all} = setup();
  send({type:'state', state:{bisectActive:true, bisectBanner:{head:'abc', label:'2 steps', tested:[{status:'skip',hash:'def'}]},
    commits:[{hash:'abc', parents:['def'], suspect:true}, {hash:'def', parents:[], bisect:'skip'}]}});
  assert.equal(byClass('bisect-head').textContent, 'BISECT HEAD');
  assert.equal(byClass('bisect-skip').textContent, 'SKIP');
  assert.ok(all().some(node => node.attributes.stroke === 'var(--lane-yellow)'));
  byClass('history-bar').children.find(node => node.textContent === 'Run Command').events.click();
  assert.deepEqual({...messages.at(-1)}, {type:'bisect', action:'run'});
  send({type:'state', state:{commits:[]}});
  assert.equal(byClass('history-bar').hidden, true);
});

test('statistics chart filters the selected branch, path and inclusive calendar month', () => {
  const {send, byClass, messages} = setup();
  send({type:'statistics', branch:'refs/heads/topic', path:'src', stats:{authors:[['Ann',2]],
    months:[{month:'2024-02', commits:2, added:4, deleted:1, authors:[['Ann',2]]}]}});
  const column = byClass('stats-chart').firstChild;
  assert.equal(column.firstChild.children.length, 3);
  assert.match(column.title, /Ann/);
  column.events.click();
  const {type, filters} = messages.at(-1);
  assert.equal(type, 'filter');
  assert.deepEqual([filters.branch, filters.path, filters.date, filters.until], ['refs/heads/topic','src','2024-02-01','2024-02-29']);
});

test('unified graph compares scoped commits and rejects a different root', () => {
  const { send, all, messages, byClass } = setup();
  send({ type: 'init', columns: ['graph', 'repo', 'subject'] });
  send({ type: 'repositories', names: ['alpha', 'beta'], selected: -1 });
  send({ type: 'rootStatus', repo: 0, status: 'ready', branches: ['refs/heads/main'] });
  assert.equal(byClass('root-status').title, 'ready');
  send({ type: 'state', state: { refs: { roots: [] }, commits: ['0:a', '1:b', '0:c'].map(hash =>
    ({ hash, repo: Number(hash[0]), subject: hash, parents: [] })) } });
  const click = i => all().filter(node => node.classList.contains('commit-main'))[i].events.click({ ctrlKey: true });
  click(0);
  click(1);
  assert.match(byClass('error').textContent, /same repository/);
  assert.equal(messages.some(message => message.type === 'compareRoots'), false);
  click(2);
  assert.deepEqual({ ...messages.at(-1) }, { type: 'compareRoots', hash: '0:c', base: '0:a' });
});

test('multi-repository typing cancels immediately and sends the latest scoped filters', () => {
  let pending;
  const { send, byClass, messages } = setup({ setTimeout(fn) { pending = fn; return 1; }, clearTimeout() { pending = undefined; } });
  send({ type: 'init' });
  send({ type: 'repositories', names: ['alpha', 'beta'], selected: -1 });
  const text = byClass('search-input');
  const scope = byClass('root-scope');
  scope.children[2].value = 'refs/heads/main';
  scope.children[3].value = 'src';
  text.value = 'early';
  text.events.input();
  text.value = 'latest author:Alice';
  text.events.input();
  assert.equal(messages.at(-1).type, 'cancelSearch');
  pending();
  const result = messages.at(-1);
  assert.equal(result.type, 'rootFilters');
  assert.equal(result.text, 'latest');
  assert.equal(result.author, 'Alice');
  assert.deepEqual({ ...result.roots[0] }, { enabled: true, branch: 'refs/heads/main', path: 'src' });
});

test('folded pages use the raw cursor count and expand in place', () => {
  const { send, messages, all } = setup();
  const commits = Array.from({ length: 7 }, (_, i) => ({ hash: String(i), parents: [String(i + 1)], subject: String(i) }));
  const filters = { collapse: true };
  const rows = () => all().filter(node => node.className === 'commit-main');
  send({ type: 'state', state: { commits: commits.slice(0, 5), filters, hasMore: true } });
  assert.equal(rows().length, 2);
  all().find(node => node.title === 'Load older commits').events.click({});
  assert.equal(messages.at(-1).loaded, 5);
  send({ type: 'state', state: { commits: commits.slice(5), filters, appendFrom: 5 } });
  assert.equal(rows().length, 2);
  rows()[1].events.click({});
  assert.equal(rows().length, 7);
});

for (const mode of ['Branch', 'Author', 'Repository', 'File', 'Folder', 'Commit Type'])
test(mode + ' timeline filters, details and date brushing stay in sync', () => {
  const { send, byClass, messages, all } = setup();
  const input = byClass('search-input');
  input.value = 'fix author:"Ada Test" branch:main is:no-merges';
  input.events.keydown({ key: 'Enter' });
  const filters = messages.at(-1).filters;
  assert.equal(filters.user, 'Ada Test');
  assert.equal(filters.noMerges, true);
  assert.match(byClass('search-input').value, /branch:main/);
  send({ type: 'state', state: { filters, commits: [] } });
  all().find(node => node.textContent === 'Timeline').events.click();
  byClass('activity-chart').clientWidth = 750;
  const group = all().find(node => node.attributes['aria-label'] === 'Group by');
  group.value = mode;
  group.events.change();
  const id = messages.at(-1).id;
  assert.equal(messages.at(-1).group, mode === 'Commit Type' ? 'commitType' : mode.toLowerCase());
  const lanes = mode === 'Folder' ? [['src/', [0]]] : mode === 'File' ? [['src/a', [0]]] : undefined;
  send({ type: 'activity', id, lanes, commitTypes: ['fix'], points: [{ hash: 'abc', commitType: 'fix', date: '2024-02-05T12:00:00Z', author: 'Ada Test', branch: 'main', tags: ['v1'] }] });
  const svg = byClass('activity-chart').firstChild;
  assert.ok(all(svg).some(node => node.textContent === 'v1'));
  all(svg).find(node => node.tag === 'circle').events.click();
  assert.equal(messages.at(-1).hash, 'abc');
  assert.equal(messages.at(-1).type, 'select');
  byClass('activity-chart').getBoundingClientRect = svg.getBoundingClientRect = () => ({ left: 0 });
  svg.setPointerCapture = () => {};
  const event = { button: 0, target: svg, clientX: 170 };
  svg.events.pointerdown(event);
  svg.events.pointerup(event);
  assert.match(input.value, /after:2024-02-01 before:2024-02-29/);
  assert.equal(messages.at(-1).filters.user, 'Ada Test');
  assert.equal(messages.at(-1).filters.noMerges, true);
  send({ type: 'activity', id, points: [] });
  assert.equal(byClass('activity-chart').children.length, 0);
});

test('Find focuses the unified search and the trailing funnel toggles structured filters', () => {
  const { byClass, window } = setup({ setTimeout: () => 1, clearTimeout() {} });
  const toggle = byClass('query-funnel');
  const menu = byClass('query-menu');
  const main = byClass('search-input');
  assert.equal(byClass('search-control').children.at(-1), byClass('query-help'));
  assert.match(toggle.children[0].className, /codicon-filter/);
  const row = byClass('toolbar-row');
  assert.equal(byClass('graph-toolbar').children[0], row);
  assert.equal(byClass('graph-toolbar').children[1], byClass('search-control'));
  assert.equal(byClass('filters').children.at(-1), byClass('view-switcher'));
  const controls = row.children;
  assert.equal(controls[controls.indexOf(toggle) - 1].title, 'History statistics');
  for (const modifier of ['metaKey', 'ctrlKey']) {
    let focused = false;
    main.focus = () => { focused = true; };
    window.keydown({ key: 'f', [modifier]: true, preventDefault() {} });
    assert.equal(focused, true);
  }
  main.value = 'branch:main';
  main.events.input();
  assert.equal(toggle.attributes['data-active'], 'true');
  toggle.events.click();
  assert.equal(menu.hidden, false);
  assert.equal(byClass('filter-input'), undefined);
  menu.children.find(node => node.textContent === 'No Merges').events.click();
  assert.match(main.value, /is:no-merges/);
  toggle.events.click();
  assert.equal(menu.hidden, true);
  main.value = 'plain';
  main.events.input();
  assert.equal(toggle.attributes['data-active'], 'false');
  assert.equal(toggle.attributes['aria-expanded'], 'false');
});

test('unified search suggests aliases and appends syntax examples from the details panel', () => {
  const { byClass, all } = setup({ setTimeout: () => 1, clearTimeout() {} });
  const query = byClass('search-input');
  let focused = false;
  query.focus = () => { focused = true; };
  query.setSelectionRange = (start, end) => assert.equal(start, end);
  query.value = 'us';
  query.events.input();
  assert.equal(byClass('query-suggestions').firstChild.textContent, 'user:');
  query.value = 'fix';
  query.events.input();
  const help = byClass('query-help');
  help.events.click();
  assert.equal(byClass('details').firstChild, byClass('query-reference'));
  all().find(node => node.textContent === 'author:"Ada Test"').events.click();
  assert.equal(query.value, 'fix author:"Ada Test"');
  assert.equal(byClass('search-input').value, query.value);
  assert.equal(focused, true);
  help.focus = () => {};
  all().find(node => node.title === 'Close search help').events.click();
  assert.equal(byClass('details').hidden, true);
  assert.equal(help.attributes['aria-expanded'], 'false');
});

test('file timeline ignores superseded requests and applies labels to the unified search', () => {
  const { send, byClass, messages, all } = setup();
  all().find(node => node.textContent === 'Timeline').events.click();
  const group = all().find(node => node.attributes['aria-label'] === 'Group by');
  const chart = byClass('activity-chart');
  chart.clientWidth = 750;
  const points = [{ hash: 'abc', date: '2024-02-05T12:00:00Z', author: 'Ada', branch: 'main' }];
  const select = value => {
    group.value = value;
    group.events.change();
    return messages.at(-1).id;
  };
  const stale = select('File');
  assert.equal(messages.at(-1).group, 'file');
  const id = select('Repository');
  send({ type: 'activity', id: stale, points, lanes: [['old', [0]]] });
  assert.equal(chart.children.length, 0);
  send({ type: 'activity', id, points });
  select('Author');
  assert.ok(all(chart).some(node => node.textContent === 'Ada'));
  select('Branch');
  assert.ok(all(chart).some(node => node.textContent === 'main'));
  const path = 'long/directory/file name.ts';
  send({ type: 'activity', id: select('File'), points, lanes: [[path, [0]]], fileLimit: 20 });
  all(chart).find(node => node.tag === 'circle').events.click();
  assert.equal(messages.at(-1).hash, 'abc');
  all(chart).find(node => node.tag === 'text' && node.textContent.endsWith('file name.ts')).events.click();
  assert.equal(messages.at(-1).filters.path, path);
});

test('folder label drills into the unified search', () => {
  const { send, byClass, messages, all } = setup();
  all().find(node => node.textContent === 'Timeline').events.click();
  const group = all().find(node => node.attributes['aria-label'] === 'Group by');
  group.value = 'Folder';
  group.events.change();
  const chart = byClass('activity-chart');
  chart.clientWidth = 750;
  send({ type: 'activity', id: messages.at(-1).id, points: [{ hash: 'abc', date: '2024-02-05' }], lanes: [['src/search/', [0]]] });
  all(chart).find(node => node.textContent === 'src/search/').events.click();
  assert.equal(messages.at(-1).filters.path, 'src/search');
});

test('wide history shares a DPR-scaled canvas and keeps only viewport plus overscan', () => {
  const view = wideGraph(10000);
  view.scroll(5000);
  const { rows, canvases, width, arcs } = view.stats();
  assert.equal(rows, 30);
  assert.equal(canvases, 1);
  assert.equal(width, 280);
  assert.ok(arcs >= rows);
});

test('tracking requests only active, pinned and intersecting local branches once per generation', () => {
  let intersect;
  const { send, messages, all } = setup({ setTimeout, clearTimeout, IntersectionObserver: class {
    constructor(callback) { intersect = callback; }
    disconnect() {}
    observe() {}
  } });
  const local = Array.from({ length: 10000 }, (_, i) => 'branch' + i);
  send({ type: 'init', refs: { local, tracked: local, head: local[0], pinned: ['refs/heads/branch9999'], trackingGeneration: 1 } });
  const target = all().find(node => node.dataset.track === 'refs/heads/branch3');
  intersect([{ target, isIntersecting: true }]);
  intersect([{ target, isIntersecting: true }]);
  assert.deepEqual(messages.filter(m => m.type === 'trackVisible').map(m => [...m.names]),
    [['refs/heads/branch3']]);
});

test('graph mode changes immediately and a range renders its combined patch', () => {
  const { send, byClass, messages, all } = setup();
  const mode = byClass('graph-mode');
  for (const value of ['first', 'simple', 'all']) {
    mode.value = value;
    mode.events.change();
    const { filters } = messages.at(-1);
    assert.equal(filters.firstParent, value === 'first');
    assert.equal(filters.simplified, value === 'simple');
  }
  send({ type: 'state', state: { commits: ['a','b','c'].map(hash => ({hash, parents: []})) } });
  const click = (i, event) => all().filter(node => node.classList.contains('commit-main'))[i].events.click(event);
  click(0, {});
  click(2, { shiftKey: true });
  const { selection, request } = messages.at(-1);
  assert.deepEqual([...selection], ['a','b','c']);
  send({ type: 'details', request, details: { hash: 'c', range: 'c^..a', patch: '+new', files: [{path:'f',status:'M'}], overlaps:['f'] } });
  assert.equal(byClass('range-patch').textContent, '+new');
  assert.match(byClass('range-warning').textContent, /f$/);
});

test('graph keys target the focused commit and ignore typing and repeats', () => {
  const { send, byClass, messages, document } = setup();
  send({ type: 'state', state: { commits: ['a', 'b'].map(hash => ({ hash, subject: hash, parents: [] })) } });
  const press = (key, repeat = false) => byClass('commit-list').events.keydown({ key, repeat, preventDefault() {} });
  document.activeElement = byClass('commit-main');
  for (const [key, action] of [['c', 'cherryPick'], ['b', 'createBranch'], ['f', 'fixup'], ['r', 'interactiveRebase']]) {
    press(key);
    assert.deepEqual({ ...messages.at(-1) }, { type: 'action', action, target: 'a' });
  }
  press('u');
  assert.equal(messages.at(-1).type, 'undoLastAction');
  const count = messages.length;
  press('f', true);
  document.activeElement = { classList: { contains: () => false } };
  press('r');
  assert.equal(messages.length, count);
  document.activeElement = byClass('commit-main');
  press('j');
  assert.equal(messages.at(-1).hash, 'b');
});

test('submodule preview keeps the file button and opens the selected range', () => {
  const { send, byClass, messages } = setup();
  send({ type: 'state', state: { commits: [{ hash: 'a', subject: 'pin', parents: [] }] } });
  byClass('commit-main').events.click({});
  const { request } = messages.at(-1);
  send({ type: 'details', request, details: { hash: 'a', offset: 0, files: [
    { path: 'module', status: 'M', submodule: { old: 'before', next: 'after' } }
  ] } });
  const button = byClass('file-row');
  assert.equal(byClass('submodule-hashes').textContent, 'before → after');
  send({ type: 'submodulePreview', request, hash: 'a', offset: 0, path: 'module', log: 'after subject' });
  assert.equal(byClass('submodule-log').textContent, 'after subject');
  assert.equal(byClass('file-row'), button);
  button.events.click({});
  assert.equal(messages.at(-1).path, 'module');
  assert.equal(messages.at(-1).type, 'diff');
});

test('large ref trees bound mounted rows across folders and tags', () => {
  const { send, all, byClass } = setup();
  const local = Array.from({length: 50001}, (_, i) => 'topic/b' + i);
  send({ type: 'state', state: { commits: [], refs: { local, tags: ['release'] } } });
  const rows = () => all().filter(node => node.classList.contains('ref-row'));
  assert.ok(rows().length > 0 && rows().length < 25);
  const sidebar = byClass('sidebar');
  sidebar.scrollTop = 24 * 49990;
  sidebar.events.scroll();
  assert.ok(rows().length < 25);
  assert.ok(rows().some(row => row.attributes['data-vscode-context'].includes('topic/b50000')));
  sidebar.scrollTop = 0;
  sidebar.events.scroll();
  all().find(node => node.title === 'topic').events.click();
  assert.equal(rows().length, 1);
  assert.match(rows()[0].attributes['data-vscode-context'], /release/);
});

test('commit details cap a complete oversized payload at 500 rows', () => {
  const {send, byClass, messages, all} = setup();
  send({type:'state', state:{commits:[{hash:'a', parents:[]}]}});
  byClass('commit-main').events.click({});
  const {request} = messages.at(-1);
  const files = Array.from({length:10001}, (_, i) => ({path:String(i)}));
  send({type:'details', request, details:{hash:'a', files}});
  assert.equal(all().filter(node => node.classList.contains('file-row')).length, 500);
  assert.equal(byClass('load-remaining').textContent, 'Show remaining 9501 files');
});

test('commit details limit the initial list and request the exact remainder', () => {
  let next;
  class IntersectionObserver {
    constructor(callback) { this.callback = callback; }
    observe() { next = () => this.callback([{ isIntersecting: true }]); }
    unobserve() { next = undefined; }
    disconnect() { next = undefined; }
  }
  const {send, byClass, messages, all} = setup({IntersectionObserver, clearTimeout});
  send({type:'state', state:{commits:[{hash:'a', parents:[]}]}});
  byClass('commit-main').events.click({});
  const {request} = messages.at(-1);
  const files = Array.from({length:500}, (_, i) => ({path:String(i)}));
  send({type:'details', request, details:{hash:'a', files, more:true, fileCount:701}});
  assert.equal(all().filter(node => node.classList.contains('file-row')).length, 500);
  assert.equal(byClass('load-remaining').textContent, 'Show remaining 201 files');
  byClass('load-remaining').events.click();
  assert.deepEqual({...messages.at(-1)}, {type:'showAllFiles', request, previous:false});
  send({type:'detailFiles', hash:'a', request, expanded:true, fileCount:701,
    files:Array.from({length:701}, (_, i) => ({path:String(i)}))});
  while (next) next();
  assert.equal(all().filter(node => node.classList.contains('file-row')).length, 701);
  assert.ok(!byClass('load-remaining'));
});

test('first click survives HEAD preview replacement and loads even outside the first page', () => {
  const { send, messages, byClass } = setup();
  const panel = byClass('details');
  const commits = [{ hash: 'new', parents: [] }];
  send({ type: 'preview', commits: [{ hash: 'old', parents: [], subject: 'Original' }] });
  byClass('commit-main').events.click({});
  assert.equal(panel.hidden, false);
  assert.match(byClass('files-heading').textContent, /Loading/);
  const request = messages.find(m => m.type === 'select').request;
  send({ type: 'details', request, details: { hash: 'old', message: 'Original', files: [] } });
  assert.doesNotMatch(byClass('files-heading').textContent, /Loading/);
  send({ type: 'preview', commits });
  assert.equal(panel.hidden, false);
  send({ type: 'state', state: { commits, selection: [], reloadDetails: false,
    detailRefs: { hash: 'old', names: ['main'] } } });
  assert.equal(panel.hidden, false);
  assert.equal(byClass('detail-hash').textContent, 'old');
  assert.deepEqual(messages.filter(m => m.type === 'select').map(m => m.hash), ['old']);
  assert.ok(!messages.some(m => m.type === 'cancelDetails'));
  assert.doesNotMatch(byClass('files-heading').textContent, /Loading/);
  assert.equal(byClass('meta-value').textContent, 'main');
  byClass('commit-main').events.click({});
  assert.equal(panel.hidden, false);
  assert.equal(byClass('detail-hash').textContent, 'new');
});

test('closing a preview selection before hydration leaves the pane closed', () => {
  const { send, messages, byClass } = setup();
  const commits = [{ hash: 'old', parents: [] }];
  send({ type: 'preview', commits });
  byClass('commit-main').events.click({});
  byClass('details-close').events.click({});
  send({ type: 'state', state: { commits, reloadDetails: true } });
  assert.equal(byClass('details').hidden, true);
  assert.deepEqual(messages.filter(m => ['select', 'cancelDetails'].includes(m.type)).map(m => m.type),
    ['select', 'cancelDetails']);
});

test('manual refresh button follows the live interval', () => {
  const { send, all, messages } = setup();
  const button = all().find(node => node.title === 'Refresh');
  assert.equal(button.hidden, true);
  send({ type: 'autoRefresh', autoRefreshInterval: 0 });
  assert.equal(button.hidden, false);
  button.events.click();
  assert.equal(messages.at(-1).type, 'refresh');
  send({ type: 'autoRefresh', autoRefreshInterval: 5 });
  assert.equal(button.hidden, true);
});

test('synchronized sidebar branches keep tracking details in the tooltip and upstream in the menu', () => {
  for (const cached of [false, true]) {
    const { send, byClass } = setup();
    send({ type: 'state', state: { refs: { local: ['main'], tracked: ['main'], remote: [], tags: [] } } });
    const row = byClass('ref-row');
    const open = () => row.events.contextmenu({ preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 });
    if (!cached) open();
    send({ type: 'tracking', counts: [{ ref: 'refs/heads/main', upstream: 'origin/main', ahead: 0, behind: 0, gone: false }] });
    if (cached) open();
    assert.equal(byClass('branch-tracking'), undefined);
    assert.equal(row.title, 'Tracks origin/main (0 behind, 0 ahead)');
    assert.equal(byClass('branch-menu').firstChild.textContent, 'origin/main');
  }
});

test('sidebar tracking preserves exact tooltips and limits upstream menus to tracked locals', () => {
  for (const gone of [false, true]) {
    const { send, all, byClass, messages } = setup();
    send({ type: 'state', state: { refs: { local: ['topic', 'other'], tracked: ['topic'],
      remote: ['origin/topic'], tags: ['v1'] } } });
    const rows = all().filter(node => node.classList.contains('ref-row'));
    const event = { preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 };
    const topic = rows.find(row => JSON.parse(row.attributes['data-vscode-context']).target === 'topic');
    for (const row of rows.filter(row => row !== topic)) {
      row.events.contextmenu(event);
      const other = byClass('branch-menu');
      assert.equal(other.firstChild.textContent, 'Checkout...');
      other.remove = () => other.className = '';
    }
    topic.events.contextmenu(event);
    send({ type: 'tracking', counts: [{ ref: 'refs/heads/topic', upstream: 'origin/topic', ahead: 101, behind: 0, gone }] });
    const label = gone ? '[gone]' : '↙ 0 / ↗ 99+';
    assert.equal(byClass('branch-tracking').textContent, label);
    assert.equal(topic.title, gone ? 'origin/topic [gone]' : 'Tracks origin/topic (0 behind, 101 ahead)');
    const menu = byClass('branch-menu');
    assert.equal(menu.firstChild.textContent, 'origin/topic ' + label);
    assert.equal(menu.children[1].tag, 'hr');
    assert.equal(menu.children[2].textContent, 'Checkout...');
    menu.remove = () => {};
    menu.children[2].click();
    assert.deepEqual({ ...messages.at(-1) }, { type: 'sidebarCommand', action: 'checkout', target: 'topic', kind: 'local', repoPath: undefined });
  }
});
