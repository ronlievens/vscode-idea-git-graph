import * as vscode from 'vscode';
import { runCommitActionWorkflow } from './commitActions';
import { GitService } from './gitService';
import { t } from './l10n';

export async function showReflog(git: GitService, refresh: () => Promise<void>) {
  const entries = await git.reflog();
  if (!entries.length) {
    void vscode.window.showInformationMessage(t('No reflog entries found.'));
    return;
  }
  const pick = await vscode.window.showQuickPick(entries.map(entry => ({
    label: entry.selector + '  ' + entry.subject,
    description: entry.age,
    detail: entry.hash,
    hash: entry.hash
  })), { title: t('Reflog · {0}', git.repository), matchOnDetail: true });
  if (!pick) return;
  const selected = await vscode.window.showQuickPick([
    { label: t('Checkout Detached'), action: 'checkout' },
    { label: t('Create Branch Here...'), action: 'create' },
    { label: t('Cherry-Pick'), action: 'cherryPick' },
    { label: t('Reset Current Branch Here...'), action: 'reset' }
  ], { title: pick.label });
  if (!selected) return;
  const action = selected.action;
  const name = action === 'create' ? await vscode.window.showInputBox({ prompt: t('New branch name') }) : undefined;
  if (action === 'create' && !name) return;
  // Use the captured hash even if the reflog shifts while the picker is open.
  try {
    if (action === 'reset' || action === 'cherryPick') {
      await runCommitActionWorkflow(git.repository, action, pick.hash);
    } else await git.checkoutRecovery(pick.hash, name);
  } finally { await refresh(); }
}
