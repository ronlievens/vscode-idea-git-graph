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
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../media/main.js'), 'utf8'), { document, window, acquireVsCodeApi: () => ({ postMessage(message) { messages.push(message); } }), ResizeObserver: class { observe() {} }, Intl, Date, setTimeout, clearTimeout });
  const send = data => window.message({ data });
  send({ type: 'state', state: { commits: [{ hash: 'abc', parents: [] }] } });
  all(body).find(node => node.classList.contains('commit-main')).events.click({});
  send({ type: 'details', details: { hash: 'abc', message: 'subject', author: person.name, email: person.email, date, committer: person, signature: { status: 'N', signer: '', key: '' }, refs: [], files: [], ...details } });
  const find = name => all(body).find(node => node.classList.contains(name));
  const text = node => all(node).map(child => child.textContent).join('');
  // Metadata grid as [label, value] pairs, looking through the display: contents tag wrapper.
  const rows = () => {
    const cells = find('metadata').children.flatMap(node => ['commit-signature', 'tag-signatures'].includes(node.className) ? node.children : [node]);
    assert.equal(cells.length % 2, 0, 'every row fills both grid columns');
    return Array.from({ length: cells.length / 2 }, (_, i) => [cells[i * 2].textContent, text(cells[i * 2 + 1])]);
  };
  return { messages, send, find, rows, labels: () => rows().map(row => row[0]) };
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

test('signed commits and tags get one Signature label after the other fields', () => {
  for (const status of ['G', 'U', 'E', 'B', 'X', 'Y', 'R']) {
    assert.deepEqual(show({ signature: { status, signer: '', key: '' }, refs: ['main'] }).labels(), ['Author', 'Committer', 'Date', 'Refs', 'Signature']);
  }
  const view = show({ signature: { status: 'G', signer: '', key: '' } });
  view.send({ type: 'tagSignatures', hash: 'abc', tags: [{ name: 'v1', status: 'valid', signer: '', key: '' }] });
  assert.deepEqual(view.labels(), ['Author', 'Committer', 'Date', 'Signature', '']);

  const tagOnly = show();
  tagOnly.send({ type: 'tagSignatures', hash: 'abc', tags: [{ name: 'light', status: 'unsigned', signer: '', key: '' }, { name: 'v2', status: 'bad', signer: '', key: '' }] });
  assert.deepEqual(tagOnly.rows().slice(3), [['Signature', 'Tag v2: Bad signature']]);
});

test('late commit signature updates keep one label above the tag signatures', () => {
  const view = show();
  view.send({ type: 'tagSignatures', hash: 'abc', tags: [{ name: 'v1', status: 'valid' }] });
  for (const status of ['B', 'G']) view.send({ type: 'commitSignature', hash: 'abc', signature: { status } });
  assert.deepEqual(view.rows().slice(3), [['Signature', 'Good signature'], ['', 'Tag v1: Good signature']]);
});

test('blank lines around the message body are removed and files are listed when present', () => {
  const view = show({ message: 'subject\n\n  \n    indented\n\nlast\n\n\n', files: [{ path: 'a.txt', status: 'M' }] });
  assert.equal(view.find('message-body').textContent, '    indented\n\nlast');
  assert.ok(view.find('files-heading'));
});

test('the download button asks the host to fetch and shows progress', () => {
  const view = show({ signature: { status: 'E', signer: '', key: '38DBBDC86092693E' } });
  const control = () => view.find('key-action');
  assert.equal(control().title, 'Preview public key 38DBBDC86092693E');
  control().events.click();
  assert.deepEqual({ ...view.messages.at(-1) }, { type: 'importPublicKey', keyId: '38DBBDC86092693E', email: person.email });
  view.send({ type: 'keyImport', keyId: '38DBBDC86092693E', state: 'fetching' });
  assert.equal(control().disabled, true);
  assert.equal(view.find('key-progress').textContent, 'Fetching key 38DBBDC86092693E…');
  view.send({ type: 'keyImport', keyId: '38DBBDC86092693E', state: 'done' });
  assert.deepEqual({ ...view.messages.at(-1) }, { type: 'select', request: 2, hash: 'abc' });
  assert.ok(!control().disabled);
});

