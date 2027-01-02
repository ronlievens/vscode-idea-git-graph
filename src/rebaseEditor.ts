// Git invokes this file as the sequence editor, then invokes its copy from
// rebase-merge so that a later --continue can still apply the saved messages.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, readFile, readdir, writeFile } from 'node:fs/promises';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

// This file is copied next to the rebase todo list, so it cannot import helpers.
function gitPath() {
  const windows = process.platform === 'win32';
  const found = (process.env.PATH ?? process.env.Path ?? (windows ? '' : '/usr/bin:/bin')).split(delimiter)
    .filter(entry => isAbsolute(entry) && (!windows || /^(?:[a-z]:[\\/]|\\\\)/i.test(entry)))
    .map(entry => join(entry, windows ? 'git.exe' : 'git')).find(path => existsSync(path));
  if (!found) throw new Error('git not found on PATH');
  return found;
}

export interface GitRunOptions {
  signal?: AbortSignal;
  cwd?: string;
  inheritOutput?: boolean;
}

export async function runGit(executable: string, args: string[], options: GitRunOptions = {}): Promise<string> {
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, {
      cwd: options.cwd,
      shell: false,
      windowsHide: true,
      stdio: options.inheritOutput ? 'inherit' : 'pipe'
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const abort = () => {
      if (settled) return;
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 500);
      timer.unref();
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    child.stdout?.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr?.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => {
      settled = true;
      options.signal?.removeEventListener('abort', abort);
      reject(error);
    });
    child.once('close', code => {
      settled = true;
      options.signal?.removeEventListener('abort', abort);
      if (options.signal?.aborted) reject(options.signal.reason);
      else if (code === 0) resolve(stdout);
      else reject(new Error(stderr.trim() || `${executable} exited with code ${code}`));
    });
  });
}

export async function run(action: string, value: string, todo: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  if (action === 'preserve') {
    // Keep Git's label/reset/merge instructions and only replace the picks.
    const plan = (await readFile(value, 'utf8')).trim().split('\n').map(line => line.split(' '));
    const source = await readFile(todo, 'utf8');
    const result = source.replace(/^pick ([a-f0-9]+)\b/gm, (_, short: string) => {
      const index = plan.findIndex(([, hash]) => hash.startsWith(short));
      if (index < 0) throw new Error('Unexpected rebase commit');
      return plan.splice(index, 1)[0].join(' ');
    });
    if (plan.length) throw new Error('Incomplete merge plan');
    signal?.throwIfAborted();
    await writeFile(todo, result);
    return;
  }
  if (action === 'install') {
    const source = dirname(value), destination = dirname(todo);
    for (const name of await readdir(source)) {
      signal?.throwIfAborted();
      if (name.startsWith('git-graph-message-')) {
        await copyFile(join(source, name), join(destination, name));
      }
    }
    await copyFile(__filename, join(destination, 'git-graph-editor.cjs'));
    await copyFile(value, todo);
    return;
  }
  if (!/^(?:\d+|squash)$/.test(value)) throw new Error('Invalid rebase step');
  const marker = join(__dirname, 'git-graph-head-' + value);
  const head = async () => (await runGit(gitPath(), ['rev-parse', 'HEAD'], { signal })).trim();
  if (action === 'mark') {
    await writeFile(marker, await head(), { mode: 0o600 });
  } else if (action === 'amend' && (value === 'squash' || await readFile(marker, 'utf8') !== await head())) {
    await runGit(gitPath(), ['commit', '--amend', '--allow-empty', '--cleanup=verbatim', '-F',
      join(__dirname, 'git-graph-message-' + value)], { signal, inheritOutput: true });
  }
}

if (require.main === module) {
  run(process.argv[2], process.argv[3], process.argv[4]).catch(error => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
