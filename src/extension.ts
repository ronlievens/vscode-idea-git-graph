import { commitActions, emptyFilters, multiActions, oneOf, parseGraphMessage, refActions } from './graphMessages';
import { isProtectedBranch, isHash, isRecord, isRepositoryPath } from './validation';
import { webviewSecurity, webviewSender } from './webviewSecurity';
import { runBisect } from './bisectActions';
import { registerCommitViews } from './commitViews';
import { showReflog } from './reflog';
import { worktreeAction } from './worktrees';
import { registerOperationIndicator } from './operationIndicator';
import { syncTreeIndent } from './treeIndent';
import * as vscode from 'vscode';
import { CommitDetailsCache } from './commitDetailsCache';
import { GitService, Commit, Ref } from './gitService';
import { errorMessage, getGitRepositories, getGitRepository, GitRepository } from './gitApi';
import { runCommitActionWorkflow } from './commitActions';
import { checkoutRef, commitCheckoutTarget, sidebarRef } from './refCheckout';
import { createRefActions } from './refActions';
import { createFileActions, FileAction } from './fileActions';
import { registerExplorerActions } from './explorerActions';
import { registerEditorBlame } from './editorBlame';
import { rebaseBranch, updateProject } from './updateProject';
import { registerBranchCompare } from './branchCompare';
import { t } from './l10n';
import { applyPatch, changesPatch, ChangeScope, checkPatch, commitsPatch, localChanges } from './patches';
import { tagSignatures } from './tagSignatures';
import { externalKey, GpgMissingError, gpgAvailable, gpgMissingMessage, isKeyId } from './keyImport';
import { createPgpKeysPanel } from './pgpKeysPanel';
import { KeyMessage, deletePublicKey, manageExternalKeys, importKeyWorkflow, trustKeyWorkflow } from './keyWorkflows';
import { realpath } from 'node:fs/promises';
import { relative, sep } from 'node:path';
import { revisionScheme, revisionUri } from './revisionUri';

const patchFilters = { Patch: ['patch', 'diff'] };

