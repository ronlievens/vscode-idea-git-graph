import { rebaseArguments, rebaseFlags } from './operationArguments';
import { OfferUndo, Refresh, undoNotification, withHeadUndo } from './reflogUndo';
import { firstParentScan, linearSelection } from './commitSelection';
import { GitError, gitText } from './gitProcess';
import { isHash } from './validation';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { GitService } from './gitService';
import { t } from './l10n';
import { askCommitMessage } from './messageDialog';

import { planRebase, RebaseStep } from './rebasePlan';
import { publishedWarning } from './published';
export class RebaseEditStopped extends Error {
  constructor() { super(t('Rebase stopped for edit. Amend the commit with git commit --amend, then continue with git rebase --continue.')); }
}
export type CommitAction =
  | { type: 'cherryPick' | 'revert'; target: string }
  | { type: 'reset'; target: string; mode: 'soft' | 'mixed' | 'hard' | 'keep' }
  | { type: 'undo' | 'drop' | 'amendHead'; target: string }
  | { type: 'fixupAndAutosquash'; mode?: 'preserve' | 'flatten'; target: string }
  | { type: 'fixup' | 'squash'; target: string; autosquash?: boolean; mode?: 'preserve' | 'flatten' }
  | { type: 'multiSquash'; hashes: string[]; message: string }
  | { type: 'editMessage'; target: string; message: string }
  | { type: 'multiCherryPick' | 'multiRevert' | 'multiDrop'; hashes: string[] }
  | { type: 'interactiveRebase'; upstream: string; flags?: string[]; steps: RebaseStep[]; mode?: 'preserve' | 'flatten' };

