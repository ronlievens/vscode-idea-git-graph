import * as vscode from 'vscode';
import { basename, dirname, join } from 'node:path';
import { lstat } from 'node:fs/promises';
import { Entry, RevisionTree, safePath } from './revisionTree';
import { gitText } from './gitProcess';
import { revisionUri } from './revisionUri';
import { t } from './l10n';

const id = 'ideaGitGraph.revision';
const uri = (tree: RevisionTree, path: string, hash = tree.hash) =>
  revisionUri(vscode.Uri, tree.repo, hash, path);

async function compare({ tree, path, type }: Entry) {
  const local = (file: string) => vscode.Uri.file(join(tree.repo, safePath(file)));
  if (type === 'blob') {
    const stat = await lstat(local(path).fsPath).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    return vscode.commands.executeCommand('vscode.diff', uri(tree, path),
      stat ? local(path) : uri(tree, path, ''), path + ' (' + tree.hash.slice(0, 8) + ' ↔ Working Tree)');
  }
  const output = await gitText(tree.repo, ['diff', '--name-status', '--no-renames', '-z', tree.hash, '--', path]);
  const fields = output.split('\0');
  const resources = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const status = fields[i], file = fields[i + 1];
    resources.push([local(file), uri(tree, file, status === 'A' ? '' : tree.hash),
      status === 'D' ? uri(tree, file, '') : local(file)]);
  }
  if (!resources.length) return vscode.window.showInformationMessage(t('No differences found.'));
  return vscode.commands.executeCommand('vscode.changes', path + ' ↔ Working Tree', resources);
}

function search(tree: RevisionTree) {
  const picker = vscode.window.createQuickPick();
  picker.placeholder = t('Search revision paths (first 100 matches)');
  picker.matchOnDescription = true;
  let timer: NodeJS.Timeout | undefined;
  let request: AbortController | undefined;
  function cancel() {
    clearTimeout(timer);
    request?.abort();
    picker.busy = false;
  }
  picker.onDidChangeValue(value => {
    cancel();
    picker.items = [];
    if (!value.trim()) return;
    const controller = request = new AbortController();
    picker.busy = true;
    timer = setTimeout(async () => {
      try {
        const paths = await tree.search(value, controller.signal);
        if (!controller.signal.aborted) picker.items = paths.map(label => ({ label, alwaysShow: true }));
      } catch (error) {
        if (!controller.signal.aborted) void vscode.window.showErrorMessage(String(error));
      } finally { if (!controller.signal.aborted) picker.busy = false; }
    }, 250);
  });
  picker.onDidAccept(async () => {
    const path = picker.selectedItems[0]?.label;
    if (!path) return;
    picker.hide();
    try {
      const parent = dirname(path);
      const entry = (await tree.children(parent === '.' ? '' : parent)).find(item => item.path === path);
      if (entry?.type === 'blob') await vscode.window.showTextDocument(uri(tree, path));
      else void vscode.window.showInformationMessage(t('Submodule: {0}', path));
    } catch (error) { void vscode.window.showErrorMessage(String(error)); }
  });
  picker.onDidHide(() => { cancel(); picker.dispose(); });
  picker.show();
}

export function registerRevisionBrowser(context: vscode.ExtensionContext) {
  let current: RevisionTree | undefined;
  let view: vscode.TreeView<Entry> | undefined;
  const changes = new vscode.EventEmitter<void>();
  context.subscriptions.push(changes);
  const actions: Record<string, (entry: Entry, selection: Entry[]) => unknown> = {
    open: ({ tree, path }) => vscode.window.showTextDocument(uri(tree, path)),
    compare,
    async restore(entry, selection) {
      const paths = (selection?.includes(entry) ? selection : [entry])
        .filter(item => item.tree === entry.tree && item.type !== 'commit').map(item => item.path);
      const confirm = t('Restore');
      if (await vscode.window.showWarningMessage(t('Restore {0} selection(s) from {1}? Local changes to tracked files may be overwritten or removed.', paths.length, entry.tree.hash.slice(0, 8)),
        { modal: true, detail: paths.join('\n') }, confirm) === confirm) await entry.tree.restore(paths);
    },
    async export({ tree, path }) {
      const folders = await vscode.window.showOpenDialog({ canSelectFiles: false, canSelectFolders: true, canSelectMany: false });
      if (folders?.[0]?.scheme === 'file') {
        const target = await tree.exportDirectory(path, folders[0].fsPath);
        void vscode.window.showInformationMessage(t('Exported to {0}', target));
      }
    }
  };
  for (const [name, action] of Object.entries(actions)) {
    context.subscriptions.push(vscode.commands.registerCommand(id + '.' + name, (entry: Entry, selection: Entry[]) => {
      if (vscode.workspace.isTrusted && current && entry?.tree === current) return action(entry, selection);
    }));
  }
  context.subscriptions.push(vscode.commands.registerCommand(id + '.search', () => {
    if (current && vscode.workspace.isTrusted) search(current);
  }));
  return async (repo: string, hash: string) => {
    if (!vscode.workspace.isTrusted) return;
    current = new RevisionTree(repo, hash);
    if (!view) {
      view = vscode.window.createTreeView<Entry>(id, { canSelectMany: true, treeDataProvider: {
        onDidChangeTreeData: changes.event,
        getChildren: entry => entry ? entry.tree.children(entry.path) : current!.children(),
        getTreeItem(entry) {
          const folder = entry.type === 'tree', module = entry.type === 'commit';
          const item = new vscode.TreeItem(basename(entry.path), folder ?
            vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None);
          item.contextValue = entry.type;
          const link = entry.mode === '120000';
          item.iconPath = new vscode.ThemeIcon(folder ? 'folder' : module ? 'repo-submodule' : link ? 'file-symlink-file' : 'file');
          item.description = [entry.mode, module ? 'submodule' : link ? 'symlink' : entry.mode === '100755' ? 'executable' : '',
            entry.size === undefined ? '' : entry.size + ' B'].filter(Boolean).join(' · ');
          if (entry.type === 'blob') item.command = { command: id + '.open', title: t('Open File at Revision'), arguments: [entry] };
          return item;
        }
      } });
      context.subscriptions.push(view);
    } else changes.fire();
    view.description = basename(repo) + ' @ ' + hash.slice(0, 8);
    await vscode.commands.executeCommand('setContext', id + '.active', true);
    await vscode.commands.executeCommand(id + '.focus');
  };
}
