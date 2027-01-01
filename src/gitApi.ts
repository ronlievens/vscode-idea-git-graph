import type { Event, Uri } from 'vscode';
import { realpath } from 'node:fs/promises';

const paths = new Map<string, Promise<string>>();
export function invalidateRepositoryPaths() { paths.clear(); }

function canonical(path: string) {
  let pending = paths.get(path);
  if (!pending) {
    pending = realpath(path);
    paths.set(path, pending);
    pending.catch(() => { if (paths.get(path) === pending) paths.delete(path); });
  }
  return pending;
}

// Subset of extensions/git/src/api/git.d.ts (VS Code Git API version 1).
export const enum ChangeStatus {
  IndexModified, IndexAdded, IndexDeleted, IndexRenamed, IndexCopied,
  Modified, Deleted, Untracked, Ignored, IntentToAdd, IntentToRename
}

export interface GitChange {
  readonly status: ChangeStatus;
  readonly uri: Uri;
  readonly originalUri?: Uri;
  readonly renameUri?: Uri;
}

export interface GitRepository {
  readonly rootUri: Uri;
  readonly state: {
    readonly onDidChange: Event<void>;
    readonly HEAD?: {
      readonly name?: string;
      readonly commit?: string;
      readonly upstream?: { readonly remote: string; readonly name: string };
      readonly ahead?: number;
      readonly behind?: number;
    };
    readonly mergeChanges: readonly GitChange[];
    readonly remotes?: readonly { name: string; fetchUrl?: string }[];
    readonly submodules?: readonly { name: string; path: string }[];
    readonly indexChanges: readonly GitChange[];
    readonly workingTreeChanges: readonly GitChange[];
    readonly untrackedChanges: readonly GitChange[];
  };
  status(): Promise<void>;
  checkout(treeish: string): Promise<void>;
  fetch(remote?: string, ref?: string): Promise<void>;
  pull(): Promise<void>;
  push(remote?: string, branch?: string, setUpstream?: boolean): Promise<void>;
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
  getAPI(version: 1): { openRepository?(uri: Uri): Promise<GitRepository | null>; toGitUri(uri: Uri, ref: string): Uri; onDidOpenRepository: Event<GitRepository>; onDidCloseRepository: Event<GitRepository>; readonly repositories: readonly GitRepository[]; getRepository(uri: Uri): GitRepository | null };
}

export async function getGitApi() {
  const vscode = require('vscode') as typeof import('vscode');
  const extension = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!extension) return undefined;
  const git = extension.isActive ? extension.exports : await extension.activate();
  return git?.enabled ? git.getAPI(1) : undefined;
}

export async function getGitRepositories(): Promise<readonly GitRepository[]> {
  return (await getGitApi())?.repositories ?? [];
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
    const [root, candidate] = await Promise.all([canonical(repository.rootUri.fsPath), canonical(path)]);
    return root === candidate ? repository : undefined;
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
