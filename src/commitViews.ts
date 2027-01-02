import { pickPatchDestination, savePatch } from './commands/repository';
import { silentShelfChoice, silentShelfData } from './silentShelve';
import { authorMessages, cleanMessage, expandTemplate, nativeTemplate } from './commitTemplates';
import { publishedWarning } from './published';
import { registerLocalHistory } from './localHistory';
import { Changelists, localDirectory } from './changelists';
import { Shelf } from './shelf';
import { addToGitignore } from './fileActions';
import { chooseShelf, listAction, listActions, LocalState, shelfAction } from './shelfActions';
import { pickFixup, offerAutosquash } from './fixup';
import { composePatch, rangePatch, changedLines, readPatch, readRawPatch, selectedPatch } from './hunks';
import { gitText } from './gitProcess';
import { t } from './l10n';
import { relative, sep, join } from 'node:path';
import { changeIcons } from './changeIcons';
import { revisionUri } from './revisionUri';
import { syncTreeIndent } from './treeIndent';
import * as vscode from 'vscode';
import { checkCommit, snapshot } from './commitCheckRunner';
import { CommitDraft, CommitOptions } from './commitOptions';
import { changesPlusView, commitViewHtml } from './commitViewHtml';
import { errorMessage, getGitApi, GitRepository } from './gitApi';
import { BulkAction, GitService } from './gitService';
import { selectedChanges, ChangeRow, changeSortModes, ChangeSort, sortedChanges, changeRows, changePaths, repositoryRows } from './changesPlus';
import { pullWithSettings } from './updateProject';
import { isRecord, isWebviewMessage, isRepositoryPath } from './validation';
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

