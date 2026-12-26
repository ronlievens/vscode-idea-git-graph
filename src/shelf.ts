import type { PartialFile } from './hunkChangelists';
import { randomUUID } from 'node:crypto';
import { lstat, mkdtemp, readFile, readdir, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicWrite, ensureDirectory } from './changelists';
import { changePaths, changeRows } from './changesPlus';
import { gitText, runGit } from './gitProcess';
import { GitService } from './gitService';
import { t } from './l10n';
import { isHash, isRepositoryPath } from './validation';

interface ShelfFile {
  path: string;
  oldPath?: string;
  status: 'modified' | 'added' | 'deleted' | 'renamed';
  partial?: boolean;
  work: number;
  staged: number;
}

export interface ShelfEntry {
  id: string;
  // Partial removals publish a new patch pair while keeping the entry ID stable.
  patchId?: string;
  name: string;
  timestamp: number;
  branchName: string;
  baseCommitHash: string;
  files: ShelfFile[];
}

const invalid = () => new Error(t('Invalid shelf entry or file selection.'));
const pathsOf = (file: ShelfFile) => file.oldPath ? [file.oldPath, file.path] : [file.path];
const idPattern = /^[a-f0-9-]{36}$/;

export class Shelf {
  private constructor(private git: GitService, private dir: string) {}

  static async open(git: GitService, directory: string) {
    const dir = join(directory, 'shelf');
    await ensureDirectory(dir);
    return new Shelf(git, dir);
  }

  private path(id: string, suffix = '.json') {
    if (typeof id !== 'string' || !idPattern.test(id)) throw invalid();
    return join(this.dir, id + suffix);
  }

  private async read(id: string, suffix = '.json') {
    const file = this.path(id, suffix);
    if (!(await lstat(file)).isFile()) throw invalid();
    return readFile(file);
  }

  async get(id: string): Promise<ShelfEntry> {
    const entry: ShelfEntry = JSON.parse((await this.read(id)).toString('utf8'));
    if (entry.id !== id || (entry.patchId !== undefined && (typeof entry.patchId !== 'string' || !idPattern.test(entry.patchId))) || typeof entry.name !== 'string' || typeof entry.branchName !== 'string' ||
      !Number.isFinite(entry.timestamp) || (entry.baseCommitHash !== '' && !isHash(entry.baseCommitHash)) ||
      !Array.isArray(entry.files) || !entry.files.length || !entry.files.every(file =>
        pathsOf(file).every(isRepositoryPath) && [file.work, file.staged].every(n => Number.isSafeInteger(n) && n >= 0)))
      throw invalid();
    return entry;
  }

  async list() {
    const entries = [];
    for (const file of await readdir(this.dir)) {
      if (file.endsWith('.json') && idPattern.test(file.slice(0, -5))) entries.push(await this.get(file.slice(0, -5)));
    }
    return entries.sort((a, b) => b.timestamp - a.timestamp);
  }

  async search(entries: ShelfEntry[], query: string, signal: AbortSignal) {
    const term = query.trim().toLowerCase();
    const matches = (value: string) => value.toLowerCase().includes(term);
    const results: [string, string[]][] = [];
    for (const entry of entries) {
      signal.throwIfAborted();
      if (matches(entry.name)) {
        results.push([entry.id, entry.files.map(file => file.path)]);
        continue;
      }
      const { work, staged } = await this.patches(entry);
      let w = 0, s = 0;
      const paths = [];
      for (const file of entry.files) {
        if (pathsOf(file).some(matches) || matches(work.toString('utf8', w, w + file.work)) ||
          matches(staged.toString('utf8', s, s + file.staged))) paths.push(file.path);
        w += file.work;
        s += file.staged;
      }
      if (paths.length) results.push([entry.id, paths]);
    }
    return results;
  }

  async rename(id: string, name: string) {
    if (!name.trim()) throw invalid();
    await atomicWrite(this.path(id), JSON.stringify({ ...await this.get(id), name: name.trim() }));
  }

  private async write(entry: ShelfEntry, work: Buffer, staged: Buffer) {
    const patchId = entry.patchId ?? entry.id;
    await atomicWrite(this.path(patchId, '.patch'), work);
    if (staged.length) await atomicWrite(this.path(patchId, '.index.patch'), staged);
    await atomicWrite(this.path(entry.id), JSON.stringify(entry));
  }

  private async temporary<T>(base: string, signal: AbortSignal, fn: (env: NodeJS.ProcessEnv) => Promise<T>) {
    const folder = await mkdtemp(join(tmpdir(), 'igg-shelf-'));
    const env = { GIT_INDEX_FILE: join(folder, 'index') };
    try {
      await gitText(this.git.repository, ['read-tree', base || '--empty'], { env, signal });
      return await fn(env);
    } finally { await rm(folder, { recursive: true, force: true }); }
  }

