import { recoveryState, resolveWithUndo } from '../reflogUndo';
import { editorGuard, redoPlan, restoreRedo } from '../reflogUndo';
import { idleMaintenance } from '../repositoryInfo';
import { createPgpKeysPanel } from '../pgpKeysPanel';
import { continueSplit } from '../historyEdit';
import { confirmForcePush, showPushDialog } from '../pushDialog';
import { undoLastAction, showReflog } from '../reflog';
import { worktreeAction } from '../worktrees';
import * as vscode from 'vscode';
import { CommitDetailsCache } from '../commitDetailsCache';
import { GitService } from '../gitService';
import { errorMessage, getGitApi, getGitRepositories, getGitRepository, GitRepository } from '../gitApi';
import { createRefActions } from '../refActions';
import { updateProject, updateWorkspace } from '../updateProject';
import { t } from '../l10n';
import { applyPatchAutomatically, changesPatch, ChangeScope, checkPatch, localChanges } from '../patches';
import { sep } from 'node:path';
import { revisionUri } from '../revisionUri';

const patchFilters = { Patch: ['patch', 'diff'] };

export async function pickRepository(source?: vscode.SourceControl): Promise<GitRepository | undefined> {
  if (source?.rootUri) {
    if (source.rootUri.scheme !== 'file') return;
    return getGitRepository(source.rootUri.fsPath);
  }
  const repositories = (await getGitRepositories()).filter(repository => repository.rootUri.scheme === 'file');
  if (!repositories.length) { void vscode.window.showWarningMessage(t('Open a local repository with the built-in Git extension enabled.')); return undefined; }
  return repositories.length === 1 ? repositories[0] : (await vscode.window.showQuickPick(repositories.map(repository => ({ label: vscode.workspace.asRelativePath(repository.rootUri), description: repository.rootUri.fsPath, repository })), { placeHolder: t('Choose a repository') }))?.repository;
}

export async function pickPatchDestination(defaultUri?: vscode.Uri): Promise<vscode.Uri | undefined> {
  return vscode.window.showSaveDialog({ ...(defaultUri ? { defaultUri } : {}), filters: patchFilters, saveLabel: t('Save patch') });
}

export async function savePatch(destination: vscode.Uri, patch: Buffer): Promise<void> {
  await vscode.workspace.fs.writeFile(destination, patch);
  const open = t('Open File');
  if (await vscode.window.showInformationMessage(t('Patch saved to {0}', destination.fsPath), open) === open) await vscode.window.showTextDocument(destination);
}

async function createChangesPatch(repository: GitRepository): Promise<void> {
  const root = repository.rootUri.fsPath;
  const changes = await localChanges(root);
  if (changes.conflicted) throw new Error(t('Resolve merge conflicts before creating a patch'));
  if (!changes.tracked) {
    void vscode.window.showInformationMessage(changes.untracked ? t('Only untracked files have changed. Stage them to include them in a patch.') : t('The working tree is clean; there is nothing to create a patch from.'));
    return;
  }
  const scope = await vscode.window.showQuickPick<{ label: string; scope: ChangeScope }>([
    { label: t('All changes'), scope: 'all' }, { label: t('Staged changes'), scope: 'staged' }, { label: t('Unstaged changes'), scope: 'unstaged' },
  ], { placeHolder: t('Changes to include (untracked files are not included)') });
  if (!scope) return;
  const patch = await changesPatch(root, scope.scope);
  if (!patch.length) { void vscode.window.showInformationMessage(t('There are no changes of this kind.')); return; }
  const destination = await pickPatchDestination(vscode.Uri.joinPath(repository.rootUri, 'changes.patch'));
  if (destination) await savePatch(destination, patch);
}

async function applyPatchFile(repository: GitRepository): Promise<void> {
  const root = repository.rootUri.fsPath;
  const source = (await vscode.window.showOpenDialog({ canSelectMany: false, defaultUri: repository.rootUri, filters: patchFilters, openLabel: t('Apply Patch') }))?.[0];
  if (!source) return;
  await checkPatch(root, source.fsPath);
  if (vscode.workspace.textDocuments.some(document => document.isDirty && document.uri.scheme === 'file' && document.uri.fsPath.startsWith(root + sep))) throw new Error(t('Save or close unsaved files before applying changes'));
  const result = await applyPatchAutomatically(root, source.fsPath);
  if (result === 'conflicts') {
    void vscode.window.showWarningMessage(t('Patch applied with conflicts. Resolve them before committing.'));
    return;
  }
  void vscode.window.showInformationMessage(t('Patch applied.'));
}

