import * as vscode from 'vscode';
import { realpath } from 'node:fs/promises';
import { GitService } from './gitService';
import { t } from './l10n';

export async function worktreeAction(git: GitService, refresh: () => Promise<void>, path?: string) {
  if (!vscode.workspace.isTrusted) throw new Error(t('Workspace trust is required'));
  const trees = await git.worktrees();
  if (path === undefined) {
    const existing = (await git.refs()).filter(r => r.name.startsWith('refs/heads/'))
      .map(r => r.name.slice(11)).filter(name => !trees.some(tree => tree.branch === name));
    const pick = await vscode.window.showQuickPick([
      { label: t('Create new branch from HEAD…'), branch: '' },
      ...existing.map(branch => ({ label: branch, branch }))
    ], { title: t('Add Worktree…') });
    if (!pick) return;
    const branch = pick.branch || await vscode.window.showInputBox({ prompt: t('New branch name') });
    if (!branch) return;
    const folder = await vscode.window.showInputBox({ prompt: t('New worktree folder (absolute path)') });
    if (!folder) return;
    try { await git.addWorktree(folder, branch, !pick.branch); }
    finally { await refresh(); }
    return;
  }
  const tree = trees.find(item => item.path === path);
  if (!tree) throw new Error(t('Worktree no longer exists'));
  const choices = [{ label: t('Open in New Window'), action: 'open' }];
  if (tree !== trees[0]) {
    const locked = tree.locked !== undefined;
    choices.push(locked ? { label: t('Unlock'), action: 'unlock' } : { label: t('Lock'), action: 'lock' });
    if (!locked && await realpath(git.repository) !== await realpath(path).catch(() => path))
      choices.push({ label: t('Remove Worktree'), action: 'remove' });
  }
  const pick = await vscode.window.showQuickPick(choices, { title: path, placeHolder: tree.locked });
  if (!pick) return;
  const action = pick.action;
  if (action === 'open') return vscode.commands.executeCommand('vscode.openFolder', vscode.Uri.file(path), { forceNewWindow: true });
  if (action === 'remove') {
    const remove = t('Remove Worktree');
    if (await vscode.window.showWarningMessage(t('Remove worktree {0}?', path), { modal: true }, remove) !== remove) return;
  }
  if (action === 'lock' || action === 'unlock' || action === 'remove') {
    try { await git.changeWorktree(path, action); }
    finally { await refresh(); }
  }
}
