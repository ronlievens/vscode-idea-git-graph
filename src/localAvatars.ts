import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import * as https from 'node:https';
import { gitText } from './gitProcess';

type Identity = { author:string; email?:string; avatarName?:string; avatarUri?:string };
type AvatarResponse = { status: number; contentType: string; body: Uint8Array };
type AvatarRequest = (url: string, signal: AbortSignal, maxBytes: number) => Promise<AvatarResponse>;
type AvatarCacheEntry = { value: string | null; expiresAt: number };
type AvatarResolverOptions = {
  request?: AvatarRequest;
  storageDirectory?: string;
  timeoutMs?: number;
  maxBytes?: number;
  maxEntries?: number;
  maxCacheBytes?: number;
  negativeTtlMs?: number;
  now?: () => number;
};
type QueuedRequest = {
  run: () => Promise<AvatarResponse>;
  signal: AbortSignal;
  resolve: (response: AvatarResponse) => void;
  reject: (error: unknown) => void;
  cancel: () => void;
};

const rasterTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const maxDiskBytes = 10 * 1024 * 1024;

function avatarLookupUrl(email: string) {
  const github = /^(?:\d+\+)?([a-z\d](?:[a-z\d-]{0,37}[a-z\d])?)@users\.noreply\.github\.com$/.exec(email);
  if (github) return `https://github.com/${github[1]}.png?size=64`;
  const hash = createHash('sha256').update(email).digest('hex');
  return `https://gravatar.com/${hash}?d=404&s=64`;
}

function requestImage(url: string, signal: AbortSignal, maxBytes: number, redirects = 0): Promise<AvatarResponse> {
  const parsed = new URL(url);
  const permittedHosts = new Set(['gravatar.com', 'www.gravatar.com', 'secure.gravatar.com',
    'github.com', 'avatars.githubusercontent.com']);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || !permittedHosts.has(parsed.hostname) || redirects > 3)
    return Promise.reject(new Error('Avatar URL is not permitted'));

  return new Promise((resolve, reject) => {
    const request = https.request(parsed, {
      method: 'GET',
      signal,
      headers: { accept: 'image/png,image/jpeg,image/webp,image/gif' }
    }, response => {
      const status = response.statusCode ?? 0;
      const location = response.headers.location;
      if (status >= 300 && status < 400 && location) {
        response.resume();
        try { void requestImage(new URL(location, parsed).toString(), signal, maxBytes, redirects + 1).then(resolve, reject); }
        catch (error) { reject(error); }
        return;
      }
      const contentLength = Number(response.headers['content-length']);
      if (Number.isFinite(contentLength) && contentLength > maxBytes) {
        response.destroy(new Error('Avatar response exceeds size limit'));
        reject(new Error('Avatar response exceeds size limit'));
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer | string) => {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buffer.length;
        if (size > maxBytes) {
          response.destroy(new Error('Avatar response exceeds size limit'));
          reject(new Error('Avatar response exceeds size limit'));
          return;
        }
        chunks.push(buffer);
      });
      response.on('end', () => resolve({
        status,
        contentType: String(response.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase(),
        body: Buffer.concat(chunks)
      }));
      response.on('error', reject);
    });
    request.on('error', reject);
    request.end();
  });
}

export class RemoteAvatarResolver {
  private readonly request: AvatarRequest;
  private readonly storageDirectory?: string;
  private readonly timeoutMs: number;
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private readonly maxCacheBytes: number;
  private readonly negativeTtlMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<string, AvatarCacheEntry>();
  private readonly inflight = new Map<string, Promise<string | undefined>>();
  private readonly queue: QueuedRequest[] = [];
  private active = 0;
  private diskLoaded?: Promise<void>;
  private diskWrite: Promise<void> = Promise.resolve();
  private diskUnavailable = false;

  constructor(options: AvatarResolverOptions = {}) {
    this.request = options.request ?? requestImage;
    this.storageDirectory = options.storageDirectory;
    this.timeoutMs = options.timeoutMs ?? 3000;
    this.maxBytes = options.maxBytes ?? 128 * 1024;
    this.maxEntries = options.maxEntries ?? 500;
    this.maxCacheBytes = options.maxCacheBytes ?? maxDiskBytes;
    this.negativeTtlMs = options.negativeTtlMs ?? 60 * 60 * 1000;
    this.now = options.now ?? Date.now;
  }

  get cacheSize() { return this.cache.size; }

  async resolveAvatar(email: string, signal: AbortSignal, enabled = true): Promise<string | undefined> {
    if (!enabled) return undefined;
    signal.throwIfAborted();
    const normalized = email.trim().toLowerCase();
    if (!normalized || normalized.length > 320 || /[\r\n\0]/.test(normalized)) return undefined;
    await this.loadDisk();
    signal.throwIfAborted();

    const cached = this.readCache(normalized);
    if (cached) return cached.value ?? undefined;
    const existing = this.inflight.get(normalized);
    if (existing) return this.waitFor(existing, signal);

    const pending = this.fetchAndCache(normalized, signal).finally(() => this.inflight.delete(normalized));
    this.inflight.set(normalized, pending);
    return this.waitFor(pending, signal);
  }

