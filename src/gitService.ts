import { spawn } from 'node:child_process';
import { getGitRepository } from './gitApi';
import { t } from './l10n';

/** Git commands run in `repository`, without a shell. Paths are repository-relative.
 * Revisions must resolve to commits and must not start with `-`.
 * Failures reject with GitError, including the command's exit code and stderr.
 */
export class GitError extends Error {
  readonly args: string[];
  readonly code: number | null;
  readonly stderr: string;
  constructor(args: string[], code: number | null, stderr: string) {
    super(t('git {0} failed: {1}', args[0], stderr.trim()));
    this.name = 'GitError';
    this.args = args;
    this.code = code;
    this.stderr = stderr;
  }
}

export interface Commit {
  hash: string;
  parents: string[];
  author: string;
  date: string;
  subject: string;
}

export interface LogOptions {
  limit?: number;
  skip?: number;
  revision?: string;
  all?: boolean;
  author?: string;
  since?: string;
  until?: string;
  path?: string;
  text?: string;
  regex?: boolean;
  caseSensitive?: boolean;
}

export interface Ref { name: string; hash: string; head: boolean; }
export interface StatusEntry { index: string; workingTree: string; path: string; originalPath?: string; }
export interface FileChange { status: string; path: string; originalPath?: string; }
export interface DiffData { files: FileChange[]; patch: string; }
/** Git's raw %G? status and %GS/%GK signer and key strings; unavailable values are empty strings. */
export interface CommitDetails extends Commit { email: string; body: string; refs: Ref[]; diff: DiffData; signature: { status: string; signer: string; key: string }; }

export class GitService {
  readonly repository: string;
  constructor(repository: string) {
    if (!repository || repository.includes('\0')) throw new Error(t('Invalid repository path'));
    this.repository = repository;
  }

