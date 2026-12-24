import type * as vscode from 'vscode';
import { GitService } from './gitService';
import { t } from './l10n';

/** Sidebar targets are complete names relative to their own namespace. */
export function sidebarRef(kind: unknown, target: unknown): string {
  if (typeof target !== 'string' || !target) throw new Error(t('Missing checkout ref'));
  switch (kind) {
    case 'local': return 'refs/heads/' + target;
    case 'remote': return 'refs/remotes/' + target;
    case 'tags': return 'refs/tags/' + target;
    default: throw new Error(t('Unknown checkout ref type'));
  }
}

export async function checkoutRef(window: typeof vscode.window, git: GitService, ref: string): Promise<void> {
  const remote = /^refs\/remotes\/([^/]+)\/(.+)$/.exec(ref);
  if (!remote) return git.checkoutRef(ref);

  const [, remoteName, branch] = remote;
  if (!await git.hasLocalBranch(branch)) return git.checkoutRef(ref, branch);

  const choice = await window.showQuickPick([
    { label: t('Switch to local branch {0}', branch), create: false },
    { label: t('Create a new branch tracking {0}/{1}', remoteName, branch), create: true }
  ], { placeHolder: t('Local branch {0} already exists', branch) });
  if (!choice) return;
  if (!choice.create) return git.checkoutRef('refs/heads/' + branch);
  const name = await window.showInputBox({
    prompt: t('New local branch tracking {0}/{1}', remoteName, branch),
    value: branch,
    validateInput: async value => {
      if (!value || value.startsWith('-')) return t('Enter a valid branch name');
      if (await git.hasLocalBranch(value)) return t('Branch {0} already exists', value);
      return undefined;
    }
  });
  if (name) await git.checkoutRef(ref, name);
}

export async function commitCheckoutTarget(window: typeof vscode.window, git: GitService, hash: string) {
  const branches = (await git.refs())
    .filter(ref => ref.hash === hash && /^refs\/(heads|remotes)\//.test(ref.name))
    .map(ref => ref.name).sort();
  if (branches.length < 2) return branches[0] ?? hash;

  const items = branches.map(target => ({
    label: target.replace(/^refs\/[^/]+\//, ''),
    description: target.startsWith('refs/heads/') ? t('Local') : t('Remote'),
    target
  }));
  return (await window.showQuickPick([
    ...items, { label: t('Detached HEAD ({0})', hash.slice(0, 8)), target: hash }
  ]))?.target;
}
