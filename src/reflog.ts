import { smartCheckout } from './refCheckout';
import * as vscode from 'vscode';
import { runCommitActionWorkflow } from './commitActions';
import { GitService } from './gitService';
import { t } from './l10n';
import { isAbsolute, relative, sep } from 'node:path';
import { planUndo, restoreUndo } from './reflogUndo';

const requests = new Map<string, AbortController>();

export async function showReflog(git: GitService, refresh: () => Promise<void>,
  compare: (git: GitService, hash: string, base: string) => Promise<void>) {
  requests.get(git.repository)?.abort();
  const request = new AbortController();
  requests.set(git.repository, request);
  let entries;
  try {
    entries = await git.reflog(request.signal);
    if (request.signal.aborted) return;
  } catch (error) {
    if (request.signal.aborted) return;
    throw error;
  } finally {
    if (requests.get(git.repository) === request) requests.delete(git.repository);
  }
  if (!entries.length) {
    void vscode.window.showInformationMessage(t('No reflog entries found.'));
    return;
  }
  const diff = { iconPath: new vscode.ThemeIcon('diff'), tooltip: t('Compare with Current (HEAD)') };
  const branch = { iconPath: new vscode.ThemeIcon('git-branch'), tooltip: t('Create Branch Here...') };
  const buttons = [diff, branch];
  const items = entries.map(entry => ({
    label: '$(git-commit) ' + entry.selector + '  [' + entry.action + ']  ' + entry.subject.replace(/^[^:]+: /, ''),
    description: [entry.hash.slice(0, 8), entry.age, entry.author].join(' · '),
    detail: (entry.unreachable ? '$(warning) ' + t('Unreachable') + ' · ' : '') + entry.subject,
    hash: entry.hash,
    buttons
  }));
  type Item = typeof items[number];
  const picker = vscode.window.createQuickPick<Item>();
  picker.title = t('Reflog · {0}', git.repository);
  picker.matchOnDetail = picker.matchOnDescription = true;
  picker.items = items;
  const pick = await new Promise<{ item: Item, action?: 'compare' | 'create' } | undefined>(resolve => {
    picker.onDidAccept(() => {
      const item = picker.selectedItems[0];
      if (item) resolve({ item });
    });
    picker.onDidTriggerItemButton(({ item, button }) => resolve({ item, action: button === diff ? 'compare' : 'create' }));
    picker.onDidHide(() => resolve(undefined));
    picker.show();
  });
  picker.dispose();
  if (!pick) return;
  const action = pick.action ?? (await vscode.window.showQuickPick([
    { label: branch.tooltip, action: 'create' },
    { label: t('Compare with Current'), action: 'compare' },
    { label: t('Cherry-Pick'), action: 'cherryPick' },
    { label: t('Checkout Detached'), action: 'checkout' },
    { label: t('Reset (Soft / Mixed / Hard)...'), action: 'reset' }
  ], { title: pick.item.label }))?.action;
  if (!action) return;
  if (action === 'compare') return compare(git, pick.item.hash, await git.revision('HEAD'));
  const name = action === 'create' ? await vscode.window.showInputBox({ prompt: t('New branch name') }) : undefined;
  if (action === 'create' && !name) return;
  if ((await git.status()).length) {
    const proceed = t('Continue');
    if (await vscode.window.showWarningMessage(
      t('You have uncommitted changes. Commit or stash them first to avoid conflicts or data loss.'),
      { modal: true }, proceed) !== proceed) return;
  }
  // Use the captured hash even if the reflog shifts while the picker is open.
  try {
    if (action === 'reset' || action === 'cherryPick') {
      await runCommitActionWorkflow(git.repository, action, pick.item.hash, ['soft', 'mixed', 'hard']);
    } else await smartCheckout(vscode.window, git, () => git.checkoutRecovery(pick.item.hash, name), refresh);
  } finally { await refresh(); }
}


export async function undoLastAction(git: GitService, refresh: () => Promise<void>) {
  const checkEditors = () => {
    if (vscode.workspace.textDocuments.some(doc => {
      if (!doc.isDirty || doc.uri.scheme !== 'file') return false;
      const path = relative(git.repository, doc.uri.fsPath);
      return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
    })) throw new Error(t('Save unsaved files before undoing a Git action.'));
  };
  checkEditors();
  const request = new AbortController();
  const undo = t('Undo Last Git Action');
  const plan = await vscode.window.withProgress({
    location: vscode.ProgressLocation.Notification, title: undo, cancellable: true
  }, async (_, token) => {
    const listener = token.onCancellationRequested(() => request.abort());
    try { return await planUndo(git, request.signal); }
    catch (error) { if (!request.signal.aborted) throw error; }
    finally { listener.dispose(); }
  });
  if (!plan || request.signal.aborted) return;
  const detail = [git.repository, plan.subject, (plan.branch || 'Detached HEAD') + ' · ' + plan.head,
    '→ ' + (plan.args[0] === 'checkout' ? plan.destination || 'Detached HEAD' : plan.branch || 'Detached HEAD') + ' · ' + plan.target,
    'git ' + plan.args.join(' '), t('The index and working tree will be updated. Previously discarded uncommitted changes cannot be recovered.')].join('\n');
  if (await vscode.window.showWarningMessage(undo, { modal: true, detail }, undo) !== undo) return;
  await restoreUndo(git, plan, request.signal, checkEditors);
  await refresh();
}
