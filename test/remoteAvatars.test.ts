import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RemoteAvatarResolver, resolveRemoteAvatars } from '../src/localAvatars';

type AvatarResponse = { status: number; contentType: string; body: Uint8Array };
const ok = (contentType = 'image/png', body = Buffer.from('avatar')): AvatarResponse =>
  ({ status: 200, contentType, body });

test('remote avatars are opt-in per lookup and email changes are immediate', async () => {
  let enabled = false;
  let calls = 0;
  const resolver = new RemoteAvatarResolver({ request: async () => { calls++; return ok(); } });
  const controller = new AbortController();
  assert.equal(await resolver.resolveAvatar('person@example.org', controller.signal, enabled), undefined);
  assert.equal(calls, 0);

  enabled = true;
  assert.match(await resolver.resolveAvatar('person@example.org', controller.signal, enabled) ?? '', /^data:image\/png;base64,/);
  enabled = false;
  assert.equal(await resolver.resolveAvatar('other@example.org', controller.signal, enabled), undefined);
  assert.equal(calls, 1);
});

test('normalizes email before SHA-256 Gravatar lookup and extracts GitHub noreply users', async () => {
  const urls: string[] = [];
  const resolver = new RemoteAvatarResolver({ request: async url => {
    urls.push(url);
    return ok();
  } });
  const signal = new AbortController().signal;

  await resolver.resolveAvatar('  PERSON@Example.ORG ', signal);
  await resolver.resolveAvatar('  123+OctoCat@users.noreply.github.com ', signal);
  await resolver.resolveAvatar('octocat@users.noreply.github.com', signal);

  const { createHash } = await import('node:crypto');
  const hash = createHash('sha256').update('person@example.org').digest('hex');
  assert.equal(urls[0], `https://gravatar.com/${hash}?d=404&s=64`);
  assert.deepEqual(urls.slice(1), [
    'https://github.com/octocat.png?size=64',
    'https://github.com/octocat.png?size=64',
  ]);
  assert.ok(urls.every(url => !/token|authorization|credential/i.test(url)));
});

test('resolves repeated graph authors together and preserves initials when remote lookup is disabled', async () => {
  let calls = 0;
  const resolver = new RemoteAvatarResolver({ request: async () => { calls++; return ok(); } });
  const rows: Array<{ hash: string; author: string; email: string; avatarUri?: string }> = [
    { hash: 'a'.repeat(40), author: 'Example Author', email: 'person@example.org' },
    { hash: 'b'.repeat(40), author: 'Alias', email: ' PERSON@example.org ' },
  ];
  const signal = new AbortController().signal;
  const disabled = await resolveRemoteAvatars(rows, resolver, signal, false);
  assert.deepEqual(disabled, []);
  assert.ok(rows.every(row => !row.avatarUri));
  assert.equal(calls, 0);

  const updates = await resolveRemoteAvatars(rows, resolver, signal, true);
  assert.equal(calls, 1);
  assert.deepEqual(updates.map(update => update.hash), rows.map(row => row.hash));
  assert.ok(rows.every(row => row.avatarUri?.startsWith('data:image/png;base64,')));
});

test('deduplicates requests, caches 404 misses and respects runtime opt-out', async () => {
  let calls = 0;
  const resolver = new RemoteAvatarResolver({ request: async () => { calls++; return { status: 404, contentType: '', body: new Uint8Array() }; } });
  const signal = new AbortController().signal;
  const values = await Promise.all(Array.from({ length: 20 }, () => resolver.resolveAvatar('same@example.org', signal)));
  assert.ok(values.every(value => value === undefined));
  assert.equal(calls, 1);
  assert.equal(await resolver.resolveAvatar('same@example.org', signal, false), undefined);
  assert.equal(calls, 1);
});

test('expires negative cache entries after their TTL', async () => {
  let now = 0, calls = 0;
  const resolver = new RemoteAvatarResolver({
    negativeTtlMs: 50,
    now: () => now,
    request: async () => {
      calls++;
      return { status: 404, contentType: '', body: new Uint8Array() };
    },
  });
  const signal = new AbortController().signal;
  await resolver.resolveAvatar('missing@example.org', signal);
  await resolver.resolveAvatar('missing@example.org', signal);
  assert.equal(calls, 1);
  now = 51;
  await resolver.resolveAvatar('missing@example.org', signal);
  assert.equal(calls, 2);
});

