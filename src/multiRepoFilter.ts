import { filterPaths } from './graphMessages';
import { Worker } from 'node:worker_threads';
import { GitCursor } from './gitCursor';
import { Commit, GitService, LogOptions, Ref } from './gitService';
import { errorMessage } from './gitApi';
import { t } from './l10n';
import { isRecord, isRepositoryPath } from './validation';

export function mergePage(pages: Commit[][], limit: number) {
  const remaining = pages.map(() => [] as Commit[]);
  const rows = [];
  for (const [repo, page] of pages.entries())
    for (const commit of page) rows.push({ repo, commit, time: Date.parse(commit.date) || 0 });
  rows.sort((a, b) => b.time - a.time || a.repo - b.repo);
  const commits = [];
  for (const { repo, commit } of rows) {
    if (commits.length >= limit) remaining[repo].push(commit);
    else commits.push({ ...commit, repo, hash: repo + ':' + commit.hash, parents: commit.parents.map(hash => repo + ':' + hash) });
  }
  return { commits, remaining, hasMore: rows.length > limit };
}

interface Scope { enabled: boolean; branch: string; path: string }
interface Filters {
  roots: Scope[];
  author: string;
  since: string;
  until: string;
  text: string;
  hash: string;
  messageOnly: boolean;
  regex: boolean;
  caseSensitive: boolean;
  simplified?: boolean;
  firstParent: boolean;
  noMerges: boolean;
  mode: string;
  pickaxe: string;
  pattern: boolean;
}

function parseFilters(value: unknown, count: number): Filters {
  const invalid = () => { throw new Error(t('Invalid repository filters.')); };
  if (!isRecord(value)) return invalid();
  const string = (input: unknown) => input === undefined ? '' :
    typeof input === 'string' && !input.includes('\0') ? input : invalid();
  const date = (input: unknown) => {
    const day = string(input);
    if (day && (!/^\d{4}-\d\d-\d\d$/.test(day) || !Number.isFinite(Date.parse(day)) ||
        new Date(day).toISOString().slice(0, 10) !== day)) return invalid();
    return day;
  };
  const roots = value.roots ?? Array.from({ length: count }, () => ({ enabled: true }));
  if (!Array.isArray(roots) || roots.length !== count) return invalid();
  return {
    roots: roots.map(root => {
      if (!isRecord(root) || typeof root.enabled !== 'boolean') return invalid();
      const path = string(root.path);
      return { enabled: root.enabled, branch: string(root.branch), path };
    }),
    pickaxe: string(value.pickaxe), pattern: value.pattern === true,
    author: string(value.author), since: date(value.since), until: date(value.until),
    hash: string(value.hash), messageOnly: value.messageOnly === true,
    text: string(value.text), regex: value.regex === true, caseSensitive: value.caseSensitive === true,
    simplified: value.simplified === true, firstParent: value.firstParent === true, noMerges: value.noMerges === true, mode: string(value.mode)
  };
}

