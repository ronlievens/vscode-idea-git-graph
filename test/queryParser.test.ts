import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/search/queryParser';

test('quotes, aliases, repeated paths and flags round trip', () => {
  const f = GraphQuery.parse('fix "bad merge" user:"A B" branch:main path:"a b,c" path:d code:"a b" is:first-parent is:no-merges is:collapsed');
  assert.deepEqual({ ...f, query: '' }, { query: '', text: 'fix bad merge', user: 'A B', branch: 'main',
    path: 'a b,c,d', date: '', until: '', pickaxe: 'a b', pattern: false, firstParent: true, noMerges: true, collapse: true });
  const query = GraphQuery.format(f);
  assert.deepEqual(GraphQuery.parse(query), { ...f, query });
});
test('dates validate and resolve presets in local time', () => {
  const now = new Date(2024, 2, 1);
  assert.equal(GraphQuery.parse('date:last-7-days', now).date, '2024-02-23');
  assert.equal(GraphQuery.parse('after:last-30-days', now).date, '2024-01-31');
  assert.equal(GraphQuery.parse('before:2024-02-29').until, '2024-02-29');
  assert.equal(GraphQuery.parse('after:2023-02-29 date:bad').text, 'after:2023-02-29 date:bad');
});
test('empty, incomplete, escaped and unknown terms', () => {
  assert.equal(GraphQuery.format(GraphQuery.parse('   ')), '');
  assert.equal(GraphQuery.parse('author:"Ada L').user, 'Ada L');
  assert.equal(GraphQuery.parse('a123 is:unknown foo:bar').text, 'a123 is:unknown foo:bar');
  const f = GraphQuery.parse(String.raw`diff:"a\s+\"b\""`);
  assert.equal(f.pickaxe, 'a\\s+"b"');
  assert.ok(f.pattern);
});
