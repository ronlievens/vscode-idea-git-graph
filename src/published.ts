import { gitText } from './gitProcess';
import { t } from './l10n';

// A remote containing any descendant also contains its ancestors.
// Checking the roots covers the entire rewritten range.
export async function publishedWarning(repository: string, head: string, exclude?: string) {
  const run = (...args: string[]) => gitText(repository, args);
  const roots = [head];
  if (exclude) {
    const rows = (await run('rev-list', '--parents', exclude + '..' + head)).trim().split('\n').filter(Boolean).map(row => row.split(' '));
    const included = new Set(rows.map(row => row[0]));
    roots.splice(0, 1);
    for (const [hash, ...parents] of rows) if (!parents.some(parent => included.has(parent))) roots.push(hash);
  }
  for (const hash of roots) {
    const remote = (await run('branch', '-r', '--contains', hash, '--format=%(refname:short)')).trim().split('\n')[0];
    if (remote) return t('Commit {0} is already published on {1}. Rewriting shared history requires git push --force-with-lease to replace it. Coordinate with collaborators first.', hash.slice(0, 10), remote) + '\n';
  }
  return '';
}