export async function openComparison(git: GitService, hash: string, base: string, details?: CommitDetailsCache, signal?: AbortSignal) {
  const diff = details ? (await details.load(hash, base, signal)).diff : await git.diff(hash, base, { patch: false, signal });
  if (!diff.files.length) {
    void vscode.window.showInformationMessage(t('No differences between these revisions.'));
    return;
  }
  const resources = diff.files.map(file => [
    vscode.Uri.joinPath(vscode.Uri.file(git.repository), file.path),
    revisionUri(vscode.Uri, git.repository, file.status.startsWith('A') ? '' : base, file.originalPath || file.path),
    revisionUri(vscode.Uri, git.repository, file.status.startsWith('D') ? '' : hash, file.path)
  ]);
  await vscode.commands.executeCommand('vscode.changes', t('Changes ({0} ↔ {1})', base.slice(0, 7), hash.slice(0, 7)), resources);
}

interface RepositoryCommands {
  readonly service: GitService | undefined;
  refreshGraph(): Promise<void> | undefined;
  refreshRepository(repo: GitRepository): Promise<void>;
  updateIndicator(repo: GitRepository): void;
  openGraph(requested?: GitRepository, source?: vscode.SourceControl): Promise<void>;
}

export function registerRepositoryCommands(context: vscode.ExtensionContext, graph: RepositoryCommands) {
  const { refreshRepository, updateIndicator, openGraph } = graph;
  context.subscriptions.push(vscode.commands.registerCommand('ideaGit.writeCommitGraph', async () => {
    const repository = await pickRepository();
    if (!repository) return;
    const git = new GitService(repository.rootUri.fsPath);
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, cancellable: true,
      title: t('Update commit graph') }, async (_, token) => {
        const controller = new AbortController();
        const listener = token.onCancellationRequested(() => controller.abort());
        try {
          await idleMaintenance(controller.signal, () => false);
          await git.writeCommitGraph(controller.signal);
        } catch (error) {
          if (!controller.signal.aborted) throw error;
        } finally { listener.dispose(); }
      });
  }));
  const continuing = new Set<string>();
  repositoryCommand('nextConflict', async git => (await import('../mergePanel')).navigateConflict(git, 1));
  repositoryCommand('previousConflict', async git => (await import('../mergePanel')).navigateConflict(git, -1));
  repositoryCommand('continueSplit', async (git, refresh) => {
    if (continuing.has(git.repository)) return;
    continuing.add(git.repository);
    try { await continueSplit(git, refresh); }
    finally { continuing.delete(git.repository); await refresh(); }
  });
  function repositoryCommand(id: string, run: (git: GitService, refresh: () => Promise<void>) => Promise<unknown>) {
    context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.' + id, async (source?: vscode.SourceControl) => {
      try {
        if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
        const active = vscode.window.activeTextEditor?.document.uri;
        const editorRoot = (id === 'nextConflict' || id === 'previousConflict') && active?.scheme === 'file'
          ? (await getGitApi())?.getRepository(active)?.rootUri.fsPath : undefined;
        const root = source?.rootUri?.fsPath || editorRoot || graph.service?.repository;
        const repo = root ? await getGitRepository(root) : await pickRepository();
        if (!repo) return;
        await run(new GitService(repo.rootUri.fsPath), () => refreshRepository(repo));
      } catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
    }));
  }
  async function pushForce(repo: GitRepository, selected?: string) {
    const git = new GitService(repo.rootUri.fsPath);
    const branch = selected ?? (await git.trackingBranch()).branch;
    const dest = branch && await git.pushDestination(undefined, branch);
    if (!dest || dest.remote === '.') throw new Error(t('Select a local branch with a remote upstream.'));
    const target = dest.ref.slice('refs/heads/'.length);
    if (!await confirmForcePush(repo.rootUri, branch, dest.remote, target)) return;
    const button = t('Force Push');
    try {
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: button }, () => git.pushCommit(dest, branch));
    } finally { await refreshRepository(repo); }
  }
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.pushForce', async (source?: vscode.SourceControl) => {
    if (!vscode.workspace.isTrusted) return;
    try {
      const repo = source?.rootUri ? await getGitRepository(source.rootUri.fsPath) : await pickRepository();
      if (repo) await pushForce(repo);
    } catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
  }));
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.pushDialog', async (source?: vscode.SourceControl) => {
    if (!vscode.workspace.isTrusted) return;
    try {
      const root = source?.rootUri?.fsPath ?? graph.service?.repository;
      const repo = root ? await getGitRepository(root) : await pickRepository();
      if (repo) await showPushDialog(new GitService(repo.rootUri.fsPath), () => refreshRepository(repo));
      else if (root && vscode.workspace.workspaceFolders?.some(folder => folder.uri.fsPath === root))
        await showPushDialog(new GitService(root), async () => { await vscode.commands.executeCommand('ideaGitGraph.refreshChangesPlus'); });
    } catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
  }));
  repositoryCommand('undoLastAction', undoLastAction);
  async function redoAction(git: GitService, refresh: () => Promise<void>) {
    const plan = redoPlan(git);
    if (!plan) throw Error(t('No Git action available to redo.'));
    const redo = t('Redo');
    const detail = [git.repository, plan.branch, plan.deleted ? 'git branch -D -- ' + plan.deleted :
      'git reset --keep ' + plan.target].join('\n');
    if (await vscode.window.showWarningMessage(t('Redo Last Git Action'), {modal:true, detail}, redo) !== redo) return;
    await restoreRedo(git, plan, editorGuard(git));
    await refresh();
  }
  repositoryCommand('redoLastAction', redoAction);
  repositoryCommand('recoveryTimeline', async (git, refresh) => {
    const state = await recoveryState(git);
    const operation = state.operation;
    const items = operation && operation !== 'bisect'
      ? [{ label: t('Continue'), action: 'continue' }, { label: t('Abort'), action: 'abort' }]
      : [{ label: t('Undo Last Git Action'), action: 'undo' },
        ...(redoPlan(git) ? [{ label: t('Redo Last Git Action'), action: 'redo' }] : [])];
    const choice = await vscode.window.showQuickPick([...items,
      ...state.done.map(step => ({ label: '$(check) ' + step, action: '' })),
      ...state.todo.map(step => ({ label: '$(clock) ' + step, action: '' }))], {
      title: state.label, placeHolder: t('Original HEAD: {0} · {1} completed · {2} remaining', state.original, state.done.length, state.todo.length)
    });
    if (!choice?.action) return;
    if (choice.action === 'undo') return undoLastAction(git, refresh);
    if (choice.action === 'redo') return redoAction(git, refresh);
    if (!operation || operation === 'bisect') return;
    if (choice.action === 'abort' && await vscode.window.showWarningMessage(t('Abort {0} and discard conflict resolutions?', operation),
      {modal:true}, t('Abort')) !== t('Abort')) return;
    if (JSON.stringify(await recoveryState(git)) !== JSON.stringify(state)) throw Error(t('Operation changed. Refresh and retry.'));
    editorGuard(git)();
    if (state.split && choice.action === 'continue') return continueSplit(git, refresh);
    await resolveWithUndo(git, operation, choice.action === 'abort' ? 'abort' : 'continue', refresh);
    await refresh();
  });
  repositoryCommand('showReflog', (git, refresh) => showReflog(git, refresh, openComparison));
  repositoryCommand('addWorktree', worktreeAction);
  repositoryCommand('manageRemotes', (git, refresh) => createRefActions(git, refresh).run('remoteManage'));
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.stash', async (source?: vscode.SourceControl) => {
    if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage(t('IDEA Git requires a trusted workspace.')); return; }
    try {
      if (source && !source.rootUri) return;
      const repository = await pickRepository(source);
      if (!repository) return;
      await createRefActions(new GitService(repository.rootUri.fsPath), () => { updateIndicator(repository); return repository.status(); }).run('stash');
    } catch (error) { void vscode.window.showErrorMessage(t('Cannot open Git repository: {0}', String(error))); }
  }));

  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.coordinate', async () => {
    if (!vscode.workspace.isTrusted) return;
    const { workspaceBranchLabel } = await import('../branchPopup');
    const roots = (await getGitRepositories()).filter(repo => repo.rootUri.scheme === 'file');
    const selected = await vscode.window.showQuickPick(roots.map(repo => ({
      label: repo.rootUri.fsPath, description: workspaceBranchLabel(repo), repo, picked: true
    })), {canPickMany:true, title:t('Workspace repositories')});
    if (!selected?.length) return;
    const action = await vscode.window.showQuickPick((['checkout','fetch','pull','rebase','preview'] as const)
      .map((id,i) => ({id,label:['Checkout Branch','Fetch','Pull (fast-forward only)','Pull with Rebase','Push Preflight'][i]})));
    if (!action) return;
    const branch = action.id === 'checkout' ? await vscode.window.showInputBox({prompt:t('Local branch name')}) : '';
    if (branch === undefined) return;
    await (await import('../multiRepo')).workspaceOperation(vscode,selected.map(item => item.repo),action.id,branch);
    await graph.refreshGraph();
  }));
  const updating = new Set<string>();
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.updateProject', async (source?: vscode.SourceControl) => {
    if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage(t('IDEA Git requires a trusted workspace.')); return; }
    try {
      const selected = source?.rootUri ? await pickRepository(source) : undefined;
      const repos = source?.rootUri ? (selected ? [selected] : [])
        : (await getGitRepositories()).filter(repo => repo.rootUri.scheme === 'file');
      if (!repos.length) { void vscode.window.showWarningMessage(t('No Git repository available.')); return; }
      const roots = repos.map(repo => repo.rootUri.fsPath);
      if (roots.some(root => updating.has(root))) {
        vscode.window.setStatusBarMessage(t('Project update already in progress'), 3000);
        return;
      }
      roots.forEach(root => updating.add(root));
      try {
        if (repos.length > 1) await updateWorkspace(vscode, repos, () => graph.refreshGraph());
        else await updateProject(vscode, repos[0], () => graph.service?.repository === roots[0] ? graph.refreshGraph() : undefined);
      } finally {
        roots.forEach(root => updating.delete(root));
        repos.forEach(repo => updateIndicator(repo));
      }
    } catch (error) { void vscode.window.showErrorMessage(t('Cannot update project: {0}', errorMessage(error))); }
  }));
  let keys: ReturnType<typeof createPgpKeysPanel> | undefined;
  context.subscriptions.push({ dispose: () => keys?.panel.dispose() });
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.openPgpKeys', async (source?: vscode.SourceControl) => {
    if (!vscode.workspace.isTrusted) return;
    try {
      const repo = await pickRepository(source);
      if (!repo) return;
      const path = repo.rootUri.fsPath;
      if (keys) return keys.reveal(path);
      keys = createPgpKeysPanel(vscode, context, path, async message => {
        if (message.state !== 'done' || !keys) return;
        const selected = keys.repository;
        await keys.refresh();
        const current = await getGitRepository(selected);
        if (current) await refreshRepository(current);
      });
      keys.panel.onDidDispose(() => { keys = undefined; });
    } catch (error) { void vscode.window.showErrorMessage(t('Git action failed: {0}', errorMessage(error))); }
  }));
  for (const [command, run] of [['applyPatch', applyPatchFile], ['createPatch', createChangesPatch]] as const) {
    context.subscriptions.push(vscode.commands.registerCommand(`ideaGitGraph.${command}`, async (source?: vscode.SourceControl) => {
      if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage(t('IDEA Git requires a trusted workspace.')); return; }
      try {
        const repository = await pickRepository(source);
        if (!repository) return;
        try { await run(repository); }
        finally {
          if (command === 'applyPatch') await refreshRepository(repository);
        }
      } catch (error) { void vscode.window.showErrorMessage(t('Git action failed: {0}', errorMessage(error))); }
    }));
  }
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.open', (source?: vscode.SourceControl) => openGraph(undefined, source)));
  return { pushForce };
}
