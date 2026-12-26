import type { GitService } from './gitService';
import { gitText } from './gitProcess';
import { isRepositoryPath } from './validation';

import { createReadStream } from 'node:fs';
import { lstat } from 'node:fs/promises';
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

export async function acceptConflict(git: GitService, name: string, side: 'Yours' | 'Theirs', head: string) {
  if (!isRepositoryPath(name) || !['Yours', 'Theirs'].includes(side) ||
      await git.headHash() !== head || !(await git.unmergedPaths()).includes(name)) {
    throw new Error('Conflict changed. Refresh and retry.');
  }
  await gitText(git.repository, ['checkout', side === 'Yours' ? '--ours' : '--theirs', '--', name]);
  await gitText(git.repository, ['add', '--', name]);
}
