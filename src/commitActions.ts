import { runGit } from './gitProcess';
import { isHash } from './validation';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { GitService } from './gitService';
import { t } from './l10n';
import { askCommitMessage } from './messageDialog';

export type RebaseStep = { commit: string; action: 'pick' | 'fixup' | 'squash' | 'drop' | 'reword' | 'edit'; message?: string };
export class RebaseEditStopped extends Error {
  constructor() { super(t('Rebase stopped for edit. Amend the commit with git commit --amend, then continue with git rebase --continue.')); }
}
export type CommitAction =
  | { type: 'cherryPick' | 'revert'; target: string }
  | { type: 'reset'; target: string; mode: 'soft' | 'mixed' | 'hard' | 'keep' }
  | { type: 'undo' | 'drop' | 'amendHead'; target: string }
  | { type: 'fixup' | 'squash'; target: string; autosquash?: boolean }
  | { type: 'multiSquash'; hashes: string[]; message: string }
  | { type: 'editMessage'; target: string; message: string }
  | { type: 'multiCherryPick' | 'multiRevert' | 'multiDrop'; hashes: string[] }
  | { type: 'interactiveRebase'; upstream: string; steps: RebaseStep[] };

/** The caller must display a modal confirmation and return true only on explicit approval. */
export async function executeCommitAction(repository: string, action: CommitAction, confirm: (message: string) => Promise<boolean>): Promise<boolean> {
  if (!repository || repository.includes('\0')) throw new Error(t('Invalid repository path'));
  const git = new GitService(repository);
  const run = async (args: string[], env?: NodeJS.ProcessEnv) => (await runGit(repository, args, { env })).toString('utf8');
  const revision = (value: string) => git.revision(value);
  async function resolveSelection(hashes: string[]) {
    if (!Array.isArray(hashes) || hashes.length < 2) throw new Error(t('Select at least two commits'));
    if (!hashes.every(isHash)) throw new Error(t('Expected full commit hashes'));
    const selected = (await runGit(repository, ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
      { input: hashes.join('\n') + '\n' })).toString().trim().split('\n').map(line => {
        const [hash, type] = line.split(' ');
        if (!isHash(hash) || type !== 'commit') throw new Error(t('Invalid revision'));
        return hash;
      });
    if (new Set(selected).size !== selected.length) throw new Error(t('Duplicate commits are not allowed'));
    return selected;
  }
  const head = await revision('HEAD');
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
    if ((await run(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])).trim()) throw new Error(t('Multi-commit actions require a clean working tree and index'));
    for (const name of ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer', 'BISECT_LOG']) {
      const path = resolve(repository, (await run(['rev-parse', '--git-path', name])).trim());
      if (await access(path).then(() => true, () => false)) throw new Error(t('Another Git operation is in progress'));
    }
    return branch;
  };
  const linearTarget = async (target: string): Promise<string[]> => {
    await run(['merge-base', '--is-ancestor', target, head]);
    const parents = (await run(['rev-list', '--parents', '-n', '1', target])).trim().split(' ');
    if (parents.length > 2 || (await run(['rev-list', '--count', '--merges', `${target}..${head}`])).trim() !== '0') throw new Error(t('Merge commits are not supported'));
    return parents;
  };
  switch (action.type) {
    case 'cherryPick': case 'revert': {
      const target = await revision(action.target);
      args = [action.type === 'cherryPick' ? 'cherry-pick' : 'revert', ...(action.type === 'revert' ? ['--no-edit'] : []), target];
      break;
    }
    case 'reset': {
      if (!['soft', 'mixed', 'hard', 'keep'].includes(action.mode)) throw new Error(t('Invalid reset mode'));
      args = ['reset', `--${action.mode}`, await revision(action.target)];
      break;
    }
    case 'amendHead': {
      if (await revision(action.target) !== head) throw new Error(t('Amend target must be HEAD'));
      stagedTree = await run(['write-tree']);
      if (stagedTree === await run(['rev-parse', head + '^{tree}'])) throw new Error(t('Stage changes before amending HEAD.'));
      args = ['commit', '--amend', '--no-edit'];
      break;
    }
    case 'undo': {
      if (await revision(action.target) !== head) throw new Error(t('Undo target must be HEAD'));
      const parents = (await run(['rev-list', '--parents', '-n', '1', head])).trim().split(' ');
      if (parents.length !== 2) throw new Error(t('Undo requires a commit with exactly one parent'));
      args = ['reset', '--soft', parents[1]];
      break;
    }
    case 'drop': {
      const target = await revision(action.target);
      const parents = await linearTarget(target);
      if (parents.length !== 2) throw new Error(t('Drop requires a commit with exactly one parent'));
      args = ['-c', 'rebase.updateRefs=false', 'rebase', '--no-autostash', '--onto', parents[1], target];
      break;
    }
    case 'fixup': case 'squash': {
      const target = await revision(action.target);
      if (!(await run(['diff', '--cached', '--name-only', '--'])).trim()) throw new Error(t('Staged changes required'));
      if (action.autosquash) {
        const parents = await linearTarget(target);
        if ((await run(['diff', '--name-only', '--'])).trim()) throw new Error(t('Autosquash requires a clean working tree'));
        autosquash = ['-c', 'rebase.updateRefs=false', 'rebase', '-i', '--autosquash', '--no-autostash', ...(parents[1] ? [parents[1]] : ['--root'])];
      }
      args = ['commit', `--${action.type}=${target}`];
      break;
    }
    case 'multiCherryPick': {
      const selected = await resolveSelection(action.hashes);
      multiBranch = await checkMultiState();
      for (const hash of selected) {
        const parents = (await run(['rev-list', '--parents', '-n', '1', hash])).trim().split(' ');
        if (parents.length > 2) throw new Error(t('Merge commits are not supported'));
      }
      const selection = new Set(selected);
      const ordered = (await run(['rev-list', '--reverse', '--topo-order', ...selected])).trim().split('\n').filter(hash => selection.has(hash));
      for (let i = 1; i < ordered.length; i++) {
        if (!await run(['merge-base', '--is-ancestor', ordered[i - 1], ordered[i]]).then(() => true, () => false)) throw new Error(t('Commits must form a linear ancestor chain'));
      }
      args = ['cherry-pick', ...ordered];
      break;
    }
    case 'multiSquash': case 'multiRevert': case 'multiDrop': {
      if (action.type === 'multiSquash' && (typeof action.message !== 'string' || !action.message.trim() || action.message.includes('\0'))) throw new Error(t('Enter a valid message'));
      const selected = await resolveSelection(action.hashes);
      multiBranch = await checkMultiState();
      const history = (await run(['rev-list', '--first-parent', '--parents', head])).trim().split('\n').map(line => line.split(' '));
      const indices = selected.map(hash => history.findIndex(entry => entry[0] === hash)).sort((a, b) => a - b);
      if (indices[0] < 0 || (action.type === 'multiSquash' && indices.some((index, i) => i > 0 && index !== indices[0] + i))) throw new Error(t('Commits must be on the current HEAD history, consecutive for squash'));
      const oldest = indices[indices.length - 1];
      if (history.slice(0, oldest + 1).some(entry => entry.length > 2)) throw new Error(t('Merge commits are not supported'));
      if (history[oldest].length !== 2) throw new Error(t('Selecting the root commit is not supported'));
      const commits = history.slice(0, oldest + 1).reverse();
      const selection = new Set(selected);
      if (action.type === 'multiRevert') {
        args = ['revert', '--no-edit', ...history.filter(entry => selection.has(entry[0])).map(entry => entry[0])];
      } else {
        todo = commits.map((entry, index) => `${selection.has(entry[0]) && action.type === 'multiDrop' ? 'drop' : index > 0 && selection.has(entry[0]) ? 'fixup' : 'pick'} ${entry[0]}`).join('\n') + '\n';
        if (action.type === 'multiSquash') squashMessage = { message: action.message, after: history[indices[0]][0] };
        args = ['-c', 'rebase.updateRefs=false', 'rebase', '-i', '--no-rebase-merges', '--no-autosquash', '--no-autostash', '--no-fork-point', '--reapply-cherry-picks', '--keep-empty', '--empty=keep', ...(action.type === 'multiSquash' ? ['--reschedule-failed-exec'] : []), history[oldest][1]];
      }
      break;
    }
    case 'editMessage': {
      if (typeof action.message !== 'string' || !action.message.trim() || action.message.includes('\0')) throw new Error(t('Enter a valid message'));
      const target = await revision(action.target);
      multiBranch = await checkMultiState();
      const parents = await linearTarget(target);
      const commits = (await run(['rev-list', '--reverse', '--first-parent', ...(parents[1] ? [`${parents[1]}..${head}`] : [head])])).trim().split('\n');
      rewordSteps = commits.map(commit => ({ commit, action: commit === target ? 'reword' : 'pick', message: commit === target ? action.message : undefined }));
      todo = rewordSteps.map(step => `${step.action} ${step.commit}`).join('\n') + '\n';
      args = ['-c', 'rebase.updateRefs=false', 'rebase', '-i', '--no-rebase-merges', '--no-autosquash', '--no-autostash', '--no-fork-point', '--reapply-cherry-picks', '--keep-empty', '--empty=keep', '--reschedule-failed-exec', ...(parents[1] ? [parents[1]] : ['--root'])];
      break;
    }
    case 'interactiveRebase': {
      const upstream = await revision(action.upstream);
      const commits = (await run(['rev-list', '--reverse', '--topo-order', `${upstream}..${head}`])).trim().split('\n').filter(Boolean);
      if (!commits.length || !Array.isArray(action.steps) || action.steps.length !== commits.length) throw new Error(t('Rebase plan must contain every commit exactly once'));
      if ((await run(['rev-list', '--count', '--merges', `${upstream}..${head}`])).trim() !== '0') throw new Error(t('Rebase of merge commits is not supported'));
      await run(['merge-base', '--is-ancestor', upstream, head]);
      const steps: RebaseStep[] = [];
      for (const step of action.steps) {
        if (!step || !['pick', 'fixup', 'squash', 'drop', 'reword', 'edit'].includes(step.action)) throw new Error(t('Invalid rebase action'));
        if (step.action === 'reword' && (typeof step.message !== 'string' || !step.message.trim() || step.message.includes('\0'))) throw new Error(t('Reword requires a valid message'));
        steps.push({ commit: await revision(step.commit), action: step.action, message: step.message });
      }
      if (steps.some(step => step.action === 'reword') && steps.some(step => step.action === 'squash' || step.action === 'edit')) throw new Error(t('Reword cannot be combined with squash or edit'));
      rewordSteps = steps;
      if (new Set(steps.map(step => step.commit)).size !== commits.length || steps.some(step => !commits.includes(step.commit))) throw new Error(t('Rebase plan must contain every commit exactly once'));
      let picked = false;
      for (const step of steps) {
        if (step.action === 'pick' || step.action === 'reword' || step.action === 'edit') picked = true;
        else if ((step.action === 'fixup' || step.action === 'squash') && !picked) throw new Error(t('Fixup or squash requires a preceding pick'));
      }
      todo = steps.map(step => `${step.action} ${step.commit}`).join('\n') + '\n';
      args = ['-c', 'rebase.updateRefs=false', 'rebase', '-i', '--no-autosquash', '--no-autostash', upstream];
      break;
    }
    default: throw new Error(t('Unsupported commit action'));
  }
  if (!await confirm(t('Run {0} on HEAD {1}?\n{2}\nThis may change history or working files.', action.type, head, `${todo ?? args.join(' ')}${autosquash ? `\n${autosquash.join(' ')}` : ''}${action.type === 'editMessage' || action.type === 'multiSquash' ? `\nMessage:\n${action.message}` : ''}`))) return false;
  if (await revision('HEAD') !== head) throw new Error(t('HEAD changed while awaiting confirmation'));
  if (stagedTree && await run(['write-tree']) !== stagedTree) throw new Error(t('The index changed while awaiting confirmation'));
  if (multiBranch && await checkMultiState() !== multiBranch) throw new Error(t('Branch changed while awaiting confirmation'));
  if (multiBranch && await revision('HEAD') !== head) throw new Error(t('HEAD changed while awaiting confirmation'));
  if (todo === undefined) {
    await run(args, { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' });
    if (autosquash) await run(autosquash, { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' });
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
      await run(args, { GIT_SEQUENCE_EDITOR: `${quote(process.execPath)} ${quote(editor)} install ${quote(plan)}`, ELECTRON_RUN_AS_NODE: '1', GIT_EDITOR: 'true', GIT_MERGE_AUTOEDIT: 'no' });
      if (action.type === 'interactiveRebase' && action.steps.some(step => step.action === 'edit')) {
        const stopped = await access(rebaseDir).then(() => true, () => false);
        if (stopped) throw new RebaseEditStopped();
      }
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
  return true;
}

/** IDEA-style default: the full messages, oldest commit first, separated by a blank line. */
export async function commitMessages(repository: string, hashes: string[]): Promise<string> {
  if (!hashes.every(isHash)) throw new Error(t('Expected full commit hashes'));
  const selection = new Set(hashes);
  const ordered = (await runGit(repository, ['rev-list', '--reverse', '--topo-order', ...hashes])).toString().trim().split('\n')
    .filter(hash => selection.has(hash));
  const messages: string[] = [];
  for (const hash of ordered) {
    const message = (await runGit(repository, ['log', '-1', '--no-show-signature', '--encoding=UTF-8', '--format=%B', hash, '--'])).toString();
    messages.push(message.replace(/[\r\n]+$/, ''));
  }
  return messages.filter(Boolean).join('\n\n');
}

/** Host entry point. Returns false when a prompt is cancelled. */
export async function runCommitActionWorkflow(repository: string, type: CommitAction['type'], target: string | string[],
  resetModes = ['soft', 'mixed', 'hard', 'keep']): Promise<boolean> {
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
  } else if (type === 'editMessage') {
    const current = await commitMessages(repository, [await new GitService(repository).revision(target)]);
    const message = await askCommitMessage(vscode, t('Edit Commit Message'), t('New commit message for {0}', target), current);
    if (message === undefined) return false;
    action = { type, target, message };
  } else if (type === 'interactiveRebase') {
    const git = new GitService(repository);
    const upstream = await git.revision(target);
    const head = await git.revision('HEAD');
    const raw = (await runGit(repository, ['rev-list', '--reverse', '--topo-order', `${upstream}..${head}`])).toString().trim();
    const steps: RebaseStep[] = [];
    for (const commit of raw ? raw.split('\n') : []) {
      const choice = await pick(['pick', 'fixup', 'squash', 'drop', 'reword', 'edit'], t('Action for commit {0}', commit));
      if (!choice) return false;
      const message = choice === 'reword' ? await vscode.window.showInputBox({ prompt: t('New commit message for {0}', commit), validateInput: value => value.trim() && !value.includes('\0') ? undefined : t('Enter a valid message') }) : undefined;
      if (choice === 'reword' && message === undefined) return false;
      steps.push({ commit, action: choice as RebaseStep['action'], message });
    }
    action = { type, upstream, steps };
  } else if (type === 'reset') {
    const mode = await pick(resetModes, t('Reset mode'));
    if (!mode) return false;
    action = { type, target, mode: mode as 'soft' | 'mixed' | 'hard' | 'keep' };
  } else if (type === 'fixup' || type === 'squash') {
    const autosquash = t('Create commit and run autosquash');
    const choice = await pick([t('Create commit only'), autosquash], t('Autosquash'));
    if (!choice) return false;
    action = { type, target, autosquash: choice === autosquash };
  } else {
    action = { type, target };
  }
  try {
    const execute = t('Run');
    return await executeCommitAction(repository, action, async message =>
      (await vscode.window.showWarningMessage(message, { modal: true }, execute)) === execute);
  } catch (error) {
    if (!(error instanceof RebaseEditStopped)) throw error;
    await vscode.window.showWarningMessage(error.message, { modal: true });
    return false;
  }
}
