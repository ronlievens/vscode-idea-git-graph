const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

class Element {
  children = [];
  dataset = {};
  append(...nodes) {
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  get firstChild() { return this.children[0]; }
  get lastChild() { return this.children.at(-1); }
  replaceWith(node) {
    node.parent = this.parent;
    this.parent.children[this.parent.children.indexOf(this)] = node;
  }
  addEventListener(event, handler) { this[event] = handler; }
}

function setup() {
  const elements = {};
  const sent = [];
  const window = new Element();
  const document = { createElement: () => new Element(), getElementById: id => elements[id] ??= new Element() };
  const acquireVsCodeApi = () => ({ postMessage: message => sent.push(message) });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../media/pgpKeys.js'), 'utf8'), { document, window, acquireVsCodeApi });
  const send = data => window.message({ data });
  return { elements, sent, send };
}

test('the PGP tab clears actions if GPG disappears and allows a retry', () => {
  const { elements, sent, send } = setup();
  const keyId = '1234567890ABCDEF';
  const key = { keyId, commits: 1, samples: ['a'.repeat(40)], tags: ['v1'], canImport: false };
  assert.equal(sent[0].type, 'ready');
  send({ type: 'start', repository: '/repo' });
  send({ type: 'external', keys: [] });
  send({ type: 'scan', keys: [key], commits: 1, tags: 1, done: true });
  const action = () => elements.unknown.firstChild.lastChild.firstChild;
  assert.equal(action().textContent, 'Copy Key ID');
  assert.equal(action().disabled, false);
  action().click();
  assert.deepEqual({ ...sent.at(-1) }, { type: 'copyId', id: keyId });
  assert.equal(elements.scan.disabled, false);

  send({ type: 'start', repository: '/repo' });
  send({ type: 'unavailable', message: 'PGP key management is disabled.' });
  assert.equal(elements.unavailable.hidden, false);
  assert.equal(elements.unknown.children.length, 0);
  assert.equal(elements.scan.textContent, 'Retry');
  elements.scan.click();
  assert.equal(sent.at(-1).type, 'ready');
  assert.equal(elements.scan.disabled, false);
  send({ type: 'start', repository: '/repo' });
  send({ type: 'external', keys: [] });
  send({ type: 'scan', keys: [{ ...key, canImport: true }], commits: 1, tags: 1, done: true });
  assert.equal(elements.unavailable.hidden, true);
  assert.equal(action().textContent, 'Lookup & Import');
});

test('external key actions toggle on refresh and preserve copy and delete', () => {
  const { elements, sent, send } = setup();
  const fingerprint = 'A'.repeat(40);
  for (const [state, label, type] of [
    [{ valid: false, ownerTrusted: false }, 'Trust', 'trust'],
    [{ valid: true, ownerTrusted: true }, 'Revoke Trust', 'revoke'],
    [{ valid: true, ownerTrusted: false }, 'Trust', 'trust'],
    [{ valid: false, ownerTrusted: true }, 'Revoke Trust', 'revoke'],
    [{ expired: true, ownerTrusted: true }, 'Revoke Trust', 'revoke'],
    [{ expired: true, ownerTrusted: false }],
    [{ revoked: true, ownerTrusted: false }]
  ]) {
    send({ type: 'external', keys: [{ fingerprint, userIds: [], ...state }] });
    const buttons = elements.external.firstChild.lastChild.children;
    assert.deepEqual(buttons.map(button => button.textContent), [label, 'Copy Fingerprint', 'Delete'].filter(Boolean));
    if (label) {
      buttons[0].click();
      assert.deepEqual({ ...sent.at(-1) }, { type, id: fingerprint });
    }
  }
});

test('repository keys stay idle until clicked and Stop Scan retains partial results', () => {
  const { elements, sent, send } = setup();
  send({ type: 'start', repository: '/repo' });
  send({ type: 'external', keys: [] });
  assert.deepEqual(sent.map(message => message.type), ['ready']);
  assert.match(elements.progress.textContent, /Click 'Scan Repository'/);
  elements.scan.click();
  assert.equal(sent.at(-1).type, 'scan');
  send({ type: 'scanStarted' });
  assert.equal(elements.scan.textContent, 'Stop Scan');
  assert.equal(elements.scan.disabled, false);
  const key = { keyId: 'DEADBEEF', commits: 1, samples: [], tags: [], canImport: true };
  send({ type: 'scan', keys: [key], commits: 3, tags: 1, done: false });
  assert.match(elements.progress.textContent, /Scanning.*3 commits/);
  elements.scan.click();
  assert.equal(sent.at(-1).type, 'stopScan');
  send({ type: 'scanCancelled' });
  assert.equal(elements.scan.textContent, 'Scan Repository');
  assert.equal(elements.progress.textContent, 'Scan cancelled');
  assert.equal(elements.unknown.children.length, 1);
  elements.scan.click();
  send({ type: 'scanStarted' });
  assert.equal(elements.unknown.children.length, 0);
  send({ type: 'scan', keys: [], commits: 10, tags: 0, done: true });
  assert.equal(elements.scan.textContent, 'Scan Repository');
  assert.match(elements.progress.textContent, /Scan complete/);
});
