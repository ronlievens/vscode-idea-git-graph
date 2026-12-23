import * as vscode from 'vscode';
import { groupChanges } from './localChanges';
import { GitService, Commit, Ref } from './gitService';
import { errorMessage, getGitRepositories, getGitRepository, GitRepository } from './gitApi';
import { CommitAction, runCommitActionWorkflow } from './commitActions';
import { createRefActions, RefAction } from './refActions';
import { createFileActions, FileAction } from './fileActions';
import { registerExplorerActions } from './explorerActions';
import { registerEditorBlame } from './editorBlame';
import { registerBranchCompare } from './branchCompare';
import { t } from './l10n';
import { applyPatch, changesPatch, ChangeScope, checkPatch, commitsPatch, localChanges } from './patches';
import { sep } from 'node:path';
const scheme = 'idea-git-graph';

const patchFilters = { Patch: ['patch', 'diff'] };

async function pickRepository(): Promise<GitRepository | undefined> {
  const repositories = (await getGitRepositories()).filter(repository => repository.rootUri.scheme === 'file');
  if (!repositories.length) { void vscode.window.showWarningMessage(t('Open a local repository with the built-in Git extension enabled.')); return undefined; }
  return repositories.length === 1 ? repositories[0] : (await vscode.window.showQuickPick(repositories.map(repository => ({ label: vscode.workspace.asRelativePath(repository.rootUri), description: repository.rootUri.fsPath, repository })), { placeHolder: t('Choose a repository') }))?.repository;
}

async function pickPatchDestination(defaultUri?: vscode.Uri): Promise<vscode.Uri | undefined> {
  return vscode.window.showSaveDialog({ ...(defaultUri ? { defaultUri } : {}), filters: patchFilters, saveLabel: t('Save patch') });
}

async function savePatch(destination: vscode.Uri, patch: Buffer): Promise<void> {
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
  try { await applyPatch(root, source.fsPath); }
  catch (error) {
    const threeWay = t('Try 3-Way Merge');
    const reject = t('Apply with Rejects');
    const choice = await vscode.window.showWarningMessage(t('The patch does not apply cleanly. Nothing was changed.'), { modal: true, detail: `${errorMessage(error)}\n\n${t('A 3-way merge can leave conflicts to resolve. Applying with rejects writes failed parts to .rej files.')}` }, threeWay, reject);
    if (choice !== threeWay && choice !== reject) return;
    try { await applyPatch(root, source.fsPath, choice === threeWay ? '3way' : 'reject'); }
    catch (retryError) {
      if (choice === threeWay && (await localChanges(root)).conflicted) void vscode.window.showWarningMessage(t('Patch applied with conflicts. Resolve them before committing.'));
      else if (choice === reject) void vscode.window.showWarningMessage(t('Not everything could be applied. Check the working tree and any .rej files: {0}', errorMessage(retryError)));
      else throw retryError;
      return;
    }
  }
  void vscode.window.showInformationMessage(t('Patch applied.'));
}

