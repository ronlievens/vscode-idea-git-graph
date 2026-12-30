import { t } from './l10n';
import { isArgument, isHash, isRecord, isWebviewMessage, isRepositoryPath } from './validation';

export const emptyFilters = { text: '', mode: 'message' as 'message' | 'literal' | 'pattern', branch: '', user: '', date: '', until: '', path: '', regex: false, caseSensitive: false, simplified: false, firstParent: false, noMerges: false, myBranches: false, highlight: false, collapse: false };
export type GraphFilters = typeof emptyFilters & Partial<Pick<GraphQuery.ParsedFilterState, 'branches' | 'query' | 'hash' | 'messageOnly' | 'pickaxe' | 'pattern'>>;
export const multiActions = ['multiSquash', 'multiCherryPick', 'multiRevert', 'multiDrop', 'copyRevisions', 'createPatch'] as const;
export const commitActions = ['extractChanges', 'splitCommit', 'moveCommit', 'undo', 'amendHead', 'drop', 'fixup', 'fixupAndAutosquash', 'squash', 'reset', 'cherryPick', 'revert', 'interactiveRebase', 'editMessage'] as const;
export const refActions = ['stash', 'stashApply', 'stashPop', 'stashDrop', 'stashBranch', 'remoteManage', 'createTag', 'deleteTag', 'pushTag', 'deleteRemoteTag', 'deleteRemoteBranch'] as const;
const otherActions = ['createBranch', 'checkout', 'merge', 'rebase', 'deleteBranch'] as const;

export function oneOf<T extends string>(choices: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (choices as readonly string[]).includes(value);
}

export function filterPaths(input: string) {
  return input.split(',').map(path => path.trim()).filter(Boolean);
}

function parseFilters(input: unknown) {
  if (!isRecord(input)) return;
  const filters: GraphFilters = { ...emptyFilters };
  for (const key of ['query', 'hash', 'pickaxe'] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'string' || input[key].length > 32768 || input[key].includes('\0')) return;
    filters[key] = input[key];
  }
  if (input.messageOnly === true) filters.messageOnly = true;
  if (input.pattern === true) filters.pattern = true;
  for (const key of ['text', 'branch', 'user', 'date', 'until', 'path'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length > 32768 || value.includes('\0')) return;
    filters[key] = value;
  }
  if (input.mode !== undefined) {
    if (!oneOf(['message', 'literal', 'pattern'] as const, input.mode)) return;
    filters.mode = input.mode;
  }
  for (const key of ['regex', 'caseSensitive', 'simplified', 'firstParent', 'noMerges', 'myBranches', 'highlight', 'collapse'] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') return;
    filters[key] = input[key];
  }
  if (filters.branch && !isArgument(filters.branch)) return;
  if (input.branches !== undefined) {
    if (!Array.isArray(input.branches) || input.branches.length < 2 || input.branches[0] !== filters.branch ||
        !input.branches.every(isArgument) || input.branches.join(' ').length > 32768) return;
    filters.branches = input.branches;
  }
  if (!filterPaths(filters.path).every(isRepositoryPath)) return;
  return filters;
}

export function parseGraphMessage(raw: unknown) {
  if (!isWebviewMessage(raw)) return;
  const { type, action, hash, compare, path, target, kind } = raw;
  switch (type) {
    case 'bisect':
      if (oneOf(['good', 'bad', 'skip', 'run', 'reset'] as const, action)) return { type, action } as const;
      return;
    case 'statistics':
      if (oneOf(['File', 'Folder', 'Branch', 'close'] as const, action)) return { type, action } as const;
      return;
    case 'cancelSearch': case 'cancelDetails': case 'ready': case 'refresh': case 'loadMore': case 'undoLastAction': case 'showReflog':
      return { type } as const;
    case 'setGraphOption':
      if (oneOf(['highlightOwnCommits', 'dimMergeCommits', 'showCherryPicked'] as const, raw.key) && typeof raw.value === 'boolean')
        return { type, key: raw.key, value: raw.value } as const;
      return;
    case 'setCollapseLongEdges':
      if (typeof raw.collapseLongEdges === 'boolean') return { type, collapseLongEdges: raw.collapseLongEdges } as const;
      return;
    case 'jump':
      if (isHash(hash) && typeof raw.jumpId === 'number' && Number.isSafeInteger(raw.jumpId))
        return { type, hash, jumpId: raw.jumpId } as const;
      return;
    case 'cancelJump':
      if (typeof raw.jumpId === 'number') return { type, jumpId: raw.jumpId } as const;
      return;
    case 'filter': {
      const filters = parseFilters(raw.filters);
      if (filters) return { type, filters } as const;
      return;
    }
    case 'worktree':
      if (path === undefined || (typeof path === 'string' && path && !path.includes('\0'))) return { type, path } as const;
      return;
    case 'submodule':
      if (isRepositoryPath(path) && oneOf(['open', 'update', 'sync'], action)) return { type, action, path } as const;
      return;
    case 'compareCurrent':
      if (isArgument(target) && oneOf(['local', 'remote', 'tags'], kind)) return { type, target, kind } as const;
      return;
    case 'downloadKey':
      if (isHash(hash) && typeof raw.request === 'number' && Number.isSafeInteger(raw.request))
        return { type, hash, request: raw.request } as const;
      return;
    case 'showAllFiles':
      if (typeof raw.request === 'number' && Number.isSafeInteger(raw.request)) return { type, request: raw.request } as const;
      return;
    case 'select': case 'diff': case 'multiDiff':
      if (!isHash(hash) || (compare !== undefined && !isHash(compare))) return;
      if (type === 'select' && raw.selection !== undefined &&
          (!Array.isArray(raw.selection) || !raw.selection.every(isHash) || !raw.selection.includes(hash) ||
           raw.selection.length < 2 || new Set(raw.selection).size !== raw.selection.length)) return;
      if (type === 'select') return { type, hash, compare, ...(Array.isArray(raw.selection) ? { selection: raw.selection as string[] } : {}), keyboard: raw.keyboard === true, request: typeof raw.request === 'number' ? raw.request : undefined } as const;
      if (type === 'diff' && isRepositoryPath(path)) return { type, hash, compare, path } as const;
      if (type === 'multiDiff' && compare) return { type, hash, compare } as const;
      return;
    case 'action':
      if (oneOf(multiActions, action)) {
        const { hashes } = raw;
        if (!Array.isArray(hashes) || !hashes.length) throw new Error(t('Expected commit hashes'));
        if (!hashes.every(isHash)) throw new Error(t('Expected full commit hashes'));
        return { type: 'multiAction', action, hashes } as const;
      }
      if (!oneOf(commitActions, action) && !oneOf(refActions, action) && !oneOf(otherActions, action)) return;
      if (typeof target !== 'string' || (target === '' ? !['stash', 'remoteManage'].includes(action) : !isArgument(target))) return;
      if (oneOf(commitActions, action) && !isHash(target)) return;
      if (kind !== undefined && (action !== 'checkout' || !oneOf(['local', 'remote', 'tags'], kind))) return;
      if (action === 'extractChanges' && isRepositoryPath(path)) return { type, action, target, kind, path } as const;
      if (action.startsWith('stash') && action !== 'stash' && !/^stash@\{\d+\}$/.test(target)) return;
      return { type, action, target, kind } as const;
  }
}