  private waitFor(pending: Promise<string | undefined>, signal: AbortSignal) {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise<string | undefined>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      void pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
    });
  }

  private readCache(key: string) {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= this.now()) {
      this.cache.delete(key);
      return undefined;
    }
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  private async fetchAndCache(email: string, signal: AbortSignal): Promise<string | undefined> {
    const controller = new AbortController();
    const abort = () => controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error('Avatar request timed out'));
    }, this.timeoutMs);
    const abortPromise = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => reject(controller.signal.reason), { once: true });
    });

    try {
      const response = await Promise.race([
        this.schedule(() => this.request(avatarLookupUrl(email), controller.signal, this.maxBytes), controller.signal),
        abortPromise
      ]);
      if (response.status === 404) {
        await this.writeCache(email, null, this.now() + this.negativeTtlMs);
        return undefined;
      }
      if (response.status !== 200 || !rasterTypes.has(response.contentType.toLowerCase()) ||
          !response.body.length || response.body.length > this.maxBytes) return undefined;
      const value = `data:${response.contentType.toLowerCase()};base64,${Buffer.from(response.body).toString('base64')}`;
      await this.writeCache(email, value, this.now() + 7 * 24 * 60 * 60 * 1000);
      return value;
    } catch (error) {
      if (signal.aborted) throw signal.reason ?? error;
      if (timedOut) return undefined;
      return undefined;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    }
  }

  private schedule(run: () => Promise<AvatarResponse>, signal: AbortSignal) {
    return new Promise<AvatarResponse>((resolve, reject) => {
      if (signal.aborted) { reject(signal.reason); return; }
      const queued: QueuedRequest = {
        run, signal, resolve, reject,
        cancel: () => {
          const index = this.queue.indexOf(queued);
          if (index >= 0) this.queue.splice(index, 1);
          reject(signal.reason);
        }
      };
      signal.addEventListener('abort', queued.cancel, { once: true });
      this.queue.push(queued);
      this.drain();
    });
  }

  private drain() {
    while (this.active < 4 && this.queue.length) {
      const queued = this.queue.shift()!;
      queued.signal.removeEventListener('abort', queued.cancel);
      if (queued.signal.aborted) { queued.reject(queued.signal.reason); continue; }
      this.active++;
      void Promise.resolve().then(queued.run).then(queued.resolve, queued.reject).finally(() => {
        this.active--;
        this.drain();
      });
    }
  }

  private async loadDisk() {
    if (!this.storageDirectory) return;
    this.diskLoaded ??= (async () => {
      const file = join(this.storageDirectory!, 'remote-avatars.json');
      try {
        if ((await stat(file)).size > maxDiskBytes) return;
        const stored = JSON.parse(await readFile(file, 'utf8')) as { entries?: unknown };
        if (!Array.isArray(stored.entries)) return;
        for (const item of stored.entries) {
          if (!item || typeof item !== 'object') continue;
          const entry = item as { key?: unknown; value?: unknown; expiresAt?: unknown };
          if (typeof entry.key !== 'string' || typeof entry.expiresAt !== 'number' ||
              !(entry.value === null || typeof entry.value === 'string') || entry.expiresAt <= this.now()) continue;
          if (entry.value !== null && (!/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+=*$/.test(entry.value) ||
              Buffer.from(entry.value.slice(entry.value.indexOf(',') + 1), 'base64').length > this.maxBytes)) continue;
          this.cache.set(entry.key, { value: entry.value, expiresAt: entry.expiresAt });
        }
        this.trimCache();
        if (this.cache.size < stored.entries.length) await this.persistDisk();
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
        if (!(error instanceof SyntaxError) && code !== 'ENOENT') {
          this.diskUnavailable = true;
          console.warn('Remote avatar disk cache could not be read', error);
        }
      }
    })();
    await this.diskLoaded;
  }

  private async writeCache(key: string, value: string | null, expiresAt: number) {
    this.cache.delete(key);
    this.cache.set(key, { value, expiresAt });
    this.trimCache();
    await this.persistDisk();
  }

  private persistDisk() {
    if (!this.storageDirectory || this.diskUnavailable) return Promise.resolve();
    const entries = [...this.cache].map(([entryKey, entry]) => ({ key: entryKey, ...entry }));
    const contents = JSON.stringify({ entries });
    if (Buffer.byteLength(contents) > maxDiskBytes) return Promise.resolve();
    this.diskWrite = this.diskWrite.then(async () => {
      await mkdir(this.storageDirectory!, { recursive: true });
      const file = join(this.storageDirectory!, 'remote-avatars.json');
      const temporary = file + '.tmp';
      await writeFile(temporary, contents, { mode: 0o600 });
      await rename(temporary, file);
    }).catch(error => {
      this.diskUnavailable = true;
      console.warn('Remote avatar disk cache could not be written', error);
    });
    return this.diskWrite;
  }

  private trimCache() {
    const byteSize = (entry: [string, AvatarCacheEntry]) =>
      Buffer.byteLength(JSON.stringify({ key: entry[0], ...entry[1] }));
    let size = [...this.cache].reduce((total, entry) => total + byteSize(entry), 0);
    while (this.cache.size > this.maxEntries || size > this.maxCacheBytes) {
      const oldest = this.cache.entries().next().value as [string, AvatarCacheEntry] | undefined;
      if (!oldest) break;
      size -= byteSize(oldest);
      this.cache.delete(oldest[0]);
    }
  }
}

