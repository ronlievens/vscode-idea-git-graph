const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

class Element {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.style = {};
    this.dataset = {};
  }
  append(...nodes) { this.children.push(...nodes); }
  prepend(...nodes) { this.children.unshift(...nodes); }
  replaceChildren(...nodes) { this.children = nodes; }
  setAttribute(name, value) { this[name] = value; }
  cloneNode() { return new Element(this.tag); }
  get firstChild() { return this.children[0]; }
  click() { if (!this.disabled) this.onclick(); }
  all() { return [this, ...this.children.flatMap(n => n.all())]; }
}

test('dashboard, gutter stacking, keyboard history, apply, and non-text decisions', () => {
  const messages = [];
  const body = new Element('body');
  const document = { body, createElement: tag => new Element(tag), createElementNS: (_, tag) => new Element(tag),
    createDocumentFragment: () => new Element('fragment') };
  const window = { addEventListener(name, listener) { this[name] = listener; } };
  const context = vm.createContext({ document, window, structuredClone, setTimeout, clearTimeout,
    acquireVsCodeApi: () => ({ postMessage: msg => messages.push(msg) }) });
  for (const file of ['node_modules/diff/dist/diff.min.js', 'media/mergeModel.js', 'media/merge.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), context);
  }
  const action = name => body.all().find(node => node.title === name);
  const operation = { kind: 'merge', yours: 'topic', theirs: 'main' };
  const show = data => window.message({ data: { operation, ...data } });
  assert.equal(messages.pop().type, 'ready');
  show({ type: 'dashboard', rows: [{ path: 'a', badge: 'modified by both' }] });
  assert.ok(action('Continue').disabled);
  action('Merge…').click();
  assert.equal(messages.pop().type, 'edit');
  const file = { type: 'editor', path: 'a', yours: true, theirs: true,
    content: { base: 'base\r\n', yours: 'left\r\n', theirs: 'right\r\n' } };
  show(file);
  action('Accept yours').click();
  action('Accept theirs').click();
  const result = () => body.all().find(n => n.tag === 'textarea');
  assert.equal(result().value, 'left\nright\n');
  const key = { key: 'z', metaKey: true, preventDefault() {} };
  window.onkeydown(key);
  assert.equal(result().value, 'left\n');
  window.onkeydown({ ...key, shiftKey: true });
  action('Apply').click();
  assert.equal(messages[0].result, 'left\r\nright\r\n');
  assert.equal(messages[0].remaining, 0);
  show({ ...file, binary: true });
  assert.equal(result(), undefined);
  action('Keep Theirs').click();
  assert.equal(messages.pop().type, 'theirs');
  show({ ...file, theirs: false });
  assert.equal(action('Keep Theirs'), undefined);
  action('Close').click();
  assert.equal(messages.pop().type, 'close');
});
