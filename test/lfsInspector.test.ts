import { test } from 'node:test';
import assert from 'node:assert/strict';
import { filterPaths, isLfsPointer, parseLocks, pullArgs, untrackedBinary } from '../src/lfsInspector';

test('LFS locks support CLI arrays and wrapped responses', () => {
  const entry = { path: 'a b.psd', owner: { name: 'Ron' }, locked_at: '2026-01-01T00:00:00Z' };
  for (const data of [[entry], { locks: [entry] }]) {
    assert.deepEqual(parseLocks(JSON.stringify(data)), [{ path: entry.path, owner: 'Ron', time: entry.locked_at }]);
  }
  assert.deepEqual(parseLocks('[]'), []);
  assert.throws(() => parseLocks('{}'));
  assert.throws(() => parseLocks('[{}]'));
});

test('LFS pointers require a complete oid and size', () => {
  const data = 'version https://git-lfs.github.com/spec/v1\noid sha256:' + 'a'.repeat(64) + '\nsize 100\n';
  assert.ok(isLfsPointer(Buffer.from(data)));
  assert.ok(isLfsPointer(Buffer.from(data.replace(/\n/g, '\r\n'))));
  for (const invalid of [data.replace('aaaa', ''), data.replace('100', '-1'), data + 'extra', 'hello']) {
    assert.ok(!isLfsPointer(Buffer.from(invalid)));
  }
});

test('only large binary changes without effective LFS attributes warn', () => {
  const size = 10 * 1024 * 1024;
  const binary = Buffer.from([1, 0, 3]);
  assert.ok(untrackedBinary(size, binary, false));
  assert.ok(!untrackedBinary(size, binary, true));
  assert.ok(!untrackedBinary(size - 1, binary, false));
  assert.ok(!untrackedBinary(size, Buffer.from('text'), false));
  assert.deepEqual([...filterPaths('a b\0filter\0lfs\0other\0filter\0unset\0')], ['a b']);
});

test('single-object pull anchors the path and rejects include patterns', () => {
  assert.deepEqual(pullArgs('a b.psd'), ['pull', '--include=/a b.psd', '--exclude=']);
  for (const path of ['*.png', 'a,b', 'a?', '[ab]', '']) assert.throws(() => pullArgs(path));
});
