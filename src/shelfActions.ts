import * as vscode from 'vscode';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Changelists } from './changelists';
import { ChangeRow } from './changesPlus';
import { GitService } from './gitService';
import { detectOperation, gitDirectory } from './gitOperation';
import { t } from './l10n';
import { openMergePanel } from './mergePanel';
import { isShelfConflict, Shelf, ShelfEntry } from './shelf';
import { isRepositoryPath } from './validation';

export const listActions = ['newList', 'editList', 'activateList', 'moveList', 'deleteList', 'commitList', 'shelve', 'silentShelve', 'ignoreFile',
  'unshelve', 'exportShelf', 'deleteShelf', 'renameShelf', 'previewShelf'] as const;

export interface LocalState {
  lists: Changelists;
  shelf: Shelf;
  entries: ShelfEntry[];
  signal: AbortSignal;
}

export async function listAction(action: string, lists: Changelists, rows: ChangeRow[], data: Record<string, unknown>) {
  const id = typeof data.listId === 'string' ? data.listId : '';
  if (action === 'moveList') {
    const paths = data.paths;
    const valid = new Set(rows.map(row => row.path));
    if (!Array.isArray(paths) || !paths.length || !paths.every(path => valid.has(path))) return;
    const target = id || (await vscode.window.showQuickPick(lists.lists.map(list => ({ label: list.name, id: list.id })),
      { placeHolder: t('Move to Another Changelist...') }))?.id;
    if (target) await lists.move(paths, target);
    return;
  }
  if (action === 'activateList') return lists.activate(id);
  if (action === 'deleteList') {
    const confirm = t('Delete Changelist');
    if (await vscode.window.showWarningMessage(t('Delete {0} and move its files to the default changelist?', lists.get(id).name),
      { modal: true }, confirm) === confirm) await lists.delete(id);
    return;
  }
  const current = action === 'editList' ? lists.get(id) : undefined;
  const name = await vscode.window.showInputBox({ prompt: t('Changelist name'), value: current?.name,
    validateInput: value => !value.trim() || lists.lists.some(list => list !== current && list.name === value.trim())
      ? t('Enter a unique changelist name.') : undefined });
  if (!name) return;
  const message = await vscode.window.showInputBox({ prompt: t('Default commit message (optional)'), value: current?.message });
  if (message === undefined) return;
  const list = await lists.edit(name, message, current?.id);
  if (!current) {
    await lists.activate(list.id);
    if (Array.isArray(data.paths) && data.paths.length && data.paths.every(path => rows.some(row => row.path === path)))
      await lists.move(data.paths, list.id);
  }
}

export async function chooseShelf(rows: ChangeRow[], lists: Changelists, data: Record<string, unknown>, draft: string) {
  let listId = typeof data.listId === 'string' ? data.listId : '';
  const paths = data.paths;
  let selected = rows;
  if (Array.isArray(paths)) {
    const wanted = new Set(paths);
    selected = rows.filter(row => wanted.has(row.path));
    if (new Set(selected.map(row => row.path)).size !== wanted.size) throw new Error(t('Select changed files.'));
  } else if (!listId) {
    const choice = await vscode.window.showQuickPick([
      { label: t('All changes'), id: '' },
      { label: t('Choose files...'), id: 'pick' },
      ...lists.lists.map(item => ({ label: item.name, id: item.id }))
    ], { placeHolder: t('Shelve Changes...') });
    if (!choice) return;
    if (choice.id === 'pick') {
      const picked = await vscode.window.showQuickPick([...new Set(rows.map(row => row.path))], { canPickMany: true, placeHolder: t('Choose files...') });
      if (!picked?.length) return;
      const wanted = new Set(picked);
      selected = rows.filter(row => wanted.has(row.path));
    } else listId = choice.id;
  }
  if (listId) selected = selected.filter(row => lists.includes(row.path, listId));
  if (!selected.length) throw new Error(t('Select changed files.'));
  const name = await vscode.window.showInputBox({
    prompt: t('Shelf name'), value: draft.trim() || lists.get(listId || lists.active).name,
    validateInput: value => value.trim() ? undefined : t('Enter a shelf name.')
  });
  if (name?.trim()) return { name, rows: selected, listId };
}

const previews = new Map<string, Buffer>();
let registered = false;

function previewUri(context: vscode.ExtensionContext, path: string, bytes: Buffer) {
  const scheme = 'idea-git-shelf';
  if (!registered) {
    const events = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
    const content = (uri: vscode.Uri) => {
      const buffer = previews.get(uri.path);
      if (!buffer) throw vscode.FileSystemError.FileNotFound(uri);
      return buffer;
    };
    const readonly = () => { throw vscode.FileSystemError.NoPermissions(); };
    context.subscriptions.push(events, vscode.workspace.registerFileSystemProvider(scheme, {
      onDidChangeFile: events.event, watch: () => new vscode.Disposable(() => {}),
      stat: uri => ({ type: vscode.FileType.File, size: content(uri).length, ctime: 0, mtime: 0 }),
      readFile: content, readDirectory: () => [], createDirectory: readonly, writeFile: readonly, delete: readonly, rename: readonly
    }, { isReadonly: true, isCaseSensitive: true }), { dispose() { registered = false; previews.clear(); } });
    registered = true;
  }
  const uri = vscode.Uri.from({ scheme, path: '/' + randomUUID() + '/' + path });
  previews.set(uri.path, bytes);
  while (previews.size > 24) previews.delete(previews.keys().next().value!);
  return uri;
}

