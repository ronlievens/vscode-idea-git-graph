import { access, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { commitArguments, CommitOptions } from './commitOptions';
import { isAbsolute, resolve } from 'node:path';
import { parseReflog, parseSubmodules, parseWorktrees } from './repositoryInfo';
import { GitError, runGit } from './gitProcess';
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
  signal?: AbortSignal;
  limit?: number;
  skip?: number;
  revision?: string;
  exclude?: string;
  all?: boolean;
  author?: string;
  since?: string;
  until?: string;
  path?: string;
  text?: string;
  regex?: boolean;
  caseSensitive?: boolean;
}

export interface Ref { hasUpstream?: boolean; name: string; hash: string; head: boolean; }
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

export class GitService {
  readonly repository: string;
  constructor(repository: string, private readonly indexFile?: string) {
    if (!repository || repository.includes('\0')) throw new Error(t('Invalid repository path'));
    this.repository = repository;
  }

  private async run(args: string[], input?: string, signal?: AbortSignal, consume?: (chunk: string) => boolean): Promise<string> {
    const env = {
      ...(this.indexFile ? { GIT_INDEX_FILE: this.indexFile } : {}),
      ...(args[0] === 'bisect' ? { LC_ALL: 'C' } : {})
    };
    return (await runGit(this.repository, args, { input, signal, consume, env })).toString('utf8');
  }

  async revision(value: string, signal?: AbortSignal) {
    if (!isArgument(value)) throw new Error(t('Invalid revision'));
    const hash = (await this.run(['rev-parse', '--verify', '--end-of-options', `${value}^{commit}`], undefined, signal)).trim();
    if (!isHash(hash)) throw new Error(t('Invalid revision'));
    return hash;
  }

  // Some Git versions peel just one tag level. Resolve the remaining
  // objects in one batch, even when thousands of nested tags are present.
  private async peelNested(tags: Ref[], signal?: AbortSignal) {
    if (!tags.length) return;
    const input = tags.map(tag => tag.hash + '^{}\n').join('');
    const hashes = (await this.run(['cat-file', '--batch-check=%(objectname)'], input, signal)).trim().split('\n');
    tags.forEach((tag, i) => {
      if (!isHash(hashes[i])) throw new Error(t('Invalid tag object'));
      tag.hash = hashes[i];
    });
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

  /** Newest first. text searches commit messages and hash prefixes, case-insensitively. */
  async log(options: LogOptions = {}): Promise<Commit[]> {
    options.signal?.throwIfAborted();
    const { limit = 100, skip = 0 } = options;
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(skip) || skip < 0) throw new Error(t('Invalid pagination'));
    if (options.revision && options.all) throw new Error(t('revision and all are mutually exclusive'));
    const hashSearch = !!options.text && !options.regex && /^[0-9a-f]+$/i.test(options.text);
    const args = ['log', '--no-show-signature', '-z', `--format=tformat:%H%x00%P%x00%an%x00%aI%x00%s${hashSearch ? '%x00%B' : ''}`];
    if (!hashSearch) args.push(`--max-count=${limit}`, `--skip=${skip}`);
    if (options.text && !hashSearch) args.push(options.regex ? '--extended-regexp' : '--fixed-strings', ...(options.caseSensitive ? [] : ['--regexp-ignore-case']), `--grep=${options.text}`);
    if (options.author !== undefined) args.push(`--author=${options.author}`);
    if (options.since !== undefined) args.push(`--since=${options.since}`);
    if (options.until !== undefined) args.push(`--until=${options.until}`);
    if (options.all) args.push('--all');
    else if (options.revision) {
      if (!isArgument(options.revision)) throw new Error(t('Invalid revision'));
      args.push('--end-of-options', `${options.revision}^{commit}`);
    } else {
      try { args.push(await this.revision('HEAD', options.signal)); }
      catch (error) {
        await this.unbornHead(error, options.signal);
        return [];
      }
    }
    if (options.exclude !== undefined) {
      if (!isHash(options.exclude)) throw new Error(t('Invalid excluded commit'));
      args.push('^' + options.exclude);
    }
    args.push('--');
    if (options.path !== undefined) args.push(...this.paths([options.path]));
    // Hex searches match either a hash prefix or message text. Git cannot limit
    // these itself, so stream NUL-terminated records and stop at the page boundary.
    const commits: Commit[] = [];
    const query = options.caseSensitive ? options.text : options.text?.toLowerCase();
    let matched = 0;
    let pending = '';
    const width = hashSearch ? 6 : 5;
    await this.run(args, undefined, options.signal, chunk => {
      const fields = (pending + chunk).split('\0');
      let i = 0;
      for (; i + width < fields.length; i += width) {
        if (hashSearch) {
          const message = options.caseSensitive ? fields[i + 5] : fields[i + 5].toLowerCase();
          if (!fields[i].startsWith(query!) && !message.includes(query!)) continue;
          if (matched++ < skip) continue;
        }
        commits.push({ hash: fields[i], parents: fields[i + 1] ? fields[i + 1].split(' ') : [], author: fields[i + 2], date: fields[i + 3], subject: fields[i + 4] });
        if (hashSearch && commits.length === limit) return true;
      }
      pending = fields.slice(i).join('\0');
      return false;
    });
    return commits;
  }

