import type { Uri } from 'vscode';
import { isHash, isRecord, isRepositoryPath } from './validation';
import { gitText } from './gitProcess';
import { t } from './l10n';

export const revisionScheme = 'idea-git-graph';

export function revisionUri(Uri: typeof import('vscode').Uri, repository: string, revision: string, path: string): Uri {
  return Uri.from({ scheme: revisionScheme, path: '/' + path, query: JSON.stringify({ repository, revision, path }) });
}

export async function revisionContent(uri: Pick<Uri, 'query'>, resolve: (repo: string) => Promise<string | undefined>) {
  const data: unknown = JSON.parse(uri.query);
  if (!isRecord(data) || typeof data.repository !== 'string' || !isRepositoryPath(data.path)
    || (data.revision !== '' && !isHash(data.revision))) throw new Error(t('Invalid revision URI'));
  if (!data.revision) return '';
  const repo = await resolve(data.repository);
  if (!repo) throw new Error(t('Repository is no longer open.'));
  return gitText(repo, ['show', '--no-textconv', data.revision + ':' + data.path]);
}
