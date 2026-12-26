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

const pathOrder = new Intl.Collator(undefined, { sensitivity: 'base' });
export function compareChangePaths(a: ChangeRow, b: ChangeRow) {
  const left = a.path.split('/');
  const right = b.path.split('/');
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const leftDir = i < left.length - 1;
    const rightDir = i < right.length - 1;
    if (leftDir !== rightDir) return leftDir ? -1 : 1;
    const order = pathOrder.compare(left[i], right[i]);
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
