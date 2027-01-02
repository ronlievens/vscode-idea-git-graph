import { shareMetadata } from './commitDetailsCache';
import { truncatedDiff } from './gitProcess';
import { records } from './gitProcess';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { branchClassifier, largePackedHistory } from './graphPresentation';
import type { PartialFile } from './hunkChangelists';
import { GitCursor, revisionWindow } from './gitCursor';
import { open, realpath, access, mkdtemp, readdir, lstat, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { signingStatus, SigningSetting, commitArguments, CommitOptions, todoScanner } from './commitOptions';
import { sep, isAbsolute, resolve } from 'node:path';
import { graphLag, graphModified, parseReflog, parseSubmodules, parseWorktrees } from './repositoryInfo';
import { truncationInfo, TruncationInfo, diffLimit, GitError, runGit, gitResult, gitText, notifyConflicts } from './gitProcess';
import { mergeArguments } from './operationArguments';
import { leaseFlags } from './push';
import { changedNamespaces, parseTracking, trackingTargets } from './branchSidebar';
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
  email?: string;
  date: string;
  subject: string;
}

export interface LogOptions {
  timeline?: boolean;
  pickaxe?: string;
  pattern?: boolean;
  committerDate?: boolean;
  /** Test one commit against the revision scope and filters without paging through history. */
  checkHash?: string;
  cursor?: GitCursor;
  scanOffset?: number;
  onNextWindow?: (offset: number) => void;
  signal?: AbortSignal;
  limit?: number;
  skip?: number;
  revision?: string;
  exclude?: string;
  all?: boolean;
  previewHead?: boolean;
  branchTips?: string[];
  firstParent?: boolean;
  simplified?: boolean;
  noMerges?: boolean;
  author?: string;
  since?: string;
  until?: string;
  path?: string;
  paths?: string[];
  text?: string;
  hash?: string;
  messageOnly?: boolean;
  mode?: 'message' | 'literal' | 'pattern';
  regex?: boolean;
  caseSensitive?: boolean;
}



export interface Ref { commitTime?: number; nonCommitType?: 'tree' | 'blob'; hasUpstream?: boolean; name: string; hash: string; head: boolean; }
export interface StatusEntry { index: string; workingTree: string; path: string; originalPath?: string; }
export interface FileChange { submodule?: { old?: string; next?: string }; status: string; path: string; originalPath?: string; }
interface DiffOptions { countFiles?: boolean; signal?: AbortSignal; patch?: boolean; fileLimit?: number; page?: { cursor: GitCursor; offset: number }; }
interface DiffData { truncation?: TruncationInfo; fileCount?: number; more?: boolean; files: FileChange[]; patch: string; }
/** Git's %G? status (E instead of N for a signed commit Git could not check) and %GS/%GK signer and key strings; unavailable values are empty strings. */
export interface CommitDetails extends Commit { email: string; committer: { name: string; email: string; date: string }; body: string; refs: Ref[]; diff: DiffData; signature: { status: string; signer: string; key: string }; }

export type CommitMetadata = Omit<CommitDetails, 'refs' | 'diff' | 'signature'>;

const detailFormat = '%H%x00%P%x00%an%x00%ae%x00%aI%x00%s%x00%b%x00%cn%x00%ce%x00%cI';
const detailDiff = ['--no-ext-diff', '--no-textconv', '--find-renames', '-l200', '--raw', '--no-abbrev', '-z'];

function commitMetadata([hash, parents, author, email, date, subject, body, name, address, time]: string[]): CommitMetadata {
  return shareMetadata({ hash, parents: parents ? parents.split(' ') : [], author, email, date, subject, body,
    committer: { name, email: address, date: time } });
}

// Git can split a rename pair or a path containing newlines across stdout chunks.
function fileRecords(limit = Infinity, countFiles = false) {
  const files: FileChange[] = [];
  let submodule: FileChange['submodule'];
  let status = '', originalPath: string | undefined;
  let fileCount = 0;
  return { files, get fileCount() { return fileCount; }, get more() { return fileCount > limit; }, accept(value: string) {
    if (!status) {
      const [before, after, old, next, code] = value.trimStart().split(' ');
      status = code;
      submodule = before === ':160000' || after === '160000'
        ? { ...(before === ':160000' && { old }), ...(after === '160000' && { next }) } : undefined;
    }
    else if (!originalPath && /^[RC]/.test(status)) originalPath = value;
    else {
      // Count complete records (including both paths of a rename) without retaining the tail.
      if (++fileCount > limit && !countFiles) return true;
      if (fileCount <= limit) files.push({ status, path: value, ...(originalPath && { originalPath }), ...(submodule && { submodule }) });
      status = '';
      originalPath = undefined;
    }
  } };
}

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
export async function refStamp(paths: string[]) {
  return (await Promise.all(paths.map(path => stat(path, { bigint: true })
    .then(s => s.ino + ':' + s.mtimeNs, () => '-')))).join(',');
}

async function worktreeGitDir(root: string) {
  const dot = resolve(root, '.git');
  if ((await lstat(dot)).isDirectory()) return dot;
  // Let Git validate linked worktree metadata before using its external directory.
  return realpath((await gitText(root, ['rev-parse', '--absolute-git-dir'])).replace(/\r?\n$/, ''));
}

export async function refPaths(root: string) {
  const git = await worktreeGitDir(root);
  const linked = await lstat(resolve(git, 'commondir')).catch(() => undefined);
  const common = linked ? await realpath(resolve(root,
    (await gitText(root, ['rev-parse', '--git-common-dir'])).replace(/\r?\n$/, ''))) : git;
  const paths = [resolve(git, 'HEAD'), resolve(common, 'packed-refs'), resolve(common, 'config'),
    resolve(common, 'reftable', 'tables.list')];
  if (git !== common) paths.push(resolve(git, 'reftable', 'tables.list'));
  async function visit(dir: string): Promise<void> {
    paths.push(dir);
    const entries = await readdir(dir, { withFileTypes: true });
    await Promise.all(entries.filter(e => e.isDirectory()).map(e => visit(resolve(dir, e.name))));
  }
  const refs = resolve(common, 'refs');
  if (!(await lstat(refs)).isDirectory()) return [];
  await visit(refs);
  return paths;
}

export class GitService {
  readonly repository: string;
  private refDigest = '';
  authorState(head = '') { return head + ':' + this.refDigest; }
  private refIndex?: Map<string, Ref[]>;
  constructor(repository: string, private readonly indexFile?: string) {
    if (!repository || repository.includes('\0')) throw new Error(t('Invalid repository path'));
    this.repository = repository;
  }

  async previewMergeConflicts(baseRef: string, targetRef: string, signal?: AbortSignal) {
    if (!isArgument(baseRef) || !isArgument(targetRef)) throw new Error(t('Invalid revision'));
    const args = ['merge-tree', '--write-tree', '--name-only', '-z', baseRef, targetRef];
    const conflictingFiles: string[] = [];
    let tree = true, diagnostics = false;
    const paths = records('\0', path => {
      if (tree) tree = false;
      else if (!path) diagnostics = true;
      else if (!diagnostics) conflictingFiles.push(path);
    });
    const { code, stderr, truncated } = await gitResult(this.repository, args, {
      signal, env: { LC_ALL: 'C' }, consume: paths.consume
    });
    paths.finish();
    if (truncated) throw new GitError(args, null, 'Merge preview too large');
    if (code === 129 && /unknown (?:option|switch).*write-tree|usage: git merge-tree/i.test(stderr))
      return { supported: false, hasConflicts: false, conflictingFiles: [] as string[] };
    if (code !== 0 && code !== 1) throw new GitError(args, code, stderr);
    // The tree ID and conflicted paths precede a blank field and diagnostic records.
    if (!code) conflictingFiles.length = 0;
    return { supported: true, hasConflicts: code === 1, conflictingFiles };
  }

