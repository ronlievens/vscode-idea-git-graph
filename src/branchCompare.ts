import { revisionUri } from './revisionUri';
import type * as vscode from 'vscode';
import { isHash } from './validation';
import { GitService, Commit, FileChange, Ref } from './gitService';
import { getGitRepositories } from './gitApi';
import { t } from './l10n';

const limit = 500;

export interface BranchComparison {
  left: Commit[];
  right: Commit[];
  leftTruncated: boolean;
  rightTruncated: boolean;
  files: FileChange[];
}

/** Compare immutable branch tips; commits are reachable exclusively from each side. */
export async function compareBranches(git: GitService, left: Ref, right: Ref): Promise<BranchComparison> {
  if (![left, right].every(ref => /^refs\/(heads|remotes)\//.test(ref.name) && isHash(ref.hash))) throw new Error(t('Invalid branch'));
  const commits = (revision: string, exclude: string) => git.log({ revision, exclude, limit: limit + 1 });
  const [leftCommits, rightCommits, diff] = await Promise.all([commits(left.hash, right.hash), commits(right.hash, left.hash), git.diff(right.hash, left.hash, { patch: false })]);
  return { left: leftCommits.slice(0, limit), right: rightCommits.slice(0, limit), leftTruncated: leftCommits.length > limit, rightTruncated: rightCommits.length > limit, files: diff.files };
}

export function registerBranchCompare(context: vscode.ExtensionContext): void {
  const vscode = require('vscode') as typeof import('vscode');
  context.subscriptions.push(vscode.commands.registerCommand('ideaGitGraph.compareBranches', async () => {
    if (!vscode.workspace.isTrusted) { void vscode.window.showWarningMessage(t('IDEA Git requires a trusted workspace.')); return; }
    try {
      const repositories = (await getGitRepositories()).filter(repository => repository.rootUri.scheme === 'file');
      if (!repositories.length) { void vscode.window.showWarningMessage(t('Open a local repository with the built-in Git extension enabled.')); return; }
      const repository = repositories.length === 1 ? repositories[0] : (await vscode.window.showQuickPick(repositories.map(repository => ({ label: vscode.workspace.asRelativePath(repository.rootUri), description: repository.rootUri.fsPath, repository })), { placeHolder: t('Choose a repository') }))?.repository;
      if (!repository) return;
      const git = new GitService(repository.rootUri.fsPath);
      const branches = (await git.refs()).filter(ref => /^refs\/(heads|remotes)\//.test(ref.name));
      if (!branches.length) { void vscode.window.showInformationMessage(t('No branches available.')); return; }
      const pick = (placeholder: string) => vscode.window.showQuickPick(branches.map(ref => ({ label: ref.name.replace(/^refs\/(heads|remotes)\//, ''), description: ref.name.startsWith('refs/heads/') ? t('Local') : t('Remote'), ref })), { placeHolder: placeholder });
      const left = (await pick(t('Choose the left branch')))?.ref;
      if (!left) return;
      const right = (await pick(t('Choose the right branch')))?.ref;
      if (!right) return;
      const result = await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: t('Comparing branches') }, () => compareBranches(git, left, right));
      const short = (ref: Ref) => ref.name.replace(/^refs\/(heads|remotes)\//, '');
      const choices = [
        { label: t('Files: {0} → {1}', short(left), short(right)), description: String(result.files.length), section: 'files' },
        { label: t('Commits only in {0}', short(left)), description: `${result.left.length}${result.leftTruncated ? '+' : ''}`, section: 'left' },
        { label: t('Commits only in {0}', short(right)), description: `${result.right.length}${result.rightTruncated ? '+' : ''}`, section: 'right' },
      ];
      const choice = await vscode.window.showQuickPick(choices, { placeHolder: t('Branch comparison (commit lists limited to 500 per side)') });
      if (!choice) return;
      if (choice.section !== 'files') {
        const commits = choice.section === 'left' ? result.left : result.right;
        if (!commits.length) { void vscode.window.showInformationMessage(t('No unique commits.')); return; }
        await vscode.window.showQuickPick(commits.map(commit => ({ label: commit.subject || commit.hash.slice(0, 7), description: commit.hash.slice(0, 7), detail: `${commit.author} · ${commit.date}` })), { placeHolder: t('Unique commits (newest first)') });
        return;
      }
      if (!result.files.length) { void vscode.window.showInformationMessage(t('No file differences.')); return; }
      const file = (await vscode.window.showQuickPick(result.files.map(file => ({ label: file.path, description: file.status, detail: file.originalPath, file })), { placeHolder: t('Choose a file to compare') }))?.file;
      if (!file) return;
      const oldPath = file.originalPath || file.path;
      await vscode.commands.executeCommand('vscode.diff', revisionUri(vscode.Uri, git.repository, file.status.startsWith('A') ? '' : left.hash, oldPath), revisionUri(vscode.Uri, git.repository, file.status.startsWith('D') ? '' : right.hash, file.path), `${oldPath} (${short(left)} ↔ ${short(right)})`);
    } catch (error) {
      void vscode.window.showErrorMessage(t('Branch comparison failed: {0}', error instanceof Error ? error.message : String(error)));
    }
  }));
}