  // Pair the NUL-delimited names and patch sections from the same immutable trees.
  private async diff(base: string, tree: string, paths: string[], signal: AbortSignal) {
    const result = new Map<string, Buffer>();
    const allowed = new Set(paths);
    for (let i = 0; i < paths.length; i += 100) {
      const args = ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'];
      const scope = [base, tree, '--', ...paths.slice(i, i + 100)];
      const [names, patch] = await Promise.all([
        gitText(this.git.repository, [...args, '--name-only', '-z', ...scope], { signal }),
        runGit(this.git.repository, [...args, '--binary', '--full-index', ...scope], { signal })
      ]);
      let start = 0;
      for (const name of names.split('\0').filter(Boolean)) {
        if (!allowed.has(name) || patch.subarray(start, start + 11).toString() !== 'diff --git ') throw invalid();
        const end = patch.indexOf('\ndiff --git ', start);
        const next = end < 0 ? patch.length : end + 1;
        result.set(name, patch.subarray(start, next));
        start = next;
      }
      if (start !== patch.length) throw invalid();
    }
    return result;
  }

  async create(name: string, selected: string[], signal: AbortSignal, partial = new Map<string, PartialFile>()) {
    const root = this.git.repository;
    const wanted = new Set(selected);
    if (!name.trim() || !wanted.size || !selected.every(isRepositoryPath)) throw invalid();
    const changes = changeRows(await this.git.status(true, signal));
    const rows = changes.filter(row => wanted.has(row.path));
    const renames = new Map(rows.filter(row => row.oldPath).map(row => [row.path, row.oldPath!]));
    const originals = new Set(renames.values());
    if (changes.some(row => originals.has(row.path))) throw new Error(t('Move the recreated original file before shelving this rename.'));
    if (new Set(rows.map(row => row.path)).size !== wanted.size || rows.some(row => row.status === 'U')) throw invalid();
    const paths = changePaths(rows);
    if (!paths.every(isRepositoryPath)) throw invalid();
    for (const path of paths) {
      const stat = await lstat(join(root, path)).catch(error => { if (error.code !== 'ENOENT') throw error; });
      if (stat && !stat.isFile() && !stat.isSymbolicLink()) throw invalid();
    }
    const baseCommitHash = await this.git.headHash(signal);
    const branchName = (await gitText(root, ['branch', '--show-current'], { signal })).trim();
    const index = await gitText(root, ['write-tree'], { signal }).then(value => value.trim());
    const base = baseCommitHash || (await gitText(root, ['mktree'], { input: '', signal })).trim();
    return this.temporary(base, signal, async env => {
      await gitText(root, ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'],
        { input: paths.join('\0') + '\0', env, signal });
      const tree = (await gitText(root, ['write-tree'], { env, signal })).trim();
      const [work, staged] = await Promise.all([this.diff(base, tree, paths, signal), this.diff(base, index, paths, signal)]);
      if (partial.size) {
        for (const file of partial.values()) for (const patch of file.reverse)
          await this.apply(Buffer.from(patch), ['--cached', '--reverse'], signal, env);
        const remaining = (await gitText(root, ['write-tree'], { env, signal })).trim();
        const selected = await this.diff(remaining, tree, [...partial.keys()], signal);
        for (const [path, file] of partial) {
          const patch = selected.get(path);
          if (!patch || staged.has(path) !== file.staged) throw invalid();
          work.set(path, patch);
          if (file.staged) staged.set(path, patch);
        }
        await gitText(root, ['read-tree', tree], { env, signal });
      }
      const files: ShelfFile[] = [];
      const working: Buffer[] = [], cached: Buffer[] = [];
      for (const path of wanted) {
        const oldPath = renames.get(path);
        const names = oldPath ? [oldPath, path] : [path];
        const collect = (map: Map<string, Buffer>) => Buffer.concat(names.map(key => map.get(key) ?? Buffer.alloc(0)));
        const patch = collect(work), stagedPatch = collect(staged);
        if (!patch.length && !stagedPatch.length) throw invalid();
        const header = (patch.length ? patch : stagedPatch).subarray(0, 8192).toString().split('\n')[1] ?? '';
        const status = oldPath ? 'renamed' : header.startsWith('new file') ? 'added' : header.startsWith('deleted file') ? 'deleted' : 'modified';
        files.push({ path, oldPath, status, ...(partial.has(path) && { partial: true }), work: patch.length, staged: stagedPatch.length });
        working.push(patch);
        cached.push(stagedPatch);
      }
      const entry = { id: randomUUID(), timestamp: Date.now(), name: name.trim(), baseCommitHash, branchName, files };
      const patch = Buffer.concat(working), stagedPatch = Buffer.concat(cached);
      await this.apply(patch, ['--reverse', '--check'], signal);
      await this.apply(stagedPatch, ['--reverse', '--cached', '--check'], signal);
      await this.write(entry, patch, stagedPatch);
      if (await this.git.headHash(signal) !== baseCommitHash || await this.git.stagedTree() !== index)
        throw new Error(t('HEAD or the index changed. The shelf was kept.'));
      for (let i = 0; i < paths.length; i += 100)
        await gitText(root, ['diff', '--quiet', '--no-ext-diff', '--', ...paths.slice(i, i + 100)], { signal, env });
      await this.apply(patch, ['--reverse'], signal);
      await this.apply(stagedPatch, ['--reverse', '--cached'], signal);
      return entry;
    });
  }

