import { resolveWithUndo } from './reflogUndo';
import { bisectMenu, runBisect, ShowCommit } from './bisectActions';
import { openMergePanel } from './mergePanel';
import * as vscode from 'vscode';
import { invalidateRepositoryPaths, errorMessage, getGitApi, GitRepository } from './gitApi';
import { detectOperation, gitDirectory, OperationState } from './gitOperation';
import { GitService } from './gitService';
import { t } from './l10n';

type Action = 'tool' | 'dashboard' | 'open' | 'continue' | 'skip' | 'abort';

async function resolveOperation(repo: GitRepository, git: GitService, state: OperationState, refresh: () => Promise<void>, show: ShowCommit) {
  const { operation, conflicts } = state;
  if (operation === 'bisect') {
    const items: { label: string; action: typeof bisectMenu[number]['action'] | 'dashboard' }[] = [...bisectMenu];
    if (conflicts.length) items.push({ label: t('Conflicts Dashboard'), action: 'dashboard' });
    const choice = await vscode.window.showQuickPick(items, { title: state.label, placeHolder: git.repository });
    if (!choice) return;
    if (choice.action === 'dashboard') return openMergePanel(git, state, refresh);
    return runBisect(repo, choice.action, undefined, refresh, show);
  }
  const items: { label: string; action: Action }[] = [];
  if (conflicts.length) items.push({ label: t('Open Conflicted Files'), action: 'open' });
  if (conflicts.length) items.push({ label: t('Open in Merge Editor'), action: 'tool' });
  items.push({ label: t('Conflicts Dashboard'), action: 'dashboard' });
  if (operation) {
    const name = { rebase: t('Rebase'), 'cherry-pick': t('Cherry-pick'), merge: t('Merge'), revert: t('Revert') }[operation];
    items.push({ label: t('Continue {0}', name), action: 'continue' });
    if (operation !== 'merge') items.push({ label: t('Skip Commit'), action: 'skip' });
    items.push({ label: t('Abort {0}', name), action: 'abort' });
  }
  const choice = await vscode.window.showQuickPick(items, { title: state.label, placeHolder: git.repository });
  if (!choice) return;
  if (choice.action === 'open') {
    const paths = await vscode.window.showQuickPick(conflicts, { canPickMany: true, title: t('Open Conflicted Files') });
    for (const path of paths ?? []) await vscode.window.showTextDocument(vscode.Uri.joinPath(repo.rootUri, path), { preview: false });
    return;
  }
  if (choice.action === 'dashboard' || choice.action === 'tool') {
    const file = choice.action === 'tool' ? (conflicts.length === 1 ? conflicts[0]
      : await vscode.window.showQuickPick(conflicts, { title: choice.label })) : undefined;
    if (choice.action === 'dashboard' || file) await openMergePanel(git, state, refresh, file);
    return;
  }
  if (!operation) return;
  if (choice.action === 'abort' || choice.action === 'skip') {
    const proceed = choice.action === 'abort' ? t('Abort') : t('Skip Commit');
    if (await vscode.window.showWarningMessage(t('{0}?', choice.label), { modal: true, detail: git.repository }, proceed) !== proceed) return;
  }
  try { await resolveWithUndo(git, operation, choice.action, refresh); }
  finally { await refresh(); }
}