export async function shelfAction(context: vscode.ExtensionContext, git: GitService, state: LocalState,
  action: string, data: Record<string, unknown>, check: (paths: string[]) => Promise<void>, refresh: () => Promise<void>) {
  const { shelf, signal } = state;
  if (Array.isArray(data.shelfIds)) {
    const ids = new Set(data.shelfIds);
    const entries = state.entries.filter(item => ids.has(item.id));
    if (!entries.length || entries.length !== ids.size) return;
    if (action === 'deleteShelf') {
      const confirm = t('Delete');
      if (await vscode.window.showWarningMessage(t('Permanently delete {0} selected shelves?', entries.length),
        { modal: true, detail: entries.map(item => item.name).join('\n') }, confirm) !== confirm) return;
      for (const item of entries) {
        signal.throwIfAborted();
        await shelf.remove(item.id);
      }
    } else if (action === 'exportShelf') {
      const [folder] = await vscode.window.showOpenDialog({ canSelectFolders: true, canSelectFiles: false,
        canSelectMany: false, title: t('Export Selected Shelves') }) ?? [];
      if (!folder || folder.scheme !== 'file') return;
      for (const item of entries) {
        signal.throwIfAborted();
        const name = item.name.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 80);
        await writeFile(join(folder.fsPath, name + '-' + randomUUID() + '.patch'), await shelf.exportPatch(item), { flag: 'wx' });
      }
    }
    return;
  }
  const entry = state.entries.find(item => item.id === data.shelfId);
  if (!entry) return;
  const file = entry.files.find(item => item.path === data.path);
  if (data.path !== undefined && !file) return;
  let paths = file ? [file.path] : undefined;
  if (action === 'unshelve' && data.paths !== undefined) {
    if (!Array.isArray(data.paths) || !data.paths.length || !data.paths.every(path => entry.files.some(f => f.path === path))) return;
    paths = data.paths;
  }
  if (action === 'previewShelf' && file) {
    const { before, after } = await shelf.preview(entry, file, signal);
    await vscode.commands.executeCommand('vscode.diff', previewUri(context, file.oldPath ?? file.path, before),
      previewUri(context, file.path, after), t('{0} (Before ↔ Shelved)', file.path));
  } else if (action === 'exportShelf') {
    const uri = await vscode.window.showSaveDialog({ title: t('Create Patch from Shelf...'), filters: { [t('Patch')]: ['patch'] } });
    if (!uri) return;
    await vscode.workspace.fs.writeFile(uri, await shelf.exportPatch(entry, paths));
  } else if (action === 'renameShelf') {
    const name = await vscode.window.showInputBox({ prompt: t('Shelf name'), value: entry.name,
      validateInput: value => value.trim() ? undefined : t('Enter a shelf name.') });
    if (name) await shelf.rename(entry.id, name);
  } else if (action === 'deleteShelf') {
    const confirm = t('Delete');
    if (await vscode.window.showWarningMessage(t('Permanently delete {0} from the shelf?', file?.path ?? entry.name),
      { modal: true }, confirm) === confirm) await shelf.remove(entry.id, paths);
  } else if (action === 'unshelve') {
    const path = paths?.length === 1 ? paths[0] : undefined;
    const hunks = path ? await shelf.hunkChoices(entry, path) : [];
    const choice = await vscode.window.showQuickPick([
      ...(hunks.length > 1 ? [{ label: t('Restore selected hunks and remove them from Shelf…'), remove: true, partial: true }] : []),
      { label: t('Keep a copy on the Shelf'), remove: false },
      { label: t('Remove successfully applied files from Shelf'), remove: true }
    ], { placeHolder: t('Unshelve {0}', file?.path ?? entry.name) });
    if (!choice) return;
    let selected: number[] | undefined;
    if ('partial' in choice) {
      const picked = await vscode.window.showQuickPick(hunks.map(({ hunk, w, s }, index) => ({
        index, label: hunk.header, description: s < 0 ? t('Working tree') : w < 0 ? t('Index only') : t('Staged'),
        detail: hunk.lines.find(line => /^[+-]/.test(line))
      })), { canPickMany: true, placeHolder: t('Select hunks to restore') });
      if (!picked?.length) return;
      selected = picked.map(item => item.index);
    }
    const { lists } = state;
    const target = await vscode.window.showQuickPick([
      ...lists.lists.map(list => ({ label: list.name, id: list.id })),
      { label: t('New Changelist...'), id: '' }
    ], { placeHolder: t('Unshelve into Changelist') });
    if (!target) return;
    const name = target.id ? undefined : await vscode.window.showInputBox({
      prompt: t('Changelist name'),
      validateInput: value => !value.trim() || lists.lists.some(list => list.name === value.trim())
        ? t('Enter a unique changelist name.') : undefined
    });
    if (!target.id && !name?.trim()) return;
    const assign = async (restored: string[]) => {
      const id = target.id || (await lists.edit(name!, '')).id;
      await lists.move(restored, id);
    };
    const files = paths ? entry.files.filter(item => paths.includes(item.path)) : entry.files;
    const affected = files.flatMap(item => item.oldPath ? [item.oldPath, item.path] : [item.path]);
    if (!affected.every(isRepositoryPath)) return;
    await check(affected);
    try {
      if (selected && path) {
        await shelf.restoreHunks(entry, path, selected, signal);
        await assign([path]);
        return;
      }
      const merged = await shelf.unshelve(entry.id, paths, choice.remove, signal, undefined, assign, () => check(affected));
      if (merged) void vscode.window.showInformationMessage(t('Three-way merge staged the result and kept the shelf.'));
    } catch (error) {
      if (!isShelfConflict(error)) throw error;
      const operation = await detectOperation(git, await gitDirectory(git, signal), signal);
      if (!operation?.conflicts.length) throw error;
      await openMergePanel(git, operation, refresh);
    }
  }
}
