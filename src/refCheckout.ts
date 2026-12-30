import type * as vscode from 'vscode';
import { randomUUID } from 'node:crypto';
import { detectOperation, gitDirectory } from './gitOperation';
import { localDirectory } from './changelists';
import { Shelf, isShelfConflict } from './shelf';
import { gitText, GitError, notifyConflicts } from './gitProcess';
import { GitService } from './gitService';
import { t } from './l10n';

/** Sidebar targets are complete names relative to their own namespace. */
export function sidebarRef(kind: unknown, target: unknown): string {
  if (typeof target !== 'string' || !target) throw new Error(t('Missing checkout ref'));
  switch (kind) {
    case 'local': return 'refs/heads/' + target;
    case 'remote': return 'refs/remotes/' + target;
    case 'tags': return 'refs/tags/' + target;
    default: throw new Error(t('Unknown checkout ref type'));
  }
}

export async function checkoutRef(window: typeof vscode.window, git: GitService, ref: string, refresh?: () => Promise<void>) {
  const checkout = (target: string, name?: string) => smartCheckout(window, git,
    force => {
      if (!target.startsWith('refs/')) return git.action('checkout', target, undefined, force);
      if (force) return git.checkoutRef(target, name, true);
      return name ? git.checkoutRef(target, name) : git.checkoutRef(target);
    }, refresh, name ?? target.replace(/^refs\/[^/]+\//, ''));
  const remote = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(ref);
  if (!remote) return checkout(ref);

  const [, remoteName, branch] = remote;
  if (!await git.hasLocalBranch(branch)) return checkout(ref, branch);

  const choice = await window.showQuickPick([
    { label: t('Switch to local branch {0}', branch), create: false },
    { label: t('Create a new branch tracking {0}/{1}', remoteName, branch), create: true }
  ], { placeHolder: t('Local branch {0} already exists', branch) });
  if (!choice) return;
  if (!choice.create) return checkout('refs/heads/' + branch);
  const name = await window.showInputBox({
    prompt: t('New local branch tracking {0}/{1}', remoteName, branch),
    value: branch,
    validateInput: async value => {
      if (!value || value.startsWith('-')) return t('Enter a valid branch name');
      if (await git.hasLocalBranch(value)) return t('Branch {0} already exists', value);
      return undefined;
    }
  });
  if (name) return checkout(ref, name);
}

export async function commitCheckoutTarget(window: typeof vscode.window, git: GitService, hash: string) {
  const branches = (await git.refs())
    .filter(ref => ref.hash === hash && /^refs\/(heads|remotes)\//.test(ref.name))
    .map(ref => ref.name).sort();
  if (branches.length < 2) return branches[0] ?? hash;

  const items = branches.map(target => ({
    label: target.replace(/^refs\/[^/]+\//, ''),
    description: target.startsWith('refs/heads/') ? t('Local') : t('Remote'),
    target
  }));
  return (await window.showQuickPick([
    ...items, { label: t('Detached HEAD ({0})', hash.slice(0, 8)), target: hash }
  ]))?.target;
}

export async function smartCheckout(window: typeof vscode.window, git: GitService, checkout: (force?: boolean) => Promise<void>,
  refresh: () => Promise<void> = async () => {}, target = 'HEAD') {
  try { await checkout(); return true; }
  catch (error) {
    if (!(error instanceof GitError) || !/would be (?:overwritten|removed) by (?:checkout|switch)/i.test(error.stderr)) throw error;
  }
  const directory = await gitDirectory(git);
  const head = async () => (await gitText(git.repository, ['rev-parse', '--symbolic-full-name', 'HEAD'])) + await git.headHash();
  const before = await head();
  const smart = t('Smart Checkout'), force = t('Force Checkout');
  const choice = await window.showWarningMessage(t('Local changes block checkout of {0}.', target), {
    modal: true, detail: t('Smart Checkout shelves and restores changes, including untracked files. Force Checkout discards tracked changes and deletes obstructing untracked files.')
  }, smart, force);
  if (choice !== smart && choice !== force) return false;
  if (await detectOperation(git, directory) || before !== await head())
    throw new Error(t('HEAD changed or a Git operation is active. Finish it and retry.'));
  if (choice === force) { await checkout(true); return true; }

  const signal = new AbortController().signal;
  const shelf = await Shelf.open(git, await localDirectory(git));
  const entry = await shelf.createAll(t('Smart checkout before switching to {0}', target), signal);
  const restore = async (rollback: boolean) => {
    if ((rollback && before !== await head()) || await detectOperation(git, directory) || (await git.status()).length)
      throw new Error(t('Repository changed. Restore changes manually from shelf “{0}” in Changes Plus → Shelf.', entry.name));
    try {
      const merged = await shelf.unshelve(entry.id, undefined, true, signal);
      if (merged) void window.showInformationMessage(t('Three-way merge staged the result and kept shelf “{0}” in Changes Plus → Shelf.', entry.name));
    } catch (error) {
      if (isShelfConflict(error) && (await git.unmergedPaths()).length) await notifyConflicts(git.repository);
      throw new Error(t('{0} Shelf “{1}” retained in Changes Plus → Shelf.', String(error), entry.name));
    }
  };
  try {
    if ((await git.status()).length || before !== await head() || await detectOperation(git, directory))
      throw new Error(t('Repository changed after shelving. Shelf “{0}” retained in Changes Plus → Shelf.', entry.name));
    try { await checkout(); }
    catch (error) {
      await restore(true);
      throw error;
    }
    await restore(false);
  } finally { await refresh(); }
  return true;
}

export async function smartUpdate(window: typeof vscode.window, git: GitService, update: () => Promise<'autostash-conflict' | void>) {
  try { return await update(); }
  catch (error) {
    if (!(error instanceof GitError) || !/would be (?:overwritten|removed) by (?:merge|checkout|switch|rebase)|unstaged changes|index contains uncommitted changes|not uptodate/i.test(error.stderr)) throw error;
    if (!await withSmartStash(window, git, update)) throw error;
  }
}

async function withSmartStash(window: typeof vscode.window, git: GitService, retry: () => Promise<unknown>) {
  // stash internally uses pathspec magic to clean the saved untracked files.
  const run = (...args: string[]) => gitText(git.repository, args, { env: { LC_ALL: 'C', GIT_LITERAL_PATHSPECS: '0' } });
  const directory = await gitDirectory(git);
  const head = () => run('rev-parse', '--symbolic-full-name', 'HEAD').then(async ref => ref + await git.headHash());
  const before = await head();
  const action = t('Smart Update');
  if (await window.showWarningMessage(t('Local changes block the update. Stash them, update and restore them?'),
    { modal: true, detail: t('Includes untracked files. Conflicts leave the stash available for recovery.') }, action) !== action) return false;
  if (await detectOperation(git, directory) || before !== await head())
    throw new Error(t('HEAD changed or a Git operation is active. Finish it and retry.'));

  const marker = action + ' ' + randomUUID();
  await run('stash', 'push', '--include-untracked', '-m', marker);
  const [stash, subject] = (await run('stash', 'list', '-1', '--format=%H%x00%s')).trim().split('\0');
  if (!subject?.endsWith(marker)) throw new Error(t('Could not confirm the temporary stash. Check git stash list.'));
  try {
    if ((await git.status()).length || before !== await head()) throw new Error(t('Repository changed after stashing.'));
    try { await retry(); }
    finally {
      if (await detectOperation(git, directory)) throw new Error(t('Finish the Git operation before restoring local changes.'));
      try { await run('stash', 'apply', '--index', stash); }
      catch (error) {
        // An index patch can fail before Git attempts a three-way merge.
        if ((await git.status()).length || !(error instanceof GitError) || !/without --index/.test(error.stderr)) throw error;
        await run('stash', 'apply', stash);
        throw new Error(t('Restored changes without staging. Check the index against the saved stash.'));
      }
    }
  } catch (error) {
    throw new Error(t('{0} Stash {1} retained. Inspect it with git stash show before recovery.', String(error), stash));
  }
  if ((await run('rev-parse', 'refs/stash')).trim() === stash) await run('stash', 'drop', 'stash@{0}');
  return true;
}
