import { Commit, GitService, LogOptions, Ref } from './gitService';
import { errorMessage } from './gitApi';

type Group = 'branch' | 'author' | 'repository' | 'file' | 'folder' | 'commitType';

export function timelineGroup(value: unknown): Group {
  return value === 'author' || value === 'repository' || value === 'file' || value === 'folder' || value === 'commitType' ? value : 'branch';
}

const commitTypes = ['feat', 'fix', 'refactor', 'perf', 'test', 'docs', 'chore', 'ci', 'build', 'style', 'other'];

export function commitType(subject: string) {
  const type = /^([a-zA-Z]+)(?:\([^)]+\))?!?:\s/.exec(subject)?.[1].toLowerCase();
  return type && commitTypes.includes(type) ? type : 'other';
}

export function timelineFolder(path: string, filters: string[] = []) {
  let start = 0;
  for (const filter of filters) {
    const prefix = filter.replace(/^\.\//, '').replace(/\/+$/, '') + '/';
    if (path.startsWith(prefix)) start = Math.max(start, prefix.length);
  }
  const slash = path.indexOf('/', start);
  return path.slice(0, slash < 0 ? start : slash + 1) || '(root)';
}

interface Source {
  git: GitService;
  scope: LogOptions;
  refs: Ref[];
  repo?: number;
  matchMessages?: (count: number, signal: AbortSignal) => Promise<Commit[]>;
}
export class Timeline {
  private request?: AbortController;
  hashes = new Set<string>();
  cancel() { this.request?.abort(); this.hashes.clear(); }

  async load(id: number, sources: Source[], send: (message: object) => unknown, group: Group = 'branch') {
    this.cancel();
    const { signal } = this.request = new AbortController();
    const limit = Math.max(1, Math.floor(10000 / Math.max(1, sources.length)));
    const points = [];
    const files = new Map<string, number[]>();
    const byPath = group === 'file' || group === 'folder';
    const fileLimit = group === 'folder' ? 25 : sources.some(({ scope }) => scope.path || scope.paths?.length) ? 50 : 20;
    let remaining = 250000;
    let truncated = false;
    try {
      for (const { git, scope, refs, repo, matchMessages } of sources) {
        const rows = matchMessages ? await matchMessages(limit + 1, signal)
          : await git.log({ ...scope, timeline: true, signal, limit: limit + 1 });
        signal.throwIfAborted();
        if (rows.length > limit) { truncated = true; rows.pop(); }
        if (byPath && remaining) {
          const filters = scope.paths?.length ? scope.paths : scope.path ? [scope.path] : [];
          const indices = new Map(rows.map((row, i) => [row.hash, points.length + i]));
          await git.timelineFiles(rows, scope, signal, (hash, path) => {
            const index = indices.get(hash);
            if (index === undefined) return false;
            const key = group === 'folder' ? timelineFolder(path, filters) : path;
            const commits = files.get(key);
            // The name-only stream emits all paths for one commit together.
            if (!commits) files.set(key, [index]);
            else if (commits[commits.length - 1] !== index) commits.push(index);
            return --remaining === 0;
          });
          signal.throwIfAborted();
        }
        const branches = new Map<string, string>();
        const tags = new Map<string, string[]>();
        for (const { name, hash } of refs) {
          if (name.startsWith('refs/tags/')) {
            const list = tags.get(hash) || [];
            list.push(name.slice(10));
            tags.set(hash, list);
          } else if (name.startsWith('refs/heads/') || !branches.has(hash)) {
            branches.set(hash, name.replace(/^refs\/(heads|remotes)\//, ''));
          }
        }
        // Git stores branch tips only. Follow first parents for shared history.
        for (const row of rows) {
          const branch = branches.get(row.hash) || scope.revision?.replace(/^refs\/(heads|remotes)\//, '') || '';
          if (branch && row.parents[0] && !branches.has(row.parents[0])) branches.set(row.parents[0], branch);
          const hash = repo === undefined ? row.hash : repo + ':' + row.hash;
          points.push({ hash, repo, branch, commitType: commitType(row.subject), tags: tags.get(row.hash), author: row.author, date: row.date });
        }
      }
      this.hashes = new Set(points.map(point => point.hash));
      const lanes = byPath ? [...files]
        .sort(([a, x], [b, y]) => y.length - x.length || a.localeCompare(b))
        .slice(0, fileLimit) : undefined;
      await send({ type: 'activity', id, points, commitTypes, truncated, lanes, fileLimit, partialFiles: !remaining, capped: files.size > fileLimit });
    } catch (error) {
      if (!signal.aborted) await send({ type: 'activity', id, error: errorMessage(error) });
    }
  }
}
