import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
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
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(hash)) return;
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
  signal.throwIfAborted();
  const windows = process.platform === 'win32';
  const child = spawn(gitExecutable(), args, {
    cwd: repository, detached: !windows, signal: windows ? undefined : signal, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  });
  // Git can have a verifier running. On Windows keep the parent alive until
  // taskkill has identified its descendants. On POSIX use a private process group.
  const terminate = () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    if (windows) {
      const taskkill = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
      const killer = spawn(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => child.kill());
      killer.on('close', code => { if (code !== 0) child.kill(); });
    } else {
      try { process.kill(-child.pid, 'SIGTERM'); }
      catch { /* The process group may already have exited. */ }
    }
  };
  signal.addEventListener('abort', terminate, { once: true });
  const result = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-4096); });
  if (onLine) createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', onLine);
  else child.stdout.resume();
  const code = await result.finally(() => signal.removeEventListener('abort', terminate));
  signal.throwIfAborted();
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
        const { stderr, code } = await git(repository, ['verify-tag', '--raw', 'refs/tags/' + name], signal);
        scan.tag(name, parseVerification(stderr, code).key);
        report();
      }
    }
    await Promise.all([worker(), worker()]);
  }

  await Promise.all([
    git(repository, ['log', '-n', '2000', '--all', '--format=%H%x09%G?%x09%GK%x09%GS'], signal, line => {
      scan.commit(line);
      report();
    }),
    tags()
  ]);
  return scan;
}
