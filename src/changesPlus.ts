import { ChangeStatus, GitChange, GitRepository } from './gitApi';
import type { StatusEntry } from './gitService';
import { relative, sep } from 'node:path';
import { isRepositoryPath } from './validation';
import { conflictPaths } from './gitOperation';

export interface ChangeRow {
  path: string;
  oldPath?: string;
  status: 'A' | 'M' | 'D' | '?' | 'R' | 'U';
  staged: boolean;
}

export const changeSortModes = ['Path', 'Name', 'Status'] as const;
export type ChangeSort = typeof changeSortModes[number];
const pathOrder = new Intl.Collator('en', { sensitivity: 'base' });
function compareText(a: string, b: string) {
  return pathOrder.compare(a, b) || (a < b ? -1 : a > b ? 1 : 0);
}

export function sortedChanges(rows: ChangeRow[], mode: ChangeSort, tree: boolean) {
  const priority = 'UMADR?';
  return [...rows].sort((a, b) => {
    const status = mode === 'Status' ? priority.indexOf(a.status) - priority.indexOf(b.status) : 0;
    const name = mode === 'Name' ? compareText(a.path.slice(a.path.lastIndexOf('/') + 1), b.path.slice(b.path.lastIndexOf('/') + 1)) : 0;
    return status || name || (tree ? compareChangePaths(a, b) : compareText(a.path, b.path)) || Number(b.staged) - Number(a.staged);
  });
}

export function compareChangePaths(a: ChangeRow, b: ChangeRow) {
  const left = a.path.split('/');
  const right = b.path.split('/');
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const leftDir = i < left.length - 1;
    const rightDir = i < right.length - 1;
    if (leftDir !== rightDir) return leftDir ? -1 : 1;
    const order = compareText(left[i], right[i]);
    if (order) return order;
  }
  return 0;
}

// The index and worktree columns describe independent diffs, even for the same path.
export function changeRows(entries: StatusEntry[]): ChangeRow[] {
  const conflicts = new Set(conflictPaths(entries));
  const rows: ChangeRow[] = [];
  for (const { index, workingTree, path, originalPath } of entries) {
    if (conflicts.has(path)) {
      rows.push({ path, staged:false, status:'U' });
      continue;
    }
    for (const staged of [true, false]) {
      const code = staged ? index : workingTree;
      if (code === ' ' || (staged && code === '?')) continue;
      const status = code === 'C' ? 'A' : code === 'A' || code === 'D' || code === 'R' || code === '?' ? code : 'M';
      rows.push({ path, staged, status, oldPath: code === 'R' ? originalPath : undefined });
    }
  }
  return rows;
}

export function changePaths(rows: ChangeRow[]) {
  return [...new Set(rows.flatMap(row => row.oldPath ? [row.oldPath, row.path] : [row.path]))];
}

// Repository change events already carry the built-in Git extension's status.
// Read the snapshot once per burst instead of running another worktree scan.
export function repositoryRows(repo: GitRepository): ChangeRow[] {
  const { indexChanges, workingTreeChanges, untrackedChanges, mergeChanges } = repo.state;
  const rows: ChangeRow[] = [];
  const local = (file: string) => relative(repo.rootUri.fsPath, file).split(sep).join('/');
  function add(change: GitChange, staged: boolean, status: ChangeRow['status']) {
    const path = local(change.uri.fsPath);
    const oldPath = status === 'R' && change.originalUri ? local(change.originalUri.fsPath) : undefined;
    if (!isRepositoryPath(path) || (oldPath && !isRepositoryPath(oldPath))) return;
    rows.push({ path, staged, status, oldPath });
  }
  for (const change of indexChanges) {
    switch (change.status) {
      case ChangeStatus.IndexAdded:
      case ChangeStatus.IndexCopied: add(change, true, 'A'); break;
      case ChangeStatus.IndexDeleted: add(change, true, 'D'); break;
      case ChangeStatus.IndexRenamed: add(change, true, 'R'); break;
      default: add(change, true, 'M');
    }
  }
  for (const change of workingTreeChanges) {
    switch (change.status) {
      case ChangeStatus.Ignored: break;
      case ChangeStatus.Untracked: add(change, false, '?'); break;
      case ChangeStatus.Deleted: add(change, false, 'D'); break;
      case ChangeStatus.IntentToAdd: add(change, false, 'A'); break;
      case ChangeStatus.IntentToRename: add(change, false, 'R'); break;
      default: add(change, false, 'M');
    }
  }
  for (const change of untrackedChanges ?? []) add(change, false, '?');
  for (const change of mergeChanges) add(change, false, 'U');
  return rows;
}

export function selectedChanges(rows: ChangeRow[], paths: unknown[], staged: Set<unknown>): ChangeRow[] {
  const byPath = new Map<string, ChangeRow>();
  for (const row of rows) {
    if (row.staged === staged.has(row.path)) byPath.set(row.path, row);
  }
  const selected: ChangeRow[] = [];
  for (const path of new Set(paths)) {
    const row = typeof path === 'string' && byPath.get(path);
    if (!row) return [];
    selected.push(row);
  }
  return selected;
}