export function registerCommitViews(context: vscode.ExtensionContext, refresh: (repo: GitRepository) => Promise<void>,
  popup?: (repo: GitRepository, action: string) => Promise<void>) {
  let view: vscode.WebviewView | undefined;
  let rows: ChangeRow[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let history: AbortController | undefined;
  let storage: AbortController | undefined;
  let local: LocalState | undefined;
  let signingRequest: AbortController | undefined;
  let hunkRequest: AbortController | undefined;
  let fixupRequest: AbortController | undefined;
  const listeners: vscode.Disposable[] = [];
  const drafts = new Map<string, CommitDraft>();
  let repositories: Repository[] = [];
  let active: Repository | undefined;
  registerLocalHistory(vscode, context, () => active?.rootUri.fsPath);
  let listener: vscode.Disposable | undefined;
  let isLoading = false;
  const treeContext = 'ideaGitGraph.changesPlusTreeView';
  const sortKey = 'ideaGitGraph.changesPlusSort';
  const savedSort = context.workspaceState.get<ChangeSort>(sortKey);
  let sortMode: ChangeSort = changeSortModes.find(mode => mode === savedSort) ?? 'Path';
  const treeKey = 'ideaGitGraph.changesPlusTree';
  let tree = context.workspaceState.get<boolean>(treeKey) ?? false;
  void vscode.commands.executeCommand('setContext', treeContext, tree);
  let started: Promise<void> | undefined;
  let discover: (() => Promise<void>) | undefined;
  const hasFolder = () => !!vscode.workspace.workspaceFolders?.length;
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
    return sortedChanges(rows, sortMode, tree);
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
    const files = displayRows().flatMap(row => {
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
      return (local?.lists.badges(row.path) ?? [{}]).map(list => ({ ...row, ...list, icon, ...badge }));
    });
    return { files, folders: Object.fromEntries(folders), lists: local?.lists.lists, activeList: local?.lists.active,
      shelves: local?.entries.map(entry => ({ ...entry, files: entry.files.map(({ path, status }) => ({ path, status })) })) };
  }


  function publish(includeMessage = false, includeFiles = false) {
    const root = active?.rootUri.fsPath ?? '';
    const draft = active && draftFor(root);
    const head = active?.state.HEAD;
    const state = {
      checkboxes: !!active && vscode.workspace.getConfiguration('ideaGitGraph', active.rootUri).get<boolean>('commit.checkboxes', false),
      type: 'updateState', root, hasFolder: !root && hasFolder(), isLoading, tree, sortMode, branch: head?.name, upstream: !!head?.upstream, ahead: head?.ahead ?? 0, behind: head?.behind ?? 0,
      repositories: repositories.map(repo => repo.rootUri.fsPath),
      options: draft?.options, ...(includeFiles && fileState(root)),
      message: includeMessage ? draft?.message : undefined
    };
    void view?.webview.postMessage(state);
  }

  let preview = new Map<string,string>();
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
    const current = repo ? await snapshot(repo.rootUri,next.flatMap(row => row.oldPath ? [row.oldPath,row.path] : [row.path])) : new Map<string,string>();
    if (repo !== active || disposed) return;
    preview = current;
    rows = next;
    if (changed && local) await local.lists.reconcile(next);
    if (repo === active) {
      publish(full, changed);
    }
  }

  async function runOperation(repo: Repository, operation?: () => Promise<void>, changesGit = true) {
    if (isLoading) return;
    isLoading = true;
    try {
      publish();
      if (operation) await operation();
    } finally {
      try { if (changesGit && hasGitState(repo)) await refresh(repo); }
      finally {
        isLoading = false;
        if (changesGit) await reload();
        else publish();
      }
    }
  }

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(() => { void reload().catch(report); }, active && hasGitState(active) ? 0 : 150);
  }

  function detach() {
    storage?.abort();
    local = undefined;
    signingRequest?.abort();
    hunkRequest?.abort();
    fixupRequest?.abort();
    clearTimeout(timer);
    resetDiagnostics();
    scan?.abort();
    history?.abort();
    listener?.dispose();
    listener = history = timer = undefined;
    listeners.splice(0).forEach(item => item.dispose());
    themeVersion++;
    theme = undefined;
    active = view = started = discover = undefined;
    repositories = [];
    rows = [];
  }

  const filled = new WeakMap<CommitDraft, string>();
  async function fill(repo: Repository, draft: CommitDraft) {
    if (draft.message || draft.options.amend ||
      !vscode.workspace.getConfiguration('ideaGitGraph.commitTemplates', repo.rootUri).get('autoFill', true)) return;
    const value = await nativeTemplate(repo.rootUri.fsPath).catch(report);
    if (value && active === repo && !draft.message && !draft.options.amend) {
      draft.message = value;
      filled.set(draft, value);
    }
  }

  async function recent(git: GitService, count?: number) {
    history?.abort();
    history = new AbortController();
    const { signal } = history;
    try {
      return count ? await git.recentMessages(count, signal) : await authorMessages(git.repository, signal);
    } finally {
      if (history?.signal === signal) history = undefined;
    }
  }

  async function select(repo?: Repository) {
    if (active === repo) { publish(); return; }
    listener?.dispose();
    fixupRequest?.abort();
    storage?.abort();
    local = undefined;
    active = repo;
    rows = [];
    history?.abort();
    clearTimeout(timer);
    scan?.abort();
    resetDiagnostics();
    if (repo) {
      storage = new AbortController();
      const { signal } = storage;
      const git = new GitService(repo.rootUri.fsPath);
      try {
        const directory = await localDirectory(git, signal);
        const [lists, shelf] = await Promise.all([Changelists.load(directory), Shelf.open(git, directory)]);
        const entries = await shelf.list();
        if (signal.aborted || active !== repo) return;
        local = { lists, shelf, entries, signal };
        const draft = draftFor(git.repository);
        if (!draft.message && !draft.options.amend) draft.message = lists.get(lists.active).message;
      } catch (error) {
        if (signal.aborted) return;
        report(error);
      }
    }
    if (repo) await fill(repo, draftFor(repo.rootUri.fsPath));
    if (repo !== active) return;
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
    let version = 0;
    const update = async () => {
      if (api) {
        repositories = api.repositories.filter(repo => repo.rootUri.scheme === 'file');
      } else {
        const request = ++version;
        const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file');
        const roots = await Promise.all(folders.map(f => lstat(join(f.uri.fsPath, '.git')).then(() => f.uri, () => undefined)));
        if (disposed || view !== current || request !== version) return;
        repositories = roots.flatMap(rootUri => rootUri ? [{ rootUri, state: {} }] : []);
      }
      const uri = vscode.window.activeTextEditor?.document.uri;
      const preferred = uri && api?.getRepository(uri);
      return select(active && repositories.includes(active) ? active
        : repositories.find(repo => repo === preferred) ?? repositories[0]);
    };
    discover = update;
    const changed = () => { void update().catch(report); };
    listeners.push(vscode.workspace.onDidChangeWorkspaceFolders(changed));
    if (api) listeners.push(api.onDidOpenRepository(changed), api.onDidCloseRepository(changed));
    else {
      const watcher = vscode.workspace.createFileSystemWatcher('**/*');
      const fileChanged = (uri: vscode.Uri) => {
        if (active && vscode.workspace.getWorkspaceFolder(uri)?.uri.fsPath === active.rootUri.fsPath) schedule();
      };
      listeners.push(watcher, watcher.onDidChange(fileChanged), watcher.onDidCreate(fileChanged), watcher.onDidDelete(fileChanged));
    }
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

  async function commit(repo: Repository, draft: CommitDraft, git: GitService, action: 'commit' | 'push' | 'sync' | 'fixup', listId?: string, included?: Set<string>) {
    const reviewed = preview;
    const scope = included ? rows.filter(row => included.has(row.path)) : listId ? rows.filter(row => local?.lists.includes(row.path, listId)) : rows;
    if (listId && !scope.length) throw new Error(t('Select changed files.'));
    const staged = scope.filter(row => row.staged);
    const messageOnly = !scope.length;
    if (rows.some(row => row.status === 'U')) throw new Error('Resolve conflicts before committing.');
    const paths = changePaths(!included && !listId && staged.length ? staged : scope);
    if (listId) {
      const selected = new Set(paths);
      if (rows.some(row => !local?.lists.includes(row.path, listId) &&
        (selected.has(row.path) || (row.oldPath && selected.has(row.oldPath)))))
        throw new Error(t('Move both sides of the rename to the same changelist.'));
    }
    const { options } = draft;
    const head = repo.state.HEAD;
    return runOperation(repo, async () => {
      const request = action === 'fixup' ? (fixupRequest = new AbortController()) : undefined;
      if (request && messageOnly) throw new Error(t('Staged changes required'));
      const fixup = request && await pickFixup(git, request.signal);
      if (request && (!fixup || request.signal.aborted)) return;
      if (!fixup && !draft.message.trim()) {
        const input = options.amend ? (await recent(git, 1))[0]
          : await vscode.window.showInputBox({ prompt: 'Commit message', placeHolder: 'Enter commit message...' });
        if (!input?.trim() || input.includes('\0')) return;
        draft.message = input;
        publish(true);
      }
      const message = fixup ? draft.message : await cleanMessage(git.repository, draft.message);
      if (!fixup && !message.trim()) throw new Error(t('Enter a commit message.'));
      if (messageOnly && !options.amend) {
        const proceed = 'Create Empty Commit';
        if (await vscode.window.showWarningMessage('There are no changes. Create an empty commit?',
          { modal:true }, proceed) !== proceed) return;
      } else if (!included && !listId && !messageOnly && !staged.length) {
        const proceed = 'Stage All and Commit';
        if (await vscode.window.showWarningMessage('No staged changes. Include all changes, including untracked files?',
          { modal:true }, proceed) !== proceed) return;
      }
      if (options.amend && !fixup && head?.commit) {
        const warning = await publishedWarning(git.repository, head.commit);
        const amend = t('Amend');
        if (warning && await vscode.window.showWarningMessage(warning, { modal: true }, amend) !== amend) return;
      }
      const push = action === 'push';
      const target = fixup || action === 'sync' ? undefined : await destination(git, options.after, push);
      if (!fixup && action !== 'sync' && (push || options.after !== 'none') && !target) return;
      function checkHead() {
        if (active !== repo || head?.commit !== repo.state.HEAD?.commit || head?.name !== repo.state.HEAD?.name)
          throw new Error('The repository or HEAD changed. Review the selection and retry.');
      }
      if (messageOnly) {
        checkHead();
        await git.commitIndex(message, options, true);
      } else {
        const lists = local?.lists;
        const partial = listId && lists && local
          ? await lists.prepare(git.repository, paths, listId, local.signal).finally(() => publish(false, true))
          : undefined;
        const committed = await git.commitSelection(paths, message, options, async (index, files) => {
          if (!included && !listId && !staged.length && (await git.stagedFiles()).length)
            throw new Error('The index changed. Review staged changes and retry.');
          if (fixup && (request?.signal.aborted || await git.headHash(request?.signal) !== fixup.head))
            throw new Error(t('HEAD changed. Choose the fixup target again.'));
          if (!await checkCommit(repo, index, options, files, reviewed, request?.signal ?? storage?.signal)) return false;
          if (vscode.workspace.getConfiguration('ideaGitGraph', repo.rootUri).get<boolean>('commit.preview')) {
            const tree = await index.stagedTree();
            const content = await index.stagedPatch();
            const doc = await vscode.workspace.openTextDocument({ language: 'diff', content });
            await vscode.window.showTextDocument(doc, { preview: true });
            if (await vscode.window.showInformationMessage(t('Commit the previewed changes?'), t('Commit')) !== t('Commit')) return false;
            if (tree !== await index.stagedTree()) throw new Error(t('The index changed. Review staged changes and retry.'));
          }
          checkHead();
          return true;
        }, listId || included ? 'list' : staged.length > 0, fixup?.hash, partial);
        if (!committed) return;
        if (partial?.size && listId) {
          await lists?.consumed(partial, listId);
          publish(false, true);
        }
      }
      if (included) void view?.webview.postMessage({ type: 'committed', root: git.repository });
      if (fixup && request) {
        await offerAutosquash(git, fixup, request.signal, async () => {
          if (hasGitState(repo)) await refresh(repo);
          await reload();
        });
        return;
      }
      await draft.committed();
      await fill(repo, draft);
      publish(true);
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

  async function bulkAction(repo: Repository, git: GitService, action: BulkAction, folder: string, listId?: string) {
    const inScope = (row: ChangeRow) => row.staged === (action === 'unstage')
      && (!listId || local?.lists.includes(row.path, listId))
      && (!folder || row.path.startsWith(folder + '/'));
    const selected = rows.filter(inScope);
    if (!selected.length || (folder && (!tree || !isRepositoryPath(folder)))) return;
    return runOperation(repo, async () => {
      if (action !== 'discard') {
        if (listId) {
          if (action === 'stage') await git.stageChanges(changePaths(selected), true);
          else await git.unstageChanges(changePaths(selected));
        } else await git.bulkChanges(action, folder);
        return;
      }
      if (listId) return;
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

  async function openChanges(repo: Repository, git: GitService, staged: boolean, listId?: string) {
    const selected = rows.filter(row => row.staged === staged && (!listId || local?.lists.includes(row.path, listId)));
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
    if (action === 'compareRef') return vscode.commands.executeCommand('ideaGitGraph.explorer.compareRef',
      vscode.Uri.joinPath(repo.rootUri, row.path));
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
    if (action === 'discard') return rollback(repo,git,[row]);
  }

  async function rollback(repo: Repository, git: GitService, selected: ChangeRow[], trash = false) {
    if (selected.some(row => row.status === 'U' || (trash && row.status !== '?'))) return;
    const label = trash ? 'Move to Trash' : 'Rollback';
    const detail = selected.map(row => (isAdded(row) ? 'Move to Trash' : row.staged ? 'Restore HEAD' : 'Discard unstaged edits')
      + ' — ' + row.path).join('\n');
    return runOperation(repo, async () => {
      if (await vscode.window.showWarningMessage(label + ' — ' + selected.length + ' file(s)?', { modal:true, detail }, label) !== label) return;
      if (repo !== active) return;
      const changes = await confirmedRows(repo, git);
      for (const row of selected) {
        if (row.oldPath && changes.some(item => item.path === row.oldPath))
          throw new Error('Move the recreated original file before rolling back this rename.');
        if (row.staged && changes.some(item => item.path === row.path && !item.staged))
          throw new Error('Unstage this file first to protect its working tree changes.');
        const current = changes.find(item => item.path === row.path && item.staged === row.staged);
        if (!current || current.status !== row.status || current.oldPath !== row.oldPath)
          throw new Error('The file status changed. Refresh and retry.');
      }
      await checkDiscard(repo, changePaths(selected));
      for (const row of selected) {
        if (repo !== active) return;
        const paths = changePaths([row]);
        if (isAdded(row)) {
          await vscode.workspace.fs.delete(vscode.Uri.joinPath(repo.rootUri,row.path), { recursive:false, useTrash:true });
          if (row.staged) await git.unstageAddition(row.path);
        } else if (row.staged) await git.restoreChange(paths);
        else await git.discardWorkingChanges(paths);
      }
    });
  }

  for (const action of ['stageSelection', 'unstageSelection', 'revertSelection']) {
    context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.' + action, async (arg, lineNumber) => {
      try {
        const editor = vscode.window.activeTextEditor;
        if (!editor || !vscode.workspace.isTrusted || disposed) return;
        const { document } = editor;
        const { uri, version } = document;
        const staged = action === 'unstageSelection', revert = action === 'revertSelection';
        if (document.isDirty) throw new Error(t('Save the file before applying changes.'));
        if (uri.scheme !== 'file' && (uri.scheme !== 'git' || !staged || JSON.parse(uri.query).ref !== '')) return;
        if (arg?.scheme && arg.toString() !== uri.toString()) return;
        const line = arg?.lineNumber ?? lineNumber;
        const ranges: [number, number][] = editor.selections.map(({ start, end }) =>
          [start.line + 1, end.line + (end.character || start.line === end.line ? 1 : 0)]);
        if (Number.isInteger(line) && !ranges.some(([a,b]) => a <= line && b >= line)) ranges.splice(0, ranges.length, [line, line]);
        const repo = (await getGitApi())?.getRepository(vscode.Uri.file(uri.fsPath));
        if (!repo) return;
        const root = repo.rootUri.fsPath, path = relative(root, uri.fsPath).split(sep).join('/');
        if (!isRepositoryPath(path)) return;
        hunkRequest?.abort();
        const { signal } = hunkRequest = new AbortController();
        const raw = await readRawPatch(root, path, staged, signal);
        if (staged && uri.scheme === 'file' && await readRawPatch(root, path, false, signal))
          throw new Error(t('Select lines in the staged diff to unstage mixed changes.'));
        const input = rangePatch(raw, path, ranges, staged || revert);
        const confirm = t('Revert');
        if (revert && await vscode.window.showWarningMessage(t('Discard the selected changes in {0}? This cannot be undone.', path),
          { modal: true }, confirm) !== confirm) return;
        await runOperation(repo, async () => {
          if (revert) await checkDiscard(repo, [path]);
          if (disposed || !vscode.workspace.isTrusted || document.version !== version || document.isDirty ||
              await readRawPatch(root, path, staged, signal) !== raw)
            throw new Error(t('The diff changed. Refresh and review the selection.'));
          await gitText(root, ['apply', ...(revert ? [] : ['--cached']), ...(staged || revert ? ['--reverse'] : []),
            '--whitespace=nowarn', '-'], { input, signal });
        });
      } catch (error) { report(error); }
    }));
  }

  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.buildPatch', async () => {
    try {
      if (!vscode.workspace.isTrusted) return;
      const repo = active ?? (await getGitApi())?.repositories[0];
      if (!repo) return;
      hunkRequest?.abort();
      const { signal } = hunkRequest = new AbortController();
      const git = new GitService(repo.rootUri.fsPath);
      const rows = changeRows(await git.status(true, signal)).filter(row => row.status === 'M');
      const choices = [];
      for (const { path, staged } of rows) {
        const { raw, hunks } = await readPatch(git.repository, path, staged, signal);
        for (const [index, hunk] of hunks.entries()) choices.push({
          label: path, description: (staged ? 'Index ' : 'Working tree ') + hunk.header,
          detail: hunk.lines.filter(line => /^[+-]/.test(line)).join(' ').slice(0, 200),
          raw, path, staged, index
        });
      }
      const picked = await vscode.window.showQuickPick(choices, { canPickMany: true, title: t('Build Patch') });
      if (!picked?.length || signal.aborted) return;
      for (const item of picked) if (await readRawPatch(git.repository, item.path, item.staged, signal) !== item.raw)
        throw new Error(t('The diff changed. Refresh and review the selection.'));
      const patch = composePatch(picked);
      const destination = await pickPatchDestination(vscode.Uri.joinPath(repo.rootUri, 'changes.patch'));
      if (destination && !signal.aborted) await savePatch(destination, Buffer.from(patch));
    } catch (error) { report(error); }
  }));

  async function hunkAction(repo: Repository, git: GitService, { path, staged }: ChangeRow) {
    hunkRequest?.abort();
    const { signal } = hunkRequest = new AbortController();
    const lists = local?.lists;
    const { raw, hunks } = await readPatch(git.repository, path, staged, signal);
    const picked = await vscode.window.showQuickPick(hunks.map(({ header, lines }, index) => ({
      label: header, index, detail: lines.filter(line => /^[+-]/.test(line)).join(' ').slice(0, 250)
    })), { placeHolder: path, matchOnDetail: true });
    if (!picked || signal.aborted) return;
    const actions = [staged ? 'Unstage Hunk' : 'Stage Hunk'];
    const lineAction = staged ? t('Unstage Selected Lines') : t('Stage Selected Lines');
    actions.push(lineAction);
    if (!staged) actions.push('Revert Hunk');
    if (lists) actions.push('Move Hunk to Changelist', 'Move Lines to Changelist');
    const action = await vscode.window.showQuickPick(actions);
    if (!action || signal.aborted) return;
    const movingLines = action === 'Move Lines to Changelist';
    const lines = movingLines || action === lineAction ? await vscode.window.showQuickPick(changedLines(hunks[picked.index]),
      { canPickMany: true, placeHolder: path, title: lineAction }) : undefined;
    if (signal.aborted || ((movingLines || action === lineAction) && !lines?.length)) return;
    const move = movingLines || action === 'Move Hunk to Changelist';
    const revert = action === 'Revert Hunk';
    const owner = move && lists && await vscode.window.showQuickPick(
      lists.lists.map(list => ({ label: list.name, id: list.id })));
    if (move && !owner) return;
    const confirm = t('Revert');
    if (revert && await vscode.window.showWarningMessage(t('Discard the selected changes in {0}? This cannot be undone.', path),
      { modal: true }, confirm) !== confirm) return;
    if (repo !== active || disposed || !vscode.workspace.isTrusted) return;
    await runOperation(repo, async () => {
      if (revert) await checkDiscard(repo, [path]);
      if (await readRawPatch(git.repository, path, staged, signal) !== raw)
        throw new Error(t('The diff changed. Refresh and review the selection.'));
      if (owner && lists) {
        const other = await readPatch(git.repository, path, !staged, signal);
        const all = staged ? [...hunks, ...other.hunks] : [...other.hunks, ...hunks];
        await lists.inspect(path, all, { index: picked.index + (staged ? 0 : other.hunks.length),
          lines: lines?.map(line => line.index), owner: owner.id });
        return;
      }
      const patch = selectedPatch(raw, path, picked.index, lines?.map(line => line.index), staged || revert);
      await gitText(git.repository, ['apply', ...(revert ? [] : ['--cached']), ...(staged || revert ? ['--reverse'] : []),
        '--whitespace=nowarn', '-'], { input: patch, signal });
    });
  }

  async function selectionAction(repo: Repository, git: GitService, action: string, selected: ChangeRow[]) {
    const paths = changePaths(selected);
    if (action === 'rollback' || action === 'deleteFiles') return rollback(repo, git, selected, action === 'deleteFiles');
    if (action === 'stage') return runOperation(repo, () => git.stageChanges(paths, true));
    if (action === 'unstage') return runOperation(repo, () => git.unstageChanges(paths));
    if (action === 'copyReference') {
      const format = await vscode.window.showQuickPick(['Relative Path','Absolute Path','Filename']);
      if (format) await vscode.env.clipboard.writeText(selected.map(({path}) => format === 'Relative Path' ? path :
        format === 'Absolute Path' ? join(git.repository,path) : path.split('/').pop()).join('\n'));
      return;
    }
    if (action === 'selectionPatch' || action === 'copyPatch') {
      const patch = await git.selectionPatch(paths, new Set(changePaths(selected.filter(row => row.staged))));
      if (action === 'copyPatch') return vscode.env.clipboard.writeText(patch.toString());
      const destination = await pickPatchDestination(vscode.Uri.joinPath(repo.rootUri, 'changes.patch'));
      if (destination) await savePatch(destination,patch);
      return;
    }
    if (action === 'hunkAction') {
      if (selected.length === 1 && selected[0].status === 'M') return hunkAction(repo, git, selected[0]);
      return;
    }
    if (action === 'showDiff' || action === 'diffNewTab') {
      if (action === 'showDiff' && selected.length === 1) return fileAction(repo, git, selected[0], 'diff');
      const resources = await diffResources(repo,git,selected);
      if (action === 'showDiff' && selected.length > 1)
        return vscode.commands.executeCommand('vscode.changes','Selected Changes',resources);
      for (const [i,[,before,after]] of resources.entries())
        await vscode.commands.executeCommand('vscode.diff',before,after,diffTitle(selected[i]),{preview:false});
      return;
    }
    for (const row of selected) {
      if (action === 'showLocalHistory' || action === 'compareLocalHistory')
        await vscode.commands.executeCommand('ideaGitGraph.' + action, {root:git.repository,historyPath:row.path});
      else if (action === 'open' && row.status !== 'D')
        await vscode.window.showTextDocument(vscode.Uri.joinPath(repo.rootUri,row.path),{preview:false});
      else await fileAction(repo,git,row,action);
    }
  }

  async function localAction(action: string, data: Record<string, unknown>) {
    const repo = active, state = local;
    if (!view || !repo || !state || isLoading || !vscode.workspace.isTrusted || data.root !== repo.rootUri.fsPath) return;
    const { lists, shelf, signal } = state;
    const git = new GitService(repo.rootUri.fsPath);
    const draft = draftFor(git.repository);
    if (action === 'commitList') {
      if (typeof data.listId !== 'string') return;
      const list = lists.get(data.listId);
      const message = await vscode.window.showInputBox({ prompt: t('Commit changelist {0}', list.name),
        value: list.message || draft.message, validateInput: value => value.trim() ? undefined : t('Enter a commit message.') });
      if (!message || signal.aborted || isLoading) return;
      draft.message = message;
      publish(true);
      await commit(repo, draft, git, 'commit', list.id);
      return;
    }
    const check = async (paths: string[]) => {
      signal.throwIfAborted();
      if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
      await checkDiscard(repo, paths);
    };
    await runOperation(repo, async () => {
      try {
        if (action === 'ignoreFile') {
          const paths = Array.isArray(data.paths) ? data.paths : [data.path];
          const selectedRows = rows.filter(row => paths.includes(row.path));
          for (const path of new Set(selectedRows.filter(row => row.status === '?').map(row => row.path)))
            await addToGitignore(git.repository, path);
        } else if (action === 'shelve' || action === 'silentShelve') {
          const choice = action === 'silentShelve'
            ? silentShelfChoice(rows, lists, git.repository, data)
            : await chooseShelf(rows, lists, data, draft.message);
          if (!choice) return;
          const selected = new Set(choice.rows.map(row => row.path));
          const scope = rows.filter(row => selected.has(row.path));
          await check(changePaths(scope));
          const partial = choice.listId ? await lists.prepare(git.repository, [...selected], choice.listId, signal) : undefined;
          await shelf.create(choice.name, [...selected], signal, partial);
          if (partial) await lists.consumed(partial, choice.listId);
        } else if (action.endsWith('List')) {
          const previous = lists.get(lists.active).message;
          await listAction(action, lists, rows, data);
          if (!draft.options.amend && (!draft.message || draft.message === previous)) draft.message = lists.get(lists.active).message;
        } else {
          await shelfAction(context, git, state, action, data, check, async () => {
            if (hasGitState(repo)) await refresh(repo);
            await reload();
          });
        }
      } finally {
        if (!signal.aborted) {
          if (['shelve', 'silentShelve', 'unshelve', 'deleteShelf', 'renameShelf'].includes(action)) state.entries = await shelf.list();
          if (action !== 'previewShelf' && action !== 'exportShelf') publish(true, true);
        }
      }
    }, ['shelve', 'silentShelve', 'ignoreFile', 'unshelve'].includes(action));
  }

  for (const action of listActions) {
    context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.changesPlus.' + action, async data => {
      try {
        if (action === 'silentShelve') {
          if (!view?.visible) await vscode.commands.executeCommand(changesPlusView + '.focus');
          if (!view) return;
          await (started ??= start());
          if (!active) return;
          const root = active.rootUri.fsPath;
          if (data === undefined) await view.webview.postMessage({ type: 'silentShelveSelection', root });
          else await localAction(action, silentShelfData(data, root));
        } else if (isRecord(data) && data.root) {
          await localAction(action, data);
        } else if (action === 'newList' || action === 'shelve') {
          if (!view?.visible) await vscode.commands.executeCommand(changesPlusView + '.focus');
          if (!view) return;
          await (started ??= start());
          await localAction(action, { root: active?.rootUri.fsPath });
        }
      } catch (error) { report(error); }
    }));
  }

  for (const direction of [1, -1]) {
    const command = 'ideaGitGraph.changesPlus.' + (direction > 0 ? 'nextChange' : 'previousChange');
    context.subscriptions.push(vscode.commands.registerCommand(command, () =>
      view?.webview.postMessage({ type: 'navigateChange', direction })));
  }

  let shelfSearch: AbortController | undefined;
  async function receive(msg: unknown) {
    if (disposed || !view || !vscode.workspace.isTrusted || !isWebviewMessage(msg) || typeof msg.type !== 'string') return;
    if (msg.type === 'ready') {
      if (!started) await (started = start());
      else { await started; await reload(true); }
      return;
    }
    if (!active && msg.root === '' && !isLoading && discover) {
      if (msg.type === 'openFolder' && !hasFolder()) await vscode.commands.executeCommand('workbench.action.files.openFolder');
      else if (msg.type === 'initRepository' && hasFolder()) {
        await vscode.commands.executeCommand('git.init');
        if (!active) await discover?.();
      }
      return;
    }
    const repo = active;
    if (msg.type === 'searchShelf' && local && repo && msg.root === repo.rootUri.fsPath && typeof msg.query === 'string') {
      shelfSearch?.abort();
      const request = shelfSearch = new AbortController();
      const state = local;
      const cancel = () => request.abort();
      state.signal.addEventListener('abort', cancel);
      try {
        const results = await state.shelf.search(state.entries, msg.query, request.signal);
        if (!request.signal.aborted && state === local)
          await view.webview.postMessage({ type: 'shelfResults', root: msg.root, sequence: msg.sequence, results });
      } catch (error) {
        if (!request.signal.aborted) throw error;
      } finally {
        state.signal.removeEventListener('abort', cancel);
      }
      return;
    }
    if (!repo || isLoading || msg.root !== repo.rootUri.fsPath) return;
    if (msg.type === 'signingStatus') {
      signingRequest?.abort();
      const { signal } = signingRequest = new AbortController();
      const status = await new GitService(repo.rootUri.fsPath).signingDiagnostics(signal);
      if (!signal.aborted && active === repo && view)
        await view.webview.postMessage({ type: 'signingStatus', root: msg.root, status });
      return;
    }
    if (msg.type === 'cycleSort') {
      sortMode = changeSortModes[(changeSortModes.indexOf(sortMode) + 1) % changeSortModes.length];
      publish(false, true);
      await context.workspaceState.update(sortKey, sortMode);
      return;
    }
    if (msg.type === 'toggleTree') return setTree(!tree);
    if (msg.type === 'refresh') return vscode.commands.executeCommand('ideaGitGraph.refreshChangesPlus');
    if (Array.isArray(msg.paths) && ['rollback','deleteFiles','stage','unstage','copyReference','selectionPatch',
      'copyPatch','hunkAction','showDiff','diffNewTab','open','compareRef','showLocalHistory','compareLocalHistory'].includes(msg.type)) {
      if (!Array.isArray(msg.stagedPaths)) return;
      const selected = selectedChanges(rows,msg.paths,new Set(msg.stagedPaths));
      if (selected.length) await selectionAction(repo,new GitService(msg.root),msg.type,selected);
      return;
    }
    if (listActions.some(action => action === msg.type)) return localAction(msg.type, msg);
    if (msg.type === 'pushDialog' || msg.type === 'createPatch' || msg.type === 'stash') {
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
      await openChanges(repo, git, msg.staged, typeof msg.listId === 'string' ? msg.listId : undefined);
    } else if (msg.type === 'bulk') {
      if (typeof msg.folder !== 'string' || (msg.action !== 'stage' && msg.action !== 'unstage' && msg.action !== 'discard')) return;
      await bulkAction(repo, git, msg.action, msg.folder, typeof msg.listId === 'string' ? msg.listId : undefined);
    } else if (['open', 'discard', 'diff', 'stage', 'unstage', 'compareRef'].includes(msg.type)) {
      if (typeof msg.path !== 'string' || (msg.staged !== undefined && typeof msg.staged !== 'boolean')) return;
      const row = rows.find(item => item.path === msg.path && item.staged === (msg.staged === true));
      if (row) await fileAction(repo, git, row, msg.type);
    } else if (msg.type === 'option' && typeof msg.key === 'string') {
      const previous = draft.message;
      try {
        if (msg.key === 'amend' && msg.value === true && previous === filled.get(draft)) draft.message = '';
        await draft.change(msg.key, msg.value, async () => (await recent(git, 1))[0] ?? '');
      } catch (error) {
        if (msg.key === 'amend') await draft.change('amend', false, async () => '');
        throw error;
      } finally { publish(repo === active && previous !== draft.message); }
    } else if (msg.type === 'history' || msg.type === 'templates') {
      const previous = draft.message;
      const items: { label: string; detail: string; message: string }[] = [];
      const templates = msg.type === 'templates';
      if (templates) {
        const native = await nativeTemplate(git.repository);
        if (native) items.push({ label: 'Git', detail: native, message: native });
        const custom = vscode.workspace.getConfiguration('ideaGitGraph.commitTemplates', repo.rootUri)
          .get<Record<string, string>>('custom', {});
        for (const [label, value] of Object.entries(custom)) {
          if (typeof value !== 'string' || value.includes('\0')) continue;
          const message = expandTemplate(value, repo.state.HEAD?.name ?? '');
          items.push({ label, detail: message, message });
        }
      } else {
        for (const message of await recent(git)) {
          const [label, ...body] = message.split('\n');
          items.push({ label, detail: body.join(' ').trim(), message });
        }
      }
      const pick = await vscode.window.showQuickPick(items, {
        title: templates ? 'Commit Templates' : 'Recent Commit Messages', matchOnDetail: true
      });
      if (pick && repo === active && !isLoading && draft.message === previous) {
        draft.message = pick.message;
        filled.delete(draft);
        publish(true);
      }
    } else if (msg.type === 'commit' && typeof msg.message === 'string') {
      if (msg.message.includes('\0') || (msg.sync !== undefined && typeof msg.sync !== 'boolean') ||
          (msg.push !== undefined && typeof msg.push !== 'boolean') || (msg.sync && msg.push)) return;
      let included: Set<string> | undefined;
      if ((msg.included !== undefined || vscode.workspace.getConfiguration('ideaGitGraph', repo.rootUri).get<boolean>('commit.checkboxes', false)) && rows.length) {
        const known = new Set(rows.map(row => row.path));
        if (!Array.isArray(msg.included) || !msg.included.length || msg.included.some(path => !known.has(path)))
          throw new Error(t('Select changed files.'));
        included = new Set(msg.included);
        if (rows.some(row => included!.has(row.path) && (local?.lists.badges(row.path).length ?? 0) > 1))
          throw new Error(t('Commit split files from their changelist.'));
      }
      const staged = displayRows().filter(row => row.staged);
      const paths = msg.paths;
      if (!Array.isArray(paths) || paths.length !== staged.length ||
          staged.some((row, i) => row.path !== paths[i])) throw new Error('The selection changed. Review the files and retry.');
      draft.message = msg.message;
      await commit(repo, draft, git, msg.fixup === true ? 'fixup' : msg.sync === true ? 'sync' : msg.push === true ? 'push' : 'commit', undefined, included);
    }
  }

  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.changesPlus.shortcut', async action => {
    if (!active || isLoading || !vscode.workspace.isTrusted) return;
    try {
      if (action === 'history') await receive({type:'history', root:active.rootUri.fsPath});
      else if (action === 'commit') await view?.webview.postMessage({type:'focusMessage'});
      else if (hasGitState(active) && ['push','update','newBranch'].includes(action)) await popup?.(active,action);
    } catch (error) { report(error); }
  }));

  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.changesPlus.updateProject', async () => {
    const repo = active;
    if (!vscode.workspace.isTrusted || !repo) return;
    try {
      await runOperation(repo, async () => {
        await vscode.commands.executeCommand('ideaGitGraph.updateProject', { rootUri: repo.rootUri });
        await reload();
      }, false);
    } catch (error) { report(error); }
  }));

  async function setTree(value: boolean) {
    tree = value;
    publish(false, true);
    await vscode.commands.executeCommand('setContext', treeContext, tree);
    await context.workspaceState.update(treeKey, tree);
  }

  for (const [command, value] of [['changesPlusTree', true], ['changesPlusList', false]] as const) {
    context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.' + command, () => setTree(value)));
  }

  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.refreshChangesPlus', async () => {
    if (!vscode.workspace.isTrusted || !active) return;
    try {
      await runOperation(active, async () => {
        if (local) { local.entries = await local.shelf.list(); publish(false, true); }
      });
    }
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
        if (event.affectsConfiguration('ideaGitGraph.commit.checkboxes')) publish(false, true);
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
  return async (repo: GitRepository) => {
    await vscode.commands.executeCommand(changesPlusView + '.focus');
    await started;
    const draft = draftFor(repo.rootUri.fsPath);
    draft.options = { ...draft.options, amend: false, after: 'none' };
    if (active === repo) await reload(true);
    else await select(repo);
    await view?.webview.postMessage({type:'focusMessage'});
  };
}
