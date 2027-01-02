import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

interface CacheEntry {
  key: string;
  size: number;
  mtime: number;
}

export class PersistentCache {
  constructor(private readonly directory: string, private readonly maxBytes = 16 * 1024 * 1024) {}

  private file(key: string) {
    return join(this.directory, createHash('sha256').update(key).digest('hex') + '.json');
  }

  async write(key: string, value: Buffer, metadata?: Record<string, string>) {
    await mkdir(this.directory, { recursive: true });
    const payload = Buffer.from(JSON.stringify({
      key,
      metadata: metadata ?? {},
      value: value.toString('base64')
    }), 'utf8');
    const target = this.file(key);
    const temporary = target + '.tmp';
    await writeFile(temporary, payload);
    await rename(temporary, target).catch(async error => {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    });
    await this.prune();
  }

  async read(key: string): Promise<Buffer | undefined> {
    try {
      const parsed = JSON.parse(await readFile(this.file(key), 'utf8'));
      if (parsed.key !== key || typeof parsed.value !== 'string') {
        await rm(this.file(key), { force: true }).catch(() => undefined);
        return undefined;
      }
      const value = Buffer.from(parsed.value, 'base64');
      return value;
    } catch {
      await rm(this.file(key), { force: true }).catch(() => undefined);
      return undefined;
    }
  }

  async prune() {
    await mkdir(this.directory, { recursive: true });
    const entries: CacheEntry[] = [];
    for (const name of await readdir(this.directory)) {
      if (!name.endsWith('.json')) continue;
      const path = join(this.directory, name);
      try {
        const info = await stat(path);
        entries.push({ key: path, size: info.size, mtime: info.mtimeMs });
      } catch { /* ignore files removed during eviction */ }
    }
    entries.sort((a, b) => b.mtime - a.mtime);
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of entries) {
      if (total <= this.maxBytes) break;
      await rm(entry.key, { force: true }).catch(() => undefined);
      total -= entry.size;
    }
  }

  invalidate(head: string, refsFingerprint: string, indexFingerprint: string) {
    return createHash('sha256').update(JSON.stringify([head, refsFingerprint, indexFingerprint])).digest('hex');
  }
}
