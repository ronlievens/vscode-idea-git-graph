import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { gitText } from './gitProcess';
import { isArgument, isHash } from './validation';
import { t } from './l10n';

interface PushOptions {
  remote: string;
  source: string;
  target: string;
  upstream: boolean;
  tags: boolean;
  allTags?: boolean;
  noVerify?: boolean;
  force: boolean;
}

export function leaseFlags(version: string) {
  const match = /^git version (\d+)\.(\d+)/.exec(version);
  const includes = !match || +match[1] > 2 || (+match[1] === 2 && +match[2] >= 30);
  return includes ? ['--force-with-lease', '--force-if-includes'] : ['--force-with-lease'];
}

export function pushArguments(options: PushOptions, version = '') {
  const { remote, source, target, force, tags, upstream } = options;
  if (![remote, source, target].every(isArgument) || /[:*\s]/.test(source + target))
    throw new Error(t('Invalid push destination'));
  const flags = [];
  if (upstream) flags.push('--set-upstream');
  if (options.allTags) flags.push('--tags');
  else if (tags) flags.push('--follow-tags');
  if (options.noVerify) flags.push('--no-verify');
  if (force) flags.push(...leaseFlags(version));
  return ['push', ...flags, '--', remote, 'refs/heads/' + source + ':refs/heads/' + target];
}

export async function pushTips(root: string, remote: string, source: string, target: string, signal: AbortSignal) {
  const local = 'refs/heads/' + source, tracking = 'refs/remotes/' + remote + '/' + target;
  if (![remote, source, target].every(isArgument)) throw new Error(t('Invalid push destination'));
  await gitText(root, ['check-ref-format', 'refs/heads/' + target], { signal });
  const raw = await gitText(root, ['for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)', local, tracking], { signal });
  const tips = new Map<string, string>();
  for (const row of raw.split('\n')) {
    const [name, hash, symbolic] = row.split('\0');
    if ((name === tracking || name === local) && symbolic) throw new Error(t('Invalid push destination'));
    if (isHash(hash)) tips.set(name, hash);
  }
  const revision = tips.get(local);
  if (!revision) throw new Error(t('Unknown branch'));
  const [path, upstream] = await Promise.all([
    gitText(root, ['rev-parse', '--git-path', 'FETCH_HEAD'], { signal }),
    gitText(root, ['rev-parse', '--verify', '--quiet', source + '@{u}'], { signal }).catch(() => '')
  ]);
  const lastFetchedAt = await stat(resolve(root, path.trim())).then(file => file.mtimeMs, () => undefined);
  signal.throwIfAborted();
  return { revision, exclude: tips.get(tracking), lastFetchedAt, hasTrackingRef: isHash(upstream.trim()) };
}

export function previewPage(hasTrackingRef: boolean, requested: number, skip: number, available = 0) {
  const limit = hasTrackingRef ? requested : Math.max(0, Math.min(requested, 100 - skip));
  const truncated = !hasTrackingRef && skip + limit >= 100 && available > limit;
  return { limit, truncated, more: !truncated && available > limit };
}
