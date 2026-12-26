import { access, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { commitArguments, CommitOptions } from './commitOptions';
import { isAbsolute, resolve } from 'node:path';
import { parseReflog, parseSubmodules, parseWorktrees } from './repositoryInfo';
import { diffLimit, GitError, gitText, runGit } from './gitProcess';
import { isArgument, isHash, isRepositoryPath } from './validation';
import { BisectAction, bisectCommand } from './bisect';
import { getGitRepository } from './gitApi';
import { t } from './l10n';

export { GitError } from './gitProcess';

export type BulkAction = 'stage' | 'unstage' | 'discard';

export function bulkArguments(action: BulkAction, folder: string, unborn = false): string[] {
  if (folder !== '' && !isRepositoryPath(folder)) throw new Error(t('Invalid folder'));
  switch (action) {
    case 'stage': return folder ? ['add', '--', folder] : ['add', '-A'];
    case 'unstage': return ['reset', ...(unborn ? [] : ['HEAD']), '--', ...(folder ? [folder] : [])];
    case 'discard': return ['checkout', '--', folder || '.'];
    default: throw new Error(t('Invalid bulk action'));
  }
}

export interface HistoryCommit extends Commit {
  path: string;
  previousPath?: string;
  patch?: string;
}

export interface Commit {
  hash: string;
  parents: string[];
  author: string;
  date: string;
  subject: string;
}

export interface LogOptions {
  /** Test one commit against the revision scope and filters without paging through history. */
  checkHash?: string;
  scanOffset?: number;
  onNextWindow?: (offset: number) => void;
  signal?: AbortSignal;
  limit?: number;
  skip?: number;
  revision?: string;
  exclude?: string;
  all?: boolean;
  previewHead?: boolean;
  author?: string;
  since?: string;
  until?: string;
  path?: string;
  text?: string;
  regex?: boolean;
  caseSensitive?: boolean;
}

export interface Ref { commitTime?: number; nonCommitType?: 'tree' | 'blob'; hasUpstream?: boolean; name: string; hash: string; head: boolean; }
export interface StatusEntry { index: string; workingTree: string; path: string; originalPath?: string; }
export interface FileChange { status: string; path: string; originalPath?: string; }
interface DiffOptions { signal?: AbortSignal; patch?: boolean; }
export interface DiffData { files: FileChange[]; patch: string; }
/** Git's %G? status (E instead of N for a signed commit Git could not check) and %GS/%GK signer and key strings; unavailable values are empty strings. */
export interface CommitDetails extends Commit { email: string; committer: { name: string; email: string; date: string }; body: string; refs: Ref[]; diff: DiffData; signature: { status: string; signer: string; key: string }; }

function autoStashFlag(enabled: boolean): string {
  return enabled ? '--autostash' : '--no-autostash';
}

export function updateProjectArgs(strategy: string, autoStash = true): string[] {
  switch (strategy) {
    case 'rebase': return ['pull', '--rebase', autoStashFlag(autoStash)];
    case 'merge': return ['pull', '--no-rebase', autoStashFlag(autoStash)];
    case 'ff-only': return ['pull', '--ff-only', autoStashFlag(autoStash)];
    default: throw new Error(t('Unknown Update Project strategy: {0}', strategy));
  }
}

// Git replaces loose refs atomically. Track their parent directories, including nested branches.
const sidebarCache = new Map<string, { paths: string[]; stamp: string; refs: Ref[] }>();
async function refStamp(paths: string[]) {
  return (await Promise.all(paths.map(path => stat(path, { bigint: true })
    .then(s => s.ino + ':' + s.mtimeNs, () => '-')))).join(',');
}

async function worktreeGitDir(root: string) {
  const dot = resolve(root, '.git');
  return (await stat(dot)).isFile() ? resolve(root, (await readFile(dot, 'utf8')).trim().slice(8)) : dot;
}

async function refPaths(root: string) {
  const git = await worktreeGitDir(root);
  const common = await readFile(resolve(git, 'commondir'), 'utf8').then(text => resolve(git, text.trim()), () => git);
  const paths = [resolve(git, 'HEAD'), resolve(common, 'packed-refs'), resolve(common, 'config'),
    resolve(common, 'reftable', 'tables.list')];
  if (git !== common) paths.push(resolve(git, 'reftable', 'tables.list'));
  async function visit(dir: string): Promise<void> {
    paths.push(dir);
    const entries = await readdir(dir, { withFileTypes: true });
    await Promise.all(entries.filter(e => e.isDirectory()).map(e => visit(resolve(dir, e.name))));
  }
  await visit(resolve(common, 'refs'));
  return paths;
}

export class GitService {
  readonly repository: string;
  private refIndex?: Map<string, Ref[]>;
  constructor(repository: string, private readonly indexFile?: string) {
    if (!repository || repository.includes('\0')) throw new Error(t('Invalid repository path'));
    this.repository = repository;
  }

  private async run(args: string[], input?: string, signal?: AbortSignal, consume?: (chunk: string) => boolean): Promise<string> {
    if (['commit', 'checkout', 'merge', 'rebase', 'reset', 'fetch', 'push', 'pull', 'cherry-pick', 'revert', 'update-ref'].includes(args[0])) this.refIndex = undefined;
    const env = {
      ...(this.indexFile ? { GIT_INDEX_FILE: this.indexFile } : {}),
      ...(args[0] === 'bisect' ? { LC_ALL: 'C' } : {})
    };
    return gitText(this.repository, args, { input, signal, consume, env });
  }

  private diffPreview(args: string[], signal?: AbortSignal, onTruncate?: () => void) {
    return gitText(this.repository, args, { signal, maxBytes: diffLimit, onTruncate });
  }

  // Peel even nested tags in one batch without assuming the final object is a commit.
  private async targets(values: string[], signal?: AbortSignal) {
    if (!values.every(value => isArgument(value) && !/[\r\n]/.test(value))) throw new Error(t('Invalid revision'));
    const args = ['cat-file', '--batch-check=%(objectname) %(objecttype)'];
    const lines = (await this.run(args, values.map(value => value + '^{}\n').join(''), signal)).trim().split('\n');
    return values.map((value, i) => {
      const [hash, type] = lines[i].split(' ');
      if (!isHash(hash) || (type !== 'commit' && type !== 'tree' && type !== 'blob'))
        throw new GitError(args, 1, t('Invalid revision') + ': ' + value);
      return { hash, type } as const;
    });
  }

  async verifyCommit(hash: string, signal?: AbortSignal) {
    if (!isHash(hash)) throw new Error(t('Invalid commit hash'));
    try {
      return (await this.run(['rev-parse', '--verify', '--quiet', hash + '^{commit}'], undefined, signal)).trim();
    } catch (error) {
      if (error instanceof GitError && error.code === 1) throw new Error(t('Commit {0} does not exist in this repository.', hash.slice(0, 8)));
      throw error;
    }
  }

  async revision(value: string, signal?: AbortSignal) {
    // HEAD must be a commit. Preserve Git's error for corrupt or unborn HEAD.
    if (value === 'HEAD') return (await this.run(['rev-parse', '--verify', 'HEAD^{commit}'], undefined, signal)).trim();
    const [target] = await this.targets([value], signal);
    if (target.type !== 'commit') throw new Error(t("'{0}' points to a {1} object and has no commit history.", value, target.type));
    return target.hash;
  }

  private async unbornHead(error: unknown, signal?: AbortSignal): Promise<void> {
    if (!(error instanceof GitError)) throw error;
    let ref: string;
    try { ref = (await this.run(['symbolic-ref', '-q', 'HEAD'], undefined, signal)).trim(); }
    catch { throw error; }
    if (!ref.startsWith('refs/heads/')) throw error;
    try { await this.run(['show-ref', '--verify', '--quiet', ref], undefined, signal); }
    catch (refError) {
      if (refError instanceof GitError && refError.code === 1) return;
      throw refError;
    }
    throw error;
  }

  private paths(paths: string[]): string[] {
    if (!paths.length || !paths.every(isRepositoryPath)) throw new Error(t('Invalid path or empty selection'));
    return paths;
  }

  private async hasCommitGraph(signal?: AbortSignal) {
    const git = resolve(this.repository, '.git');
    // Linked worktrees and submodules use a gitfile and may share objects.
    const info = await stat(git).then(s => s.isDirectory(), () => false)
      ? resolve(git, 'objects/info')
      : resolve(this.repository, (await this.run(['rev-parse', '--git-path', 'objects/info'], undefined, signal)).trimEnd());
    const exists = (name: string) => access(resolve(info, name)).then(() => true, () => false);
    return await exists('commit-graph') || exists('commit-graphs/commit-graph-chain');
  }

  /** Newest first. text searches commit messages and hash prefixes, case-insensitively. */
  async log(options: LogOptions = {}): Promise<Commit[]> {
    options.signal?.throwIfAborted();
    const { limit = 100, skip = 0 } = options;
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(skip) || skip < 0) throw new Error(t('Invalid pagination'));
    if (options.revision && options.all) throw new Error(t('revision and all are mutually exclusive'));
    const hashSearch = !!options.text && !options.regex && /^[0-9a-f]+$/i.test(options.text);
    const args = ['log', '--no-show-signature', '-z', `--format=tformat:%H%x00%P%x00%an%x00%aI%x00%s${hashSearch ? '%x00%B' : ''}`];
    const revisions: string[] = [];
    if (options.text && !hashSearch) args.push(options.regex ? '--extended-regexp' : '--fixed-strings', ...(options.caseSensitive ? [] : ['--regexp-ignore-case']), `--grep=${options.text}`);
    if (options.author !== undefined) {
      // Git shares the pattern dialect between --grep and --author.
      if (!options.text || hashSearch) args.push('--extended-regexp');
      const author = args.includes('--fixed-strings') ? options.author : options.author.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      args.push(`--author=${author}`);
    }
    if (options.since !== undefined) args.push(`--since=${options.since}`);
    if (options.until !== undefined) args.push(`--until=${options.until}`);
    if (options.previewHead) revisions.push('HEAD');
    else if (options.all) revisions.push('--all');
    else if (options.revision) {
      const [target] = await this.targets([options.revision], options.signal);
      if (target.type !== 'commit') return [];
      revisions.push(target.hash);
    } else {
      try { revisions.push(await this.revision('HEAD', options.signal)); }
      catch (error) {
        await this.unbornHead(error, options.signal);
        return [];
      }
    }
    if (options.exclude !== undefined) {
      if (!isHash(options.exclude)) throw new Error(t('Invalid excluded commit'));
      revisions.push('^' + options.exclude);
    }
    // Limit candidates before applying sparse filters. --max-count after grep
    // alone can traverse every commit when there are no matches.
    const filtered = options.text || options.path || options.author || options.since || options.until;
    const windowSize = 4096;
    let offset = options.scanOffset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error(t('Invalid pagination'));
    const paths = options.path === undefined ? [] : this.paths([options.path]);
    let exact: string | undefined;
    const check = options.checkHash !== undefined;
    const candidate = check ? options.checkHash : hashSearch && !options.exclude ? options.text : undefined;
    if (check && !isHash(candidate)) return [];
    if (isHash(candidate)) {
      try {
        const id = (await this.run(['rev-parse', '--verify', '--quiet', candidate + '^{commit}'], undefined, options.signal)).trim();
        if (id === candidate.toLowerCase()) exact = id;
        if (check && !exact) return [];
        if (exact && !options.all) await this.run(['merge-base', '--is-ancestor', exact, revisions[0]], undefined, options.signal);
        // An amended commit can still exist without being reachable from any current ref.
        if (check && exact && options.all &&
          (await this.run(['rev-list', '--max-count=1', exact, '--not', '--all', '--'], undefined, options.signal)).trim()) return [];
      } catch (error) {
        if (!(error instanceof GitError && error.code === 1)) throw error;
        if (check || exact) return [];
      }
    }
    // Hex searches match either a hash prefix or message text. Git cannot limit
    // these itself, so stream NUL-terminated records and stop at the page boundary.
    const commits: Commit[] = [];
    const query = options.caseSensitive ? options.text : options.text?.toLowerCase();
    let matched = 0;
    let pending = '';
    const width = hashSearch ? 6 : 5;
    const consume = (chunk: string) => {
      const fields = (pending + chunk).split('\0');
      let i = 0;
      for (; i + width < fields.length; i += width) {
        if (hashSearch) {
          const message = options.caseSensitive ? fields[i + 5] : fields[i + 5].toLowerCase();
          if (!fields[i].startsWith(query!) && !message.includes(query!)) continue;
        }
        if (filtered && matched++ < skip) continue;
        commits.push({ hash: fields[i], parents: fields[i + 1] ? fields[i + 1].split(' ') : [], author: fields[i + 2], date: fields[i + 3], subject: fields[i + 4] });
        if (filtered && commits.length === limit) return true;
      }
      pending = fields.slice(i).join('\0');
      return false;
    };
    if (!filtered && !exact) {
      if (await this.hasCommitGraph(options.signal)) args.push('--date-order');
      await this.run([...args, `--max-count=${limit}`, `--skip=${skip}`, ...revisions, '--'], undefined, options.signal, consume);
      return commits;
    }
    while (true) {
      const raw = exact ?? await this.run(['log', '--date-order', '--no-show-signature', '--format=%H',
        `--skip=${offset}`, `--max-count=${windowSize + 1}`, ...revisions, '--'], undefined, options.signal);
      if (!raw.trim()) return commits;
      const candidates = raw.trim().split('\n');
      const input = candidates.slice(0, windowSize).join('\n') + '\n';
      // A later --max-count re-enables traversal on some Git versions.
      await this.run([...args, `--max-count=${windowSize}`, '--no-walk=unsorted', '--stdin', '--', ...paths], input, options.signal, consume);
      if (commits.length === limit) {
        // The caller requests one extra result as the first entry of the next page.
        if (!exact) options.onNextWindow?.(offset + candidates.indexOf(commits[limit - 1].hash));
        return commits;
      }
      if (candidates.length <= windowSize) return commits;
      offset += windowSize;
      if (commits.length && options.onNextWindow) {
        options.onNextWindow(offset);
        return commits;
      }
    }
  }

  // Publish names before resolving tag targets for badges and non-commit filters.
  private async sidebarRefs(signal: AbortSignal | undefined, listed: (refs: Ref[]) => void) {
    const root = resolve(this.repository);
    const cached = sidebarCache.get(root);
    if (cached && await refStamp(cached.paths) === cached.stamp) {
      signal?.throwIfAborted();
      listed(cached.refs);
      return cached.refs;
    }
    const paths = await refPaths(root).catch(() => []);
    const stamp = await refStamp(paths);
    const refs = await this.sortedRefs(signal, listed);
    if (paths.length) {
      if (sidebarCache.size >= 16) sidebarCache.delete(sidebarCache.keys().next().value!);
      sidebarCache.set(root, { paths, stamp, refs });
    }
    return refs;
  }

  async refs(signal?: AbortSignal, listed?: (refs: Ref[]) => void): Promise<Ref[]> {
    const refs = listed ? await this.sidebarRefs(signal, listed) : await this.sortedRefs(signal);
    const index = new Map<string, Ref[]>();
    for (const ref of refs) {
      const group = index.get(ref.hash);
      if (group) group.push(ref);
      else index.set(ref.hash, [ref]);
    }
    this.refIndex = index;
    return refs;
  }

  // Git's last sort key wins. Creator date uses tagger time for annotated tags and commit time otherwise.
  private async sortedRefs(signal?: AbortSignal, listed?: (refs: Ref[]) => void) {
    const raw = await this.run(['for-each-ref', '--sort=-committerdate', '--sort=-creatordate',
      '--format=%(refname)%00%(objectname)%00%(HEAD)%00%(symref)%00%(upstream:remotename)%00%(objecttype)%00%(committerdate:unix)',
      'refs/heads', 'refs/remotes', 'refs/tags'], undefined, signal);
    const refs: Ref[] = [], tags: Ref[] = [];
    for (const line of raw.split('\n')) {
      if (!line) continue;
      const [name, hash, head, symref, remote, type, date] = line.split('\0');
      if (symref && name.startsWith('refs/remotes/')) continue;
      const ref: Ref = { name, hash, head: head === '*' };
      if (remote && remote !== '.') ref.hasUpstream = true;
      if (type === 'commit') ref.commitTime = Number(date) * 1000;
      else if (type === 'tag') tags.push(ref);
      else if (type === 'tree' || type === 'blob') ref.nonCommitType = type;
      refs.push(ref);
    }
    listed?.(refs);
    if (tags.length) {
      const targets = await this.targets(tags.map(tag => tag.hash), signal);
      targets.forEach(({ hash, type }, i) => {
        tags[i].hash = hash;
        if (type !== 'commit') tags[i].nonCommitType = type;
      });
    }
    return refs;
  }

  private async directRefs(hash: string, signal?: AbortSignal) {
    if (!this.refIndex) await this.refs(signal);
    return this.refIndex?.get(hash) ?? [];
  }

  async gitDirectory(signal?: AbortSignal): Promise<string> {
    return (await this.run(['rev-parse', '--git-dir'], undefined, signal)).replace(/\r?\n$/, '');
  }

  async compareCurrent(ref: string) {
    return this.diffPreview(['diff', '--no-ext-diff', '--no-textconv', '--no-color', 'HEAD...' + await this.revision(ref), '--']);
  }

  async reflog(signal?: AbortSignal) {
    let raw: string;
    try {
      raw = await this.run(['reflog', '--no-show-signature', '-n', '200', '--date=relative', '--format=%H%x00%gd%x00%an%x00%gs', 'HEAD'], undefined, signal);
    } catch (error) {
      await this.unbornHead(error, signal);
      return [];
    }
    const entries = parseReflog(raw);
    if (!entries.length) return [];
    const tips = [...new Set(entries.map(entry => entry.hash))];
    const lost = new Set((await this.run(['rev-list', ...tips, '--not', '--branches', '--remotes', '--tags', '--'], undefined, signal)).split('\n'));
    return entries.map(entry => ({ ...entry, unreachable: lost.has(entry.hash) }));
  }

  async checkoutRecovery(hash: string, branch?: string) {
    if (branch !== undefined) await this.validateBranch(branch);
    await this.run(['checkout', ...(branch ? ['-b', branch] : ['--detach']), await this.revision(hash), '--']);
  }

  async worktrees(signal?: AbortSignal, refsReady?: Promise<Ref[]>) {
    const trees = parseWorktrees(await this.run(['worktree', 'list', '--porcelain', '-z'], undefined, signal));
    if (trees.length < 2) return trees;
    await refsReady;
    if (!this.refIndex) return trees;
    const dated = await Promise.all(trees.map(async tree => {
      const time = tree.head && this.refIndex?.get(tree.head)?.find(ref => ref.commitTime !== undefined)?.commitTime;
      if (typeof time === 'number') return { tree, time };
      const fallback = await worktreeGitDir(tree.path).then(dir => stat(resolve(dir, 'HEAD'))).catch(() => undefined);
      return { tree, time: fallback?.mtimeMs ?? 0 };
    }));
    return dated.sort((a, b) => b.time - a.time).map(item => item.tree);
  }

  async addWorktree(path: string, branch: string, create: boolean) {
    if (!isAbsolute(path) || !branch || branch.startsWith('-')) throw new Error(t('Invalid worktree path or branch'));
    await this.run(['check-ref-format', 'refs/heads/' + branch]);
    if (!create) await this.run(['show-ref', '--verify', '--quiet', 'refs/heads/' + branch]);
    await this.run(['worktree', 'add', ...(create ? ['-b', branch, '--', path, 'HEAD'] : ['--', path, branch])]);
  }

  async changeWorktree(path: string, action: 'lock' | 'unlock' | 'remove') {
    if (!isAbsolute(path) || !['lock', 'unlock', 'remove'].includes(action)) throw new Error(t('Invalid worktree action'));
    await this.run(['worktree', action, '--', path]);
  }

  async submodules(signal?: AbortSignal) {
    if (!await access(resolve(this.repository, '.gitmodules')).then(() => true, () => false)) return [];
    return parseSubmodules(await this.run(['submodule', 'status'], undefined, signal));
  }

  async changeSubmodule(path: string, action: 'update' | 'sync') {
    const args = action === 'update' ? ['update', '--init', '--recursive'] : ['sync'];
    await this.run(['submodule', ...args, '--', ...this.paths([path])]);
  }

  async unmergedPaths(signal?: AbortSignal) {
    const raw = await this.run(['ls-files', '--unmerged', '-z', '--'], undefined, signal);
    return [...new Set(raw.split('\0').filter(Boolean).map(row => row.slice(row.indexOf('\t') + 1)))];
  }

  async mergeIndex(path: string, signal?: AbortSignal) {
    return this.run(['ls-files', '-u', '-z', '--', ...this.paths([path])], undefined, signal);
  }

  async mergeStages(path: string, signal?: AbortSignal) {
    const index = await this.mergeIndex(path, signal);
    const entries = index.split('\0').filter(Boolean);
    if (!entries.length || entries.some(e => !/^100(644|755) /.test(e) || e.slice(e.indexOf('\t') + 1) !== path))
      throw new Error(t('Expected an unmerged regular file.'));
    const stages = entries.map(entry => entry.slice(0, entry.indexOf('\t')).split(' '));
    const input = stages.map(([, hash]) => hash + '\n').join('');
    const blobs = await runGit(this.repository, ['cat-file', '--batch'], { input, signal });
    const text: (string | null)[] = [null, null, null];
    let offset = 0;
    for (const [, hash, stage] of stages) {
      const end = blobs.indexOf(10, offset);
      const [id, type, size] = blobs.toString('ascii', offset, end).split(' ');
      offset = end + 1 + Number(size);
      if (id !== hash || type !== 'blob' || blobs[offset] !== 10) throw new Error(t('Expected an unmerged regular file.'));
      const value = blobs.toString('utf8', end + 1, offset++);
      if (/[\0\uFFFD]/.test(value)) throw new Error(t('The merge tool requires UTF-8 text.'));
      text[Number(stage) - 1] = value;
    }
    const [base, left, right] = text;
    return { index, base, left, right };
  }

  async bisectState(directory?: string, signal?: AbortSignal) {
    const dir = directory ?? resolve(this.repository, await this.gitDirectory(signal));
    const [started, raw] = await Promise.all([
      access(resolve(dir, 'BISECT_START')).then(() => true, () => false),
      this.run(['for-each-ref', '--format=%(refname:strip=2) %(objectname)', 'refs/bisect/'], undefined, signal)
    ]);
    const marks = new Map<string, 'bad' | 'good'>();
    for (const line of raw.split('\n')) {
      const [name, hash] = line.split(' ');
      if (name === 'bad') marks.set(hash, 'bad');
      else if (name.startsWith('good-')) marks.set(hash, 'good');
    }
    return { active: started || !!raw, marks };
  }

  bisectProgress(signal?: AbortSignal) {
    return this.run(['rev-list', '--bisect-vars', '--bisect'], undefined, signal);
  }

  async bisect(action: BisectAction, value?: string, signal?: AbortSignal) {
    if (!['start', 'good', 'bad', 'skip', 'run', 'reset'].includes(action)) throw new Error(t('Invalid bisect action'));
    const args = ['bisect', action];
    if (action === 'run') {
      if (!value?.trim()) throw new Error(t('Enter a test command'));
      args.push(...bisectCommand(value));
    } else if (value !== undefined) {
      if (!['good', 'bad', 'skip'].includes(action)) throw new Error(t('Invalid bisect target'));
      args.push(await this.revision(value));
    }
    let output = '';
    try {
      await this.run(args, undefined, signal, chunk => {
        output = (output + chunk).slice(-65536);
        return false;
      });
    } catch (error) {
      if (error instanceof GitError && output.trim()) throw new Error([error.stderr.trim(), output.trim()].filter(Boolean).join('\n'));
      throw error;
    }
    return output;
  }

  async resolveOperation(operation: 'rebase' | 'merge' | 'cherry-pick' | 'revert', action: 'continue' | 'skip' | 'abort'): Promise<void> {
    if (!['rebase', 'merge', 'cherry-pick', 'revert'].includes(operation) || !['continue', 'skip', 'abort'].includes(action))
      throw new Error(t('Invalid Git operation'));
    await this.run(['-c', 'core.editor=true', operation, '--' + action]);
  }

  async status(includeUntracked = true, signal?: AbortSignal): Promise<StatusEntry[]> {
    const parts = (await this.run(['--no-optional-locks', 'status', '--porcelain=v1', '-z', includeUntracked ? '--untracked-files=all' : '--untracked-files=no'], undefined, signal)).split('\0');
    const entries: StatusEntry[] = [];
    for (let i = 0; i < parts.length && parts[i]; i++) {
      const item = parts[i];
      const entry: StatusEntry = { index: item[0], workingTree: item[1], path: item.slice(3) };
      if (item[0] === 'R' || item[0] === 'C' || item[1] === 'R' || item[1] === 'C') entry.originalPath = parts[++i];
      entries.push(entry);
    }
    return entries;
  }

  /** Compare commits as `from..to`; omit `from` to compare a commit with its first parent (or the empty tree). */
  async diff(to: string, from?: string, options: DiffOptions = {}) {
    const { signal } = options;
    const target = await this.revision(to, signal);
    const parents = from === undefined ? (await this.run(['rev-list', '--parents', '-n', '1', target, '--'], undefined, signal)).trim().split(' ') : [];
    const base = from === undefined ? parents[1] : await this.revision(from, signal);
    return this.diffResolved(target, base, options);
  }

  private async diffResolved(target: string, base: string | undefined, { signal, patch: includePatch }: DiffOptions): Promise<DiffData> {
    const common = base ? [base, target] : ['--root', target];
    const command = base ? 'diff' : 'diff-tree';
    const prefix = base ? [] : ['--no-commit-id', '-r'];
    const [names, patch] = await Promise.all([
      this.run(['diff-tree', '--no-commit-id', '-r', '--no-ext-diff', '--no-textconv', '-M', '-l200', '--name-status', '-z', ...common, '--'], undefined, signal),
      includePatch === false ? '' : this.diffPreview([command, ...prefix, '--no-ext-diff', '--no-textconv', '-M', '--binary', '-p', ...common, '--'], signal),
    ]);
    const parts = names.split('\0');
    const files: FileChange[] = [];
    for (let i = 0; i < parts.length && parts[i];) {
      const status = parts[i++];
      if (status.startsWith('R') || status.startsWith('C')) {
        const originalPath = parts[i++];
        files.push({ status, originalPath, path: parts[i++] });
      } else files.push({ status, path: parts[i++] });
    }
    return { files, patch };
  }

  async commitSignature(hash: string, signal: AbortSignal) {
    if (!isHash(hash)) throw new Error(t('Invalid revision'));
    const raw = await this.run(['cat-file', 'commit', hash], undefined, signal);
    if (!/^gpgsig(-sha256)? /m.test(raw.split('\n\n', 1)[0])) return;
    const [status, signer, key] = (await this.run(['show', '-s', '--no-show-signature', '--format=format:%G?%x00%GS%x00%GK', hash, '--'], undefined, signal)).split('\0');
    return { status: status === 'N' ? 'E' : status, signer, key };
  }

  async commitDetails(revision: string, verifySignature = false, options: DiffOptions & { refs?: boolean; compare?: string } = {}): Promise<CommitDetails> {
    const { signal } = options;
    const hash = isHash(revision) ? revision : await this.revision(revision, signal);
    // Git runs the configured verifier even for one %G placeholder.
    const signatureFields = verifySignature ? '%G?%x00%GS%x00%GK' : '%x00%x00';
    const metadata = this.run(['show', '-s', '--no-show-signature', `--format=format:%H%x00%P%x00%an%x00%ae%x00%aI%x00%s%x00%b%x00${signatureFields}%x00%cn%x00%ce%x00%cI`, `${hash}^{commit}`, '--'], undefined, signal)
      .then(raw => raw.split('\0'));
    const [fields, refs, diff] = await Promise.all([
      metadata,
      options.refs === false ? [] : this.directRefs(hash, signal),
      metadata.then(async data => {
        const base = options.compare === undefined ? data[1].split(' ')[0] : isHash(options.compare) ? options.compare : await this.revision(options.compare, signal);
        return this.diffResolved(hash, base, options);
      })
    ]);
    const [id, parents, author, email, date, subject, body, status, signer, key, committerName, committerEmail, committerDate] = fields;
    const parentHashes = parents ? parents.split(' ') : [];
    // Git also reports N when it cannot run the verification (no SSH allowedSignersFile, no gpg), so check the commit itself.
    const unverified = verifySignature && status === 'N' && /^gpgsig(-sha256)? /m.test((await this.run(['cat-file', 'commit', hash], undefined, signal)).split('\n\n', 1)[0]);
    return { hash: id, parents: parentHashes, author, email, date, committer: { name: committerName, email: committerEmail, date: committerDate }, subject, body, refs, diff, signature: { status: unverified ? 'E' : status, signer, key } };
  }

  /** UTF-8 content of a repository-relative path at a commit. */
  async content(revision: string, path: string): Promise<string> {
    this.paths([path]);
    return this.run(['cat-file', 'blob', `${await this.revision(revision)}:${path}`]);
  }

  async fileHistory(path: string, revision?: string, range?: [number, number], signal?: AbortSignal, limit = 100, skip = 0) {
    this.paths([path]);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 250 || !Number.isSafeInteger(skip) || skip < 0) throw new Error(t('Invalid pagination'));
    // Git skips rename detection for --follow --skip. Sequential file pages use the lookahead as their next starting point.
    const offset = range ? 0 : skip;
    const args = ['log', `--max-count=${offset + limit + 1}`, `--skip=${skip - offset}`, '--no-show-signature', '--no-color', '--no-ext-diff', '--no-textconv',
      '--format=%x00%H%x00%P%x00%an%x00%aI%x00%s%x00'];
    if (range) {
      if (!range.every(Number.isSafeInteger) || range[0] < 1 || range[1] < range[0]) throw new Error(t('Invalid selection'));
      args.push('-L', range.join(',') + ':' + path);
    } else args.push('--follow', '--name-status', '-z');
    if (revision) args.push(await this.revision(revision, signal));
    if (!range) args.push('--', path);
    let output: string;
    let truncated = false;
    try { output = range ? await this.diffPreview(args, signal, () => { truncated = true; }) : await this.run(args, undefined, signal); }
    catch (error) {
      if (revision) throw error;
      await this.unbornHead(error, signal);
      return { commits: [], truncated, hasMore: false };
    }
    const fields = output.split('\0');
    const result: HistoryCommit[] = [];
    for (let i = 1; i + 5 < fields.length;) {
      const hash = fields[i++], parents = fields[i++].split(' ').filter(Boolean);
      const author = fields[i++], date = fields[i++], subject = fields[i++];
      if (range) {
        result.push({ hash, parents, author, date, subject, path, patch: fields[i++] });
      } else {
        i++; // -z terminator after the pretty format
        const status = fields[i++].trim();
        const previousPath = /^[RC]/.test(status) ? fields[i++] : undefined;
        result.push({ hash, parents, author, date, subject, previousPath, path: fields[i++] });
        i++; // leading NUL of the next record
      }
    }
    const next = result[offset + limit];
    // A large selection patch can consume the byte budget before the lookahead.
    const hasMore = !!next || (truncated && result.length > 0 && !!(await this.run(
      ['log', '--max-count=1', `--skip=${skip + result.length}`, '--no-patch', ...args.slice(3)], undefined, signal)));
    return { commits: result.slice(offset, offset + limit), truncated, hasMore, next: range ? undefined : next };
  }

  /** Unified diff for one file against the first parent, including root commits. */
  async fileHistoryDiff(revision: string, path: string, previousPath?: string, signal?: AbortSignal): Promise<string> {
    this.paths(previousPath === undefined ? [path] : [path, previousPath]);
    const hash = await this.revision(revision, signal);
    return this.diffPreview(['diff-tree', '--root', '-m', '--first-parent', '--no-commit-id', '-r', '--no-ext-diff', '--no-textconv', '--no-color', '-p', '-M', '-l200', hash, '--', path, ...(previousPath ? [previousPath] : [])], signal);
  }

  async restoreFile(revision: string, path: string): Promise<void> {
    this.paths([path]);
    await this.run(['checkout', await this.revision(revision), '--', path]);
  }

  async recentMessages(limit = 30, signal?: AbortSignal) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error(t('Invalid message count'));
    const raw = await this.run(['log', '--no-show-signature', '-z', '-n', String(limit), '--format=%B'], undefined, signal);
    return raw.split('\0').map(value => value.trimEnd()).filter(Boolean);
  }

  async bulkChanges(action: BulkAction, folder: string) {
    const unborn = action === 'unstage' && !await this.headHash();
    await this.run(bulkArguments(action, folder, unborn));
  }

  async stageChanges(paths: string[], includeNew: boolean) {
    if (!includeNew) {
      // VS Code can put untracked files in Changes. Git add -u rejects their pathspecs.
      const tracked = new Set((await this.status(false)).map(entry => entry.path));
      paths = paths.filter(path => tracked.has(path));
      if (!paths.length) return;
    }
    await this.run(['add', includeNew ? '-A' : '-u', '--pathspec-from-file=-', '--pathspec-file-nul'],
      this.paths(paths).join('\0') + '\0');
  }

  async headHash() {
    try { return await this.revision('HEAD'); }
    catch (error) { await this.unbornHead(error); return ''; }
  }

  async unstageChanges(paths: string[]) {
    await this.run(['reset', '-q', '--', ...this.paths(paths)]);
  }

  async discardWorkingChanges(paths: string[]) {
    await this.run(['restore', '--worktree', '--', ...this.paths(paths)]);
  }

  async restoreChange(paths: string[]) {
    await this.run(['restore', '--source=HEAD', '--staged', '--worktree', '--', ...this.paths(paths)]);
  }

  async unstageAddition(path: string) {
    await this.run(['rm', '--cached', '-f', '--', ...this.paths([path])]);
  }

  // Isolate checks and hooks from unchecked staged changes. Never reset the entire index.
  async commitSelection(paths: string[], message: string, options: CommitOptions,
    checks: (index: GitService, files: string[]) => Promise<boolean>, fromIndex = false) {
    const selected = new Set(this.paths(paths));
    const head = await this.headHash();
    const before = await this.stagedTree();
    const merging = await access(resolve(this.repository, await this.gitDirectory(), 'MERGE_HEAD')).then(() => true, () => false);
    if (merging && (await this.stagedFiles()).some(file => !selected.has(file)))
      throw new Error(t('Include all staged merge changes before completing the merge.'));
    const folder = await mkdtemp(resolve(tmpdir(), 'igg-index-'));
    try {
      const index = new GitService(this.repository, resolve(folder, 'index'));
      await index.run(['read-tree', fromIndex ? before : head || '--empty']);
      if (!fromIndex) await index.stageChanges([...selected], true);
      const files = await index.stagedFiles();
      if (!files.length) throw new Error(t('The selected files have no changes to commit.'));
      if (files.some(file => !selected.has(file))) throw new Error(t('The selection changed. Refresh and retry.'));
      if (!await checks(index, files)) return false;
      if (head !== await this.headHash() || before !== await this.stagedTree())
        throw new Error(t('HEAD or the index changed during checks. Review and retry.'));
      await index.commitIndex(message, options);
      try {
        if (before !== await this.stagedTree()) throw new Error(t('The index changed during the commit.'));
        await this.run(['reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul', 'HEAD'], files.join('\0') + '\0');
      } catch (error) {
        throw new Error(t('Commit succeeded. Review the index before continuing. {0}', String(error)));
      }
      return true;
    } finally { await rm(folder, { recursive: true, force: true, maxRetries: 3 }); }
  }

  async stagedTree() {
    return (await this.run(['write-tree'])).trim();
  }

  async stagedFiles() {
    const files = await this.run(['diff', '--cached', '--no-renames', '--name-only', '-z', '--']);
    return files.split('\0').filter(Boolean);
  }

  async stagedTextFiles() {
    const stats = await this.run(['diff', '--cached', '--no-renames', '--no-textconv', '--numstat', '-z', '--diff-filter=AM', '--']);
    return new Set(stats.split('\0').filter(line => /^\d+\t\d+\t/.test(line)).map(line => line.replace(/^\d+\t\d+\t/, '')));
  }

  async stagedPatch() {
    return this.run(['diff', '--cached', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', '--']);
  }

  async commitIndex(message: string, options: CommitOptions, messageOnly = false) {
    if (!message.trim() || message.includes('\0')) throw new Error(t('Enter a commit message.'));
    const args = commitArguments(options);
    // Exclude anything staged while the user was editing a message-only commit.
    if (messageOnly) args.push('--only', '--allow-empty');
    await this.run(args, message);
  }

  async remoteNames() {
    return (await this.run(['remote'])).split('\n').filter(Boolean);
  }

  async publishBranch(branch: string, chooseRemote: (names: string[]) => PromiseLike<string | undefined>) {
    if (!isArgument(branch)) throw new Error(t('Invalid branch'));
    const names = await this.remoteNames();
    if (!names.length) throw new Error(t('Configure a remote before publishing a branch.'));
    const ref = 'refs/heads/' + branch;
    const configured = (await this.run(['for-each-ref', '--format=%(push:remotename)', ref])).trim();
    const remote = configured || (names.includes('origin') ? 'origin' : names.length === 1 ? names[0] : await chooseRemote(names));
    if (!remote) return;
    if (!isArgument(remote) || !names.includes(remote)) throw new Error(t('Invalid push destination'));
    const current = await this.trackingBranch();
    if (branch !== current.branch || current.upstream) throw new Error(t('The branch or upstream changed. Refresh and retry.'));
    await this.run(['push', '-u', '--', remote, ref]);
  }

  async pushDestination(remote?: string, local?: string) {
    const branch = local ? 'refs/heads/' + local : (await this.run(['symbolic-ref', '--quiet', 'HEAD'])).trim();
    if (remote) return { remote, ref: branch };
    const rows = await this.run(['for-each-ref', '--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)', branch]);
    const [, name, ref] = rows.split('\n').find(row => row.startsWith(branch + '\0'))?.split('\0') ?? [];
    return name && ref ? { remote: name, ref } : undefined;
  }

  async replayArgs(action: 'cherryPick' | 'revert', hash: string) {
    if (!isHash(hash)) throw new Error(t('Invalid revision'));
    const parents = (await this.run(['rev-list', '--parents', '-n', '1', hash])).trim().split(' ');
    return [...(action === 'revert' ? ['revert', '--no-edit'] : ['cherry-pick']), ...(parents.length > 2 ? ['-m', '1'] : []), hash];
  }

  async pushCommit(destination: { remote: string; ref: string }, forceWithLeaseFrom?: string) {
    if (forceWithLeaseFrom !== undefined) await this.validateBranch(forceWithLeaseFrom);
    if (!isArgument(destination.remote) || !(await this.remoteNames()).includes(destination.remote)
      || !destination.ref.startsWith('refs/heads/')) throw new Error(t('Invalid push destination'));
    await this.run(['check-ref-format', destination.ref]);
    const source = forceWithLeaseFrom ? 'refs/heads/' + forceWithLeaseFrom : 'HEAD';
    const flags: string[] = [];
    if (forceWithLeaseFrom) {
      flags.push('--force-with-lease');
      const version = /^git version (\d+)\.(\d+)/.exec(await this.run(['--version']));
      if (!version || +version[1] > 2 || (+version[1] === 2 && +version[2] >= 30)) flags.push('--force-if-includes');
    }
    await this.run(['push', ...flags, '--', destination.remote, source + ':' + destination.ref]);
  }

  async trackingBranch(): Promise<{ branch: string; upstream: string }> {
    const branch = (await this.run(['branch', '--show-current'])).trim();
    if (!branch) return { branch, upstream: '' };
    const ref = `refs/heads/${branch}`;
    const refs = await this.run(['for-each-ref', '--format=%(refname)%09%(upstream)', ref]);
    const match = refs.split('\n').find(line => line.startsWith(ref + '\t'));
    return { branch, upstream: match?.split('\t')[1].trim() ?? '' };
  }

  // Git can exit successfully with unmerged index entries after applying its
  // autostash. Check the index instead of matching translated Git diagnostics.
  private async integrationResult(autoStash: boolean): Promise<'autostash-conflict' | void> {
    if (autoStash && await this.run(['ls-files', '--unmerged'])) return 'autostash-conflict';
  }

  async pullUpstream(strategy: string, autoStash = true): Promise<'autostash-conflict' | void> {
    await this.run(updateProjectArgs(strategy, autoStash));
    return this.integrationResult(autoStash);
  }

  private async integrationTarget(target: string) {
    const hash = await this.revision(target);
    return /^refs\/(heads|remotes)\//.test(target) ? target : hash;
  }

  async rebaseBranch(target: string, autoStash = true): Promise<'autostash-conflict' | void> {
    await this.run(['rebase', autoStashFlag(autoStash), await this.integrationTarget(target)]);
    return this.integrationResult(autoStash);
  }

  /** Human-readable `git stash list` lines, newest first. */
  async stashes(signal?: AbortSignal): Promise<string[]> {
    return (await this.run(['stash', 'list', '--no-show-signature'], undefined, signal)).split('\n').filter(Boolean);
  }

  async hasLocalBranch(name: string): Promise<boolean> {
    try {
      await this.run(['show-ref', '--verify', '--quiet', 'refs/heads/' + name]);
      return true;
    } catch (error) {
      if (error instanceof GitError && error.code === 1) return false;
      throw error;
    }
  }

  private async validateBranch(name: string): Promise<void> {
    if (!isArgument(name) || (await this.run(['check-ref-format', '--branch', name])).trim() !== name) throw new Error(t('Invalid branch'));
  }

  async checkoutRef(ref: string, localName?: string): Promise<void> {
    const match = /^refs\/(heads|remotes|tags)\/(.+)$/.exec(ref);
    if (!match || match[2].startsWith('-')) throw new Error(t('Invalid checkout ref'));
    const [, kind, name] = match;
    // Refuse stale sidebar entries rather than resolving a tag, commit or file of the same name.
    await this.run(['show-ref', '--verify', ref]);
    if (kind === 'remotes') {
      localName ??= name.slice(name.indexOf('/') + 1);
      await this.validateBranch(localName);
      await this.run(['checkout', '-b', localName, '--track', ref]);
    } else {
      await this.run(['checkout', kind === 'heads' ? name : ref, '--']);
    }
  }

  /** Destructive operations require confirmation by the caller before invoking this method.
   * fetch/push/pull accept a configured remote name or an empty string for Git's default.
   * stash accepts an optional message as target; stash operations accept stash@{n} or empty for the latest.
   * createBranch/createTag use target as the starting commit and extra as the new name.
   */
  async action(action: string, target: string, extra?: string): Promise<void> {
    this.refIndex = undefined;
    const tag = async (name: string) => {
      if (!isArgument(name)) throw new Error(t('Invalid tag'));
      await this.run(['check-ref-format', `refs/tags/${name}`]);
    };
    switch (action) {
      case 'checkout': {
        if (!isArgument(target)) throw new Error(t('Invalid target'));
        if (target.startsWith('refs/')) return this.checkoutRef(target, extra);
        if (await this.hasLocalBranch(target)) return this.checkoutRef('refs/heads/' + target);
        if (!/^[a-f0-9]{7,64}$/i.test(target)) {
          const ref = (await this.run(['rev-parse', '--verify', '--symbolic-full-name', '--end-of-options', target])).trim();
          return this.checkoutRef(ref, extra);
        }
        // Only explicit commit checkout from the log should resolve a detached revision.
        await this.revision(target);
        await this.run(['switch', '--detach', '--', target]);
        return;
      }
      case 'rebase':
        await this.rebaseBranch(target);
        return;
      case 'merge':
        await this.run(['merge', await this.integrationTarget(target)]);
        return;
      case 'cherryPick': case 'revert': case 'reset': {
        const hash = await this.revision(target);
        if (action === 'reset') {
          if (!extra || !['soft', 'mixed', 'hard'].includes(extra)) throw new Error(t('Invalid reset mode'));
          await this.run(['reset', `--${extra}`, hash]);
        } else {
          await this.run(await this.replayArgs(action, hash));
        }
        return;
      }
      case 'createBranch': {
        await this.validateBranch(extra || '');
        if (!isArgument(target)) throw new Error(t('Invalid revision'));
        const hash = await this.revision(target);
        const remote = target.includes('/') && (await this.run(['rev-parse', '--verify', '--symbolic-full-name', '--end-of-options', target])).trim();
        const tracking = remote && remote.startsWith('refs/remotes/') ? remote : undefined;
        const repository = await getGitRepository(this.repository);
        if (repository) await repository.createBranch(extra!, !!tracking, tracking ?? hash);
        else await this.run(['branch', ...(tracking ? ['--track'] : []), '--', extra!, tracking ?? hash]);
        return;
      }
      case 'createTag': {
        await tag(extra || '');
        const hash = await this.revision(target);
        await this.run(['tag', '--', extra!, hash]);
        return;
      }
      case 'deleteBranch': {
        await this.validateBranch(target);
        await this.run(['branch', extra === 'force' ? '-D' : '-d', '--', target]);
        return;
      }
      case 'deleteTag': {
        await tag(target);
        const repository = await getGitRepository(this.repository);
        if (repository) await repository.deleteTag(target);
        else await this.run(['tag', '-d', '--', target]);
        return;
      }
      case 'stashApply': case 'stashPop': case 'stashDrop':
        if (target && !/^stash@\{[0-9]+\}$/.test(target)) throw new Error(t('Invalid stash'));
        {
          const repository = await getGitRepository(this.repository);
          const index = target ? Number(target.slice(7, -1)) : undefined;
          if (repository) {
            if (action === 'stashApply') await repository.applyStash(index);
            else if (action === 'stashPop') await repository.popStash(index);
            else await repository.dropStash(index);
            return;
          }
        }
        await this.run(['stash', action.slice(5).toLowerCase(), ...(target ? [target] : [])]);
        return;
      case 'stash':
        {
          const repository = await getGitRepository(this.repository);
          if (repository) { await repository.createStash(target ? { message: target } : undefined); return; }
        }
        await this.run(['stash', 'push', ...(target ? ['-m', target] : [])]);
        return;
      case 'fetch': case 'push': case 'pull': {
        const repository = await getGitRepository(this.repository);
        if (repository && !target) { await repository[action](); return; }
        if (target) {
          if (target.startsWith('-') || target.includes('\0') || !(await this.run(['remote'])).split('\n').includes(target)) throw new Error(t('Invalid remote'));
          await this.run([action, '--', target]);
        } else await this.run([action]);
        return;
      }
      default: throw new Error(t('Unsupported action'));
    }
  }

  /** Whether a local branch is contained in HEAD. Independent of the language of Git's messages. */
  async isMerged(branch: string): Promise<boolean> {
    try { await this.run(['merge-base', '--is-ancestor', `refs/heads/${branch}`, 'HEAD']); return true; }
    catch (error) {
      if (error instanceof GitError && error.code === 1) return false;
      throw error;
    }
  }

  async stage(paths: string[]): Promise<void> { await this.run(['add', '--', ...this.paths(paths)]); }
  async unstage(paths: string[]): Promise<void> {
    const valid = this.paths(paths);
    try { await this.revision('HEAD'); }
    catch (error) {
      await this.unbornHead(error);
      await this.run(['rm', '--cached', '-r', '--ignore-unmatch', '--', ...valid]);
      return;
    }
    await this.run(['restore', '--staged', '--', ...valid]);
  }
  async commit(message: string): Promise<void> {
    if (!message || message.includes('\0')) throw new Error(t('Invalid commit message'));
    await this.run(['commit', '-F', '-'], message);
  }
  async createBranch(name: string): Promise<void> {
    await this.validateBranch(name);
    await this.run(['branch', '--', name]);
  }
  async switchBranch(name: string): Promise<void> {
    await this.validateBranch(name);
    await this.run(['switch', '--', name]);
  }
}
