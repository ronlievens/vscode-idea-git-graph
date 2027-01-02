const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const vm = require('node:vm');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { execFileSync } = require('node:child_process');
const { openFileHistory } = require('../out/src/fileHistory');
const { GitService } = require('../out/src/gitService');

const commits = [
  { hash: 'aaaaaaaa', parents: ['cccccccc'], subject: 'First', author: 'A', date: '2024-01-01' },
  { hash: 'bbbbbbbb', parents: [], subject: 'Second', author: 'B', date: '2024-01-02' },
];
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
};

function setup(fileHistoryDiff = async hash => `patch ${hash}`, fileHistory) {
  const messages = [], errors = [];
  let receive, dispose;
  const panel = {
    webview: { html: '', cspSource: 'test', postMessage: message => { messages.push(message); }, onDidReceiveMessage: callback => { receive = callback; return { dispose() {} }; } },
    onDidDispose: callback => { dispose = callback; },
  };
  const vscode = {
    l10n: { t: value => value },
    workspace: { isTrusted: true }, ViewColumn: { Active: 1 },
    window: { createWebviewPanel: () => panel, showErrorMessage: async message => { errors.push(message); } },
  };
  const git = { fileHistory: fileHistory ?? (async () => ({ commits: commits.map(c => ({ ...c, path: "src/file.txt" })), truncated: false })), fileHistoryDiff };
  const original = Module._load;
  try {
    Module._load = function (id, ...args) { return id === 'vscode' ? vscode : original.call(this, id, ...args); };
    openFileHistory(git, 'src/file.txt', 'main');
  } finally { Module._load = original; }
  return { panel, receive: message => receive(message), dispose: () => dispose(), messages, errors };
}

function frontend(html) {
  class Node {
    constructor() {
      this.style = {}; this.children = []; this.events = {}; this.textContent = ''; this.disabled = false;
      const classes = new Set();
      this.classList = { add: name => classes.add(name), remove: name => classes.delete(name), contains: name => classes.has(name) };
    }
    appendChild(node) { node.parent = this; this.children.push(node); }
    after(fragment) { this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, ...fragment.children); }
    remove() { this.parent.children.splice(this.parent.children.indexOf(this), 1); }
    matches() { return false; }
    replaceChildren(...nodes) { this.children = nodes; }
    get firstElementChild() { return this.children[0]; }
    addEventListener(name, callback) { this.events[name] = callback; }
  }
  const elements = Object.fromEntries(['history', 'retry', 'sentinel', 'commits', 'warning', 'status', 'detail', 'diff'].map(id => [id, new Node()]));
  elements.commits.parentElement = new Node();
  elements.history.clientHeight = 800;
  elements.commits.appendChild({ offsetHeight: 20 });
  class IntersectionObserver {
    constructor(callback) { this.callback = callback; }
    observe(element) { element.intersect = (isIntersecting = true) => this.callback([{ target: element, isIntersecting, boundingClientRect: { height: 2100 } }]); }
    disconnect() {}
  }
  const document = {
    createDocumentFragment: () => new Node(), getElementById: id => elements[id], createElement: () => new Node(),
    querySelectorAll: () => elements.commits.children.filter(row => row.classList.contains('selected')),
  };
  const window = { addEventListener: (name, callback) => { window[name] = callback; } };
  const messages = [];
  const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)[1];
  vm.runInNewContext(script, { document, window, IntersectionObserver, acquireVsCodeApi: () => ({ postMessage: message => messages.push(message) }) });
  return { elements, messages, send: data => window.message({ data }) };
}

test('frontend selects the first commit automatically and handles an empty history', () => {
  const { panel } = setup();
  const { elements, messages, send } = frontend(panel.webview.html);
  assert.equal(messages[0].type, 'ready');
  send({ type: 'commits', commits });
  assert.equal(messages.at(-1).type, 'select');
  assert.equal(messages.at(-1).hash, commits[0].hash);
  assert.equal(elements.commits.children[0].classList.contains('selected'), true);
  assert.equal(elements.commits.children[1].classList.contains('selected'), false);

  const empty = frontend(panel.webview.html);
  empty.send({ type: 'commits', commits: [] });
  assert.equal(empty.messages.length, 1);
  assert.equal(empty.elements.status.textContent, 'No history found');
});