  protected run(args: string[], input?: string, editor?: string): Promise<string> {
    for (const arg of args) if (arg.includes('\0')) throw new Error(t('Git arguments cannot contain NUL'));
    return new Promise((resolve, reject) => {
      const child = spawn('git', args, {
        cwd: this.repository,
        shell: false,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1', ...(editor && { GIT_EDITOR: editor }) },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const output: Buffer[] = [];
      const errors: Buffer[] = [];
      child.stdout.on('data', chunk => output.push(chunk));
      child.stderr.on('data', chunk => errors.push(chunk));
      child.on('error', reject);
      child.on('close', code => code === 0
        ? resolve(Buffer.concat(output).toString('utf8'))
        : reject(new GitError(args, code, Buffer.concat(errors).toString('utf8'))));
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    });
  }

  private async revision(value: string): Promise<string> {
    if (!value || value.startsWith('-') || value.includes('\0')) throw new Error(t('Invalid revision'));
    return (await this.run(['rev-parse', '--verify', '--end-of-options', `${value}^{commit}`])).trim();
  }

  /** Older Git (e.g. 2.43) peels only one level of a nested annotated tag. */
  private async target(name: string, hash: string, peeledHash: string, peeledType: string): Promise<string> {
    if (peeledType !== 'tag') return peeledHash || hash;
    return (await this.run(['rev-parse', '--verify', '--end-of-options', `${name}^{}`])).trim();
  }

  private async unbornHead(error: unknown): Promise<void> {
    if (!(error instanceof GitError)) throw error;
    await this.run(['status', '--porcelain=v1']);
    let ref: string;
    try { ref = (await this.run(['symbolic-ref', '-q', 'HEAD'])).trim(); }
    catch { throw error; }
    if (!ref.startsWith('refs/heads/')) throw error;
    try { await this.run(['show-ref', '--verify', '--quiet', ref]); }
    catch (refError) {
      if (refError instanceof GitError && refError.code === 1) return;
      throw refError;
    }
    throw error;
  }

  private paths(paths: string[]): string[] {
    if (!paths.length || paths.some(path => !path || path.includes('\0'))) throw new Error(t('At least one valid path is required'));
    return paths;
  }

  /** Newest first. text searches commit messages and hash prefixes, case-insensitively. */
  async log(options: LogOptions = {}): Promise<Commit[]> {
    const { limit = 100, skip = 0 } = options;
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(skip) || skip < 0) throw new Error(t('Invalid pagination'));
    if (options.revision && options.all) throw new Error(t('revision and all are mutually exclusive'));
    const hashSearch = !!options.text && !options.regex && /^[0-9a-f]+$/i.test(options.text);
    const args = ['log', '-z', `--format=format:%H%x00%P%x00%an%x00%aI%x00%s${hashSearch ? '%x00%B' : ''}`];
    if (!hashSearch) args.push(`--max-count=${limit}`, `--skip=${skip}`);
    if (options.text && !hashSearch) args.push(options.regex ? '--extended-regexp' : '--fixed-strings', ...(options.caseSensitive ? [] : ['--regexp-ignore-case']), `--grep=${options.text}`);
    if (options.author !== undefined) args.push(`--author=${options.author}`);
    if (options.since !== undefined) args.push(`--since=${options.since}`);
    if (options.until !== undefined) args.push(`--until=${options.until}`);
    if (options.all) args.push('--all');
    else if (options.revision) args.push(await this.revision(options.revision));
    else {
      try { args.push(await this.revision('HEAD')); }
      catch (error) {
        await this.unbornHead(error);
        return [];
      }
    }
    args.push('--');
    if (options.path !== undefined) args.push(...this.paths([options.path]));
    const result = await this.run(args);
    if (!result) return [];
    const fields = result.split('\0');
    const commits: Commit[] = [];
    const query = options.caseSensitive ? options.text : options.text?.toLowerCase();
    let matched = 0;
    for (let i = 0; i + 4 < fields.length; i += hashSearch ? 6 : 5) {
      if (hashSearch) {
        const hash = options.caseSensitive ? fields[i] : fields[i].toLowerCase();
        const message = options.caseSensitive ? fields[i + 5] : fields[i + 5].toLowerCase();
        if (!hash.startsWith(query!) && !message.includes(query!)) continue;
        if (matched++ < skip) continue;
      }
      commits.push({ hash: fields[i], parents: fields[i + 1] ? fields[i + 1].split(' ') : [], author: fields[i + 2], date: fields[i + 3], subject: fields[i + 4] });
      if (hashSearch && commits.length === limit) break;
    }
    return commits;
  }

  /** Local branches, remote branches and tags, ordered by target commit date. */
  async refs(): Promise<Ref[]> {
    const raw = await this.run(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(HEAD)%00%(committerdate:unix)%00%(*committerdate:unix)%00%(*objectname)%00%(symref)%00%(*objecttype)', 'refs/heads', 'refs/remotes', 'refs/tags']);
    return (await Promise.all(raw.split('\n').filter(Boolean).map(async line => {
      const [name, hash, head, date, peeledDate, peeledHash, symref, peeledType] = line.split('\0');
      return { ref: { name, hash: await this.target(name, hash, peeledHash, peeledType), head: head === '*' }, date: Number(peeledDate || date) || 0, symref };
    }))).filter(item => !item.ref.name.startsWith('refs/remotes/') || !item.symref)
      .sort((a, b) => b.date - a.date || a.ref.name.localeCompare(b.ref.name)).map(item => item.ref);
  }

  /** Porcelain status; rename entries include originalPath. */
  async status(): Promise<StatusEntry[]> {
    const parts = (await this.run(['status', '--porcelain=v1', '-z', '--untracked-files=all'])).split('\0');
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
  async diff(to: string, from?: string): Promise<DiffData> {
    const target = await this.revision(to);
    const parents = from === undefined ? (await this.run(['rev-list', '--parents', '-n', '1', target])).trim().split(' ') : [];
    const base = from === undefined ? parents[1] : await this.revision(from);
    const common = base ? [base, target] : ['--root', target];
    const command = base ? 'diff' : 'diff-tree';
    const prefix = base ? [] : ['--no-commit-id', '-r'];
    const [names, patch] = await Promise.all([
      this.run([command, ...prefix, '--no-ext-diff', '-M', '--name-status', '-z', ...common, '--']),
      this.run([command, ...prefix, '--no-ext-diff', '-M', '--binary', '-p', ...common, '--']),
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

  async commitDetails(revision: string): Promise<CommitDetails> {
    const hash = await this.revision(revision);
    const [raw, diff, containing] = await Promise.all([
      this.run(['show', '-s', '--format=format:%H%x00%P%x00%an%x00%ae%x00%aI%x00%s%x00%b%x00%G?%x00%GS%x00%GK', hash, '--']),
      this.diff(hash),
      this.run(['for-each-ref', `--contains=${hash}`, '--format=%(refname)%00%(objectname)%00%(HEAD)%00%(*objectname)%00%(*objecttype)', 'refs/heads', 'refs/remotes', 'refs/tags']),
    ]);
    const [id, parents, author, email, date, subject, body, status, signer, key] = raw.split('\0');
    const refs = await Promise.all(containing.split('\n').filter(Boolean).map(async line => {
      const [name, hash, head, peeledHash, peeledType] = line.split('\0');
      return { name, hash: await this.target(name, hash, peeledHash, peeledType), head: head === '*' };
    }));
    return { hash: id, parents: parents ? parents.split(' ') : [], author, email, date, subject, body, refs, diff, signature: { status, signer, key } };
  }

  /** UTF-8 content of a repository-relative path at a commit. */
  async content(revision: string, path: string): Promise<string> {
    this.paths([path]);
    if (path.startsWith('/') || path.split('/').includes('..')) throw new Error(t('Invalid path'));
    return this.run(['show', `${await this.revision(revision)}:${path}`]);
  }

  /** Unified diff for one file against the first parent, including root commits. */
  async fileHistoryDiff(revision: string, path: string): Promise<string> {
    this.paths([path]);
    if (path.startsWith('/') || path.includes('\\') || path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error(t('Invalid path'));
    const hash = await this.revision(revision);
    return this.run(['diff-tree', '--root', '-m', '--first-parent', '--no-commit-id', '-r', '--no-ext-diff', '--no-textconv', '--no-color', '-p', hash, '--', path]);
  }

  async restoreFile(revision: string, path: string): Promise<void> {
    this.paths([path]);
    if (path.startsWith('/') || path.split('/').includes('..') || path.includes('\\')) throw new Error(t('Invalid path'));
    await this.run(['checkout', await this.revision(revision), '--', path]);
  }

  /** Human-readable `git stash list` lines, newest first. */
  async stashes(): Promise<string[]> {
    return (await this.run(['stash', 'list'])).split('\n').filter(Boolean);
  }

  /** Destructive operations require confirmation by the caller before invoking this method.
   * fetch/push/pull accept a configured remote name or an empty string for Git's default.
   * stash accepts an optional message as target; stash operations accept stash@{n} or empty for the latest.
   * createBranch/createTag use target as the starting commit and extra as the new name.
   */
  async action(action: string, target: string, extra?: string): Promise<void> {
    const branch = async (name: string) => {
      if (!name || name.startsWith('-') || name.includes('\0') || (await this.run(['check-ref-format', '--branch', name])).trim() !== name) throw new Error(t('Invalid branch'));
    };
    const tag = async (name: string) => {
      if (!name || name.startsWith('-') || name.includes('\0')) throw new Error(t('Invalid tag'));
      await this.run(['check-ref-format', `refs/tags/${name}`]);
    };
    switch (action) {
      case 'checkout': {
        if (!target || target.startsWith('-') || target.includes('\0')) throw new Error(t('Invalid target'));
        const repository = await getGitRepository(this.repository);
        if (repository) { await this.revision(target); await repository.checkout(target); return; }
        const branches = await this.run(['for-each-ref', '--format=%(refname)', 'refs/heads']);
        if (branches.split('\n').includes(`refs/heads/${target}`)) await this.run(['switch', '--', target]);
        else await this.run(['switch', '--detach', await this.revision(target)]);
        return;
      }
      case 'merge': case 'rebase': case 'cherryPick': case 'revert': case 'reset': {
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
        await branch(extra || '');
        const hash = await this.revision(target);
        const repository = await getGitRepository(this.repository);
        if (repository) await repository.createBranch(extra!, false, hash);
        else await this.run(['branch', '--', extra!, hash]);
        return;
      }
      case 'createTag': {
        await tag(extra || '');
        const hash = await this.revision(target);
        await this.run(['tag', '--', extra!, hash]);
        return;
      }
      case 'deleteBranch': {
        await branch(target);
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
    await this.run(['commit', '-m', message]);
  }
  async createBranch(name: string): Promise<void> {
    await this.run(['check-ref-format', '--branch', name]);
    await this.run(['branch', '--', name]);
  }
  async switchBranch(name: string): Promise<void> {
    await this.run(['check-ref-format', '--branch', name]);
    await this.run(['switch', '--', name]);
  }
}