test('accepts only bounded raster images and falls back on malformed responses or timeout', async () => {
  const signal = new AbortController().signal;
  for (const response of [
    ok('text/html'),
    ok('image/svg+xml'),
    ok('image/png', Buffer.alloc(129 * 1024)),
    { status: 500, contentType: 'image/png', body: Buffer.from('error') },
  ]) {
    const resolver = new RemoteAvatarResolver({ request: async () => response, maxBytes: 128 * 1024 });
    assert.equal(await resolver.resolveAvatar('person@example.org', signal), undefined);
  }

  let timeoutAborted = false;
  const resolver = new RemoteAvatarResolver({
    timeoutMs: 15,
    request: (_url, requestSignal) => new Promise((_resolve, reject) => {
      requestSignal.addEventListener('abort', () => {
        timeoutAborted = true;
        reject(requestSignal.reason);
      }, { once: true });
    }),
  });
  assert.equal(await resolver.resolveAvatar('slow@example.org', signal), undefined);
  assert.equal(timeoutAborted, true);
});

test('caller cancellation aborts the fetch immediately', async () => {
  const controller = new AbortController();
  let requestAborted = false;
  let startRequest!: () => void;
  const started = new Promise<void>(resolve => { startRequest = resolve; });
  const resolver = new RemoteAvatarResolver({ request: (_url, signal) => new Promise((_resolve, reject) => {
    startRequest();
    signal.addEventListener('abort', () => {
      requestAborted = true;
      reject(signal.reason);
    }, { once: true });
  }) });
  const pending = resolver.resolveAvatar('person@example.org', controller.signal);
  await started;
  controller.abort(new Error('cancelled'));
  await assert.rejects(pending, /cancelled/);
  assert.equal(requestAborted, true);
});

test('limits concurrency to four and keeps the memory cache bounded', async () => {
  let active = 0, peak = 0;
  let calls = 0;
  const resolver = new RemoteAvatarResolver({
    maxEntries: 5,
    request: async () => {
      calls++;
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 2));
      active--;
      return ok();
    },
  });
  const signal = new AbortController().signal;
  await Promise.all(Array.from({ length: 12 }, (_, i) => resolver.resolveAvatar(`${i}@example.org`, signal)));
  assert.equal(peak, 4);
  assert.equal(resolver.cacheSize, 5);
  await resolver.resolveAvatar('0@example.org', signal);
  assert.equal(calls, 13);
});

test('memory cache obeys its byte limit as well as its entry limit', async () => {
  const resolver = new RemoteAvatarResolver({ maxCacheBytes: 1, request: async () => ok() });
  await resolver.resolveAvatar('person@example.org', new AbortController().signal);
  assert.equal(resolver.cacheSize, 0);
});

test('persists a bounded remote cache in extension storage', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'remote-avatars-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const resolver = new RemoteAvatarResolver({
    storageDirectory: directory,
    maxEntries: 2,
    request: async () => ok(),
  });
  const signal = new AbortController().signal;
  for (const email of ['one@example.org', 'two@example.org', 'three@example.org']) {
    await resolver.resolveAvatar(email, signal);
  }

  const cache = join(directory, 'remote-avatars.json');
  const contents = await readFile(cache, 'utf8');
  assert.ok(Buffer.byteLength(contents) <= 10 * 1024 * 1024);
  assert.equal(JSON.parse(contents).entries.length, 2);
  assert.ok((await stat(cache)).isFile());
  assert.equal(resolver.cacheSize, 2);
  let requests = 0;
  const restored = new RemoteAvatarResolver({ storageDirectory: directory, request: async () => {
    requests++;
    return ok();
  } });
  assert.match(await restored.resolveAvatar('three@example.org', signal) ?? '', /^data:image\/png;base64,/);
  assert.equal(requests, 0);
});