async function pickRepository(source?: vscode.SourceControl): Promise<GitRepository | undefined> {
  if (source?.rootUri) {
    if (source.rootUri.scheme !== 'file') return;
    return getGitRepository(source.rootUri.fsPath);
  }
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

async function openComparison(git: GitService, hash: string, base: string, details?: CommitDetailsCache, signal?: AbortSignal) {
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

export function activate(context: vscode.ExtensionContext): void {
  registerBranchCompare(context);
  registerEditorBlame(context);
  let timings: vscode.OutputChannel | undefined;
  let panel: vscode.WebviewPanel | undefined;
  let service: GitService | undefined;
  let refreshGraph: (() => Promise<void>) | undefined;
  let reveal: { repo: GitRepository; hash: string; done: (shown: boolean) => void } | undefined;
  async function showBisectCommit(repo: GitRepository, hash: string) {
    if (panel && service?.repository !== repo.rootUri.fsPath) panel.dispose();
    reveal?.done(false);
    const shown = new Promise<boolean>(done => { reveal = { repo, hash, done }; });
    if (panel) {
      panel.reveal();
      await refreshGraph?.();
    } else await openGraph(repo);
    if (!panel) return false;
    return shown;
  }
  const updateIndicator = registerOperationIndicator(context, () => panel?.active ? service?.repository : undefined,
    () => refreshGraph?.(), showBisectCommit);
  registerExplorerActions(context, updateIndicator);
  async function refreshRepository(repo: GitRepository) {
    updateIndicator(repo);
    try { await repo.status(); }
    finally { if (service?.repository === repo.rootUri.fsPath) await refreshGraph?.(); }
  }
  registerCommitViews(context, refreshRepository);
  function repositoryCommand(id: string, run: (git: GitService, refresh: () => Promise<void>) => Promise<unknown>) {
    context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.' + id, async (source?: vscode.SourceControl) => {
      try {
        if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
        const root = source?.rootUri?.fsPath || service?.repository;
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
    const config = vscode.workspace.getConfiguration('git', repo.rootUri);
    const protectedBranches = config.get<string[]>('branchProtection', []);
    if (isProtectedBranch(protectedBranches, branch, target)) throw new Error(t('Cannot force push a protected branch.'));
    const button = t('Force Push');
    if (config.get('confirmForcePush', true) && await vscode.window.showWarningMessage(
      t('Force push {0} to {1}/{2}?', branch, dest.remote, target),
      { modal: true, detail: t('This can remove commits from the remote branch.') }, button) !== button) return;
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
  repositoryCommand('showReflog', (git, refresh) => showReflog(git, refresh, openComparison));
  repositoryCommand('addWorktree', worktreeAction);
  repositoryCommand('manageRemotes', (git, refresh) => createRefActions(git, refresh).run('remoteManage'));
  context.subscriptions.push({ dispose: () => panel?.dispose() });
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
  const contentProvider = vscode.workspace.registerTextDocumentContentProvider(revisionScheme, {
    async provideTextDocumentContent(uri) {
      if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
      const data: unknown = JSON.parse(uri.query);
      if (!isRecord(data) || typeof data.repository !== 'string' || !isRepositoryPath(data.path)
        || (data.revision !== '' && !isHash(data.revision))) throw new Error(t('Invalid revision URI'));
      if (!data.revision) return '';
      const repo = await getGitRepository(data.repository);
      if (!repo) throw new Error(t('Repository is no longer open.'));
      return new GitService(repo.rootUri.fsPath).content(data.revision, data.path);
    }
  });
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.stash', async (source?: vscode.SourceControl) => {
    if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage(t('IDEA Git requires a trusted workspace.')); return; }
    try {
      if (source && !source.rootUri) return;
      const repository = await pickRepository(source);
      if (!repository) return;
      await createRefActions(new GitService(repository.rootUri.fsPath), () => { updateIndicator(repository); return repository.status(); }).run('stash');
    } catch (error) { void vscode.window.showErrorMessage(t('Cannot open Git repository: {0}', String(error))); }
  }));

  const updating = new Set<string>();
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.updateProject', async (source?: vscode.SourceControl) => {
    if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage(t('IDEA Git requires a trusted workspace.')); return; }
    try {
      const repository = await pickRepository(source);
      if (!repository) return;
      const root = repository.rootUri.fsPath;
      if (updating.has(root)) { vscode.window.setStatusBarMessage(t('Project update already in progress'), 3000); return; }
      updating.add(root);
      try { await updateProject(vscode, repository, () => service?.repository === root ? refreshGraph?.() : undefined); }
      finally { updateIndicator(repository); updating.delete(root); }
    } catch (error) { void vscode.window.showErrorMessage(t('Cannot update project: {0}', errorMessage(error))); }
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
  context.subscriptions.push(contentProvider, vscode.commands.registerCommand('ideaGitGraph.open', (source?: vscode.SourceControl) => openGraph(undefined, source)));
  async function openGraph(requested?: GitRepository, source?: vscode.SourceControl) {
    if (panel && !requested && !source?.rootUri) { panel.reveal(); return; }
    if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage(t('IDEA Git requires a trusted workspace.')); return; }
    const started = performance.now();
    const debug = context.extensionMode === vscode.ExtensionMode?.Development && context.extensionMode !== undefined;
    if (debug && !timings) {
      timings = vscode.window.createOutputChannel('Git Graph startup');
      context.subscriptions.push(timings);
    }
    const mark = (step: string, since = started) => timings?.appendLine(step + ' ' + (performance.now() - since).toFixed(1) + ' ms');
    let selectedRepository: GitRepository;
    try {
      const picked = requested ?? await pickRepository(source);
      if (!picked) return;
      if (panel && service?.repository === picked.rootUri.fsPath) { panel.reveal(); return; }
      panel?.dispose();
      selectedRepository = picked;
      service = new GitService(picked.rootUri.fsPath);
    } catch (error) { void vscode.window.showErrorMessage(t('Cannot open Git repository: {0}', String(error))); return; }
    let commits: (Commit & { outsideScope?: boolean })[] = [];
    let selection: string[] = [];
    let refs: Ref[] = [];
    let filters = { ...emptyFilters };
    let loadedFilters = '';
    const initialLimit = Math.max(20, Math.min(500, Math.floor(vscode.workspace.getConfiguration('ideaGitGraph', selectedRepository.rootUri).get<number>('pageSize', 100))));
    let logRequest: AbortController | undefined = new AbortController();
    // --all resolves every annotated tag. Paint HEAD while that walk is in flight.
    const logStart = performance.now();
    const preview = !reveal && selectedRepository.state.HEAD?.commit
      ? service.log({ previewHead: true, limit: initialLimit, signal: logRequest.signal }).catch(() => [])
      : undefined;
    let firstPage = reveal ? undefined : service.log({ all: true, limit: initialLimit + 1, signal: logRequest.signal });
    // The panel may close before ready consumes these promises.
    void firstPage?.then(() => mark('commits', logStart), () => {});
    panel = vscode.window.createWebviewPanel('ideaGitGraph', 'Git Graph', vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media'), vscode.Uri.joinPath(context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist')] });
    const currentPanel = panel;
    function finishReveal(shown: boolean) {
      if (reveal?.repo.rootUri.fsPath === selectedRepository.rootUri.fsPath) {
        reveal.done(shown);
        reveal = undefined;
      }
    }
    updateIndicator(selectedRepository);
    const viewListener = currentPanel.onDidChangeViewState(() => { if (currentPanel.active) updateIndicator(selectedRepository); });
    const css = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'style.css'));
    const js = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'main.js'));
    const codicons = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist', 'codicon.css'));
    const { nonce, meta } = webviewSecurity(currentPanel.webview, { icons: true });
    currentPanel.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8">${meta}<meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="${codicons}"><link rel="stylesheet" href="${css}"></head><body><script nonce="${nonce}" src="${js}"></script></body></html>`;
    let nextWindow: number | undefined;
    let viewportPageSize = 0, loadedCount = 0;
    let sidebarRequest: AbortController | undefined = new AbortController();
    let refsByHash = new Map<string, string[]>();
    const details = new CommitDetailsCache(service);
    let showAll: ((request: number) => void) | undefined;
    const signerEmails = new Map<string, string | undefined>();
    let detailRequest = new AbortController();
    const cancelDetails = () => {
      detailRequest.abort();
      detailRequest = new AbortController();
      showAll = undefined;
      signerEmails.clear();
    };
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const send = webviewSender(currentPanel.webview, () => panel === currentPanel);
    const short = (name: string) => name.replace(/^refs\/(heads|remotes|tags)\//, '');
    let ready = false;
    const branchTree = (items: Ref[]) => {
      const tree = { local: [] as string[], tracked: [] as string[], remote: [] as string[], tags: [] as string[] };
      const remotes = new Set<string>();
      for (const ref of items) {
        const name = short(ref.name);
        if (ref.hasUpstream) tree.tracked.push(name);
        if (ref.name.startsWith('refs/heads/')) tree.local.push(name);
        else if (ref.name.startsWith('refs/remotes/')) {
          tree.remote.push(name);
          remotes.add(name.split('/', 1)[0]);
        } else if (ref.name.startsWith('refs/tags/')) tree.tags.push(name);
      }
      const emptyRemotes = (selectedRepository.state.remotes ?? []).map(r => r.name).filter(name => !remotes.has(name));
      return { ...tree, emptyRemotes, head: short(items.find(ref => ref.head)?.name ?? '') };
    };
    let pendingTree: ReturnType<typeof branchTree> | undefined;
    const readSidebar = async (git: GitService, signal: AbortSignal, initial = false) => {
      const start = performance.now();
      let branches: ReturnType<typeof branchTree> | undefined;
      const refsReady = git.refs(signal, items => {
        mark('refs', start);
        branches = branchTree(items);
        if (!initial || signal.aborted) return;
        if (ready) void send({ type: 'refList', refs: branches });
        else pendingTree = branches;
      });
      const [allRefs, stashes, bisect, worktrees] = await Promise.all([
        refsReady, git.stashes(signal), git.bisectState(undefined, signal), git.worktrees(signal, refsReady).catch(() => [])
      ]);
      // The Git extension already knows which modules are configured. Read
      // their live Git status only when an action needs it.
      const submodules = (selectedRepository.state.submodules ?? []).map(({ path, name }) => ({ path, description: name, status: '' }));
      const head = allRefs.find(ref => ref.head);
      const byHash = new Map<string, string[]>();
      const root = worktrees.length ? await realpath(git.repository).catch(() => git.repository) : git.repository;
      const visibleWorktrees = worktrees.filter(tree => relative(root, tree.path) !== '');
      const tree = { ...(branches ?? branchTree(allRefs)), worktrees: visibleWorktrees, submodules, stashes };
      for (const ref of allRefs) {
        const names = byHash.get(ref.hash) ?? [];
        names.push(ref.name);
        byHash.set(ref.hash, names);
      }
      return { allRefs, head, byHash, tree, bisect };
    };
    // Share an in-flight sidebar read if the user filters during a refresh.
    let sidebar: ReturnType<typeof readSidebar> | undefined = readSidebar(service, sidebarRequest.signal, true);
    void sidebar.catch(() => {});
    let displayedSidebar: typeof sidebar;
    let focusedRevision: string | undefined;
    let activeJump: number | undefined;
    let pendingRefresh = false, refreshing = false;
    const load = async (mode: 'ready' | 'refresh' | 'filter' | 'more' = 'refresh', jump?: { hash: string; jumpId: number }) => {
      if (!service || panel !== currentPanel || (mode === 'more' && logRequest && !jump)) return;
      if (mode === 'refresh' && activeJump !== undefined) {
        pendingRefresh = true;
        return;
      }
      const git = service;
      const initial = mode === 'ready' && !logRequest?.signal.aborted ? firstPage : undefined;
      firstPage = undefined;
      if (jump && refreshing) pendingRefresh = true;
      refreshing = mode === 'refresh';
      if (!initial) logRequest?.abort();
      if (!initial || !logRequest) logRequest = new AbortController();
      const { signal } = logRequest;
      activeJump = jump?.jumpId;
      if (mode === 'refresh') details.clear();
      if (mode !== 'more') cancelDetails();
      if (mode === 'refresh' || !sidebar) {
        clearTimeout(refreshTimer);
        sidebarRequest?.abort();
        sidebarRequest = new AbortController();
        sidebar = readSidebar(git, sidebarRequest.signal);
      }
      const snapshot = sidebar;
      try {
        const target = jump && await git.verifyCommit(jump.hash, signal);
        if (initial) {
          let complete = false;
          const paint = (rows: Commit[], full: boolean) => {
            if (signal.aborted || complete || !rows.length) return;
            complete = full;
            commits = rows.slice(0, initialLimit);
            void send({ type: 'preview', commits, debug });
          };
          void preview?.then(rows => paint(rows, false));
          const rows = await initial;
          if (signal.aborted) return;
          paint(rows, true);
        }
        const { allRefs, head, byHash, tree, bisect } = await snapshot;
        if (signal.aborted) return;
        const changed = snapshot !== displayedSidebar;
        const focusHash = reveal?.repo.rootUri.fsPath === git.repository ? reveal.hash : undefined;
        // A result outside the loaded page can be shown with its ancestors in one query.
        if (focusHash && (!commits.some(c => c.hash === focusHash) || filters.text || filters.path || filters.branch || filters.date || filters.user)) {
          focusedRevision = focusHash;
          filters = { ...emptyFilters, branch: focusHash };
        }
        const filterRef = filters.branch ? allRefs.find(ref => ref.name === filters.branch)
          ?? allRefs.find(ref => !ref.name.startsWith('refs/tags/') && short(ref.name) === filters.branch)
          ?? allRefs.find(ref => short(ref.name) === filters.branch) : undefined;
        if (changed && filters.branch && filters.branch !== focusedRevision && !filterRef) {
          filters = { ...filters, branch: '' };
        }
        const activeBranchFilter = filters.branch && (filterRef?.name ?? filters.branch);
        const config = vscode.workspace.getConfiguration('ideaGitGraph', selectedRepository.rootUri);
        const configured = config.get<number>('pageSize', 100);
        const setting = config.inspect?.<number>('pageSize');
        const explicit = setting?.workspaceFolderValue ?? setting?.workspaceValue ?? setting?.globalValue;
        const minimum = configured === 100 && explicit === undefined && viewportPageSize ? 0 : configured;
        const pageSize = Math.max(viewportPageSize, 20, Math.min(500, Math.floor(minimum)));
        const filterKey = JSON.stringify(filters);
        const sameFilters = filterKey === loadedFilters;
        const append = mode === 'more' && sameFilters;
        const scope = {
          signal, ...(activeBranchFilter ? { revision: activeBranchFilter } : { all: true }),
          author: filters.user || undefined, since: filters.date || undefined, path: filters.path || undefined,
          text: filters.text, regex: filters.regex, caseSensitive: filters.caseSensitive
        };
        const deep = mode === 'refresh' && !focusHash && commits.length > 4096
          ? commits.filter((commit, i) => i >= 4096 && selection.includes(commit.hash)) : [];
        const retain = [];
        for (const commit of deep) {
          if (!commit.outsideScope && (await git.log({ ...scope, checkHash: commit.hash })).length) retain.push(commit.hash);
        }
        if (signal.aborted) return;
        const windowSize = retain.length ? commits.length : sameFilters ? Math.min(4096, commits.length) : 0;
        const limit = jump ? 1000 : initial ? initialLimit : append ? pageSize : Math.max(pageSize, windowSize);
        if (filterRef?.nonCommitType && mode === 'filter') {
          void vscode.window.showInformationMessage(t("Tag '{0}' points to a {1} object and has no commit history.", short(filterRef.name), filterRef.nonCommitType));
        }
        // Keep the published history and its pagination cursor intact until the seek succeeds.
        const result = append ? commits.slice() : [];
        const seen = new Set(result.map(c => c.hash));
        let count = append ? loadedCount : 0;
        let offset = append ? nextWindow : undefined;
        let hasMore = true;
        while (!target || !seen.has(target)) {
          let continuation: number | undefined;
          const page = filterRef?.nonCommitType ? [] : initial && !focusHash ? await initial : await git.log({
            ...scope, limit: limit + 1, skip: offset === undefined ? count : 0,
            scanOffset: offset, onNextWindow: value => { continuation = value; }
          });
          if (signal.aborted) return;
          offset = continuation;
          hasMore = offset !== undefined || page.length > limit;
          const batch = page.slice(0, limit);
          count += batch.length;
          for (const commit of batch) {
            if (!seen.has(commit.hash)) result.push(commit);
            seen.add(commit.hash);
          }
          // Sparse filters and new commits can move the selection beyond the first window.
          if (hasMore && retain.some(hash => !seen.has(hash))) continue;
          if (!jump || !target || seen.has(target)) break;
          if (!hasMore) {
            // A filtered log can omit a valid parent. Reveal just that row without changing filters.
            const [commit] = await git.log({ signal, revision: target, limit: 1 });
            if (signal.aborted) return;
            if (commit) result.push({ ...commit, outsideScope: true });
            break;
          }
          await send({ type: 'jumpProgress', jumpId: jump.jumpId, count: result.length });
          if (signal.aborted) return;
        }
        for (const commit of deep) {
          if (seen.has(commit.hash)) continue;
          if (commit.outsideScope) result.push(commit);
          else selection = selection.filter(hash => hash !== commit.hash);
        }
        // A deferred refresh can start before the webview echoes the jump selection.
        if (target) selection = [target];
        else if (mode === 'filter' || focusHash || (!append && commits.length < 4096 && !hasMore)) selection = [];
        nextWindow = offset;
        loadedCount = count;
        refs = allRefs;
        refsByHash = byHash;
        commits = result;
        if (focusHash && !commits.some(c => c.hash === focusHash)) finishReveal(false);
        loadedFilters = filterKey;
        displayedSidebar = snapshot;
        const state = selectedRepository.state;
        await send({ type: 'state', state: {
          jumpId: jump?.jumpId, jumpHash: target, focusHash, selection, bisectActive: bisect.active,
          commits: commits.map(commit => ({ ...commit, bisect: bisect.marks.get(commit.hash), refs: byHash.get(commit.hash) || [] })),
          ...(changed ? { refs: tree, dirty: state.indexChanges.length + state.workingTreeChanges.length + state.untrackedChanges.length > 0,
            branch: state.HEAD?.name || tree.head, headHash: state.HEAD?.commit || head?.hash || '' } : {}),
          hasMore, filters, reloadDetails: !append
        } });
      } catch (error) {
        if (signal.aborted) return;
        finishReveal(false);
        if (snapshot !== displayedSidebar) {
          sidebarRequest?.abort();
          sidebar = undefined;
        }
        if (jump) await send({ type: 'jumpError', jumpId: jump.jumpId, message: errorMessage(error) });
        else if (mode === 'more') await send({ type: 'pageError', message: errorMessage(error) });
        else throw error;
      } finally {
        if (logRequest?.signal === signal) {
          logRequest = undefined;
          activeJump = undefined;
          refreshing = false;
          if (pendingRefresh && panel === currentPanel) {
            pendingRefresh = false;
            scheduleRefresh();
          }
        }
        if (jump && signal.aborted) void send({ type: 'jumpCancelled', jumpId: jump.jumpId });
      }
    };
    const refresh = async () => {
      updateIndicator(selectedRepository);
      try { await selectedRepository.status(); }
      finally { await load(); }
    };
    refreshGraph = () => load();
    function scheduleRefresh() {
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(() => {
        refreshTimer = undefined;
        void load().catch(error => {
          const text = error instanceof Error ? error.message : String(error);
          void send({ type: 'error', message: text });
          void vscode.window.showErrorMessage(text);
        });
      }, 200);
    }
    let lastHead = { ...selectedRepository.state.HEAD };
    const repositoryListener = selectedRepository.state.onDidChange(() => {
      const head = selectedRepository.state.HEAD;
      const headChanged = head?.name !== lastHead?.name || head?.commit !== lastHead?.commit;
      if (headChanged) lastHead = { ...head };
      if (activeJump !== undefined) {
        pendingRefresh = true;
        return;
      }
      if (headChanged) {
        details.clear();
        loadedFilters = '';
        logRequest?.abort();
        cancelDetails();
        sidebarRequest?.abort();
        sidebar = undefined;
      }
      scheduleRefresh();
    });
    const panelDisposables: vscode.Disposable[] = [repositoryListener, viewListener];
    syncTreeIndent(currentPanel.webview, panelDisposables);
    const edgeKey = 'graph.collapseLongEdges';
    const graphConfig = () => vscode.workspace.getConfiguration('ideaGitGraph', selectedRepository.rootUri);
    const collapseLongEdges = () => graphConfig().get<boolean>(edgeKey, true);
    panelDisposables.push(vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('ideaGitGraph.graph.collapseLongEdges', selectedRepository.rootUri))
        void send({ type: 'graphConfig', collapseLongEdges: collapseLongEdges() });
    }));
    currentPanel.onDidDispose(() => {
      finishReveal(false);
      logRequest?.abort();
      sidebarRequest?.abort();
      detailRequest.abort();
      for (const listener of panelDisposables) listener.dispose();
      clearTimeout(refreshTimer);
      if (panel === currentPanel) {
        panel = service = refreshGraph = undefined;
        updateIndicator();
      }
    });
    const busyKeys = new Set<string>();
    const keyAction = async (action: 'reviewPublicKey' | 'importPublicKey' | 'trustPublicKey' | 'deletePublicKey', repository: string, keyId: string, fingerprint: unknown) => {
      if (!signerEmails.has(keyId) || busyKeys.has(keyId)) return;
      const email = signerEmails.get(keyId);
      busyKeys.add(keyId);
      try {
        if (!await requireGpg(repository)) return;
        if (action === 'reviewPublicKey') {
          const key = await externalKey(repository, keyId);
          await send({ type: 'externalKey', keyId, fingerprint: key.fingerprint });
        } else if (action === 'deletePublicKey') await deletePublicKey(vscode, repository, keyId, fingerprint, notifyKeyChange);
        else if (action === 'trustPublicKey') await trustKeyWorkflow(vscode, repository, keyId, notifyKeyChange);
        else await importKeyWorkflow(vscode, repository, keyId, email, notifyKeyChange);
      } catch (error) {
        if (!(error instanceof GpgMissingError)) throw error;
        void vscode.window.showInformationMessage(gpgMissingMessage);
        await send({ type: 'gpgUnavailable' });
      } finally { busyKeys.delete(keyId); }
    };
    const reportFileError = (error: unknown) => {
      if (!(error instanceof Error && error.name === 'AbortError')) void vscode.window.showErrorMessage(errorMessage(error));
    };
    const handleMessage = async (raw: unknown) => {
      if (!service || panel !== currentPanel) return;
      const git = service;
      try {
        if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
        if (debug && isRecord(raw) && raw.type === 'firstFrame') { mark('total'); return; }
        const message = parseGraphMessage(raw);
        if (!message) return;
        if (message.type === 'setCollapseLongEdges') {
          const config = graphConfig();
          const setting = config.inspect<boolean>(edgeKey);
          const target = setting?.workspaceFolderValue !== undefined ? vscode.ConfigurationTarget.WorkspaceFolder
            : setting?.workspaceValue !== undefined ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
          try { await config.update(edgeKey, message.collapseLongEdges, target); }
          catch (error) {
            await send({ type: 'graphConfig', collapseLongEdges: collapseLongEdges() });
            throw error;
          }
          return;
        }
        if (isRecord(raw) && ['ready', 'refresh', 'filter', 'loadMore'].includes(message.type)
          && typeof raw.pageSize === 'number' && Number.isInteger(raw.pageSize)) {
          viewportPageSize = Math.min(250, Math.max(50, raw.pageSize));
        }
        if (message.type === 'select' || message.type === 'diff' || message.type === 'multiDiff') {
          const known = (hash: string) => selection.includes(hash) || commits.some(c => c.hash === hash);
          if (!known(message.hash) || (message.compare && !known(message.compare))) return;
        }
        if (message.type === 'ready' || message.type === 'refresh') {
          if (message.type === 'ready') {
            mark('webviewInit');
            ready = true;
            await send({ type: 'init', refs: pendingTree, collapseLongEdges: collapseLongEdges() });
            pendingTree = undefined;
          }
          await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: t('Loading Git history') }, () => load(message.type === 'ready' ? 'ready' : 'refresh'));
        }
        else if (message.type === 'showReflog') await showReflog(git, refresh, openComparison);
        else if (message.type === 'worktree') {
          await worktreeAction(git, refresh, message.path);
        }
        else if (message.type === 'submodule') {
          const entry = (await git.submodules()).find(m => m.path === message.path);
          if (!entry) throw new Error(t('Invalid submodule'));
          if (message.action === 'open') {
            await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.joinPath(selectedRepository.rootUri, entry.path), { forceNewWindow: true });
          } else if (message.action === 'update' || message.action === 'sync') {
            try { await git.changeSubmodule(entry.path, message.action); }
            finally { await refresh(); }
          }
        }
        else if (message.type === 'compareCurrent') {
          const ref = sidebarRef(message.kind, message.target);
          if (!refs.some(r => r.name === ref)) throw new Error(t('Unknown branch'));
          const content = await git.compareCurrent(ref);
          if (!content) { void vscode.window.showInformationMessage(t('No changes to display')); return; }
          await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({ language: 'diff', content }));
        }
        else if (message.type === 'reviewPublicKey' || message.type === 'importPublicKey' || message.type === 'trustPublicKey' || message.type === 'deletePublicKey') await keyAction(message.type, git.repository, message.keyId, message.fingerprint);
        else if (message.type === 'jump') await load('more', message);
        else if (message.type === 'cancelJump') {
          if (activeJump === message.jumpId) logRequest?.abort();
        }
        else if (message.type === 'loadMore') await load('more');
        else if (message.type === 'pickFilter') {
          const key = message.filter;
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
          filters = message.filters;
          await load('filter');
        } else if (message.type === 'cancelDetails' || message.type === 'cancelSearch') {
          if (message.type === 'cancelSearch') logRequest?.abort();
          else selection = [];
          cancelDetails();
        } else if (message.type === 'showAllFiles') {
          showAll?.(message.request);
        } else if (message.type === 'select') {
          selection = message.compare ? [message.hash, message.compare] : [message.hash];
          if (reveal?.hash === message.hash) finishReveal(true);
          cancelDetails();
          const { signal } = detailRequest;
          try {
            const { hash, compare, request } = message;
            const detail = await details.load(hash, compare, signal, true);
            if (signal.aborted) return;
            const names = refsByHash.get(hash) || [];
            const tags = names.filter(name => name.startsWith('refs/tags/'));
            const { files } = detail.diff;
            const displayFile = (file: typeof files[number]) => ({ ...file, oldPath: file.originalPath });
            showAll = token => {
              if (token === request && !signal.aborted)
                void send({ type: 'allFiles', request, files: files.slice(1000).map(displayFile) });
            };
            await send({ type: 'details', request, details: { hash, parents: detail.parents, message: `${detail.subject}\n${detail.body}`, author: detail.author, email: detail.email, date: detail.date, committer: detail.committer, refs: names.map(short), files: files.slice(0, 1000).map(displayFile), total: files.length } });
            if (signal.aborted) return;
            const signature = await git.commitSignature(hash, signal);
            if (signal.aborted) return;
            if (signature) {
              if (isKeyId(signature.key)) signerEmails.set(signature.key, detail.committer.email);
              await send({ type: 'commitSignature', request, hash, signature });
            }
            if (!tags.length || signal.aborted) return;
            const signatures = await tagSignatures(git.repository, tags, signal).catch(() => null);
            if (signal.aborted) return;
            for (const tag of signatures ?? []) if (isKeyId(tag.key)) signerEmails.set(tag.key, tag.email);
            await send({ type: 'tagSignatures', request, hash, tags: signatures });
          } catch (error) {
            if (!signal.aborted) throw error;
          }
        } else if (message.type === 'diff') {
          const { signal } = detailRequest;
          const detail = await details.load(message.hash, message.compare, signal);
          if (signal.aborted) return;
          const { diff } = detail;
          const file = diff.files.find(item => item.path === message.path);
          if (!file) throw new Error(t('File is not part of this comparison'));
          const base = message.compare || detail.parents[0] || '';
          await vscode.commands.executeCommand('vscode.diff', revisionUri(vscode.Uri, git.repository, file.status.startsWith('A') ? '' : base, file.originalPath || file.path), revisionUri(vscode.Uri, git.repository, file.status.startsWith('D') ? '' : detail.hash, file.path), `${file.path} (${base.slice(0, 7) || t('empty')} ↔ ${detail.hash.slice(0, 7)})`);
        } else if (message.type === 'multiDiff') {
          const { hash, compare: base } = message;
          await openComparison(git, hash, base, details, detailRequest.signal);
        } else if (message.type === 'multiAction') {
          if (message.action === 'copyRevisions') {
            await vscode.env.clipboard.writeText(message.hashes.join('\n'));
          } else if (message.action === 'createPatch') {
            const destination = await pickPatchDestination();
            if (!destination) return;
            await savePatch(destination, await commitsPatch(git.repository, message.hashes));
          } else {
            try { await runCommitActionWorkflow(git.repository, message.action, message.hashes); }
            finally { await refresh(); }
          }
        } else if (message.type === 'action') {
          if (message.action === 'checkout') {
            if (message.kind === undefined && !isHash(message.target)) return;
            const target = message.kind === undefined
              ? await commitCheckoutTarget(vscode.window, git, message.target)
              : sidebarRef(message.kind, message.target);
            if (!target) return;
            const proceed = t('Continue');
            const name = target.replace(/^refs\/[^/]+\//, '');
            const prompt = message.kind === 'tags'
              ? t('Check out tag {0}? This will detach HEAD.', name)
              : target.startsWith('refs/') ? t('Check out branch {0}?', name)
              : t('Check out commit {0}? This will detach HEAD.', target.slice(0, 8));
            if (await vscode.window.showWarningMessage(prompt, { modal: true }, proceed) !== proceed) return;
            try {
              if (target.startsWith('refs/')) await checkoutRef(vscode.window, git, target);
              else await git.action('checkout', target);
            }
            finally { await refresh(); }
            return;
          }
          if (oneOf(commitActions, message.action)) {
            let success = false;
            try { success = await runCommitActionWorkflow(git.repository, message.action, message.target); }
            finally { await refresh(); }
            if (success && message.action === 'undo') void vscode.window.showInformationMessage(t('Commit undone; changes remain staged.'));
            return;
          }
          if (oneOf(refActions, message.action)) {
            await createRefActions(git, refresh).run(message.action, message.target || undefined);
            return;
          }
          let extra: string | undefined;
          if (message.action === 'createBranch') {
            extra = await vscode.window.showInputBox({ prompt: t('Name for new branch') });
            if (!extra) return;
          }
          if (message.action !== 'createBranch') {
            const proceed = t('Continue');
            const confirm = await vscode.window.showWarningMessage(message.target ? t('Run {0} on {1}?', message.action, message.target.replace(/^refs\/(heads|remotes)\//, '')) : t('Run {0}?', message.action), { modal: true }, proceed);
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
      } catch (error) {
        if (error instanceof Error && error.name === 'AbortError') return;
        const text = errorMessage(error);
        await send({ type: 'error', message: text });
        void vscode.window.showErrorMessage(text);
      }
    };
    panelDisposables.push(currentPanel.webview.onDidReceiveMessage(handleMessage));
    for (const action of multiActions) {
      const disposable = vscode.commands.registerCommand(`ideaGitGraph.context.${action}`, (data: { hashes?: string[]; hash?: string }) => {
        // A single commit row has a hash but no selection.
        const single = action === 'createPatch' && data?.hash ? [data.hash] : undefined;
        return handleMessage({ type: 'action', action, hashes: data?.hashes ?? single });
      });
      panelDisposables.push(disposable);
    }
    const bisectActions = { bisectStart: 'start', bisectGood: 'good', bisectBad: 'bad', bisectSkip: 'skip', bisectReset: 'reset' } as const;
    for (const [command, action] of Object.entries(bisectActions)) {
      const disposable = vscode.commands.registerCommand('ideaGitGraph.context.' + command, async (data?: { hash?: string }) => {
        if (!data?.hash || !commits.some(commit => commit.hash === data.hash)) return;
        try {
          await runBisect(selectedRepository, action, action === 'reset' ? undefined : data.hash,
            () => refreshRepository(selectedRepository), showBisectCommit);
        } catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
      });
      panelDisposables.push(disposable);
    }
    const forceCommand = vscode.commands.registerCommand('ideaGitGraph.context.pushForce', async (data?: { kind?: string; target?: string }) => {
      if (!vscode.workspace.isTrusted || data?.kind !== 'local' || !data.target) return;
      try { await pushForce(selectedRepository, data.target); }
      catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
    });
    panelDisposables.push(forceCommand);
    const actions = ['compareCurrent', 'checkout', 'merge', 'rebase', 'createBranch', 'deleteBranch', ...commitActions, ...refActions];
    for (const action of actions) {
      const disposable = vscode.commands.registerCommand(`ideaGitGraph.context.${action}`, (data: { target?: string; hash?: string; branchName?: string; kind?: string; webviewSection?: string }) => {
        if (action === 'compareCurrent') return handleMessage({ type: action, target: data?.target, kind: data?.kind });
        if (action === 'amendHead') {
          if (!data?.hash) return;
          return handleMessage({ type: 'action', action, target: data.hash });
        }
        if ((action === 'merge' || action === 'rebase') && data?.webviewSection === 'commit') {
          return handleMessage({ type: 'action', action, target: data.branchName ?? data.hash });
        }
        if (action === 'checkout' && data?.webviewSection !== 'commit') {
          if (!data?.target || !data.kind) return;
          return handleMessage({ type: 'action', action, target: data.target, kind: data.kind });
        }
        if (data && typeof (data.target || data.hash) === 'string') void handleMessage({ type: 'action', action, target: data.target || data.hash });
        else if (['stash', 'remoteManage'].includes(action)) void handleMessage({ type: 'action', action, target: '' });
      });
      panelDisposables.push(disposable);
    }
    for (const action of ['fetch', 'pull', 'push'] as const) {
      const disposable = vscode.commands.registerCommand(`ideaGitGraph.context.${action}`, (data?: { kind?: string; target?: string }) => {
        if (!service || !vscode.workspace.isTrusted || data?.kind !== 'remote' || !data.target) return;
        return createRefActions(service, refresh).run(`${action}RemoteBranch`, data.target);
      });
      panelDisposables.push(disposable);
    }
    type FileContext = { hash: string; path: string; compare?: string };
    function isFileContext(data: unknown): data is FileContext {
      return isRecord(data) && isHash(data.hash) && isRepositoryPath(data.path)
        && (data.compare === undefined || isHash(data.compare));
    }
    const fileActions: Record<string, FileAction> = {
      showDiffNewTab: 'diffNewTab', compareLocal: 'diffLocal', compareBeforeLocal: 'compareBeforeLocal',
      editSource: 'edit', cherryPickSelectedChanges: 'cherryPick', revertSelectedChanges: 'revert',
      createPatch: 'patch', getFromRevision: 'getFromRevision', historyUpToHere: 'history',
      showChangesToParents: 'showChangesToParents'
    };
    for (const [command, type] of Object.entries(fileActions)) {
      const disposable = vscode.commands.registerCommand(`ideaGitGraph.file.${command}`, async (data: unknown) => {
        if (!service || !vscode.workspace.isTrusted || !isFileContext(data)) return;
        try {
          await createFileActions(service, refresh, details).run({ type, hash: data.hash, paths: [data.path], ...(data.compare ? { compare: data.compare } : {}) }, detailRequest.signal);
        } catch (error) { reportFileError(error); }
      });
      panelDisposables.push(disposable);
    }
    const diffCommand = vscode.commands.registerCommand('ideaGitGraph.context.showDiff', (data: { hash?: string; path?: string; compare?: string }) => {
      if (data && typeof data.hash === 'string' && typeof data.path === 'string') void handleMessage({ ...data, type: 'diff' });
    });
    const copyCommand = vscode.commands.registerCommand('ideaGitGraph.context.copyPath', (data: { path?: string }) => {
      if (vscode.workspace.isTrusted && isRepositoryPath(data?.path)) void vscode.env.clipboard.writeText(data.path);
    });
    async function checkedRevision(data: FileContext) {
      const detail = await details.load(data.hash, data.compare, detailRequest.signal);
      if (!detail.diff.files.some(file => file.path === data.path)) throw new Error(t('File is not part of this comparison'));
      return detail.hash;
    }
    const openRevision = vscode.commands.registerCommand('ideaGitGraph.context.openRevision', async (data: unknown) => {
      if (!service || !vscode.workspace.isTrusted || !isFileContext(data)) return;
      const git = service;
      try {
        const hash = await checkedRevision(data);
        const uri = revisionUri(vscode.Uri, git.repository, hash, data.path);
        await vscode.window.showTextDocument(uri);
      } catch (error) { reportFileError(error); }
    });
    const revertFile = vscode.commands.registerCommand('ideaGitGraph.context.revertFile', async (data: unknown) => {
      if (!service || !vscode.workspace.isTrusted || !isFileContext(data)) return;
      const git = service;
      try {
        const hash = await checkedRevision(data);
        const restore = t('Restore');
        if (await vscode.window.showWarningMessage(t('Restore {0} to {1}? This replaces the staged and working file.', data.path, hash.slice(0, 7)), { modal: true }, restore) !== restore) return;
        try { await git.restoreFile(hash, data.path); }
        finally { updateIndicator(selectedRepository); await (await getGitRepository(git.repository))?.status(); await load(); }
        await vscode.window.showTextDocument(vscode.Uri.joinPath(vscode.Uri.file(git.repository), data.path));
      } catch (error) { reportFileError(error); }
    });
    panelDisposables.push(diffCommand, copyCommand, openRevision, revertFile);
  }
}
