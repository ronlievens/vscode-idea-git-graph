import { RemoteAvatarResolver, resolveAvatars, resolveAvatarSettings } from './localAvatars';
import { ReviewCache } from './graphPresentation';
import { issueLinks } from './blame';
import { panelKeys } from './panelKeys';
import { idleMaintenance } from './repositoryInfo';
import { autoRefresh } from './autoRefresh';
import { createCodeLensProvider } from './codeLens';
import { detectOperation, gitDirectory } from './gitOperation';
import { downloadKey, isOpenPgpKey } from './downloadKey';
import { configurePreview, mergeDialog } from './commandPreview';
import { registerGitConsole } from './gitConsolePanel';
import { refactorHistory } from './historyRefactor';
import { registerRevisionBrowser } from './revisionBrowser';
import { CommitWindow } from './commitWindow';
import { GitCursor } from './gitCursor';
import { historyStats } from './historyStats';
import { bisectGraph } from './bisect';
import { moveCommit, splitCommit } from './historyEdit';
import { setTimeout as delay } from 'node:timers/promises';
import { registerLfs } from './lfs';
import { presentationSettings } from './graphPresentation';
import { issueTokenizer } from './blame';
import { Timeline, timelineGroup } from './timeline';
import { discoverRepositories, repoNames, unifiedGraph } from './multiRepo';
import { CherryCache } from './cherry';
import { gitText, registerConflictHandler } from './gitProcess';
import { BranchPins, localHistory, TrackingQueue } from './branchSidebar';
import { commitActions, emptyFilters, GraphFilters, filterPaths, oneOf, parseGraphMessage, refActions } from './graphMessages';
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

function avatarSettings(config: vscode.WorkspaceConfiguration) {
  const local = config.inspect?.<boolean>('avatars.local.enabled');
  const legacy = config.inspect?.<boolean>('graph.showAvatars');
  const localExplicit = local && (local.workspaceFolderValue !== undefined ||
    local.workspaceValue !== undefined || local.globalValue !== undefined);
  const legacyExplicit = legacy && (legacy.workspaceFolderValue !== undefined ||
    legacy.workspaceValue !== undefined || legacy.globalValue !== undefined);
  const localEnabled = localExplicit ? config.get('avatars.local.enabled', true)
    : legacyExplicit ? config.get('graph.showAvatars', false) : true;
  const remoteEnabled = config.get('avatars.remote.enabled', true);
  return { localEnabled, remoteEnabled };
}
import { CommitDetailsCache } from './commitDetailsCache';
import { GitService, Commit, CommitMetadata, Ref, LogOptions } from './gitService';
import { invalidateRepositoryPaths, errorMessage, getGitRepository, GitRepository } from './gitApi';
import { runCommitActionWorkflow } from './commitActions';
import { checkoutRef, commitCheckoutTarget, sidebarRef } from './refCheckout';
import { createConflictPreview, createRefActions, deleteBranchWithUndo } from './refActions';
import { registerExplorerActions } from './explorerActions';
import { registerEditorBlame } from './editorBlame';
import { rebaseBranch } from './updateProject';
import { registerBranchCompare } from './branchCompare';
import { t } from './l10n';
import { commitsPatch } from './patches';
import { realpath } from 'node:fs/promises';
import { basename, join, relative, sep } from 'node:path';
import { revisionContent, revisionScheme, revisionUri } from './revisionUri';
import { registerReviewRevisionProvider, ReviewSessionStore } from './prReview/reviewSession';
import { registerReviewComments } from './prReview/commentController';
import { registerReviewTreeView } from './prReview/reviewTreeView';
import { detectProviderBridge, ReviewProvider } from './prReview/providerBridge';
import { registerRepositoryCommands, pickRepository, pickPatchDestination, savePatch, openComparison } from './commands/repository';
import { routeSidebarCommand, registerGraphCommands, registerBrowseCommand, registerQuickSelectBranch } from './commands/graph';
import { registerFileCommands } from './commands/files';
import { showOperationConsole } from './operationConsole';