test('untrusted commits and tags offer trust; SSH, expired and trusted keys do not', () => {
  assert.equal(show({ signature: { status: 'E', signer: '', key: 'SHA256:abc' } }).find('key-action'), undefined);
  assert.equal(show({ signature: { status: 'G', signer: '', key: '38DBBDC86092693E' } }).find('key-action'), undefined);
  const commit = show({ signature: { status: 'U', signer: '', key: '38DBBDC86092693E' } });
  commit.find('key-action').events.click();
  assert.deepEqual({ ...commit.messages.at(-1) }, { type: 'trustPublicKey', keyId: '38DBBDC86092693E' });
  commit.send({ type: 'keyTrust', keyId: '38DBBDC86092693E', state: 'done' });
  assert.equal(commit.messages.at(-1).type, 'select');

  const tag = { name: 'v6', status: 'untrusted', signer: '', key: '38DBBDC86092693E' };
  const expired = show();
  expired.send({ type: 'tagSignatures', hash: 'abc', tags: [{ ...tag, reason: 'expired' }] });
  assert.equal(expired.find('key-action'), undefined);
  const view = show();
  view.send({ type: 'tagSignatures', hash: 'abc', tags: [{ ...tag, status: 'missing-key', email: 'greg@kernel.org' }] });
  view.find('key-action').events.click();
  assert.equal(view.messages.at(-1).email, 'greg@kernel.org');
});

test('only external signatures offer deletion and refresh the selection after removal', () => {
  const key = '38DBBDC86092693E';
  const fingerprint = 'A'.repeat(24) + key;
  for (const view of [
    show({ signature: { status: 'G', key, fingerprint } }),
    show({ tags: [{ name: 'v1', status: 'untrusted', key, fingerprint }] })
  ]) {
    const remove = view.find('key-delete');
    assert.equal(remove.title, 'Remove external public key ' + key);
    remove.events.click();
    assert.deepEqual({ ...view.messages.at(-1) }, { type: 'deletePublicKey', keyId: key, fingerprint });
    view.send({ type: 'keyChanged', keyId: key, state: 'done' });
    assert.deepEqual({ ...view.messages.at(-1) }, { type: 'select', request: 2, hash: 'abc' });
  }
  assert.equal(show({ signature: { status: 'U', key, protected: true } }).find('key-action'), undefined);
});

test('commit and tag signatures share theme classes and status icons', () => {
  for (const [commit, status, reason, style, icon] of [
    ['E', 'missing-key', undefined, 'info', 'info'],
    ['U', 'untrusted', undefined, 'warning', 'warning'],
    ['G', 'valid', undefined, 'good', 'verified-filled'],
    ['B', 'bad', undefined, 'bad', 'error'],
    ['X', 'untrusted', 'expired', 'bad', 'error'],
    ['Y', 'untrusted', 'expired', 'bad', 'error'],
    ['R', 'untrusted', 'revoked', 'bad', 'error']
  ]) {
    const key = '38DBBDC86092693E';
    for (const view of [
      show({ signature: { status: commit, key } }),
      show({ tags: [{ name: 'v1', status, reason, key }] })
    ]) {
      const badge = view.find('signature-badge');
      assert.ok(badge.classList.contains('signature-' + style), commit);
      assert.ok(badge.firstChild.classList.contains('codicon-' + icon), commit);
    }
  }
});

test('reviewing a key explicitly unlocks deletion and missing GPG hides all key actions', () => {
  const key = '38DBBDC86092693E';
  const view = show({ signature: { status: 'U', key } });
  assert.equal(view.find('key-delete'), undefined);
  view.find('key-review').events.click();
  assert.deepEqual({ ...view.messages.at(-1) }, { type: 'reviewPublicKey', keyId: key });
  view.send({ type: 'externalKey', keyId: key, fingerprint: 'A'.repeat(24) + key });
  assert.ok(view.find('key-delete'));
  view.send({ type: 'gpgUnavailable' });
  assert.equal(view.find('key-action'), undefined);
  assert.equal(view.find('key-review'), undefined);
  view.send({ type: 'tagSignatures', hash: 'abc', tags: [{ name: 'v1', status: 'missing-key', key }] });
  assert.equal(view.find('key-action'), undefined);
  assert.ok(view.find('signature-badge'));
});
