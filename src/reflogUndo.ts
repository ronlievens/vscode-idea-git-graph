import { readFile, readdir } from 'node:fs/promises';
import { resolve, relative, isAbsolute, sep } from 'node:path';
import { GitService } from './gitService';
import { gitText } from './gitProcess';
import { t } from './l10n';

export async function planUndo(git: GitService, signal: AbortSignal) {
  const read = async (...args: string[]) => (await gitText(git.repository, args, {signal})).trimEnd();
  await checkClean(git, signal);
  const branch = await read('branch', '--show-current');
  const log = async (ref: string) => (await read('reflog', 'show', '-2', '--format=%H%x00%gs', ref, '--')).split('\n');
  const [last, previous] = await log('HEAD');
  const [head, subject = ''] = last.split('\0');
  let target = previous?.split('\0')[0];
  const checkout = /^checkout: moving from (\S+) to /.exec(subject);
  let destination = '';
  if (checkout && target) {
    const from = checkout[1];
    if (await read('branch', '--list', '--format=%(refname)', '--', from) === 'refs/heads/' + from) {
      if (await read('rev-parse', 'refs/heads/' + from) !== target) throw new Error(t('Previous branch has moved.'));
      destination = from;
    }
  } else if (branch && /^rebase(?: -i)? \(finish\):/.test(subject)) {
    // HEAD@{1} is usually the final replayed commit. The branch reflog
    // records the tip before the whole rebase.
    const [finish, before] = await log('refs/heads/' + branch);
    if (!finish.startsWith(head + '\0rebase') || !finish.includes('(finish)')) throw new Error(t('Cannot verify rebase.'));
    target = before?.split('\0')[0];
  } else if (!/^(reset: moving to |commit(?: \(amend\))?:|cherry-pick:|merge .+:)/.test(subject)) {
    throw new Error(t('The latest reflog action cannot be safely undone.'));
  }
  if (!target || (!checkout && head === target) || await read('rev-parse', 'HEAD') !== head)
    throw new Error(t('No safe previous revision found.'));
  const args = checkout ? ['checkout', '--no-overwrite-ignore', ...(destination ? [destination] : ['--detach', target]), '--']
    : ['reset', '--keep', target];
  return { branch, head, subject, target, destination, args };
}

export async function restoreUndo(git: GitService, plan: Awaited<ReturnType<typeof planUndo>>, signal: AbortSignal,
  checkEditors: () => void) {
  const current = await planUndo(git, signal);
  if (JSON.stringify(current) !== JSON.stringify(plan)) throw new Error(t('Repository changed. Retry Undo.'));
  checkEditors();
  await gitText(git.repository, current.args, {signal});
  if (current.args[0] === 'reset') await rememberRedo(git, current.target, current.branch, current.head);
}

async function checkClean(git: GitService, signal?: AbortSignal) {
  const markers = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'BISECT_LOG'];
  const files = await readdir(resolve(git.repository, await git.gitDirectory(signal)));
  if (markers.some(name => files.includes(name))) throw new Error(t('Finish the current Git operation first.'));
  if (await gitText(git.repository, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], {signal, maxBytes: 1}))
    throw new Error(t('Commit or stash all changes and untracked files first.'));
}

export function editorGuard(git: GitService) {
  const vscode = require('vscode') as typeof import('vscode');
  const checkEditors = () => {
    if (vscode.workspace.textDocuments.some(doc => {
      if (!doc.isDirty || doc.uri.scheme !== 'file') return false;
      const path = relative(git.repository, doc.uri.fsPath);
      return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
    })) throw new Error(t('Save unsaved files before undoing a Git action.'));
  };
  return checkEditors;
}

export type Refresh = () => void | Promise<void>;
export type OfferUndo = (message: string, restore: (checkEditors: () => void) => Promise<unknown>) => void;

export function undoNotification(git: GitService, refresh: Refresh): OfferUndo {
  return (message, restore) => {
    const vscode = require('vscode') as typeof import('vscode');
    const undo = t('Undo');
    void (async () => {
      if (await vscode.window.showInformationMessage(message, undo) !== undo) return;
      if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust required.'));
      try { await restore(editorGuard(git)); }
      finally { await refresh(); }
    })().catch(error => vscode.window.showErrorMessage(String(error)));
  };
}

