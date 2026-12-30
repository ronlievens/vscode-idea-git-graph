import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GitConsoleStore, maskGit, gitConsole } from '../src/gitConsoleStore';
import { gitResult } from '../src/gitProcess';

test('console masks remote credentials, headers, arguments and environment in both streams', () => {
  const store = new GitConsoleStore();
  const url = 'https://alice:private123@github.com/org/project?access_token=secret123';
  const finish = store.start('/repo', ['fetch', url, '--password', 'two words', '--token=secret456',
    '-c', 'http.extraHeader=Authorization: Bearer abc123', 'env123'], () => {}, { CI_SECRET: 'env123' });
  finish(1, url + '\nAuthorization: Basic base64value', 'passphrase="two words" env123');
  const [entry] = store.entries();
  assert.doesNotMatch(JSON.stringify(entry), /alice|private123|secret123|two words|secret456|abc123|env123|base64value/);
  assert.match(entry.command, /https:\/\/\*\*\*@github.com/);
  assert.equal(entry.status, 'failed');
  assert.equal(maskGit('ssh://token123@example.com/path'), 'ssh://***@example.com/path');
});

test('ring evicts oldest, ignores late completions and drops cancellation handles on clear', () => {
  const store = new GitConsoleStore(2);
  let count = 0;
  const start = () => store.start('/repo', ['log'], () => count++);
  const late = start();
  start();
  const finish = start();
  late(0, 'old', '');
  assert.deepEqual(store.entries().map(e => e.id), [3, 2]);
  store.cancel(1);
  store.cancel(3);
  assert.equal(count, 1);
  finish(null, '', '', true);
  assert.equal(store.get(3)?.status, 'cancelled');
  store.clear();
  store.cancel(2);
  assert.equal(count, 1);
  assert.deepEqual(store.entries(), []);
});

test('large output has a bounded preview and bounded expanded content', () => {
  const store = new GitConsoleStore(1);
  store.start('/repo', ['diff'], () => {})(0, 'abc\n'.repeat(100000), '');
  assert.ok(store.get(1)!.stdout.length < 52000);
  assert.ok(store.full(1)!.stdout.length < 263000);
  assert.match(store.full(1)!.stdout, /truncated/);
  store.start('/repo', ['log'], () => {});
  assert.equal(store.full(1), undefined);
});

test('real Git process reports duration, exit code and stdout', async () => {
  const result = await gitResult(process.cwd(), ['--version']);
  const [entry] = gitConsole.entries();
  assert.equal(entry.code, 0);
  assert.equal(entry.status, 'success');
  assert.ok(entry.duration! >= 0);
  assert.equal(entry.stdout, result.stdout.toString());
});

test('sensitive config values and echoed arguments stay private', () => {
  const store = new GitConsoleStore();
  store.start('/repo', ['config', '--get', 'http.extraHeader'], () => {})(0, 'unlabelled', '');
  store.start('/repo', ['fetch', '--password', 'myvalue'], () => {})(1, '', 'bad value myvalue');
  assert.doesNotMatch(JSON.stringify(store.entries()), /unlabelled|myvalue/);
});

test('console cancels a running Git process', async () => {
  const running = gitResult(process.cwd(), ['hash-object', '--stdin'], { input: Buffer.alloc(1024 * 1024) });
  const [entry] = gitConsole.entries();
  assert.equal(entry.status, 'running');
  gitConsole.cancel(entry.id);
  await running;
  assert.equal(entry.status, 'cancelled');
});

test('failed commands include time elapsed before console registration', () => {
  const store = new GitConsoleStore();
  const finish = store.start('/repo', ['status'], () => {}, {}, performance.now() - 100);
  finish(1, '', 'failed');
  assert.ok(store.entries()[0].duration! >= 100);
});
