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
  return raw.split('\n').flatMap(line => {
    const fields = line.split('\t');
    if (fields.length < 4 || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(fields[0])) return [];
    const [hash, selector] = fields;
    return [{ hash, selector, subject: fields.slice(2, -1).join('\t'), age: fields[fields.length - 1] }];
  });
}