test('viewport pagination resizes, deduplicates and preserves selection and scroll', () => {
  const { elements, messages, send } = frontend(setup().panel.webview.html);
  assert.equal(messages[0].pageSize, 100);
  send({ type: 'commits', commits, hasMore: true });
  const [first, second] = elements.commits.children;
  first.offsetHeight = 25;
  second.events.click();
  elements.history.clientHeight = 600;
  elements.history.scrollTop = 320;
  elements.history.scrollHeight = 950;
  elements.sentinel.intersect();
  assert.match(elements.status.textContent, /Loading older/);
  elements.history.events.keydown({ key: 'End' });
  assert.equal(messages.filter(m => m.type === 'more').length, 1);
  assert.equal(messages.at(-1).pageSize, 60);
  send({ type: 'commits', append: true, commits: [commits[1], { ...commits[1], hash: 'third' }], hasMore: true });
  assert.equal(elements.commits.children.length, 3);
  assert.equal(second.classList.contains('selected'), true);
  assert.equal(elements.history.scrollTop, 320);
  elements.history.clientHeight = 4000;
  elements.history.events.keydown({ key: 'End' });
  assert.equal(messages.at(-1).pageSize, 250);
  assert.equal(messages.filter(m => m.type === 'more').length, 2);
  send({ type: 'pageError', message: 'offline' });
  assert.equal(elements.retry.hidden, false);
  elements.retry.events.click({ preventDefault() {} });
  assert.equal(messages.filter(m => m.type === 'more').length, 3);
  send({ type: 'commits', append: true, commits: [], hasMore: false });
  assert.equal(elements.retry.hidden, true);
  assert.equal(elements.status.textContent, '');
});

test('refresh and disposal cancel pending pages without posting stale rows', async () => {
  const pending = deferred(), signals = [];
  const history = setup(undefined, async (path, revision, range, signal, limit) => {
    if (path === 'src/file.txt') return { commits, hasMore: true, next: { path: 'old', hash: 'older' } };
    assert.deepEqual([path, revision, limit], ['old', 'older', 72]);
    signals.push(signal);
    return pending.promise;
  });
  const requests = [];
  for (let i = 0; i < 2; i++) {
    await history.receive({ type: 'ready' });
    requests.push(history.receive({ type: 'more', pageSize: 72 }));
  }
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);
  history.dispose();
  assert.equal(signals[1].aborted, true);
  pending.resolve({ commits, hasMore: false });
  await Promise.all(requests);
  assert.equal(history.messages.length, 2);
});

test('selection history warning survives incomplete records and clears on refresh', () => {
  const { elements, send } = frontend(setup().panel.webview.html);
  send({ type: 'commits', commits: [], truncated: true });
  assert.equal(elements.warning.hidden, false);
  assert.match(elements.warning.textContent, /2 MiB/);
  send({ type: 'commits', commits, truncated: false });
  assert.equal(elements.warning.hidden, true);
});

test('history shows author, relative date and subject without a header or hash', () => {
  const { panel } = setup();
  assert.doesNotMatch(panel.webview.html, /<thead>/);
  const { elements, send } = frontend(panel.webview.html);
  const date = new Date(Date.now() - 2 * 3600000).toISOString();
  send({ type: 'commits', locale: 'en', commits: [{ ...commits[0], date }] });
  const cells = elements.commits.children[0].children;
  assert.equal(cells.length, 3);
  assert.equal(cells[0].textContent, 'A');
  assert.equal(cells[1].textContent, '2 hours ago');
  assert.equal(cells[1].title, new Date(date).toLocaleString('en'));
  assert.equal(cells[2].textContent, 'First');
});

test('diff columns remain visible when lines are long', () => {
  const { panel } = setup();
  assert.match(panel.webview.html, /grid-template-columns:\s*repeat\(2,\s*minmax\(0,\s*1fr\)\)/);
  assert.match(panel.webview.html, /\.diff-line\s*\{[^}]*overflow-x:\s*auto/);
});