// Run user expressions outside the extension host, including matches against the
// hash. Git's --grep only sees the message. Termination also interrupts RegExp.test.
function matcher(filters: Filters, signal: AbortSignal) {
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const pattern = new RegExp(workerData.text, workerData.flags);
    parentPort.on('message', batch => parentPort.postMessage(batch.map(([hash, message]) =>
      pattern.test(hash) || pattern.test(message))));
  `, { eval: true, workerData: { text: filters.text, flags: filters.caseSensitive ? 'm' : 'im' } });
  const stop = () => { void worker.terminate(); };
  signal.addEventListener('abort', stop, { once: true });
  return {
    test(batch: string[][]) {
      return new Promise<boolean[]>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(t('Regular expression timed out.'))), 2000);
        const cleanup = () => {
          clearTimeout(timeout);
          worker.removeAllListeners();
        };
        worker.once('message', matches => { cleanup(); resolve(matches); });
        worker.once('error', error => { cleanup(); reject(error); });
        worker.once('exit', () => { cleanup(); reject(signal.reason); });
        worker.postMessage(batch.map(fields => [fields[0], fields[6]]));
      });
    },
    dispose() { signal.removeEventListener('abort', stop); stop(); }
  };
}

interface Stream { matched?: boolean; cursor: GitCursor; offset: number; pending: Commit[]; done: boolean; refs: Ref[] }
function stream(): Stream { return { cursor: new GitCursor(), offset: 0, pending: [], done: false, refs: [] }; }

function resolveBranch(refs: Ref[], name: string) {
  return refs.find(ref => ref.name.replace(/^refs\/(heads|remotes)\//, '') === name)?.name || name;
}

function logScope(filters: Filters, refs: Ref[], root: Scope): LogOptions {
  const { author, since, until, text, regex, caseSensitive, firstParent, noMerges, pickaxe, pattern, mode } = filters;
  const tips = root.branch.split(' ').filter(Boolean).map(name => {
    const revision = resolveBranch(refs, name);
    const ref = refs.find(ref => ref.name === revision && !ref.nonCommitType && /^refs\/(heads|remotes|tags)\//.test(revision));
    if (!ref) throw new Error(t('Unknown branch: {0}', revision));
    return ref;
  });
  const paths = filterPaths(root.path);
  if (!paths.every(isRepositoryPath)) throw new Error(t('Enter a repository-relative path.'));
  return {
    simplified: filters.simplified, all: !tips.length,
    ...(tips.length > 1 ? { branchTips: tips.map(ref => ref.hash) } : { revision: tips[0]?.name }),
    committerDate: true, paths, author: author || undefined,
    since: since ? since + ' 00:00:00' : undefined, until: until ? until + ' 23:59:59' : undefined,
    hash: filters.hash, messageOnly: filters.messageOnly,
    text, regex, caseSensitive, firstParent, noMerges, pickaxe, pattern,
    mode: mode === 'literal' || mode === 'pattern' ? mode : 'message'
  };
}

async function read(git: GitService, source: Stream, filters: Filters, scope: Scope, count: number, signal: AbortSignal) {
  const { cursor, offset } = source;
  const { text, regex, caseSensitive, firstParent, noMerges, author, since, until, mode } = filters;
  const options = logScope(filters, source.refs, scope);
  const code = mode === 'literal' || mode === 'pattern';
  if (filters.hash || filters.messageOnly || filters.pickaxe || !text || code || (!regex && !/^[a-f0-9]+$/i.test(text))) {
    // Resume sparse GitService searches at the first unread candidate.
    const filtered = !!(filters.hash || filters.pickaxe || text || author || since || until || scope.path);
    let next: number | undefined;
    const commits = await git.log({ ...options, cursor,
      skip: filtered ? 0 : offset, scanOffset: offset, limit: count + (filtered ? 1 : 0), signal,
      onNextWindow: start => { next = start; } });
    if (commits.length > count) commits.pop();
    source.offset = next ?? offset + commits.length;
    source.done = filtered ? next === undefined : commits.length < count;
    source.pending.push(...commits);
    return;
  }
  const args = ['log', '--no-show-signature', '-z', '--format=tformat:%H%x00%P%x00%an%x00%ae%x00%cI%x00%s%x00%B'];
  if (author) args.push('--fixed-strings', '--author=' + author);
  if (since) args.push('--since=' + since + ' 00:00:00');
  if (until) args.push('--until=' + until + ' 23:59:59');
  if (firstParent) args.push('--first-parent');
  else if (filters.simplified) args.push('--simplify-by-decoration', '--parents');
  if (noMerges) args.push('--no-merges');
  args.push(...(options.branchTips ?? [options.revision || '--all']), '--', ...options.paths!);
  const query = caseSensitive ? text : text.toLowerCase();
  let pattern: ReturnType<typeof matcher> | undefined;
  try {
    while (count > 0) {
      const records = await cursor.read(git.repository, args, 'message', source.offset, 256, signal);
      signal.throwIfAborted();
      if (!records.length) { source.done = true; break; }
      const fields = records.map(record => record.split('\0'));
      const matches = regex ? await (pattern ??= matcher(filters, signal)).test(fields) :
        fields.map(row => row[0].startsWith(query) || (caseSensitive ? row[6] : row[6].toLowerCase()).includes(query));
      for (const [i, [hash, parents, name, email, date, subject]] of fields.entries()) {
        source.offset++;
        if (!matches[i]) continue;
        source.pending.push({ hash, parents: parents ? parents.split(' ', firstParent ? 1 : undefined) : [], author: name, email, date, subject });
        if (!--count) break;
      }
    }
  } finally { pattern?.dispose(); }
}

export type Status = 'disabled' | 'loading' | 'ready' | 'empty' | 'error';
export class MultiRepoFilter {
  private streams: Stream[] = [];
  private filters: Filters;
  private active?: AbortController;
  constructor(private services: GitService[], private status: (index: number, state: Status, message?: string, branches?: string[]) => void) { this.filters = parseFilters({}, services.length); }

  dispose() {
    this.active?.abort();
    this.streams.forEach(source => source.cursor.dispose());
  }

  reset(value: unknown) {
    this.dispose();
    this.filters = parseFilters(value, this.services.length);
  }

  timelineSources(trees: Ref[][]) {
    const filters = this.filters;
    return filters.roots.flatMap((root, repo) => {
      if (!root.enabled) return [];
      const refs = trees[repo] || [];
      let scope: LogOptions;
      try { scope = logScope(filters, refs, root); }
      catch { return []; } // The graph already reports invalid scopes per repository.
      const git = this.services[repo];
      // Multi-root regexes also match hashes. Use the same cancellable worker
      // over message records, without touching the displayed graph cursor.
      const matchMessages = filters.regex && filters.text && !filters.pickaxe && scope.mode === 'message'
        ? async (count: number, signal: AbortSignal) => {
          const source = stream();
          source.refs = refs;
          try {
            await read(git, source, filters, root, count, signal);
            return source.pending;
          } finally { source.cursor.dispose(); }
        } : undefined;
      return [{ git, refs, repo, scope, matchMessages }];
    });
  }

  async page(limit: number, append: boolean, signal: AbortSignal,
    preview?: (rows: ReturnType<typeof mergePage>['commits'], refs: Ref[][]) => void) {
    signal.throwIfAborted();
    if (!append) {
      this.dispose();
      this.streams = this.services.map(stream);
    }
    const controller = this.active = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    const streams = this.streams, filters = this.filters;
    const pages = streams.map(() => [] as Commit[]);
    const refs = streams.map(source => source.refs);
    const enabled = filters.roots.flatMap((scope, i) => scope.enabled && !streams[i].done ? [i] : []);
    const parallel = 2;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let next = 0;
    filters.roots.forEach((root, i) => {
      if (!root.enabled) this.status(i, 'disabled');
      else if (!streams[i].done) this.status(i, 'loading');
      else pages[i] = streams[i].pending;
    });
    try {
      await Promise.all(enabled.slice(0, parallel).map(async () => {
        while (next < enabled.length) {
          const i = enabled[next++], source = streams[i], git = this.services[i];
          const { signal } = controller;
          signal.throwIfAborted();
          try {
            if (!append) refs[i] = source.refs = await git.refs(signal);
            signal.throwIfAborted();
            while (!source.done && source.pending.length <= limit) {
              await read(git, source, filters, filters.roots[i], limit + 1 - source.pending.length, signal);
              signal.throwIfAborted();
            }
            source.matched ||= source.pending.length > 0;
            this.status(i, source.matched ? 'ready' : 'empty', undefined,
              append ? undefined : refs[i].map(ref => ref.name).filter(name => /^refs\/(heads|remotes)\//.test(name)));
          } catch (error) {
            signal.throwIfAborted();
            source.done = true;
            refs[i] = source.refs = [];
            this.status(i, 'error', errorMessage(error));
          } finally {
            // A paused cursor can still own a live Git process.
            if (source.done || enabled.length > parallel) source.cursor.dispose();
          }
          pages[i] = source.pending;
          if (!append && preview && !timer) timer = setTimeout(() => {
            timer = undefined;
            if (!signal.aborted) preview(mergePage(pages, limit).commits, refs);
          }, 100);
        }
      }));
      controller.signal.throwIfAborted();
      const result = mergePage(pages, limit);
      streams.forEach((source, i) => { source.pending = result.remaining[i]; });
      return { ...result, trees: refs };
    } finally { clearTimeout(timer); signal.removeEventListener('abort', abort); }
  }
}
