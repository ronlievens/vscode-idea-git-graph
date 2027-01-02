import type * as vscode from 'vscode';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { isHash, isRecord } from '../validation';
import { GitService, Ref } from '../gitService';
import { getGitRepositories, GitRepository } from '../gitApi';
import { sidebarRef } from '../refCheckout';
import { t } from '../l10n';
import { ReviewSession, ReviewSessionStore, reviewRevisionUri } from './reviewSession';
import { registerReviewComments } from './commentController';

const viewId = 'ideaGitGraph.reviewFiles';

export interface ReviewFilePresentation {
  label: string;
  description: string;
  viewed: boolean;
  icon: string;
}

export function reviewFilePresentation(path: string, status: string, viewed: boolean, commentCount: number): ReviewFilePresentation {
  const viewIcon = viewed ? 'check' : 'circle-outline';
  const changeIcon = status.startsWith('A') ? 'diff-added' : status.startsWith('D') ? 'diff-removed' : 'diff-modified';
  return {
    label: path,
    description: commentCount
      ? `$(${changeIcon}) ${status} · $(comment-discussion) ${commentCount}`
      : `$(${changeIcon}) ${status}`,
    viewed,
    icon: viewIcon
  };
}

export function reviewContextActive(sessionId: string | undefined) {
  return !!sessionId;
}

interface ReviewTreeItemData {
  sessionId: string;
  path: string;
  status: string;
}