test('diff headers show the actual first parent and selected commit, including root commits', () => {
  const { panel } = setup();
  const { elements, send } = frontend(panel.webview.html);
  const patch = '@@ -1 +1 @@\n-old\n+new\n';
  send({ type: 'commits', commits });
  send({ type: 'diff', hash: commits[0].hash, patch });
  let headers = elements.diff.children[0].children;
  assert.equal(headers[0].textContent, 'Before: ccccccc');
  assert.equal(headers[0].title, 'cccccccc');
  assert.equal(headers[1].textContent, 'After: aaaaaaa');
  assert.equal(headers[1].title, 'aaaaaaaa');
  elements.commits.children[1].events.click();
  send({ type: 'diff', hash: commits[1].hash, patch });
  headers = elements.diff.children[0].children;
  assert.equal(headers[0].textContent, 'Before: Empty');
  assert.equal(headers[1].textContent, 'After: bbbbbbb');
});

test('selecting a commit immediately requests and sends its file diff', async () => {
  const calls = [];
  const history = setup(async (hash, path) => { calls.push([hash, path]); return 'the patch'; });
  await history.receive({ type: 'ready' });
  await history.receive({ type: 'select', hash: commits[0].hash });
  assert.deepEqual(calls, [[commits[0].hash, 'src/file.txt']]);
  assert.deepEqual(history.messages.at(-1), { type: 'diff', hash: commits[0].hash, patch: 'the patch' });
  await history.receive({ type: 'select', hash: 'unknown' });
  assert.equal(calls.length, 1);
});

test('a late selection cannot replace the latest diff', async () => {
  const first = deferred(), second = deferred();
  const history = setup(hash => hash === commits[0].hash ? first.promise : second.promise);
  await history.receive({ type: 'ready' });
  const old = history.receive({ type: 'select', hash: commits[0].hash });
  const current = history.receive({ type: 'select', hash: commits[1].hash });
  second.resolve('new patch');
  await current;
  first.resolve('old patch');
  await old;
  assert.deepEqual(history.messages.filter(message => message.type === 'diff'), [{ type: 'diff', hash: commits[1].hash, patch: 'new patch' }]);
});

test('a stale selection failure is not reported after another selection', async () => {
  const first = deferred();
  const history = setup(hash => hash === commits[0].hash ? first.promise : Promise.resolve('new patch'));
  await history.receive({ type: 'ready' });
  const old = history.receive({ type: 'select', hash: commits[0].hash });
  await history.receive({ type: 'select', hash: commits[1].hash });
  first.reject(new Error('obsolete failure'));
  await old;
  assert.equal(history.messages.some(message => message.type === 'error' || message.type === 'diffError'), false);
  assert.deepEqual(history.errors, []);
});

test('disposing while a selection is pending suppresses its result', async () => {
  const pending = deferred();
  const history = setup(() => pending.promise);
  await history.receive({ type: 'ready' });
  const selection = history.receive({ type: 'select', hash: commits[0].hash });
  history.dispose();
  pending.resolve('patch');
  await selection;
  assert.equal(history.messages.some(message => message.type === 'diff'), false);
});

test('frontend ignores stale diffs and displays the selected patch or error', () => {
  const { panel } = setup();
  const { elements, send } = frontend(panel.webview.html);
  send({ type: 'commits', commits });
  elements.commits.children[1].events.click();
  send({ type: 'diff', hash: commits[0].hash, patch: '+obsolete' });
  assert.equal(elements.diff.textContent, 'Loading…');
  send({ type: 'diffError', hash: commits[0].hash, message: 'obsolete error' });
  assert.equal(elements.diff.textContent, 'Loading…');
  send({ type: 'diff', hash: commits[1].hash, patch: '@@ -0,0 +1 @@\n+current\n' });
  const added = elements.diff.children[0].children[4];
  assert.equal(added.children[1].textContent, 'current');
  assert.match(added.className, /added/);
  send({ type: 'diffError', hash: commits[1].hash, message: 'current error' });
  assert.equal(elements.diff.textContent, 'current error');
});