export function registerOperationIndicator(context: vscode.ExtensionContext, graphRoot: () => string | undefined, reload: () => Promise<void> | undefined, show: ShowCommit) {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  item.command = 'ideaGitGraph.resolveGitOperation';
  let api: Awaited<ReturnType<typeof getGitApi>>;
  let active: GitRepository | undefined;
  let directory: string | undefined;
  let request: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let reloadBisect = false;
  const listeners: vscode.Disposable[] = [];
  function reset() {
    request?.abort();
    clearTimeout(timer);
    reloadBisect = false;
    listeners.splice(0).forEach(listener => listener.dispose());
    directory = undefined;
    item.hide();
  }
  function schedule(uri?: vscode.Uri | void) {
    if (disposed) return;
    request?.abort();
    if (uri && /(?:BISECT_START|BISECT_LOG|[\\/]bisect[\\/][^\\/]+)$/.test(uri.fsPath)) reloadBisect = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
      void refresh(true);
      if (reloadBisect) {
        reloadBisect = false;
        void reload()?.catch(error => vscode.window.showErrorMessage(errorMessage(error)));
      }
    }, 100);
  }
  async function refresh(background = false) {
    const repo = active;
    if (!repo || disposed) return;
    request?.abort();
    request = new AbortController();
    const { signal } = request;
    const git = new GitService(repo.rootUri.fsPath);
    try {
      if (!directory) {
        const path = await gitDirectory(git, signal);
        if (signal.aborted) return;
        const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(path,
          '{index,BISECT_START,BISECT_LOG,refs/bisect/*,CHERRY_PICK_HEAD,MERGE_HEAD,REVERT_HEAD,rebase-merge,rebase-apply,rebase-merge/idea-graph-split,rebase-merge/msgnum,rebase-merge/end,rebase-apply/msgnum,rebase-apply/end}'));
        listeners.push(watcher, watcher.onDidCreate(schedule), watcher.onDidDelete(schedule), watcher.onDidChange(schedule));
        directory = path;
      }
      // Only a click needs the authoritative conflicted paths. A background
      // refresh needs just the count, which is already available in Git's state.
      const conflicts = background ? repo.state.mergeChanges?.map(change => change.uri.fsPath) : undefined;
      const state = await detectOperation(git, directory, signal, conflicts);
      if (signal.aborted) return;
      if (!state) { item.hide(); return; }
      const error = state.conflicts.length > 0;
      item.text = (state.operation === 'bisect' ? '$(search) ' : error ? '$(error) ' : '$(warning) ') + state.label;
      item.backgroundColor = new vscode.ThemeColor(error ? 'statusBarItem.errorBackground' : 'statusBarItem.warningBackground');
      item.command = state.split ? { command: 'ideaGitGraph.continueSplit', title: state.label, arguments: [repo] } : 'ideaGitGraph.resolveGitOperation';
      item.tooltip = state.split ? t('Commit the first part in Changes Plus, then stage the remainder and click to continue. {0}', git.repository) : git.repository;
      item.show();
      return state;
    } catch {
      if (!signal.aborted) item.hide();
    } finally {
      if (request?.signal === signal) request = undefined;
    }
  }
  function select(preferred?: GitRepository) {
    if (!api || disposed) return;
    const uri = vscode.window.activeTextEditor?.document.uri;
    const locals = api.repositories.filter(repo => repo.rootUri.scheme === 'file');
    const editor = uri && api.getRepository(uri);
    const root = graphRoot();
    const repo = preferred ?? locals.find(candidate => candidate.rootUri.fsPath === root)
      ?? locals.find(candidate => candidate.rootUri.fsPath === editor?.rootUri.fsPath) ?? locals[0];
    if (repo !== active) {
      reset();
      active = repo;
      if (repo) {
        listeners.push(repo.state.onDidChange(schedule));
        void refresh(true);
      }
    } else if (preferred) schedule();
  }
  context.subscriptions.push({ dispose() { disposed = true; reset(); } }, item,
    vscode.commands.registerCommand(item.command, async () => {
      const repo = active;
      if (!vscode.workspace.isTrusted) return;
      const state = await refresh();
      if (!repo || !state || repo !== active) return;
      try {
        await resolveOperation(repo, new GitService(repo.rootUri.fsPath), state, async () => {
          schedule();
          try { await repo.status(); }
          finally { await reload(); }
        }, show);
      } catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
    }));
  async function start() {
    api = await getGitApi();
    if (!api || disposed) return;
    const update = () => select();
    const changed = () => { invalidateRepositoryPaths(); select(); };
    context.subscriptions.push(api.onDidOpenRepository(changed), api.onDidCloseRepository(changed), vscode.window.onDidChangeActiveTextEditor(update));
    select();
  }
  if (vscode.workspace.isTrusted) void start();
  else context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(start));
  return select;
}
