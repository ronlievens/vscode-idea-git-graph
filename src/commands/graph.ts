import { showPushDialog } from '../pushDialog';
import { BranchPins } from '../branchSidebar';
import { commitActions, GraphFilters, multiActions, oneOf, refActions } from '../graphMessages';
import { isHash } from '../validation';
import { webviewSender } from '../webviewSecurity';
import { runBisect } from '../bisectActions';
import * as vscode from 'vscode';
import { GitService, Ref } from '../gitService';
import { errorMessage, GitRepository } from '../gitApi';
import { sidebarRef } from '../refCheckout';
import { createRefActions } from '../refActions';
import { t } from '../l10n';

export interface PanelCommands {
  readonly service: GitService | undefined;
  panelDisposables: vscode.Disposable[];
  selectedRepository: GitRepository;
  refresh(): Promise<void>;
  handleMessage(raw: unknown): Promise<unknown>;
  reportFileError(error: unknown): void;
}

interface GraphCommands extends PanelCommands {
  readonly refs: Ref[];
  readonly publishedHashes: Set<string>;
  filters: GraphFilters;
  pins: BranchPins;
  lifetime: AbortController;
  send: ReturnType<typeof webviewSender>;
  refreshRepository(repo: GitRepository): Promise<void>;
  showGraphCommit(repo: GitRepository, hash: string): Promise<boolean>;
  pushForce(repo: GitRepository, selected?: string): Promise<void>;
}

export function registerQuickSelectBranch(open: () => Promise<void>) {
  return vscode.commands.registerCommand('ideaGitGraph.quickSelectBranch', open);
}

export function registerBrowseCommand(currentPanel: vscode.WebviewPanel, unified: GitRepository[] | undefined,
  repository: () => string | undefined, browse: (repo: string, hash: string) => unknown) {
  const browseCommand = vscode.commands.registerCommand('ideaGitGraph.context.browseRevision', data => {
    if (!isHash(data?.target)) return;
    const repo = unified ? (typeof data.repo === 'number' ? unified[data.repo]?.rootUri.fsPath : undefined)
      : repository();
    if (repo) return browse(repo, data.target);
  });
  currentPanel.onDidDispose(() => browseCommand.dispose());
}

const branchCommands = ['checkout', 'compareCurrent', 'merge', 'rebase', 'createBranch', 'pinBranch', 'unpinBranch'];
const sidebarCommands = {
  local: [...branchCommands, 'reviewBranch', 'openReviewWorktree', 'renameBranch', 'pushDialog', 'pushForce', 'deleteBranch'],
  remote: [...branchCommands, 'reviewBranch', 'openReviewWorktree', 'fetch', 'pull', 'push', 'deleteRemoteBranch'],
  tags: ['checkout', 'createBranch', 'pushTag', 'deleteRemoteTag', 'deleteTag']
};

export async function routeSidebarCommand(raw: Record<string, unknown>, repository: string, refs: Ref[]) {
  const { action, target, kind, repoPath } = raw;
  if (repoPath !== repository || !oneOf(['local', 'remote', 'tags'] as const, kind) ||
      typeof action !== 'string' || !sidebarCommands[kind].includes(action) || typeof target !== 'string' || !target) return;
  const ref = sidebarRef(kind, target);
  if (!refs.some(item => item.name === ref)) return;
  await vscode.commands.executeCommand('ideaGitGraph.context.' + action, {
    webviewSection: kind === 'tags' ? 'tag' : 'branch', kind, target, repoPath
  });
}