  /** Local branches, remote branches and tags, ordered by target commit date. */
  async refs(signal?: AbortSignal): Promise<Ref[]> {
    const raw = await this.run(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(HEAD)%00%(committerdate:unix)%00%(*committerdate:unix)%00%(*objectname)%00%(symref)%00%(*objecttype)%00%(upstream:remotename)', 'refs/heads', 'refs/remotes', 'refs/tags'], undefined, signal);
    const nested: Ref[] = [];
    const items = raw.split('\n').filter(Boolean).map(line => {
      const [name, hash, head, date, peeledDate, peeledHash, symref, peeledType, remote] = line.split('\0');
      const ref: Ref = { name, hash: peeledHash || hash, head: head === '*' };
      if (remote && remote !== '.') ref.hasUpstream = true;
      if (peeledType === 'tag') nested.push(ref);
      return { ref, date: Number(peeledDate || date) || 0, symref };
    });
    await this.peelNested(nested, signal);
    return items.filter(item => !item.ref.name.startsWith('refs/remotes/') || !item.symref)
      .sort((a, b) => b.date - a.date || a.ref.name.localeCompare(b.ref.name)).map(item => item.ref);
  }

  async gitDirectory(signal?: AbortSignal): Promise<string> {
    return (await this.run(['rev-parse', '--git-dir'], undefined, signal)).replace(/\r?\n$/, '');
  }

  async compareCurrent(ref: string) {
    return this.run(['diff', '--no-ext-diff', '--no-textconv', '--no-color', 'HEAD...' + await this.revision(ref), '--']);
  }

  async reflog() {
    let raw: string;
    try {
      raw = await this.run(['reflog', '--no-show-signature', '-n', '200', '--date=relative', '--format=%H%x00%gd%x00%an%x00%gs', 'HEAD']);
    } catch (error) {
      await this.unbornHead(error);
      return [];
    }
    const entries = parseReflog(raw);
    if (!entries.length) return [];
    const tips = [...new Set(entries.map(entry => entry.hash))];
    const lost = new Set((await this.run(['rev-list', ...tips, '--not', '--branches', '--remotes', '--tags', '--'])).split('\n'));
    return entries.map(entry => ({ ...entry, unreachable: lost.has(entry.hash) }));
  }

  async checkoutRecovery(hash: string, branch?: string) {
    if (branch !== undefined) await this.validateBranch(branch);
    await this.run(['checkout', ...(branch ? ['-b', branch] : ['--detach']), await this.revision(hash), '--']);
  }

  async worktrees(signal?: AbortSignal) {
    return parseWorktrees(await this.run(['worktree', 'list', '--porcelain', '-z'], undefined, signal));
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
    const [base, left, right] = await Promise.all([1, 2, 3].map(async stage => {
      if (!entries.some(e => e.split('\t')[0].endsWith(' ' + stage))) return null;
      const text = await this.run(['cat-file', 'blob', ':' + stage + ':' + path], undefined, signal);
      if (/[\0\uFFFD]/.test(text)) throw new Error(t('The merge tool requires UTF-8 text.'));
      return text;
    }));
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

  async bisect(action: BisectAction, value?: string) {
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
      await this.run(args, undefined, undefined, chunk => {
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
    return this.diffResolved(target, from, options);
  }

  private async diffResolved(target: string, from: string | undefined, { signal, patch: includePatch }: DiffOptions): Promise<DiffData> {
    const parents = from === undefined ? (await this.run(['rev-list', '--parents', '-n', '1', target, '--'], undefined, signal)).trim().split(' ') : [];
    const base = from === undefined ? parents[1] : await this.revision(from, signal);
    const common = base ? [base, target] : ['--root', target];
    const command = base ? 'diff' : 'diff-tree';
    const prefix = base ? [] : ['--no-commit-id', '-r'];
    const [names, patch] = await Promise.all([
      this.run([command, ...prefix, '--no-ext-diff', '--no-textconv', '-M', '--name-status', '-z', ...common, '--'], undefined, signal),
      includePatch === false ? '' : this.run([command, ...prefix, '--no-ext-diff', '--no-textconv', '-M', '--binary', '-p', ...common, '--'], undefined, signal),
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

  async commitDetails(revision: string, verifySignature = false, options: DiffOptions & { refs?: boolean; compare?: string } = {}): Promise<CommitDetails> {
    const { signal } = options;
    const hash = await this.revision(revision, signal);
    // Git runs the configured verifier even for one %G placeholder.
    const signatureFields = verifySignature ? '%G?%x00%GS%x00%GK' : '%x00%x00';
    const [raw, diff, containing] = await Promise.all([
      this.run(['log', '-1', '--no-show-signature', `--format=format:%H%x00%P%x00%an%x00%ae%x00%aI%x00%s%x00%b%x00${signatureFields}%x00%cn%x00%ce%x00%cI`, hash, '--'], undefined, signal),
      this.diffResolved(hash, options.compare, options),
      options.refs === false ? '' : this.run(['for-each-ref', `--contains=${hash}`, '--format=%(refname)%00%(objectname)%00%(HEAD)%00%(*objectname)%00%(*objecttype)', 'refs/heads', 'refs/remotes', 'refs/tags'], undefined, signal),
    ]);
    const [id, parents, author, email, date, subject, body, status, signer, key, committerName, committerEmail, committerDate] = raw.split('\0');
    const nested: Ref[] = [];
    const refs = containing.split('\n').filter(Boolean).map(line => {
      const [name, hash, head, peeledHash, peeledType] = line.split('\0');
      const ref = { name, hash: peeledHash || hash, head: head === '*' };
      if (peeledType === 'tag') nested.push(ref);
      return ref;
    });
    await this.peelNested(nested, signal);
    // Git also reports N when it cannot run the verification (no SSH allowedSignersFile, no gpg), so check the commit itself.
    const unverified = verifySignature && status === 'N' && /^gpgsig(-sha256)? /m.test((await this.run(['cat-file', 'commit', hash], undefined, signal)).split('\n\n', 1)[0]);
    return { hash: id, parents: parents ? parents.split(' ') : [], author, email, date, committer: { name: committerName, email: committerEmail, date: committerDate }, subject, body, refs, diff, signature: { status: unverified ? 'E' : status, signer, key } };
  }

  /** UTF-8 content of a repository-relative path at a commit. */
  async content(revision: string, path: string): Promise<string> {
    this.paths([path]);
    return this.run(['cat-file', 'blob', `${await this.revision(revision)}:${path}`]);
  }

  async fileHistory(path: string, revision?: string, range?: [number, number], signal?: AbortSignal): Promise<HistoryCommit[]> {
    this.paths([path]);
    const args = ['log', '-500', '--no-show-signature', '--no-color', '--no-ext-diff', '--no-textconv',
      '--format=%x00%H%x00%P%x00%an%x00%aI%x00%s%x00'];
    if (range) {
      if (!range.every(Number.isSafeInteger) || range[0] < 1 || range[1] < range[0]) throw new Error(t('Invalid selection'));
      args.push('-L', range.join(',') + ':' + path);
    } else args.push('--follow', '--name-status', '-z');
    if (revision) args.push(await this.revision(revision, signal));
    if (!range) args.push('--', path);
    let output: string;
    try { output = await this.run(args, undefined, signal); }
    catch (error) {
      if (revision) throw error;
      await this.unbornHead(error, signal);
      return [];
    }
    const fields = output.split('\0');
    const result: HistoryCommit[] = [];
    for (let i = 1; i < fields.length - 1;) {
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
    return result;
  }

  /** Unified diff for one file against the first parent, including root commits. */
  async fileHistoryDiff(revision: string, path: string, previousPath?: string, signal?: AbortSignal): Promise<string> {
    this.paths(previousPath === undefined ? [path] : [path, previousPath]);
    const hash = await this.revision(revision, signal);
    return this.run(['diff-tree', '--root', '-m', '--first-parent', '--no-commit-id', '-r', '--no-ext-diff', '--no-textconv', '--no-color', '-p', '-M', hash, '--', path, ...(previousPath ? [previousPath] : [])], undefined, signal);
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

  async pushCommit(destination: { remote: string; ref: string }, forceWithLeaseFrom?: string) {
    if (forceWithLeaseFrom !== undefined) await this.validateBranch(forceWithLeaseFrom);
    if (!isArgument(destination.remote) || !(await this.remoteNames()).includes(destination.remote)
      || !destination.ref.startsWith('refs/heads/')) throw new Error(t('Invalid push destination'));
    await this.run(['check-ref-format', destination.ref]);
    const source = forceWithLeaseFrom ? 'refs/heads/' + forceWithLeaseFrom : 'HEAD';
    await this.run(['push', ...(forceWithLeaseFrom ? ['--force-with-lease'] : []), '--', destination.remote, source + ':' + destination.ref]);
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
          const command = action === 'cherryPick' ? 'cherry-pick' : action;
          await this.run([command, ...(action === 'revert' ? ['--no-edit'] : []), hash]);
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