test('side-by-side hunks align changes, preserve line numbers and render text safely', () => {
  const { panel } = setup();
  const { elements, send, messages } = frontend(panel.webview.html);
  send({ type: 'commits', commits });
  send({ type: 'diff', hash: commits[0].hash, patch: [
    'diff --git a/file b/file', '--- a/file', '+++ b/file', '@@ -5,3 +8,4 @@',
    ' context', '-old', '\\ No newline at end of file', '+<img src=x>', '+extra', ' tail',
    '@@ -20 +30 @@', '-last', '+new', '\\ No newline at end of file', ''
  ].join('\n') });
  const grid = elements.diff.children[0].children;
  const gaps = grid.filter(row => row.className === 'diff-grid context-gap');
  assert.equal(gaps.length, 3);
  const controls = gaps[0].children[0].children;
  assert.deepEqual(controls.map(button => button.textContent), ['Expand 20 lines up']);
  controls[0].onclick();
  const request = messages.at(-1);
  assert.equal(request.type, 'context');
  assert.equal(request.hash, commits[0].hash);
  assert.deepEqual([request.from, request.count], [0, 7]);
  assert.deepEqual(gaps[1].children[0].children.map(b => b.textContent), ['Expand 20 lines down', 'Expand 20 lines up']);
  send({ type:'context', request:request.request, lines:Array.from({length:7}, (_, i) => 'row ' + i) });
  assert.equal(gaps[0].children[4].children[1].textContent, 'row 2');

  assert.equal(gaps[0].children.length, 14);
  const rows = grid.filter(row => !gaps.includes(row));
  assert.equal(rows[2].textContent, '@@ -5,3 +8,4 @@');
  assert.equal(rows[3].children[0].textContent, '5');
  assert.equal(rows[4].children[0].textContent, '8');
  assert.equal(rows[5].children[1].textContent, 'old');
  assert.equal(rows[5].children[2].textContent, 'No newline at end of file');
  assert.equal(rows[6].children[1].textContent, '<img src=x>');
  assert.equal(rows[7].children[0].textContent, '');
  assert.equal(rows[8].children[1].textContent, 'extra');
  assert.equal(rows[11].textContent, '@@ -20 +30 @@');
  assert.equal(rows[12].children[0].textContent, '20');
  assert.equal(rows[13].children[0].textContent, '30');
  assert.equal(rows[13].children[2].textContent, 'No newline at end of file');
});

test('diff displays blank lines with their original line numbers', () => {
  const { panel } = setup();
  const { elements, send } = frontend(panel.webview.html);
  send({ type: 'commits', commits });
  send({ type: 'diff', hash: commits[0].hash, patch: '@@ -1,5 +1,5 @@\n first\n \n-  \n-old\n+\n+new\n last\n' });
  const rows = elements.diff.children[0].children;
  assert.equal(rows.length, 14);
  assert.equal(rows[13].className, 'diff-grid context-gap');
  for (const index of [5, 6]) {
    assert.equal(rows[index].children[0].textContent, '2');
    assert.equal(rows[index].children[1].textContent, '');
  }
  assert.equal(rows[7].children[0].textContent, '3');
  assert.equal(rows[7].children[1].textContent, '  ');
  assert.equal(rows[8].children[0].textContent, '3');
  assert.equal(rows[8].children[1].textContent, '');
  assert.equal(rows[9].children[0].textContent, '4');
  assert.equal(rows[9].children[1].textContent, 'old');
  assert.equal(rows[10].children[0].textContent, '4');
  assert.equal(rows[10].children[1].textContent, 'new');
  assert.equal(rows[11].children[0].textContent, '5');
  assert.equal(rows[12].children[0].textContent, '5');
});

test('empty, binary and metadata-only patches show appropriate messages', () => {
  const { panel } = setup();
  const { elements, send } = frontend(panel.webview.html);
  send({ type: 'commits', commits });
  for (const [patch, expected] of [['', 'No changes to display'], ['Binary files a/f and b/f differ\n', 'Binary files differ'], ['diff --git a/f b/f\nold mode 100644\nnew mode 100755\n', 'No textual changes to display']]) {
    send({ type: 'diff', hash: commits[0].hash, patch });
    assert.equal(elements.diff.textContent, expected);
  }
});

