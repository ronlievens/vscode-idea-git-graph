import { parseHunks } from './hunks';
import type { PartialFile } from './hunkChangelists';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, lstat, mkdtemp, readFile, readdir, rm, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicWrite, ensureDirectory } from './changelists';
import { changePaths, changeRows } from './changesPlus';
import { assemblePatch, patchLimit, GitError, gitText, runGit } from './gitProcess';
import { GitService } from './gitService';
import { t } from './l10n';
import { isHash, isRepositoryPath } from './validation';

interface Section { source: string; start: number; length: number }

async function archive(path: string, sections: Section[], signal: AbortSignal) {
  const output = await open(path, 'wx', 0o600);
  try {
    for (const { source, start, length } of sections)
      for await (const chunk of createReadStream(source, { start, end: start + length - 1, signal }))
        await output.writeFile(chunk);
  } finally { await output.close(); }
}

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

export function isShelfConflict(error: unknown) {
  return error instanceof GitError && error.args.includes('-3');
}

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
  private async diff(folder: string, base: string, tree: string, paths: string[], signal: AbortSignal) {
    const result = new Map<string, Section>();
    for (let i = 0; i < paths.length; i += 100) {
      const args = ['-c', 'core.quotePath=false', 'diff', '--no-renames', '--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/'];
      const scope = [base, tree, '--', ...paths.slice(i, i + 100)];
      const names = (await gitText(this.git.repository, [...args, '--name-only', '-z', ...scope], { signal })).split('\0').filter(Boolean);
      if (!names.length) continue;
      const source = join(folder, randomUUID());
      await runGit(this.git.repository, [...args, '--binary', '--full-index', '--output=' + source, ...scope], { signal });
      // Keep just enough overlap to detect a section marker split across reads.
      const marker = Buffer.from('\ndiff --git ');
      let tail = Buffer.from('\n'), size = 0;
      const offsets: number[] = [];
      for await (const chunk of createReadStream(source, { signal })) {
        const data = Buffer.concat([tail, chunk]);
        for (let at = data.indexOf(marker); at >= 0; at = data.indexOf(marker, at + 1))
          offsets.push(size - tail.length + at + 1);
        size += chunk.length;
        tail = data.subarray(1 - marker.length);
      }
      if (offsets.length !== names.length || offsets[0] !== 0) throw invalid();
      offsets.push(size);
      names.forEach((name, j) => {
        if (!paths.slice(i, i + 100).includes(name)) throw invalid();
        result.set(name, { source, start: offsets[j], length: offsets[j + 1] - offsets[j] });
      });
    }
    return result;
  }

  async createAll(name: string, signal: AbortSignal) {
    const paths = changeRows(await this.git.status(true, signal)).map(row => row.path);
    return this.create(name, paths, signal);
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
      const folder = join(env.GIT_INDEX_FILE!, '..');
      const work = await this.diff(folder, base, tree, paths, signal);
      const staged = await this.diff(folder, base, index, paths, signal);
      if (partial.size) {
        for (const file of partial.values()) for (const patch of file.reverse)
          await this.apply(Buffer.from(patch), ['--cached', '--reverse'], signal, env);
        const remaining = (await gitText(root, ['write-tree'], { env, signal })).trim();
        const selected = await this.diff(folder, remaining, tree, [...partial.keys()], signal);
        const mixed = [...partial].filter(([, file]) => file.indexReverse);
        let selectedIndex = new Map<string, Section>();
        if (mixed.length) {
          await gitText(root, ['read-tree', index], { env, signal });
          for (const [, file] of mixed) for (const patch of file.indexReverse!)
            await this.apply(Buffer.from(patch), ['--cached', '--reverse'], signal, env);
          const rest = (await gitText(root, ['write-tree'], { env, signal })).trim();
          selectedIndex = await this.diff(folder, rest, index, mixed.map(([path]) => path), signal);
        }
        for (const [path, file] of partial) {
          const patch = selected.get(path);
          if (!patch || staged.has(path) !== file.staged) throw invalid();
          work.set(path, patch);
          if (file.indexReverse) {
            const cachedPatch = selectedIndex.get(path);
            if (cachedPatch) staged.set(path, cachedPatch);
            else staged.delete(path);
          } else if (file.staged) staged.set(path, patch);
        }
        await gitText(root, ['read-tree', tree], { env, signal });
      }
      const files: ShelfFile[] = [];
      const working: Section[] = [], cached: Section[] = [];
      for (const path of wanted) {
        const oldPath = renames.get(path);
        const names = oldPath ? [oldPath, path] : [path];
        const collect = (map: Map<string, Section>) => names.flatMap(key => map.get(key) ?? []);
        const patch = collect(work), stagedPatch = collect(staged);
        const first = patch[0] ?? stagedPatch[0];
        if (!first) throw invalid();
        const handle = await open(first.source, 'r');
        const bytes = Buffer.alloc(Math.min(first.length, 8192));
        try { await handle.read(bytes, 0, bytes.length, first.start); }
        finally { await handle.close(); }
        const header = bytes.toString().split('\n')[1] ?? '';
        const length = (parts: Section[]) => parts.reduce((sum, part) => sum + part.length, 0);
        const status = oldPath ? 'renamed' : header.startsWith('new file') ? 'added' : header.startsWith('deleted file') ? 'deleted' : 'modified';
        files.push({ path, oldPath, status, ...(partial.has(path) && { partial: true }), work: length(patch), staged: length(stagedPatch) });
        working.push(...patch);
        cached.push(...stagedPatch);
      }
      // Reject before removing changes if this shelf cannot be restored in memory.
      if ([working, cached].some(parts => parts.reduce((n, part) => n + part.length, 0) > patchLimit))
        throw new RangeError('Patch exceeds 32 MiB');
      const entry = { id: randomUUID(), timestamp: Date.now(), name: name.trim(), baseCommitHash, branchName, files };
      const patch = this.path(entry.id, '.patch'), stagedPatch = this.path(entry.id, '.index.patch');
      const reverse = async (check: boolean) => {
        const flags = ['apply', '--whitespace=nowarn', '--reverse', ...(check ? ['--check'] : [])];
        if (working.length) await runGit(root, [...flags, patch], { signal });
        if (cached.length) await runGit(root, [...flags, '--cached', stagedPatch], { signal });
      };
      try {
        await archive(patch, working, signal);
        if (cached.length) await archive(stagedPatch, cached, signal);
        await reverse(true);
        await atomicWrite(this.path(entry.id), JSON.stringify(entry));
      } catch (error) {
        await Promise.all([patch, stagedPatch].map(file => rm(file, { force: true })));
        throw error;
      }
      if (await this.git.headHash(signal) !== baseCommitHash || await this.git.stagedTree() !== index)
        throw new Error(t('HEAD or the index changed. The shelf was kept.'));
      for (let i = 0; i < paths.length; i += 100)
        await gitText(root, ['diff', '--quiet', '--no-ext-diff', '--', ...paths.slice(i, i + 100)], { signal, env });
      await reverse(false);
      return entry;
    });
  }

  private async apply(input: Buffer, flags: string[], signal: AbortSignal, env?: NodeJS.ProcessEnv) {
    if (input.length) await runGit(this.git.repository, ['apply', '--whitespace=nowarn', ...flags, '-'], { input, signal, env });
  }

  async patches(entry: ShelfEntry, selected?: string[], signal?: AbortSignal) {
    const wanted = new Set(selected ?? entry.files.map(file => file.path));
    const files = entry.files.filter(file => wanted.has(file.path));
    if (!files.length || files.length !== wanted.size) throw invalid();
    const extract = async (side: 'work' | 'staged') => {
      if (!entry.files.some(file => file[side])) return Buffer.alloc(0);
      const path = this.path(entry.patchId ?? entry.id, side === 'work' ? '.patch' : '.index.patch');
      const stat = await lstat(path);
      if (!stat.isFile() || entry.files.reduce((n, f) => n + f[side], 0) !== stat.size) throw invalid();
      const size = files.reduce((n, f) => n + f[side], 0);
      if (size > patchLimit) throw new RangeError('Patch exceeds 32 MiB');
      const data = Buffer.allocUnsafe(size);
      let offset = 0, written = 0;
      for (const file of entry.files) {
        signal?.throwIfAborted();
        if (wanted.has(file.path) && file[side]) {
          for await (const chunk of createReadStream(path, { start: offset, end: offset + file[side] - 1, signal }))
            written += chunk.copy(data, written);
        }
        offset += file[side];
      }
      if (written !== size) throw invalid();
      return data;
    };
    return { files, work: await extract('work'), staged: await extract('staged') };
  }

  async exportPatch(entry: ShelfEntry, selected?: string[]) {
    const { files, work, staged } = await this.patches(entry, selected);
    if (files.every(file => file.work)) return work;
    // A staged edit may have been undone in the working file. Include its index delta.
    let w = 0, s = 0;
    return assemblePatch(files.map(file => {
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

  async hunkChoices(entry: ShelfEntry, path: string) {
    const file = entry.files.find(item => item.path === path);
    if (file?.status !== 'modified') return [];
    const { work, staged } = await this.patches(entry, [path]);
    try {
      const choices = parseHunks(work.toString(), path).map((hunk, w) => ({ hunk, w, s: -1 }));
      parseHunks(staged.toString(), path).forEach((hunk, s) => {
        const same = choices.find(item => item.hunk.oldStart === hunk.oldStart &&
          item.hunk.lines.join('\n') === hunk.lines.join('\n'));
        if (same) same.s = s;
        else choices.push({ hunk, w: -1, s });
      });
      return choices;
    } catch { return []; } // Binary, mode changes and unsupported text stay whole.
  }

  async restoreHunks(entry: ShelfEntry, path: string, selected: number[], signal: AbortSignal) {
    const current = await this.get(entry.id);
    if (current.patchId !== entry.patchId) throw invalid();
    const choices = await this.hunkChoices(current, path);
    if (!selected.length || selected.some(i => !choices[i])) throw invalid();
    if (new Set(selected).size === choices.length)
      return this.unshelve(entry.id, [path], true, signal, false);
    const { work, staged } = await this.patches(current, undefined, signal);
    const files = current.files.map(file => ({ ...file }));
    const index = files.findIndex(file => file.path === path);
    const split = async (archive: Buffer, side: 'work' | 'staged') => {
      const start = files.slice(0, index).reduce((n, file) => n + file[side], 0);
      const end = start + files[index][side];
      const raw = archive.subarray(start, end).toString();
      const hunks = parseHunks(raw, path);
      const picked = new Set(selected.map(i => side === 'work' ? choices[i].w : choices[i].s));
      const part = (take: boolean) => {
        const body: string[] = [];
        let offset = 0;
        for (const [i, hunk] of hunks.entries()) {
          if (picked.has(i) !== take) continue;
          const removed = hunk.lines.filter(line => line[0] !== '+').length;
          const added = hunk.lines.filter(line => line[0] !== '-').length;
          const start = hunk.oldStart + offset + Number(!removed) - Number(!added);
          body.push('@@ -' + hunk.oldStart + ',' + removed + ' +' + start + ',' + added + ' @@', ...hunk.lines);
          offset += added - removed;
        }
        if (!body.length) return Buffer.alloc(0);
        return Buffer.from([...raw.split('\n', 4).slice(2), ...body, ''].join('\n'));
      };
      const rest = part(false);
      // Rebuild blob IDs and offsets against the original base for future previews and merges.
      const residual = !rest.length ? rest : await this.temporary(current.baseCommitHash, signal, async env => {
        const match = /^index ([a-f0-9]+)\.\.[a-f0-9]+ (100644|100755)$/m.exec(raw);
        if (!match || !isHash(match[1])) throw invalid();
        const root = this.git.repository;
        await gitText(root, ['update-index', '--add', '--cacheinfo', match[2], match[1], path], { env, signal });
        const base = (await gitText(root, ['write-tree'], { env, signal })).trim();
        await this.apply(rest, ['--cached'], signal, env);
        return runGit(root, ['-c', 'core.quotePath=false', 'diff', '--cached', '--full-index', '--no-ext-diff', '--no-textconv',
          '--no-color', '--src-prefix=a/', '--dst-prefix=b/', base, '--', path], { env, signal, maxBytes: Math.min(patchLimit, Buffer.byteLength(raw) * 4 + 8192),
            onTruncate() { throw invalid(); } });
      });
      files[index][side] = residual.length;
      return { apply: part(true), next: await assemblePatch([archive.subarray(0, start), residual, archive.subarray(end)], signal) };
    };
    const w = await split(work, 'work'), s = await split(staged, 'staged');
    await this.apply(w.apply, ['--check'], signal);
    await this.apply(s.apply, ['--check', '--cached'], signal);
    await this.apply(w.apply, [], signal);
    await this.apply(s.apply, ['--cached'], signal);
    await this.write({ ...current, files, patchId: randomUUID() }, w.next, s.next);
    await unlink(this.path(current.patchId ?? current.id, '.patch'));
    if (staged.length) await unlink(this.path(current.patchId ?? current.id, '.index.patch'));
    return false;
  }

  async unshelve(id: string, selected: string[] | undefined, remove: boolean, signal: AbortSignal, threeWay?: boolean,
    assign?: (paths: string[]) => Promise<void>, beforeRetry?: () => Promise<void>) {
    const entry = await this.get(id);
    const { files, work, staged } = await this.patches(entry, selected, signal);
    signal.throwIfAborted();
    if (!threeWay) {
      // Only preflight failures are safe to retry. Neither side has been written yet.
      try {
        await this.apply(work, ['--check'], signal, { LC_ALL: 'C' });
        await this.apply(staged, ['--check', '--cached'], signal, { LC_ALL: 'C' });
      } catch (error) {
        if (threeWay === false || !(error instanceof GitError) || !/patch (failed:|does not apply)|already exists in working directory/.test(error.stderr)) throw error;
        signal.throwIfAborted();
        await beforeRetry?.();
        threeWay = true;
      }
    }
    if (threeWay) {
      if (!work.length || files.some(file => file.staged && !file.work)) throw invalid();
      // A gitlink points at a commit, never a blob for a text merge.
      // Inspect only patch headers and keep the original bytes (including CRLF).
      if (/^(?:index [a-f0-9]+\.\.[a-f0-9]+ 160000|(?:new file|deleted file|old|new) mode 160000)$/m.test(work.toString('latin1')))
        throw invalid();
      await this.apply(work, ['-3'], signal);
    } else {
      await this.apply(work, [], signal);
      await this.apply(staged, ['--cached'], signal);
    }
    await assign?.(files.flatMap(file => file.oldPath ? [file.oldPath, file.path] : [file.path]));
    if (remove && !threeWay) await this.remove(id, selected);
    return !!threeWay;
  }

  async preview(entry: ShelfEntry, file: ShelfFile, signal: AbortSignal) {
    const { work, staged } = await this.patches(entry, [file.path], signal);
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
