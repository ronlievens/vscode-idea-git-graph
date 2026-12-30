import type { GitService } from './gitService';
import { gitText } from './gitProcess';
import { isHash, isRepositoryPath } from './validation';

import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { readFile, lstat } from 'node:fs/promises';
import type { Operation } from './gitOperation';

export function conflictSides(operation?: Operation | 'stash') {
  switch (operation) {
    case 'rebase': return ['Target branch (HEAD) plus previously replayed commits', 'Your commit being replayed'];
    case 'merge': return ['Current branch (HEAD)', 'Branch being merged'];
    case 'cherry-pick': return ['Current branch (HEAD)', 'Cherry-picked commit'];
    case 'stash': return ['Updated working tree', 'Stashed changes'];
    case 'revert': return ['Current branch (HEAD)', 'Inverse of the reverted change'];
    default: return ['Current version (stage 2)', 'Incoming version (stage 3)'];
  }
}

// Keep only a line prefix, even for a multi-gigabyte file without newlines.
export async function scanConflicts(path: string, signal?: AbortSignal) {
  const lines: number[] = [];
  let start = -1, middle = false, line = 0, prefix = '', stash = false;
  function consume() {
    const value = prefix.replace(/\r$/, '');
    if (/^<<<<<<<(?: |$)/.test(value)) {
      start = line;
      middle = false;
    } else if (start >= 0 && value === '=======') middle = true;
    else if (/^>>>>>>>(?: |$)/.test(value)) {
      if (middle && start >= 0) {
        lines.push(start);
        stash ||= value === '>>>>>>> Stashed changes';
      }
      start = -1;
    }
    prefix = '';
    line++;
  }
  try {
    if ((await lstat(path)).isFile()) {
      for await (const chunk of createReadStream(path, { signal, encoding: 'utf8' })) {
        if (chunk.includes('\0')) return { lines: [], stash: false };
        let offset = 0;
        while (offset < chunk.length) {
          const end = chunk.indexOf('\n', offset);
          prefix += chunk.slice(offset, Math.min(end < 0 ? chunk.length : end, offset + 64 - prefix.length));
          if (end < 0) break;
          consume();
          offset = end + 1;
        }
      }
      if (prefix) consume();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { lines, stash };
}

export async function conflictBranches(git: GitService, directory: string, operation?: Operation | 'stash') {
  const branch = (await gitText(git.repository, ['branch', '--show-current'])).trim();
  const metadata = async (path: string) => (await readFile(join(directory, path), 'utf8').catch(() => '')).trim();
  const describe = async (hash: string) => {
    if (!isHash(hash)) return '';
    const names = await gitText(git.repository, ['for-each-ref', '--points-at=' + hash, '--format=%(refname:short)', 'refs/heads', 'refs/remotes']);
    return names.split('\n')[0] || hash.slice(0, 10);
  };
  if (operation === 'rebase') {
    for (const dir of ['rebase-merge', 'rebase-apply']) {
      const onto = await metadata(dir + '/onto');
      if (onto) return [await describe(onto) || 'HEAD', (await metadata(dir + '/head-name')).replace(/^refs\/heads\//, '') || 'Replay'];
    }
  }
  const ref = operation === 'merge' ? 'MERGE_HEAD' : operation === 'cherry-pick' ? 'CHERRY_PICK_HEAD' : operation === 'revert' ? 'REVERT_HEAD' : '';
  const incoming = ref && await describe(await metadata(ref));
  return [branch || 'HEAD', incoming || conflictSides(operation)[1]];
}

export async function conflictStages(git: GitService) {
  const stages = new Map<string, Set<number>>();
  const raw = await gitText(git.repository, ['ls-files', '-u', '-z']);
  for (const item of raw.split('\0')) {
    if (!item) continue;
    const tab = item.indexOf('\t'), name = item.slice(tab + 1);
    if (!stages.has(name)) stages.set(name, new Set());
    stages.get(name)!.add(Number(item[tab - 1]));
  }
  return stages;
}

export async function acceptConflicts(git: GitService, names: string[], side: 'Yours' | 'Theirs', head: string) {
  const stages = await conflictStages(git);
  if (!names.length || !['Yours','Theirs'].includes(side) || await git.headHash() !== head ||
      names.some(name => !isRepositoryPath(name) || !stages.has(name)) || new Set(names).size !== names.length)
    throw new Error('Conflict changed. Refresh and retry.');
  const keep = names.filter(name => stages.get(name)!.has(side === 'Yours' ? 2 : 3));
  const drop = names.filter(name => !stages.get(name)!.has(side === 'Yours' ? 2 : 3));
  for (let i = 0; i < keep.length; i += 100) {
    const paths = keep.slice(i, i + 100);
    await gitText(git.repository, ['checkout', side === 'Yours' ? '--ours' : '--theirs', '--', ...paths]);
    await gitText(git.repository, ['add', '--', ...paths]);
  }
  for (let i = 0; i < drop.length; i += 100)
    await gitText(git.repository, ['rm', '-f', '--', ...drop.slice(i, i + 100)]);
}
