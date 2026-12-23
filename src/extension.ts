import * as vscode from 'vscode';
import { GitService, Commit, Ref } from './gitService';
import { errorMessage, getGitRepositories, getGitRepository, GitRepository } from './gitApi';
import { CommitAction, runCommitActionWorkflow } from './commitActions';
import { checkoutRef, sidebarRef } from './refCheckout';
import { createRefActions, RefAction } from './refActions';
import { createFileActions, FileAction } from './fileActions';
import { registerExplorerActions } from './explorerActions';
import { registerEditorBlame } from './editorBlame';
import { rebaseBranch, updateProject } from './updateProject';
import { registerBranchCompare } from './branchCompare';
import { t } from './l10n';
import { applyPatch, changesPatch, ChangeScope, checkPatch, commitsPatch, localChanges } from './patches';
import { tagSignatures } from './tagSignatures';
import { externalKey, GpgMissingError, gpgAvailable, gpgMissingMessage, isKeyId, normalizeKeyId } from './keyImport';
import { createPgpKeysPanel } from './pgpKeysPanel';
import { KeyMessage, deletePublicKey, manageExternalKeys, importKeyWorkflow, trustKeyWorkflow } from './keyWorkflows';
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
  let loadedFilters = '';
  let detailGeneration = 0;
  const requireGpg = async (repository: string) => {
    if (await gpgAvailable(repository)) return true;
    void vscode.window.showInformationMessage(gpgMissingMessage);
    await panel?.webview.postMessage({ type: 'gpgUnavailable' });
    return false;
  };
  let keysTab: ReturnType<typeof createPgpKeysPanel> | undefined;
  const notifyKeyChange = async (message: KeyMessage) => {
    if (message.state === 'done') keysTab?.refresh();
    await panel?.webview.postMessage(message);
  };
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.openPgpKeys', async (source?: vscode.SourceControl) => {
    try {
      if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
      const scm = source?.rootUri?.scheme === 'file' ? await getGitRepository(source.rootUri.fsPath) : undefined;
      const repository = scm?.rootUri.fsPath ?? service?.repository ?? keysTab?.repository ?? (await pickRepository())?.rootUri.fsPath;
      if (!repository || !await requireGpg(repository)) return;
      if (keysTab) { keysTab.reveal(repository); return; }
      const tab = createPgpKeysPanel(vscode, context, repository, notifyKeyChange);
      keysTab = tab;
      tab.panel.onDidDispose(() => { if (keysTab === tab) keysTab = undefined; });
    } catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
  }));
  context.subscriptions.push({ dispose: () => keysTab?.panel.dispose() });
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.manageExternalPgpKeys', async () => {
    try {
      if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
      const repository = service?.repository ?? (await pickRepository())?.rootUri.fsPath;
      if (repository && await requireGpg(repository)) await manageExternalKeys(vscode, repository, notifyKeyChange);
    } catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
  }));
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
  const updating = new Set<string>();
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.updateProject', async () => {
    if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage(t('IDEA Git requires a trusted workspace.')); return; }
    try {
      const repository = await pickRepository();
      if (!repository) return;
      const root = repository.rootUri.fsPath;
      if (updating.has(root)) { vscode.window.setStatusBarMessage(t('Project update already in progress'), 3000); return; }
      updating.add(root);
      try { await updateProject(vscode, repository, () => refreshGraph?.()); }
      finally { updating.delete(root); }
    } catch (error) { void vscode.window.showErrorMessage(t('Cannot update project: {0}', errorMessage(error))); }
  }));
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
    panel = vscode.window.createWebviewPanel('ideaGitGraph', 'Git Graph', vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media'), vscode.Uri.joinPath(context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist')] });
    const currentPanel = panel;
    const css = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'style.css'));
    const js = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'main.js'));
    const codicons = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist', 'codicon.css'));
    currentPanel.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src ${currentPanel.webview.cspSource}; style-src ${currentPanel.webview.cspSource} 'unsafe-inline'; script-src ${currentPanel.webview.cspSource};"><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="${codicons}"><link rel="stylesheet" href="${css}"></head><body><script src="${js}"></script></body></html>`;
    let logRequest: AbortController | undefined;
    currentPanel.onDidDispose(() => { logRequest?.abort(); if (panel === currentPanel) { panel = undefined; service = undefined; detailGeneration++; } });

    const send = (message: object) => currentPanel.webview.postMessage(message);
    const revisionUri = (git: GitService, revision: string, path: string) => vscode.Uri.from({ scheme, path: `/${path}`, query: JSON.stringify({ repository: git.repository, revision, path }) });
    const short = (name: string) => name.replace(/^refs\/(heads|remotes|tags)\//, '');
    const readSidebar = async (git: GitService) => {
      const [allRefs, stashes] = await Promise.all([git.refs(), git.stashes()]);
      const head = allRefs.find(ref => ref.head);
      const byHash = new Map<string, string[]>();
      const tree = { head: head ? short(head.name) : '', local: [] as string[], remote: [] as string[], tags: [] as string[], stashes };
      for (const ref of allRefs) {
        const name = short(ref.name);
        const names = byHash.get(ref.hash) ?? [];
        names.push(name);
        byHash.set(ref.hash, names);
        if (ref.name.startsWith('refs/heads/')) tree.local.push(name);
        else if (ref.name.startsWith('refs/remotes/')) tree.remote.push(name);
        else if (ref.name.startsWith('refs/tags/')) tree.tags.push(name);
      }
      return { allRefs, head, byHash, tree };
    };
    // Share an in-flight sidebar read if the user filters during a refresh.
    let sidebar: ReturnType<typeof readSidebar> | undefined;
    let displayedSidebar: typeof sidebar;
    const load = async (mode: 'refresh' | 'filter' | 'more' = 'refresh') => {
      if (!service || panel !== currentPanel) return;
      const git = service;
      logRequest?.abort();
      logRequest = new AbortController();
      const { signal } = logRequest;
      if (mode === 'refresh' || !sidebar) sidebar = readSidebar(git);
      const snapshot = sidebar;
      try {
        const { allRefs, head, byHash, tree } = await snapshot;
        if (signal.aborted) return;
        const changed = snapshot !== displayedSidebar;
        if (changed && filters.branch && !allRefs.some(ref => ref.name === filters.branch || short(ref.name) === filters.branch)) {
          filters = { ...filters, branch: '' };
        }
        const pageSize = Math.max(20, Math.min(500, vscode.workspace.getConfiguration('ideaGitGraph').get<number>('pageSize', 100)));
        const filterKey = JSON.stringify(filters);
        const sameFilters = filterKey === loadedFilters;
        const append = mode === 'more' && sameFilters;
        const limit = !append && sameFilters ? Math.max(pageSize, commits.length) : pageSize;
        const page = await git.log({
          signal, limit: limit + 1, skip: append ? commits.length : 0,
          ...(filters.branch ? { revision: filters.branch } : { all: true }),
          author: filters.user || undefined, since: filters.date || undefined, path: filters.path || undefined,
          text: filters.text, regex: filters.regex, caseSensitive: filters.caseSensitive
        });
        if (signal.aborted) return;
        refs = allRefs;
        commits = append ? commits.concat(page.slice(0, limit)) : page.slice(0, limit);
        loadedFilters = filterKey;
        displayedSidebar = snapshot;
        const state = selectedRepository.state;
        await send({ type: 'state', state: {
          commits: commits.map(commit => ({ ...commit, refs: byHash.get(commit.hash) || [] })),
          ...(changed ? { refs: tree, dirty: state.indexChanges.length + state.workingTreeChanges.length + state.untrackedChanges.length > 0,
            branch: state.HEAD?.name || tree.head, headHash: state.HEAD?.commit || head?.hash || '' } : {}),
          hasMore: page.length > limit, filters
        } });
      } catch (error) {
        if (signal.aborted) return;
        if (snapshot !== displayedSidebar) sidebar = undefined;
        throw error;
      }
    };
    const refresh = async () => {
      try { await selectedRepository.status(); }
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
    const busyKeys = new Set<string>();
    const keyAction = async (action: 'reviewPublicKey' | 'importPublicKey' | 'trustPublicKey' | 'deletePublicKey', repository: string, keyId: unknown, email: unknown, fingerprint: unknown) => {
      if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
      if (action === 'importPublicKey' && typeof keyId === 'string') keyId = normalizeKeyId(keyId);
      if (!isKeyId(keyId)) throw new Error(t('Invalid key ID'));
      if (busyKeys.has(keyId)) return;
      busyKeys.add(keyId);
      try {
        if (!await requireGpg(repository)) return;
        if (action === 'reviewPublicKey') {
          const key = await externalKey(repository, keyId);
          await send({ type: 'externalKey', keyId, fingerprint: key.fingerprint });
        } else if (action === 'deletePublicKey') await deletePublicKey(vscode, repository, keyId, fingerprint, notifyKeyChange);
        else if (action === 'trustPublicKey') await trustKeyWorkflow(vscode, repository, keyId, notifyKeyChange);
        else await importKeyWorkflow(vscode, repository, keyId, typeof email === 'string' ? email : undefined, notifyKeyChange);
      } catch (error) {
        if (!(error instanceof GpgMissingError)) throw error;
        void vscode.window.showInformationMessage(gpgMissingMessage);
        await send({ type: 'gpgUnavailable' });
      } finally { busyKeys.delete(keyId); }
    };
    const handleMessage = async (message: any) => {
      if (!service || !message || typeof message !== 'object') return;
      const git = service;
      try {
        if (message.type === 'ready' || message.type === 'refresh') {
          if (message.type === 'ready') await send({ type: 'init' });
          await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: t('Loading Git history') }, () => load());
        }
        else if (message.type === 'reviewPublicKey' || message.type === 'importPublicKey' || message.type === 'trustPublicKey' || message.type === 'deletePublicKey') await keyAction(message.type, git.repository, message.keyId, message.email, message.fingerprint);
        else if (message.type === 'loadMore') await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: t('Loading Git history') }, () => load('more'));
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
          if (selected !== undefined) { filters = { ...filters, [key]: selected }; await load('filter'); }
        }
        else if (message.type === 'filter') {
          const value = message.filters || {};
          filters = { text: String(value.text || ''), branch: String(value.branch || ''), user: String(value.user || ''), date: String(value.date || ''), path: String(value.path || ''), regex: value.regex === true, caseSensitive: value.caseSensitive === true };
          await load('filter');
        } else if (message.type === 'select' && typeof message.hash === 'string') {
          const id = ++detailGeneration;
          const detail = await git.commitDetails(message.hash, true);
          if (id !== detailGeneration) return;
          const signature = detail.signature;
          const diff = message.compare ? await git.diff(message.hash, message.compare) : detail.diff;
          if (id !== detailGeneration) return;
          // Only tags on this commit; detail.refs also lists every ref that merely contains it.
          const tags = detail.refs.filter(ref => ref.name.startsWith('refs/tags/') && ref.hash === detail.hash).map(ref => ref.name);
          await send({ type: 'details', details: { hash: detail.hash, message: `${detail.subject}\n${detail.body}`, author: detail.author, email: detail.email, date: detail.date, committer: detail.committer, signature, refs: detail.refs.map(ref => ref.name.replace(/^refs\/(heads|remotes|tags)\//, '')), files: diff.files.map(file => ({ ...file, oldPath: file.originalPath })) } });
          if (!tags.length) return;
          // Verification can be slow (gpg), so it follows the details instead of delaying them.
          const signatures = await tagSignatures(git.repository, tags).catch(() => null);
          if (id === detailGeneration) await send({ type: 'tagSignatures', hash: detail.hash, tags: signatures });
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
          if (message.action === 'checkout' && message.kind !== undefined) {
            if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
            const ref = sidebarRef(message.kind, message.target);
            const proceed = t('Continue');
            const prompt = message.kind === 'tags'
              ? t('Check out tag {0}? This will detach HEAD.', message.target)
              : t('Check out branch {0}?', message.target);
            if (await vscode.window.showWarningMessage(prompt, { modal: true }, proceed) !== proceed) return;
            try { await checkoutRef(vscode.window, git, ref); }
            finally { await refresh(); }
            return;
          }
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
          const run = (option = extra) => vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: t('Git: {0}', message.action) },
            () => message.action === 'rebase'
              ? rebaseBranch(vscode, git, selectedRepository.rootUri, message.target)
              : git.action(message.action, message.target, option));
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
      const disposable = vscode.commands.registerCommand(`ideaGitGraph.context.${action}`, (data: { target?: string; hash?: string; kind?: string; webviewSection?: string }) => {
        if (action === 'checkout' && data?.webviewSection !== 'commit') {
          if (!data?.target || !data.kind) return;
          return handleMessage({ type: 'action', action, target: data.target, kind: data.kind });
        }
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