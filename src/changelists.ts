import { HunkChangelists, PartialFile } from './hunkChangelists';
import type { Hunk } from './hunks';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type { ChangeRow } from './changesPlus';
import type { GitService } from './gitService';
import { t } from './l10n';
import { isRepositoryPath } from './validation';

export async function localDirectory(git: GitService, signal?: AbortSignal) {
  const dir = resolve(git.repository, await git.gitDirectory(signal), 'idea-git-graph');
  await ensureDirectory(dir);
  return dir;
}

export async function ensureDirectory(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw new Error(t('Expected a local storage directory.'));
}

export async function atomicWrite(path: string, value: string | Buffer) {
  const temp = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, value, { flag: 'wx', mode: 0o600 });
    await rename(temp, path);
  } finally { await unlink(temp).catch(() => undefined); }
}

export interface Changelist { id: string; name: string; message: string }
export const defaultList = 'default';

export class Changelists {
  active = defaultList;
  lists: Changelist[] = [{ id: defaultList, name: t('Default'), message: '' }];
  private assignments = new Map<string, string>();
  readonly hunks = new HunkChangelists();
  private writing = Promise.resolve();

  private constructor(private file: string) {}

  static async load(directory: string) {
    const state = new Changelists(join(directory, 'changelists.json'));
    const raw = await readFile(state.file, 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (raw !== undefined) {
      const { lists, active, assignments, splits } = JSON.parse(raw);
      if (!Array.isArray(lists) || lists[0]?.id !== defaultList || !lists.every(list =>
        typeof list.id === 'string' && typeof list.name === 'string' && typeof list.message === 'string') ||
        !lists.some(list => list.id === active) || !Array.isArray(assignments)) throw new Error(t('Invalid changelist data.'));
      state.hunks.entries = new Map(splits);
      for (const [path, split] of state.hunks.entries) {
        const known = (id: string) => lists.some(list => list.id === id);
        if (!isRepositoryPath(path) || !Array.isArray(split?.marks) || !Array.isArray(split.counts) ||
            !split.marks.every(mark => known(mark.owner) && typeof mark.hash === 'string' && typeof mark.context === 'string') ||
            !split.counts.every(([id, count]) => known(id) && Number.isSafeInteger(count)))
          throw new Error(t('Invalid changelist data.'));
      }
      state.lists = lists;
      state.active = active;
      state.assignments = new Map(assignments);
    }
    return state;
  }

  private save() {
    const data = JSON.stringify({ splits: [...this.hunks.entries], lists: this.lists, active: this.active, assignments: this.lists.length > 1 ? [...this.assignments] : [] });
    this.writing = this.writing.catch(() => undefined).then(() => atomicWrite(this.file, data));
    return this.writing;
  }

  get(id: string) {
    const list = this.lists.find(item => item.id === id);
    if (!list) throw new Error(t('Unknown changelist.'));
    return list;
  }

  owner(path: string) { return this.assignments.get(path) ?? defaultList; }

  badges(path: string) { return this.hunks.badges(path, this.owner(path)); }
  includes(path: string, id: string) { return this.badges(path).some(item => item.listId === id); }

  async inspect(path: string, hunks: Hunk[], move?: { index: number; lines?: number[]; owner: string }) {
    if (move) this.get(move.owner);
    const tracked = this.hunks.entries.has(path);
    const result = this.hunks.inspect(path, hunks, this.owner(path), move);
    if (tracked || move) await this.save();
    return result;
  }

  async prepare(root: string, paths: string[], id: string, signal: AbortSignal) {
    try { return await this.hunks.prepare(root, paths, id, path => this.owner(path), signal); }
    finally { if (this.hunks.entries.size) await this.save(); }
  }

  async consumed(files: Map<string, PartialFile>, id: string) {
    for (const path of files.keys()) {
      const split = this.hunks.entries.get(path)!;
      split.marks = split.marks.filter(mark => mark.owner !== id);
      split.counts = split.counts.filter(([owner]) => owner !== id);
      if (split.counts.length === 1) {
        this.assignments.set(path, split.counts[0][0]);
        this.hunks.entries.delete(path);
      } else if (!split.counts.length) this.hunks.entries.delete(path);
    }
    if (files.size) await this.save();
  }

  async edit(name: string, message: string, id?: string) {
    name = name.trim();
    if (!name || this.lists.some(list => list.id !== id && list.name === name))
      throw new Error(t('Enter a unique changelist name.'));
    const list = id ? this.get(id) : { id: randomUUID(), name, message };
    if (!id) this.lists.push(list);
    Object.assign(list, { name, message });
    await this.save();
    return list;
  }

  activate(id: string) {
    this.active = this.get(id).id;
    return this.save();
  }

  move(paths: string[], id: string) {
    this.get(id);
    if (!paths.length || !paths.every(isRepositoryPath)) throw new Error(t('Select changed files.'));
    for (const path of paths) { this.assignments.set(path, id); this.hunks.entries.delete(path); }
    return this.save();
  }

  delete(id: string) {
    if (id === defaultList) throw new Error(t('The default changelist cannot be deleted.'));
    this.get(id);
    for (const [path, split] of this.hunks.entries) {
      for (const mark of split.marks) if (mark.owner === id) mark.owner = defaultList;
      const counts = new Map(split.counts);
      if (counts.delete(id)) counts.set(defaultList, split.total);
      split.counts = [...counts];
      if (counts.size === 1 && counts.has(defaultList)) this.hunks.entries.delete(path);
    }
    this.lists = this.lists.filter(list => list.id !== id);
    if (this.active === id) this.active = defaultList;
    for (const [path, owner] of this.assignments) if (owner === id) this.assignments.set(path, defaultList);
    return this.save();
  }

  async reconcile(rows: ChangeRow[]) {
    const paths = new Set(rows.map(row => row.path));
    let changed = false;
    for (const row of rows) {
      if (this.assignments.has(row.path) || !isRepositoryPath(row.path)) continue;
      const previous = row.oldPath && this.assignments.get(row.oldPath);
      this.assignments.set(row.path, previous || this.active);
      const split = row.oldPath && this.hunks.entries.get(row.oldPath);
      if (split) this.hunks.entries.set(row.path, { ...split, review: true });
      changed = true;
    }
    for (const path of this.assignments.keys()) if (!paths.has(path)) {
      this.hunks.entries.delete(path);
      this.assignments.delete(path);
      changed = true;
    }
    if (changed && this.lists.length > 1) await this.save();
  }
}
