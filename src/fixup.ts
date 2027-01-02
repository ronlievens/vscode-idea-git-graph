import { chooseMergeMode } from './rebasePlan';
import { publishedWarning } from './published';
import * as vscode from 'vscode';
import { detectOperation, gitDirectory } from './gitOperation';
import { gitText } from './gitProcess';
import { GitService } from './gitService';
import { t } from './l10n';
import { openMergePanel } from './mergePanel';
import { isHash } from './validation';

export async function autosquashMode(root: string, target: string, signal?: AbortSignal) {
  if (!isHash(target)) throw new Error(t('Expected full commit hashes'));
  const merges = await gitText(root, ['rev-list', '--merges', '-1', target + '..HEAD'], { signal });
  return merges.trim() ? chooseMergeMode(vscode.window) : 'preserve' as const;
}

export async function fixupAndAutosquash(git: GitService, targetCommitHash: string) {
  if (await detectOperation(git, await gitDirectory(git)))
    throw new Error(t('Finish the current Git operation before creating a fixup.'));
  const { executeCommitAction } = await import('./commitActions');
  const proceed = t('Autosquash');
  const mode = await autosquashMode(git.repository, targetCommitHash);
  if (!mode) return false;
  return executeCommitAction(git.repository, { mode, type: 'fixupAndAutosquash', target: targetCommitHash },
    async message => await vscode.window.showWarningMessage(message, { modal: true }, proceed) === proceed);
}

export async function pickFixup(git: GitService, signal: AbortSignal) {
  if (await detectOperation(git, await gitDirectory(git, signal), signal))
    throw new Error(t('Finish the current Git operation before creating a fixup.'));
  const head = await git.headHash(signal);
  if (!head) throw new Error(t('No commits to fix up.'));
  const log = await gitText(git.repository, ['log', '--no-show-signature', '--first-parent', '--no-merges',
    '-100', '--format=%H%x00%P%x00%s%x00%an%x00%ar', head, '--'], { signal });
  const items = log.trimEnd().split('\n').map(line => {
    const [hash, parent, subject, author, date] = line.split('\0');
    return { label: hash.slice(0, 8) + ' ' + subject, description: author + ' · ' + date, hash, parent, head };
  }).filter(item => isHash(item.hash) && (!item.parent || isHash(item.parent)));
  if (!items.length) throw new Error(t('No commits to fix up.'));
  return vscode.window.showQuickPick(items, { placeHolder: t('Choose a commit to fix up'), matchOnDescription: true });
}

export async function offerAutosquash(git: GitService, target: { head: string; parent: string; hash: string },
  signal: AbortSignal, refresh: () => Promise<void>) {
  const root = git.repository;
  const head = await git.headHash(signal);
  if (!head || (await gitText(root, ['rev-parse', 'HEAD^'], { signal })).trim() !== target.head) return;
  const mode = await autosquashMode(root, target.hash, signal);
  if (!mode) return;
  const proceed = t('Autosquash');
  const warning = await publishedWarning(root, target.hash);
  if (await vscode.window.showWarningMessage(warning + t('Fixup created. Rewrite history from {0} and autosquash matching commits?', target.hash.slice(0, 8)),
    { modal: true }, proceed) !== proceed) return;
  if (head !== await git.headHash(signal))
    throw new Error(t('HEAD or the working tree changed. Autosquash cancelled.'));
  try {
    await gitText(root, ['-c', 'rebase.updateRefs=false', 'rebase', '-i', '--autosquash', '--autostash',
      mode === 'preserve' ? '--rebase-merges' : '--no-rebase-merges',
      ...(target.parent ? [target.parent] : ['--root'])], { signal, env: { GIT_SEQUENCE_EDITOR: 'true', GIT_EDITOR: 'true' } });
  } catch (error) {
    if (signal.aborted) return;
    const state = await detectOperation(git, await gitDirectory(git, signal), signal);
    if (!state?.conflicts.length) throw error;
    await openMergePanel(git, state, refresh);
  }
}
