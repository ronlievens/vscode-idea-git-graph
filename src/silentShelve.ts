import { isAbsolute, relative, sep } from 'node:path';
import type { ChangeRow } from './changesPlus';
import type { Changelists } from './changelists';
import { isRecord, isRepositoryPath } from './validation';
import { t } from './l10n';

export function silentShelfData(input: unknown, root: string) {
  if (Array.isArray(input)) return { root, paths: input };
  if (isRecord(input)) {
    if (typeof input.fsPath === 'string') return { root, uri: input };
    return { root, ...input };
  }
  return input === undefined ? { root } : { root, path: input };
}

export function silentShelfChoice(rows: ChangeRow[], lists: Changelists, root: string, data: Record<string, unknown>) {
  const invalid = () => new Error(t('Select changed files.'));
  function pathOf(item: unknown): string {
    if (isRecord(item)) {
      if ((item.repoRoot !== undefined && item.repoRoot !== root) || (item.root !== undefined && item.root !== root)) throw invalid();
      const uri = item.uri ?? item;
      item = item.filePath ?? (isRecord(uri) ? uri.fsPath ?? uri.path : uri) ?? item.path;
    }
    if (typeof item !== 'string') throw invalid();
    const path = (isAbsolute(item) ? relative(root, item) : item).split(sep).join('/');
    if (!isRepositoryPath(path)) throw invalid();
    return path;
  }
  if (data.repoRoot !== undefined && data.repoRoot !== root) throw invalid();
  const listId = data.listId ?? data.changelistId ?? '';
  if (typeof listId !== 'string') throw invalid();
  const folder = data.folder === true || data.type === 'folder' || data.isDirectory === true
    ? data.path ?? data.folder : data.folder;
  const scope = listId ? rows.filter(row => lists.includes(row.path, listId)) : rows;
  let selected = scope;
  if (folder !== undefined) {
    const prefix = pathOf(folder) + '/';
    selected = scope.filter(row => row.path.startsWith(prefix));
  } else if (data.paths !== undefined || data.path !== undefined || data.filePath !== undefined || data.uri !== undefined) {
    const items = data.paths === undefined ? [data] : data.paths;
    if (!Array.isArray(items)) throw invalid();
    const wanted = new Set(items.map(pathOf));
    selected = scope.filter(row => wanted.has(row.path));
    if (new Set(selected.map(row => row.path)).size !== wanted.size) throw invalid();
  } else if (!listId) throw invalid();
  if (!selected.length || selected.some(row => row.status === 'U')) throw invalid();
  const owner = listId || lists.owner(selected[0].path);
  return { rows: selected, name: lists.get(owner).name, listId };
}