export function registerReviewTreeView(context: vscode.ExtensionContext, sessions: ReviewSessionStore,
  comments: ReturnType<typeof registerReviewComments>) {
  const vscode = require('vscode') as typeof import('vscode');
  let active: ReviewSession | undefined;
  const changed = new vscode.EventEmitter<ReviewTreeItem | undefined>();
  const items = new WeakMap<vscode.TreeItem, ReviewTreeItemData>();

  class ReviewTreeItem extends vscode.TreeItem {
    constructor(data: ReviewTreeItemData, label: string, description: string, viewed: boolean, icon: string) {
      super(label, vscode.TreeItemCollapsibleState.None);
      this.id = data.sessionId + ':' + data.path;
      this.description = description;
      this.iconPath = new vscode.ThemeIcon(icon);
      this.contextValue = 'ideaGitGraphReviewFile';
      this.checkboxState = viewed ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
      this.command = { command: 'ideaGitGraph.review.openFile', title: t('Open review diff'), arguments: [data] };
      items.set(this, data);
    }
  }

  const provider: vscode.TreeDataProvider<ReviewTreeItem> = {
    onDidChangeTreeData: changed.event,
    getTreeItem: item => item,
    async getChildren(element) {
      const session = active;
      if (element || !session) return [];
      const rows = await Promise.all(session.data.files.map(async file => {
        const count = await comments.commentCount(session.data, file.path);
        const presentation = reviewFilePresentation(file.path, file.status, session.viewed.has(file.path), count);
        return new ReviewTreeItem({ sessionId: session.data.id, path: file.path, status: file.status },
          presentation.label, presentation.description, presentation.viewed, presentation.icon);
      }));
      return rows;
    }
  };

  const view = vscode.window.createTreeView<ReviewTreeItem>(viewId, { treeDataProvider: provider, canSelectMany: false });
  view.message = t('Start a local review from a branch or commit in Git Graph.');

  async function activate(session: ReviewSession | undefined) {
    active = session;
    await comments.activate(session);
    await vscode.commands.executeCommand('setContext', 'ideaGitGraph.reviewActive', reviewContextActive(session?.data.id));
    await vscode.commands.executeCommand('setContext', 'ideaGitGraph.reviewHasCommitRange', !!session?.commitRange);
    view.description = session?.commitRange
      ? `${session.commitRange[0].slice(0, 8)} … ${session.commitRange[1].slice(0, 8)}`
      : undefined;
    view.message = session ? (session.data.files.length ? undefined : t('No files differ in this review.')) :
      t('Start a local review from a branch or commit in Git Graph.');
    changed.fire(undefined);
    if (session?.data.files.length) await view.reveal(new ReviewTreeItem(
      { sessionId: session.data.id, path: session.data.files[0].path, status: session.data.files[0].status },
      session.data.files[0].path, '', session.viewed.has(session.data.files[0].path),
      session.viewed.has(session.data.files[0].path) ? 'check' : 'circle-outline'), { select: false, focus: false });
  }

  view.onDidChangeCheckboxState(event => {
    void (async () => {
      if (!active) return;
      for (const [item, checkboxState] of event.items) {
        const data = items.get(item);
        if (data?.sessionId === active.data.id)
          await active.markViewed(data.path, checkboxState === vscode.TreeItemCheckboxState.Checked);
      }
      changed.fire(undefined);
    })().catch(error => vscode.window.showErrorMessage(t('Could not update viewed state: {0}', String(error))));
  });

  async function repositoryFor(repoPath?: string): Promise<GitRepository | undefined> {
    const repos = (await getGitRepositories()).filter(repo => repo.rootUri.scheme === 'file');
    if (repoPath) return repos.find(repo => repo.rootUri.fsPath === repoPath);
    if (repos.length === 1) return repos[0];
    return (await vscode.window.showQuickPick(repos.map(repo => ({
      label: vscode.workspace.asRelativePath(repo.rootUri), description: repo.rootUri.fsPath, repo
    })), { placeHolder: t('Choose a repository') }))?.repo;
  }

  function refLabel(ref: Ref) {
    return ref.name.replace(/^refs\/(?:heads|remotes)\//, '')
      .replace(/^refs\/pull\/(\d+)\/head$/, 'Pull Request #$1')
      .replace(/^refs\/merge-requests\/(\d+)\/head$/, 'Merge Request !$1');
  }

  async function chooseRef(refs: Ref[], placeholder: string, exclude?: string) {
    const options = refs.filter(ref => ref.name !== exclude && isHash(ref.hash)).map(ref => ({
      label: refLabel(ref), description: ref.name, ref
    }));
    return (await vscode.window.showQuickPick(options, { placeHolder: placeholder }))?.ref;
  }

  async function startReview(input?: unknown) {
    if (!vscode.workspace.isTrusted) return;
    const data = isRecord(input) ? input : {};
    const repository = await repositoryFor(typeof data.repoPath === 'string' ? data.repoPath : undefined);
    if (!repository) return;
    const git = new GitService(repository.rootUri.fsPath);
    const allRefs = [...await git.refs(), ...await git.reviewRefs()];
    const refs = allRefs.filter(ref => /^refs\/(heads|remotes)\//.test(ref.name));
    let headRef: string;
    if (data.webviewSection === 'commit' && isHash(data.hash ?? data.target)) {
      headRef = String(data.hash ?? data.target);
    } else if (typeof data.target === 'string' && ['local', 'remote'].includes(String(data.kind))) {
      const name = sidebarRef(data.kind as 'local' | 'remote', data.target);
      if (!refs.some(ref => ref.name === name)) throw new Error(t('Branch no longer exists.'));
      headRef = name;
    } else {
      const reviewRefs = allRefs.filter(ref => /^refs\/(heads|remotes)\//.test(ref.name) ||
        /^refs\/(?:pull\/\d+\/head|merge-requests\/\d+\/head)$/.test(ref.name));
      const selected = await chooseRef(reviewRefs, t('Choose the branch or PR ref to review'));
      if (!selected) return;
      headRef = selected.name;
    }
    const base = await chooseRef(refs, t('Choose the base branch'), headRef);
    if (!base) return;
    const session = await ReviewSession.open(git, base.name, headRef, sessions);
    await activate(session);
    await vscode.commands.executeCommand('workbench.view.scm');
  }

  async function openWorktree(input?: unknown) {
    if (!vscode.workspace.isTrusted) return;
    const data = isRecord(input) ? input : {};
    const repository = await repositoryFor(typeof data.repoPath === 'string' ? data.repoPath : undefined);
    if (!repository) return;
    const git = new GitService(repository.rootUri.fsPath);
    let target: string | undefined;
    if (data.webviewSection === 'commit' && isHash(data.hash ?? data.target)) target = String(data.hash ?? data.target);
    else if (typeof data.target === 'string' && ['local', 'remote'].includes(String(data.kind))) {
      const name = sidebarRef(data.kind as 'local' | 'remote', data.target);
      const ref = (await git.refs()).find(item => item.name === name);
      if (ref) target = ref.hash;
    }
    if (!target) {
      const refs = [...await git.refs(), ...await git.reviewRefs()].filter(ref =>
        /^refs\/(heads|remotes)\//.test(ref.name) ||
        /^refs\/(?:pull\/\d+\/head|merge-requests\/\d+\/head)$/.test(ref.name));
      target = (await chooseRef(refs, t('Choose the PR ref or branch to open in a worktree')))?.hash;
    }
    if (!target || !isHash(target)) {
      void vscode.window.showWarningMessage(t('Select a branch or commit in Git Graph first.'));
      return;
    }
    const suggested = join(dirname(repository.rootUri.fsPath), basename(repository.rootUri.fsPath) + '-review-' + target.slice(0, 7));
    const folder = await vscode.window.showInputBox({
      prompt: t('Absolute path for the detached review worktree'),
      value: suggested,
      validateInput: value => isAbsolute(value) ? undefined : t('Enter an absolute path')
    });
    if (!folder) return;
    await git.addDetachedWorktree(folder, target);
    await vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(folder), { forceNewWindow: true });
  }

  async function setCommitRange() {
    const session = active;
    if (!session) return;
    const git = new GitService(session.data.repository);
    const commits = await git.log({ revision: session.data.head, exclude: session.data.mergeBase, limit: 500 });
    const choices = [
      { label: t('Entire review'), description: t('Clear commit-range filter'), hash: '' },
      { label: t('Review base'), description: session.data.mergeBase.slice(0, 12), hash: session.data.mergeBase },
      ...commits.map(commit => ({
        label: commit.subject || commit.hash.slice(0, 12),
        description: `${commit.hash.slice(0, 12)} · ${commit.date}`,
        hash: commit.hash
      }))
    ];
    const selected = await vscode.window.showQuickPick(choices, {
      canPickMany: true,
      placeHolder: t('Choose the start and end commits for the review range')
    });
    if (!selected || active !== session) return;
    if (selected.length === 1 && !selected[0].hash) {
      await session.setCommitRange(git);
    } else if (selected.length === 2 && selected.every(item => !!item.hash)) {
      let [from, to] = selected.map(item => item.hash);
      if (await git.mergeBase(from, to) !== from) [from, to] = [to, from];
      await session.setCommitRange(git, [from, to]);
    } else {
      void vscode.window.showWarningMessage(t('Select exactly two commits, or choose Entire review.'));
      return;
    }
    view.description = session.commitRange
      ? `${session.commitRange[0].slice(0, 8)} … ${session.commitRange[1].slice(0, 8)}`
      : undefined;
    changed.fire(undefined);
  }

  context.subscriptions.push(view, changed,
    vscode.commands.registerCommand('ideaGitGraph.review.branch', (input?: unknown) =>
      startReview(input).catch(error => vscode.window.showErrorMessage(t('Could not start review: {0}', String(error))))),
    vscode.commands.registerCommand('ideaGitGraph.review.openWorktree', (input?: unknown) =>
      openWorktree(input).catch(error => vscode.window.showErrorMessage(t('Could not open review worktree: {0}', String(error))))),
    vscode.commands.registerCommand('ideaGitGraph.review.openFile', async (input?: unknown) => {
      if (!active || !isRecord(input) || input.sessionId !== active.data.id || typeof input.path !== 'string') return;
      const file = active.data.files.find(item => item.path === input.path);
      if (!file) return;
      const oldPath = file.originalPath ?? file.path;
      const left = reviewRevisionUri(vscode.Uri, active.data, 'base', oldPath, file.status.startsWith('A') ? '' : undefined);
      const right = reviewRevisionUri(vscode.Uri, active.data, 'head', file.path, file.status.startsWith('D') ? '' : undefined);
      const title = `${file.path} (${active.data.baseRef} ↔ ${active.data.headRef})`;
      await vscode.commands.executeCommand('vscode.diff', left, right, title);
      await active.markViewed(file.path);
      changed.fire(undefined);
    }),
    vscode.commands.registerCommand('ideaGitGraph.review.close', () => activate(undefined)),
    vscode.commands.registerCommand('ideaGitGraph.review.setCommitRange', () =>
      setCommitRange().catch(error => vscode.window.showErrorMessage(t('Could not filter review commits: {0}', String(error))))),
    vscode.commands.registerCommand('ideaGitGraph.review.toggleViewed', async (input?: unknown) => {
      if (!active || !isRecord(input) || input.sessionId !== active.data.id || typeof input.path !== 'string') return;
      await active.markViewed(input.path, !active.viewed.has(input.path));
      changed.fire(undefined);
    })
  );
  return { activate, get active() { return active; } };
}