export function activate(context: vscode.ExtensionContext) {
  if (vscode.workspace.onDidChangeWorkspaceFolders) context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(invalidateRepositoryPaths));
  if (vscode.workspace.isTrusted === false) return;
  const remoteAvatars = new RemoteAvatarResolver({ storageDirectory: context.globalStorageUri?.fsPath });
  const reviewSessions = new ReviewSessionStore(context.workspaceState);
  const reviewComments = registerReviewComments(context, reviewSessions);
  registerReviewTreeView(context, reviewSessions, reviewComments);
  const checkedGraphs = new Set<string>();
  configurePreview(context.extensionUri);
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.palette', async (input?: unknown) => {
    if (!vscode.workspace.isTrusted) return;
    const { gitPalette } = await import('./commandPreview');
    const repo = service && await getGitRepository(service.repository);
    gitPalette(!!panel?.active, !!repo?.state.mergeChanges?.length, typeof input === 'string' ? input : '');
  }));
  registerGitConsole(context);
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.operationConsole', async () => {
    const repository = service?.repository ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    if (!repository) return;
    await showOperationConsole(service ? await gitDirectory(service) : join(repository, '.git'));
  }));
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
  async function runPopup(repo: GitRepository, action: unknown, target: unknown = 'HEAD', pins = new BranchPins(context.workspaceState, repo.rootUri.fsPath)) {
    const { popupAction } = await import('./branchPopup');
    await popupAction(repo, action, target, async () => {
      await repo.status();
      await refreshGraph?.();
    }, focusChanges, pins);
  }
  const focusChanges = registerCommitViews(context, refreshRepository, runPopup);
  for (const action of ['update','commit','push','newBranch']) {
    context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.popup.' + action, async () => {
      if (!vscode.workspace.isTrusted) return;
      if (panel?.active) await panel.webview.postMessage({ type:'popupShortcut', action });
      else await vscode.commands.executeCommand('ideaGitGraph.changesPlus.shortcut', action);
    }));
  }
  const { pushForce } = registerRepositoryCommands(context, {
    get service() { return service; },
    refreshGraph: () => refreshGraph?.(),
    refreshRepository, updateIndicator, openGraph
  });
  context.subscriptions.push({ dispose: () => panel?.dispose() });
  const contentProvider = vscode.workspace.registerTextDocumentContentProvider(revisionScheme, {
    async provideTextDocumentContent(uri) {
      if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
      return revisionContent(uri, async repository => (await getGitRepository(repository))?.rootUri.fsPath);
    }
  });
  context.subscriptions.push(contentProvider);
  registerReviewRevisionProvider(context, async repository => (await getGitRepository(repository))?.rootUri.fsPath);
  let quickSelect: (() => void) | undefined;
  context.subscriptions.push(registerQuickSelectBranch(async () => {
    await openGraph();
    quickSelect?.();
  }));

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
    const cursor = new GitCursor(context.storageUri?.fsPath ?? context.globalStorageUri?.fsPath);
    // HEAD can contain rows outside the first --all page. Keep them separate
    // from publishedHashes so pagination still includes those rows later.
    const previewHashes = new Set<string>();
    let publishedHashes = new Set<string>();
    let commits: (Commit & { outsideScope?: boolean })[] = [];
    let history = new CommitWindow<typeof commits[number]>();
    let selection: string[] = [];
    let statsRequest: AbortController | undefined;
    let refs: Ref[] = [];
    let filters: GraphFilters = { ...emptyFilters, branch };
    const activity = new Timeline();
    let activityScope: LogOptions | undefined;
    let maintenance: AbortController | undefined;
    let loadedFilters = '';
    // Keep one bounded first page for instant display while Git reopens --all.
    let allPreview: { key: string; rows: Commit[] } | undefined;
    const initialLimit = Math.max(20, Math.min(500, Math.floor(vscode.workspace.getConfiguration('ideaGitGraph', selectedRepository.rootUri).get<number>('pageSize', 100))));
    let logRequest: AbortController | undefined = new AbortController();
    // --all resolves every annotated tag. Paint HEAD while that walk is in flight.
    const logStart = performance.now();
    const previewRequest = new AbortController();
    logRequest.signal.addEventListener('abort', () => previewRequest.abort(), { once: true });
    const preview = !unified && !branch && !reveal && selectedRepository.state.HEAD?.commit
      ? service.log({ previewHead: true, limit: initialLimit, signal: previewRequest.signal }).catch(() => [])
      : undefined;
    let firstPage = unified || branch || reveal ? undefined : service.log({ cursor, all: true, limit: initialLimit, signal: logRequest.signal });
    // The panel may close before ready consumes these promises.
    void firstPage?.then(() => mark('commits', logStart), () => {}).finally(() => previewRequest.abort());
    const avatarRoots = [vscode.Uri.joinPath(selectedRepository.rootUri, '.vscode', 'avatars')];
    if (context.globalStorageUri) avatarRoots.push(vscode.Uri.joinPath(context.globalStorageUri, 'avatars'));
    panel = vscode.window.createWebviewPanel('ideaGitGraph', 'Git Graph', vscode.ViewColumn.One, { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [...avatarRoots, vscode.Uri.joinPath(context.extensionUri, 'out', 'webview'), vscode.Uri.joinPath(context.extensionUri, 'out', 'src'), vscode.Uri.joinPath(context.extensionUri, 'media'), vscode.Uri.joinPath(context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist')] });
    const currentPanel = panel;
    function finishReveal(shown: boolean) {
      if (reveal?.repo.rootUri.fsPath === selectedRepository.rootUri.fsPath) {
        reveal.done(shown);
        reveal = undefined;
      }
    }
    updateIndicator(selectedRepository);
    let graphVisible = true;
    const viewListener = currentPanel.onDidChangeViewState(() => {
      if (currentPanel.active) updateIndicator(selectedRepository);
      if (graphVisible === currentPanel.visible) return;
      graphVisible = currentPanel.visible;
      history.setVisible(graphVisible);
      details.setVisible(graphVisible);
      void send({ type: graphVisible ? 'restoreViewport' : 'trimMemory' });
    });
    const css = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'style.css'));
    const parser = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'out', 'src', 'queryParser.js'));
    const activityScript = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'activity.js'));
    const collapseScript = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'collapseRows.js'));
    const js = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'out', 'webview', 'main.js'));
    const codicons = currentPanel.webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'node_modules', '@vscode', 'codicons', 'dist', 'codicon.css'));
    const settings = presentationSettings(vscode, selectedRepository.rootUri, !!unified);
    const { nonce, meta } = webviewSecurity(currentPanel.webview, { icons: true, images: true, dataImages: true });
    const graphHtml = `<!DOCTYPE html><html><head><meta charset="UTF-8">${meta}<meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="${codicons}"><link rel="stylesheet" href="${css}"></head><body><script nonce="${nonce}">(${panelKeys})();</script><script nonce="${nonce}" src="${parser}"></script><script nonce="${nonce}" src="${activityScript}"></script><script nonce="${nonce}" src="${collapseScript}"></script><script nonce="${nonce}" src="${js}" data-unified="${!!unified}"></script></body></html>`;
    registerBrowseCommand(currentPanel, unified, () => service?.repository, browse);
    if (unified) {
      service = undefined;
      quickSelect = () => { void currentPanel.webview.postMessage({ type: 'quickSelectBranch' }); };
      currentPanel.onDidDispose(() => {
        viewListener.dispose();
        if (panel === currentPanel) panel = refreshGraph = quickSelect = undefined;
      });
      refreshGraph = unifiedGraph(currentPanel, unified, settings, async (repo, ref, hash) => {
        if (panel !== currentPanel) return;
        currentPanel.dispose();
        if (hash) await showGraphCommit(repo, hash);
        else await openGraph(repo, undefined, undefined, ref);
      }, openComparison, context.workspaceState, runPopup);
      currentPanel.webview.html = graphHtml;
      return;
    }
    let repositories = [selectedRepository];
    let viewportPageSize = 0, loadedCount = 0;
    let sidebarRequest: AbortController | undefined = new AbortController();
    let refsByHash = new Map<string, Ref[]>();
    const details = new CommitDetailsCache(service);
    let showAll: ((request: number, previous: boolean) => Promise<void>) | undefined;
    const issueUrls = new Set<string>();
    const links = new ReviewCache<ReturnType<typeof issueLinks>>();
    const origin = selectedRepository.state.remotes?.find(remote => remote.name === 'origin')?.fetchUrl;
    let provider: ReviewProvider | undefined;
    const installed = (id: string) => !!vscode.extensions?.getExtension?.(id)?.isActive;
    let review: { branch: string; label: string } | undefined;
    async function updateReview() {
      const branch = selectedRepository.state.HEAD?.name;
      if (!origin || !branch || unified || !vscode.workspace.isTrusted ||
          !(installed('GitHub.vscode-pull-request-github') || installed('GitLab.gitlab-workflow'))) return;
      provider = detectProviderBridge(origin, {
        getExtension: id => vscode.extensions?.getExtension?.(id)
      }, await vscode.commands.getCommands(true));
      if (!provider) return;
      const label = await (await import('./commands/graph')).reviewLabel(provider, selectedRepository);
      if (label && branch === selectedRepository.state.HEAD?.name && !lifetime.signal.aborted) {
        review = { branch, label };
        void send({ type: 'refDelta', metadata: { review } });
      }
    }
    let detailRequest = new AbortController();
    const cancelDetails = () => {
      details.hide();
      issueUrls.clear();
      detailRequest.abort();
      detailRequest = new AbortController();
      showAll = undefined;
    };
    let refreshTimer: ReturnType<typeof setTimeout> | undefined;
    const post = webviewSender(currentPanel.webview, () => panel === currentPanel);
    let responseId = 0;
    let activeDetail: number | undefined;
    const send = (message: object) => {
      if ('request' in message && typeof message.request === 'number' && activeDetail !== undefined &&
          message.request !== activeDetail && 'type' in message &&
          ['details', 'containing', 'detailFiles', 'commitSignature', 'submodulePreview'].includes(String(message.type))) return false;
      if ('generation' in message && 'type' in message && message.type !== 'tracking' &&
          typeof message.generation === 'number' && message.generation !== generation) return false;
      return post({ ...message, requestId: ++responseId });
    };
    const short = (name: string) => name.replace(/^refs\/(heads|remotes|tags)\//, '');
    const detailRefs = (hash: string) => refsByHash.get(hash)?.map(ref => short(ref.name)) ?? [];
    let generation = 0;
    let queryGeneration = 0;
    let mine: string[] | undefined;
    const pins = new BranchPins(context.workspaceState, service.repository);
    const lifetime = new AbortController();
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
    let pendingQuickSelect = false;
    quickSelect = () => {
      if (ready) void send({ type: 'quickSelectBranch' });
      else pendingQuickSelect = true;
    };
    const recentKey = 'graph.recentCheckouts:' + service.repository;
    let recent = context.workspaceState.get<string[]>(recentKey) ?? [];
    function rememberBranch(ref: string) {
      if (!/^refs\/(heads|remotes|tags)\//.test(ref) || recent[0] === ref) return;
      recent = [ref, ...recent.filter(item => item !== ref)].slice(0, 20);
      void context.workspaceState.update(recentKey, recent);
      void send({ type: 'recentBranches', recent });
    }
    const conflictPreview = createConflictPreview();
    let trackingGeneration = 0;
    let trackedNames = new Set<string>();
    const trackingQueue = new TrackingQueue();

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
      return { ...tree, ...(review && { review }), trackingGeneration: ++trackingGeneration, pinned: pins.visible(items), emptyRemotes, head: short(items.find(ref => ref.head)?.name ?? '') };
    };
    const activeName = selectedRepository.state.HEAD?.name;
    let pendingTree: ReturnType<typeof branchTree> | undefined;
    const pendingRefs: string[][] = [];
    let streamedGeneration = -1;
    let previousTree: ReturnType<typeof branchTree> | undefined;
    const readSidebar = async (git: GitService, signal: AbortSignal, initial = false) => {
      void updateReview().catch(() => {});
      const start = performance.now();
      let branches: ReturnType<typeof branchTree> | undefined;
      let reset = true;
      const refsReady = git.indexedRefs(signal, items => {
        if (signal.aborted) return;
        mark('refs', start);
        branches = branchTree(items);
        if (!initial) return;
        previousTree = branches;
        streamedGeneration = branches.trackingGeneration;
        if (ready) {
          const { local, remote, tags, ...metadata } = branches;
          void send({ type: 'refDelta', reset, metadata });
        } else pendingTree = branches;
      }, initial ? items => {
        if (signal.aborted) return;
        if (reset) refs = [];
        for (const item of items) refs.push(item);
        const names = items.map(ref => ref.name);
        if (ready) void send({ type: 'refDelta', reset, names, pinned: pins.visible(items) });
        else pendingRefs.push(names);
        reset = false;
      } : undefined, pins.priority);
      const [{ refs: allRefs, byHash }, stashes, bisect, worktrees] = await Promise.all([
        refsReady, git.stashes(signal), git.bisectState(undefined, signal), git.worktrees(signal, refsReady.then(snapshot => snapshot.refs, () => [])).catch(() => [])
      ]);
      // The Git extension already knows which modules are configured. Read
      // their live Git status only when an action needs it.
      const submodules = (selectedRepository.state.submodules ?? []).map(({ path, name }) => ({ path, description: name, status: '' }));
      const head = allRefs.find(ref => ref.head);
      const root = worktrees.length ? await realpath(git.repository).catch(() => git.repository) : git.repository;
      const visibleWorktrees = worktrees.filter(tree => relative(root, tree.path) !== '');
      const tree = { ...(branches ?? branchTree(allRefs)), worktrees: visibleWorktrees, submodules, stashes };
      const graph = bisect.active ? await bisectGraph(git, bisect.marks, signal) : undefined;
      return { allRefs, head, byHash, tree, bisect, graph, local: head && localHistory(git.repository, head.hash) };
    };
    // Share an in-flight sidebar read if the user filters during a refresh.
    let sidebar: ReturnType<typeof readSidebar> | undefined = readSidebar(service, sidebarRequest.signal, true);
    void sidebar.catch(() => {});
    let displayedSidebar: typeof sidebar;
    let previousHead: string | undefined;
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
      maintenance?.abort();
      const query = ++queryGeneration;
      const initial = mode === 'ready' && !logRequest?.signal.aborted ? firstPage : undefined;
      firstPage = undefined;
      if (jump && refreshing) pendingRefresh = true;
      refreshing = mode === 'refresh';
      if (!initial) logRequest?.abort();
      if (!initial && mode !== 'more') cursor.dispose();
      if (!initial || !logRequest) logRequest = new AbortController();
      const { signal } = logRequest;
      activeJump = jump?.jumpId;
      if (mode === 'refresh') {
        allPreview = undefined;
        details.clear();
      }
      if (mode !== 'more') {
        localRequest.abort();
        localRequest = new AbortController();
        cancelDetails();
      }
      if (mode === 'refresh' || !sidebar) {
        clearTimeout(refreshTimer);
        refreshTimer = undefined;
        sidebarRequest?.abort();
        sidebarRequest = new AbortController();
        sidebar = readSidebar(git, sidebarRequest.signal);
      }
      const snapshot = sidebar;
      let replacement: typeof history | undefined;
      try {
        const target = jump && await git.verifyCommit(jump.hash, signal);
        if (initial) {
          let complete = false;
          const paint = (rows: Commit[], full: boolean) => {
            if (query !== queryGeneration || signal.aborted || complete || !rows.length) return;
            complete = full;
            commits = rows.slice(0, initialLimit);
            for (const row of commits) previewHashes.add(row.hash);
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
        const direct = target && !publishedHashes.has(target) && git.jumpWindow
          ? await git.jumpWindow(target, signal) : undefined;
        if (signal.aborted) return;
        const focusHash = direct?.[0]?.hash ?? (reveal?.repo.rootUri.fsPath === git.repository ? reveal.hash : undefined);
        // A result outside the loaded page can be shown with its ancestors in one query.
        if (focusHash && (!publishedHashes.has(focusHash) || filters.hash || filters.text || filters.pickaxe || filters.path || filters.branch || filters.date || filters.until || filters.user)) {
          focusedRevision = focusHash;
          filters = { ...emptyFilters, branch: focusHash };
        }
        const selectedRefs = (filters.branches ?? [filters.branch]).filter(Boolean).map(name =>
          allRefs.find(ref => ref.name === name)
          ?? allRefs.find(ref => !ref.name.startsWith('refs/tags/') && short(ref.name) === name)
          ?? allRefs.find(ref => short(ref.name) === name));
        if (changed && filters.branch && filters.branch !== focusedRevision && !selectedRefs.some(Boolean)) {
          filters = { ...filters, branch: '', branches: undefined };
        }
        if (head && previousHead && head.name !== previousHead) rememberBranch(head.name);
        previousHead = head?.name;
        const filterRef = filters.branches ? undefined : selectedRefs[0];
        const activeBranchFilter = filters.branch && (selectedRefs[0]?.name ?? filters.branch);
        const config = vscode.workspace.getConfiguration('ideaGitGraph', selectedRepository.rootUri);
        const configured = config.get<number>('pageSize', 100);
        const setting = config.inspect?.<number>('pageSize');
        const explicit = setting?.workspaceFolderValue ?? setting?.workspaceValue ?? setting?.globalValue;
        const minimum = configured === 100 && explicit === undefined && viewportPageSize ? 0 : configured;
        const pageSize = Math.max(viewportPageSize, 20, Math.min(500, Math.floor(minimum)));
        const filterKey = JSON.stringify(filters);
        // Startup omits optional empty fields that the query bar sends explicitly.
        const previewKey = !filters.branch && !filters.myBranches && !filters.collapse
          ? JSON.stringify(Object.entries(filters).filter(([key, value]) => key !== 'query' && value))
          : undefined;
        if (query !== queryGeneration) return;
        if (mode === 'filter' && allPreview && allPreview.key === previewKey && !changed) {
          for (const row of allPreview.rows) previewHashes.add(row.hash);
          void send({ type: 'preview', generation: view, commits: allPreview.rows });
        }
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
        const candidates = activeBranchFilter ? selectedRefs : allRefs;
        const branchTips = myRefs || filters.branches ? [...new Set(candidates.flatMap(ref =>
          ref && !ref.nonCommitType && (!myRefs || myRefs.has(ref.name)) ? [ref.hash] : []))] : undefined;
        const scope = {
          signal, ...(branchTips ? { branchTips } : activeBranchFilter ? { revision: activeBranchFilter } : { all: true }),
          author: filters.user || undefined, since: /^\d{4}-\d{2}-\d{2}$/.test(filters.date) ? filters.date + ' 00:00:00' : filters.date || undefined,
          until: filters.until ? filters.until + ' 23:59:59' : undefined, paths: filterPaths(filters.path),
          pickaxe: filters.pickaxe, pattern: filters.pattern, text: filters.text, hash: filters.hash, messageOnly: filters.messageOnly, mode: filters.mode, regex: filters.regex, caseSensitive: filters.caseSensitive,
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
        const limit = direct ? 100 : jump ? 1000 : initial || mode === 'filter' ? initialLimit : append ? pageSize : Math.max(pageSize, windowSize);
        if (filterRef?.nonCommitType && mode === 'filter') {
          void vscode.window.showInformationMessage(t("Tag '{0}' points to a {1} object and has no commit history.", short(filterRef.name), filterRef.nonCommitType));
        }
        // Keep the published history and its pagination cursor intact until the seek succeeds.
        const result: typeof commits = [];
        const seen = new Set<string>();
        const base = continuing ? commits.length : 0;
        const incremental = append && !restoring && !changed && !jump && clientCount === base;
        let count = continuing ? loadedCount : 0;
        let hasMore = true;
        const active = continuing && !restoring ? commits.slice() : [];
        if (restoring) {
          commits = await history.shift(commits, backwards, signal);
          hasMore = history.hasNext || history.more;
        }
        if (target && continuing && publishedHashes.has(target)) seen.add(target);
        while (!restoring && (!target || !seen.has(target))) {
          const page = direct ?? (filterRef?.nonCommitType ? [] : initial && !focusHash ? await initial : await git.log({
            ...scope, cursor, limit, skip: count
          }));
          if (signal.aborted) return;
          // A full page may have a successor. Never wait for a lookahead row.
          hasMore = page.length === limit;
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
        else if (mode === 'filter' || focusHash || (mode !== 'ready' && !append && commits.length < 4096 && !hasMore)) selection = [];
        loadedCount = count;
        refs = allRefs;
        refsByHash = byHash;
        if (!restoring) {
          if (active.length > window.capacity) await window.trim(active, signal);
          signal.throwIfAborted();
          commits = active;
          window.more = hasMore;
        }
        if (replacement) { history.dispose(); history = replacement; history.setVisible(graphVisible); replacement = undefined; }
        if (incremental && previousOffset === history.offset) for (const row of result) publishedHashes.add(row.hash);
        else publishedHashes = new Set(commits.map(row => row.hash));
        if (focusHash && !publishedHashes.has(focusHash)) finishReveal(false);
        loadedFilters = filterKey;
        displayedSidebar = snapshot;
        const restoredBlock = restoring && !changed && clientCount === base;
        const page = incremental ? result : !restoredBlock ? commits :
          backwards ? commits.slice(0, history.block) : commits.slice(-history.block);
        signal.throwIfAborted();
        if (changed && previousTree && tree.trackingGeneration !== streamedGeneration) {
          for (const group of ['local', 'remote', 'tags'] as const) {
            const before = previousTree[group], after = tree[group];
            let start = 0, end = 0;
            while (start < before.length && before[start] === after[start]) start++;
            while (end < Math.min(before.length, after.length) - start &&
              before[before.length - 1 - end] === after[after.length - 1 - end]) end++;
            const count = before.length - start - end;
            if (count || start < after.length - end) {
              for (let i = start; i === start || i < after.length - end; i += 512) {
                void send({ type: 'refSplice', group, start: i, count: i === start ? count : 0,
                  values: after.slice(i, Math.min(i + 512, after.length - end)) });
              }
            }
          }
          const { local, remote, tags, worktrees, submodules, stashes, ...metadata } = tree;
          void send({ type: 'refDelta', metadata });
          previousTree = tree;
          streamedGeneration = tree.trackingGeneration;
        }
        const localSignal = localRequest.signal;
        const unchecked = local && !local.complete ? page.filter(commit => !local.known.has(commit.hash)) : [];
        const state = selectedRepository.state;
        const rows = page.map(commit => ({ ...commit, localCommit: local?.known.has(commit.hash) || undefined, bisect: bisect.marks.get(commit.hash), suspect: graph?.suspects.has(commit.hash) || undefined, refs: (byHash.get(commit.hash) || []).map(ref => ref.name).filter(name =>
            !myRefs || !/^refs\/(heads|remotes)\//.test(name) || myRefs.has(name)) }));
        const avatarConfig = avatarSettings(config);
        if (avatarConfig.localEnabled) await resolveAvatars(git.repository, rows, signal, {
          directories: avatarRoots.map(uri => uri.fsPath),
          mapping: config.get<Record<string,string>>('graph.avatarFiles', {}) ?? {},
          uri: path => currentPanel.webview.asWebviewUri(vscode.Uri.file(path)).toString()
        });
        if (!avatarConfig.remoteEnabled)
          await resolveAvatarSettings(rows, remoteAvatars, signal, avatarConfig);
        if (previewKey && !append && !jump && !history.offset && !refreshTimer) {
          allPreview = { key: previewKey, rows: rows.slice(0, initialLimit) };
        }
        if (query !== queryGeneration || signal.aborted) return;
        await history.reserve(incremental || restoredBlock ? commits : rows, signal);
        const layout = !incremental && !restoredBlock && !filters.collapse && rows.length >= 500
          ? await history.layout(rows, vscode.workspace.getConfiguration('ideaGitGraph', selectedRepository.rootUri)
            .get('graph.collapseLongEdges', true), signal) : undefined;
        if (query !== queryGeneration || signal.aborted) return;
        await send({ type: 'state', generation: view, layout, state: {
          myRefs: filters.myBranches && !append ? mine : undefined,
          windowOffset: history.offset, slide: append && !jump,
          jumpId: jump?.jumpId, jumpHash: target, focusHash, selection, bisectActive: bisect.active, bisectBanner: changed ? graph?.banner : undefined,
          ...(incremental || restoredBlock ? { appendFrom: base } : {}),
          commits: rows,
          ...(changed ? { authorState: git.authorState(selectedRepository.state.HEAD?.commit ?? head?.hash), refs: tree.trackingGeneration === streamedGeneration ?
            { partial: true, worktrees: tree.worktrees, stashes: tree.stashes, submodules: tree.submodules } : tree, dirty: state.indexChanges.length + state.workingTreeChanges.length + state.untrackedChanges.length > 0,
            branch: state.HEAD?.name || tree.head, headHash: state.HEAD?.commit || head?.hash || '' } : {}),
          // Preview selections already started their Git read. Only refs were missing.
          detailRefs: mode === 'ready' && selection.length === 1
            ? { hash: selection[0], names: detailRefs(selection[0]) } : undefined,
          hasMore, filters, reloadDetails: !append && mode !== 'ready'
        } });
        if (avatarConfig.remoteEnabled) {
          void resolveAvatarSettings(rows, remoteAvatars, signal, avatarConfig).then(avatars => {
            if (avatars.length && !signal.aborted && query === queryGeneration)
              void send({ type: 'avatarUpdate', generation: view, avatars });
          }).catch(error => {
            if (!signal.aborted) void vscode.window.showErrorMessage(errorMessage(error));
          });
        }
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
          const promptKey = 'commitGraphOffered:' + git.repository;
          if (!checkedGraphs.has(git.repository) && git.needsCommitGraph && !context.globalState.get(promptKey)) {
            checkedGraphs.add(git.repository);
            const controller = maintenance = new AbortController();
            const cancel = () => controller.abort();
            trackingSignal.addEventListener('abort', cancel, { once: true });
            void idleMaintenance(controller.signal, () => !!logRequest)
              .then(() => git.needsCommitGraph(controller.signal)).then(async needed => {
              if (!needed || controller.signal.aborted) return;
              void context.globalState.update(promptKey, true).then(undefined, error => console.warn(error));
              const action = t('Update commit graph');
              if (await vscode.window.showInformationMessage(t('Speed up file history by updating the Git commit graph.'), action) === action)
                await idleMaintenance(controller.signal, () => !!logRequest).then(() => git.writeCommitGraph(controller.signal));
            }).catch(error => {
              if (controller.signal.aborted) checkedGraphs.delete(git.repository);
              else console.warn(error);
            }).finally(() => trackingSignal.removeEventListener('abort', cancel));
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
        if (!polling.active() || (logRequest && !logRequest.signal.aborted)) return;
        void load().catch(error => {
          const text = error instanceof Error ? error.message : String(error);
          void send({ type: 'error', message: text });
          void vscode.window.showErrorMessage(text);
        });
      }, 200);
    }
    function refreshHead(immediate = false) {
      allPreview = undefined;
      invalidateRepositoryPaths();
      if (!polling.active()) return;
      if (activeJump !== undefined) {
        pendingRefresh = true;
        return;
      }
      localRequest.abort();
      details.clear();
      loadedFilters = '';
      logRequest?.abort();
      cancelDetails();
      sidebarRequest?.abort();
      sidebar = undefined;
      if (immediate) {
        clearTimeout(refreshTimer);
        refreshTimer = undefined;
        void load().catch(error => {
          const text = error instanceof Error ? error.message : String(error);
          void send({ type: 'error', message: text });
          void vscode.window.showErrorMessage(text);
        });
      } else scheduleRefresh();
    }
    let lastHead = { ...selectedRepository.state.HEAD };
    const repositoryListener = selectedRepository.state.onDidChange(() => {
      allPreview = undefined;
      invalidateRepositoryPaths();
      const head = selectedRepository.state.HEAD;
      const changed = head?.name !== lastHead?.name || head?.commit !== lastHead?.commit;
      if (changed) {
        lastHead = { ...head };
        refreshHead();
      } else if (activeJump !== undefined) pendingRefresh = true;
    });
    const polling = autoRefresh(vscode, currentPanel, selectedRepository.rootUri, [selectedRepository.rootUri.fsPath],
      () => !ready || !!logRequest || !!refreshTimer, () => load(), undefined, () => refreshHead(true));
    const panelDisposables: vscode.Disposable[] = [repositoryListener, viewListener, polling];
    syncTreeIndent(currentPanel.webview, panelDisposables);
    const presentation = settings.read;
    panelDisposables.push(vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('ideaGitGraph.graph', selectedRepository.rootUri))
        void send({ type: 'graphConfig', ...presentation() });
      if (event.affectsConfiguration('ideaGitGraph.avatars.remote.enabled', selectedRepository.rootUri) ||
          event.affectsConfiguration('ideaGitGraph.avatars.local.enabled', selectedRepository.rootUri) ||
          event.affectsConfiguration('ideaGitGraph.graph.showAvatars', selectedRepository.rootUri)) {
        const avatarConfig = avatarSettings(vscode.workspace.getConfiguration('ideaGitGraph', selectedRepository.rootUri));
        void send({
          type: 'graphConfig',
          ...presentation(),
          showAvatars: avatarConfig.localEnabled,
          showLocalAvatars: avatarConfig.localEnabled,
          showRemoteAvatars: avatarConfig.remoteEnabled
        });
        void load('refresh');
      }
    }));
    currentPanel.onDidDispose(() => {
      finishReveal(false);
      details.setVisible(false);
      previewRequest.abort();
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
      conflictPreview.cancel();
      for (const listener of panelDisposables) listener.dispose();
      clearTimeout(refreshTimer);
      if (panel === currentPanel) {
        quickSelect = undefined;
        panel = service = refreshGraph = undefined;
        updateIndicator();
      }
    });
    const reportFileError = (error: unknown) => {
      if (!(error instanceof Error && error.name === 'AbortError')) void vscode.window.showErrorMessage(errorMessage(error));
    };
    let lastQuery = 0;
    const handleMessage = async (raw: unknown) => {
      if (isRecord(raw) && typeof raw.requestId === 'number' && Number.isSafeInteger(raw.requestId)) {
        if (raw.requestId <= lastQuery) return;
        lastQuery = raw.requestId;
      }
      if (!service || panel !== currentPanel) return;
      const git = service;
      try {
        if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
        if (isRecord(raw) && raw.type === 'activeReview') {
          if (provider && installed(provider.id) && ((typeof raw.hash === 'string' && raw.hash === selectedRepository.state.HEAD?.commit) ||
              (typeof raw.branch === 'string' && raw.branch === selectedRepository.state.HEAD?.name)))
            await (await import('./commands/graph')).activeReview(provider, selectedRepository);
          return;
        }
        if (isRecord(raw) && raw.type === 'gitPalette' && typeof raw.query === 'string')
          return vscode.commands.executeCommand('ideaGitGraph.palette', raw.query.slice(0, 256));
        if (isRecord(raw) && raw.type === 'sidebarCommand') {
          await routeSidebarCommand(raw, git.repository, refs);
          return;
        }
        if (isRecord(raw) && raw.type === 'popupAction') {
          if (raw.target === 'HEAD' || refs.some(ref => ref.name === raw.target))
            await runPopup(selectedRepository, raw.action, raw.target, pins);
          return;
        }
        if (isRecord(raw) && raw.type === 'conflictPreview') {
          conflictPreview.cancel();
          const { target, previewId } = raw;
          if (!unified && typeof target === 'string' && /^refs\/(heads|remotes)\//.test(target) && typeof previewId === 'number') {
            const warning = await conflictPreview.inspect(git, target);
            if (warning && service === git) await send({ type: 'conflictPreview', previewId, warning });
          }
          return;
        }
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
          void trackingQueue.enqueue(signal, () => generation === trackingGeneration, raw.names, trackedNames,
            names => git.branchTracking(signal, names),
            counts => send({ type: 'tracking', generation, counts }));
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
          const known = (hash: string) => selection.includes(hash) || activity.hashes.has(hash) || publishedHashes.has(hash) || previewHashes.has(hash);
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
            polling.configure();
            void send({ type: 'init', repoPath: git.repository, rootName: basename(git.repository), refs: { local: activeName ? [activeName] : [], head: activeName, remote: [], tags: [], pinned: [] }, recent, ...presentation() });
            pendingRefs.forEach((names, i) => void send({ type: 'refDelta', reset: !i, names }));
            if (pendingTree) {
              const { local, remote, tags, ...metadata } = pendingTree;
              void send({ type: 'refDelta', reset: !pendingRefs.length, metadata });
            }
            pendingTree = undefined;
            pendingRefs.length = 0;
            if (pendingQuickSelect) void send({ type: 'quickSelectBranch' });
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
        else if (message.type === 'filter') {
          previewHashes.clear();
          if (isRecord(raw) && typeof raw.generation === 'number') generation = raw.generation;
          filters = message.filters;
          await load('filter');
        } else if (message.type === 'cancelDetails' || message.type === 'cancelSearch') {
          if (message.type === 'cancelSearch') { activity.cancel(); logRequest?.abort(); cursor.dispose(); localRequest.abort(); }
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
          if (!('ssh' in signature) && signature.status === 'E' && isOpenPgpKey(signature.key)) {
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
          activeDetail = message.request;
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
            const metadata = (detail: CommitMetadata) => {
              const config = vscode.workspace.getConfiguration('ideaGitGraph', selectedRepository.rootUri);
              const configured = issueTokenizer(config);
              const tokenize = (text: string) => {
                if (!provider || config.get<unknown[]>('autolinks', []).length || text.length > 8192) return configured(text);
                const url = provider.issues;
                return links.get(url + '\0' + text, () => issueLinks(text, [{prefix:'#',url}]));
              };
              const subjectParts = tokenize(detail.subject);
              const bodyParts = tokenize(detail.body.replace(/^(?:[ \t\r]*\n)+/, '').trimEnd());
              for (const parts of [subjectParts, bodyParts]) {
                for (const part of parts) if (part.url) issueUrls.add(part.url);
              }
              return { subjectParts, bodyParts, review: provider && hash === selectedRepository.state.HEAD?.commit
                ? selectedRepository.state.HEAD.name : undefined, hash, parents: detail.parents, author: detail.author, email: detail.email,
                date: detail.date, committer: detail.committer, refs: detailRefs(hash) };
            };
            let preview: Promise<boolean> | undefined;
            const detail = await details.load(hash, compare, signal, data => {
              if (!signal.aborted) preview = Promise.resolve(send({ type: 'details', request, details: metadata(data) })).catch(() => false);
            });
            if (signal.aborted) return;
            let offset = 0, paging = false;
            const page = (diff: typeof detail.diff) => {
              details.display({ ...detail, diff }, compare);
              return { offset, truncation: diff.truncation, fileCount: detail.diff.fileCount, more: !!diff.more, total: offset + diff.files.length,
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
                if (previous || !details.current(hash, compare)?.diff.more) return;
                const diff = await git.diff(hash, compare, { signal, patch: false });
                if (signal.aborted) return;
                await send({ type: 'detailFiles', request, hash, ...page(diff), expanded: true });
                await previewSubmodules(diff, 0);
              } finally { paging = false; }
            };
            if (preview && await preview) {
              if (!signal.aborted) await send({ type: 'detailFiles', request, hash, ...list });
            } else {
              if (!signal.aborted) await send({ type: 'details', request, details: { ...metadata(detail), ...list } });
            }
            if (signal.aborted) return;
            // Keep the potentially deep --contains walk off the initial render path.
            void git.containingBranches(hash, signal).then(branches => {
              if (!signal.aborted) void send({ type: 'containing', request, hash, branches });
            }).catch(error => { if (!signal.aborted) console.warn(error); });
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
              if (await checkoutRef(vscode.window, git, target)) rememberBranch(target);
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
            try { success = await runCommitActionWorkflow(git.repository, message.action, message.target, undefined, refresh); }
            finally { await refresh(); }
            if (success && message.action === 'undo') void vscode.window.showInformationMessage(t('Commit undone; changes remain staged.'));
            return;
          }
          if (oneOf(refActions, message.action)) {
            await createRefActions(git, refresh).run(message.action, message.target || undefined);
            return;
          }
          let extra: string | undefined;
          let target = message.target;
          if (message.action === 'createBranch') {
            extra = await vscode.window.showInputBox({ prompt: t('Name for new branch') });
            if (!extra) return;
          }
          if (message.action === 'merge') {
            target = await git.integrationTarget(target);
            extra = await mergeDialog(target);
            if (extra === undefined) return;
          } else if (message.action !== 'createBranch') {
            const proceed = t('Continue');
            const confirm = await vscode.window.showWarningMessage(message.target ? t('Run {0} on {1}?', message.action, message.target.replace(/^refs\/(heads|remotes)\//, '')) : t('Run {0}?', message.action), { modal: true }, proceed);
            if (confirm !== proceed) return;
          }
          const run = (option = extra) => vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: t('Git: {0}', message.action) },
            () => message.action === 'rebase'
              ? rebaseBranch(vscode, git, selectedRepository.rootUri, message.target)
              : message.action === 'deleteBranch'
                ? deleteBranchWithUndo(git, message.target, option, refresh)
                : git.action(message.action, target, option));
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
    const commands = {
      panelDisposables, selectedRepository, refresh, handleMessage, reportFileError
    };
    registerGraphCommands({
      ...commands,
      get service() { return service; },
      get refs() { return refs; },
      get publishedHashes() { return publishedHashes; },
      get filters() { return filters; },
      set filters(value) { filters = value; },
      pins, lifetime, send, refreshRepository, showGraphCommit, pushForce
    });
    registerFileCommands({
      ...commands,
      get service() { return service; },
      get signal() { return detailRequest.signal; },
      details, updateIndicator, load
    });
    currentPanel.webview.html = graphHtml;
  }
  if (context.extensionMode !== undefined && context.extensionMode === vscode.ExtensionMode?.Test)
    return { graphWebview: () => panel?.webview };

}
