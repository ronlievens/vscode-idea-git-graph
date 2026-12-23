import type { Event, Uri } from 'vscode';
import { realpathSync } from 'node:fs';

// Subset of extensions/git/src/api/git.d.ts (VS Code Git API version 1).
export interface GitRepository {
  readonly rootUri: Uri;
  readonly state: { readonly onDidChange: Event<void>; readonly HEAD?: { readonly name?: string; readonly commit?: string }; readonly mergeChanges?: readonly unknown[]; readonly indexChanges: readonly unknown[]; readonly workingTreeChanges: readonly unknown[]; readonly untrackedChanges: readonly unknown[] };
  status(): Promise<void>;
  checkout(treeish: string): Promise<void>;
  fetch(): Promise<void>;
  pull(): Promise<void>;
  push(): Promise<void>;
  createStash(options?: { message?: string; includeUntracked?: boolean; staged?: boolean }): Promise<void>;
  applyStash(index?: number): Promise<void>;
  popStash(index?: number): Promise<void>;
  dropStash(index?: number): Promise<void>;
  createBranch(name: string, checkout: boolean, ref?: string): Promise<void>;
  deleteBranch(name: string, force?: boolean): Promise<void>;
  deleteTag(name: string): Promise<void>;
}

interface GitExtension {
  enabled: boolean;
  getAPI(version: 1): { readonly repositories: readonly GitRepository[]; getRepository(uri: Uri): GitRepository | null };
}

export async function getGitRepositories(): Promise<readonly GitRepository[]> {
  const vscode = require('vscode') as typeof import('vscode');
  const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!extension) return [];
  const git = extension.isActive ? extension.exports : await extension.activate();
  return git?.enabled ? git.getAPI(1).repositories : [];
}

/** Resolve only the exact repository root, not an enclosing repository or worktree. */
export async function getGitRepository(path: string): Promise<GitRepository | undefined> {
  let vscode: typeof import('vscode');
  try { vscode = require('vscode') as typeof import('vscode'); }
  catch { return undefined; }
  const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!extension) return undefined;
  let git: GitExtension;
  try { git = extension.isActive ? extension.exports : await extension.activate(); }
  catch { return undefined; }
  if (!git || !git.enabled) return undefined;
  const repository = git.getAPI(1).getRepository(vscode.Uri.file(path));
  if (!repository || repository.rootUri.scheme !== 'file') return undefined;
  try {
    return realpathSync(repository.rootUri.fsPath) === realpathSync(path) ? repository : undefined;
  } catch { return undefined; }
}

/** The built-in Git extension reports only a generic message; the reason is in stderr. */
export function errorMessage(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const { stderr } = error as Error & { stderr?: unknown };
  return error.message === 'Failed to execute git' && typeof stderr === 'string' && stderr.trim()
    ? `${error.message}: ${stderr.trim()}`
    : error.message;
}
