const test = require('node:test');
const assert = require('node:assert/strict');
const { hunks, classify, simple, bulk, replace, choose } = require('../media/mergeModel');

test('classify conflicting, identical, one-sided and removed lines', () => {
  const content = { base: 'a\n1\nb\n2\nc\n3\nd\n', yours: 'A\n1\nB\n2\nc\n3\n', theirs: 'x\n1\nB\n2\nC\n3\nd\n' };
  const state = { text: content.base, hunks: hunks(content) };
  assert.deepEqual(state.hunks.map(h => classify(h).kind), ['conflict', 'same', 'single', 'removed']);
  bulk(state, 0, false);
  assert.equal(state.text, 'a\n1\nB\n2\nC\n3\n');
  assert.equal(state.hunks[0].done, undefined);
  choose(state, state.hunks[0], 'yours');
  choose(state, state.hunks[0], 'theirs');
  assert.equal(state.text, 'A\nx\n1\nB\n2\nC\n3\n');
  assert.equal(classify(hunks({ base: 'a', yours: '', theirs: '' })[0]).kind, 'removed');
});

test('simple resolution composes disjoint edits but leaves overlapping replacements alone', () => {
  assert.equal(simple({ base: 'old = 1', yours: 'new = 1', theirs: 'old = 2' }), 'new = 2');
  assert.equal(simple({ base: 'abc', yours: 'Abc', theirs: 'aBc' }), 'ABc');
  assert.equal(simple({ base: 'abc', yours: 'aXc', theirs: 'aYc' }), undefined);
});

test('whitespace modes distinguish spacing and blank lines', () => {
  const h = { base: 'a b\n', yours: 'ab\n', theirs: 'ab\n\n' };
  assert.equal(classify(h).kind, 'conflict');
  assert.equal(classify(h, 1).side, 'theirs');
  assert.equal(classify(h, 2).kind, undefined);
});

test('manual editing settles only the touched hunk and preserves subsequent offsets', () => {
  const content = { base: 'a\nb\nc', yours: 'a1\nb\nc1', theirs: 'a2\nb\nc2' };
  const state = { text: content.base, hunks: hunks(content) };
  replace(state, 0, 1, 'custom');
  assert.equal(state.hunks[0].done, true);
  assert.equal(state.hunks[1].done, undefined);
  choose(state, state.hunks[1], 'theirs');
  assert.equal(state.text, 'custom\nb\nc2');
});
