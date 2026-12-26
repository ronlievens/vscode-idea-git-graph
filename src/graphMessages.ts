import { isKeyId } from './keyImport';
import { t } from './l10n';
import { isArgument, isHash, isRecord, isRepositoryPath } from './validation';

export const emptyFilters = { text: '', branch: '', user: '', date: '', path: '', regex: false, caseSensitive: false };
export const multiActions = ['multiSquash', 'multiCherryPick', 'multiRevert', 'multiDrop', 'copyRevisions', 'createPatch'] as const;
export const commitActions = ['undo', 'amendHead', 'drop', 'fixup', 'squash', 'reset', 'cherryPick', 'revert', 'interactiveRebase', 'editMessage'] as const;
export const refActions = ['stash', 'stashApply', 'stashPop', 'stashDrop', 'stashBranch', 'remoteManage', 'createTag', 'deleteTag', 'pushTag', 'deleteRemoteTag', 'deleteRemoteBranch'] as const;
const otherActions = ['createBranch', 'checkout', 'merge', 'rebase', 'deleteBranch'] as const;

export function oneOf<T extends string>(choices: readonly T[], value: unknown): value is T {
  return typeof value === 'string' && (choices as readonly string[]).includes(value);
}

function parseFilters(input: unknown) {
  if (!isRecord(input)) return;
  const filters = { ...emptyFilters };
  for (const key of ['text', 'branch', 'user', 'date', 'path'] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.includes('\0')) return;
    filters[key] = value;
  }
  for (const key of ['regex', 'caseSensitive'] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') return;
    filters[key] = input[key];
  }
  if (filters.branch && !isArgument(filters.branch)) return;
  if (filters.path && !isRepositoryPath(filters.path)) return;
  return filters;
}

export function parseGraphMessage(raw: unknown) {
  if (!isRecord(raw)) return;
  const { type, action, hash, compare, path, target, kind, keyId, fingerprint } = raw;
  switch (type) {
    case 'cancelSearch': case 'cancelDetails': case 'ready': case 'refresh': case 'loadMore': case 'showReflog':
      return { type } as const;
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
    case 'pickFilter':
      if (oneOf(['branch', 'user', 'date', 'path'], raw.filter)) return { type, filter: raw.filter } as const;
      return;
    case 'worktree':
      if (path === undefined || (typeof path === 'string' && path && !path.includes('\0'))) return { type, path } as const;
      return;
    case 'submodule':
      if (isRepositoryPath(path) && oneOf(['open', 'update', 'sync'], action)) return { type, action, path } as const;
      return;
    case 'compareCurrent':
      if (isArgument(target) && oneOf(['local', 'remote', 'tags'], kind)) return { type, target, kind } as const;
      return;
    case 'reviewPublicKey': case 'importPublicKey': case 'trustPublicKey': case 'deletePublicKey':
      if (!isKeyId(keyId)) return;
      if (type === 'deletePublicKey' && (!isKeyId(fingerprint) || fingerprint.length !== 40)) return;
      return { type, keyId, fingerprint } as const;
    case 'showAllFiles':
      if (typeof raw.request === 'number' && Number.isSafeInteger(raw.request)) return { type, request: raw.request } as const;
      return;
    case 'select': case 'diff': case 'multiDiff':
      if (!isHash(hash) || (compare !== undefined && !isHash(compare))) return;
      if (type === 'select') return { type, hash, compare, request: typeof raw.request === 'number' ? raw.request : undefined } as const;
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
      if (action.startsWith('stash') && action !== 'stash' && !/^stash@\{\d+\}$/.test(target)) return;
      return { type, action, target, kind } as const;
  }
}
