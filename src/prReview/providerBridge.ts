import type { GitRepository } from '../gitApi';
import { isRecord } from '../validation';
import { reviewProvider } from '../graphPresentation';

export type ReviewProvider = NonNullable<ReturnType<typeof reviewProvider>>;

type ExtensionLookup = { getExtension(id: string): { isActive?: boolean } | undefined };

export function detectProviderBridge(remote: string, extensions: ExtensionLookup, commands: readonly string[]) {
  return reviewProvider(remote, id => extensions.getExtension(id)?.isActive === true, commands);
}

export async function reviewLabel(provider: ReviewProvider, repo: GitRepository) {
  const extension = require('vscode').extensions.getExtension(provider.id) as
    { isActive?: boolean; exports?: unknown } | undefined;
  if (!extension?.isActive) return;
  const api = extension.exports;
  if (isRecord(api) && typeof api.getRepositoryDescription === 'function') {
    const data: unknown = await api.getRepositoryDescription(repo.rootUri);
    if (isRecord(data)) {
      const pr = data.pullRequest ?? data.mergeRequest;
      if (isRecord(pr) && Number.isSafeInteger(pr.number)) {
        const status = pr.isDraft ? 'Draft' : typeof pr.state === 'string' ? pr.state : '';
        return ['#' + pr.number, status, typeof pr.title === 'string' ? pr.title.slice(0, 200) : '']
          .filter(Boolean).join(' · ');
      }
    }
  }
  return provider.id.startsWith('GitLab') ? 'Merge Request' : 'Pull Request';
}

export async function activeReview(provider: ReviewProvider, repo: GitRepository) {
  const label = await reviewLabel(provider, repo);
  if (!label) return;
  const vscode = require('vscode') as typeof import('vscode');
  const action = await vscode.window.showQuickPick([
    { label: '$(git-pull-request) ' + label, command: provider.command },
    ...(provider.threads ? [{ label: '$(comment-discussion) Review Threads', command: provider.threads }] : []),
    ...(provider.checkout ? [{ label: '$(git-branch) Checkout Review Branch...', command: provider.checkout }] : [])
  ], { title: repo.state.HEAD?.name });
  if (action) await vscode.commands.executeCommand(action.command);
}
