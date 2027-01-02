import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runGit } from '../src/rebaseEditor';

test('rebase editor contains no synchronous child-process calls', () => {
  const source = readFileSync(join(__dirname, '../../src/rebaseEditor.ts'), 'utf8');
  assert.doesNotMatch(source, /\b(?:execFileSync|spawnSync)\b/);
});

test('rebase git process rejects an aborted signal', async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    runGit(process.execPath, ['-e', 'setTimeout(() => {}, 1000)'], { signal: controller.signal }),
    error => error instanceof Error
  );
});
