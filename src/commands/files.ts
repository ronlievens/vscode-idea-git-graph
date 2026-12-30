import { isHash, isRecord, isRepositoryPath } from '../validation';
import * as vscode from 'vscode';
import { CommitDetailsCache } from '../commitDetailsCache';
import { getGitRepository, GitRepository } from '../gitApi';
import { createFileActions, FileAction } from '../fileActions';
import { t } from '../l10n';
import { revisionUri } from '../revisionUri';
import type { PanelCommands } from './graph';

interface FileCommands extends PanelCommands {
  details: CommitDetailsCache;
  readonly signal: AbortSignal;
  updateIndicator(repo: GitRepository): void;
  load(): Promise<unknown>;
}

export function registerFileCommands(graph: FileCommands) {
  const { panelDisposables, selectedRepository, refresh, handleMessage, reportFileError,
    details, updateIndicator, load } = graph;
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
      if (!graph.service || !vscode.workspace.isTrusted || !isFileContext(data)) return;
      try {
        await createFileActions(graph.service, refresh, details).run({ type, hash: data.hash, paths: [data.path], ...(data.compare ? { compare: data.compare } : {}) }, graph.signal);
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
    const detail = details.current(data.hash, data.compare) ?? await details.load(data.hash, data.compare, graph.signal);
    if (!detail.diff.files.some(file => file.path === data.path)) throw new Error(t('File is not part of this comparison'));
    return detail.hash;
  }
  const openRevision = vscode.commands.registerCommand('ideaGitGraph.context.openRevision', async (data: unknown) => {
    if (!graph.service || !vscode.workspace.isTrusted || !isFileContext(data)) return;
    const git = graph.service;
    try {
      const hash = await checkedRevision(data);
      const uri = revisionUri(vscode.Uri, git.repository, hash, data.path);
      await vscode.window.showTextDocument(uri);
    } catch (error) { reportFileError(error); }
  });
  const revertFile = vscode.commands.registerCommand('ideaGitGraph.context.revertFile', async (data: unknown) => {
    if (!graph.service || !vscode.workspace.isTrusted || !isFileContext(data)) return;
    const git = graph.service;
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
