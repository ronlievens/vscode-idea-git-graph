import { assemblePatch, patchLimit, notifyConflicts, GitError, runGit } from './gitProcess';
import { isHash, isRepositoryPath } from './validation';
import { t } from './l10n';

export type ChangeScope = 'all' | 'staged' | 'unstaged';
type ApplyMode = 'plain' | '3way' | 'reject';

// Explicit prefixes keep patches applicable when diff.noprefix or diff.mnemonicPrefix is set.
const diffOptions = ['--binary', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'];

/** Mail-formatted patches for the given commits, oldest first. */
export async function commitsPatch(repository: string, hashes: string[], signal?: AbortSignal): Promise<Buffer> {
  if (!hashes.length || !hashes.every(isHash)) throw new Error(t('Expected full commit hashes'));
  const ordered = (await runGit(repository, ['rev-list', '--no-walk', '--reverse', '--topo-order', ...new Set(hashes), '--'], { signal })).toString().trim().split('\n');
  const patches: Buffer[] = [];
  let remaining = patchLimit;
  for (const hash of ordered) {
    // format-patch silently skips a merge and emits an older commit instead.
    const parents = (await runGit(repository, ['rev-list', '--parents', '-n', '1', hash], { signal })).toString().trim().split(' ');
    if (parents.length > 2) throw new Error(t('Merge commits are not supported'));
    const before = remaining;
    await runGit(repository, ['format-patch', '--stdout', '--no-signature', ...diffOptions, '-1', hash], {
      signal, maxBytes: remaining,
      binary(chunk) { remaining -= chunk.length; patches.push(chunk); },
      onTruncate() { throw new RangeError('Patch exceeds 32 MiB'); }
    });
    if (before === remaining) throw new Error(t('Cannot create a patch for commit {0}', hash));
  }
  return assemblePatch(patches, signal);
}

export async function localChanges(repository: string): Promise<{ tracked: boolean; untracked: boolean; conflicted: boolean }> {
  const lines = (await runGit(repository, ['status', '--porcelain=v1', '--untracked-files=normal'])).toString().split('\n').filter(Boolean);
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
    try { await runGit(repository, ['rev-parse', '--verify', '-q', 'HEAD']); base.push('HEAD'); }
    catch (error) {
      if (!(error instanceof GitError) || error.code !== 1) throw error;
      // No commits yet: compare the working tree with the empty tree.
      base.push((await runGit(repository, ['mktree'])).toString().trim());
    }
  }
  return runGit(repository, ['diff', ...diffOptions, ...base, '--']);
}

/** Rejects when the file is not a patch that Git can read. */
export async function checkPatch(repository: string, file: string): Promise<void> {
  const stats = await runGit(repository, ['apply', '--numstat', '-z', '--', file]);
  for (const row of stats.toString().split('\0')) {
    if (!row) continue;
    const path = row.replace(/^[0-9-]+\t[0-9-]+\t/, '');
    if (!isRepositoryPath(path) || path.split('/').some(part => part.toLowerCase() === '.git'))
      throw new Error(t('Invalid path'));
  }
}

/** A plain apply changes nothing on failure; 3way and reject can leave a partial result. */
export async function applyPatch(repository: string, file: string, mode: ApplyMode = 'plain'): Promise<void> {
  if (!['plain', '3way', 'reject'].includes(mode)) throw new Error(t('Invalid patch mode'));
  await checkPatch(repository, file);
  await runGit(repository, ['apply', ...(mode === 'plain' ? [] : [`--${mode}`]), '--', file]);
}

export async function applyPatchAutomatically(repository: string, file: string) {
  if ((await localChanges(repository)).conflicted) throw new Error(t('Resolve existing conflicts first.'));
  try {
    await applyPatch(repository, file);
    return 'plain';
  } catch (error) {
    if (!(error instanceof GitError) || error.code !== 1) throw error;
  }
  // Probe before writing. Never retry a real three-way merge that changed the index.
  try {
    await runGit(repository, ['apply', '--check', '--3way', '--', file]);
  } catch (error) {
    if (!(error instanceof GitError) || error.code !== 1) throw error;
    try { await applyPatch(repository, file, 'reject'); }
    catch (reject) {
      if (!(reject instanceof GitError)) throw reject;
      throw new Error(t('Parts of the patch may have been applied. Check the working tree and .rej files.\n{0}', reject.message));
    }
    return 'reject';
  }
  try {
    await applyPatch(repository, file, '3way');
    return '3way';
  } catch (error) {
    if (!(await localChanges(repository)).conflicted) throw error;
    await notifyConflicts(repository);
    return 'conflicts';
  }
}