  private async apply(input: Buffer, flags: string[], signal: AbortSignal, env?: NodeJS.ProcessEnv) {
    if (input.length) await runGit(this.git.repository, ['apply', '--whitespace=nowarn', ...flags, '-'], { input, signal, env });
  }

  async patches(entry: ShelfEntry, selected?: string[]) {
    const wanted = new Set(selected ?? entry.files.map(file => file.path));
    const files = entry.files.filter(file => wanted.has(file.path));
    if (!files.length || files.length !== wanted.size) throw invalid();
    const extract = async (side: 'work' | 'staged') => {
      if (!entry.files.some(file => file[side])) return Buffer.alloc(0);
      const data = await this.read(entry.patchId ?? entry.id, side === 'work' ? '.patch' : '.index.patch');
      const chunks = [];
      let offset = 0;
      for (const file of entry.files) {
        if (wanted.has(file.path)) chunks.push(data.subarray(offset, offset + file[side]));
        offset += file[side];
      }
      if (offset !== data.length) throw invalid();
      return Buffer.concat(chunks);
    };
    return { files, work: await extract('work'), staged: await extract('staged') };
  }

  async exportPatch(entry: ShelfEntry, selected?: string[]) {
    const { files, work, staged } = await this.patches(entry, selected);
    if (files.every(file => file.work)) return work;
    // A staged edit may have been undone in the working file. Include its index delta.
    let w = 0, s = 0;
    return Buffer.concat(files.map(file => {
      const patch = file.work ? work.subarray(w, w + file.work) : staged.subarray(s, s + file.staged);
      w += file.work;
      s += file.staged;
      return patch;
    }));
  }

  async remove(id: string, paths?: string[]) {
    const entry = await this.get(id);
    if (paths && (!paths.length || paths.some(path => !entry.files.some(file => file.path === path)))) throw invalid();
    const remaining = paths && entry.files.filter(file => !paths.includes(file.path));
    if (remaining?.length) {
      const { work, staged } = await this.patches(entry, remaining.map(file => file.path));
      // Publish a complete replacement before retiring the old archive.
      await this.write({ ...entry, patchId: randomUUID(), files: remaining }, work, staged);
    } else await unlink(this.path(id));
    const patchId = entry.patchId ?? entry.id;
    await unlink(this.path(patchId, '.patch'));
    if (entry.files.some(file => file.staged)) await unlink(this.path(patchId, '.index.patch'));
  }

  async unshelve(id: string, selected: string[] | undefined, remove: boolean, signal: AbortSignal, threeWay = false,
    assign?: (paths: string[]) => Promise<void>) {
    const entry = await this.get(id);
    const { files, work, staged } = await this.patches(entry, selected);
    signal.throwIfAborted();
    if (threeWay) {
      if (!work.length || files.some(file => file.staged && !file.work)) throw invalid();
      await this.apply(work, ['--3way'], signal);
    } else {
      await this.apply(work, ['--check'], signal);
      await this.apply(staged, ['--check', '--cached'], signal);
      await this.apply(work, [], signal);
      await this.apply(staged, ['--cached'], signal);
    }
    await assign?.(files.flatMap(file => file.oldPath ? [file.oldPath, file.path] : [file.path]));
    if (remove) await this.remove(id, selected);
  }

  async preview(entry: ShelfEntry, file: ShelfFile, signal: AbortSignal) {
    const { work, staged } = await this.patches(entry, [file.path]);
    return this.temporary(entry.baseCommitHash, signal, async env => {
      const content = (path: string) => runGit(this.git.repository, ['cat-file', 'blob', ':' + path], { env, signal });
      // A partial shelf starts at the remaining local content, not HEAD.
      if (file.partial) {
        const match = /^index ([a-f0-9]+)\.\.[a-f0-9]+ (100644|100755)$/m.exec(work.subarray(0, 8192).toString());
        if (!match || !isHash(match[1])) throw invalid();
        await gitText(this.git.repository, ['update-index', '--add', '--cacheinfo', match[2], match[1], file.path], { env, signal });
      }
      const before = file.status === 'added' ? Buffer.alloc(0) : await content(file.oldPath ?? file.path);
      await this.apply(work.length ? work : staged, ['--cached'], signal, env);
      const after = file.status === 'deleted' ? Buffer.alloc(0) : await content(file.path);
      return { before, after };
    });
  }
}
