import { mergeDialog } from './commandPreview';
import { createConflictPreview } from './refActions';
import { isHash } from './validation';
import { revisionUri } from './revisionUri';
import * as vscode from 'vscode';
import { gitText } from './gitProcess';
import { isAbsolute, relative, sep } from 'node:path';
import { lstat, stat } from 'node:fs/promises';
import { errorMessage, GitRepository } from './gitApi';
import { rebaseBranch } from './updateProject';
import { GitService } from './gitService';
import { checkoutRef } from './refCheckout';
import { createRefActions } from './refActions';
import { runCommitActionWorkflow } from './commitActions';
import { openFileHistory } from './fileHistory';
import { t } from './l10n';

type Repository = GitRepository & { add(paths: string[]): Promise<void> };
type GitExtension = { enabled: boolean; getAPI(version: 1): { repositories: readonly Repository[]; getRepository(uri: vscode.Uri): Repository | null } };

export function registerExplorerActions(context: vscode.ExtensionContext, updateIndicator: (repo: GitRepository) => void = () => {}, annotate?: (uri: vscode.Uri) => Promise<void>): void {
  const commands = ['commit', 'blame', 'diff', 'compareRevision', 'compareRef', 'compareFolderRef', 'compareFolderRevision', 'history', 'selectionHistory', 'currentRevision', 'rollback', 'merge', 'rebase', 'branches', 'newBranch', 'newTag', 'reset', 'stash', 'unstash', 'remotes'] as const;
  type Action = typeof commands[number];
  const mutations: readonly Action[] = ['commit', 'rollback', 'merge', 'rebase', 'branches', 'newBranch', 'newTag', 'reset', 'stash', 'unstash', 'remotes'];
  const fileActions: readonly Action[] = ['commit', 'blame', 'diff', 'compareRevision', 'compareRef', 'history', 'selectionHistory', 'currentRevision', 'rollback'];
  let comparison: AbortController | undefined;
  context.subscriptions.push({ dispose: () => comparison?.abort() });
  const confirm = async (message: string) => {
    const yes = t('Continue');
    return await vscode.window.showWarningMessage(message, { modal: true }, yes) === yes;
  };
  for (const action of commands) {
    context.subscriptions.push(vscode.commands.registerCommand(`ideaGitGraph.explorer.${action}`, async (uri?: vscode.Uri | { uri?: string }, selection?: unknown[]) => {
      try {
        if ((mutations.includes(action) || action.startsWith('compareFolder')) && !vscode.workspace.isTrusted) throw new Error(t('This action requires a trusted workspace.'));
        const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
        if (!extension) throw new Error(t('VS Code Git extension is unavailable.'));
        const git = extension.isActive ? extension.exports : await extension.activate();
        if (!git?.enabled) throw new Error(t('VS Code Git extension is disabled.'));
        const api = git.getAPI(1);
        if (selection && selection.length > 1) throw new Error(t('Select exactly one item.'));
        const editor = vscode.window.activeTextEditor;
        const target = action === 'selectionHistory' ? editor?.document.uri : uri ?? selection?.[0] ?? (action === 'compareRef' ? editor?.document.uri : undefined);
        const selected: vscode.Uri | undefined = target && typeof target === 'object' && 'scheme' in target && 'fsPath' in target
          ? target as vscode.Uri
          : target && typeof target === 'object' && 'uri' in target && typeof target.uri === 'string' ? vscode.Uri.parse(target.uri) : undefined;
        if (target && !selected) throw new Error(t('Select a local file or folder.'));
        if (selected && selected.scheme !== 'file') throw new Error(t('Select a local file or folder.'));
        let repo = selected ? api.getRepository(selected) : undefined;
        if (selected && !repo) throw new Error(t('No Git repository for the selected item.'));
        if (!repo && !selected) {
          if (api.repositories.length === 1) repo = api.repositories[0];
          else if (api.repositories.length > 1) {
            const choice = await vscode.window.showQuickPick(api.repositories.map(repository => ({ label: repository.rootUri.fsPath, repository })), { placeHolder: t('Select a repository') });
            if (!choice) return;
            repo = choice.repository;
          }
        }
        if (!repo) throw new Error(t('No Git repository available.'));
        const repository = repo;
        const root = repository.rootUri.fsPath;
        const path = selected ? relative(root, selected.fsPath) : '';
        if (selected && (isAbsolute(path) || path === '..' || path.startsWith(`..${sep}`))) throw new Error(t('Selected path is outside the repository.'));
        if (action === 'history' && selected && !path) throw new Error(t('Select a file, not a folder.'));
        if (fileActions.includes(action) && (!selected || !path)) throw new Error(t('Select a file or folder within the repository.'));
        const service = new GitService(root);
        const run = (args: string[], input?: string) => gitText(root, args, { input });
        const refresh = () => { updateIndicator(repository); return repository.status(); };
        const mutate = async (operation: () => Promise<unknown>) => { try { await operation(); } finally { await refresh(); } };
        const pickRef = async (signal?: AbortSignal) => {
          const refs = await service.refs(signal);
          if (signal?.aborted) return;
          const items = refs.filter(ref => !ref.nonCommitType).map(ref => ({
            label: ref.name, description: ref.hash.slice(0, 7), value: ref.name
          }));
          items.push({ label: t('Enter Revision...'), description: 'HEAD~1', value: '' });
          if (action === 'merge' || action === 'rebase') {
            const picker = vscode.window.createQuickPick<typeof items[number]>();
            const preview = createConflictPreview();
            picker.items = items;
            picker.matchOnDescription = true;
            picker.placeholder = action === 'merge' ? t('Merge into HEAD') : t('Rebase HEAD onto...');
            try {
              const selected = await new Promise<string | undefined>(resolve => {
                picker.onDidChangeActive(async ([item]) => {
                  picker.title = undefined;
                  preview.cancel();
                  if (!item?.value) return;
                  const warning = await preview.inspect(service, item.value);
                  if (warning) picker.title = '$(warning) ' + warning.replace(/\n/g, ' · ').replace(/\$\(/g, '\\$(');
                });
                picker.onDidAccept(() => resolve(picker.activeItems[0]?.value));
                picker.onDidHide(() => resolve(undefined));
                picker.show();
              });
              if (selected !== '') return selected;
            } finally {
              preview.cancel();
              picker.dispose();
            }
            return inputRevision();
          }
          const choice = await vscode.window.showQuickPick(items, {
            placeHolder: t('Compare with Branch, Tag or Revision...'), matchOnDescription: true
          });
          return choice?.value === '' ? inputRevision() : choice?.value;
        };
        const inputRevision = () => vscode.window.showInputBox({ prompt: t('Revision'), value: 'HEAD' });
        switch (action) {
          case 'commit': {
            const message = await vscode.window.showInputBox({ prompt: t('Commit message'), validateInput: value => value.trim() ? undefined : t('Enter a commit message') });
            if (message === undefined) break;
            if (!message.trim() || message.includes('\0')) throw new Error(t('Invalid commit message'));
            await mutate(() => run(['commit', '--only', '-F', '-', '--', path], message));
            break;
          }
          case 'rollback': {
            const checkDirty = () => {
              if (vscode.workspace.textDocuments.some(doc => doc.isDirty && doc.uri.scheme === 'file' && (doc.uri.fsPath === selected!.fsPath || doc.uri.fsPath.startsWith(selected!.fsPath + sep)))) throw new Error(t('Save or close unsaved files before restoring.'));
            };
            checkDirty();
            if (await confirm(t('Discard working tree changes for {0}? Staged changes are preserved.', path))) { checkDirty(); await mutate(() => run(['restore', '--worktree', '--', path])); }
            break;
          }
          case 'compareFolderRef': case 'compareFolderRevision': {
            if (!selected || !(await lstat(selected.fsPath)).isDirectory()) throw new Error(t('Select a local directory.'));
            comparison?.abort();
            const request = comparison = new AbortController();
            const { signal } = request;
            try {
              const revision = action === 'compareFolderRef' ? await pickRef(signal) : await inputRevision();
              if (revision === undefined || signal.aborted) return;
              const folder = path.split(sep).join('/');
              const { hash, files } = await service.folderDiff(revision, folder, signal);
              if (signal.aborted) return;
              if (!files.length) {
                void vscode.window.showInformationMessage(t('No changes in the selected folder.'));
                return;
              }
              const title = t('{0} ({1} ↔ Local)', folder || root, hash.slice(0, 7));
              const resources = files.map(file => {
                const local = vscode.Uri.joinPath(repository.rootUri, file.path);
                const before = revisionUri(vscode.Uri, root, file.status.startsWith('A') ? '' : hash, file.originalPath || file.path);
                const after = file.status.startsWith('D') ? revisionUri(vscode.Uri, root, '', file.path) : local;
                return [local, before, after];
              });
              try { await vscode.commands.executeCommand('vscode.changes', title, resources); }
              catch (error) {
                if ((await vscode.commands.getCommands(true)).includes('vscode.changes')) throw error;
                const file = await vscode.window.showQuickPick(files.map((item, index) =>
                  ({ label: item.path, description: item.status, index })), { title });
                if (file && !signal.aborted) {
                  const [, before, after] = resources[file.index];
                  await vscode.commands.executeCommand('vscode.diff', before, after, file.label);
                }
              }
            } catch (error) { if (!signal.aborted) throw error; }
            finally { if (comparison === request) comparison = undefined; }
            break;
          }
          case 'diff': case 'compareRevision': case 'compareRef': case 'currentRevision': {
            comparison?.abort();
            const request = comparison = new AbortController();
            const { signal } = request;
            try {
              const revision = action === 'compareRevision' ? await inputRevision() : action === 'compareRef' ? await pickRef(signal) : 'HEAD';
              if (revision === undefined || signal.aborted) break;
              const head = revision === 'HEAD' && repository.state?.HEAD?.commit;
              const hash = isHash(head) ? head : await service.revision(revision, signal);
              if (signal.aborted) break;
              const snapshot = revisionUri(vscode.Uri, root, hash, path.split(sep).join('/'));
              if (action === 'currentRevision') await vscode.window.showTextDocument(snapshot);
              else await vscode.commands.executeCommand('vscode.diff', snapshot, selected, `${path} (${hash.slice(0, 7)} ↔ ${t('Local')})`);
            } catch (error) { if (!signal.aborted) throw error; }
            finally { if (comparison === request) comparison = undefined; }
            break;
          }
          case 'selectionHistory': {
            if (!editor || editor.selection.isEmpty) throw new Error(t('Select lines in the active file.'));
            const { start, end } = editor.selection;
            openFileHistory(service, path.split(sep).join('/'), undefined, [start.line + 1, end.line + Number(end.character > 0)]);
            break;
          }
          case 'history': {
            const info = await stat(selected!.fsPath).catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return undefined;
              throw error;
            });
            if (info?.isDirectory()) throw new Error(t('Select a file, not a folder.'));
            openFileHistory(service, path.split(sep).join('/'));
            break;
          }
          case 'blame': {
            if (annotate && vscode.workspace.isTrusted) { await annotate(selected!); break; }
            const output = await run(['blame', '--', path]);
            const document = await vscode.workspace.openTextDocument({ content: output, language: 'plaintext' });
            await vscode.window.showTextDocument(document);
            break;
          }
          case 'stash': case 'unstash': case 'remotes': case 'newTag':
            await createRefActions(service, refresh).run(action === 'unstash' ? 'stashApply' : action === 'remotes' ? 'remoteManage' : action === 'newTag' ? 'createTag' : 'stash', action === 'newTag' ? 'HEAD' : undefined); break;
          case 'reset': {
            const revision = await inputRevision();
            if (revision !== undefined) await mutate(() => runCommitActionWorkflow(root, 'reset', revision, undefined, refresh));
            break;
          }
          case 'newBranch': {
            const name = await vscode.window.showInputBox({ prompt: t('New branch name') });
            if (name !== undefined) await mutate(() => service.action('createBranch', 'HEAD', name));
            break;
          }
          case 'merge': case 'rebase': case 'branches': {
            const ref = await pickRef();
            if (!ref) break;
            if (action === 'merge') {
              const target = await service.integrationTarget(ref);
              const flag = await mergeDialog(target);
              if (flag !== undefined) await mutate(() => service.action('merge', target, flag));
              break;
            }
            if (!await confirm(t('{0} {1}? This can change the working tree.', action, ref))) break;
            if (action === 'rebase') await mutate(() => rebaseBranch(vscode, service, repository.rootUri, ref));
            else if (action === 'branches') await mutate(() => checkoutRef(vscode.window, service, ref));
            break;
          }
        }
      } catch (error) {
        await vscode.window.showErrorMessage(t('Git action failed: {0}', errorMessage(error)));
      }
    }));
  }
}