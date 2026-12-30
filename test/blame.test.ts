import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BlameCache, heatBucket, issueLinks, ownership, blameParser } from '../src/blame';

function parseBlame(output: string, path: string) {
  const parser = blameParser(path);
  parser.consume(output + '\n');
  return parser.lines;
}

test('porcelain reuses boundary metadata and handles zero hashes and source resembling headers', () => {
  const hash = 'a'.repeat(64);
  const lines = parseBlame([
    hash + ' 4 1 2', 'author Ada', 'author-mail <ada@example.org>', 'author-time 123', 'summary Start',
    'boundary', 'filename old name', '\tauthor Someone', hash + ' 5 2', '\tsecond',
    '0'.repeat(64) + ' 3 3 1', 'author Not Committed Yet', '\tnew'
  ].join('\n'), 'new name');
  assert.equal(lines[0], lines[1]);
  assert.deepEqual(lines[0], { hash, shortHash: 'aaaaaaaa', author: 'Ada', authorEmail: 'ada@example.org',
    authorTime: 123, summary: 'Start', path: 'old name', uncommitted: false });
  assert.equal(lines[2].uncommitted, true);
});

test('blame reads unsaved contents, reuses versions and evicts least recent files', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'blame-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  await writeFile(join(dir, 'a b'), 'before\nsecond\n');
  git('add', 'a b');
  git('-c', 'user.name=Ada', '-c', 'user.email=a@example.org', 'commit', '--no-gpg-sign', '-qm', 'Initial');
  const cache = new BlameCache(), controller = new AbortController();
  const load = (key: string) => cache.load(key, dir, 'a b', () => 'before\nchanged\n', controller.signal);
  const lines = await load('0');
  assert.equal(lines[0].author, 'Ada');
  assert.equal(lines[1].uncommitted, true);
  const second = await load('1');
  for (let i = 2; i < 12; i++) await load(String(i));
  assert.equal(await load('0'), lines);
  await load('12');
  assert.notEqual(await load('1'), second);
  const pending = load('stale');
  cache.clear();
  assert.notEqual(await pending, await load('stale'));
  controller.abort();
  await assert.rejects(load('0'), { name: 'AbortError' });
});

test('issue tokens escape regex punctuation, prefer custom prefixes and reject command URLs', () => {
  const rules = [{ prefix: 'A.+', url: 'https://issues.example/<num>' }, { prefix: 'BAD-', url: 'command:evil?<num>' }];
  const links = issueLinks('Fix A.+42 and #13, ignore ABC4 BAD-2 a#1 #2x', rules);
  assert.deepEqual(links.filter(l => l.url).map(l => l.url), ['https://issues.example/42']);
  assert.equal(issueLinks('#42', [{ prefix: '#', url: 'https://tracker.test/<num>' }])[0].url, 'https://tracker.test/42');
  assert.deepEqual(issueLinks('#1', []), [{ text: '#1' }]);
});

test('heatmap spans the file age range and handles a single commit', () => {
  assert.deepEqual([0, 25, 50, 75, 100].map(time => heatBucket(time, 0, 100)), [0, 1, 2, 3, 4]);
  assert.equal(heatBucket(42, 42, 42), 4);
});

test('issue links discard credentials', () => {
  assert.equal(issueLinks('#1', [{ prefix: '#', url: 'https://person:token@tracker.test/<num>' }])[0].url, undefined);
});

test('symbol ownership counts surviving commits once and ignores uncommitted lines', () => {
  const lines = parseBlame(['a', 'b', 'a', 'c', '0', 'd'].map((char, index) => [
    char.repeat(40) + ' 1 ' + (index + 1), 'author-mail <' + (char === 'c' ? 'other' : 'same') + '@example.org>',
    'author-time ' + (char === 'b' ? 100 : index), '\tline'
  ].join('\n')).join('\n'), 'src/file');
  assert.deepEqual(ownership(lines, 0, 4), { newest: 1, authors: 2, commits: 3 });
  assert.deepEqual(ownership(lines, 4, 4), { newest: -1, authors: 0, commits: 0 });
});
