import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as git from '../src/gitProcess';
import { resolveAvatars } from '../src/localAvatars';

test('invalid contacts never reach Git', async t => {
  const lookup = t.mock.method(git, 'gitText', async () => '');
  await resolveAvatars('.', [
    { author: 'Unknown' },
    { author: 'Injected\nName', email: 'a@example.org' },
    { author: 'Author', email: 'a@example.org>' },
    { author: 'a'.repeat(1024), email: 'b' },
  ], new AbortController().signal);
  assert.equal(lookup.mock.callCount(), 0);
});

test('mailmap skips incomplete batches and resolves duplicate contacts together without config', async t => {
  const rows = Array.from({ length: 257 }, (_, i) => ({
    author: 'Author', email: i + '@example.org', avatarName: '',
  }));
  rows.push({ ...rows[256] });
  const batches: string[] = [];
  t.mock.method(git, 'gitText', async (...[, args, options]: Parameters<typeof git.gitText>) => {
    if (args[0] === 'config') throw new Error('No local config');
    batches.push(String(options?.input));
    return batches.length === 1 ? 'Incomplete <a@example.org>\n' : 'Canonical <256@example.org>\n';
  });

  await resolveAvatars('.', rows, new AbortController().signal);
  assert.equal(batches.length, 2);
  assert.equal(batches[0], rows.slice(0, 256).map(row => 'Author <' + row.email + '>\n').join(''));
  assert.equal(batches[1], 'Author <256@example.org>\n');
  assert.ok(rows.slice(0, 256).every(row => row.avatarName === ''));
  assert.deepEqual(rows.slice(256).map(row => row.avatarName), ['Canonical', 'Canonical']);
});

test('Git failures preserve initials while cancellation propagates its reason', async t => {
  t.mock.method(git, 'gitText', async () => { throw new Error('Git unavailable'); });
  const rows = [{ author: 'Original', email: 'a@example.org' }];
  const controller = new AbortController();
  await resolveAvatars('.', rows, controller.signal);
  assert.deepEqual(rows, [{ author: 'Original', email: 'a@example.org' }]);

  const reason = new Error('Cancelled');
  controller.abort(reason);
  await assert.rejects(resolveAvatars('.', rows, controller.signal), error => error === reason);
});

test('canonical email resolves a bounded local avatar and ignores traversal', async t => {
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(require('node:os').tmpdir(), 'avatars-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  await writeFile(join(dir, 'image.png'), 'local');
  t.mock.method(git, 'gitText', async () => 'Canonical <canonical@example.org>\n');
  for (const file of ['image.png', '../image.png']) {
    const row = {author:'Alias', email:'alias@example.org', avatarUri:''};
    await resolveAvatars('.', [row], new AbortController().signal, {
      directories:[dir], mapping:{'canonical@example.org':file}, uri:path => path
    });
    assert.equal(row.avatarUri, file === 'image.png' ? join(dir,file) : '');
  }
});
