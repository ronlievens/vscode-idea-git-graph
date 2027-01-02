export interface LocalReviewThread {
  id: string;
  file: string;
  line: number;
  commitOid: string;
  author: string;
  body: string;
  resolved: boolean;
}

export interface ReviewPayload {
  schemaVersion: 1;
  threads: LocalReviewThread[];
}

export function exportReviewPayload(threads: readonly LocalReviewThread[]): ReviewPayload {
  const unique = new Map<string, LocalReviewThread>();
  for (const thread of [...threads].sort((a, b) => a.id.localeCompare(b.id))) unique.set(thread.id, thread);
  return { schemaVersion: 1, threads: [...unique.values()] };
}

export function importReviewPayload(payload: unknown, existing: readonly LocalReviewThread[] = []) {
  if (!payload || typeof payload !== 'object') throw new Error('Invalid review payload');
  const record = payload as Partial<ReviewPayload>;
  if (record.schemaVersion !== 1 || !Array.isArray(record.threads)) throw new Error('Unsupported review payload');
  const merged = new Map(existing.map(thread => [thread.id, thread]));
  for (const thread of record.threads) {
    if (!thread || typeof thread.id !== 'string' || typeof thread.file !== 'string' ||
        !Number.isInteger(thread.line) || typeof thread.commitOid !== 'string' ||
        typeof thread.author !== 'string' || typeof thread.body !== 'string' ||
        typeof thread.resolved !== 'boolean') throw new Error('Invalid review thread');
    if (!merged.has(thread.id)) merged.set(thread.id, thread);
  }
  return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export function findDelegatedReviewProvider(extensions: readonly { id: string }[]) {
  const provider = extensions.find(extension => /(?:review|pull-request)/i.test(extension.id));
  return provider ? { provider: provider.id } : { provider: undefined };
}
