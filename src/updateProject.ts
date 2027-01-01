import { readdir } from 'node:fs/promises';
import { gitText } from './gitProcess';
import { isArgument } from './validation';
import { smartUpdate } from './refCheckout';
import { publishedWarning } from './published';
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
  const head = await git.headHash();
  const upstream = await git.revision(target);
  const warning = await publishedWarning(git.repository, head, upstream);
  const proceed = t('Rebase');
  if (warning && await api.window.showWarningMessage(warning, { modal: true }, proceed) !== proceed) return;
  if (await git.headHash() !== head || await git.revision(target) !== upstream) throw new Error(t('Branch changed while awaiting confirmation'));
  const result = await smartUpdate(api.window, git, () => git.rebaseBranch(target, autoStashEnabled(api.workspace, root)));
  if (result === 'autostash-conflict') warnRestoreConflict(api, t('Rebase'));
}

export async function pullWithSettings(api: Pick<Api, 'workspace' | 'window'>, git: GitService, root: vscode.Uri, override?: string): Promise<boolean> {
  const strategy = override ?? api.workspace.getConfiguration('ideaGitGraph', root).get<string>('updateProject.strategy', 'rebase');
  const result = await smartUpdate(api.window, git, () => git.pullUpstream(strategy, autoStashEnabled(api.workspace, root)));
  if (result !== 'autostash-conflict') return true;
  warnRestoreConflict(api, t('Pull'));
  return false;
}

export async function updateProject(api: Api, repository: GitRepository, refreshGraph: () => Promise<void> | undefined, strategy?: string): Promise<void> {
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
      async () => {
        const success = await pullWithSettings(api, git, repository.rootUri, strategy);
        if (success && api.workspace.getConfiguration('ideaGitGraph', repository.rootUri).get<boolean>('updateProject.submodules', false) === true)
          await git.updateSubmodules();
        return success;
      });
    if (updated) api.window.setStatusBarMessage(t('Project updated'), 3000);
  } catch (error) {
    void api.window.showErrorMessage(t('Update Project failed. Resolve any conflicts or inspect the Git output below.\n{0}', errorMessage(error)));
  } finally {
    // A failed pull may have fetched refs or left conflicts in the worktree.
    try { await repository.status(); }
    finally { await refreshGraph(); }
  }
}

export async function updateWorkspace(api: Api, repositories: GitRepository[], refresh: () => Promise<void> | undefined) {
  const results: string[] = [];
  let updated = 0;
  await api.window.withProgress({
    location: api.ProgressLocation.Notification, title: t('Updating project...'), cancellable: true
  }, async (progress, token) => {
    for (const repository of repositories) {
      const { rootUri } = repository;
      if (token.isCancellationRequested) break;
      progress.report({ message: `${results.length + 1}/${repositories.length} · ${rootUri.fsPath}` });
      const git = new GitService(rootUri.fsPath);
      let result: string;
      try {
        const { branch, upstream } = await git.trackingBranch();
        if (!branch) result = t('Skipped (detached HEAD)');
        else if (!upstream) result = t('Skipped (no upstream)');
        else {
          const strategy = api.workspace.getConfiguration('ideaGitGraph', rootUri).get<string>('updateProject.strategy', 'rebase');
          const conflict = await smartUpdate(api.window, git, () => git.pullUpstream(strategy, autoStashEnabled(api.workspace, rootUri)));
          if (conflict) result = t('Autostash conflicts. Resolve in Source Control. The stash was kept.');
          else {
            if (api.workspace.getConfiguration('ideaGitGraph', rootUri).get<boolean>('updateProject.submodules', false) === true)
              await git.updateSubmodules();
            updated++;
            result = t('Updated ({0})', strategy);
          }
        }
      } catch (error) {
        result = t('Failed: {0}', errorMessage(error).slice(0, 500));
      }
      try { await repository.status(); }
      catch (error) { result += t(' · Status refresh failed: {0}', errorMessage(error)); }
      results.push(`${rootUri.fsPath} — ${result}`);
      progress.report({ increment: 100 / repositories.length });
    }
  });
  if (results.length < repositories.length) results.push(t('Cancelled. Remaining repositories were skipped.'));
  try { await refresh(); }
  catch (error) { results.push(t('Graph refresh failed: {0}', errorMessage(error))); }
  const title = t('Update Project · {0}/{1} repositories updated', updated, repositories.length);
  const options = { modal: true, detail: results.join('\n') };
  if (updated === repositories.length) void api.window.showInformationMessage(title, options);
  else void api.window.showWarningMessage(title, options);
}

