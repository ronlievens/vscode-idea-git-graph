import * as vscode from 'vscode';
import { BranchPins } from './branchSidebar';
import { mergeDialog } from './commandPreview';
import { openComparison } from './commands/repository';
import type { GitRepository } from './gitApi';
import { gitText } from './gitProcess';
import { GitService } from './gitService';
import { t } from './l10n';
import { showPushDialog } from './pushDialog';
import { checkoutRef, smartCheckout } from './refCheckout';
import { createRefActions, deleteBranchWithUndo } from './refActions';
import { revisionUri } from './revisionUri';
import { diverged, rebaseBranch, updateProject } from './updateProject';
import { isArgument, isRepositoryPath } from './validation';
import { worktreeAction } from './worktrees';

async function workingDiff(git: GitService, hash: string) {
  const raw = await gitText(git.repository, ['diff', '--name-status', '--no-renames', '-z', hash, '--']);
  const parts = raw.split('\0'), resources = [];
  for (let i = 0; i < parts.length - 1; i += 2) {
    const status = parts[i], path = parts[i+1];
    if (!isRepositoryPath(path)) throw new Error(t('Invalid path'));
    const uri = vscode.Uri.joinPath(vscode.Uri.file(git.repository), path);
    const revision = (id: string) => revisionUri(vscode.Uri, git.repository, id, path);
    resources.push([uri, revision(status === 'A' ? '' : hash), status === 'D' ? revision('') : uri]);
  }
  if (!resources.length) { void vscode.window.showInformationMessage(t('No file differences.')); return; }
  await vscode.commands.executeCommand('vscode.changes', t('Working Tree ↔ {0}', hash.slice(0, 8)), resources);
}

export async function popupAction(repo: GitRepository, action: unknown, target: unknown,
  refresh: () => Promise<void>, focus: (repo: GitRepository) => Promise<void>, pins: BranchPins) {
  if (!vscode.workspace.isTrusted || !isArgument(target)) return;
  const git = new GitService(repo.rootUri.fsPath);
  const root = git.repository;
  const local = target.startsWith('refs/heads/');
  const name = target.slice(11);
  const confirm = async (message: string) =>
    await vscode.window.showWarningMessage(message, { modal:true, detail:root }, t('Continue')) === t('Continue');
  if (target !== 'HEAD') {
    if (!/^refs\/(heads|tags|remotes)\//.test(target)) return;
    await gitText(root, ['show-ref','--verify','--',target]);
  }
  if (action === 'commit') return focus(repo);
  if (action === 'push' && (local || target === 'HEAD')) return showPushDialog(git, refresh, local ? name : undefined);
  if (action === 'worktree') return worktreeAction(git, refresh);
  if (action === 'compare') return openComparison(git, await git.revision(target), await git.revision('HEAD'));
  if (action === 'workingDiff') return workingDiff(git, await git.revision(target));
  const current = await git.trackingBranch();
  if (action === 'update') {
    if (local && current.branch !== name) {
      const dest = await git.pushDestination(undefined, name);
      if (!dest || !dest.ref.startsWith('refs/heads/') || !isArgument(dest.remote)) throw new Error(t('No upstream configured.'));
      if (!await confirm(t('Fast-forward {0} from {1}/{2}?', name, dest.remote, dest.ref.slice(11)))) return;
      // No force flag. Git refuses divergent updates and branches checked out in worktrees.
      try { await gitText(root, ['fetch','--no-tags','--',dest.remote,dest.ref + ':' + target]); }
      finally { await refresh(); }
      return;
    }
    const strategy = await vscode.window.showQuickPick(['Merge','Rebase'], { title:t('Update Project'), placeHolder:current.branch });
    if (strategy) await updateProject(vscode, repo, refresh, strategy.toLowerCase());
    return;
  }
  try {
    switch (action) {
      case 'fetchAll':
        await gitText(root, ['fetch','--all']);
        break;
      case 'newBranch': {
        const branch = await vscode.window.showInputBox({ prompt:t('Name for new branch'), title:root });
        if (!branch || !isArgument(branch)) return;
        if ((await gitText(root,['check-ref-format','--branch',branch])).trim() !== branch) throw new Error(t('Invalid branch'));
        const hash = await git.revision(target);
        await smartCheckout(vscode.window, git, async force => {
          await gitText(root,['checkout',...(force ? ['--force'] : []),'-b',branch,hash,'--']);
        }, refresh, branch);
        break;
      }
      case 'revision': {
        const value = await vscode.window.showInputBox({ prompt:t('Tag, commit hash or revision'), title:root });
        if (!value || !isArgument(value)) return;
        const hash = await git.revision(value);
        if (await confirm(t('Check out {0} with detached HEAD?', hash)))
          await smartCheckout(vscode.window, git, async force => {
            await gitText(root, ['switch', ...(force ? ['--force'] : []), '--detach','--',hash]);
          }, refresh, value);
        break;
      }
      case 'checkoutRebase': {
        if (!current.branch || !/^refs\/(heads|remotes)\//.test(target)) return;
        const base = await git.revision('HEAD');
        if (await confirm(t('Check out {0} and rebase it onto {1}?', target, current.branch)) &&
            await checkoutRef(vscode.window,git,target,refresh)) await rebaseBranch(vscode,git,repo.rootUri,base);
        break;
      }
      case 'rebase':
        if (await confirm(t('Rebase the current branch onto {0}?',target))) await rebaseBranch(vscode,git,repo.rootUri,target);
        break;
      case 'merge': {
        const ref = await git.integrationTarget(target);
        const flags = await mergeDialog(ref);
        if (flags !== undefined) await git.action('merge',ref,flags);
        break;
      }
      case 'rename': {
        if (!local) return;
        const next = await vscode.window.showInputBox({ prompt:t('Rename branch {0}',name), value:name });
        if (next && next !== name) {
          await git.renameBranch(name,next);
          await pins.rename(target,'refs/heads/' + next);
        }
        break;
      }
      case 'delete':
        if (local && name !== current.branch && await confirm(t('Delete branch {0}?',name)))
          await deleteBranchWithUndo(git,name,undefined,refresh);
        else if (target.startsWith('refs/remotes/'))
          await createRefActions(git,refresh).run('deleteRemoteBranch',target.slice(13));
        break;
    }
  } finally { await refresh(); }
}

export function workspaceBranchLabel(repo: GitRepository) {
  const head = repo.state.HEAD;
  return (head?.name ?? t('Detached HEAD')) + (diverged(head?.ahead,head?.behind)
    ? ' · ' + t('Diverged') + ' ↑' + head?.ahead + ' ↓' + head?.behind : '');
}