/** The caller must display a modal confirmation and return true only on explicit approval. */
export async function executeCommitAction(repository: string, action: CommitAction, confirm: (message: string, warning: string) => Promise<boolean>, offer?: OfferUndo): Promise<boolean> {
  if (!repository || repository.includes('\0')) throw new Error(t('Invalid repository path'));
  const git = new GitService(repository);
  const run = (args: string[], env?: NodeJS.ProcessEnv) => gitText(repository, args, { env });
  const revision = (value: string) => git.revision(value);
  async function resolveSelection(hashes: string[]) {
    if (!Array.isArray(hashes) || hashes.length < 2) throw new Error(t('Select at least two commits'));
    if (!hashes.every(isHash)) throw new Error(t('Expected full commit hashes'));
    const selected = (await gitText(repository, ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
      { input: hashes.join('\n') + '\n' })).trim().split('\n').map(line => {
        const [hash, type] = line.split(' ');
        if (!isHash(hash) || type !== 'commit') throw new Error(t('Invalid revision'));
        return hash;
      });
    if (new Set(selected).size !== selected.length) throw new Error(t('Duplicate commits are not allowed'));
    return selected;
  }
  const head = await revision('HEAD');
  let publishedRoot: string | undefined;
  let exclude: string | undefined;
  let args: string[];
  let stagedTree: string | undefined;
  let todo: string | undefined;
  let rewordSteps: RebaseStep[] = [];
  let squashMessage: { message: string; after: string } | undefined;
  let autosquash: string[] | undefined;
  let multiBranch: string | undefined;
  const checkMultiState = async (): Promise<string> => {
    if ((await run(['rev-parse', '--is-shallow-repository'])).trim() !== 'false') throw new Error(t('Multi-commit actions do not support shallow repositories'));
    const branch = (await run(['symbolic-ref', '-q', 'HEAD']).catch(() => '')).trim();
    if (!branch.startsWith('refs/heads/')) throw new Error(t('Multi-commit actions require an attached branch'));
    let dirty = false;
    await gitText(repository, ['status', '--porcelain', '-z', '--untracked-files=normal', '--ignore-submodules=none'],
      { allowUnbounded: true, consume: () => { dirty = true; return true; } });
    if (dirty) throw new Error(t('Multi-commit actions require a clean working tree and index'));
    for (const name of ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'BISECT_LOG']) {
      const path = resolve(repository, (await run(['rev-parse', '--git-path', name])).trim());
      if (await access(path).then(() => true, () => false)) throw new Error(t('Another Git operation is in progress'));
    }
    return branch;
  };
  const linearTarget = async (target: string, allowMerges = false): Promise<string[]> => {
    try {
      await run(['merge-base', '--is-ancestor', target, head]);
    } catch (error) {
      if (error instanceof GitError && error.code === 1) throw new Error(t('Target commit must be an ancestor of HEAD.'));
      throw error;
    }
    const parents = (await run(['rev-list', '--parents', '-n', '1', target])).trim().split(' ');
    if (parents.length > 2 || !allowMerges && (await run(['rev-list', '--max-count=1', '--merges', `${target}..${head}`])).trim()) throw new Error(t('Merge commits are not supported'));
    return parents;
  };
  switch (action.type) {
    case 'cherryPick': case 'revert': {
      const target = await revision(action.target);
      args = await git.replayArgs(action.type, target);
      break;
    }
    case 'reset': {
      if (!['soft', 'mixed', 'hard', 'keep'].includes(action.mode)) throw new Error(t('Invalid reset mode'));
      exclude = await revision(action.target);
      args = ['reset', `--${action.mode}`, await revision(action.target)];
      break;
    }
    case 'amendHead': {
      publishedRoot = head;
      if (await revision(action.target) !== head) throw new Error(t('Amend target must be HEAD'));
      stagedTree = await run(['write-tree']);
      if (stagedTree === await run(['rev-parse', head + '^{tree}'])) throw new Error(t('Stage changes before amending HEAD.'));
      args = ['commit', '--amend', '--no-edit'];
      break;
    }
    case 'undo': {
      publishedRoot = head;
      if (await revision(action.target) !== head) throw new Error(t('Undo target must be HEAD'));
      const parents = (await run(['rev-list', '--parents', '-n', '1', head])).trim().split(' ');
      if (parents.length !== 2) throw new Error(t('Undo requires a commit with exactly one parent'));
      args = ['reset', '--soft', parents[1]];
      break;
    }
    case 'drop': {
      const target = await revision(action.target);
      publishedRoot = target;
      const parents = await linearTarget(target);
      if (parents.length !== 2) throw new Error(t('Drop requires a commit with exactly one parent'));
      args = ['-c', 'rebase.updateRefs=false', 'rebase', '--no-autostash', '--onto', parents[1], target];
      break;
    }
    case 'fixupAndAutosquash': case 'fixup': case 'squash': {
      const immediate = action.type === 'fixupAndAutosquash';
      if (immediate && !isHash(action.target)) throw new Error(t('Expected full commit hashes'));
      const target = await revision(action.target);
      if (!(await run(['diff', '--cached', '--name-only', '-z', '--'])).trim()) throw new Error(t('Staged changes required'));
      if (immediate || action.autosquash) {
        publishedRoot = target;
        const parents = await linearTarget(target, true);
        const merges = (await run(['rev-list', '--max-count=1', '--merges', target + '..' + head])).trim();
        stagedTree = await run(['write-tree']);
        autosquash = ['-c', 'rebase.updateRefs=false', 'rebase', '-i', '--autosquash', '--autostash',
          ...(merges ? [action.mode === 'flatten' ? '--no-rebase-merges' : '--rebase-merges'] : []),
          parents[1] ? target + '~1' : '--root'];
      }
      args = ['commit', `--${immediate ? 'fixup' : action.type}=${target}`];
      break;
    }
    case 'multiCherryPick': {
      const selected = await resolveSelection(action.hashes);
      multiBranch = await checkMultiState();
      const ordered = await linearSelection(repository, selected);
      args = ['cherry-pick', ...ordered];
      break;
    }
    case 'multiSquash': case 'multiRevert': case 'multiDrop': {
      if (action.type === 'multiSquash' && (typeof action.message !== 'string' || !action.message.trim() || action.message.includes('\0'))) throw new Error(t('Enter a valid message'));
      const selected = await resolveSelection(action.hashes);
      multiBranch = await checkMultiState();
      const scan = firstParentScan(selected);
      await gitText(repository, ['rev-list', '--first-parent', '--parents', head], { allowUnbounded: true, consume: scan.consume });
      const { hits, count, parent } = scan.result(action.type === 'multiSquash');
      if (action.type === 'multiRevert') {
        args = ['revert', '--no-edit', ...hits];
      } else {
        publishedRoot = hits[hits.length - 1];
        const selection = new Set(selected);
        // Only a rewrite needs the intervening picks. Use the validated span, never the entire ref.
        const commits = (await run(['rev-list', '--first-parent', '--max-count=' + count, head])).trim().split('\n').reverse();
        todo = commits.map((hash, index) => `${selection.has(hash) && action.type === 'multiDrop' ? 'drop' : index > 0 && selection.has(hash) ? 'fixup' : 'pick'} ${hash}`).join('\n') + '\n';
        if (action.type === 'multiSquash') squashMessage = { message: action.message, after: hits[0] };
        args = ['-c', 'rebase.updateRefs=false', 'rebase', '-i', '--no-rebase-merges', '--no-autosquash', '--no-autostash', '--no-fork-point', '--reapply-cherry-picks', '--keep-empty', '--empty=keep', ...(action.type === 'multiSquash' ? ['--reschedule-failed-exec'] : []), parent];
      }
      break;
    }
    case 'editMessage': {
      if (typeof action.message !== 'string' || !action.message.trim() || action.message.includes('\0')) throw new Error(t('Enter a valid message'));
      const target = await revision(action.target);
      multiBranch = await checkMultiState();
      publishedRoot = target;
      const parents = await linearTarget(target);
      const commits = (await run(['rev-list', '--reverse', '--first-parent', ...(parents[1] ? [`${parents[1]}..${head}`] : [head])])).trim().split('\n');
      rewordSteps = commits.map(commit => ({ commit, action: commit === target ? 'reword' : 'pick', message: commit === target ? action.message : undefined }));
      todo = rewordSteps.map(step => `${step.action} ${step.commit}`).join('\n') + '\n';
      args = ['-c', 'rebase.updateRefs=false', 'rebase', '-i', '--no-rebase-merges', '--no-autosquash', '--no-autostash', '--no-fork-point', '--reapply-cherry-picks', '--keep-empty', '--empty=keep', '--reschedule-failed-exec', ...(parents[1] ? [parents[1]] : ['--root'])];
      break;
    }
    case 'interactiveRebase': {
      const upstream = await revision(action.upstream);
      exclude = upstream;
      const merges = (await run(['rev-list', '--max-count=1', '--merges', upstream + '..' + head])).trim();
      if (merges && !['preserve', 'flatten'].includes(action.mode ?? '')) throw new Error(t('Choose how to handle merge commits.'));
      const commits = (await run(['rev-list', '--reverse', '--topo-order', '--no-merges', upstream + '..' + head])).trim().split('\n').filter(Boolean);
      if (!commits.length || !Array.isArray(action.steps) || action.steps.length !== commits.length) throw new Error(t('Rebase plan must contain every commit exactly once'));
      if (action.mode === 'preserve' && action.steps.some((step, i) => step?.commit !== commits[i] || !['pick', 'edit', 'drop'].includes(step.action)))
        throw new Error(t('Preserving merges requires pick, edit or drop in topological order.'));
      await run(['merge-base', '--is-ancestor', upstream, head]);
      const steps: RebaseStep[] = [];
      for (const step of action.steps) {
        if (!step || !['pick', 'fixup', 'squash', 'drop', 'reword', 'edit'].includes(step.action)) throw new Error(t('Invalid rebase action'));
        if (step.action === 'reword' && (typeof step.message !== 'string' || !step.message.trim() || step.message.includes('\0'))) throw new Error(t('Reword requires a valid message'));
        steps.push({ commit: isHash(step.commit) ? step.commit : await revision(step.commit), action: step.action, message: step.message });
      }
      rewordSteps = steps;
      if (new Set(steps.map(step => step.commit)).size !== commits.length || steps.some(step => !commits.includes(step.commit))) throw new Error(t('Rebase plan must contain every commit exactly once'));
      let picked = false;
      for (const step of steps) {
        if (step.action === 'pick' || step.action === 'reword' || step.action === 'edit') picked = true;
        else if ((step.action === 'fixup' || step.action === 'squash') && !picked) throw new Error(t('Fixup or squash requires a preceding pick'));
      }
      todo = steps.map(step => `${step.action} ${step.commit}`).join('\n') + '\n';
      args = rebaseArguments(upstream, action.mode === 'preserve', action.flags);
      // Git must retain its generated fixup order and update-ref instructions.
      if (action.flags?.some(flag => flag === '--autosquash' || flag === '--update-refs')) {
        if (steps.some((step, i) => step.action !== 'pick' || step.commit !== commits[i]))
          throw new Error(t('Autosquash and update-refs require an unedited plan.'));
        todo = undefined;
      }
      break;
    }
    default: throw new Error(t('Unsupported commit action'));
  }
  const checkPublished = () => publishedRoot || exclude ? publishedWarning(repository, publishedRoot ?? head, exclude) : Promise.resolve('');
  const warning = await checkPublished();
  if ((action.type !== 'fixupAndAutosquash' || warning) && !await confirm(warning + t('Run {0} on HEAD {1}?\n{2}\nThis may change history or working files.', action.type, head, `${todo ?? args.join(' ')}${autosquash ? `\n${autosquash.join(' ')}` : ''}${action.type === 'editMessage' || action.type === 'multiSquash' ? `\nMessage:\n${action.message}` : ''}`), warning)) return false;
  if (await checkPublished() !== warning) throw new Error(t('Remote branches changed. Retry the operation.'));
  if (await revision('HEAD') !== head) throw new Error(t('HEAD changed while awaiting confirmation'));
  if (stagedTree && await run(['write-tree']) !== stagedTree) throw new Error(t('The index changed while awaiting confirmation'));
  if (multiBranch && await checkMultiState() !== multiBranch) throw new Error(t('Branch changed while awaiting confirmation'));
  if (multiBranch && await revision('HEAD') !== head) throw new Error(t('HEAD changed while awaiting confirmation'));
  if (todo === undefined) {
    const execute = () => run(args, { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' });
    if (action.type === 'reset' && action.mode === 'hard' && offer) await withHeadUndo(git, 'reset', execute, offer);
    else await execute();
    if (autosquash) await git.runAutosquash(autosquash);
  } else {
    const dir = await mkdtemp(join(tmpdir(), 'git-graph-rebase-'));
    try {
      const plan = join(dir, 'todo');
      const editor = require.resolve('./rebaseEditor');
      const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
      const rebaseDir = resolve(repository, (await run(['rev-parse', '--git-path', 'rebase-merge'])).trim());
      if (/[\r\n]/.test(rebaseDir + process.execPath)) throw new Error(t('Rebase paths cannot contain a newline'));
      // Git requires a command line for a todo exec. Only the quoted runtime
      // and helper paths and fixed actions go here. Messages stay in files.
      const helper = `exec ELECTRON_RUN_AS_NODE=1 ${quote(process.execPath)} ${quote(join(rebaseDir, 'git-graph-editor.cjs'))}`;
      if (squashMessage) {
        await writeFile(join(dir, 'git-graph-message-squash'), squashMessage.message, { mode: 0o600 });
        const after = `fixup ${squashMessage.after}\n`;
        todo = todo.replace(after, () => after + helper + ' amend squash\n');
      }
      if (rewordSteps.some(step => step.action === 'reword')) {
        const lines: string[] = [];
        for (const [index, step] of rewordSteps.entries()) {
          if (step.action !== 'reword') { lines.push(`${step.action} ${step.commit}`); continue; }
          await writeFile(join(dir, 'git-graph-message-' + index), step.message!, { mode: 0o600 });
          lines.push(`${helper} mark ${index}`, `pick ${step.commit}`, `${helper} amend ${index}`);
        }
        todo = lines.join('\n') + '\n';
      }
      await writeFile(plan, todo, { mode: 0o600 });
      await run(args, { GIT_SEQUENCE_EDITOR: `${quote(process.execPath)} ${quote(editor)} ${action.type === 'interactiveRebase' && action.mode === 'preserve' ? 'preserve' : 'install'} ${quote(plan)}`, ELECTRON_RUN_AS_NODE: '1', GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' });
      if (action.type === 'interactiveRebase' && action.steps.some(step => step.action === 'edit')) {
        const stopped = await access(rebaseDir).then(() => true, () => false);
        if (stopped) throw new RebaseEditStopped();
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  return true;
}

/** IDEA-style default: the full messages, oldest commit first, separated by a blank line. */
async function commitMessages(repository: string, hashes: string[]): Promise<string> {
  if (!hashes.every(isHash)) throw new Error(t('Expected full commit hashes'));
  const ordered = hashes.length === 1 ? hashes : await linearSelection(repository, hashes);
  if (!ordered.length) return '';
  const messages = await gitText(repository, ['log', '--no-walk=unsorted', '--no-show-signature',
    '--encoding=UTF-8', '-z', '--format=%B', ...ordered, '--']);
  return messages.split('\0').map(message => message.replace(/[\r\n]+$/, '')).filter(Boolean).join('\n\n');
}

/** Host entry point. Returns false when a prompt is cancelled. */
export async function runCommitActionWorkflow(repository: string, type: CommitAction['type'], target: string | string[],
  resetModes = ['soft', 'mixed', 'hard', 'keep'], refresh: Refresh = () => {}): Promise<boolean> {
  const vscode = require('vscode') as typeof import('vscode');
  const pick = async (choices: readonly string[], placeHolder: string) => vscode.window.showQuickPick([...choices], { placeHolder });
  let action: CommitAction;
  if (type === 'multiSquash') {
    const hashes = Array.isArray(target) ? target : [];
    if (hashes.length < 2) throw new Error(t('Select at least two commits'));
    const message = await askCommitMessage(vscode, t('Squash Commits'), t('New commit message'), await commitMessages(repository, hashes));
    if (message === undefined) return false;
    action = { type, hashes, message };
  } else if (type === 'multiCherryPick' || type === 'multiRevert' || type === 'multiDrop') {
    action = { type, hashes: Array.isArray(target) ? target : [] };
  } else if (typeof target !== 'string') {
    throw new Error(t('Invalid revision'));
  } else if (type === 'fixupAndAutosquash') {
    const { fixupAndAutosquash } = await import('./fixup');
    return fixupAndAutosquash(new GitService(repository), target);
  } else if (type === 'editMessage') {
    const current = await commitMessages(repository, [await new GitService(repository).revision(target)]);
    const message = await askCommitMessage(vscode, t('Edit Commit Message'), t('New commit message for {0}', target), current);
    if (message === undefined) return false;
    action = { type, target, message };
  } else if (type === 'interactiveRebase') {
    const git = new GitService(repository);
    const upstream = await git.revision(target);
    const head = await git.revision('HEAD');
    const plan = await planRebase(vscode.window, repository, upstream, head);
    if (!plan) return false;
    const { operationDialog } = await import('./commandPreview');
    const flags = await operationDialog(t('Interactive Rebase'), plan.unedited ? rebaseFlags : ['--autostash'],
      values => rebaseArguments(upstream, plan.mode === 'preserve', values), false,
      plan.unedited ? t('Update-refs can move other local branches.') : t('Autosquash and update-refs require an unedited plan.'));
    if (!flags) return false;
    action = { type, upstream, steps: plan.steps, mode: plan.mode, flags };
  } else if (type === 'reset') {
    const mode = await pick(resetModes, t('Reset mode'));
    if (!mode) return false;
    action = { type, target, mode: mode as 'soft' | 'mixed' | 'hard' | 'keep' };
  } else if (type === 'fixup' || type === 'squash') {
    const autosquash = t('Create commit and run autosquash');
    const choice = await pick([t('Create commit only'), autosquash], t('Autosquash'));
    if (!choice) return false;
    const mode = choice === autosquash ? await (await import('./fixup')).autosquashMode(repository, target) : undefined;
    if (choice === autosquash && !mode) return false;
    action = { type, target, autosquash: choice === autosquash, mode };
  } else {
    action = { type, target };
  }
  try {
    const execute = t('Run');
    return await executeCommitAction(repository, action, async message =>
      (await vscode.window.showWarningMessage(message, { modal: true }, execute)) === execute, undoNotification(new GitService(repository), refresh));
  } catch (error) {
    if (!(error instanceof RebaseEditStopped)) throw error;
    const git = new GitService(repository);
    const { detectOperation, gitDirectory } = await import('./gitOperation');
    const state = await detectOperation(git, await gitDirectory(git));
    if (state?.operation === 'rebase') {
      await (await import('./mergePanel')).openMergePanel(git, state, async () => { await refresh(); });
    }
    return false;
  }
}
