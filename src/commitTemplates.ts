import { readFile, lstat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { gitResult, gitText, GitError } from './gitProcess';

async function config(root: string, key: string) {
  const args = ['config', '--get', key];
  const result = await gitResult(root, args);
  if (result.code === 1) return '';
  if (result.code !== 0) throw new GitError(args, result.code, result.stderr);
  return result.stdout.toString().replace(/\r?\n$/, '');
}

export function templatePath(root: string, path: string, home = homedir()) {
  return path.startsWith('~/') ? resolve(home, path.slice(2)) : resolve(root, path || '.gitmessage');
}

export async function nativeTemplate(root: string) {
  const configured = await config(root, 'commit.template');
  const path = templatePath(root, configured);
  try {
    // Don't follow repository-provided symlinks to files outside the worktree.
    if (!configured && !(await lstat(path)).isFile()) return '';
    const value = await readFile(path, 'utf8');
    return value.includes('\0') ? '' : value.replace(/\r\n/g, '\n');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}

export async function cleanMessage(root: string, message: string) {
  const mode = await config(root, 'commit.cleanup');
  if (mode && mode !== 'strip' && mode !== 'default') return message;
  return (await gitText(root, ['stripspace', '--strip-comments'], { input: message })).trimEnd();
}

export async function authorMessages(root: string, signal: AbortSignal) {
  const identity = await gitResult(root, ['var', 'GIT_AUTHOR_IDENT'], { signal });
  const email = identity.stdout.toString().match(/<([^<>]+)>/)?.[1];
  if (!email) return [];
  const literal = email.replace(/[.*[\]\\^$]/g, '\\$&');
  const log = await gitText(root, ['log', '--no-show-signature', '--author=<' + literal + '>',
    '-n', '15', '-z', '--format=%B'], { signal });
  return log.split('\0').map(value => value.trimEnd()).filter(Boolean);
}

export function expandTemplate(value: string, branch: string, now = new Date()) {
  const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-');
  return value.replace(/\$\{(branch|date)\}/g, (_, key) => key === 'branch' ? branch : date);
}
