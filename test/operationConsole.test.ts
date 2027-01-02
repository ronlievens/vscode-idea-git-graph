import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { detectOperationState, operationItems, previewGitCommand } from '../src/operationConsole';

test('operation console detects sentinel states and previews flags', async () => {
  const gitDir = await mkdtemp(join(tmpdir(), 'igg-operation-'));
  try {
    await mkdir(join(gitDir, 'rebase-merge'));
    assert.equal(await detectOperationState(gitDir), 'REBASE');
    const items = operationItems('REBASE', ['--autostash']);
    assert.ok(items.some(item => item.label.includes('Continue Rebase')));
    assert.equal(previewGitCommand('rebase', ['--continue'], ['--autostash']), 'git rebase --continue --autostash');
  } finally { await rm(gitDir, { recursive: true, force: true }); }
});
