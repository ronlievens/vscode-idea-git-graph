import * as vscode from 'vscode';
import { BisectAction, parseBisectOutput } from './bisect';
import type { GitRepository } from './gitApi';
import { GitService } from './gitService';
import { t } from './l10n';

export type ShowCommit = (repo: GitRepository, hash: string) => Promise<boolean>;
const running = new Set<string>();

export const bisectMenu = [
  { label: 'Bisect: Mark Good', action: 'good' },
  { label: 'Bisect: Mark Bad', action: 'bad' },
  { label: 'Bisect: Skip Commit', action: 'skip' },
  { label: 'Bisect: Run Command...', action: 'run' },
  { label: 'Bisect: Reset (Stop)', action: 'reset' }
] as const;

async function pickGood(git: GitService, bad: string) {
  const [history, refs] = await Promise.all([git.log({ revision: bad, limit: 201 }), git.refs()]);
  return vscode.window.showQuickPick([
    ...refs.filter(ref => ref.name.startsWith('refs/tags/') && !ref.nonCommitType && ref.hash !== bad)
      .map(ref => ({ label: '$(tag) ' + ref.name.slice(10), description: ref.hash.slice(0, 10), hash: ref.hash })),
    ...history.slice(1).map(entry => ({ label: entry.subject, description: entry.hash.slice(0, 10), hash: entry.hash }))
  ], { title: t('Bisect: Select a known good commit or tag'), matchOnDescription: true,
    placeHolder: t('Or press Escape and mark a good commit in the graph') });
}

async function notify(repo: GitRepository, git: GitService, hash: string, refresh: () => Promise<void>, show: ShowCommit) {
  const [commit] = await git.log({ revision: hash, limit: 1 });
  if (!commit || (await git.bisectState()).marks.get(hash) !== 'bad') return;
  const reveal = t('Show Commit in Graph');
  const reset = t('Reset Bisect');
  const choice = await vscode.window.showInformationMessage(
    t('Bisect: First bad commit {0} — {1}', hash, commit.subject), reveal, reset);
  if (choice === reveal) await show(repo, hash);
  else if (choice === reset) await runBisect(repo, 'reset', undefined, refresh, show, hash);
}

export async function runBisect(repo: GitRepository, action: BisectAction, target: string | undefined,
  refresh: () => Promise<void>, show: ShowCommit, expectedBad?: string) {
  if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
  const root = repo.rootUri.fsPath;
  if (running.has(root)) throw new Error(t('A bisect command is already running.'));
  const git = new GitService(root);
  running.add(root);
  let output = '';
  try {
    let command: string | undefined;
    if (action === 'run') {
      command = await vscode.window.showInputBox({ title: t('Bisect: Run Command...'),
        prompt: t('Program and arguments in {0} (no shell, exit 0 for good, 125 to skip)', root), placeHolder: 'npm test' });
      if (!command?.trim()) return;
    }
    const state = await git.bisectState();
    if (expectedBad && state.marks.get(expectedBad) !== 'bad') return;
    if (action === 'start') {
      if (state.active) throw new Error(t('Bisect is already in progress.'));
      if (!target || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(target)) throw new Error(t('Select a bad commit.'));
      await git.bisect('start');
      await git.bisect('bad', target);
      await refresh();
      const good = await pickGood(git, target);
      if (!good || (await git.bisectState()).marks.get(target) !== 'bad') return;
      output = await git.bisect('good', good.hash);
    } else {
      if (!state.active) throw new Error(t('No bisect is in progress.'));
      output = action === 'run'
        ? await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, cancellable: true, title: t('Bisect: Running tests…') },
          async (_, token) => {
            const controller = new AbortController();
            const listener = token.onCancellationRequested(() => controller.abort());
            if (token.isCancellationRequested) controller.abort();
            try { return await git.bisect('run', command, controller.signal); }
            catch (error) {
              if (controller.signal.aborted) return '';
              throw error;
            } finally { listener.dispose(); }
          })
        : await git.bisect(action, target);
    }
  } finally {
    running.delete(root);
    await refresh();
  }
  const { culprit } = parseBisectOutput(output);
  if (culprit) await notify(repo, git, culprit, refresh, show);
}
