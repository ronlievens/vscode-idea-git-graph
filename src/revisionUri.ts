import type { Uri } from 'vscode';

export const revisionScheme = 'idea-git-graph';

export function revisionUri(Uri: typeof import('vscode').Uri, repository: string, revision: string, path: string): Uri {
  return Uri.from({ scheme: revisionScheme, path: '/' + path, query: JSON.stringify({ repository, revision, path }) });
}