export async function withHeadUndo(git: GitService, operation: 'reset' | 'merge' | 'rebase',
  run: () => Promise<unknown>, offer: OfferUndo) {
  const read = async (...args: string[]) => (await gitText(git.repository, args)).trimEnd();
  const state = async () => ({ head: await git.revision('HEAD'), branch: await read('branch', '--show-current') });
  const before = await state();
  const mergeHeads = operation === 'merge'
    ? (await readFile(resolve(git.repository, await git.gitDirectory(), 'MERGE_HEAD'), 'utf8')).trim().split(/\s+/) : [];
  if (mergeHeads.some(hash => !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(hash))) throw new Error(t('Invalid merge head'));
  await run();
  const after = await state();
  const message = operation === 'merge' ? t('Merge aborted. Undo restarts the merge without prior resolutions.')
    : operation === 'rebase' ? t('Rebase aborted. Undo restores the previous HEAD only.')
    : t('Hard reset completed. Undo restores committed changes only.');
  offer(message, async checkEditors => {
    await checkClean(git);
    const current = await state();
    if (current.head !== after.head || current.branch !== after.branch)
      throw new Error(t('Repository changed. Retry Undo.'));
    checkEditors();
    if (operation === 'merge') {
      if (before.head !== current.head || before.branch !== current.branch) throw new Error(t('Repository changed. Retry Undo.'));
      try { await read('merge', '--no-commit', '--no-ff', ...mergeHeads); }
      catch (error) {
        // Git returns nonzero when the original conflicts recur.
        if (!(await read('ls-files', '-u', '-z', '--'))) throw error;
      }
    } else if (operation === 'rebase' && !before.branch) {
      await read('checkout', '--no-overwrite-ignore', '--detach', before.head, '--');
    } else {
      if (before.branch !== current.branch) throw new Error(t('Repository changed. Retry Undo.'));
      await read('reset', '--keep', before.head);
    }
  });
}

export async function resolveWithUndo(git: GitService, operation: Parameters<GitService['resolveOperation']>[0],
  action: Parameters<GitService['resolveOperation']>[1], refresh: Refresh) {
  const run = () => git.resolveOperation(operation, action);
  if (action === 'abort' && (operation === 'merge' || operation === 'rebase'))
    return withHeadUndo(git, operation, run, undoNotification(git, refresh));
  await run();
}

type Redo = { head: string; branch: string; target: string; deleted?: string; log: string };
const redos = new Map<string, Redo>();

export async function rememberRedo(git: GitService, head: string, branch: string, target: string, deleted?: string) {
  const log = await gitText(git.repository, ['reflog','show','-2','--format=%H%x00%gs','HEAD','--']);
  if (!log.startsWith(head + '\0')) return;
  redos.delete(git.repository);
  if (redos.size >= 32) redos.delete(redos.keys().next().value!);
  redos.set(git.repository, { head, branch, target, deleted, log });
}

export function redoPlan(git: GitService) { return redos.get(git.repository); }

export async function restoreRedo(git: GitService, plan: Redo, checkEditors: () => void) {
  await checkClean(git);
  const read = async (...args: string[]) => (await gitText(git.repository, args)).trimEnd();
  if (plan.deleted && await read('rev-parse', '--verify', 'refs/heads/' + plan.deleted) !== plan.target)
    throw Error(t('Branch has moved.'));
  if (redos.get(git.repository) !== plan || await read('branch','--show-current') !== plan.branch ||
      await read('reflog','show','-2','--format=%H%x00%gs','HEAD','--') !== plan.log.trimEnd() ||
      await read('rev-parse','HEAD') !== plan.head) throw Error(t('Repository changed. Retry Redo.'));
  checkEditors();
  redos.delete(git.repository);
  if (plan.deleted) await gitText(git.repository, ['branch','-D','--',plan.deleted]);
  else await gitText(git.repository, ['reset','--keep',plan.target]);
}

// Git's sequencer files survive reloads, including split-commit edit stops.
export async function recoveryState(git: GitService, signal?: AbortSignal) {
  const { detectOperation, gitDirectory } = await import('./gitOperation');
  const dir = await gitDirectory(git, signal);
  const state = await detectOperation(git, dir, signal);
  const head = await git.headHash(signal);
  const files = await readdir(dir);
  const sub = files.includes('rebase-merge') ? 'rebase-merge' : files.includes('rebase-apply') ? 'rebase-apply' : 'sequencer';
  const read = async (name: string) => {
    try { return (await readFile(resolve(dir, sub, name), { encoding: 'utf8', signal })).trim(); }
    catch { signal?.throwIfAborted(); return ''; }
  };
  const steps = (raw: string) => raw.split('\n').filter(line => line && !line.startsWith('#'));
  const original = await read(sub === 'sequencer' ? 'head' : 'orig-head');
  const done = steps(await read('done'));
  const todo = steps(await read(sub === 'sequencer' ? 'todo' : 'git-rebase-todo'));
  if (!state?.operation) {
    const log = await gitText(git.repository, ['reflog', '-20', '--format=%h %gs', 'HEAD'], { signal });
    done.push(...steps(log));
  }
  return { ...state, head, original: original || head, label: state?.label ?? t('History Editing and Recovery'), done, todo };
}
