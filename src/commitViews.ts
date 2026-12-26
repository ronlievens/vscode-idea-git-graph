import { join } from 'node:path';
import { changeIcons } from './changeIcons';
import { revisionUri } from './revisionUri';
import { syncTreeIndent } from './treeIndent';
import * as vscode from 'vscode';
import { checkCommit } from './commitChecks';
import { CommitDraft, CommitOptions } from './commitOptions';
import { changesPlusView, commitViewHtml } from './commitViewHtml';
import { errorMessage, getGitApi, GitRepository } from './gitApi';
import { BulkAction, GitService } from './gitService';
import { ChangeRow, compareChangePaths, changeRows, changePaths, repositoryRows } from './changesPlus';
import { pullWithSettings } from './updateProject';
import { isRecord, isRepositoryPath } from './validation';
import { lstat } from 'node:fs/promises';

type Repository = GitRepository | { rootUri: vscode.Uri; state: Pick<GitRepository['state'], 'HEAD'> };

function hasGitState(repo: Repository): repo is GitRepository {
  return 'indexChanges' in repo.state;
}

function isAdded(row: ChangeRow) {
  return row.status === 'A' || row.status === '?';
}

function diffTitle(row: ChangeRow) {
  return row.path + (row.staged ? ' (HEAD ↔ Index)' : ' (Working Tree)');
}

async function diffResources(repo: Repository, git: GitService, selected: ChangeRow[]) {
  const api = await getGitApi();
  if (!api) throw new Error('Git is unavailable.');
  const needsHead = selected.some(row => (row.staged && !isAdded(row)) || row.status === 'U');
  const head = needsHead ? repo.state.HEAD?.commit ?? await git.headHash() : '';
  return selected.map((row): [vscode.Uri, vscode.Uri, vscode.Uri] => {
    const uri = vscode.Uri.joinPath(repo.rootUri, row.path);
    const original = row.oldPath ?? row.path;
    const before = row.staged || isAdded(row) || row.status === 'U'
      ? revisionUri(vscode.Uri, git.repository, isAdded(row) ? '' : head, original)
      : api.toGitUri(row.oldPath ? vscode.Uri.joinPath(repo.rootUri, original) : uri, '');
    const after = row.status === 'D' ? revisionUri(vscode.Uri, git.repository, '', row.path)
      : row.staged ? api.toGitUri(uri, '') : uri;
    return [uri, before, after];
  });
}

async function destination(git: GitService, after: CommitOptions['after'], push: boolean) {
  if (after === 'none' && !push) return;
  if (after !== 'remote') {
    const upstream = await git.pushDestination();
    if (upstream) return upstream;
  }
  const names = await git.remoteNames();
  if (!names.length) throw new Error('Configure a remote before committing and pushing.');
  const remote = await vscode.window.showQuickPick(names, { title: 'Push current branch to remote' });
  return remote ? git.pushDestination(remote) : undefined;
}