  private async run(args: string[], input?: string, signal?: AbortSignal, consume?: (chunk: string) => boolean): Promise<string> {
    if (['commit', 'checkout', 'merge', 'rebase', 'reset', 'fetch', 'push', 'pull', 'cherry-pick', 'revert', 'update-ref'].includes(args[0])) this.refIndex = undefined;
    const env = {
      ...(this.indexFile ? { GIT_INDEX_FILE: this.indexFile } : {}),
      ...(['bisect', 'for-each-ref', 'checkout', 'switch', 'pull', 'rebase'].includes(args[0]) ? { LC_ALL: 'C' } : {})
    };
    return gitText(this.repository, args, { input, signal, consume, allowUnbounded: consume ? true : undefined, env });
  }

  async containingBranches(hash: string, signal?: AbortSignal) {
    if (!isHash(hash)) throw new Error('Invalid commit');
    const refs: string[] = [];
    const lines = records('\n', ref => { if (/^refs\/(heads|remotes)\//.test(ref)) refs.push(ref); });
    await this.run(['branch', '-a', '--contains', hash, '--format=%(refname)'], undefined, signal, lines.consume);
    lines.finish();
    return refs;
  }

  async myBranches(refs: Ref[], signal: AbortSignal) {
    const config = await this.run(['config', '--list', '--null', '--name-only'], undefined, signal);
    const read = async (key: string) => config.split('\0').includes(key)
      ? (await this.run(['config', '--get', key], undefined, signal)).trim() : '';
    const email = await read('user.email');
    const name = await read('user.name');
    if (!email && !name) return [];
    const classifier = branchClassifier(refs, email, name);
    await this.run(['log', '--no-show-signature', '--reverse', '--topo-order', '--format=%H%x00%P%x00%ae%x00%an',
      '--branches', '--remotes', '--'], undefined, signal, classifier.consume);
    return classifier.branches;
  }

  async reachableFromHead(hashes: string[], signal: AbortSignal) {
    const pending = new Set(hashes);
    let tail = '';
    if (pending.size) await this.run(['rev-list', 'HEAD', '--'], undefined, signal, chunk => {
      const lines = (tail + chunk).split('\n');
      tail = lines.pop()!;
      for (const hash of lines) pending.delete(hash);
      return !pending.size;
    });
    return hashes.filter(hash => !pending.has(hash));
  }

  async renameBranch(oldName: string, newName: string, signal?: AbortSignal) {
    if (!isArgument(oldName) || !isArgument(newName) || oldName === newName || !newName.trim())
      throw new Error(t('Enter a different branch name'));
    await this.run(['branch', '-m', '--', oldName, newName], undefined, signal);
    sidebarCache.delete(this.repository);
  }

  async branchTracking(signal: AbortSignal, names?: string[]) {
    const targets = trackingTargets(names ?? [(await this.run(['symbolic-ref', '-q', 'HEAD'], undefined, signal)).trim()]);
    if (!targets.length) return [];
    // Literal patterns also match descendants. A singleton wildcard forces
    // whole-ref matching before Git evaluates the expensive track atom.
    const patterns = targets.map(ref => ref.replace(/([a-zA-Z0-9])([^a-zA-Z0-9]*)$/, '[$1]$2'));
    return parseTracking(await this.run(['for-each-ref',
      '--format=%(refname)%00%(upstream:short)%00%(upstream:track)', ...patterns], undefined, signal)).filter(row => targets.includes(row.ref));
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
    return (await this.commitHashes([value], signal))[0];
  }

  async mergeBase(base: string, head: string, signal?: AbortSignal) {
    if (!isArgument(base) || !isArgument(head)) throw new Error(t('Invalid revision'));
    const [baseHash, headHash] = await Promise.all([this.revision(base, signal), this.revision(head, signal)]);
    const result = await this.run(['merge-base', baseHash, headHash], undefined, signal);
    const hash = result.trim();
    if (!isHash(hash)) throw new Error(t('Cannot find a common ancestor for these revisions.'));
    return hash;
  }

  private async commitHashes(values: string[], signal?: AbortSignal) {
    return (await this.targets(values, signal)).map(({ hash, type }, i) => {
      if (type !== 'commit') throw new Error(t("'{0}' points to a {1} object and has no commit history.", values[i], type));
      return hash;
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

  private largeHistory = false;

  private async objectInfo(signal?: AbortSignal) {
    const git = resolve(this.repository, '.git');
    // Linked worktrees and submodules use a gitfile and may share objects.
    const local = await stat(git).then(s => s.isDirectory(), () => false);
    return local && !await access(resolve(git, 'commondir')).then(() => true, () => false)
      ? resolve(git, 'objects/info')
      : resolve(this.repository, (await this.run(['rev-parse', '--git-path', 'objects/info'], undefined, signal)).trimEnd());
  }

  private async useDateOrder(signal?: AbortSignal) {
    if (this.largeHistory) return true;
    const info = await this.objectInfo(signal);
    if (await graphModified(info)) return true;
    const pack = resolve(info, '../pack');
    let bytes = 0;
    for (const name of await readdir(pack).catch(() => [])) {
      if (!name.endsWith('.idx')) continue;
      bytes += await stat(resolve(pack, name)).then(file => file.size, () => 0);
      if (largePackedHistory(bytes)) {
        this.largeHistory = true;
        break;
      }
    }
    return this.largeHistory;
  }

  async graphHealth(signal?: AbortSignal) {
    const info = await this.objectInfo(signal);
    const config = await gitResult(this.repository, ['config', '--get-regexp', '^maintenance[.]'], { signal, maxBytes: 65536 });
    const managed = /^maintenance[.]commit-graph[.]enabled\s+(true|yes|on|1)$/im.test(config.stdout.toString());
    const present = !!await graphModified(info);
    // Bound first-parent distance and repository size checks on very large histories.
    const recent = present ? (await this.run(['log', '--first-parent', '-16', '--format=%H', 'HEAD'], undefined, signal))
      .trim().split('\n') : [];
    const behind = await graphLag(info, recent, signal);
    const needed = (!present || behind > 0) && Number(await this.run(
      ['rev-list', '--count', '--max-count=50001', '--all'], undefined, signal)) > 50000;
    if (needed) this.largeHistory = true;
    return { present, behind, managed, needed };
  }

  async needsCommitGraph(signal?: AbortSignal) {
    const health = await this.graphHealth(signal);
    return health.needed && !health.managed;
  }

  async jumpWindow(hash: string, signal: AbortSignal) {
    return this.log(revisionWindow(hash, 100, signal));
  }

  async writeCommitGraph(signal?: AbortSignal) {
    await this.run(['commit-graph', 'write', '--reachable', '--changed-paths', '--split'], undefined, signal);
  }

  async timelineFiles(rows: Commit[], scope: LogOptions, signal: AbortSignal,
    visit: (hash: string, path: string) => boolean) {
    if (!rows.length) return;
    const paths = scope.paths?.length ? this.paths(scope.paths) : scope.path === undefined ? [] : this.paths([scope.path]);
    // An empty NUL field introduces a hash. Git prefixes only the first name with LF.
    let rest = '', hash = '', header = false, first = false;
    await this.run(['log', '--no-walk=unsorted', '--stdin', '--no-show-signature', '--no-notes',
      '--diff-merges=first-parent', '--no-renames', '--name-only', '-z', '--format=%x00%H', '--', ...paths],
    rows.map(row => row.hash + '\n').join(''), signal, chunk => {
      const fields = (rest + chunk).split('\0');
      rest = fields.pop()!;
      for (const field of fields) {
        if (!field) header = true;
        else if (header) {
          hash = field;
          header = false;
          first = true;
        } else {
          const path = first ? field.replace(/^\n/, '') : field;
          first = false;
          if (visit(hash, path)) return true;
        }
      }
      return false;
    });
  }

  /** Newest first. text searches commit messages and hash prefixes, case-insensitively. */
  async log(options: LogOptions = {}): Promise<Commit[]> {
    options.signal?.throwIfAborted();
    const { limit = 100, skip = 0 } = options;
    if (!Number.isSafeInteger(limit) || limit < 1 || !Number.isSafeInteger(skip) || skip < 0) throw new Error(t('Invalid pagination'));
    if (options.revision && options.all) throw new Error(t('revision and all are mutually exclusive'));
    const code = !options.messageOnly && (options.mode === 'literal' || options.mode === 'pattern');
    const prefix = options.hash?.toLowerCase();
    const hashSearch = !options.messageOnly && !code && !!options.text && !options.regex && /^[0-9a-f]+$/i.test(options.text);
    const args = ['log', '--no-show-signature', '-z', `--format=tformat:%H%x00%P%x00%an%x00%ae%x00${options.committerDate ? '%cI' : '%aI'}%x00%s${hashSearch ? '%x00%B' : ''}`];
    const traversal = options.firstParent ? ['--first-parent'] : options.simplified ? ['--simplify-by-decoration', '--parents'] : [];
    args.push(...traversal);
    if (options.noMerges) args.push('--no-merges');
    const revisions: string[] = [];
    if (options.pickaxe) args.push('--no-ext-diff', '--no-textconv', ...(options.caseSensitive ? [] : ['-i']), (options.pattern ? '-G' : '-S') + options.pickaxe);
    if (options.text && code && !options.pickaxe) args.push('--no-ext-diff', '--no-textconv', ...(options.caseSensitive ? [] : ['-i']), (options.mode === 'literal' ? '-S' : '-G') + options.text);
    else if (options.text && !hashSearch) args.push(options.regex ? '--extended-regexp' : '--fixed-strings', ...(options.caseSensitive ? [] : ['--regexp-ignore-case']), `--grep=${options.text}`);
    if (options.author !== undefined) {
      // Git shares the pattern dialect between --grep and --author.
      if (code || !options.text || hashSearch) args.push('--extended-regexp');
      const author = args.includes('--fixed-strings') ? options.author : options.author.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      args.push(`--author=${author}`);
    }
    if (options.since !== undefined) args.push(`--since=${options.since}`);
    if (options.until !== undefined) args.push(`--until=${options.until}`);
    if (options.branchTips) {
      if (!options.branchTips.length) return [];
      if (!options.branchTips.every(hash => isHash(hash))) throw new Error('Invalid branch tip');
      revisions.push(...options.branchTips);
    } else if (options.previewHead) revisions.push('HEAD');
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
    const filtered = prefix || options.pickaxe || options.text || options.paths?.length || options.path || options.author || options.since || options.until;
    const windowSize = 4096;
    let offset = options.scanOffset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error(t('Invalid pagination'));
    const paths = options.paths?.length ? this.paths(options.paths) : options.path === undefined ? [] : this.paths([options.path]);
    if (options.timeline) {
      // Stream metadata only. Hex prefixes require checking messages as well.
      args[3] = '--format=tformat:%H%x00%P%x00%an%x00' + (options.committerDate ? '%cI' : '%aI') + '%x00%s' + (hashSearch ? '%x00%B' : '');
      const rows: Commit[] = [];
      const width = hashSearch ? 6 : 5;
      let rest = '';
      const needle = options.caseSensitive ? options.text : options.text?.toLowerCase();
      await this.run([...args, '--date-order', ...(prefix || hashSearch ? [] : ['--max-count=' + limit]), ...revisions, '--', ...paths], undefined, options.signal, chunk => {
        const fields = (rest + chunk).split('\0');
        let i = 0;
        for (; i + width < fields.length; i += width) {
          const hash = fields[i];
          if (prefix && !hash.startsWith(prefix)) continue;
          if (hashSearch && !hash.startsWith(needle!) && !(options.caseSensitive ? fields[i+5] : fields[i+5].toLowerCase()).includes(needle!)) continue;
          rows.push({ hash, parents: fields[i+1].split(' ', 1), author: fields[i+2], date: fields[i+3], email: '', subject: fields[i+4] });
          if (rows.length >= limit) return true;
        }
        rest = fields.slice(i).join('\0');
        return false;
      });
      return rows;
    }
    let exact: string | undefined;
    const check = options.checkHash !== undefined;
    const candidate = check ? options.checkHash : hashSearch && !options.exclude ? options.text : undefined;
    if (check && !isHash(candidate)) return [];
    if (isHash(candidate)) {
      try {
        const id = (await this.run(['rev-parse', '--verify', '--quiet', candidate + '^{commit}'], undefined, options.signal)).trim();
        if (id === candidate.toLowerCase()) exact = id;
        if (check && !exact) return [];
        if (exact && options.branchTips) {
          if ((await this.run(['rev-list', '--max-count=1', exact, '--not', ...revisions, '--'], undefined, options.signal)).trim()) return [];
        } else if (exact && !options.all) await this.run(['merge-base', '--is-ancestor', exact, revisions[0]], undefined, options.signal);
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
    // Graph pages count matches. Keep multiline bodies NUL-framed for hex searches.
    if (options.cursor && !options.onNextWindow && options.scanOffset === undefined && !exact && !check) {
      if (filtered || await this.useDateOrder(options.signal)) args.push('--date-order');
      if (!hashSearch) args[2] = '--no-color';
      const match = prefix || hashSearch ? (row: string) => {
        if (prefix && !row.startsWith(prefix)) return false;
        if (!hashSearch) return true;
        const message = row.split('\0')[6];
        return row.startsWith(query!) || (options.caseSensitive ? message : message.toLowerCase()).includes(query!);
      } : undefined;
      const command = [...args, ...revisions, '--', ...paths];
      const cursor = options.cursor;
      const filter = match ? JSON.stringify([prefix, query, options.caseSensitive]) : undefined;
      const read = () => cursor.read(this.repository, command, hashSearch ? 'message' : 'line', skip, limit,
        options.signal, match, filter);
      const rows = filtered && !options.since && !options.until && cursor.search
        ? await cursor.search([this.repository, command, filter, skip, limit], async () => {
          options.signal?.throwIfAborted();
          const files = await refPaths(this.repository);
          return this.refDigest + ':' + await refStamp(files);
        }, read, options.signal) : await read();
      return rows.map(row => {
        const [hash, parents, author, email, date, subject] = row.slice(0, -1).split('\0');
        return { hash, parents: parents ? parents.split(' ', options.firstParent ? 1 : undefined) : [], author, email, date, subject };
      });
    }
    let matched = 0;
    let pending = '';
    const width = hashSearch ? 7 : 6;
    const consume = (chunk: string) => {
      const fields = (pending + chunk).split('\0');
      let i = 0;
      for (; i + width < fields.length; i += width) {
        if (prefix && !fields[i].startsWith(prefix)) continue;
        if (hashSearch) {
          const message = options.caseSensitive ? fields[i + 6] : fields[i + 6].toLowerCase();
          if (!fields[i].startsWith(query!) && !message.includes(query!)) continue;
        }
        if ((filtered || !options.cursor) && matched++ < skip) continue;
        commits.push({ hash: fields[i], parents: fields[i + 1] ? fields[i + 1].split(' ', options.firstParent ? 1 : undefined) : [], author: fields[i + 2], email: fields[i + 3], date: fields[i + 4], subject: fields[i + 5] });
        if (commits.length === limit) return true;
      }
      pending = fields.slice(i).join('\0');
      return false;
    };
    if (!filtered && !exact) {
      if (await this.useDateOrder(options.signal)) args.push('--date-order');
      if (options.cursor) consume((await options.cursor.read(this.repository, [...args, ...revisions, '--'], 'commit', skip, limit, options.signal)).join(''));
      else await this.run([...args, `--max-count=${limit + skip}`, ...revisions, '--'], undefined, options.signal, consume);
      return commits;
    }
    const cursor = options.cursor ?? new GitCursor();
    try {
      while (true) {
        const raw = (options.firstParent || options.simplified ? undefined : exact) ?? (await cursor.read(this.repository, ['log', '--date-order', '--no-show-signature', '--format=%H',
          ...traversal, ...revisions, '--'], 'hash', offset, windowSize + 1, options.signal)).join('');
        if (!raw.trim()) return commits;
        const candidates = raw.trim().split('\n');
        if (exact && (options.firstParent || options.simplified) && !candidates.slice(0, windowSize).includes(exact)) {
          if (candidates.length <= windowSize) return [];
          offset += windowSize;
          continue;
        }
        const input = (exact ?? candidates.slice(0, windowSize).join('\n')) + '\n';
        // A later --max-count re-enables traversal on some Git versions.
        await this.run([...args, `--max-count=${windowSize}`, '--no-walk=unsorted', '--stdin', '--', ...paths], input, options.signal, consume);
        if (commits.length === limit) {
          // The caller requests one extra result as the first entry of the next page.
          if (!exact) options.onNextWindow?.(offset + candidates.indexOf(commits[limit - 1].hash));
          return commits;
        }
        if (exact || candidates.length <= windowSize) return commits;
        offset += windowSize;
        if (commits.length && options.onNextWindow) {
          options.onNextWindow(offset);
          return commits;
        }
      }
    } finally { if (!options.cursor) cursor.dispose(); }
  }

  // Publish names before resolving tag targets for badges and non-commit filters.
  private async sidebarRefs(signal: AbortSignal | undefined, listed: (refs: Ref[]) => void, delta?: (refs: Ref[]) => void, priority: string[] = []) {
    const root = resolve(this.repository);
    const cached = sidebarCache.get(root);
    const current = cached && await refStamp(cached.paths);
    if (cached && current === cached.stamp) {
      signal?.throwIfAborted();
      sidebarCache.delete(root);
      sidebarCache.set(root, cached);
      let ordered = cached.refs;
      if (delta) {
        ordered = [];
        const pinned = new Set(priority);
        const first = (ref: Ref) => ref.name.startsWith('refs/heads/') || pinned.has(ref.name);
        for (const tier of [true, false]) {
          const list = cached.refs.filter(ref => first(ref) === tier);
          if (tier) list.sort((a,b) => Number(b.head) - Number(a.head) || Number(pinned.has(b.name)) - Number(pinned.has(a.name)));
          for (const ref of list) ordered.push(ref);
          for (let i = 0; i < list.length; i += 512) delta(list.slice(i, i + 512));
        }
      }
      listed(ordered);
      return ordered;
    }
    const paths = await refPaths(root).catch(() => []);
    const stamp = await refStamp(paths);
    const changed = cached && current && !delta && changedNamespaces(cached.paths, cached.stamp, current);
    let refs: Ref[];
    if (cached && changed && changed.length) {
      const updated = await this.sortedRefs(signal, undefined, undefined, [], changed);
      refs = cached.refs.filter(ref => !changed.some(prefix => ref.name.startsWith(prefix + '/'))).concat(updated);
      refs.sort((a,b) => (b.commitTime ?? 0) - (a.commitTime ?? 0) || a.name.localeCompare(b.name));
      listed(refs);
    } else refs = await this.sortedRefs(signal, listed, delta, priority);
    signal?.throwIfAborted();
    if (paths.length) {
      sidebarCache.delete(root);
      if (sidebarCache.size >= 16) sidebarCache.delete(sidebarCache.keys().next().value!);
      sidebarCache.set(root, { paths, stamp, refs });
    }
    return refs;
  }

  async refs(signal?: AbortSignal, listed?: (refs: Ref[]) => void): Promise<Ref[]> {
    return (await this.indexedRefs(signal, listed)).refs;
  }

  async reviewRefs(signal?: AbortSignal): Promise<Ref[]> {
    const refs: Ref[] = [];
    const lines = records('\n', line => {
      const [name, hash, type] = line.split('\0');
      if (type === 'commit' && isHash(hash) &&
          /^refs\/(?:pull\/\d+\/head|merge-requests\/\d+\/head)$/.test(name))
        refs.push({ name, hash, head: false });
    });
    await this.run(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(objecttype)',
      'refs/pull', 'refs/merge-requests'], undefined, signal, lines.consume);
    lines.finish();
    return refs;
  }

  async indexedRefs(signal?: AbortSignal, listed?: (refs: Ref[]) => void, delta?: (refs: Ref[]) => void, priority: string[] = []) {
    const refs = listed ? await this.sidebarRefs(signal, listed, delta, priority) : await this.sortedRefs(signal);
    signal?.throwIfAborted();
    const digest = createHash('sha256');
    const index = new Map<string, Ref[]>();
    for (let i = 0; i < refs.length; i++) {
      if (i && i % 1024 === 0) {
        await new Promise<void>(resolve => setImmediate(resolve));
        signal?.throwIfAborted();
      }
      const ref = refs[i];
      digest.update(ref.name).update('\0').update(ref.hash).update(ref.head ? '*' : '-');
      const bucket = index.get(ref.hash);
      if (bucket) bucket.push(ref);
      else index.set(ref.hash, [ref]);
    }
    this.refDigest = digest.digest('hex');
    this.refIndex = index;
    return { refs, byHash: this.refIndex };
  }

  // Git's last sort key wins. Creator date uses tagger time for annotated tags and commit time otherwise.
  private async sortedRefs(signal?: AbortSignal, listed?: (refs: Ref[]) => void, delta?: (refs: Ref[]) => void, priority: string[] = [], subset?: string[]) {
    const refs: Ref[] = [], tags: Ref[] = [];
    const prioritized = new Set(priority);
    let firstTier = true;
    const parse = (line: string) => {
      const [name, hash, head, symref, remote, type, date] = line.split('\0');
      if (symref && name.startsWith('refs/remotes/')) return;
      if (delta && name.startsWith('refs/remotes/') && firstTier !== prioritized.has(name)) return;
      const ref: Ref = { name, hash, head: head === '*' };
      if (remote && remote !== '.') ref.hasUpstream = true;
      if (type === 'commit') ref.commitTime = Number(date) * 1000;
      else if (type === 'tag') tags.push(ref);
      else if (type === 'tree' || type === 'blob') ref.nonCommitType = type;
      refs.push(ref);
    };
    let sent = 0;
    const tiers = subset ? [subset] : delta ? [['refs/heads', ...priority], ['refs/remotes', 'refs/tags']] : [['refs/heads', 'refs/remotes', 'refs/tags']];
    for (const patterns of tiers) {
      let pending = '';
      await this.run(['for-each-ref', '--sort=-committerdate', '--sort=-creatordate', ...(delta && firstTier ? ['--sort=-HEAD'] : []),
        '--format=%(refname)%00%(objectname)%00%(HEAD)%00%(symref)%00%(upstream:remotename)%00%(objecttype)%00%(committerdate:unix)',
        ...patterns], undefined, signal, chunk => {
        const lines = (pending + chunk).split('\n');
        pending = lines.pop()!;
        if (pending.length > 1024 * 1024) throw new Error('Invalid Git ref record');
        for (const line of lines) if (line) parse(line);
        if (delta && refs.length - sent >= 512) {
          while (refs.length - sent >= 512) {
            delta(refs.slice(sent, sent + 512));
            sent += 512;
          }
        }
        return false;
      });
      if (pending) parse(pending);
      if (firstTier && delta) {
        const head = refs.findIndex(ref => ref.head);
        if (!sent && head > 0) refs.unshift(...refs.splice(head, 1));
      }
      firstTier = false;
      if (delta && sent < refs.length) delta(refs.slice(sent));
      sent = refs.length;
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

  async checkoutRecovery(hash: string, branch?: string, force = false) {
    if (branch !== undefined) await this.validateBranch(branch);
    await this.run(['checkout', ...(force ? ['--force'] : []), ...(branch ? ['-b', branch] : ['--detach']), await this.revision(hash), '--']);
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

  async addDetachedWorktree(path: string, revision: string) {
    if (!isAbsolute(path)) throw new Error(t('Invalid worktree path or branch'));
    const hash = await this.revision(revision);
    await this.run(['worktree', 'add', '--detach', '--', path, hash]);
  }

  async changeWorktree(path: string, action: 'lock' | 'unlock' | 'remove') {
    if (!isAbsolute(path) || !['lock', 'unlock', 'remove'].includes(action)) throw new Error(t('Invalid worktree action'));
    await this.run(['worktree', action, '--', path]);
  }

  async updateSubmodules() {
    await this.run(['submodule', 'update', '--init', '--recursive']);
  }

  async submoduleRepository(file: FileChange) {
    const { old, next } = file.submodule ?? {};
    if (!old || !next || !isHash(old) || !isHash(next) || !isRepositoryPath(file.path)) throw new Error(t('Invalid submodule range'));
    const root = await realpath(this.repository);
    const directory = resolve(root, file.path);
    if (!directory.startsWith(root + sep) || await realpath(directory) !== directory) throw new Error(t('Invalid submodule path'));
    // An empty checkout would otherwise run log in the superproject.
    await access(resolve(directory, '.git'));
    return new GitService(directory);
  }

  async submoduleLog(file: FileChange, signal?: AbortSignal, preview = false) {
    const module = await this.submoduleRepository(file);
    const { old, next } = file.submodule!;
    const format = preview ? ['-n', '5'] : ['--no-abbrev-commit', '--graph'];
    return module.run(['log', '--oneline', ...format, '--no-color', '--no-decorate',
      '--no-show-signature', old + '..' + next, '--'], undefined, signal);
  }

  async submodules(signal?: AbortSignal) {
    if (!await access(resolve(this.repository, '.gitmodules')).then(() => true, () => false)) return [];
    return parseSubmodules(await this.run(['submodule', 'status'], undefined, signal));
  }

  async changeSubmodule(path: string, action: 'update' | 'sync') {
    const args = action === 'update' ? ['update', '--no-fetch', '--recursive'] : ['sync'];
    await this.run(['submodule', ...args, '--', ...this.paths([path])]);
  }

  async resolvedConflicts(signal?: AbortSignal) {
    const raw = await this.run(['ls-files', '--resolve-undo', '-z', '--'], undefined, signal);
    return new Set(raw.split('\0').filter(Boolean).map(row => row.slice(row.indexOf('\t') + 1)));
  }

  async reopenConflict(name: string, head: string) {
    const paths = this.paths([name]);
    const status = await this.run(['status', '--porcelain', '-z', '--no-renames', '--ignored', '--', ...paths]);
    if (await this.headHash() !== head || !(await this.resolvedConflicts()).has(name)
      || (await this.unmergedPaths()).includes(name)
      || status.split('\0').some(row => row && row[1] !== ' ')) {
      throw new Error(t('Conflict changed or has unstaged edits. Refresh the dashboard.'));
    }
    await this.run(['checkout', '-m', '--', ...paths]);
  }

  async unmergedPaths(signal?: AbortSignal) {
    const raw = await this.run(['diff', '--name-only', '--diff-filter=U', '--no-renames', '-z', '--'], undefined, signal);
    return raw.split('\0').filter(Boolean);
  }

  async bisectState(directory?: string, signal?: AbortSignal) {
    const dir = directory ?? resolve(this.repository, await this.gitDirectory(signal));
    const [started, raw] = await Promise.all([
      access(resolve(dir, 'BISECT_START')).then(() => true, () => false),
      this.run(['for-each-ref', '--format=%(refname:strip=2) %(objectname)', 'refs/bisect/'], undefined, signal)
    ]);
    const marks = new Map<string, 'bad' | 'good' | 'skip'>();
    for (const line of raw.split('\n')) {
      const [name, hash] = line.split(' ');
      if (name === 'bad') marks.set(hash, 'bad');
      else if (name.startsWith('skip-')) marks.set(hash, 'skip');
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
    const entries: StatusEntry[] = [];
    let rename: StatusEntry | undefined;
    await this.readRecords(['--no-optional-locks', 'status', '--porcelain=v2', '-z',
      includeUntracked ? '--untracked-files=all' : '--untracked-files=no'], record => {
      if (rename) {
        rename.originalPath = record;
        rename = undefined;
        return;
      }
      const kind = record[0];
      if (kind === '?') {
        entries.push({ index: '?', workingTree: '?', path: record.slice(2) });
        return;
      }
      const fields = kind === '1' ? 8 : kind === '2' ? 9 : kind === 'u' ? 10 : 0;
      if (!fields) return;
      let start = 0;
      for (let i = 0; i < fields; i++) {
        start = record.indexOf(' ', start) + 1;
        if (!start) throw new Error(t('Incomplete Git status record.'));
      }
      const [index, workingTree] = record.slice(2, 4).replace(/\./g, ' ');
      const entry = { index, workingTree, path: record.slice(start) };
      entries.push(entry);
      if (kind === '2') rename = entry;
    }, signal);
    if (rename) throw new Error(t('Missing original path in Git status.'));
    return entries;
  }

  /** Compare commits as `from..to`; omit `from` to compare a commit with its first parent (or the empty tree). */
  async diff(to: string, from?: string, options: DiffOptions = {}) {
    const { signal } = options;
    if (from !== undefined && to !== 'HEAD' && from !== 'HEAD') {
      const [target, base] = await this.commitHashes([to, from], signal);
      return this.diffResolved(target, base, options);
    }
    const target = await this.revision(to, signal);
    const parents = from === undefined ? (await this.run(['rev-list', '--parents', '-n', '1', target, '--'], undefined, signal)).trim().split(' ') : [];
    const base = from === undefined ? parents[1] : await this.revision(from, signal);
    return this.diffResolved(target, base, options);
  }

  async folderDiff(revision: string, folder: string, signal?: AbortSignal) {
    const scope = folder ? this.paths([folder]) : [];
    const hash = await this.revision(revision, signal);
    const records = fileRecords();
    await this.readRecords(['diff', '--no-relative', ...detailDiff, hash, '--', ...scope], records.accept, signal);
    const inside = (path: string) => isRepositoryPath(path) && (!folder || path.startsWith(folder + '/'));
    if (records.files.some(file => !inside(file.path) || (file.originalPath && !inside(file.originalPath))))
      throw new Error(t('Unexpected path outside the selected folder.'));
    return { hash, files: records.files };
  }

  private async diffResolved(target: string, base: string | undefined, { signal, patch: includePatch, fileLimit, page, countFiles }: DiffOptions): Promise<DiffData> {
    const common = base ? [base, target] : ['--root', target];
    const command = base ? 'diff' : 'diff-tree';
    const prefix = base ? [] : ['--no-commit-id', '-r'];
    const records = fileRecords(fileLimit, countFiles);
    const args = ['diff-tree', '--no-commit-id', '-r', ...detailDiff, ...common, '--'];
    if (page && fileLimit) {
      const rows = await page.cursor.read(this.repository, args, 'files', page.offset, fileLimit + 1, signal);
      for (const row of rows) for (const field of row.slice(0, -1).split('\0')) records.accept(field);
      return { files: records.files, more: records.more, patch: '', ...(records.more && { truncation: truncationInfo('maxEntries', fileLimit) }) };
    }
    let clipped = false;
    const [, patch] = await Promise.all([
      this.readRecords(args, records.accept, signal),
      includePatch === false ? '' : this.diffPreview([command, ...prefix, '--no-ext-diff', '--no-textconv', '-M', '-l200', '--binary', '-p', ...common, '--'], signal, () => { clipped = true; }),
    ]);
    return { files: records.files, patch, ...(countFiles && { fileCount: records.fileCount }), ...(clipped ? { truncation: truncationInfo('maxBytes', diffLimit) } : {}),
      ...(records.more && { more: true, truncation: truncationInfo('maxEntries', fileLimit!) }) };
  }

  private async readRecords(args: string[], accept: (value: string) => boolean | void, signal?: AbortSignal) {
    let tail = '';
    await this.run(args, undefined, signal, chunk => {
      const parts = (tail + chunk).split('\0');
      tail = parts.pop()!;
      for (const part of parts) if (accept(part)) return true;
      return false;
    });
  }

  async signingDiagnostics(signal?: AbortSignal, verifySSH = false) {
    const config = await gitResult(this.repository, ['config', '-z', '--get-regexp',
      '^(gpg[.]format|user[.]signingkey|gpg[.]ssh[.]allowedsignersfile)$'], { signal, maxBytes: 65536 });
    if (config.truncated || (config.code !== 0 && config.code !== 1))
      throw new GitError(['config'], config.code, config.stderr || 'Signing configuration too large');
    const values = new Map<string, string>();
    for (const entry of config.stdout.toString().split('\0')) {
      const i = entry.indexOf('\n');
      if (i > 0) values.set(entry.slice(0, i), entry.slice(i + 1).trim());
    }
    const format = verifySSH ? 'ssh' : values.get('gpg.format')?.toLowerCase() || 'openpgp';
    if (format !== 'ssh') {
      const key = values.get('user.signingkey');
      return signingStatus(format, !key ? 'missing' : /^-|[\r\n]/.test(key) ? 'invalid' : 'configured', 'missing');
    }
    const check = async (value: string | undefined, signers: boolean): Promise<SigningSetting> => {
      if (!value) return 'missing';
      const publicKey = /^(?:ssh-|ecdsa-|sk-)[\w@.-]+\s+[A-Za-z0-9+/]{32,}={0,2}(?:\s|$)/;
      if (!signers && /^(?:key::|ssh-|ecdsa-|sk-)/.test(value))
        return publicKey.test(value.replace(/^key::/, '')) ? 'configured' : 'invalid';
      const path = resolve(this.repository, value.replace(/^~(?=[/\\])/, () => homedir()));
      if (/^(?:\\\\|\/\/)/.test(path)) return 'invalid';
      try {
        signal?.throwIfAborted();
        if (!(await stat(path)).isFile()) return 'invalid';
        const file = await open(path, 'r');
        try {
          signal?.throwIfAborted();
          const buffer = Buffer.alloc(65536);
          const { bytesRead } = await file.read(buffer, 0, signers ? buffer.length : 1024, 0);
          const text = buffer.toString('utf8', 0, bytesRead).trim();
          if (!signers) return publicKey.test(text) || /^-----BEGIN (?:OPENSSH |RSA |EC |DSA |ENCRYPTED )?PRIVATE KEY-----/.test(text)
            ? 'configured' : 'invalid';
          return text.split(/\r?\n/).some(line => {
            const fields = line.trim().split(/\s+/);
            return !fields[0].startsWith('#') && fields.some((field, i) =>
              i > 0 && publicKey.test(field + ' ' + fields[i + 1]));
          }) ? 'configured' : 'invalid';
        } finally { await file.close(); }
      } catch {
        signal?.throwIfAborted();
        return 'invalid';
      }
    };
    const [key, signers] = await Promise.all([
      verifySSH ? 'configured' as const : check(values.get('user.signingkey'), false),
      check(values.get('gpg.ssh.allowedsignersfile'), true)
    ]);
    signal?.throwIfAborted();
    return signingStatus(format, key, signers);
  }

  async commitSignature(hash: string, signal: AbortSignal) {
    if (!isHash(hash)) throw new Error(t('Invalid revision'));
    const raw = await this.run(['cat-file', 'commit', hash], undefined, signal);
    if (!/^gpgsig(-sha256)? /m.test(raw.split('\n\n', 1)[0])) return;
    const signature = parseSignature(await this.run(['show', '-s', '--no-show-signature', '--format=format:%G?%x00%GS%x00%GF%x00%GK%x00%GT%x00%GP', hash, '--'], undefined, signal));
    // Git can report N for a signature it cannot decode.
    if (signature.status === 'N') signature.status = 'E';
    if (/^gpgsig(-sha256)? -----BEGIN SSH SIGNATURE-----/m.test(raw.split('\n\n', 1)[0])) {
      const status = await this.signingDiagnostics(signal, true);
      return { ...signature, ssh: true, diagnostic: status.issues.join(' ') };
    }
    return signature;
  }

  async commitDetails(revision: string, options: DiffOptions & { refs?: boolean; compare?: string; onMetadata?: (detail: CommitMetadata) => void } = {}): Promise<CommitDetails> {
    const { signal } = options;
    const hash = isHash(revision) ? revision : await this.revision(revision, signal);
    // -m with --first-parent compares merges against parent one, like diffResolved.
    if (options.patch === false && options.refs === false && !options.compare) {
      const fields: string[] = [];
      const records = fileRecords(options.fileLimit, options.countFiles);
      let metadata: CommitMetadata | undefined;
      await this.readRecords(['show', '--no-show-signature', '--no-color', '--root', '-m', '--first-parent',
        '--format=format:' + detailFormat + '%x00', ...detailDiff, hash + '^{commit}', '--'], value => {
        if (metadata) return records.accept(value);
        fields.push(value);
        if (fields.length === 10) {
          metadata = commitMetadata(fields);
          options.onMetadata?.(metadata);
        }
      }, signal);
      if (!metadata) throw new Error(t('Invalid revision'));
      return { ...metadata, refs: [], diff: { files: records.files, patch: '', ...(options.countFiles && { fileCount: records.fileCount }), ...(records.more && { more: true, truncation: truncationInfo('maxEntries', options.fileLimit!) }) }, signature: { status: '', signer: '', key: '' } };
    }

    const metadata = this.run(['show', '-s', '--no-show-signature', '--format=format:' + detailFormat, hash + '^{commit}', '--'], undefined, signal)
      .then(raw => {
        const detail = commitMetadata(raw.split('\0'));
        options.onMetadata?.(detail);
        return detail;
      });
    const [detail, refs, diff] = await Promise.all([
      metadata,
      options.refs === false ? [] : this.directRefs(hash, signal),
      options.compare === undefined
        ? metadata.then(detail => this.diffResolved(hash, detail.parents[0], options))
        : isHash(options.compare) ? this.diffResolved(hash, options.compare, options)
        : this.revision(options.compare, signal).then(base => this.diffResolved(hash, base, options))
    ]);
    return { ...detail, refs, diff, signature: { status: '', signer: '', key: '' } };
  }

  async fileHistory(path: string, revision?: string, range?: [number, number], signal?: AbortSignal, limit = 100, skip = 0, cursor?: GitCursor) {
    this.paths([path]);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 250 || !Number.isSafeInteger(skip) || skip < 0) throw new Error(t('Invalid pagination'));
    // --follow resumes at the lookahead hash and its historical filename.
    const offset = range ? 0 : skip;
    const args = ['log', '--no-show-signature', '--no-color', '--no-ext-diff', '--no-textconv',
      '--format=%x00%H%x00%P%x00%an%x00%aI%x00%s%x00'];
    if (range) {
      if (!range.every(Number.isSafeInteger) || range[0] < 1 || range[1] < range[0]) throw new Error(t('Invalid selection'));
      args.push('-L', range.join(',') + ':' + path);
    } else args.push(`--max-count=${offset + limit + 1}`, '--follow', '--name-status', '-z');
    if (revision) args.push(await this.revision(revision, signal));
    if (!range) args.push('--', path);
    let output: string;
    let truncated = false;
    let more = false;
    try {
      if (range) {
        const reader = cursor ?? new GitCursor();
        try {
          const rows = await reader.read(this.repository, args, 'range', skip, limit + 1, signal);
          let bytes = 0;
          for (let i = 0; i < rows.length; i++) {
            if (bytes >= diffLimit || i === limit) { rows.length = i; more = true; break; }
            bytes += Buffer.byteLength(rows[i]);
          }
          output = rows.map(row => row.slice(0, -1)).join('');
          truncated = output.includes('[Diff truncated]');
        } finally { if (!cursor) reader.dispose(); }
      } else output = await this.run(args, undefined, signal);
    }
    catch (error) {
      if (revision) throw error;
      await this.unbornHead(error, signal);
      return { commits: [], truncated, hasMore: false, next: undefined };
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
    const hasMore = !!next || more;
    return { commits: result.slice(offset, offset + limit), truncated,
      ...(truncated && { truncation: truncationInfo('maxBytes', diffLimit) }), hasMore, next: range ? undefined : next };
  }

  async fileDiffPage(hash: string, path: string, offset: number, signal: AbortSignal, viewport?: (text: string) => void, previousPath?: string) {
    this.paths([path]);
    if (!isHash(hash) || !Number.isSafeInteger(offset) || offset < 0) throw new Error(t('Invalid revision'));
    if (previousPath) this.paths([previousPath]);
    let old = 0, next = 0, continuation = '';
    let bytes = 0, lines = 0, firstLine = 1, lastLine = 0, nextHunk = -1;
    let text = '', size = 0, complete = false, prefix = '', lineStart = 0;
    await this.run(['diff-tree', '--root', '-m', '--first-parent', '--no-commit-id', '-r',
      '--no-ext-diff', '--no-textconv', '--no-color', '-p', '-M', '-l200', hash, '--', path, ...(previousPath ? [previousPath] : [])], undefined, signal, chunk => {
      for (let i = 0; i < chunk.length;) {
        const newline = chunk.indexOf('\n', i);
        const end = newline < 0 ? chunk.length : newline + 1;
        const part = chunk.slice(i, end);
        prefix = (prefix + part.slice(0, 96)).slice(0, 96);
        if (newline >= 0 && lineStart < offset) {
          const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)/.exec(prefix);
          if (header) { old = Number(header[1]); next = Number(header[2]); }
          else if (old || next) {
            if (' -'.includes(prefix[0])) old++;
            if (' +'.includes(prefix[0])) next++;
          }
        }
        if (!size && bytes === offset && offset && (old || next)) continuation = '@@ -' + old + ' +' + next + ' @@ (continued)\n';
        if (nextHunk < 0 && lineStart > offset && prefix.startsWith('@@ ')) nextHunk = lineStart;
        const data = Buffer.from(part);
        if (!complete && bytes + data.length > offset) {
          if (!size) firstLine = lines + 1;
          const start = Math.max(0, offset - bytes);
          let stop = Math.min(data.length, start + diffLimit - size);
          while (stop > start && stop < data.length && (data[stop] & 192) === 128) stop--;
          text += data.toString('utf8', start, stop);
          size += stop - start;
          if (stop > start) lastLine = lines + 1;
          complete = stop < data.length || size >= diffLimit || (newline >= 0 && lines + 2 - firstLine >= 10000);
        }
        if (viewport && (lastLine - firstLine >= 79 || size >= 32768)) {
          viewport(continuation + text);
          viewport = undefined;
        }
        bytes += data.length;
        if (newline >= 0) { lines++; prefix = ''; lineStart = bytes; }
        i = end;
      }
      return false;
    });
    return { text, continuation, firstLine, lastLine, lines: lines + Number(bytes > lineStart), offset,
      end: offset + size, bytes, nextHunk, truncated: offset > 0 || offset + size < bytes,
      hasMoreChunks: offset + size < bytes,
      nextOffset: offset + size,
      hunkIndex: nextHunk < 0 ? undefined : nextHunk,
      ...(offset + size < bytes && { truncation: lastLine - firstLine + 1 >= 10000
        ? truncationInfo('maxLines', 10000) : truncationInfo('maxBytes', diffLimit) }) };
  }

  /** Unified diff for one file against the first parent, including root commits. */
  async fileHistoryDiff(revision: string, path: string, previousPath?: string, signal?: AbortSignal, viewport?: (text: string) => void): Promise<string> {
    this.paths(previousPath === undefined ? [path] : [path, previousPath]);
    const hash = await this.revision(revision, signal);
    const args = ['diff-tree', '--root', '-m', '--first-parent', '--no-commit-id', '-r', '--no-ext-diff', '--no-textconv', '--no-color', '-p', '-M', '-l200', hash, '--', path, ...(previousPath ? [previousPath] : [])];
    if (!viewport) return this.diffPreview(args, signal);
    let text = '', lines = 0, clipped = false;
    await runGit(this.repository, args, { signal, maxBytes: diffLimit, onTruncate: () => { clipped = true; },
      consume(chunk) {
        let start = 0;
        for (let i = chunk.indexOf('\n'); i >= 0; i = chunk.indexOf('\n', i + 1)) {
          lines++;
          if (lines === 80) {
            text += chunk.slice(start, i + 1);
            start = i + 1;
            viewport?.(text);
          }
          if (lines > 10000) {
            text += chunk.slice(start, i);
            clipped = true;
            return true;
          }
        }
        text += chunk.slice(start);
        return false;
      }
    });
    return text + (clipped ? truncatedDiff : '');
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

  async stageChanges(paths: string[], includeNew: boolean, signal?: AbortSignal) {
    if (!includeNew) {
      // VS Code can put untracked files in Changes. Git add -u rejects their pathspecs.
      const tracked = new Set((await this.status(false)).map(entry => entry.path));
      paths = paths.filter(path => tracked.has(path));
      if (!paths.length) return;
    }
    await this.run(['add', includeNew ? '-A' : '-u', '--pathspec-from-file=-', '--pathspec-file-nul'],
      this.paths(paths).join('\0') + '\0', signal);
  }

  async headHash(signal?: AbortSignal) {
    try { return await this.revision('HEAD', signal); }
    catch (error) { await this.unbornHead(error, signal); return ''; }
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
    checks: (index: GitService, files: string[]) => Promise<boolean>, fromIndex: boolean | 'list' = false, fixup?: string,
    partial = new Map<string, PartialFile>()) {
    return this.withSelectionIndex(paths, fromIndex, async (index, files, head, before) => {
      if (!await checks(index, files)) return false;
      if (head !== await this.headHash() || before !== await this.stagedTree())
        throw new Error(t('HEAD or the index changed during checks. Review and retry.'));
      await index.commitIndex(message, options, false, fixup);
      try {
        if (before !== await this.stagedTree()) throw new Error(t('The index changed during the commit.'));
        // Merge committed worktree regions into the original index, retaining
        // all unrelated staged regions, even in the same file.
        const working = [...partial.values()].flatMap(file => file.working ?? []);
        if (working.length) await this.run(['apply', '--cached', '--whitespace=nowarn', '-'], working.join(''));
        const reset = files.filter(path => !partial.get(path)?.staged);
        if (reset.length) await this.run(['reset', '-q', '--pathspec-from-file=-', '--pathspec-file-nul', 'HEAD'], reset.join('\0') + '\0');
      } catch (error) {
        throw new Error(t('Commit succeeded. Review the index before continuing. {0}', String(error)));
      }
      return true;
    }, undefined, partial);
  }

  private async withSelectionIndex<T>(paths: string[], fromIndex: boolean | 'list' | Set<string>,
    work: (index: GitService, files: string[], head: string, before: string) => Promise<T>, signal?: AbortSignal, partial = new Map<string, PartialFile>()) {
    const selected = new Set(this.paths(paths));
    const head = await this.headHash(signal);
    const before = await this.stagedTree(signal);
    const merging = await access(resolve(this.repository, await this.gitDirectory(signal), 'MERGE_HEAD')).then(() => true, () => false);
    if (merging && (await this.stagedFiles(signal)).some(file => !selected.has(file)))
      throw new Error(t('Include all staged merge changes before completing the merge.'));
    const folder = await mkdtemp(resolve(tmpdir(), 'igg-index-'));
    try {
      const index = new GitService(this.repository, resolve(folder, 'index'));
      await index.run(['read-tree', fromIndex === true ? before : head || '--empty'], undefined, signal);
      if (fromIndex === 'list' || fromIndex instanceof Set) {
        // Copy only the selected index entries. Preserve partial staging within the list.
        const staged = fromIndex instanceof Set ? fromIndex : new Set(await this.stagedFiles(signal));
        for (const [path, file] of partial) {
          if (file.staged !== staged.has(path)) throw new Error(t('The index changed. Review staged changes and retry.'));
          for (const patch of file.patches) await index.run(['apply', '--cached', '--whitespace=nowarn', '-'], patch);
        }
        paths = paths.filter(path => !partial.has(path));
        const cached = paths.filter(path => staged.has(path));
        const working = paths.filter(path => !staged.has(path));
        if (cached.length) await index.run(['restore', '--staged', '--source=' + before,
          '--pathspec-from-file=-', '--pathspec-file-nul'], cached.join('\0') + '\0', signal);
        if (working.length) await index.stageChanges(working, true, signal);
      } else if (!fromIndex) await index.stageChanges([...selected], true);
      const files = await index.stagedFiles(signal);
      if (!files.length) throw new Error(t('The selected files have no changes to commit.'));
      if (files.some(file => !selected.has(file))) throw new Error(t('The selection changed. Refresh and retry.'));
      signal?.throwIfAborted();
      return await work(index, files, head, before);
    } finally { await rm(folder, { recursive: true, force: true, maxRetries: 3 }); }
  }

  async stagedTree(signal?: AbortSignal) {
    return (await this.run(['write-tree'], undefined, signal)).trim();
  }

  async stagedFiles(signal?: AbortSignal) {
    const files = await this.run(['diff', '--cached', '--no-renames', '--name-only', '-z', '--'], undefined, signal);
    return files.split('\0').filter(Boolean);
  }

  async unstagedCheckPaths(paths: string[], signal?: AbortSignal) {
    const changed = new Set<string>();
    for (let i = 0; i < paths.length; i += 64) {
      const batch = this.paths(paths.slice(i, i + 64));
      const names = await this.run(['diff', '--name-only', '--no-renames', '--no-ext-diff', '--no-textconv',
        '-z', '--', ...batch], undefined, signal);
      for (const name of names.split('\0')) if (name) changed.add(name);
    }
    return changed;
  }

  async checkPatch(signal?: AbortSignal, workingPath?: string) {
    return this.run(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--inter-hunk-context=0', '-U0',
      ...(workingPath ? ['--no-renames', '--', ...this.paths([workingPath])]
        : ['--cached', '--find-renames', '-l200', '--raw', '-z', '-p', '--'])], undefined, signal);
  }

  async stagedTodos(signal?: AbortSignal) {
    let count = 0;
    const preview: string[] = [];
    const scan = todoScanner((file, hunk, line) => {
      if (++count <= 100) preview.push(file, hunk, line.slice(0, 512));
    });
    await this.run(['diff', '--cached', '--find-renames', '-l200', '--no-color', '--no-ext-diff', '--no-textconv', '-U0', '--'],
      undefined, signal, scan);
    scan('\n');
    return { count, preview: preview.join('\n') };
  }

  async selectionPatch(paths: string[], staged: Set<string>) {
    return this.withSelectionIndex(paths, staged, index => runGit(this.repository,
      ['diff', '--cached', '--binary', '--full-index', '--no-color', '--no-ext-diff', '--no-textconv',
        '--src-prefix=a/', '--dst-prefix=b/', '--'], { env: { GIT_INDEX_FILE: index.indexFile! } }));
  }

  async stagedPatch() {
    return gitText(this.repository, ['diff', '--cached', '--binary', '--full-index', '--no-color', '--no-ext-diff',
      '--no-textconv', '-U3', '--'], { category: 'blob', env: this.indexFile ? { GIT_INDEX_FILE: this.indexFile } : {} });
  }

  async runAutosquash(args: string[]) {
    await gitText(this.repository, args, { env: { GIT_SEQUENCE_EDITOR: ':', GIT_EDITOR: ':', GIT_MERGE_AUTOEDIT: 'no' } });
  }

  async commitIndex(message: string, options: CommitOptions, messageOnly = false, fixup?: string) {
    if ((!fixup && !message.trim()) || message.includes('\0')) throw new Error(t('Enter a commit message.'));
    const args = commitArguments(options, fixup);
    // Exclude anything staged while the user was editing a message-only commit.
    if (messageOnly) args.push('--only', '--allow-empty');
    await this.run(args, fixup ? undefined : message);
  }

  async remoteNames(signal?: AbortSignal) {
    return (await this.run(['remote'], undefined, signal)).split('\n').filter(Boolean);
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
    await this.pushRef(remote, ref, true);
  }

  async pushRef(remote: string, ref: string, upstream = false) {
    const repository = await getGitRepository(this.repository);
    if (repository) return repository.push(remote, ref, upstream);
    await this.run(['push', ...(upstream ? ['-u'] : []), '--', remote, ref]);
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
    if (!forceWithLeaseFrom) return this.pushRef(destination.remote, source + ':' + destination.ref);
    const flags = leaseFlags(await this.run(['--version']));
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
    if (autoStash && await this.run(['ls-files', '--unmerged', '-z', '--'])) return 'autostash-conflict';
  }

  async pullUpstream(strategy: string, autoStash = true): Promise<'autostash-conflict' | void> {
    await this.run(updateProjectArgs(strategy, autoStash));
    return this.integrationResult(autoStash);
  }

  async integrationTarget(target: string) {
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

  async checkoutRef(ref: string, localName?: string, force = false): Promise<void> {
    const match = /^refs\/(heads|remotes|tags)\/(.+)$/.exec(ref);
    if (!match || match[2].startsWith('-')) throw new Error(t('Invalid checkout ref'));
    const [, kind, name] = match;
    // Refuse stale sidebar entries rather than resolving a tag, commit or file of the same name.
    await this.run(['show-ref', '--verify', ref]);
    if (kind === 'remotes') {
      localName ??= name.slice(name.indexOf('/') + 1);
      await this.validateBranch(localName);
      await this.run(['checkout', ...(force ? ['--force'] : []), '-b', localName, '--track', ref]);
    } else {
      await this.run(['checkout', ...(force ? ['--force'] : []), kind === 'heads' ? name : ref, '--']);
    }
  }

  /** Destructive operations require confirmation by the caller before invoking this method.
   * fetch/push/pull accept a configured remote name or an empty string for Git's default.
   * stash accepts an optional message as target; stash operations accept stash@{n} or empty for the latest.
   * createBranch/createTag use target as the starting commit and extra as the new name.
   */
  async action(action: string, target: string, extra?: string, force = false): Promise<void> {
    this.refIndex = undefined;
    const tag = async (name: string) => {
      if (!isArgument(name)) throw new Error(t('Invalid tag'));
      await this.run(['check-ref-format', `refs/tags/${name}`]);
    };
    switch (action) {
      case 'checkout': {
        if (!isArgument(target)) throw new Error(t('Invalid target'));
        if (target.startsWith('refs/')) return this.checkoutRef(target, extra, force);
        if (await this.hasLocalBranch(target)) return this.checkoutRef('refs/heads/' + target, undefined, force);
        if (!/^[a-f0-9]{7,64}$/i.test(target)) {
          const ref = (await this.run(['rev-parse', '--verify', '--symbolic-full-name', '--end-of-options', target])).trim();
          return this.checkoutRef(ref, extra, force);
        }
        // Only explicit commit checkout from the log should resolve a detached revision.
        await this.revision(target);
        await this.run(['switch', ...(force ? ['--force'] : []), '--detach', '--', target]);
        return;
      }
      case 'rebase':
        await this.rebaseBranch(target);
        return;
      case 'merge':
        await this.run(mergeArguments(await this.integrationTarget(target), extra));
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
        const sign = await this.run(['config', '--bool', '--default=false', '--get', 'tag.gpgSign']);
        const options = sign.trim() === 'true' ? ['-s', '-m', extra!] : [];
        await this.run(['tag', ...options, '--', extra!, hash]);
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
            if (action === 'stashDrop') await repository.dropStash(index);
            else {
              try {
                if (action === 'stashApply') await repository.applyStash(index);
                else await repository.popStash(index);
              } finally { await notifyConflicts(this.repository); }
            }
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
        if (repository && !target) {
          try { await repository[action](); }
          finally { if (action === 'pull') await notifyConflicts(this.repository); }
          return;
        }
        if (target) {
          if (target.startsWith('-') || target.includes('\0') || !(await this.run(['remote'])).split('\n').includes(target)) throw new Error(t('Invalid remote'));
          if (repository && action !== 'pull') return repository[action](target);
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
}

export function parseSignature(raw: string) {
  const [code, signer = '', fingerprint, key = '', trust, primary] = raw.split('\0');
  return { status: /^[GBUXYREN]$/.test(code) ? code : '?', signer, key: fingerprint || key, ...(trust && { trust }), ...(primary && primary !== fingerprint && { primary }) };
}
