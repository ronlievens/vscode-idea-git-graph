import type * as vscode from 'vscode';
import { errorMessage, GitRepository } from './gitApi';
import { GitService } from './gitService';
import { t } from './l10n';

type Api = Pick<typeof vscode, 'window' | 'workspace' | 'ProgressLocation'>;

export function autoStashEnabled(workspace: typeof vscode.workspace, root: vscode.Uri): boolean {
  const config = workspace.getConfiguration('git', root);
  // VS Code can supply its own default even when the user has never set autoStash.
  const setting = config.inspect?.<boolean>('autoStash');
  if (!setting) return config.get<boolean>('autoStash', true);
  return setting.workspaceFolderValue ?? setting.workspaceValue ?? setting.globalValue ?? true;
}

function warnRestoreConflict(api: Pick<Api, 'window'>, operation: string): void {
  void api.window.showWarningMessage(t('{0} completed, but restoring local changes caused conflicts. Git preserved the autostash in `git stash list`. Resolve the conflicts in Source Control.', operation));
}

export async function rebaseBranch(api: Pick<Api, 'workspace' | 'window'>, git: GitService, root: vscode.Uri, target: string): Promise<void> {
  const result = await git.rebaseBranch(target, autoStashEnabled(api.workspace, root));
  if (result === 'autostash-conflict') warnRestoreConflict(api, t('Rebase'));
}

export async function pullWithSettings(api: Pick<Api, 'workspace' | 'window'>, git: GitService, root: vscode.Uri): Promise<boolean> {
  const strategy = api.workspace.getConfiguration('ideaGitGraph', root).get<string>('updateProject.strategy', 'rebase');
  const result = await git.pullUpstream(strategy, autoStashEnabled(api.workspace, root));
  if (result !== 'autostash-conflict') return true;
  warnRestoreConflict(api, t('Pull'));
  return false;
}

export async function updateProject(api: Api, repository: GitRepository, refreshGraph: () => Promise<void> | undefined): Promise<void> {
  const git = new GitService(repository.rootUri.fsPath);
  const { branch, upstream } = await git.trackingBranch();
  if (!branch) {
    void api.window.showWarningMessage(t('HEAD is detached. Check out a branch before updating the project.'));
    return;
  }
  if (!upstream) {
    void api.window.showWarningMessage(t('Branch "{0}" has no upstream. Set its tracking branch before updating the project.', branch));
    return;
  }

  try {
    const updated = await api.window.withProgress(
      { location: api.ProgressLocation.Notification, title: t('Updating project...') },
      () => pullWithSettings(api, git, repository.rootUri));
    if (updated) api.window.setStatusBarMessage(t('Project updated'), 3000);
  } catch (error) {
    void api.window.showErrorMessage(t('Update Project failed. Resolve any conflicts or inspect the Git output below.\n{0}', errorMessage(error)));
  } finally {
    // A failed pull may have fetched refs or left conflicts in the worktree.
    try { await repository.status(); }
    finally { await refreshGraph(); }
  }
}
