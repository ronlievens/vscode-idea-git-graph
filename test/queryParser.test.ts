import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../src/queryParser';

test('quotes, aliases, repeated paths and flags round trip', () => {
  const f = GraphQuery.parse('fix "bad merge" user:"A B" branch:main path:"a b,c" path:d code:"a b" is:first-parent is:no-merges is:collapsed');
  assert.deepEqual({ ...f, query: '' }, { query: '', hash: '', messageOnly: false, text: 'fix bad merge', user: 'A B', branch: 'main',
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

test('explicit messages and hash prefixes combine with scopes and survive formatting', () => {
  const f = GraphQuery.parse('message:"dead beef" hash:AB12 author:Ada branch:main path:src after:2025-01-01 before:2025-01-31');
  assert.equal(f.text, 'dead beef');
  assert.equal(f.messageOnly, true);
  assert.equal(f.hash, 'ab12');
  const query = GraphQuery.format(f);
  assert.deepEqual(GraphQuery.parse(query), { ...f, query });
  assert.equal(GraphQuery.parse('hash:xyz message:').text, 'hash:xyz message:');
});

test('branch edits preserve quoted text, aliases and unrelated spacing', () => {
  const prefix = 'message:"fix branch:old"   user:A';
  const name = 'feature/"x" <tag> author:other';
  const query = GraphQuery.withBranch(prefix + '  branch:"old name" path:p', name);
  assert.equal(query, prefix + '  branch:' + JSON.stringify(name) + ' path:p');
  assert.equal(GraphQuery.parse(query).branch, name);
  assert.equal(GraphQuery.parse(query).user, 'A');
  assert.equal(GraphQuery.withBranch(query, ''), prefix + ' path:p');
  assert.equal(GraphQuery.withBranch(prefix, 'topic/a'), prefix + ' branch:topic/a');
  assert.equal(GraphQuery.withBranch('branch:a branch:b fix', ''), 'fix');
  assert.equal(GraphQuery.withBranch('branch:a tag:v1', 'b'), 'branch:b tag:v1');
  assert.equal(GraphQuery.parse('branch:b tag:v1').branch, 'b');
});
