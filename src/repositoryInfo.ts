import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';

export async function graphModified(info: string) {
  const times = await Promise.all(['commit-graph', 'commit-graphs/commit-graph-chain', 'commit-graphs/commit-graph-chain.info'].map(async name => {
    const file = await stat(resolve(info, name)).catch(() => undefined);
    return file?.isFile() && file.size ? file.mtimeMs : 0;
  }));
  return Math.max(...times);
}

export function parseRemotes(raw: string) {
  const remotes = new Map<string, { name: string; fetch: string[]; push: string[] }>();
  for (const line of raw.split('\n')) {
    const match = /^(\S+)\s+(.*?) \((fetch|push)\)$/.exec(line);
    if (!match) continue;
    const [, name, url, kind] = match;
    const entry = remotes.get(name) ?? { name, fetch: [], push: [] };
    entry[kind as 'fetch' | 'push'].push(url);
    remotes.set(name, entry);
  }
  return [...remotes.values()];
}

export function parseSubmodules(raw: string) {
  return raw.split('\n').flatMap(line => {
    const match = /^([ +U-])([a-f0-9]{40,64}) (.+?)(?: \(([^ ]+)\))?$/.exec(line);
    if (!match) return [];
    const [, status, hash, path, description] = match;
    return [{ status, hash, path, description }];
  });
}

export interface Worktree {
  path: string;
  head?: string;
  branch?: string;
  bare?: boolean;
  detached?: boolean;
  locked?: string;
  prunable?: string;
}

/** -z avoids Git quoting paths and multiline lock reasons. */
export function parseWorktrees(raw: string): Worktree[] {
  const entries: Worktree[] = [];
  let current: Worktree | undefined;
  for (const line of raw.split(raw.includes('\0') ? '\0' : '\n')) {
    const key = line.split(' ', 1)[0];
    const value = line.slice(key.length + 1);
    if (key === 'worktree') {
      current = { path: value };
      entries.push(current);
    } else if (current) {
      if (key === 'HEAD') current.head = value;
      if (key === 'branch') current.branch = value.replace(/^refs\/heads\//, '');
      if (key === 'bare' || key === 'detached') current[key] = true;
      if (key === 'locked' || key === 'prunable') current[key] = value;
    }
  }
  return entries;
}

export function parseReflog(raw: string) {
  // --date=relative puts the event age in %gd in place of its index.
  return raw.split('\n').flatMap((line, index) => {
    const [hash, ref, author, subject] = line.split('\0');
    const age = /^HEAD@\{(.+)\}$/.exec(ref)?.[1];
    if (!age || subject === undefined || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash)) return [];
    const verb = subject.split(':', 1)[0];
    const action = verb === 'commit (amend)' ? 'amend' : verb.split(/[ (]/)[0];
    return [{ hash, selector: 'HEAD@{' + index + '}', subject, age, author, action }];
  });
}

export async function idleMaintenance(signal: AbortSignal, busy: () => boolean) {
  const { setTimeout } = await import('node:timers/promises');
  do {
    await setTimeout(3000, undefined, { signal });
  } while (busy());
  signal.throwIfAborted();
}
