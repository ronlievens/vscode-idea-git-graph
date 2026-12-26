import { publishedWarning } from './published';
import { readFile, writeFile, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import type * as vscode from 'vscode';
import { gitText } from './gitProcess';
import { GitService } from './gitService';
import { detectOperation, gitDirectory } from './gitOperation';
import { executeCommitAction, RebaseEditStopped } from './commitActions';
import { isHash } from './validation';
import { t } from './l10n';

async function cleanBranch(git: GitService) {
  const run = (...args: string[]) => gitText(git.repository, args);
  const branch = (await run('symbolic-ref', '-q', 'HEAD').catch(() => '')).trim();
  if (!branch.startsWith('refs/heads/')) throw new Error(t('Check out a local branch first.'));
  if ((await run('rev-parse', '--is-shallow-repository')).trim() !== 'false')
    throw new Error(t('Fetch the full history before rewriting commits.'));
  if (await run('status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none'))
    throw new Error(t('A clean working tree and index are required.'));
  if (await detectOperation(git, await gitDirectory(git))) throw new Error(t('Another Git operation is in progress'));
  return branch.slice(11);
}

export async function linearCommit(git: GitService, hash: string) {
  if (!isHash(hash)) throw new Error(t('Invalid revision'));
  const branch = await cleanBranch(git);
  const head = await git.headHash();
  const run = (...args: string[]) => gitText(git.repository, args);
  const parents = (await run('rev-list', '--parents', '-1', hash)).trim().split(' ');
  if (parents.length !== 2) throw new Error(t('Select a non-root commit with exactly one parent.'));
  await run('merge-base', '--is-ancestor', hash, head).catch(() => { throw new Error(t('Select a commit on the current branch.')); });
  if (await run('rev-list', '--merges', '-1', hash + '..' + head)) throw new Error(t('Merge commits are not supported'));
  return { branch, head, parent: parents[1] };
}

async function recover(git: GitService, refresh: () => Promise<void>, error: unknown, guidance: string): Promise<never> {
  const state = await detectOperation(git, await gitDirectory(git));
  if (state?.conflicts.length) await (await import('./mergePanel')).openMergePanel(git, state, refresh);
  throw new Error(guidance + '\n' + String(error));
}

export async function moveCommit(window: typeof vscode.window, git: GitService, hash: string, refresh: () => Promise<void>) {
  const { branch, head, parent } = await linearCommit(git, hash);
  const run = (...args: string[]) => gitText(git.repository, args);
  const unpublished = async () => {
    if (await publishedWarning(git.repository, hash))
      throw new Error(t('This commit is already on a remote-tracking branch. Moving published commits is blocked because rewriting them requires git push --force-with-lease.'));
  };
  await unpublished();
  const refs = await run('for-each-ref', '--format=%(refname:strip=2)%00%(objectname)', 'refs/heads');
  const choices = refs.trim().split('\n').map(line => {
    const [label, tip] = line.split('\0');
    return { label, tip };
  }).filter(item => item.label !== branch);
  const choice = await window.showQuickPick([{ label: t('Create New Branch...'), tip: '' }, ...choices],
    { placeHolder: t('Move {0} from {1} to…', hash.slice(0, 8), branch) });
  if (!choice) return;
  const destination = choice.tip ? choice.label : await window.showInputBox({ prompt: t('New branch at {0}', parent.slice(0, 8)) });
  if (!destination) return;
  if (choice.tip && await run('merge-base', '--is-ancestor', hash, choice.tip).then(() => true, () => false))
    throw new Error(t('The destination already contains the commit.'));
  const move = t('Move Commit');
  if (await window.showWarningMessage(t('Cherry-pick {0} onto {1} and rewrite {2} to remove it?', hash.slice(0, 8), destination, branch),
    { modal: true, detail: t('Original tip for recovery: {0}', head) }, move) !== move) return;
  const checkSource = async () => {
    if (await cleanBranch(git) !== branch || await git.headHash() !== head) throw new Error(t('Source branch changed. Retry the move.'));
    await unpublished();
  };
  await checkSource();
  if (choice.tip) await git.checkoutRef('refs/heads/' + destination);
  else await git.checkoutRecovery(parent, destination);
  if (await cleanBranch(git) !== destination || await git.headHash() !== (choice.tip || parent))
    throw new Error(t('Destination changed. Source branch left intact.'));
  try { await run('cherry-pick', hash); }
  catch (error) {
    return recover(git, refresh, error, t('Source {0} is unchanged. Finish or abort the cherry-pick on {1}. After continuing, drop the original manually.', branch, destination));
  }
  try {
    const copy = await git.headHash();
    if (await cleanBranch(git) !== destination || copy === (choice.tip || parent)) throw new Error(t('Destination changed.'));
    await git.checkoutRef('refs/heads/' + branch);
    await checkSource();
    await executeCommitAction(git.repository, { type: 'drop', target: hash }, async () => {
      await checkSource();
      if (await git.revision('refs/heads/' + destination) !== copy) throw new Error(t('Destination changed.'));
      return true;
    });
  } catch (error) {
    await recover(git, refresh, error, t('Copy saved on {0}. Check {1} before retrying removal. Original tip: {2}', destination, branch, head));
  }
}

export async function splitCommit(window: typeof vscode.window, git: GitService, hash: string) {
  const { branch, head, parent } = await linearCommit(git, hash);
  const run = (...args: string[]) => gitText(git.repository, args);
  const commits = (await run('rev-list', '--reverse', parent + '..' + head)).trim().split('\n');
  const action = t('Split Commit');
  try {
    await executeCommitAction(git.repository, { type: 'interactiveRebase', upstream: parent,
      steps: commits.map(commit => ({ commit, action: commit === hash ? 'edit' : 'pick' })) }, async (_, warning) => {
      if (await window.showWarningMessage(warning + t('Split {0} and rewrite later commits on {1}?', hash.slice(0, 8), branch),
        { modal: true, detail: t('Original tip for recovery: {0}', head) }, action) !== action) return false;
      if (await cleanBranch(git) !== branch || await git.headHash() !== head) throw new Error(t('Branch changed while awaiting confirmation'));
      return true;
    });
    return false;
  } catch (error) {
    if (!(error instanceof RebaseEditStopped)) throw error;
  }
  const dir = join(await gitDirectory(git), 'rebase-merge');
  const stopped = (await readFile(join(dir, 'stopped-sha'), 'utf8')).trim();
  if (stopped !== hash || await git.headHash() !== hash || (await git.status()).length)
    throw new Error(t('Unexpected rebase stop. Review the worktree and run git rebase --abort to retry.'));
  await run('reset', '--mixed', 'HEAD^');
  await writeFile(join(dir, 'idea-graph-split'), hash, { flag: 'wx', mode: 0o600 });
  return true;
}

export async function continueSplit(git: GitService, refresh: () => Promise<void>) {
  const dir = join(await gitDirectory(git), 'rebase-merge');
  const marker = join(dir, 'idea-graph-split');
  const run = (...args: string[]) => gitText(git.repository, args);
  const hash = await readFile(marker, 'utf8').catch(() => '');
  if (!isHash(hash) || (await readFile(join(dir, 'stopped-sha'), 'utf8')).trim() !== hash ||
      (await run('rev-parse', '--abbrev-ref', 'HEAD')).trim() !== 'HEAD') throw new Error(t('No split is paused in this repository.'));
  const head = await git.headHash();
  const range = hash + '^..' + head;
  const count = Number(await run('rev-list', '--count', range));
  const pending = await git.status();
  if (!count || pending.some(file => file.workingTree !== ' ') || (!pending.length && count < 2))
    throw new Error(t('Commit the first part in Changes Plus, then stage or commit all remaining changes.'));
  await run('merge-base', '--is-ancestor', hash + '^', head);
  const tree = (await run('rev-parse', hash + '^{tree}')).trim();
  if (await run('rev-list', '--merges', '-1', range) || await git.stagedTree() !== tree || await git.headHash() !== head)
    throw new Error(t('The split must reproduce the original files. Review your staged changes.'));
  if (pending.length) await run('commit', '-C', hash);
  if ((await run('rev-parse', 'HEAD^{tree}')).trim() !== tree || (await git.status()).length)
    throw new Error(t('Files changed during commit. Review before continuing.'));
  await unlink(marker);
  try { await git.resolveOperation('rebase', 'continue'); }
  catch (error) { await recover(git, refresh, error, t('Split committed. Finish or abort the remaining rebase.')); }
}
