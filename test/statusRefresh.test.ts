import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { GitService } from '../src/gitService';
import * as gitApi from '../src/gitApi';

test('reading Git status does not trigger a VS Code repository refresh', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-status-refresh-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const api = gitApi as { getGitRepository: typeof gitApi.getGitRepository };
  const original = api.getGitRepository;
  let refreshes = 0;
  api.getGitRepository = async () => ({ status: async () => { refreshes++; } } as any);
  t.after(() => { api.getGitRepository = original; });
  assert.deepEqual(await new GitService(dir).status(), []);
  assert.equal(refreshes, 0);
});