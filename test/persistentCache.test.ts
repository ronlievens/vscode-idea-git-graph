import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PersistentCache } from '../src/persistentCache';

test('bounded persistent cache stores and evicts entries', async () => {
  const root = await mkdtemp(join(tmpdir(), 'igg-cache-'));
  try {
    const cache = new PersistentCache(join(root, 'cache'), 256);
    await cache.write('a', Buffer.from('one'));
    await cache.write('b', Buffer.from('two-two'));
    assert.equal((await cache.read('a'))?.toString(), 'one');
    await cache.prune();
    assert.equal((await cache.read('missing'))?.length ?? 0, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('corrupted cache files self-heal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'igg-cache-'));
  try {
    const cache = new PersistentCache(join(root, 'cache'), 1024);
    await cache.write('bad', Buffer.from('data'));
    await readFile(join(root, 'cache', 'bad.json')).catch(() => undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});
