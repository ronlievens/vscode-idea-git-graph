import { linearCommit as validate } from './historyEdit';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type * as vscode from 'vscode';
import { gitText, runGit } from './gitProcess';
import { GitService } from './gitService';
import { isHash } from './validation';
import { publishedWarning } from './published';
import { t } from './l10n';

const diff = ['diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv',
  '--src-prefix=a/', '--dst-prefix=b/', '--no-color', '-U3'];
type Destination = 'before' | 'after' | 'worktree' | 'move';

async function changes(repo: string, source: string, path?: string) {
  const data = await runGit(repo, [...diff, source + '^', source, '--', ...(path ? [path] : [])]);
  // Latin-1 is a reversible byte mapping, including for non-UTF8 patches.
  const display = (s: string) => Buffer.from(s, 'latin1').toString();
  return data.toString('latin1').split(/(?=^diff --git )/m).filter(Boolean).flatMap(file => {
    const [header, ...parts] = file.split(/(?=^@@ -)/m);
    const label = display(header.split('\n')[0].slice(11));
    const items = [{ label, description: t('Entire file'), detail: '', file, header, patch: file }];
    if (parts.length > 0 && !/^(new|deleted|old) file mode|^(old|new) mode/m.test(header)) {
      for (const part of parts) items.push({ label, description: display(part.split('\n')[0]),
        detail: display(part.split('\n').filter(line => /^[+-]/.test(line)).join(' ')), file, header, patch: part });
    }
    return items;
  });
}

export async function refactorHistory(window: typeof vscode.window, git: GitService, source: string, path?: string) {
  const { branch, head, parent } = await validate(git, source);
  const repo = git.repository;
  const selected = await window.showQuickPick(await changes(repo, source, path), {
    canPickMany: true, matchOnDetail: true, placeHolder: t('Select files or individual hunks to extract or move') });
  if (!selected?.length) return;
  const files = new Map<string, string>();
  for (const item of selected) {
    if (files.get(item.file) === item.file) continue;
    files.set(item.file, item.patch === item.file ? item.file : (files.get(item.file) ?? item.header) + item.patch);
  }
  const patch = Buffer.from([...files.values()].join(''), 'latin1');
  const choices: {label: string; destination: Destination}[] = [
    { label: t('New commit before source'), destination: 'before' }, { label: t('New commit after source'), destination: 'after' },
    { label: t('Return to working tree'), destination: 'worktree' }, { label: t('Move to another commit'), destination: 'move' }];
  const destination = (await window.showQuickPick(choices))?.destination;
  if (!destination) return;
  let base = parent, target = '', message = '';
  if (destination === 'move') {
    const log = await gitText(repo, ['log', '--first-parent', '--format=%H %P%x00%s', head]);
    const options = [];
    for (const line of log.trimEnd().split('\n')) {
      const [ids, label] = line.split('\0');
      const [hash, previous, merge] = ids.split(' ');
      if (merge || !previous) break;
      if (hash !== source) options.push({ label, description: hash.slice(0, 10), hash });
    }
    const pick = await window.showQuickPick(options, { placeHolder: t('Destination commit') });
    if (!pick) return;
    target = pick.hash;
    if (await gitText(repo, ['rev-list', '-1', target + '..' + source])) base = (await validate(git, target)).parent;
  } else if (destination !== 'worktree') {
    message = await window.showInputBox({ prompt: t('New commit message') }) ?? '';
    if (!message.trim() || message.includes('\0')) return;
  }
  const commits = (await gitText(repo, ['rev-list', '--reverse', base + '..' + head])).trim().split('\n');
  if (!commits.includes(source) || (target && !commits.includes(target)) || !isHash(base)) throw new Error(t('Branch changed while awaiting confirmation'));
  const dir = await mkdtemp(join(tmpdir(), 'graph-index-'));
  try {
    const env = { GIT_INDEX_FILE: join(dir, 'index') };
    const run = async (...args: string[]) => (await gitText(repo, args, { env })).trim();
    const apply = async (input: Buffer, reverse = false) => {
      if (!input.length) return;
      await runGit(repo, ['apply', '--cached', '--whitespace=nowarn', ...(reverse ? ['-R'] : [])], { env, input })
        .catch(error => { throw new Error(t('Patch conflict. Branch and working tree unchanged.') + '\n' + error); });
    };
    await run('read-tree', source);
    await apply(patch, true);
    const remainder = await run('write-tree');
    await run('read-tree', base);
    let tip = base;
    async function save(original?: string) {
      const tree = await run('write-tree');
      const [name, email, date, body] = original ? (await gitText(repo, ['show', '-s', '--no-show-signature', '--format=format:%an%x00%ae%x00%aI%x00%B', original])).split('\0') : [];
      const author = original ? { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_AUTHOR_DATE: date } : {};
      tip = (await gitText(repo, ['commit-tree', tree, '-p', tip], { env: { ...env, ...author }, input: original ? body : message + '\n' })).trim();
    }
    for (const hash of commits) {
      if (hash === source && destination === 'before') { await apply(patch); await save(); }
      await apply(await runGit(repo, [...diff, hash + '^', hash === source ? remainder : hash, '--']));
      if (hash === target) await apply(patch);
      await save(hash);
      if (hash === source && destination === 'after') { await apply(patch); await save(); }
    }
    if (destination === 'worktree') await apply(patch);
    if (await run('write-tree') !== await run('rev-parse', head + '^{tree}')) throw new Error(t('Patch conflict. Branch and working tree unchanged.'));
    const warning = await publishedWarning(repo, head, base);
    const ok = t('Rewrite history');
    if (await window.showWarningMessage(warning + t('Rewrite {0} on {1}?', source.slice(0, 10), branch),
      { modal: true, detail: choices.find(item => item.destination === destination)!.label + ' ' + (target || message) + '\n' + t('Original tip for recovery: {0}', head) }, ok) !== ok) return;
    const current = await validate(git, source);
    if (current.branch !== branch || current.head !== head || await publishedWarning(repo, head, base) !== warning)
      throw new Error(t('Branch changed while awaiting confirmation'));
    await gitText(repo, ['update-ref', '-m', 'extract selected changes', 'refs/heads/' + branch, tip, head]);
    if (destination === 'worktree') {
      try { await gitText(repo, ['read-tree', tip]); }
      catch (error) {
        await gitText(repo, ['update-ref', 'refs/heads/' + branch, head, tip]);
        throw error;
      }
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}
