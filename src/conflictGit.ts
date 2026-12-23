import { chmod, lstat, readFile, realpath, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { GitService } from './gitService';

async function optional<T>(promise: Promise<T>) {
  try { return await promise; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

export function sides(rebase: boolean) {
  return rebase ? { yours: 3, theirs: 2 } : { yours: 2, theirs: 3 };
}

export function describeConflict(base: boolean, yours: boolean, theirs: boolean) {
  if (!yours && !theirs) return 'deleted by both';
  if (!yours) return base ? 'deleted in yours' : 'added in theirs';
  if (!theirs) return base ? 'deleted in theirs' : 'added in yours';
  return base ? 'modified by both' : 'added by both';
}

export class ConflictGit extends GitService {
  async operation() {
    const dir = (await this.run(['rev-parse', '--absolute-git-dir'])).trimEnd();
    const read = async (file: string) => (await optional(readFile(join(dir, file), 'utf8')))?.trim();
    const label = async (hash: string) => {
      if (!/^[a-f0-9]{40,64}$/.test(hash)) return 'unknown';
      const names = await this.run(['for-each-ref', '--points-at', hash, '--format=%(refname:short)', 'refs/heads', 'refs/remotes']);
      return names.split('\n')[0] || hash.slice(0, 8);
    };
    const head = (await this.run(['rev-parse', 'HEAD'])).trim();
    for (const folder of ['rebase-merge', 'rebase-apply']) {
      if (!await optional(lstat(join(dir, folder)))) continue;
      const meta = (key: string) => read(folder + '/' + key);
      const onto = await meta('onto') || '';
      const step = await meta('msgnum') || await meta('next');
      const total = await meta('end') || await meta('last');
      return { kind: 'rebase', yours: (await meta('head-name'))?.replace(/^refs\/heads\//, '') || 'replayed commit',
        theirs: await label(onto), progress: step && total ? 'commit ' + step + ' of ' + total : '',
        id: [head, folder, onto, step, await read('REBASE_HEAD')].join('/') };
    }
    const yours = (await this.run(['branch', '--show-current'])).trim() || head.slice(0, 8);
    for (const [kind, file] of [['merge', 'MERGE_HEAD'], ['cherry-pick', 'CHERRY_PICK_HEAD'], ['revert', 'REVERT_HEAD']]) {
      const hash = await read(file);
      if (hash) return { kind, yours, theirs: await label(hash), id: [head, kind, hash].join('/') };
    }
    return { kind: '', yours, theirs: 'Incoming', id: head };
  }

  async files(rebase: boolean) {
    const result = [];
    const records = (await this.run(['status', '--porcelain=v2', '-z'])).split('\0');
    for (let i = 0; i < records.length; i++) {
      if (records[i].startsWith('2 ')) { i++; continue; }
      if (!records[i].startsWith('u ')) continue;
      const fields = records[i].split(' ');
      const path = fields.slice(10).join(' ');
      const modes = fields.slice(3, 6);
      const present = (stage: number) => modes[stage - 1] !== '000000';
      const { yours, theirs } = sides(rebase);
      const special = modes.some(mode => !['000000', '100644', '100755'].includes(mode));
      const badge = describeConflict(present(1), present(yours), present(theirs));
      result.push({ path, badge, special, yours: present(yours) ? yours : 0, theirs: present(theirs) ? theirs : 0,
        base: present(1) ? 1 : 0, record: records[i] });
    }
    return result;
  }

  async contents(file: Conflict) {
    const read = (stage: number) => stage ? this.run(['show', ':' + stage + ':' + file.path]) : '';
    const [base, yours, theirs] = await Promise.all([read(file.base), read(file.yours), read(file.theirs)]);
    return { base, yours, theirs, binary: [base, yours, theirs].some(text => /[\0\uFFFD]/.test(text)) };
  }

  async snapshot(path: string) {
    const file = resolve(this.repository, path);
    if (relative(await realpath(this.repository), await realpath(dirname(file))).split(/[\\/]/)[0] === '..') {
      throw new Error('Path outside repository');
    }
    const stat = await optional(lstat(file));
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Resolve linked files in Source Control.');
    return { index: await this.run(['ls-files', '--stage', '-z', '--', path]),
      data: stat && await readFile(file), mode: stat?.mode };
  }

  async check(path: string, expected: Snapshot) {
    const now = await this.snapshot(path);
    if (now.index !== expected.index || now.mode !== expected.mode ||
        !(now.data ? expected.data && now.data.equals(expected.data) : !expected.data)) {
      throw new Error('File or index changed. Refresh conflicts before continuing.');
    }
  }

  async restore(path: string, original: Snapshot) {
    const file = join(this.repository, path);
    if (original.data) {
      await writeFile(file, original.data);
      if (original.mode) await chmod(file, original.mode);
    } else await optional(unlink(file));
    const hash = original.index.split(' ')[1];
    await this.run(['update-index', '-z', '--index-info'], '0 ' + '0'.repeat(hash.length) + '\t' + path + '\0' + original.index);
  }

  async resolveFile(file: Conflict, original: Snapshot, stage: number, result?: string) {
    await this.check(file.path, original);
    const path = join(this.repository, file.path);
    try {
      if (result !== undefined) await writeFile(path, result);
      else if (stage) await this.run(['checkout-index', '--force', '--stage=' + stage, '--', file.path]);
      else await optional(unlink(path));
      await this.stage([file.path]);
    } catch (error) {
      await this.restore(file.path, original);
      throw error;
    }
    return this.snapshot(file.path);
  }

  async control(kind: string, action: string) {
    if (!['merge', 'rebase', 'cherry-pick', 'revert'].includes(kind) ||
        !['continue', 'abort', 'skip'].includes(action) || (kind === 'merge' && action === 'skip')) throw new Error('Invalid operation');
    await this.run([kind, '--' + action], undefined, 'true');
  }
}

export type Conflict = Awaited<ReturnType<ConflictGit['files']>>[number];
export type Snapshot = Awaited<ReturnType<ConflictGit['snapshot']>>;