export async function resolveRemoteAvatars(rows: Identity[], resolver: RemoteAvatarResolver,
  signal: AbortSignal, enabled: boolean) {
  if (!enabled) return [];
  const grouped = new Map<string, Identity[]>();
  for (const row of rows) {
    if (!row.email || row.avatarUri) continue;
    const email = row.email.trim().toLowerCase();
    const group = grouped.get(email) ?? [];
    group.push(row);
    grouped.set(email, group);
  }
  const results = await Promise.all([...grouped].map(async ([email, identities]) => {
    const uri = await resolver.resolveAvatar(email, signal, enabled);
    if (!uri) return [];
    return identities.flatMap(row => {
      if (row.avatarUri) return [];
      row.avatarUri = uri;
      return 'hash' in row && typeof row.hash === 'string' ? [{ hash: row.hash, avatarUri: uri }] : [];
    });
  }));
  return results.flat();
}

export async function resolveAvatarSettings(rows: Identity[], resolver: RemoteAvatarResolver,
  signal: AbortSignal, options: { localEnabled: boolean; remoteEnabled: boolean }) {
  if (!options.localEnabled && !options.remoteEnabled) {
    for (const row of rows) {
      row.avatarUri = undefined;
      row.avatarName = undefined;
    }
    return [];
  }
  const updates = await resolveRemoteAvatars(rows, resolver, signal, options.remoteEnabled);
  if (!options.localEnabled) {
    for (const row of rows) {
      row.avatarName = undefined;
      if (!row.avatarUri) continue;
    }
  }
  return updates;
}

export async function resolveAvatars(root:string, rows:Identity[], signal:AbortSignal,
  files?: { directories: string[]; mapping: Record<string,string>; uri: (path:string) => string }) {
  const resolvedFiles = new Map<string,string | undefined>();
  const identities = new Map<string,Identity[]>();
  for (const row of rows) {
    if (!row.email || /[<>\r\n\0]/.test(row.email + row.author) || row.email.length + row.author.length > 1024) continue;
    const contact = row.author + ' <' + row.email + '>';
    const group = identities.get(contact) ?? [];
    group.push(row);
    identities.set(contact,group);
  }
  if (!identities.size) return;
  try {
    const config = await gitText(root,['config','--local','--null','--get-regexp','^user[.](name|email)$'],{signal,maxBytes:65536}).catch(() => '');
    const local = (key:string) => config.split('\0').find(line => line.startsWith(key+'\n'))?.slice(key.length+1);
    const email = local('user.email'), name = local('user.name');
    const contacts = [...identities.keys()];
    for (let i=0; i<contacts.length; i+=256) {
      const batch = contacts.slice(i,i+256);
      const output = await gitText(root,['check-mailmap','--stdin'],{signal,input:batch.join('\n')+'\n',maxBytes:1<<20});
      const mapped = output.trimEnd().split('\n');
      if (mapped.length !== batch.length) continue;
      for (const [index, contact] of batch.entries()) {
        const address = /<([^<>]+)>$/.exec(mapped[index])?.[1].toLowerCase();
        const file = files && address && Object.prototype.hasOwnProperty.call(files.mapping, address) && files.mapping[address];
        if (files && typeof file === 'string' && !resolvedFiles.has(file) && resolvedFiles.size < 128 &&
            /^[a-z0-9_-]+[.](png|jpe?g|webp)$/i.test(file)) {
          resolvedFiles.set(file, undefined);
          for (const directory of files.directories) {
            signal.throwIfAborted();
            const path = join(directory, file);
            const stat = await lstat(path).catch(() => undefined);
            if (stat?.isFile() && stat.size <= 262144) {
              resolvedFiles.set(file, files.uri(path));
              break;
            }
          }
        }
        const canonical = mapped[index].replace(/\s*<[^>]*>$/, '').trim();
        for (const row of identities.get(contact)!) {
          const resolved = mapped[index] !== contact ? canonical : row.email === email ? name : undefined;
          const uri = file && resolvedFiles.get(file);
          if (uri) row.avatarUri = uri;
          if (resolved) row.avatarName = resolved.slice(0,256);
        }
      }
    }
  } catch { signal.throwIfAborted(); } // Missing mailmap support leaves the original author initials.
}