export function registerCommitViews(context: vscode.ExtensionContext, refresh: (repo: GitRepository) => Promise<void>) {
  let view: vscode.WebviewView | undefined;
  let rows: ChangeRow[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let history: AbortController | undefined;
  const listeners: vscode.Disposable[] = [];
  const drafts = new Map<string, CommitDraft>();
  let repositories: Repository[] = [];
  let active: Repository | undefined;
  let listener: vscode.Disposable | undefined;
  let isLoading = false;
  const treeContext = 'ideaGitGraph.changesPlusTreeView';
  const treeKey = 'ideaGitGraph.changesPlusTree';
  let tree = context.workspaceState.get<boolean>(treeKey) ?? false;
  void vscode.commands.executeCommand('setContext', treeContext, tree);
  let started: Promise<void> | undefined;
  let disposed = false;

  function draftFor(root: string) {
    let draft = drafts.get(root);
    if (!draft) {
      draft = new CommitDraft(context.workspaceState, root);
      drafts.set(root, draft);
    }
    return draft;
  }

  let theme: Awaited<ReturnType<typeof changeIcons>>;
  let themeVersion = 0;
  function displayRows() {
    return tree ? [...rows].sort(compareChangePaths) : rows;
  }

  const visible = new Map<string, string>();
  const pending = new Set<string>();
  let diagnosticsTimer: ReturnType<typeof setTimeout> | undefined;
  let scan: AbortController | undefined;

  function problems(path: string) {
    let errors = 0, warnings = 0;
    for (const diagnostic of vscode.languages.getDiagnostics(vscode.Uri.file(path))) {
      if (diagnostic.severity === vscode.DiagnosticSeverity.Error) errors++;
      if (diagnostic.severity === vscode.DiagnosticSeverity.Warning) warnings++;
    }
    return { severity: errors ? 2 : warnings ? 1 : 0, problems: errors + warnings };
  }

  function resetDiagnostics() {
    clearTimeout(diagnosticsTimer);
    visible.clear();
    pending.clear();
  }

  function fileState(root: string) {
    resetDiagnostics();
    const folders = new Map<string, { icon?: string; severity: number }>();
    const badges = new Map<string, ReturnType<typeof problems>>();
    const files = displayRows().map(row => {
      const parts = row.path.split('/');
      const icon = theme?.icon(parts.pop()!);
      const path = join(root, row.path);
      visible.set(path, row.path);
      const badge = badges.get(path) ?? problems(path);
      badges.set(path, badge);
      let key = String(row.staged);
      if (tree) for (const part of parts) {
        key += '/' + part;
        const folder = folders.get(key) ?? { icon: theme?.icon(part, true), severity: 0 };
        folder.severity = Math.max(folder.severity, badge.severity);
        folders.set(key, folder);
      }
      return { ...row, icon, ...badge };
    });
    return { files, folders: Object.fromEntries(folders) };
  }

  function publish(includeMessage = false, includeFiles = false) {
    const root = active?.rootUri.fsPath ?? '';
    const draft = active && draftFor(root);
    const head = active?.state.HEAD;
    const state = {
      type: 'updateState', root, isLoading, tree, branch: head?.name, upstream: !!head?.upstream, ahead: head?.ahead ?? 0, behind: head?.behind ?? 0,
      repositories: repositories.map(repo => repo.rootUri.fsPath),
      options: draft?.options, ...(includeFiles && fileState(root)),
      message: includeMessage ? draft?.message : undefined
    };
    void view?.webview.postMessage(state);
  }

  async function reload(full = false) {
    clearTimeout(timer);
    if (!view || disposed) return;
    const repo = active;
    let next: ChangeRow[] = [];
    if (repo && hasGitState(repo)) next = repositoryRows(repo);
    else if (repo) {
      scan?.abort();
      scan = new AbortController();
      const { signal } = scan;
      next = changeRows(await new GitService(repo.rootUri.fsPath).status(true, signal));
      if (signal.aborted || repo !== active) return;
    }
    const changed = full || rows.length !== next.length || next.some((row, i) => {
      const old = rows[i];
      return row.path !== old.path || row.oldPath !== old.oldPath || row.status !== old.status || row.staged !== old.staged;
    });
    rows = next;
    publish(full, changed);
  }

  async function runOperation(repo: Repository, operation?: () => Promise<void>) {
    if (isLoading) return;
    isLoading = true;
    try {
      publish();
      if (operation) await operation();
    } finally {
      try { if (hasGitState(repo)) await refresh(repo); }
      finally {
        isLoading = false;
        await reload();
      }
    }
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => { void reload().catch(report); }, active && hasGitState(active) ? 0 : 150);
  }

  function detach() {
    clearTimeout(timer);
    resetDiagnostics();
    scan?.abort();
    history?.abort();
    listener?.dispose();
    listener = history = timer = undefined;
    listeners.splice(0).forEach(item => item.dispose());
    themeVersion++;
    theme = undefined;
    active = view = started = undefined;
    repositories = [];
    rows = [];
  }

  async function recent(git: GitService, count?: number) {
    history?.abort();
    history = new AbortController();
    const { signal } = history;
    try {
      return await git.recentMessages(count, signal);
    } finally {
      if (history?.signal === signal) history = undefined;
    }
  }

  async function select(repo?: Repository) {
    if (active === repo) { publish(); return; }
    listener?.dispose();
    active = repo;
    rows = [];
    history?.abort();
    clearTimeout(timer);
    scan?.abort();
    resetDiagnostics();
    let head = repo?.state.HEAD?.commit;
    let branch = repo?.state.HEAD?.name;
    listener = repo && hasGitState(repo) ? repo.state.onDidChange(() => {
      const next = repo.state.HEAD;
      if (next?.commit !== head || next?.name !== branch) {
        history?.abort();
        head = next?.commit;
        branch = next?.name;
      }
      schedule();
    }) : undefined;
    await reload(true);
    if (!repo || repo !== active) return;
    const draft = draftFor(repo.rootUri.fsPath);
    if (draft.options.amend && !draft.message.trim()) {
      const git = new GitService(repo.rootUri.fsPath);
      await draft.change('amend', true, async () => (await recent(git, 1))[0] ?? '');
      if (repo === active) publish(true);
    }
  }

  const report = (error: unknown) => {
    if (!disposed && view && !(error instanceof Error && error.name === 'AbortError'))
      void vscode.window.showErrorMessage(errorMessage(error));
  };
  async function start() {
    const current = view;
    const api = await getGitApi().catch(() => undefined);
    if (disposed || view !== current) return;
    if (!api) {
      const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file');
      const roots = await Promise.all(folders.map(f => lstat(join(f.uri.fsPath, '.git')).then(() => f.uri, () => undefined)));
      if (disposed || view !== current) return;
      repositories = roots.flatMap(rootUri => rootUri ? [{ rootUri, state: {} }] : []);
      if (!repositories.length) return publish(true, true);
      const watcher = vscode.workspace.createFileSystemWatcher('**/*');
      const changed = (uri: vscode.Uri) => {
        if (active && vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath === active.rootUri.fsPath) schedule();
      };
      listeners.push(watcher, watcher.onDidChange(changed), watcher.onDidCreate(changed), watcher.onDidDelete(changed));
      return select(repositories[0]);
    }
    const update = () => {
      repositories = api.repositories.filter(repo => repo.rootUri.scheme === 'file');
      const uri = vscode.window.activeTextEditor?.document.uri;
      const preferred = uri && api.getRepository(uri);
      return select(active && repositories.includes(active) ? active
        : repositories.find(repo => repo === preferred) ?? repositories[0]);
    };
    const changed = () => { void update().catch(report); };
    listeners.push(api.onDidOpenRepository(changed), api.onDidCloseRepository(changed));
    await update();
  }

  async function branchAction(repo: Repository, git: GitService, branch: string, action: 'publish' | 'sync' | 'push' | 'pull') {
    const head = repo.state.HEAD;
    if (!hasGitState(repo) || !head?.name || head.name !== branch || repositoryRows(repo).length || draftFor(git.repository).options.amend) return;
    if (action === 'publish' ? head.upstream : !head.upstream || (!head.ahead && !head.behind)) return;
    return runOperation(repo, async () => {
      if (action === 'publish') {
        await git.publishBranch(branch, names => vscode.window.showQuickPick(names, { title: 'Publish branch to remote' }));
        return;
      }
      const current = await git.trackingBranch();
      if (current.branch !== branch || !current.upstream) throw new Error('The branch or upstream changed. Refresh and retry.');
      if (action !== 'push') {
        if (!await pullWithSettings(vscode, git, repo.rootUri) || action === 'pull') return;
        const after = await git.trackingBranch();
        if (after.branch !== branch || after.upstream !== current.upstream)
          throw new Error('The branch or upstream changed during pull. Review before pushing.');
      }
      await repo.push();
    });
  }

  async function commit(repo: Repository, draft: CommitDraft, git: GitService, action: 'commit' | 'push' | 'sync') {
    const staged = rows.filter(row => row.staged);
    const messageOnly = !rows.length;
    if (rows.some(row => row.status === 'U')) throw new Error('Resolve conflicts before committing.');
    const paths = changePaths(staged.length ? staged : rows);
    const { options } = draft;
    const head = repo.state.HEAD;
    return runOperation(repo, async () => {
      if (!draft.message.trim()) {
        const input = options.amend ? (await recent(git, 1))[0]
          : await vscode.window.showInputBox({ prompt: 'Commit message', placeHolder: 'Enter commit message...' });
        if (!input?.trim() || input.includes('\0')) return;
        draft.message = input;
        publish(true);
      }
      const { message } = draft;
      if (messageOnly && !options.amend) {
        const proceed = 'Create Empty Commit';
        if (await vscode.window.showWarningMessage('There are no changes. Create an empty commit?',
          { modal:true }, proceed) !== proceed) return;
      } else if (!messageOnly && !staged.length) {
        const proceed = 'Stage All and Commit';
        if (await vscode.window.showWarningMessage('No staged changes. Include all changes, including untracked files?',
          { modal:true }, proceed) !== proceed) return;
      }
      const push = action === 'push';
      const target = action === 'sync' ? undefined : await destination(git, options.after, push);
      if (action !== 'sync' && (push || options.after !== 'none') && !target) return;
      function checkHead() {
        if (active !== repo || head?.commit !== repo.state.HEAD?.commit || head?.name !== repo.state.HEAD?.name)
          throw new Error('The repository or HEAD changed. Review the selection and retry.');
      }
      if (messageOnly) {
        checkHead();
        await git.commitIndex(message, options, true);
      } else {
        const committed = await git.commitSelection(paths, message, options, async (index, files) => {
          if (!staged.length && (await git.stagedFiles()).length)
            throw new Error('The index changed. Review staged changes and retry.');
          if (!await checkCommit(repo, index, options, files)) return false;
          checkHead();
          return true;
        }, staged.length > 0);
        if (!committed) return;
      }
      if (active === repo) rows = [];
      await draft.committed();
      publish(true, true);
      if (action === 'sync') {
        try {
          if (hasGitState(repo)) await repo.status();
          await vscode.commands.executeCommand('git.sync', repo.rootUri);
        } catch (error) { throw new Error('Commit succeeded, but sync failed. ' + errorMessage(error)); }
      } else if (target) {
        try { await git.pushCommit(target); }
        catch (error) { throw new Error('Commit succeeded, but push failed. ' + errorMessage(error)); }
      }
    });
  }

  async function confirmedRows(repo: Repository, git: GitService) {
    if (!hasGitState(repo)) return changeRows(await git.status());
    await repo.status();
    return repositoryRows(repo);
  }

  async function checkDiscard(repo: Repository, paths: string[]) {
    for (const path of paths) {
      const file = vscode.Uri.joinPath(repo.rootUri, path);
      if (vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.fsPath === file.fsPath))
        throw new Error('Save or close unsaved edits before discarding changes.');
      const stat = await lstat(file.fsPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (stat?.isDirectory()) throw new Error('Cannot discard a directory or submodule here.');
    }
  }

  async function bulkAction(repo: Repository, git: GitService, action: BulkAction, folder: string) {
    const inScope = (row: ChangeRow) => row.staged === (action === 'unstage')
      && (!folder || row.path.startsWith(folder + '/'));
    const selected = rows.filter(inScope);
    if (!selected.length || (folder && (!tree || !isRepositoryPath(folder)))) return;
    return runOperation(repo, async () => {
      if (action !== 'discard') {
        await git.bulkChanges(action, folder);
        return;
      }
      const label = folder ? 'Discard Changes' : 'Discard All Changes';
      const question = folder ? 'Are you sure you want to discard changes in "' + folder + '"?'
        : 'Are you sure you want to discard all changes?';
      const detail = selected.length + (selected.length === 1 ? ' file' : ' files')
        + '. Staged edits will be kept. Untracked files will be moved to the trash.';
      if (await vscode.window.showWarningMessage(question, { modal: true, detail }, label) !== label) return;
      if (repo !== active || disposed || !vscode.workspace.isTrusted) return;

      // A folder pathspec also matches files created while the dialog was open.
      const current = (await confirmedRows(repo, git)).filter(inScope);
      const expected = new Map(selected.map(row => [row.path, row.status]));
      if (current.length !== selected.length || current.some(row => expected.get(row.path) !== row.status))
        throw new Error('The file list changed. Refresh and retry.');
      if (current.some(row => !['M', 'D', '?'].includes(row.status)))
        throw new Error('Resolve conflicts or discard added and renamed files individually first.');
      await checkDiscard(repo, changePaths(current));
      if (repo !== active || disposed) return;
      if (current.some(row => row.status !== '?')) await git.bulkChanges('discard', folder);
      for (const row of current) {
        if (row.status === '?') await vscode.workspace.fs.delete(vscode.Uri.joinPath(repo.rootUri, row.path),
          { recursive: false, useTrash: true });
      }
    });
  }

  async function openChanges(repo: Repository, git: GitService, staged: boolean) {
    const selected = rows.filter(row => row.staged === staged);
    if (!selected.length) return;
    const resources = await diffResources(repo, git, selected);
    try {
      await vscode.commands.executeCommand('vscode.changes', staged ? 'Staged Changes' : 'Changes', resources);
    } catch (error) {
      if ((await vscode.commands.getCommands(true)).includes('vscode.changes')) throw error;
      for (const [i, [, before, after]] of resources.entries()) {
        await vscode.commands.executeCommand('vscode.diff', before, after, diffTitle(selected[i]), { preview: false });
      }
    }
  }

  async function fileAction(repo: Repository, git: GitService, row: ChangeRow, action: string) {
    if (action === 'open' && row.status !== 'D') return vscode.window.showTextDocument(vscode.Uri.joinPath(repo.rootUri, row.path));
    if (action === 'diff' || action === 'open') {
      const [[, before, after]] = await diffResources(repo, git, [row]);
      if (action === 'open') return vscode.window.showTextDocument(before);
      return vscode.commands.executeCommand('vscode.diff', before, after, diffTitle(row));
    }
    const paths = changePaths([row]);
    if (action === (row.staged ? 'unstage' : 'stage')) {
      return runOperation(repo, () => row.staged ? git.unstageChanges(paths) : git.stageChanges(paths, true));
    }
    if (action !== 'discard' || row.status === 'U') return;
    const uri = vscode.Uri.joinPath(repo.rootUri, row.path);
    const added = isAdded(row);
    const label = added ? 'Move to Trash' : 'Discard Changes';
    const detail = added ? 'This removes the new file.'
      : row.staged ? 'This restores HEAD and discards the staged edits.' : 'This discards unstaged edits only.';
    return runOperation(repo, async () => {
      if (await vscode.window.showWarningMessage(label + ' — ' + row.path + '?', { modal:true, detail }, label) !== label) return;
      if (repo !== active) return;
      const changes = await confirmedRows(repo, git);
      if (row.oldPath && changes.some(item => item.path === row.oldPath))
        throw new Error('Move the recreated original file before rolling back this rename.');
      if (row.staged && changes.some(item => item.path === row.path && !item.staged))
        throw new Error('Unstage this file first to protect its working tree changes.');
      const current = changes.find(item => item.path === row.path && item.staged === row.staged);
      if (!current || current.status !== row.status || current.oldPath !== row.oldPath || current.staged !== row.staged)
        throw new Error('The file status changed. Refresh and retry.');
      await checkDiscard(repo, paths);
      if (repo !== active) return;
      if (added) {
        await vscode.workspace.fs.delete(uri, { recursive:false, useTrash:true });
        if (row.staged) await git.unstageAddition(row.path);
      } else if (row.staged) await git.restoreChange(paths);
      else await git.discardWorkingChanges(paths);
    });
  }

  async function receive(msg: unknown) {
    if (disposed || !view || !vscode.workspace.isTrusted || !isRecord(msg) || typeof msg.type !== 'string') return;
    if (msg.type === 'ready') {
      if (!started) await (started = start());
      else { await started; await reload(true); }
      return;
    }
    const repo = active;
    if (!repo || isLoading || msg.root !== repo.rootUri.fsPath) return;
    if (msg.type === 'createPatch' || msg.type === 'stash') {
      await vscode.commands.executeCommand(`ideaGitGraph.${msg.type}`, { rootUri: repo.rootUri });
      return;
    }
    if (msg.type === 'repository') {
      const selected = repositories.find(item => item.rootUri.fsPath === msg.path);
      if (selected) await select(selected);
      return;
    }
    const draft = draftFor(msg.root);
    if (msg.type === 'draft' && typeof msg.message === 'string' && !msg.message.includes('\0')) {
      draft.message = msg.message;
      return;
    }
    const git = new GitService(msg.root);
    if (msg.type === 'publish' || msg.type === 'sync' || msg.type === 'push' || msg.type === 'pull') {
      if (typeof msg.branch === 'string') await branchAction(repo, git, msg.branch, msg.type);
    } else if (msg.type === 'openChanges' && typeof msg.staged === 'boolean') {
      await openChanges(repo, git, msg.staged);
    } else if (msg.type === 'bulk') {
      if (typeof msg.folder !== 'string' || (msg.action !== 'stage' && msg.action !== 'unstage' && msg.action !== 'discard')) return;
      await bulkAction(repo, git, msg.action, msg.folder);
    } else if (['open', 'discard', 'diff', 'stage', 'unstage'].includes(msg.type)) {
      if (typeof msg.path !== 'string' || (msg.staged !== undefined && typeof msg.staged !== 'boolean')) return;
      const row = rows.find(item => item.path === msg.path && item.staged === (msg.staged === true));
      if (row) await fileAction(repo, git, row, msg.type);
    } else if (msg.type === 'option' && typeof msg.key === 'string') {
      const previous = draft.message;
      try {
        await draft.change(msg.key, msg.value, async () => (await recent(git, 1))[0] ?? '');
      } catch (error) {
        if (msg.key === 'amend') await draft.change('amend', false, async () => '');
        throw error;
      } finally { publish(repo === active && previous !== draft.message); }
    } else if (msg.type === 'history') {
      const messages = [...new Set(await recent(git))];
      const pick = await vscode.window.showQuickPick(messages.map(message => ({
        label: message.split('\n')[0], detail: message.split('\n').slice(1).join(' ').trim(), message
      })), { title: 'Commit Message History', matchOnDetail: true });
      if (pick && repo === active && !isLoading) {
        draft.message = pick.message;
        publish(true);
      }
    } else if (msg.type === 'commit' && typeof msg.message === 'string') {
      if (msg.message.includes('\0') || (msg.sync !== undefined && typeof msg.sync !== 'boolean') ||
          (msg.push !== undefined && typeof msg.push !== 'boolean') || (msg.sync && msg.push)) return;
      const staged = displayRows().filter(row => row.staged);
      const paths = msg.paths;
      if (!Array.isArray(paths) || paths.length !== staged.length ||
          staged.some((row, i) => row.path !== paths[i])) throw new Error('The selection changed. Review the files and retry.');
      draft.message = msg.message;
      await commit(repo, draft, git, msg.sync === true ? 'sync' : msg.push === true ? 'push' : 'commit');
    }
  }

  for (const [command, value] of [['changesPlusTree', true], ['changesPlusList', false]] as const) {
    context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.' + command, async () => {
      tree = value;
      publish(false, true);
      await vscode.commands.executeCommand('setContext', treeContext, tree);
      await context.workspaceState.update(treeKey, tree);
    }));
  }

  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.refreshChangesPlus', async () => {
    if (!vscode.workspace.isTrusted || !active) return;
    try { await runOperation(active); }
    catch (error) { report(error); }
  }));

  context.subscriptions.push(vscode.window.registerWebviewViewProvider(changesPlusView, {
    resolveWebviewView(current) {
      if (view) detach();
      view = current;
      const icons = vscode.Uri.joinPath(context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist');
      current.webview.options = { enableScripts: true, localResourceRoots: [icons] };
      async function loadTheme() {
        const version = ++themeVersion;
        const next = await changeIcons(current.webview).catch(() => undefined);
        if (version !== themeVersion) return;
        theme = next;
        current.webview.options = { enableScripts: true, localResourceRoots: next ? [icons, next.root] : [icons] };
        if (active) publish(false, true);
      }
      syncTreeIndent(current.webview, listeners);
      void loadTheme();
      listeners.push(vscode.workspace.onDidChangeConfiguration(event => {
        if (event.affectsConfiguration('workbench.iconTheme')) void loadTheme();
      }), vscode.languages.onDidChangeDiagnostics(event => {
        if (!active) return;
        let relevant = false;
        for (const uri of event.uris) {
          if (uri.scheme !== 'file' || !visible.has(uri.fsPath)) continue;
          pending.add(uri.fsPath);
          relevant = true;
        }
        if (!relevant) return;
        clearTimeout(diagnosticsTimer);
        diagnosticsTimer = setTimeout(() => {
          const badges = Array.from(pending, path => ({ path: visible.get(path), ...problems(path) }));
          pending.clear();
          void current.webview.postMessage({ type: 'updateState', root: active?.rootUri.fsPath, badges });
        }, 150);
      }));
      listeners.push(current.webview.onDidReceiveMessage(msg => receive(msg).catch(report)),
        current.onDidDispose(() => { if (view === current) detach(); }));
      current.webview.html = commitViewHtml(current.webview, vscode.Uri.joinPath(icons, 'codicon.css'));
    }
  }), { dispose() { disposed = true; detach(); drafts.clear(); } });
}
