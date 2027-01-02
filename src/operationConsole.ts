import { stat } from 'node:fs/promises';
import { join } from 'node:path';

export type OperationState = 'CLEAN' | 'REBASE' | 'MERGE' | 'CHERRY_PICK' | 'BISECT';

async function exists(path: string) {
  return stat(path).then(() => true).catch(() => false);
}

export async function detectOperationState(gitDir: string): Promise<OperationState> {
  if (await exists(join(gitDir, 'rebase-merge')) || await exists(join(gitDir, 'rebase-apply'))) return 'REBASE';
  if (await exists(join(gitDir, 'CHERRY_PICK_HEAD'))) return 'CHERRY_PICK';
  if (await exists(join(gitDir, 'MERGE_HEAD'))) return 'MERGE';
  if (await exists(join(gitDir, 'BISECT_START')) || await exists(join(gitDir, 'BISECT_LOG'))) return 'BISECT';
  return 'CLEAN';
}

export interface OperationItem { label: string; description: string; args: string[] }

export function operationItems(state: OperationState, flags: string[] = []): OperationItem[] {
  if (state === 'REBASE') return [
    { label: '$(debug-continue) Continue Rebase', description: previewGitCommand('rebase', ['--continue'], flags), args: ['rebase', '--continue', ...flags] },
    { label: '$(discard) Abort Rebase', description: previewGitCommand('rebase', ['--abort'], flags), args: ['rebase', '--abort', ...flags] },
    { label: '$(skip) Skip Commit', description: previewGitCommand('rebase', ['--skip'], flags), args: ['rebase', '--skip', ...flags] }
  ];
  if (state === 'MERGE') return [
    { label: '$(debug-continue) Continue Merge', description: previewGitCommand('merge', ['--continue'], flags), args: ['merge', '--continue', ...flags] },
    { label: '$(discard) Abort Merge', description: previewGitCommand('merge', ['--abort'], flags), args: ['merge', '--abort', ...flags] }
  ];
  if (state === 'CHERRY_PICK') return [
    { label: '$(debug-continue) Continue Cherry-pick', description: previewGitCommand('cherry-pick', ['--continue'], flags), args: ['cherry-pick', '--continue', ...flags] },
    { label: '$(discard) Abort Cherry-pick', description: previewGitCommand('cherry-pick', ['--abort'], flags), args: ['cherry-pick', '--abort', ...flags] }
  ];
  if (state === 'BISECT') return [
    { label: '$(discard) Reset Bisect', description: previewGitCommand('bisect', ['reset'], flags), args: ['bisect', 'reset', ...flags] }
  ];
  return [
    { label: '$(git-pull-request) Push', description: previewGitCommand('push', [], flags), args: ['push', ...flags] },
    { label: '$(git-pull-request-create) Pull', description: previewGitCommand('pull', [], flags), args: ['pull', ...flags] }
  ];
}

export function previewGitCommand(command: string, args: string[], flags: string[] = []) {
  return ['git', command, ...args, ...flags].join(' ').trim();
}

export async function showOperationConsole(gitDir: string) {
  const vscode = await import('vscode');
  const state = await detectOperationState(gitDir);
  const quickPick = vscode.window.createQuickPick();
  quickPick.title = 'Git Operation Console';
  quickPick.placeholder = 'Choose an operation';
  quickPick.items = operationItems(state).map(item => ({ label: item.label, description: item.description, args: item.args }));
  quickPick.onDidAccept(() => {
    const selected = quickPick.selectedItems[0] as { args?: string[] } | undefined;
    quickPick.hide();
    if (selected) void vscode.commands.executeCommand('ideaGitGraph.gitConsole.run', selected.args);
  });
  quickPick.show();
}