export type WorkspaceAction = 'checkout' | 'fetch' | 'pull' | 'rebase' | 'preview';
type Snapshot = {root:string; head:string; branch:string};
export type Recovery = { before:Snapshot; after:Snapshot };

export function diverged(ahead = 0, behind = 0) { return ahead > 0 && behind > 0; }

async function snapshot(root: string, signal: AbortSignal, clean: boolean): Promise<Snapshot> {
  const read = async (...args:string[]) => (await gitText(root,args,{signal})).trim();
  const branch = await read('branch','--show-current');
  if (clean) {
    if (!branch) throw Error(t('Detached HEAD'));
    if (await gitText(root,['status','--porcelain','-z','--ignore-submodules=none'],{signal,maxBytes:1}))
      throw Error(t('Commit or stash local changes first.'));
    const dir = await read('rev-parse','--absolute-git-dir');
    const markers = await readdir(dir);
    if (markers.some(name => /^(rebase-apply|rebase-merge|sequencer|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_LOG)$/.test(name)))
      throw Error(t('Finish the current Git operation first.'));
  }
  return {root,branch,head:await read('rev-parse','--verify','HEAD')};
}

export async function recoverWorkspace({before,after}: Recovery, signal: AbortSignal) {
  const current = await snapshot(before.root,signal,true);
  if (current.head !== after.head || current.branch !== after.branch)
    throw Error(t('Repository changed. Recovery cancelled.'));
  if (before.branch !== after.branch) {
    const tip = await gitText(before.root,['rev-parse','--verify','refs/heads/'+before.branch],{signal});
    if (tip.trim() !== before.head) throw Error(t('Previous branch has moved.'));
    await gitText(before.root,['switch','--no-guess','--no-overwrite-ignore','--',before.branch],{signal});
  } else await gitText(before.root,['reset','--keep',before.head],{signal});
}

export async function coordinateRoots(roots:string[], action: WorkspaceAction, branch:string, signal:AbortSignal,
  report:(root:string,phase:string)=>void, recover:(step:Recovery)=>Promise<void>) {
  const plans: Snapshot[] = [], completed: Recovery[] = [];
  const clean = action !== 'fetch' && action !== 'preview';
  let active = '';
  try {
    for (const root of new Set(roots)) {
      active = root;
      report(root,t('Preflight'));
      const before = await snapshot(root,signal,clean);
      if (action === 'checkout') {
        if (!isArgument(branch)) throw Error(t('Invalid branch'));
        await gitText(root,['check-ref-format','refs/heads/'+branch],{signal});
        await gitText(root,['show-ref','--verify','--quiet','refs/heads/'+branch],{signal});
        const trees = await gitText(root,['worktree','list','--porcelain','-z'],{signal});
        if (branch !== before.branch && trees.split('\0').includes('branch refs/heads/'+branch))
          throw Error(t('Branch already checked out in another worktree.'));
      } else if (action === 'pull' || action === 'rebase') {
        await gitText(root,['rev-parse','--verify','@{upstream}'],{signal});
      }
      plans.push(before);
    }
    for (const before of plans) {
      active = before.root;
      report(active,action);
      const current = await snapshot(active,signal,clean);
      if (before.head !== current.head || before.branch !== current.branch) throw Error(t('Repository changed.'));
      const args = action === 'checkout' ? ['switch','--no-guess','--no-overwrite-ignore','--',branch] :
        action === 'preview' ? ['push','--dry-run','--porcelain','--no-verify'] :
        action === 'fetch' ? ['fetch'] : ['pull',action === 'pull' ? '--ff-only' : '--rebase','--no-autostash'];
      const output = await gitText(active,args,{signal});
      if (clean) {
        const after = await snapshot(active,new AbortController().signal,false);
        if (after.head !== before.head || after.branch !== before.branch) completed.push({before,after});
      }
      report(active,output.trim() || t('Completed'));
    }
  } catch (error) {
    const failures = [active + ' · ' + errorMessage(error)];
    for (const step of completed.reverse()) {
      try { await recover(step); }
      catch (failure) { failures.push(step.before.root + ' · ' + errorMessage(failure)); }
    }
    throw Error(failures.join('\n'));
  }
}
