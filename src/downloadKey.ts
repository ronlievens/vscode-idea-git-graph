import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveExecutable } from './executable';

export function isOpenPgpKey(key: string) {
  return /^(?:[a-f0-9]{16}|[a-f0-9]{40}|[a-f0-9]{64})$/i.test(key);
}

export async function downloadKey(key: string, signal: AbortSignal) {
  if (!isOpenPgpKey(key)) throw new Error('Invalid OpenPGP key ID');
  signal.throwIfAborted();
  const response = await fetch('https://keyserver.ubuntu.com/pks/lookup?op=get&search=0x' + key,
    { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]) });
  if (!response.ok || !response.body) throw new Error('Key download failed (HTTP ' + response.status + ')');
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body.getReader();
  while (true) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    signal.throwIfAborted();
    size += chunk.length;
    if (size > 1024 * 1024) {
      await reader.cancel();
      throw new Error('Public key exceeds 1 MiB');
    }
    chunks.push(Buffer.from(chunk));
  }
  const data = Buffer.concat(chunks);
  const gpg = async (...args: string[]) => {
    const result = promisify(execFile)(resolveExecutable('gpg'), ['--batch', ...args], { timeout: 15000, signal });
    result.child.stdin?.on('error', () => { /* execFile reports GPG failures */ }).end(data);
    return (await result).stdout;
  };
  const records = (await gpg('--with-colons', '--show-keys')).split('\n');
  if (records.filter(line => line.startsWith('pub:')).length !== 1 ||
      records.some(line => line.startsWith('sec:')) ||
      !records.some(line => line.startsWith('fpr:') && line.split(':')[9]?.endsWith(key.toUpperCase()))) {
    throw new Error('Downloaded public key does not match the signing key');
  }
  await gpg('--import-options', 'import-minimal', '--import');
}
