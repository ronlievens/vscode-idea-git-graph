import { stat, open, readFile } from 'node:fs/promises';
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

// Search the sorted OID lookup chunk without loading a graph into memory.
// A reachable graph can contain unrelated branches, so its total size alone
// cannot establish whether HEAD is covered.
export async function graphLag(info: string, recent: string[], signal?: AbortSignal) {
  const dir = resolve(info, 'commit-graphs');
  const chain = resolve(dir, 'commit-graph-chain');
  const size = await stat(chain).then(s => s.size, () => 0);
  const layers = size && size <= 65 * 256
    ? (await readFile(chain, { encoding: 'utf8', signal })).trim().split('\n').reverse()
      .filter(id => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(id)).map(id => resolve(dir, 'graph-' + id + '.graph'))
    : [resolve(info, 'commit-graph')];
  let lag = recent.length;
  for (const layer of layers) {
    signal?.throwIfAborted();
    const file = await open(layer, 'r').catch(() => undefined);
    if (!file) continue;
    try {
      const header = Buffer.alloc(8 + 256 * 12);
      const { bytesRead } = await file.read(header, 0, header.length, 0);
      if (header.toString('ascii', 0, 4) !== 'CGPH' || header[4] !== 1 || bytesRead < 20 + header[6] * 12) continue;
      const width = header[5] === 2 ? 32 : 20;
      const oid = Buffer.alloc(width);
      for (let p = 8; p < 8 + header[6] * 12; p += 12) {
        if (header.toString('ascii', p, p + 4) !== 'OIDL') continue;
        const start = Number(header.readBigUInt64BE(p + 4));
        const count = (Number(header.readBigUInt64BE(p + 16)) - start) / width;
        if (!Number.isInteger(count) || count > 0xffffffff) break;
        for (let i = 0; i < lag; i++) {
          const target = Buffer.from(recent[i], 'hex');
          let lo = 0, hi = count;
          while (lo < hi) {
            signal?.throwIfAborted();
            const mid = Math.floor((lo + hi) / 2);
            if ((await file.read(oid, 0, width, start + mid * width)).bytesRead !== width) break;
            const cmp = oid.compare(target);
            if (!cmp) { lag = i; break; }
            if (cmp < 0) lo = mid + 1;
            else hi = mid;
          }
        }
        break;
      }
    } finally { await file.close(); }
    if (!lag) break;
  }
  return lag;
}
