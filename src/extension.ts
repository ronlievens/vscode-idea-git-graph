import { createCodeLensProvider } from './codeLens';
import { detectOperation, gitDirectory } from './gitOperation';
import { downloadKey, isOpenPgpKey } from './downloadKey';
import { registerGitConsole } from './gitConsolePanel';
import { refactorHistory } from './historyRefactor';
import { registerRevisionBrowser } from './revisionBrowser';
import { CommitWindow } from './commitWindow';
import { GitCursor } from './gitCursor';
import { historyStats } from './historyStats';
import { bisectGraph } from './bisect';
import { moveCommit, splitCommit, continueSplit } from './historyEdit';
import { setTimeout as delay } from 'node:timers/promises';
import { registerLfs } from './lfs';
import { presentationSettings } from './graphPresentation';
import { issueTokenizer } from './blame';
import { Timeline, timelineGroup } from './timeline';
import { discoverRepositories, repoNames, unifiedGraph } from './multiRepo';
import { CherryCache } from './cherry';
import { gitText, registerConflictHandler } from './gitProcess';
import { confirmForcePush, showPushDialog } from './pushDialog';
import { BranchPins, localHistory } from './branchSidebar';
import { commitActions, emptyFilters, GraphFilters, filterPaths, multiActions, oneOf, parseGraphMessage, refActions } from './graphMessages';
import { isHash, isRecord, isRepositoryPath } from './validation';
import { webviewSecurity, webviewSender } from './webviewSecurity';
import { runBisect } from './bisectActions';
import { submoduleGraphHtml } from './commitViewHtml';
import { registerCommitViews } from './commitViews';
import { selectionDiff } from './commitSelection';
import { undoLastAction, showReflog } from './reflog';
import { worktreeAction } from './worktrees';
import { registerOperationIndicator } from './operationIndicator';
import { syncTreeIndent } from './treeIndent';
import * as vscode from 'vscode';
import { CommitDetailsCache, detailPageSize } from './commitDetailsCache';
import { GitService, Commit, CommitMetadata, Ref, LogOptions } from './gitService';
import { errorMessage, getGitApi, getGitRepositories, getGitRepository, GitRepository } from './gitApi';
import { runCommitActionWorkflow } from './commitActions';
import { checkoutRef, commitCheckoutTarget, sidebarRef } from './refCheckout';
import { createRefActions } from './refActions';
import { createFileActions, FileAction } from './fileActions';
import { registerExplorerActions } from './explorerActions';
import { registerEditorBlame } from './editorBlame';
import { rebaseBranch, updateProject, updateWorkspace } from './updateProject';
import { registerBranchCompare } from './branchCompare';
import { t } from './l10n';
import { applyPatchAutomatically, changesPatch, ChangeScope, checkPatch, commitsPatch, localChanges } from './patches';
import { realpath } from 'node:fs/promises';
import { basename, relative, sep } from 'node:path';
import { revisionContent, revisionScheme, revisionUri } from './revisionUri';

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
  const result = await applyPatchAutomatically(root, source.fsPath);
  if (result === 'conflicts') {
    void vscode.window.showWarningMessage(t('Patch applied with conflicts. Resolve them before committing.'));
    return;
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
  if (vscode.workspace.isTrusted === false) return;
  const checkedGraphs = new Set<string>();
  registerGitConsole(context);
  registerBranchCompare(context);
  const editorBlame = registerEditorBlame(context, showGraphCommit);
  const { annotate } = editorBlame;
  context.subscriptions.push(vscode.languages.registerCodeLensProvider({ scheme: 'file' }, createCodeLensProvider(editorBlame)));
  let browser: ReturnType<typeof registerRevisionBrowser> | undefined;
  const browse = (repo: string, hash: string) => (browser ??= registerRevisionBrowser(context))(repo, hash);
  let timings: vscode.OutputChannel | undefined;
  let panel: vscode.WebviewPanel | undefined;
  let service: GitService | undefined;
  registerLfs(vscode, context, () => service ? getGitRepository(service.repository) : pickRepository());
  let refreshGraph: (() => Promise<void>) | undefined;
  let reveal: { repo: GitRepository; hash: string; done: (shown: boolean) => void } | undefined;
  async function showGraphCommit(repo: GitRepository, hash: string) {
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
  context.subscriptions.push(registerConflictHandler(async repository => {
    const git = new GitService(repository);
    if (!vscode.workspace.isTrusted) return;
    try {
      const paths = await git.unmergedPaths();
      if (!paths.length) return;
      const state = await detectOperation(git, await gitDirectory(git), undefined, paths);
      if (state) await (await import('./mergePanel')).openMergePanel(git, state, async () => {
        const repo = await getGitRepository(git.repository);
        if (repo) await refreshRepository(repo);
        else if (service?.repository === repository) await refreshGraph?.();
      });
    } catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
  }));
  const updateIndicator = registerOperationIndicator(context, () => panel?.active ? service?.repository : undefined,
    () => refreshGraph?.(), showGraphCommit);
  registerExplorerActions(context, updateIndicator, annotate);
  async function refreshRepository(repo: GitRepository) {
    updateIndicator(repo);
    try { await repo.status(); }
    finally { if (service?.repository === repo.rootUri.fsPath) await refreshGraph?.(); }
  }
  const focusChanges = registerCommitViews(context, refreshRepository);
  const continuing = new Set<string>();
  repositoryCommand('nextConflict', async git => (await import('./mergePanel')).navigateConflict(git, 1));
  repositoryCommand('previousConflict', async git => (await import('./mergePanel')).navigateConflict(git, -1));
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
        const root = source?.rootUri?.fsPath || editorRoot || service?.repository;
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
      const root = source?.rootUri?.fsPath ?? service?.repository;
      const repo = root ? await getGitRepository(root) : await pickRepository();
      if (repo) await showPushDialog(new GitService(repo.rootUri.fsPath), () => refreshRepository(repo));
      else if (root && vscode.workspace.workspaceFolders?.some(folder => folder.uri.fsPath === root))
        await showPushDialog(new GitService(root), async () => { await vscode.commands.executeCommand('ideaGitGraph.refreshChangesPlus'); });
    } catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
  }));
  repositoryCommand('undoLastAction', undoLastAction);
  repositoryCommand('showReflog', (git, refresh) => showReflog(git, refresh, openComparison));
  repositoryCommand('addWorktree', worktreeAction);
  repositoryCommand('manageRemotes', (git, refresh) => createRefActions(git, refresh).run('remoteManage'));
  context.subscriptions.push({ dispose: () => panel?.dispose() });
  const contentProvider = vscode.workspace.registerTextDocumentContentProvider(revisionScheme, {
    async provideTextDocumentContent(uri) {
      if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
      return revisionContent(uri, async repository => (await getGitRepository(repository))?.rootUri.fsPath);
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
        if (repos.length > 1) await updateWorkspace(vscode, repos, () => refreshGraph?.());
        else await updateProject(vscode, repos[0], () => service?.repository === roots[0] ? refreshGraph?.() : undefined);
      } finally {
        roots.forEach(root => updating.delete(root));
        repos.forEach(repo => updateIndicator(repo));
      }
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
  async function openGraph(requested?: GitRepository, source?: vscode.SourceControl, unified?: GitRepository[], branch = '') {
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
    const cursor = new GitCursor();
    let publishedHashes = new Set<string>();
    let commits: (Commit & { outsideScope?: boolean })[] = [];
    let history = new CommitWindow<typeof commits[number]>();
    let selection: string[] = [];
    let statsRequest: AbortController | undefined;
    let refs: Ref[] = [];
    let filters: GraphFilters = { ...emptyFilters, branch };
    const activity = new Timeline();
    let activityScope: LogOptions | undefined;
    let loadedFilters = '';
    const initialLimit = Math.max(20, Math.min(500, Math.floor(vscode.workspace.getConfiguration('ideaGitGraph', selectedRepository.rootUri).get<number>('pageSize', 100))));
    let logRequest: AbortController | undefined = new AbortController();
    // --all resolves every annotated tag. Paint HEAD while that walk is in flight.
    const logStart = performance.now();
    const preview = !unified && !branch && !reveal && selectedRepository.state.HEAD?.commit
      ? service.log({ previewHead: true, limit: initialLimit, signal: logRequest.signal }).catch(() => [])
      : undefined;
    let firstPage = unified || branch || reveal ? undefined : service.log({ cursor, all: true, limit: initialLimit + 1, signal: logRequest.signal });
    // The panel may close before ready consumes these promises.
    void firstPage?.then(() => mark('commits', logStart), () => {});
    panel = vscode.window.createWebviewPanel('ideaGitGraph', 'Git Graph', vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'out', 'src', 'search'), vscode.Uri.joinPath(context.extensionUri, 'media'), vscode.Uri.joinPath(context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist')] });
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
    const parser = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'out', 'src', 'search', 'queryParser.js'));
    const activityScript = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'activity.js'));
    const collapseScript = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'collapseRows.js'));
    const js = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'main.js'));
    const codicons = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist', 'codicon.css'));
    const settings = presentationSettings(vscode, selectedRepository.rootUri, !!unified);
    const { nonce, meta } = webviewSecurity(currentPanel.webview, { icons: true });
    currentPanel.webview.html = `<!DOCTYPE html><html><head><meta charset="UTF-8">${meta}<meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="${codicons}"><link rel="stylesheet" href="${css}"></head><body><script nonce="${nonce}" src="${parser}"></script><script nonce="${nonce}" src="${activityScript}"></script><script nonce="${nonce}" src="${collapseScript}"></script><script nonce="${nonce}" src="${js}" data-unified="${!!unified}"></script></body></html>`;
    const browseCommand = vscode.commands.registerCommand('ideaGitGraph.context.browseRevision', data => {
      if (!isHash(data?.target)) return;
      const repo = unified ? (typeof data.repo === 'number' ? unified[data.repo]?.rootUri.fsPath : undefined)
        : service?.repository;
      if (repo) return browse(repo, data.target);
    });
    currentPanel.onDidDispose(() => browseCommand.dispose());
    if (unified) {
      service = undefined;
      currentPanel.onDidDispose(() => {
        viewListener.dispose();
        if (panel === currentPanel) panel = refreshGraph = undefined;
      });
      refreshGraph = unifiedGraph(currentPanel, unified, settings, async (repo, ref, hash) => {
        if (panel !== currentPanel) return;
        currentPanel.dispose();
        if (hash) await showGraphCommit(repo, hash);
        else await openGraph(repo, undefined, undefined, ref);
      }, openComparison);
      return;
    }
    let repositories = [selectedRepository];
    let nextWindow: number | undefined;
    let viewportPageSize = 0, loadedCount = 0;
    let sidebarRequest: AbortController | undefined = new AbortController();
    let refsByHash = new Map<string, string[]>();
    const details = new CommitDetailsCache(service);
    const fileCursor = new GitCursor();
    let showAll: ((request: number, previous: boolean) => Promise<void>) | undefined;
    const issueUrls = new Set<string>();
    let detailRequest = new AbortController();
    const cancelDetails = () => {
      fileCursor.dispose();
      details.hide();
      issueUrls.clear();
      detailRequest.abort();
      detailRequest = new AbortController();
      showAll = undefined;
    };
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const send = webviewSender(currentPanel.webview, () => panel === currentPanel);
    const short = (name: string) => name.replace(/^refs\/(heads|remotes|tags)\//, '');
    let generation = 0;
    let mine: string[] | undefined;
    const pins = new BranchPins(context.workspaceState, service.repository);
    const lifetime = new AbortController();
    let authors: Promise<string[]> | undefined;
    const cherry = new CherryCache();
    let localRequest = new AbortController();
    let cherryRequest: AbortController | undefined;
    let cherryBranch = '';
    function markCherryPicked() {
      cherryRequest?.abort();
      const branch = refs.find(ref => ref.name === filters.branch || short(ref.name) === filters.branch);
      const tip = (branch && !branch.head && !branch.name.startsWith('refs/tags/') ? branch : refs.find(ref => ref.name === cherryBranch))?.hash;
      const head = selectedRepository.state.HEAD?.commit ?? refs.find(ref => ref.head)?.hash;
      void send({ type: 'cherry', enabled: !!cherryBranch, hashes: [] });
      if (!cherryBranch || !head || !tip) return;
      cherryRequest = new AbortController();
      const { signal } = cherryRequest;
      void cherry.applied(selectedRepository.rootUri.fsPath, head, tip, signal).then(hashes => {
        if (!signal.aborted) void send({ type: 'cherry', enabled: true, hashes });
      }).catch(error => { if (!signal.aborted) void vscode.window.showErrorMessage(errorMessage(error)); });
    }
    let ready = false;
    let trackingGeneration = 0;
    let trackedNames = new Set<string>();
    let trackingQueue = Promise.resolve();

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
      trackedNames = new Set(tree.tracked.map(name => 'refs/heads/' + name));
      return { ...tree, trackingGeneration: ++trackingGeneration, pinned: pins.visible(items), emptyRemotes, head: short(items.find(ref => ref.head)?.name ?? '') };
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
      const graph = bisect.active ? await bisectGraph(git, bisect.marks, signal) : undefined;
      return { allRefs, head, byHash, tree, bisect, graph, local: head && localHistory(git.repository, head.hash) };
    };
    // Share an in-flight sidebar read if the user filters during a refresh.
    let sidebar: ReturnType<typeof readSidebar> | undefined = readSidebar(service, sidebarRequest.signal, true);
    void sidebar.catch(() => {});
    let displayedSidebar: typeof sidebar;
    let focusedRevision: string | undefined;
    let activeJump: number | undefined;
    let pendingRefresh = false, refreshing = false;
    const load = async (mode: 'ready' | 'refresh' | 'filter' | 'more' = 'refresh', jump?: { hash: string; jumpId: number }, clientCount?: unknown, backwards = false) => {
      if (!service || panel !== currentPanel || (mode === 'more' && logRequest && !jump)) return;
      if (mode === 'refresh' && activeJump !== undefined) {
        pendingRefresh = true;
        return;
      }
      const git = service;
      const view = generation;
      const initial = mode === 'ready' && !logRequest?.signal.aborted ? firstPage : undefined;
      firstPage = undefined;
      if (jump && refreshing) pendingRefresh = true;
      refreshing = mode === 'refresh';
      if (!initial) logRequest?.abort();
      if (!initial && mode !== 'more') cursor.dispose();
      if (!initial || !logRequest) logRequest = new AbortController();
      const { signal } = logRequest;
      activeJump = jump?.jumpId;
      if (mode === 'refresh') details.clear();
      if (mode !== 'more') {
        localRequest.abort();
        localRequest = new AbortController();
        cancelDetails();
      }
      if (mode === 'refresh' || !sidebar) {
        clearTimeout(refreshTimer);
        sidebarRequest?.abort();
        sidebarRequest = new AbortController();
        authors = undefined;
        sidebar = readSidebar(git, sidebarRequest.signal);
      }
      const snapshot = sidebar;
      let replacement: typeof history | undefined;
      try {
        const target = jump && await git.verifyCommit(jump.hash, signal);
        if (initial) {
          let complete = false;
          const paint = (rows: Commit[], full: boolean) => {
            if (signal.aborted || complete || !rows.length) return;
            complete = full;
            commits = rows.slice(0, initialLimit);
            void send({ type: 'preview', generation: view, commits, debug });
          };
          void preview?.then(rows => paint(rows, false));
          const rows = await initial;
          if (signal.aborted) return;
          paint(rows, true);
        }
        const { allRefs, head, byHash, tree, bisect, graph, local } = await snapshot;
        if (signal.aborted) return;
        const changed = snapshot !== displayedSidebar;
        const focusHash = reveal?.repo.rootUri.fsPath === git.repository ? reveal.hash : undefined;
        // A result outside the loaded page can be shown with its ancestors in one query.
        if (focusHash && (!publishedHashes.has(focusHash) || filters.text || filters.pickaxe || filters.path || filters.branch || filters.date || filters.until || filters.user)) {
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
        const previousOffset = history.offset;
        const restoring = append && !jump && (backwards ? history.offset > 0 : history.hasNext);
        const restart = !!jump && (history.offset > 0 || history.hasNext);
        const continuing = append && !restart;
        const window = continuing && !jump ? history : (replacement = new CommitWindow<typeof commits[number]>());
        if (changed) mine = undefined;
        if (filters.myBranches && !mine) {
          const names = await git.myBranches(allRefs, signal);
          if (signal.aborted) return;
          mine = names;
        }
        const myRefs = filters.myBranches ? new Set(mine) : undefined;
        const branchTips = myRefs && [...new Set(allRefs.filter(ref => myRefs.has(ref.name) &&
          (!activeBranchFilter || ref.name === activeBranchFilter)).map(ref => ref.hash))];
        const scope = {
          signal, ...(branchTips ? { branchTips } : activeBranchFilter ? { revision: activeBranchFilter } : { all: true }),
          author: filters.user || undefined, since: /^\d{4}-\d{2}-\d{2}$/.test(filters.date) ? filters.date + ' 00:00:00' : filters.date || undefined,
          until: filters.until ? filters.until + ' 23:59:59' : undefined, paths: filterPaths(filters.path),
          pickaxe: filters.pickaxe, pattern: filters.pattern, text: filters.text, mode: filters.mode, regex: filters.regex, caseSensitive: filters.caseSensitive,
          simplified: filters.simplified, firstParent: filters.firstParent, noMerges: filters.noMerges
        };
        activityScope = scope;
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
        const result: typeof commits = [];
        const seen = new Set<string>();
        const base = continuing ? commits.length : 0;
        const incremental = append && !restoring && !changed && !jump && clientCount === base;
        let count = continuing ? loadedCount : 0;
        let offset = continuing ? nextWindow : undefined;
        let hasMore = true;
        const active = continuing && !restoring ? commits.slice() : [];
        if (restoring) {
          commits = await history.shift(commits, backwards, signal);
          hasMore = history.hasNext || history.more;
        }
        if (target && continuing && publishedHashes.has(target)) seen.add(target);
        while (!restoring && (!target || !seen.has(target))) {
          let continuation: number | undefined;
          const page = filterRef?.nonCommitType ? [] : initial && !focusHash ? await initial : await git.log({
            ...scope, cursor, limit: limit + 1, skip: offset === undefined ? count : 0,
            scanOffset: offset, onNextWindow: value => { continuation = value; }
          });
          if (signal.aborted) return;
          offset = continuation;
          hasMore = offset !== undefined || page.length > limit;
          const batch = page.slice(0, limit);
          count += batch.length;
          for (const commit of batch) {
            if (!seen.has(commit.hash) && !(continuing && publishedHashes.has(commit.hash))) {
              if (incremental) result.push(commit);
              active.push(commit);
            }
            seen.add(commit.hash);
          }
          if (active.length > window.capacity) {
            await window.trim(active, signal);
            seen.clear();
            for (const row of active) seen.add(row.hash);
          }
          // Sparse filters and new commits can move the selection beyond the first window.
          if (hasMore && retain.some(hash => !seen.has(hash))) continue;
          if (!jump || !target || seen.has(target)) break;
          if (!hasMore) {
            // A filtered log can omit a valid parent. Reveal just that row without changing filters.
            const [commit] = await git.log({ signal, revision: target, limit: 1 });
            if (signal.aborted) return;
            if (commit) { active.push({ ...commit, outsideScope: true }); seen.add(commit.hash); }
            break;
          }
          await send({ type: 'jumpProgress', jumpId: jump.jumpId, count });
          if (signal.aborted) return;
        }
        for (const commit of deep) {
          if (seen.has(commit.hash)) continue;
          if (commit.outsideScope) { active.push(commit); seen.add(commit.hash); }
          else selection = selection.filter(hash => hash !== commit.hash);
        }
        // A deferred refresh can start before the webview echoes the jump selection.
        if (target) selection = [target];
        else if (mode === 'filter' || focusHash || (!append && commits.length < 4096 && !hasMore)) selection = [];
        nextWindow = offset;
        loadedCount = count;
        refs = allRefs;
        refsByHash = byHash;
        if (!restoring) {
          if (active.length > window.capacity) await window.trim(active, signal);
          signal.throwIfAborted();
          commits = active;
          window.more = hasMore;
        }
        if (replacement) { history.dispose(); history = replacement; replacement = undefined; }
        if (incremental && previousOffset === history.offset) for (const row of result) publishedHashes.add(row.hash);
        else publishedHashes = new Set(commits.map(row => row.hash));
        if (focusHash && !publishedHashes.has(focusHash)) finishReveal(false);
        loadedFilters = filterKey;
        displayedSidebar = snapshot;
        const restoredBlock = restoring && !changed && clientCount === base;
        const page = incremental ? result : !restoredBlock ? commits :
          backwards ? commits.slice(0, history.block) : commits.slice(-history.block);
        const localSignal = localRequest.signal;
        const unchecked = local && !local.complete ? page.filter(commit => !local.known.has(commit.hash)) : [];
        const state = selectedRepository.state;
        await send({ type: 'state', generation: view, state: {
          myRefs: filters.myBranches && !append ? mine : undefined,
          windowOffset: history.offset, slide: append && !jump,
          jumpId: jump?.jumpId, jumpHash: target, focusHash, selection, bisectActive: bisect.active, bisectBanner: changed ? graph?.banner : undefined,
          ...(incremental || restoredBlock ? { appendFrom: base } : {}),
          commits: page.map(commit => ({ ...commit, localCommit: local?.known.has(commit.hash) || undefined, bisect: bisect.marks.get(commit.hash), suspect: graph?.suspects.has(commit.hash) || undefined, refs: (byHash.get(commit.hash) || []).filter(name =>
            !myRefs || !/^refs\/(heads|remotes)\//.test(name) || myRefs.has(name)) })),
          ...(changed ? { refs: tree, dirty: state.indexChanges.length + state.workingTreeChanges.length + state.untrackedChanges.length > 0,
            branch: state.HEAD?.name || tree.head, headHash: state.HEAD?.commit || head?.hash || '' } : {}),
          hasMore, filters, reloadDetails: !append
        } });
        if (filters.highlight && state.HEAD?.commit) {
          void git.reachableFromHead(page.map(row => row.hash), localSignal).then(hashes => {
            if (!localSignal.aborted) void send({ type: 'reachable', generation: view, hashes });
          }).catch(error => { if (!localSignal.aborted) console.warn(error); });
        }
        if (local && !localSignal.aborted && unchecked.length) {
          void local.find(unchecked, localSignal).then(hashes => {
            if (!localSignal.aborted && hashes.length) void send({ type: 'localCommits', generation: view, hashes });
          }).catch(error => { if (!localSignal.aborted) console.warn(error); });
        }
        if (cherryBranch && !signal.aborted && (changed || !append)) markCherryPicked();
        if (changed && snapshot === sidebar && sidebarRequest) {
          const trackingSignal = sidebarRequest.signal;
          if (!checkedGraphs.has(git.repository) && git.needsCommitGraph) {
            checkedGraphs.add(git.repository);
            void git.needsCommitGraph(trackingSignal).then(async needed => {
              if (!needed || trackingSignal.aborted) return;
              const action = t('Update commit graph');
              if (await vscode.window.showInformationMessage(t('Speed up file history by updating the Git commit graph.'), action) === action)
                await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: action }, () => git.writeCommitGraph());
            }).catch(error => {
              if (trackingSignal.aborted) checkedGraphs.delete(git.repository);
              else console.warn(error);
            });
          }
          void gitText(git.repository, ['config', '--get', 'user.email'], { signal: trackingSignal }).catch(() => '')
            .then(email => {
              if (!trackingSignal.aborted) void send({ type: 'repositoryInfo', email: email.trim() });
            });

        }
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
        replacement?.dispose();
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
        localRequest.abort();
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
    const presentation = settings.read;
    panelDisposables.push(vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('ideaGitGraph.graph', selectedRepository.rootUri))
        void send({ type: 'graphConfig', ...presentation() });
    }));
    currentPanel.onDidDispose(() => {
      finishReveal(false);
      logRequest?.abort();
      sidebarRequest?.abort();
      cherryRequest?.abort();
      localRequest.abort();
      statsRequest?.abort();
      history.dispose();
      cursor.dispose();
      activity.cancel();
      lifetime.abort();
      detailRequest.abort();
      for (const listener of panelDisposables) listener.dispose();
      clearTimeout(refreshTimer);
      if (panel === currentPanel) {
        panel = service = refreshGraph = undefined;
        updateIndicator();
      }
    });
    const reportFileError = (error: unknown) => {
      if (!(error instanceof Error && error.name === 'AbortError')) void vscode.window.showErrorMessage(errorMessage(error));
    };
    const handleMessage = async (raw: unknown) => {
      if (!service || panel !== currentPanel) return;
      const git = service;
      try {
        if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
        if (isRecord(raw) && raw.type === 'browseRevision' && isHash(raw.hash)) {
          await browse(git.repository, raw.hash);
          return;
        }
        if (debug && isRecord(raw) && raw.type === 'firstFrame') { mark('total'); return; }
        if (isRecord(raw) && raw.type === 'openIssue') {
          if (typeof raw.url === 'string' && issueUrls.has(raw.url)) await vscode.env.openExternal(vscode.Uri.parse(raw.url));
          return;
        }
        if (isRecord(raw) && raw.type === 'repository' && typeof raw.repo === 'number') {
          if (raw.repo === -1 && repositories.length > 1) {
            currentPanel.dispose();
            await openGraph(selectedRepository, undefined, repositories);
          } else if (repositories[raw.repo]) await openGraph(repositories[raw.repo]);
          return;
        }
        try { const update = settings.update(raw); if (update) { await update; return; } }
        catch (error) {
          await send({ type: 'graphConfig', ...presentation() });
          throw error;
        }
        if (isRecord(raw) && raw.type === 'activity') {
          if (typeof raw.id === 'number' && activityScope) await activity.load(raw.id, [{ git, scope: activityScope, refs }], send, timelineGroup(raw.group));
          else activity.cancel();
          return;
        }
        if (isRecord(raw) && raw.type === 'trackVisible' && Array.isArray(raw.names)) {
          const generation = trackingGeneration;
          const signal = sidebarRequest?.signal;
          if (!signal || raw.generation !== generation) return;
          const names = raw.names.slice(0, 32).filter(name => trackedNames.has(name));
          trackingQueue = trackingQueue.then(async () => {
            if (signal.aborted || generation !== trackingGeneration) return;
            const counts = await git.branchTracking(signal, names);
            if (!signal.aborted) await send({ type: 'tracking', generation, counts });
          }).catch(error => { if (!signal.aborted) console.warn(error); });
          return;
        }
        const message = parseGraphMessage(raw);
        if (!message) return;
        if (message.type === 'bisect' && !unified) {
          return await runBisect(selectedRepository, message.action, undefined,
            () => refreshRepository(selectedRepository), showGraphCommit);
        }
        if (message.type === 'statistics' && !unified) {
          statsRequest?.abort();
          if (message.action === 'close') return;
          statsRequest = new AbortController();
          const { signal } = statsRequest;
          try {
            let path = '', ref = refs.find(item => item.head);
            if (message.action === 'Branch') {
              const pick = await vscode.window.showQuickPick(refs.filter(item => /^refs\/(heads|remotes)\//.test(item.name))
                .map(item => ({ label: short(item.name), item })), { title: t('Branch statistics') });
              if (!pick) return;
              ref = pick.item;
            } else {
              const file = message.action === 'File';
              const [uri] = await vscode.window.showOpenDialog({ defaultUri: selectedRepository.rootUri,
                canSelectFiles: file, canSelectFolders: !file, canSelectMany: false }) ?? [];
              if (!uri) return;
              path = relative(git.repository, uri.fsPath).split(sep).join('/');
              if (path && (!isRepositoryPath(path) || path.includes(',') || path.trim() !== path))
                throw new Error(t('Choose a repository path supported by the Paths filter.'));
            }
            if (signal.aborted) return;
            const hash = ref?.hash ?? await git.revision('HEAD', signal);
            const stats = await historyStats(git.repository, hash, path, signal);
            if (!signal.aborted) await send({ type: 'statistics', stats, path, branch: ref?.name ?? hash });
          } finally {
            if (!signal.aborted) await send({ type: 'statsDone' });
          }
          return;
        }
        if (message.type === 'setGraphOption' && message.key === 'showCherryPicked') {
          if (message.value) {
            const branches = refs.filter(ref => !ref.head && /^refs\/(heads|remotes)\//.test(ref.name));
            const chosen = branches.find(ref => ref.name === filters.branch || short(ref.name) === filters.branch)
              ?? await vscode.window.showQuickPick(branches.map(ref => ({ label: short(ref.name), name: ref.name })),
                { placeHolder: t('Compare patches from this branch with HEAD') });
            if (!chosen || lifetime.signal.aborted) return;
            cherryBranch = chosen.name;
          } else cherryBranch = '';
          markCherryPicked();
          return;
        }
        if (isRecord(raw) && ['ready', 'refresh', 'filter', 'loadMore'].includes(message.type)
          && typeof raw.pageSize === 'number' && Number.isInteger(raw.pageSize)) {
          viewportPageSize = Math.min(250, Math.max(50, raw.pageSize));
        }
        if (message.type === 'select' || message.type === 'diff' || message.type === 'multiDiff') {
          const known = (hash: string) => selection.includes(hash) || activity.hashes.has(hash) || publishedHashes.has(hash);
          if (!known(message.hash) || (message.compare && !known(message.compare))) return;
        }
        if (message.type === 'ready' || message.type === 'refresh') {
          if (message.type === 'ready') {
            mark('webviewInit');
            void discoverRepositories(selectedRepository).then(found => {
              repositories = found;
              if (found.length > 1) void send({ type: 'repositories', names: repoNames(found), selected: 0 });
            }).catch(error => console.warn(errorMessage(error)));
            ready = true;
            await send({ type: 'init', rootName: basename(git.repository), refs: pendingTree, ...presentation() });
            pendingTree = undefined;
          }
          await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: t('Loading Git history') }, () => load(message.type === 'ready' ? 'ready' : 'refresh'));
        }
        else if (message.type === 'undoLastAction' && !unified && vscode.workspace.isTrusted) await undoLastAction(git, refresh);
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
        else if (message.type === 'jump') await load('more', message);
        else if (message.type === 'cancelJump') {
          if (activeJump === message.jumpId) logRequest?.abort();
        }
        else if (message.type === 'loadMore') await load('more', undefined, isRecord(raw) ? raw.loaded : undefined, isRecord(raw) && raw.previous === true);
        else if (message.type === 'pickFilter') {
          const view = generation;
          const key = message.filter;
          let selected: string | undefined;
          if (key === 'branch') {
            const choices = refs.filter(ref => !ref.name.startsWith('refs/tags/') && (!filters.myBranches || mine?.includes(ref.name))).map(ref => ref.name.replace(/^refs\/(heads|remotes)\//, ''));
            const all = t('All branches');
            selected = await vscode.window.showQuickPick([all, ...choices], { placeHolder: t('Filter by branch') });
            if (selected === all) selected = '';
          } else if (key === 'user') {
            const all = t('All users');
            const signal = sidebarRequest?.signal;
            if (!signal || signal.aborted) return;
            authors ??= git.authors(signal).catch(error => {
              if (signal.aborted) return [];
              authors = undefined;
              throw error;
            });
            const choices = authors.then(names => [{ label: all, value: '' }, ...names.map(label => ({ label, value: label }))]);
            selected = (await vscode.window.showQuickPick(choices, { placeHolder: t('Filter by author') }))?.value;
          } else if (key === 'date') {
            const choice = await vscode.window.showQuickPick([
              { label: t('Any time'), key: 'clear' },
              { label: t('From'), description: filters.date, key: 'date' },
              { label: t('To'), description: filters.until, key: 'until' },
              ...['1 day ago', '1 week ago', '1 month ago', '1 year ago'].map(value => ({ label: t(value), key: 'preset', value }))
            ], { placeHolder: t('Date range') });
            if (!choice || view !== generation) return;
            if (choice.key === 'clear' || 'value' in choice) {
              filters = { ...filters, date: 'value' in choice ? choice.value : '', until: '' };
            } else {
              const from = choice.key === 'date';
              const value = await vscode.window.showInputBox({
                prompt: from ? t('From') : t('To'), placeHolder: t('YYYY-MM-DD (leave empty to clear)'),
                value: from ? filters.date : filters.until,
                validateInput: input => {
                  if (!input) return;
                  const date = new Date(input + 'T00:00:00Z');
                  if (!/^\d{4}-\d{2}-\d{2}$/.test(input) || isNaN(date.getTime()) || !date.toISOString().startsWith(input))
                    return t('Enter a valid date (YYYY-MM-DD)');
                }
              });
              if (value === undefined || view !== generation) return;
              filters = { ...filters, [choice.key]: value };
            }
            await load('filter');
            return;
          } else selected = await vscode.window.showInputBox({
            prompt: t('Repository-relative paths, separated by commas (leave empty to clear)'), value: filters.path,
            validateInput: input => filterPaths(input).every(isRepositoryPath) ? undefined : t('Enter repository-relative paths')
          });
          if (selected !== undefined && view === generation) { filters = { ...filters, [key]: selected }; await load('filter'); }
        }
        else if (message.type === 'filter') {
          if (isRecord(raw) && typeof raw.generation === 'number') generation = raw.generation;
          filters = message.filters;
          await load('filter');
        } else if (message.type === 'cancelDetails' || message.type === 'cancelSearch') {
          if (message.type === 'cancelSearch') { activity.cancel(); logRequest?.abort(); localRequest.abort(); }
          else selection = [];
          cancelDetails();
        } else if (message.type === 'showAllFiles') {
          await showAll?.(message.request, isRecord(raw) && raw.previous === true);
        } else if (message.type === 'downloadKey') {
          const { hash, request } = message;
          if (selection[0] !== hash || !vscode.workspace.isTrusted) return;
          const { signal } = detailRequest;
          const signature = await git.commitSignature(hash, signal);
          if (!signature || signal.aborted) return;
          if (signature.status === 'E' && isOpenPgpKey(signature.key)) {
            const action = t('Download Key');
            const choice = await vscode.window.showWarningMessage(
              t('Download OpenPGP key {0} from keyserver.ubuntu.com and import it into your GPG keyring?', signature.key),
              { modal: true }, action);
            if (choice !== action || signal.aborted) return;
            await downloadKey(signature.key, signal);
          }
          if (signal.aborted) return;
          const updated = await git.commitSignature(hash, signal);
          if (updated && !signal.aborted) await send({ type: 'commitSignature', request, hash, signature: updated });
        } else if (message.type === 'select') {
          selection = message.selection ?? (message.compare ? [message.hash, message.compare] : [message.hash]);
          if (reveal?.hash === message.hash) finishReveal(true);
          cancelDetails();
          const { signal } = detailRequest;
          try {
            const { hash, compare, request } = message;
            if (message.selection) {
              const range = await selectionDiff(git.repository, message.selection, signal);
              if (!signal.aborted) await send({ type: 'details', request, details: { hash, ...range } });
              return;
            }
            if (message.keyboard) await delay(65, undefined, { signal });
            void git.containingBranches(hash, signal).then(branches => {
              if (!signal.aborted) void send({ type: 'containing', request, hash, branches });
            }).catch(error => { if (!signal.aborted) console.warn(error); });
            const names = refsByHash.get(hash) || [];
            const metadata = (detail: CommitMetadata) => {
              const tokenize = issueTokenizer(vscode.workspace.getConfiguration('ideaGitGraph', selectedRepository.rootUri));
              const subjectParts = tokenize(detail.subject);
              const bodyParts = tokenize(detail.body.replace(/^(?:[ \t\r]*\n)+/, '').trimEnd());
              for (const parts of [subjectParts, bodyParts]) {
                for (const part of parts) if (part.url) issueUrls.add(part.url);
              }
              return { subjectParts, bodyParts, hash, parents: detail.parents, author: detail.author, email: detail.email,
                date: detail.date, committer: detail.committer, refs: names.map(short) };
            };
            let preview: Promise<boolean> | undefined;
            const detail = await details.load(hash, compare, signal, data => {
              if (!signal.aborted) preview = Promise.resolve(send({ type: 'details', request, details: metadata(data) })).catch(() => false);
            });
            if (signal.aborted) return;
            let offset = 0, paging = false;
            const page = (diff: typeof detail.diff) => {
              details.display({ ...detail, diff }, compare);
              return { offset, fileCount: detail.diff.fileCount, more: !!diff.more, total: offset + diff.files.length,
                files: diff.files.map(({ path, originalPath, status, submodule }) => ({ path, oldPath: originalPath, status, submodule })) };
            };
            const previewSubmodules = async (diff: typeof detail.diff, start: number) => {
              for (const file of diff.files) {
                if (signal.aborted || start !== offset) return;
                if (!file.submodule?.old || !file.submodule.next) continue;
                const log = await git.submoduleLog(file, signal, true).catch(() => '');
                if (log && !signal.aborted && start === offset)
                  await send({ type: 'submodulePreview', request, hash, offset, path: file.path, log });
              }
            };
            const list = page(detail.diff);
            if (detail.diff.more) showAll = async (token, previous) => {
              if (token !== request || paging || signal.aborted) return;
              paging = true;
              try {
                const next = offset + (previous ? -detailPageSize : detailPageSize);
                if (next < 0 || (!previous && !details.current(hash, compare)?.diff.more)) return;
                const diff = next === 0 ? detail.diff : await git.diff(hash, compare, {
                  signal, patch: false, fileLimit: detailPageSize, page: { cursor: fileCursor, offset: next }
                });
                if (signal.aborted) return;
                offset = next;
                await send({ type: 'detailFiles', request, hash, ...page(diff) });
                await previewSubmodules(diff, next);
              } finally { paging = false; }
            };
            if (preview && await preview) {
              if (!signal.aborted) await send({ type: 'detailFiles', request, hash, ...list });
            } else {
              if (!signal.aborted) await send({ type: 'details', request, details: { ...metadata(detail), ...list } });
            }
            if (signal.aborted) return;
            await previewSubmodules(detail.diff, 0);
            const signature = detail.signature.status === 'N' ? undefined : await git.commitSignature(hash, signal);
            if (signal.aborted) return;
            // Absence of a signature is immutable. Signed commits need fresh trust information.
            if (!signature) detail.signature.status = 'N';
            await send({ type: 'commitSignature', request, hash, signature: signature ?? detail.signature });
          } catch (error) {
            if (!signal.aborted) throw error;
          }
        } else if (message.type === 'diff') {
          const { signal } = detailRequest;
          const detail = details.current(message.hash, message.compare) ?? await details.load(message.hash, message.compare, signal);
          if (signal.aborted) return;
          const { diff } = detail;
          const file = diff.files.find(item => item.path === message.path);
          if (!file) throw new Error(t('File is not part of this comparison'));
          if (file.submodule) {
            const { old, next } = file.submodule;
            const log = old && next ? await git.submoduleLog(file, signal).catch(error => {
              if (signal.aborted) throw error;
              return t('Submodule history unavailable. Initialize the submodule and fetch both commits.\n{0}', errorMessage(error));
            }) : '';
            if (signal.aborted) return;
            const tab = vscode.window.createWebviewPanel('ideaGitGraph.submodule', file.path, vscode.ViewColumn.Active, { enableScripts: true, localResourceRoots: [] });
            const { html, hashes } = submoduleGraphHtml(tab.webview, file.path, old, next, log);
            tab.webview.onDidReceiveMessage(async hash => {
              if (!isHash(hash) || !hashes.has(hash) || !vscode.workspace.isTrusted) return;
              try {
                const module = await git.submoduleRepository(file);
                const { patch } = await module.diff(hash);
                const document = await vscode.workspace.openTextDocument({ language: 'diff', content: patch });
                await vscode.window.showTextDocument(document, vscode.ViewColumn.Beside);
              } catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
            });
            tab.webview.html = html;
            return;
          }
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
              await checkoutRef(vscode.window, git, target, refresh);
            }
            finally { await refresh(); }
            return;
          }
          if (message.action === 'extractChanges') {
            try { await refactorHistory(vscode.window, git, message.target, 'path' in message ? message.path : undefined); }
            finally { await refresh(); }
            return;
          }
          if (message.action === 'splitCommit') {
            try {
              if (await splitCommit(vscode.window, git, message.target)) {
                await selectedRepository.status();
                await focusChanges(selectedRepository);
                void vscode.window.showInformationMessage(t('Commit the first part in Changes Plus, then stage the remainder and click Continue Split in the status bar.'));
              }
            } finally { await refresh(); }
            return;
          }
          if (message.action === 'moveCommit') {
            try { await moveCommit(vscode.window, git, message.target, refresh); }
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
        if (!data?.hash || !publishedHashes.has(data.hash)) return;
        try {
          await runBisect(selectedRepository, action, action === 'reset' ? undefined : data.hash,
            () => refreshRepository(selectedRepository), showGraphCommit);
        } catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
      });
      panelDisposables.push(disposable);
    }
    panelDisposables.push(vscode.commands.registerCommand('ideaGitGraph.context.pushDialog', async data => {
      if (!vscode.workspace.isTrusted || !service || data?.kind !== 'local' || !refs.some(ref => ref.name === 'refs/heads/' + data.target)) return;
      try { await showPushDialog(service, refresh, data.target); }
      catch (error) { reportFileError(error); }
    }));
    const forceCommand = vscode.commands.registerCommand('ideaGitGraph.context.pushForce', async (data?: { kind?: string; target?: string }) => {
      if (!vscode.workspace.isTrusted || data?.kind !== 'local' || !data.target) return;
      try { await pushForce(selectedRepository, data.target); }
      catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
    });
    panelDisposables.push(forceCommand);
    for (const action of ['pinBranch', 'unpinBranch', 'renameBranch']) {
      panelDisposables.push(vscode.commands.registerCommand('ideaGitGraph.context.' + action, async (data?: { kind?: string; target?: string }) => {
        if (!vscode.workspace.isTrusted || !service || !data?.target || !oneOf(['local', 'remote'], data.kind)) return;
        const git = service;
        const ref = sidebarRef(data.kind, data.target);
        if (!refs.some(item => item.name === ref)) return;
        try {
          if (action !== 'renameBranch') {
            await pins.update(ref, action === 'pinBranch' ? ref : undefined);
            await send({ type: 'pins', pinned: pins.visible(refs) });
            return;
          }
          if (data.kind !== 'local') return;
          const oldName = data.target;
          const name = await vscode.window.showInputBox({
            prompt: t('New branch name'), value: oldName,
            validateInput: value => !value.trim() || value === oldName || value.startsWith('-')
              ? t('Enter a different branch name') : undefined
          });
          if (!name || lifetime.signal.aborted) return;
          await git.renameBranch(oldName, name, lifetime.signal);
          if (filters.branch === oldName || filters.branch === ref) filters = { ...filters, branch: name };
          try { await pins.rename(ref, sidebarRef('local', name)); }
          finally { await refresh(); }
        } catch (error) {
          if (!lifetime.signal.aborted) void vscode.window.showErrorMessage(errorMessage(error));
        }
      }));
    }
    const actions = ['containingBranches', 'compareCurrent', 'checkout', 'merge', 'rebase', 'createBranch', 'deleteBranch', ...commitActions, ...refActions];
    for (const action of actions) {
      const disposable = vscode.commands.registerCommand(`ideaGitGraph.context.${action}`, async (data: { target?: string; hash?: string; branchName?: string; kind?: string; webviewSection?: string }) => {
        if (action === 'containingBranches' && service && isHash(data?.hash)) {
          const branches = await service.containingBranches(data.hash);
          return vscode.window.showInformationMessage(branches.join(', ') || 'No containing branches');
        }
        if (action === 'compareCurrent') return handleMessage({ type: action, target: data?.target, kind: data?.kind });
        if (action === 'extractChanges' && data?.webviewSection === 'file') {
          return handleMessage({ type: 'action', action, target: data.hash, path: data.target });
        }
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
      const detail = details.current(data.hash, data.compare) ?? await details.load(data.hash, data.compare, detailRequest.signal);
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
