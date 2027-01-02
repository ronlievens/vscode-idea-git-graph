import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PatchPager } from '../src/patchPager';

test('patch pager indexes hunks and reads random slices', async () => {
  const root = await mkdtemp(join(tmpdir(), 'igg-patch-'));
  try {
    const file = join(root, 'patch.diff');
    const patch = 'diff --git a/a b/a\n@@ -1 +1 @@\n-old\n+new\n';
    await writeFile(file, patch);
    const pager = await PatchPager.open(file);
    assert.deepEqual(pager.hunks, [patch.indexOf('@@')]);
    assert.equal(await pager.read(patch.indexOf('@@'), '@@ -1 +1 @@'.length), '@@ -1 +1 @@');
    await pager.dispose();
  } finally { await rm(root, { recursive: true, force: true }); }
});
