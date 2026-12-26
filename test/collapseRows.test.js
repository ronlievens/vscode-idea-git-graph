const test = require('node:test');
const assert = require('node:assert/strict');
const { collapse } = require('../media/collapseRows');

const row = (hash, ...parents) => ({ hash, parents });

test('folding connects a linear run to its parent, with reversible expansion', () => {
  const rows = [row('head', 'a'), row('a', 'b'), row('b', 'c'), row('c', 'root'), row('root')];
  assert.deepEqual(collapse(rows, new Set(), new Set()), [
    rows[0], { ...row('a', 'root'), folded: 3 }, rows[4]
  ]);
  assert.deepEqual(collapse(rows, new Set(), new Set(['a'])), rows);
  assert.deepEqual(collapse(rows, new Set(['b']), new Set()), rows);
});

test('folding preserves merges, forks, refs and gaps in filtered history', () => {
  const rows = [row('m', 'a', 'b'), row('a', 'fork'), row('b', 'fork'), row('fork', 'x'),
    row('x', 'tag'), { ...row('tag', 'y'), refs: ['v1'] }, row('y', 'missing'), row('z')];
  assert.deepEqual(collapse(rows, new Set(), new Set()), rows);
});
