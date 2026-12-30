import { execFile } from 'node:child_process';
import { lstat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { resolveExecutable } from './executable';
import { gitText } from './gitProcess';
import { isHash, isRepositoryPath } from './validation';

export function safePath(path: string) {
  if (!isRepositoryPath(path) || /^[a-z]:/i.test(path) ||
      path.split('/').some(part => /^\.git[. ]*$/i.test(part) ||
        (process.platform === 'win32' && /:|[. ]$/.test(part)))) throw new Error('Invalid revision path');
  return path;
}

export interface Entry {
  tree: RevisionTree;
  path: string;
  type: 'tree' | 'blob' | 'commit';
  mode: string;
  size?: number;
}

export class RevisionTree {
  constructor(readonly repo: string, readonly hash: string) {
    if (!isHash(hash)) throw new Error('Invalid revision');
  }

  async children(dir = ''): Promise<Entry[]> {
    const args = ['ls-tree', '-z', '-l', this.hash, '--'];
    if (dir) args.push(safePath(dir) + '/');
    const output = await gitText(this.repo, args);
    return output.split('\0').filter(Boolean).map(record => {
      const tab = record.indexOf('\t');
      const [mode, type, , bytes] = record.slice(0, tab).split(/\s+/);
      const path = safePath(record.slice(tab + 1));
      if (type !== 'tree' && type !== 'blob' && type !== 'commit') throw new Error('Invalid tree entry');
      return { tree: this, path, mode, type, size: bytes === '-' ? undefined : Number(bytes) } as Entry;
    });
  }

  async search(query: string, signal: AbortSignal) {
    const paths: string[] = [];
    if (!query.trim()) return paths;
    const needle = query.toLowerCase();
    let pending = '';
    await gitText(this.repo, ['ls-tree', '-r', '--name-only', '-z', this.hash], {
      signal, allowUnbounded: true, consume(chunk) {
        const records = (pending + chunk).split('\0');
        pending = records.pop()!;
        for (const path of records) {
          if (path.toLowerCase().includes(needle)) paths.push(path);
          if (paths.length === 100) return true;
        }
        return false;
      }
    });
    return paths;
  }

  async restore(paths: string[]) {
    if (!paths.length) throw new Error('Empty selection');
    for (const path of paths) {
      let parent = this.repo;
      for (const part of safePath(path).split('/').slice(0, -1)) {
        parent = join(parent, part);
        try {
          if ((await lstat(parent)).isSymbolicLink()) throw new Error('Cannot restore through a symbolic link');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
          throw error;
        }
      }
    }
    await gitText(this.repo, ['restore', '--worktree', '--source=' + this.hash, '--', ...paths]);
  }

  async exportDirectory(path: string, destination: string) {
    safePath(path);
    const temp = await mkdtemp(join(tmpdir(), 'revision-'));
    try {
      const archive = join(temp, 'files.tar');
      await gitText(this.repo, ['archive', '--format=tar', '--output=' + archive, this.hash + ':' + path]);
      // Extract into an empty directory so existing links cannot redirect writes.
      const target = await mkdtemp(join(destination, basename(path) + '-'));
      await promisify(execFile)(resolveExecutable('tar'), ['-xf', archive, '-C', target]);
      return target;
    } finally { await rm(temp, { recursive: true, force: true }); }
  }
}
