const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

class Node {
  constructor() {
    this.children = []; this.attributes = {}; this.style = {}; this.dataset = {}; this.events = {};
    this.className = ''; this.textContent = ''; this.clientHeight = 320; this.scrollTop = 0;
    this.classList = { contains: name => this.className.split(' ').includes(name), add: name => { this.className += ' ' + name; } };
  }
  append(...nodes) { this.children.push(...nodes); }
  prepend(...nodes) { this.children.unshift(...nodes); }
  get firstChild() { return this.children[0]; }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener(name, callback) { this.events[name] = callback; }
  querySelector(selector) { return all(this).find(node => node.classList.contains(selector.slice(1))) || null; }
}
const all = node => [node, ...node.children.flatMap(all)];

const date = '2026-01-02T10:00:00+01:00';
const person = { name: 'Ann', email: 'ann@example.com', date };

function show(details = {}) {
  const body = new Node();
  const messages = [];
  const document = { body, createElement: () => new Node(), createElementNS: () => new Node(), createDocumentFragment: () => new Node(), createTextNode: text => Object.assign(new Node(), { textContent: text }) };
  const window = { addEventListener: (name, callback) => { window[name] = callback; } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../media/activity.js'), 'utf8'), { window });
  require('../out/src/search/queryParser');
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../media/main.js'), 'utf8'), { GraphQuery, document, window, acquireVsCodeApi: () => ({ postMessage(message) { messages.push(message); } }), ResizeObserver: class { observe() {} }, Intl, Date, setTimeout, clearTimeout });
  const send = data => window.message({ data });
  const commit = { hash: 'abc', parents: [] };
  send({ type: 'state', state: { commits: [commit] } });
  all(body).find(node => node.classList.contains('commit-main')).events.click({});
  send({ type: 'details', details: { hash: 'abc', message: 'subject', author: person.name, email: person.email, date, committer: person, signature: { status: 'N', signer: '', key: '' }, refs: [], files: [], ...details } });
  const find = name => all(body).find(node => node.classList.contains(name));
  const text = node => all(node).map(child => child.textContent).join('');
  // Metadata grid as [label, value] pairs, looking through the display: contents tag wrapper.
  const rows = () => {
    const cells = find('metadata').children.flatMap(node => node.className === 'commit-signature' ? node.children : [node]);
    assert.equal(cells.length % 2, 0, 'every row fills both grid columns');
    return Array.from({ length: cells.length / 2 }, (_, i) => [cells[i * 2].textContent, text(cells[i * 2 + 1])]);
  };
  return { commit, messages, send, find, rows, labels: () => rows().map(row => row[0]) };
}

test('a plain commit shows author, committer and date', () => {
  const view = show({ tags: [{ name: 'v1', status: 'unsigned', signer: '', key: '' }] });
  assert.deepEqual(view.labels(), ['Author', 'Committer', 'Date']);
  assert.equal(view.find('files-heading').textContent, 'CHANGED FILES · 0');
  assert.equal(view.find('message-body'), undefined);
});

test('committer is shown even when identical to the author', () => {
  for (const change of [{ name: 'Bob' }, { email: 'bob@example.com' }, { date: '2026-01-03T10:00:00+01:00' }]) {
    assert.deepEqual(show({ committer: { ...person, ...change } }).labels(), ['Author', 'Committer', 'Date']);
  }
  assert.deepEqual(show({ committer: { ...person, date: '2026-01-02T09:00:00Z' } }).labels(), ['Author', 'Committer', 'Date']);
});

test('signed commits get one Signature label after the other fields', () => {
  for (const status of ['G', 'B', 'X', 'Y', 'R']) {
    assert.deepEqual(show({ signature: { status, signer: '', key: '' }, refs: ['main'] }).labels(), ['Author', 'Committer', 'Date', 'Refs', 'Signature']);
  }
});

test('late signature updates replace the previous status', () => {
  const view = show();
  for (const status of ['B', 'G']) view.send({ type: 'commitSignature', hash: 'abc', signature: { status } });
  assert.deepEqual(view.rows().slice(3), [['Signature', 'Good signature']]);
  assert.equal('signature' in view.commit, false);
  assert.equal(view.find('commit-summary').querySelector('.signature-badge'), null);
});

test('blank lines around the message body are removed and files are listed when present', () => {
  const view = show({ message: 'subject\n\n  \n    indented\n\nlast\n\n\n', files: [{ path: 'a.txt', status: 'M' }] });
  assert.equal(view.find('message-body').textContent, '    indented\n\nlast');
  assert.ok(view.find('files-heading'));
});

test('commit signatures use theme classes and status icons', () => {
  for (const [commit, style, icon] of [
    ['E', 'info', 'info'],
    ['U', 'good', 'pass'],
    ['G', 'good', 'pass'],
    ['B', 'bad', 'error'],
    ['X', 'bad', 'error'],
    ['Y', 'bad', 'error'],
    ['R', 'bad', 'error']
  ]) {
    const key = '38DBBDC86092693E';
    const view = show({ signature: { status: commit, key } });
    const badge = view.find('signature-badge');
    if (commit === 'U' || commit === 'E') {
      assert.match(badge.title, /GPG keyring/);
      assert.match(badge.title, /allowedSignersFile/);
    }
    assert.ok(badge.classList.contains('signature-' + style), commit);
    assert.ok(badge.firstChild.classList.contains('codicon-' + icon), commit);
  }
});

test('commit signatures display the signer and fingerprint as read-only text', () => {
  const key = 'A'.repeat(40);
  const view = show({ signature: { status: 'G', signer: 'Test User', key } });
  assert.deepEqual(view.rows().slice(3), [['Signature', 'Good signature · Test User · ' + key]]);
  assert.equal(view.find('signature-badge').children.length, 2);
});

test('only missing OpenPGP keys offer a download and re-verification clears it', () => {
  const view = show({ signature: { status: 'E', key: '38DBBDC86092693E' } });
  view.find('download-key').events.click();
  assert.equal(view.messages.at(-1).type, 'downloadKey');
  assert.equal(view.messages.at(-1).hash, 'abc');
  view.send({ type: 'commitSignature', hash: 'abc', signature: { status: 'U' } });
  assert.equal(view.find('download-key'), undefined);
  assert.ok(view.find('codicon-pass'));
  assert.equal(show({ signature: { status: 'E', key: 'SHA256:abc' } }).find('download-key'), undefined);
});
