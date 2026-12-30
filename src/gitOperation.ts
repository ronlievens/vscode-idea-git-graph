import { bisectLabel } from './bisect';
import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { GitService, StatusEntry } from './gitService';
import { t } from './l10n';

export type Operation = 'rebase' | 'cherry-pick' | 'merge' | 'revert' | 'bisect';
export interface OperationState {
  operation?: Operation;
  split?: boolean;
  editing?: boolean;
  label: string;
  conflicts: string[];
}

const unmerged = new Set(['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD']);

export function conflictPaths(entries: StatusEntry[]): string[] {
  return entries.filter(entry => unmerged.has(entry.index + entry.workingTree)).map(entry => entry.path);
}

export async function gitDirectory(git: GitService, signal?: AbortSignal): Promise<string> {
  return resolve(git.repository, await git.gitDirectory(signal));
}

export async function detectOperation(git: GitService, directory: string, signal?: AbortSignal, knownConflicts?: string[]): Promise<OperationState | undefined> {
  const [files, conflicts] = await Promise.all([readdir(directory), knownConflicts ?? git.unmergedPaths(signal)]);
  signal?.throwIfAborted();
  const rebase = files.find(file => file === 'rebase-merge' || file === 'rebase-apply');
  if (rebase) {
    const step = (name: string) => readFile(join(directory, rebase, name), 'utf8').then(value => value.trim()).catch(() => '');
    const [current, total, split] = await Promise.all([step('msgnum'), step('end'), step('idea-graph-split')]);
    if (split) return { operation: 'rebase', split: true, label: t('Continue Split (Rebase Continue)'), conflicts };
    const label = /^\d+$/.test(current) && /^\d+$/.test(total)
      ? t('Rebase in progress ({0}/{1})', current, total) : t('Rebase in progress');
    const editing = !conflicts.length && !!await step('amend') && /^(edit|e) /.test((await step('done')).split('\n').pop() ?? '');
    return { operation: 'rebase', label, conflicts, ...(editing && { editing }) };
  }
  if (files.includes('CHERRY_PICK_HEAD')) return { operation: 'cherry-pick', label: t('Cherry-pick in progress'), conflicts };
  if (files.includes('MERGE_HEAD')) return { operation: 'merge', label: t('Merge in progress'), conflicts };
  if (files.includes('REVERT_HEAD')) return { operation: 'revert', label: t('Revert in progress'), conflicts };
  // Step estimates require a revision walk. Only compute them on demand.
  if (knownConflicts) {
    const active = files.includes('BISECT_START') || (await readdir(join(directory, 'refs', 'bisect')).catch(() => []))
      .some(name => name === 'bad' || name.startsWith('good-'));
    if (active) return { operation: 'bisect', label: t('Bisect in progress'), conflicts };
  } else {
    const bisect = await git.bisectState(directory, signal);
    if (bisect.active) return { operation: 'bisect', label: await bisectLabel(git, bisect.marks, signal), conflicts };
  }
  if (conflicts.length) return { label: t('Conflicts ({0})', conflicts.length), conflicts };
}
