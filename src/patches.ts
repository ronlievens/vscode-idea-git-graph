import { spawn } from 'node:child_process';
import { GitError } from './gitService';
import { t } from './l10n';

export type ChangeScope = 'all' | 'staged' | 'unstaged';
export type ApplyMode = 'plain' | '3way' | 'reject';

// Explicit prefixes keep patches applicable when diff.noprefix or diff.mnemonicPrefix is set.
const diffOptions = ['--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'];

/** Output stays binary: patches can contain content that is not UTF-8. */
function run(repository: string, args: string[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: repository, shell: false, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
    const output: Buffer[] = [], errors: Buffer[] = [];
    child.stdout.on('data', chunk => output.push(chunk));
    child.stderr.on('data', chunk => errors.push(chunk));
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(Buffer.concat(output)) : reject(new GitError(args, code, Buffer.concat(errors).toString('utf8'))));
    child.stdin.on('error', () => {});
    child.stdin.end();
  });
}

/** Mail-formatted patches for the given commits, oldest first. Hashes must be validated by the caller. */
export async function commitsPatch(repository: string, hashes: string[]): Promise<Buffer> {
  const ordered = (await run(repository, ['rev-list', '--no-walk', '--reverse', '--topo-order', ...new Set(hashes)])).toString().trim().split('\n');
  const patches: Buffer[] = [];
  for (const hash of ordered) {
    // format-patch silently skips a merge and emits an older commit instead.
    const parents = (await run(repository, ['rev-list', '--parents', '-n', '1', hash])).toString().trim().split(' ');
    if (parents.length > 2) throw new Error(t('Merge commits are not supported'));
    const patch = await run(repository, ['format-patch', '--stdout', '--no-signature', ...diffOptions, '-1', hash]);
    if (!patch.length) throw new Error(t('Cannot create a patch for commit {0}', hash));
    patches.push(patch);
  }
  return Buffer.concat(patches);
}

export async function localChanges(repository: string): Promise<{ tracked: boolean; untracked: boolean; conflicted: boolean }> {
  const lines = (await run(repository, ['status', '--porcelain=v1', '--untracked-files=normal'])).toString().split('\n').filter(Boolean);
  return {
    tracked: lines.some(line => !line.startsWith('??')),
    untracked: lines.some(line => line.startsWith('??')),
    conflicted: lines.some(line => /^(DD|AU|UD|UA|DU|AA|UU) /.test(line)),
  };
}

/** Patch of tracked local changes; untracked files are not included. */
export async function changesPatch(repository: string, scope: ChangeScope): Promise<Buffer> {
  const base: string[] = scope === 'staged' ? ['--cached'] : [];
  if (scope === 'all') {
    try { await run(repository, ['rev-parse', '--verify', '-q', 'HEAD']); base.push('HEAD'); }
    catch (error) {
      if (!(error instanceof GitError) || error.code !== 1) throw error;
      // No commits yet: compare the working tree with the empty tree.
      base.push((await run(repository, ['mktree'])).toString().trim());
    }
  }
  return run(repository, ['diff', ...diffOptions, ...base, '--']);
}

/** Rejects when the file is not a patch that Git can read. */
export async function checkPatch(repository: string, file: string): Promise<void> {
  await run(repository, ['apply', '--numstat', '--', file]);
}

/** A plain apply changes nothing on failure; 3way and reject can leave a partial result. */
export async function applyPatch(repository: string, file: string, mode: ApplyMode = 'plain'): Promise<void> {
  // A rejected apply can rewrite unchanged files, leaving stale stat data for --3way.
  if (mode === '3way') await run(repository, ['status', '--porcelain=v2', '-z', '-uno']);
  await run(repository, ['apply', ...(mode === 'plain' ? [] : [`--${mode}`]), '--', file]);
}
