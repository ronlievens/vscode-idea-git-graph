import { gitResult } from './gitProcess';
import { isHash } from './validation';
import { gitExecutable, isKeyId } from './keyImport';
import { parseVerification } from './tagSignatures';

export interface RepositoryKey {
  keyId: string;
  commits: number;
  samples: string[];
  tags: string[];
}

export class KeyScan {
  readonly keys = new Map<string, RepositoryKey>();
  commits = 0;
  tags = 0;

  private entry(id: string) {
    const keyId = id.toUpperCase();
    let item = this.keys.get(keyId);
    if (!item) {
      item = { keyId, commits: 0, samples: [], tags: [] };
      this.keys.set(keyId, item);
    }
    return item;
  }

  commit(line: string) {
    const [hash, , id] = line.split('\t', 3);
    if (!isHash(hash)) return;
    this.commits++;
    if (!isKeyId(id)) return;
    const item = this.entry(id);
    item.commits++;
    if (item.samples.length < 3) item.samples.push(hash);
  }

  tag(name: string, id: string) {
    this.tags++;
    if (isKeyId(id)) this.entry(id).tags.push(name);
  }
}

// Ignore lightweight tags, SSH signatures and the continuation lines of ASCII armor.
export function signedTag(line: string): string | undefined {
  return /^tag\t([^\t]+)\t-----BEGIN PGP (?:SIGNATURE|MESSAGE)-----$/.exec(line)?.[1];
}

async function git(repository: string, args: string[], signal: AbortSignal,
  onLine?: (text: string) => void) {
  let pending = '';
  const { code, stderr } = await gitResult(repository, args, {
    signal, executable: gitExecutable(),
    consume(chunk) {
      if (onLine) {
        const lines = (pending + chunk).split(/\r?\n/);
        pending = lines.pop()!;
        for (const line of lines) onLine(line);
      }
      return false;
    }
  });
  if (pending) onLine?.(pending);
  // verify-tag also emits the signing ID on stderr for missing or bad signatures.
  if (code !== 0 && !(args[0] === 'verify-tag' && code === 1)) {
    throw new Error(stderr.trim() || `git ${args[0]} failed`);
  }
  return { code, stderr };
}

export async function scanRepository(repository: string, signal: AbortSignal, progress?: (scan: KeyScan) => void) {
  const scan = new KeyScan();
  let nextUpdate = 0;
  function report() {
    if (Date.now() < nextUpdate) return;
    nextUpdate = Date.now() + 1000;
    progress?.(scan);
  }

  async function tags() {
    const names: string[] = [];
    await git(repository, ['for-each-ref', '--format=%(objecttype)%09%(refname:strip=2)%09%(contents:signature)', 'refs/tags'], signal, line => {
      const name = signedTag(line);
      if (name) names.push(name);
    });
    // Limit concurrent Git/GPG processes even on repositories with thousands of tags.
    const queue = names.values();
    async function worker() {
      for (const name of queue) {
        const { stderr, code } = await git(repository, ['verify-tag', '--raw', '--', 'refs/tags/' + name], signal);
        scan.tag(name, parseVerification(stderr, code).key);
        report();
      }
    }
    await Promise.all([worker(), worker()]);
  }

  await Promise.all([
    git(repository, ['log', '-n', '2000', '--all', '--no-show-signature', '--format=%H%x09%G?%x09%GK'], signal, line => {
      scan.commit(line);
      report();
    }),
    tags()
  ]);
  return scan;
}