test('file history diff compares root and ordinary commits for only the selected file', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'file-history-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  await writeFile(join(dir, 'file.txt'), 'original\n');
  await writeFile(join(dir, 'other.txt'), 'other original\n');
  git('add', '--', '.');
  git('commit', '-qm', 'root');
  const root = git('rev-parse', 'HEAD');
  await writeFile(join(dir, 'file.txt'), 'updated\n');
  await writeFile(join(dir, 'other.txt'), 'other updated\n');
  git('add', '--', '.');
  git('commit', '-qm', 'update');
  const service = new GitService(dir);
  const rootPatch = await service.fileHistoryDiff(root, 'file.txt');
  assert.match(rootPatch, /\+original/);
  assert.doesNotMatch(rootPatch, /other\.txt/);
  const patch = await service.fileHistoryDiff('HEAD', 'file.txt');
  assert.match(patch, /-original/);
  assert.match(patch, /\+updated/);
  assert.doesNotMatch(patch, /other\.txt/);
});
test('file history follows moves and selection history returns range patches', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'follow-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c','user.name=Test','-c','user.email=test@example.com','-c','commit.gpgsign=false', ...args], { cwd });
  git('init','-q');
  await writeFile(join(cwd, 'old name'), 'one\ntwo\n');
  git('add','.'); git('commit','-qm','first');
  git('mv','old name','new name'); git('commit','-qm','move');
  await writeFile(join(cwd, 'new name'), 'changed\ntwo\n');
  git('commit','-qam','edit');
  const service = new GitService(cwd);
  const { commits: history } = await service.fileHistory('new name');
  assert.deepEqual(history.map(c => c.path), ['new name','new name','old name']);
  assert.equal(history[1].previousPath,'old name');
  const first = await service.fileHistory('new name', undefined, undefined, undefined, 2);
  assert.equal(first.hasMore, true);
  const last = await service.fileHistory(first.next.path, first.next.hash, undefined, undefined, 1);
  assert.equal(last.hasMore, false);
  assert.deepEqual([...first.commits, ...last.commits], history);
  assert.match(await service.fileHistoryDiff(history[2].hash, history[2].path), /\+one/);
  const { commits: selected, truncated } = await service.fileHistory('new name', undefined, [1,1]);
  assert.equal(truncated, false);
  assert.match(selected[0].patch, /\+changed/);
  assert.doesNotMatch(selected[0].patch, /two/);
  assert.equal(selected.at(-1).subject, 'first');
  for (const [range, expected] of [[undefined, history], [[1, 1], selected]]) {
    for (let skip = 0; skip < expected.length; skip++) {
      const page = await service.fileHistory('new name', undefined, range, undefined, 1, skip);
      assert.deepEqual(page.commits, [expected[skip]]);
      assert.equal(page.hasMore, skip + 1 < expected.length);
    }
  }
});

test('large diffs mount nearby blocks and restore evicted rows at the same line numbers', () => {
  const { panel } = setup();
  const { elements, send } = frontend(panel.webview.html);
  send({ type: 'commits', commits });
  const patch = '@@ -1,500 +1,500 @@\n' + ' context\n'.repeat(500);
  send({ type: 'diff', hash: commits[0].hash, patch });
  const blocks = elements.diff.firstElementChild.children.slice(2);
  assert.equal(blocks.length, 6);
  const block = blocks[2];
  assert.equal(block.children.length, 0);
  block.intersect();
  assert.equal(block.children.length, 200);
  block.intersect(false);
  assert.equal(block.children.length, 0);
  assert.equal(block.style.height, '2100px');
  block.intersect();
  assert.equal(block.firstElementChild.firstElementChild.textContent, '200');
});

test('offscreen history pages release their rows and restore selection at the measured height', () => {
  const { elements, send, messages } = frontend(setup().panel.webview.html);
  send({ type: 'commits', commits: Array.from({ length: 100 }, (_, i) => ({ ...commits[0], hash: String(i) })) });
  send({ type: 'commits', append: true, commits });
  const page = elements.commits.parentElement.children[1];
  page.children[1].events.click();
  const count = messages.length;
  page.intersect(false);
  assert.equal(page.children.length, 1);
  assert.equal(page.firstElementChild.style.height, '2100px');
  page.intersect(true);
  assert.equal(page.children.length, 2);
  assert.equal(page.children[1].classList.contains('selected'), true);
  assert.equal(messages.length, count);
  send({ type: 'commits', commits: [] });
  assert.equal(elements.commits.parentElement.children.length, 1);
});

test('context can be resized with keyboard and drag before expansion', () => {
  const { panel } = setup();
  const { elements, send, messages } = frontend(panel.webview.html);
  send({ type: 'commits', commits });
  send({ type:'diff', hash:commits[0].hash, patch:'@@ -100 +100 @@\n-a\n+b\n' });
  const button = elements.diff.children[0].children[2].children[0].children[0];
  button.onkeydown({key:'-', preventDefault() {}});
  button.setPointerCapture = () => {};
  button.onpointerdown({clientY: 0});
  button.onpointermove({clientY: 25});
  button.onclick();
  assert.equal(messages.at(-1).count, 14);
});