export function activate(context: vscode.ExtensionContext): void {
  registerBranchCompare(context);
  registerExplorerActions(context);
  registerEditorBlame(context);
  let panel: vscode.WebviewPanel | undefined;
  let service: GitService | undefined;
  let commits: Commit[] = [];
  let refs: Ref[] = [];
  let filters = { text: '', branch: '', user: '', date: '', path: '', regex: false, caseSensitive: false };
  let generation = 0;
  let loadedFilters = '';
  let detailGeneration = 0;
  const contentProvider = vscode.workspace.registerTextDocumentContentProvider(scheme, {
    async provideTextDocumentContent(uri) {
      const { repository, revision, path } = JSON.parse(uri.query) as { repository: string; revision: string; path: string };
      if (!revision) return '';
      return new GitService(repository).content(revision, path);
    }
  });
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.stash', async () => {
    if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage(t('IDEA Git requires a trusted workspace.')); return; }
    try {
      const repository = await pickRepository();
      if (!repository) return;
      await createRefActions(new GitService(repository.rootUri.fsPath), () => repository.status()).run('stash');
    } catch (error) { void vscode.window.showErrorMessage(t('Cannot open Git repository: {0}', String(error))); }
  }));
  let refreshGraph: (() => Promise<void>) | undefined;
  for (const [command, run] of [['applyPatch', applyPatchFile], ['createPatch', createChangesPatch]] as const) {
    context.subscriptions.push(vscode.commands.registerCommand(`ideaGitGraph.${command}`, async () => {
      if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage(t('IDEA Git requires a trusted workspace.')); return; }
      try {
        const repository = await pickRepository();
        if (!repository) return;
        try { await run(repository); }
        finally {
          if (command === 'applyPatch') { await repository.status(); await refreshGraph?.(); }
        }
      } catch (error) { void vscode.window.showErrorMessage(t('Git action failed: {0}', errorMessage(error))); }
    }));
  }
  context.subscriptions.push(contentProvider, vscode.commands.registerCommand('ideaGitGraph.open', async () => {
    if (panel) { panel.reveal(); return; }
    if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage(t('IDEA Git requires a trusted workspace.')); return; }
    let selectedRepository: GitRepository;
    try {
      const repositories = (await getGitRepositories()).filter(repository => repository.rootUri.scheme === 'file');
      if (!repositories.length) { void vscode.window.showWarningMessage(t('Open a local repository with the built-in Git extension enabled.')); return; }
      const picked = repositories.length === 1 ? repositories[0] : (await vscode.window.showQuickPick(repositories.map(repository => ({ label: vscode.workspace.asRelativePath(repository.rootUri), description: repository.rootUri.fsPath, repository })), { placeHolder: t('Choose a repository') }))?.repository;
      if (!picked) return;
      selectedRepository = picked;
      service = new GitService(picked.rootUri.fsPath);
    } catch (error) { void vscode.window.showErrorMessage(t('Cannot open Git repository: {0}', String(error))); return; }
    commits = []; loadedFilters = ''; filters = { text: '', branch: '', user: '', date: '', path: '', regex: false, caseSensitive: false };
    panel = vscode.window.createWebviewPanel('ideaGitGraph', 'Git Graph', vscode.ViewColumn.One, { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media'), vscode.Uri.joinPath(context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist')] });
    const currentPanel = panel;
    const css = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'style.css'));
    const js = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'main.js'));
    const codicons = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist', 'codicon.css'));
    currentPanel.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src ${currentPanel.webview.cspSource}; style-src ${currentPanel.webview.cspSource} 'unsafe-inline'; script-src ${currentPanel.webview.cspSource};"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="${codicons}"><link rel="stylesheet" href="${css}"></head><body><script src="${js}"></script></body></html>`;
    currentPanel.onDidDispose(() => { if (panel === currentPanel) { panel = undefined; service = undefined; generation++; detailGeneration++; } });

    const send = (message: object) => currentPanel.webview.postMessage(message);
    const revisionUri = (git: GitService, revision: string, path: string) => vscode.Uri.from({ scheme, path: `/${path}`, query: JSON.stringify({ repository: git.repository, revision, path }) });
    const load = async (append = false) => {
      if (!service) return;
      const git = service;
      const id = ++generation;
      const repository = await getGitRepository(git.repository);
      const pageSize = Math.max(20, Math.min(500, vscode.workspace.getConfiguration('ideaGitGraph').get<number>('pageSize', 100)));
      // Only extend or keep the loaded pages when they were loaded with the current filters.
      const filterKey = JSON.stringify(filters);
      const sameFilters = filterKey === loadedFilters;
      append = append && sameFilters;
      const limit = !append && sameFilters ? Math.max(pageSize, commits.length) : pageSize;
      const [page, nextRefs, statusEntries, stashes] = await Promise.all([
        git.log({ limit: limit + 1, skip: append ? commits.length : 0, ...(filters.branch ? { revision: filters.branch } : { all: true }), ...(filters.user ? { author: filters.user } : {}), ...(filters.date ? { since: filters.date } : {}), ...(filters.path ? { path: filters.path } : {}), ...(filters.text ? { text: filters.text, regex: filters.regex, caseSensitive: filters.caseSensitive } : {}) }),
        git.refs(), git.status(), git.stashes()
      ]);
      if (id !== generation) return;
      refs = nextRefs;
      commits = append ? commits.concat(page.slice(0, limit)) : page.slice(0, limit);
      loadedFilters = filterKey;
      const short = (name: string) => name.replace(/^refs\/(heads|remotes|tags)\//, '');
      const head = refs.find(ref => ref.head);
      const refsByHash = new Map<string, string[]>();
      for (const ref of refs) {
        const names = refsByHash.get(ref.hash) || [];
        names.push(short(ref.name));
        refsByHash.set(ref.hash, names);
      }
      await send({ type: 'state', state: {
        commits: commits.map(commit => ({ ...commit, refs: refsByHash.get(commit.hash) || [] })),
        refs: { head: head ? short(head.name) : '', local: refs.filter(ref => ref.name.startsWith('refs/heads/')).map(ref => short(ref.name)), remote: refs.filter(ref => ref.name.startsWith('refs/remotes/')).map(ref => short(ref.name)), tags: refs.filter(ref => ref.name.startsWith('refs/tags/')).map(ref => short(ref.name)), stashes },
        localChanges: groupChanges(statusEntries), localCount: statusEntries.length,
        hasMore: page.length > limit, branch: repository?.state.HEAD?.name || (head ? short(head.name) : ''), headHash: repository?.state.HEAD?.commit || head?.hash || '', filters
      } });
    };
    const refresh = async () => {
      if (!service) return;
      const branch = filters.branch;
      if (branch) {
        const available = await service.refs();
        if (filters.branch === branch && !available.some(ref => ref.name === branch || ref.name.replace(/^refs\/(heads|remotes|tags)\//, '') === branch)) {
          filters = { ...filters, branch: '' };
        }
      }
      try { await (await getGitRepository(service.repository))?.status(); }
      finally { await load(); }
    };
    refreshGraph = () => load();
    currentPanel.onDidDispose(() => { if (!panel) refreshGraph = undefined; });
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const repositoryListener = selectedRepository.state.onDidChange(() => {
      if (refreshTimer) clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        void load().catch(error => {
          const text = error instanceof Error ? error.message : String(error);
          void send({ type: 'error', message: text });
          void vscode.window.showErrorMessage(text);
        });
      }, 200);
    });
    currentPanel.onDidDispose(() => {
      repositoryListener.dispose();
      if (refreshTimer) clearTimeout(refreshTimer);
    });
    const handleMessage = async (message: any) => {
      if (!service || !message || typeof message !== 'object') return;
      const git = service;
      try {
        if (message.type === 'ready' || message.type === 'refresh') {
          if (message.type === 'ready') await send({ type: 'init' });
          await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: t('Loading Git history') }, () => load());
        }
        else if (message.type === 'loadMore') await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: t('Loading Git history') }, () => load(true));
        else if (message.type === 'pickFilter' && ['branch', 'user', 'date', 'path'].includes(message.filter)) {
          const key = message.filter as 'branch' | 'user' | 'date' | 'path';
          let selected: string | undefined;
          if (key === 'branch') {
            const choices = refs.filter(ref => !ref.name.startsWith('refs/tags/')).map(ref => ref.name.replace(/^refs\/(heads|remotes)\//, ''));
            const all = t('All branches');
            selected = await vscode.window.showQuickPick([all, ...choices], { placeHolder: t('Filter by branch') });
            if (selected === all) selected = '';
          } else if (key === 'user') {
            const all = t('All users');
            selected = await vscode.window.showQuickPick([all, ...Array.from(new Set(commits.map(commit => commit.author)))], { placeHolder: t('Filter by author') });
            if (selected === all) selected = '';
          } else if (key === 'date') {
            const dates = [{ label: t('Any time'), value: '' }, { label: t('1 day ago'), value: '1 day ago' }, { label: t('1 week ago'), value: '1 week ago' }, { label: t('1 month ago'), value: '1 month ago' }, { label: t('1 year ago'), value: '1 year ago' }];
            selected = (await vscode.window.showQuickPick(dates, { placeHolder: t('Commits since') }))?.value;
          } else selected = await vscode.window.showInputBox({ prompt: t('Repository-relative path (leave empty to clear)'), value: filters.path });
          if (selected !== undefined) { filters = { ...filters, [key]: selected }; await load(); }
        }
        else if (message.type === 'filter') {
          const value = message.filters || {};
          filters = { text: String(value.text || ''), branch: String(value.branch || ''), user: String(value.user || ''), date: String(value.date || ''), path: String(value.path || ''), regex: value.regex === true, caseSensitive: value.caseSensitive === true };
          await load();
        } else if (message.type === 'localChange') {
          if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
          const { action, localGroup, path } = message;
          if (!['conflicts', 'staged', 'changes', 'untracked'].includes(localGroup)) return;
          const groups = groupChanges(await git.status(action === 'open'));
          const files = groups[localGroup as keyof typeof groups].filter(file => path === file.path || message.wholeGroup === true);
          if (!files.length) return;
          const staged = localGroup === 'staged';
          if (action === 'open' && path === files[0].path) {
            const file = files[0];
            const working = vscode.Uri.joinPath(selectedRepository.rootUri, path);
            if (['?', 'A', 'U'].includes(file.status)) {
              await vscode.window.showTextDocument(working);
              return;
            }
            const before = revisionUri(git, 'blob:' + (staged ? file.headBlob : file.indexBlob), file.originalPath || path);
            const after = file.status === 'D' ? revisionUri(git, '', path) : staged ? revisionUri(git, 'blob:' + file.indexBlob, path) : working;
            await vscode.commands.executeCommand('vscode.diff', before, after, staged ? t('{0} (HEAD ↔ Index)', path) : t('{0} (Index ↔ Working Tree)', path));
            return;
          }
          const paths = files.flatMap(file => file.status === 'R' && file.originalPath ? [file.originalPath, file.path] : [file.path]);
          if (action === 'rollback' && localGroup === 'changes') {
            const confirm = t('Rollback');
            const prompt = files.length === 1 ? t('Discard unstaged changes to {0}?', files[0].path) : t('Discard unstaged changes to {0} files?', files.length);
            if (await vscode.window.showWarningMessage(prompt, { modal: true }, confirm) !== confirm) return;
            await git.rollback(paths);
          } else if (action === 'stage' && !staged) await git.stage(paths);
          else if (action === 'unstage' && staged) await git.unstage(paths);
          else return;
          await refresh();
        } else if (message.type === 'select' && typeof message.hash === 'string') {
          const id = ++detailGeneration;
          const detail = await git.commitDetails(message.hash);
          const diff = message.compare ? await git.diff(message.hash, message.compare) : detail.diff;
          if (id !== detailGeneration) return;
          await send({ type: 'details', details: { hash: detail.hash, message: `${detail.subject}\n${detail.body}`, author: detail.author, email: detail.email, date: detail.date, signature: detail.signature, refs: detail.refs.map(ref => ref.name.replace(/^refs\/(heads|remotes|tags)\//, '')), files: diff.files.map(file => ({ ...file, oldPath: file.originalPath })) } });
        } else if (message.type === 'diff' && typeof message.hash === 'string' && typeof message.path === 'string') {
          const detail = await git.commitDetails(message.hash);
          const diff = message.compare ? await git.diff(message.hash, message.compare) : detail.diff;
          const file = diff.files.find(item => item.path === message.path);
          if (!file) throw new Error(t('File is not part of this comparison'));
          const base = message.compare || detail.parents[0] || '';
          await vscode.commands.executeCommand('vscode.diff', revisionUri(git, file.status.startsWith('A') ? '' : base, file.originalPath || file.path), revisionUri(git, file.status.startsWith('D') ? '' : detail.hash, file.path), `${file.path} (${base.slice(0, 7) || t('empty')} ↔ ${detail.hash.slice(0, 7)})`);
        } else if (message.type === 'multiDiff' && typeof message.hash === 'string' && typeof message.compare === 'string') {
          const detail = await git.commitDetails(message.hash);
          const base = (await git.commitDetails(message.compare)).hash;
          const diff = await git.diff(detail.hash, base);
          const resources = diff.files.map(file => [
            vscode.Uri.joinPath(vscode.Uri.file(git.repository), file.path),
            revisionUri(git, file.status.startsWith('A') ? '' : base, file.originalPath || file.path),
            revisionUri(git, file.status.startsWith('D') ? '' : detail.hash, file.path)
          ]);
          await vscode.commands.executeCommand('vscode.changes', t('Changes ({0} ↔ {1})', base.slice(0, 7), detail.hash.slice(0, 7)), resources);
        } else if (message.type === 'action' && ['multiSquash', 'multiCherryPick', 'multiRevert', 'multiDrop', 'copyRevisions', 'createPatch'].includes(message.action)) {
          if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
          if (!Array.isArray(message.hashes) || !message.hashes.every((hash: unknown) => typeof hash === 'string')) throw new Error(t('Expected commit hashes'));
          if (message.action === 'copyRevisions') {
            if (!message.hashes.length || message.hashes.some((hash: string) => !hash)) throw new Error(t('Expected commit hashes'));
            await vscode.env.clipboard.writeText(message.hashes.join('\n'));
          } else if (message.action === 'createPatch') {
            if (!message.hashes.length || message.hashes.some((hash: string) => !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(hash))) throw new Error(t('Expected full commit hashes'));
            const destination = await pickPatchDestination();
            if (!destination) return;
            await savePatch(destination, await commitsPatch(git.repository, message.hashes));
          } else {
            try { await runCommitActionWorkflow(git.repository, message.action as CommitAction['type'], message.hashes); }
            finally { await refresh(); }
          }
        } else if (message.type === 'action' && typeof message.action === 'string' && typeof message.target === 'string') {
          const commitActions: CommitAction['type'][] = ['undo', 'drop', 'fixup', 'squash', 'reset', 'cherryPick', 'revert', 'interactiveRebase', 'editMessage'];
          const refActions: RefAction[] = ['stash', 'stashApply', 'stashPop', 'stashDrop', 'stashBranch', 'fetch', 'pull', 'push', 'remoteManage', 'createTag', 'deleteTag', 'pushTag', 'deleteRemoteTag', 'deleteRemoteBranch', 'fetchAllPrune', 'remoteAdd', 'remoteRemove', 'pullBranch', 'pushBranch'];
          if (commitActions.includes(message.action)) {
            let success = false;
            try { success = await runCommitActionWorkflow(git.repository, message.action as CommitAction['type'], message.target); }
            finally { await refresh(); }
            if (success && message.action === 'undo') void vscode.window.showInformationMessage(t('Commit undone; changes remain staged.'));
            return;
          }
          if (refActions.includes(message.action)) {
            await createRefActions(git, refresh).run(message.action as RefAction, message.target || undefined);
            return;
          }
          let extra: string | undefined;
          if (message.action === 'createBranch') {
            extra = await vscode.window.showInputBox({ prompt: t('Name for new branch') });
            if (!extra) return;
          }
          if (message.action !== 'createBranch') {
            const proceed = t('Continue');
            const confirm = await vscode.window.showWarningMessage(message.target ? t('Run {0} on {1}?', message.action, message.target) : t('Run {0}?', message.action), { modal: true }, proceed);
            if (confirm !== proceed) return;
          }
          const run = (option = extra) => vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Git: {0}', message.action) }, () => git.action(message.action, message.target, option));
          try {
            try { await run(); }
            catch (error) {
              if (message.action !== 'deleteBranch' || await git.isMerged(message.target)) throw error;
              const force = t('Force Delete');
              if (await vscode.window.showWarningMessage(t('Branch {0} is not fully merged. Delete it anyway?', message.target), { modal: true, detail: t('Commits that exist only on this branch can be lost.') }, force) === force) await run('force');
            }
          }
          finally { await refresh(); }
        }
      } catch (error) { const text = errorMessage(error); await send({ type: 'error', message: text }); void vscode.window.showErrorMessage(text); }
    };
    const messageListener = currentPanel.webview.onDidReceiveMessage(handleMessage);
    currentPanel.onDidDispose(() => messageListener.dispose());
    for (const action of ['stage', 'unstage', 'rollback']) {
      const disposable = vscode.commands.registerCommand(`ideaGitGraph.local.${action}`, data =>
        handleMessage({ type: 'localChange', action, localGroup: data?.localGroup, path: data?.path, wholeGroup: data?.wholeGroup }));
      currentPanel.onDidDispose(() => disposable.dispose());
    }
    for (const action of ['multiSquash', 'multiCherryPick', 'multiRevert', 'multiDrop', 'copyRevisions', 'createPatch']) {
      const disposable = vscode.commands.registerCommand(`ideaGitGraph.context.${action}`, (data: { hashes?: string[]; hash?: string }) => {
        // A single commit row has a hash but no selection.
        const single = action === 'createPatch' && data?.hash ? [data.hash] : undefined;
        return handleMessage({ type: 'action', action, hashes: data?.hashes ?? single });
      });
      currentPanel.onDidDispose(() => disposable.dispose());
    }
    const actions = ['checkout', 'merge', 'rebase', 'createBranch', 'deleteBranch', 'deleteRemoteBranch', 'cherryPick', 'revert', 'reset', 'undo', 'drop', 'fixup', 'squash', 'interactiveRebase', 'editMessage', 'stash', 'stashApply', 'stashPop', 'stashDrop', 'stashBranch', 'remoteManage', 'createTag', 'deleteTag', 'pushTag', 'deleteRemoteTag'];
    for (const action of actions) {
      const disposable = vscode.commands.registerCommand(`ideaGitGraph.context.${action}`, (data: { target?: string; hash?: string }) => {
        if (data && typeof (data.target || data.hash) === 'string') void handleMessage({ type: 'action', action, target: data.target || data.hash });
        else if (['stash', 'remoteManage'].includes(action)) void handleMessage({ type: 'action', action, target: '' });
      });
      currentPanel.onDidDispose(() => disposable.dispose());
    }
    for (const action of ['fetch', 'pull', 'push']) {
      const disposable = vscode.commands.registerCommand(`ideaGitGraph.context.${action}`, () => {
        void handleMessage({ type: 'action', action: action === 'fetch' ? 'fetch' : `${action}Branch`, target: '' });
      });
      currentPanel.onDidDispose(() => disposable.dispose());
    }
    const fileActions: Record<string, FileAction> = {
      showDiffNewTab: 'diffNewTab', compareLocal: 'diffLocal', compareBeforeLocal: 'compareBeforeLocal',
      editSource: 'edit', cherryPickSelectedChanges: 'cherryPick', revertSelectedChanges: 'revert',
      createPatch: 'patch', getFromRevision: 'getFromRevision', historyUpToHere: 'history',
      showChangesToParents: 'showChangesToParents'
    };
    for (const [command, type] of Object.entries(fileActions)) {
      const disposable = vscode.commands.registerCommand(`ideaGitGraph.file.${command}`, async (data: { hash?: string; path?: string; compare?: string }) => {
        if (!service || !data || typeof data.hash !== 'string' || typeof data.path !== 'string') return;
        try {
          await createFileActions(service, refresh).run({ type, hash: data.hash, paths: [data.path], ...(typeof data.compare === 'string' ? { compare: data.compare } : {}) });
        } catch (error) { void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)); }
      });
      currentPanel.onDidDispose(() => disposable.dispose());
    }
    const diffCommand = vscode.commands.registerCommand('ideaGitGraph.context.showDiff', (data: { hash?: string; path?: string; compare?: string }) => {
      if (data && typeof data.hash === 'string' && typeof data.path === 'string') void handleMessage({ type: 'diff', ...data });
    });
    const copyCommand = vscode.commands.registerCommand('ideaGitGraph.context.copyPath', (data: { path?: string }) => {
      if (data && typeof data.path === 'string') void vscode.env.clipboard.writeText(data.path);
    });
    const openRevision = vscode.commands.registerCommand('ideaGitGraph.context.openRevision', async (data: { hash?: string; path?: string; compare?: string }) => {
      if (!service || !data || typeof data.hash !== 'string' || typeof data.path !== 'string') return;
      try {
        const detail = await service.commitDetails(data.hash);
        const diff = data.compare ? await service.diff(data.hash, data.compare) : detail.diff;
        if (!diff.files.some(file => file.path === data.path)) throw new Error(t('File is not part of this comparison'));
        const uri = vscode.Uri.from({ scheme, path: `/${data.path}`, query: JSON.stringify({ repository: service.repository, revision: detail.hash, path: data.path }) });
        await vscode.window.showTextDocument(uri);
      } catch (error) { void vscode.window.showErrorMessage(String(error)); }
    });
    const revertFile = vscode.commands.registerCommand('ideaGitGraph.context.revertFile', async (data: { hash?: string; path?: string; compare?: string }) => {
      if (!service || !data || typeof data.hash !== 'string' || typeof data.path !== 'string') return;
      const git = service;
      try {
        const detail = await git.commitDetails(data.hash);
        const diff = data.compare ? await git.diff(data.hash, data.compare) : detail.diff;
        if (!diff.files.some(file => file.path === data.path)) throw new Error(t('File is not part of this comparison'));
        const restore = t('Restore');
        if (await vscode.window.showWarningMessage(t('Restore {0} to {1}? This replaces the staged and working file.', data.path, detail.hash.slice(0, 7)), { modal: true }, restore) !== restore) return;
        try { await git.restoreFile(detail.hash, data.path); }
        finally { await (await getGitRepository(git.repository))?.status(); await load(); }
        await vscode.window.showTextDocument(vscode.Uri.joinPath(vscode.Uri.file(git.repository), data.path));
      } catch (error) { void vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error)); }
    });
    currentPanel.onDidDispose(() => { diffCommand.dispose(); copyCommand.dispose(); openRevision.dispose(); revertFile.dispose(); });
  }));
}