export function registerGraphCommands(graph: GraphCommands) {
  const { panelDisposables, selectedRepository, refresh, handleMessage, reportFileError,
    pins, lifetime, send, refreshRepository, showGraphCommit, pushForce } = graph;
  panelDisposables.push(
    vscode.commands.registerCommand('ideaGitGraph.context.reviewBranch', data =>
      vscode.commands.executeCommand('ideaGitGraph.review.branch', { ...data, repoPath: selectedRepository.rootUri.fsPath })),
    vscode.commands.registerCommand('ideaGitGraph.context.openReviewWorktree', data =>
      vscode.commands.executeCommand('ideaGitGraph.review.openWorktree', { ...data, repoPath: selectedRepository.rootUri.fsPath }))
  );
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
      if (!data?.hash || !graph.publishedHashes.has(data.hash)) return;
      try {
        await runBisect(selectedRepository, action, action === 'reset' ? undefined : data.hash,
          () => refreshRepository(selectedRepository), showGraphCommit);
      } catch (error) { void vscode.window.showErrorMessage(errorMessage(error)); }
    });
    panelDisposables.push(disposable);
  }
  panelDisposables.push(vscode.commands.registerCommand('ideaGitGraph.context.pushDialog', async data => {
    if (!vscode.workspace.isTrusted || !graph.service || data?.kind !== 'local' || !graph.refs.some(ref => ref.name === 'refs/heads/' + data.target)) return;
    try { await showPushDialog(graph.service, refresh, data.target); }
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
      if (!vscode.workspace.isTrusted || !graph.service || !data?.target || !oneOf(['local', 'remote'], data.kind)) return;
      const git = graph.service;
      const ref = sidebarRef(data.kind, data.target);
      if (!graph.refs.some(item => item.name === ref)) return;
      try {
        if (action !== 'renameBranch') {
          await pins.update(ref, action === 'pinBranch' ? ref : undefined);
          await send({ type: 'pins', pinned: pins.visible(graph.refs) });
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
        if (graph.filters.branches) {
          const branches = graph.filters.branches.map(value => value === oldName || value === ref ? name : value);
          graph.filters = { ...graph.filters, branch: branches[0], branches };
        } else if (graph.filters.branch === oldName || graph.filters.branch === ref) graph.filters = { ...graph.filters, branch: name };
        try { await pins.rename(ref, sidebarRef('local', name)); }
        finally { await refresh(); }
      } catch (error) {
        if (!lifetime.signal.aborted) void vscode.window.showErrorMessage(errorMessage(error));
      }
    }));
  }
  const actions = ['containingBranches', 'compareCurrent', 'checkout', 'merge', 'rebase', 'createBranch', 'deleteBranch', ...commitActions, ...refActions];
  for (const action of actions) {
    const command = action === 'fixupAndAutosquash' ? 'ideaGit.fixupAndAutosquash' : `ideaGitGraph.context.${action}`;
    const disposable = vscode.commands.registerCommand(command, async (data: { target?: string; hash?: string; branchName?: string; kind?: string; webviewSection?: string }) => {
      if (action === 'containingBranches' && graph.service && isHash(data?.hash)) {
        const branches = await graph.service.containingBranches(data.hash);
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
      if (data?.target && data.kind && ['merge', 'rebase', 'createBranch'].includes(action)) {
        return handleMessage({ type: 'action', action, target: sidebarRef(data.kind, data.target) });
      }
      if (data && typeof (data.target || data.hash) === 'string') return handleMessage({ type: 'action', action, target: data.target || data.hash });
      else if (['stash', 'remoteManage'].includes(action)) void handleMessage({ type: 'action', action, target: '' });
    });
    panelDisposables.push(disposable);
  }
  for (const action of ['fetch', 'pull', 'push'] as const) {
    const disposable = vscode.commands.registerCommand(`ideaGitGraph.context.${action}`, (data?: { kind?: string; target?: string }) => {
      if (!graph.service || !vscode.workspace.isTrusted || data?.kind !== 'remote' || !data.target) return;
      return createRefActions(graph.service, refresh).run(`${action}RemoteBranch`, data.target);
    });
    panelDisposables.push(disposable);
  }
}

type Provider = NonNullable<ReturnType<typeof import('../graphPresentation').reviewProvider>>;

export async function reviewLabel(provider: Provider, repo: GitRepository) {
  const extension = vscode.extensions.getExtension(provider.id);
  if (!extension?.isActive) return;
  const api = extension.exports;
  if (typeof api?.getRepositoryDescription === 'function') {
    const data = await api.getRepositoryDescription(repo.rootUri);
    const pr = data?.pullRequest ?? data?.mergeRequest;
    if (Number.isSafeInteger(pr?.number)) {
      const status = pr.isDraft ? 'Draft' : typeof pr.state === 'string' ? pr.state : '';
      return ['#' + pr.number, status, String(pr.title ?? '').slice(0, 200)].filter(Boolean).join(' · ');
    }
  }
  return provider.id.startsWith('GitLab') ? 'Merge Request' : 'Pull Request';
}

export async function activeReview(provider: Provider, repo: GitRepository) {
  const label = await reviewLabel(provider, repo);
  if (!label) return;
  const action = await vscode.window.showQuickPick([
    {label:'$(git-pull-request) ' + label, command:provider.command},
    ...(provider.threads ? [{label:'$(comment-discussion) Review Threads', command:provider.threads}] : []),
    ...(provider.checkout ? [{label:'$(git-branch) Checkout Review Branch...', command:provider.checkout}] : [])
  ], {title:repo.state.HEAD?.name});
  if (action) await vscode.commands.executeCommand(action.command);
}
