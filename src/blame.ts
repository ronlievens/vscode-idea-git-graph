import { gitText } from './gitProcess';

export interface BlameLine {
  hash: string;
  shortHash: string;
  author: string;
  authorEmail: string;
  authorTime: number;
  summary: string;
  path: string;
  uncommitted: boolean;
}

// Porcelain repeats the header for each line but emits commit metadata only once.
function blameParser(path: string) {
  const commits = new Map<string, BlameLine>();
  const lines: BlameLine[] = [];
  let current: BlameLine | undefined;
  let index = 0;
  let carry = '';
  function consume(chunk: string) {
    const records = (carry + chunk).split('\n');
    carry = records.pop()!;
    for (const line of records) {
      if (line.startsWith('\t')) {
        if (current) lines[index] = current;
        current = undefined;
        continue;
      }
      const header = /^\^?([a-f0-9]{40}|[a-f0-9]{64}) \d+ (\d+)(?: \d+)?$/.exec(line);
      if (header) {
        const hash = header[1];
        index = Number(header[2]) - 1;
        current = commits.get(hash) ?? { hash, shortHash: hash.slice(0, 8), author: '', authorEmail: '',
          authorTime: 0, summary: '', path, uncommitted: /^0+$/.test(hash) };
        commits.set(hash, current);
      } else if (current) {
        if (line.startsWith('author ')) current.author = line.slice(7);
        else if (line.startsWith('author-mail ')) current.authorEmail = line.slice(12).replace(/^<|>$/g, '');
        else if (line.startsWith('author-time ')) current.authorTime = Number(line.slice(12));
        else if (line.startsWith('summary ')) current.summary = line.slice(8);
        else if (line.startsWith('filename ') && !line.startsWith('filename "')) current.path = line.slice(9);
      }
    }
  }
  return { lines, consume };
}

export function parseBlame(output: string, path: string) {
  const parser = blameParser(path);
  parser.consume(output + '\n');
  return parser.lines;
}

export class BlameCache {
  private entries = new Map<string, BlameLine[]>();
  private size = 0;
  private generation = 0;

  clear() {
    this.generation++;
    this.entries.clear();
    this.size = 0;
  }

  /** Drops the snapshots of one document; keys start with its URI. */
  delete(uri: string) {
    this.generation++;
    const prefix = JSON.stringify([uri]).slice(0, -1) + ',';
    for (const [key, lines] of this.entries) if (key.startsWith(prefix)) {
      this.size -= lines.length;
      this.entries.delete(key);
    }
  }

  async load(key: string, root: string, path: string, input: () => string, signal: AbortSignal) {
    signal.throwIfAborted();
    const generation = this.generation;
    const cached = this.entries.get(key);
    if (cached) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached;
    }
    const { lines, consume } = blameParser(path);
    let bytes = 0;
    const limit = 16 * 1024 * 1024;
    await gitText(root, ['-c', 'core.quotePath=false', 'blame', '--porcelain', '--contents', '-', '--', path], {
      signal, input: input(), consume(chunk) {
        bytes += Buffer.byteLength(chunk);
        if (bytes > limit) return true;
        consume(chunk);
        return false;
      }
    });
    signal.throwIfAborted();
    if (bytes > limit) return [];
    if (generation === this.generation && lines.length <= 50000 && !this.entries.has(key)) {
      this.entries.set(key, lines);
      this.size += lines.length;
      while (this.entries.size > 12 || this.size > 50000) {
        const oldest = this.entries.keys().next().value!;
        this.size -= this.entries.get(oldest)!.length;
        this.entries.delete(oldest);
      }
    }
    return lines;
  }
}

export const heatColors = ['charts.blue', 'charts.purple', 'charts.yellow', 'charts.orange', 'charts.red'];

export function heatBucket(time: number, oldest: number, newest: number) {
  const last = heatColors.length - 1;
  return oldest === newest ? last : Math.max(0, Math.min(last, Math.round((time - oldest) / (newest - oldest) * last)));
}

export function issueTokenizer(config: import('vscode').WorkspaceConfiguration) {
  const rules = config.get<Autolink[]>('autolinks', []);
  return (text: string) => issueLinks(text, Array.isArray(rules) ? rules : []);
}

interface Autolink { prefix: string; url: string }

export function issueLinks(text: string, rules: Autolink[]) {
  const urls = new Map<string, string>();
  for (const rule of rules) {
    if (typeof rule?.prefix === 'string' && rule.prefix && typeof rule.url === 'string' &&
        /^https?:\/\//i.test(rule.url) && rule.url.includes('<num>')) urls.set(rule.prefix, rule.url);
  }
  const parts: { text: string; url?: string }[] = [];
  const prefixes = [...urls.keys()].sort((a, b) => b.length - a.length).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  let start = 0;
  if (prefixes.length) {
    const pattern = new RegExp('(?<![\\w/])(' + prefixes.join('|') + ')([0-9]+)\\b', 'g');
    for (const match of text.matchAll(pattern)) {
      const index = match.index!;
      let url: URL;
      try { url = new URL(urls.get(match[1])!.replace(/<num>/g, match[2])); }
      catch { continue; }
      if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue;
      if (index > start) parts.push({ text: text.slice(start, index) });
      parts.push({ text: match[0], url: url.href.replace(/\(/g, '%28').replace(/\)/g, '%29') });
      start = index + match[0].length;
    }
  }
  if (start < text.length) parts.push({ text: text.slice(start) });
  return parts;
}

export function ownership(lines: readonly BlameLine[], start: number, end: number) {
  const people = new Set<string>(), hashes = new Set<string>();
  let newest = -1;
  for (let i = start; i <= end && i < lines.length; i++) {
    const line = lines[i];
    if (!line || line.uncommitted || hashes.has(line.hash)) continue;
    people.add(line.authorEmail.toLowerCase() || line.author);
    hashes.add(line.hash);
    if (newest < 0 || lines[newest].authorTime < line.authorTime) newest = i;
  }
  return { newest, authors: people.size, commits: hashes.size };
}
