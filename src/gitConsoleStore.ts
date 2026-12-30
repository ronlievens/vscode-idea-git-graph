import { StringDecoder } from 'node:string_decoder';
import { basename } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { performance } from 'node:perf_hooks';

const sensitive = /password|passwd|passphrase|token|secret|api[-_]?key|private[-_]?key|credential|authorization|extraheader|cookie|access[-_]?key|(?:^|_)pwd$|auth[-_]?key|auth[-_]?header/i;
const hidden = '***';

export function maskGit(value: string, env: NodeJS.ProcessEnv = process.env) {
  if (!value) return '';
  let text = value.replace(/\x1b\[[0-9;]*m/g, '');
  for (const [key, secret] of Object.entries(env)) {
    if (secret && sensitive.test(key) && text.includes(secret)) text = text.split(secret).join(hidden);
  }
  return text
    .replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, hidden)
    .replace(/(\b[a-z][\w+.-]{0,30}:\/\/)[^\s/?#]*@/gi, '$1***@')
    .replace(/(\b[a-z][\w+.-]{0,30}:\/\/[^\s?#]+)[?#][^\s]*/gi, '$1?***')
    .replace(/((?:authorization|extraheader|cookie|passphrase for key|password for|x-api-key)[^\r\n:=]*[:=]\s*)[^\r\n]*/gi, '$1***')
    .replace(/((?:password|passwd|passphrase|pwd|token|secret|api[-_]?key|access[-_]?key|credential|private[-_]?key)["']?(?:[ \t]*[:=][ \t]*|[ \t]+))(?:"[^"\n]*"|'[^'\n]*'|[^\s&;]+)/gi, '$1***')
    .replace(/\b(?:bearer|basic)\s+[^\s]+/gi, hidden)
    .replace(/(?:gh[pousr]_|github_pat_|glpat-|xox[baprs]-|sk-)[\w-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, hidden);
}

export function commandLine(args: string[], env: NodeJS.ProcessEnv = { ...process.env }) {
  let hideNext = false;
  return ['git', ...args.map((arg, index) => {
    const hide = hideNext;
    hideNext = !hide && sensitive.test(arg) && !arg.includes('=') && !arg.includes('/');
    const equal = arg.indexOf('=');
    const credentials = arg.match(/\b[a-z][\w+.-]{0,30}:\/\/([^\s/?#]*)@/i);
    if (credentials) env['URL_SECRET_' + index] = credentials[1].split(':').pop();
    if (hide || (equal > 0 && sensitive.test(arg.slice(0, equal)))) {
      env['ARG_SECRET_' + index] = hide ? arg : arg.slice(equal + 1);
    }
    const safe = hide ? hidden : maskGit(equal > 0 && sensitive.test(arg.slice(0, equal))
      ? arg.slice(0, equal + 1) + hidden : arg, env);
    return /^[\w./:@=+*-]+$/.test(safe) && !safe.includes('*') ? safe : "'" + safe.replace(/'/g, "'\\''") + "'";
  })].join(' ');
}

const preview = 50 * 1024;
const limit = 256 * 1024;
const clipped = '\n[Output truncated]';
type Status = 'running' | 'success' | 'failed' | 'cancelled';
export interface Entry {
  id: number; timestamp: number; repository: string; command: string; read: boolean;
  status: Status; code: number | null; duration?: number; stdout: string; stderr: string;
}

export class GitConsoleStore {
  private sequence = 0;
  private slots: (Entry | undefined)[] = [];
  private cancellations = new Map<number, () => void>();
  private extra = new Map<number, { stdout: string; stderr: string; bytes: number }>();
  private bytes = 0;
  changed?: () => void;
  constructor(private capacity = 500) {}
  entries() { return this.slots.filter((e): e is Entry => !!e).sort((a,b) => b.id - a.id); }
  get(id: number) {
    const entry = this.slots[id % this.capacity];
    return entry?.id === id ? entry : undefined;
  }
  full(id: number) { return this.extra.get(id); }
  cancel(id: number) { this.cancellations.get(id)?.(); }
  clear() {
    this.slots = [];
    this.cancellations.clear();
    this.extra.clear();
    this.bytes = 0;
    this.changed?.();
  }
  private drop(id: number) {
    this.bytes -= this.extra.get(id)?.bytes ?? 0;
    this.extra.delete(id);
  }

  start(root: string, args: string[], cancel: () => void, env = process.env, started = performance.now()) {
    const id = ++this.sequence;
    const index = id % this.capacity;
    const old = this.slots[index];
    if (old) { this.drop(old.id); this.cancellations.delete(old.id); }
    const verb = args.find((arg,i) => !arg.startsWith('-') && !['-c','-C','--git-dir','--work-tree'].includes(args[i-1]));
    env = Object.fromEntries(Object.entries(env).filter(([key, value]) => value && sensitive.test(key)));
    const command = commandLine(args, env);
    const privateOutput = verb === 'credential' || (verb === 'config' && args.some(arg => sensitive.test(arg)));
    const query = verb === 'config' && args.some(arg => /^--(get.*|list|name-only)$/.test(arg))
      || verb === 'branch' && args.some(arg => ['-a', '-r', '--list', '--contains'].includes(arg))
      || verb === 'remote' && (args.length === 1 || args.includes('get-url') || args.includes('-v'))
      || verb === 'stash' && args.includes('list');
    const entry: Entry = {
      id, timestamp: Date.now(), repository: maskGit(basename(root), env),
      command: command.length > preview ? command.slice(0, preview) + '…' : command,
      read: query || /^(log|status|diff.*|show|rev-parse|rev-list|ls-.*|cat-file|for-each-ref|merge-base|blame|describe|shortlog|show-ref|check-.*|symbolic-ref|name-rev|verify-commit)$/.test(verb ?? ''),
      status: 'running', code: null, stdout: '', stderr: ''
    };
    this.slots[index] = entry;
    this.cancellations.set(id, cancel);
    this.changed?.();
    return (code: number | null, stdout: string, stderr: string, cancelled = false, complete = false) => {
      if (this.get(id) !== entry || !this.cancellations.delete(id)) return;
      entry.duration = Math.round(performance.now() - started);
      entry.status = cancelled ? 'cancelled' : complete || code === 0 ? 'success' : 'failed';
      entry.code = code;
      const clean = (value: string) => {
        if (!value) return '';
        const cut = value.length > limit || complete || cancelled;
        const prefix = value.slice(0, limit);
        return maskGit(cut ? prefix.slice(0, prefix.lastIndexOf('\n') + 1) : prefix, env) + (cut ? clipped : '');
      };
      stdout = privateOutput && stdout ? hidden : clean(stdout);
      stderr = clean(stderr);
      const shorten = (value: string) => Buffer.byteLength(value) <= preview ? value :
        Buffer.from(value).subarray(0, preview).toString() + clipped;
      entry.stdout = shorten(stdout);
      entry.stderr = shorten(stderr);
      if (stdout !== entry.stdout || stderr !== entry.stderr) {
        const bytes = Buffer.byteLength(stdout) + Buffer.byteLength(stderr);
        this.extra.set(id, { stdout, stderr, bytes });
        this.bytes += bytes;
        while (this.bytes > 12 * 1024 * 1024) this.drop(this.extra.keys().next().value!);
      }
      this.changed?.();
    };
  }
}

export const gitConsole = new GitConsoleStore();

// Capture independently of Git's parser, including streamed reads. Never record stdin.
export function observeGit(child: ChildProcess, root: string, args: string[], cancel: () => void,
  started: number, signal?: AbortSignal, env = process.env, complete = () => false) {
  let cancelled = false, stdout = '', stderr = '', error = '';
  const finish = gitConsole.start(root, args, () => {
    if (!cancelled && child.exitCode === null && child.signalCode === null) {
      cancelled = true;
      cancel();
    }
  }, env, started);
  child.stderr?.on('data', chunk => {
    if (stderr.length <= limit) stderr += chunk.toString().slice(0, limit + 1 - stderr.length);
  });
  child.once('error', err => { error = err.message; });
  child.once('close', code => finish(code, stdout, stderr || error, cancelled || signal?.aborted, complete()));
  const decoder = new StringDecoder();
  child.stdout?.once('end', () => { if (stdout.length <= limit) stdout += decoder.end(); });
  return (chunk: string | Buffer) => {
    if (stdout.length > limit) return;
    if (typeof chunk !== 'string') chunk = decoder.write(chunk);
    stdout += chunk.slice(0, limit + 1 - stdout.length);
  };
}
