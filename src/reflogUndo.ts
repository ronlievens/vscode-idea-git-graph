import { readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { GitService } from './gitService';
import { gitText } from './gitProcess';
import { t } from './l10n';

export async function planUndo(git: GitService, signal: AbortSignal) {
  const read = async (...args: string[]) => (await gitText(git.repository, args, {signal})).trimEnd();
  const markers = ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'BISECT_LOG'];
  const files = await readdir(resolve(git.repository, await git.gitDirectory(signal)));
  if (markers.some(name => files.includes(name))) throw new Error(t('Finish the current Git operation first.'));
  if (await gitText(git.repository, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'], {signal, maxBytes: 1}))
    throw new Error(t('Commit or stash all changes and untracked files first.'));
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
  } else if (!/^(reset: moving to |commit \(amend\):|merge .+:)/.test(subject)) {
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
}
