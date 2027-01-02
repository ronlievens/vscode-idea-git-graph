import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve, win32 } from 'node:path';

export const isKeyId = (value: unknown): value is string => typeof value === 'string' && /^[0-9A-Fa-f]{8,40}$/.test(value);
export const isEmail = (value: unknown): value is string => typeof value === 'string' && /^[^\s<>@-][^\s<>@]*@[^\s<>@]+\.[^\s<>@]+$/.test(value);

export const gpgMissingMessage = 'GPG is not installed on this system; PGP key management is disabled.';
export class GpgMissingError extends Error {
  constructor() { super(gpgMissingMessage); }
}

interface Result { code: number | null; stdout: string; stderr: string; }

function run(command: string, args: string[], cwd: string, input?: string, signal?: AbortSignal): Promise<Result> {
  return new Promise((done, reject) => {
    // The timeout keeps an unresponsive keyserver from blocking the next attempt.
    signal?.throwIfAborted();
    const child = spawn(command, args, { cwd, shell: false, windowsHide: true, signal, timeout: 30_000, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-65536); });
    child.on('error', reject);
    child.stdin.on('error', () => {});
    child.stdin.end(input);
    child.on('close', code => done({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr }));
  });
}

export async function windowsExecutable(paths: (string | undefined)[], fallback: string, probe = access) {
  for (const path of paths) {
    if (!path || !win32.isAbsolute(path)) continue;
    try { await probe(path); return path; } catch { /* Try the next installation. */ }
  }
  return fallback;
}

export async function gitExecutable() {
  if (process.platform === 'win32') {
    try {
      const api = require('vscode') as typeof import('vscode');
      const configured = api.workspace.getConfiguration('git').get<string | string[]>('path');
      const paths = Array.isArray(configured) ? configured : [configured];
      return windowsExecutable(paths, 'git');
    } catch { /* Running outside VS Code. */ }
  }
  return 'git';
}

export function windowsGpgPaths(git: string, execPath: string, env: NodeJS.ProcessEnv): string[] {
  const paths = (env.PATH || '').split(';').map(path => path.replace(/^"|"$/g, ''))
    .filter(path => win32.isAbsolute(path)).map(path => win32.join(path, 'gpg.exe'));
  const roots = [];
  if (win32.isAbsolute(git)) roots.push(win32.dirname(win32.dirname(git)));
  if (win32.isAbsolute(execPath)) roots.push(win32.resolve(execPath, '../../..'));
  for (const base of [env.ProgramFiles || 'C:\\Program Files', env['ProgramFiles(x86)'], env.ProgramW6432]) {
    if (base) roots.push(win32.join(base, 'Git'));
  }
  if (env.LOCALAPPDATA) roots.push(win32.join(env.LOCALAPPDATA, 'Programs', 'Git'));
  return [...paths, ...roots.map(root => win32.join(root, 'usr', 'bin', 'gpg.exe'))];
}

/** The gpg that Git verifies with, so the key lands in the keyring Git reads. */
async function gpgProgram(repository: string, signal?: AbortSignal): Promise<string> {
  const git = await gitExecutable();
  for (const setting of ['gpg.openpgp.program', 'gpg.program']) {
    const configured = await run(git, ['config', '--type=path', '--get', setting], repository, undefined, signal);
    if (configured.code === 0 && configured.stdout.trim()) {
      const program = configured.stdout.trim();
      if (process.platform !== 'win32' || !/^gpg(?:\.exe)?$/i.test(program)) return program;
      break;
    }
  }
  if (process.platform === 'win32') {
    const execPath = (await run(git, ['--exec-path'], repository, undefined, signal)).stdout.trim();
    return windowsExecutable(windowsGpgPaths(git, execPath, process.env), 'gpg');
  }
  return 'gpg';
}

export interface KeyInfo {
  fingerprint: string;
  userIds: string[];
  created: string;
  expires: string;
  type: string;
  valid: boolean;
  ownerTrusted: boolean;
  revoked: boolean;
  expired: boolean;
}
const algorithms: Record<string, string> = { 1: 'RSA', 2: 'RSA', 3: 'RSA', 16: 'ElGamal', 17: 'DSA', 18: 'ECDH', 19: 'ECDSA', 22: 'EdDSA' };
const day = (seconds: string) => /^\d+$/.test(seconds) ? new Date(Number(seconds) * 1000).toISOString().slice(0, 10) : '';
// User IDs are chosen by whoever made the key: no line breaks or direction overrides that could fake dialog lines.
const userId = (value: string) => value
  .replace(/\\x([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
  .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ');

/** A key in the local keyring, with every fingerprint (primary and subkeys) it can sign with. */
export interface LocalKey extends KeyInfo {
  fingerprints: string[];
  own: boolean;
}

function parseRecords(output: string) {
  const keys: (KeyInfo & { fingerprints: string[] })[] = [];
  let primary = false;
  for (const line of output.split(/\r?\n/)) {
    const field = line.split(':');
    const key = keys[keys.length - 1];
    if (field[0] === 'pub') {
      primary = true;
      const type = field[16] && !/^(RSA|DSA|ElGamal)$/.test(algorithms[field[3]] ?? '') ? field[16] : `${algorithms[field[3]] ?? `algorithm ${field[3]}`} ${field[2]}`;
      keys.push({
        fingerprint: '', fingerprints: [], userIds: [], created: day(field[5]), expires: day(field[6]), type,
        valid: field[1] === 'f' || field[1] === 'u',
        ownerTrusted: field[8] === 'f' || field[8] === 'u',
        revoked: field[1] === 'r', expired: field[1] === 'e'
      });
    } else if (!key) continue;
    else if (field[0] === 'sub') primary = false;
    else if (field[0] === 'fpr') {
      if (!isKeyId(field[9])) throw new Error('Invalid public key fingerprint');
      if (primary && !key.fingerprint) key.fingerprint = field[9];
      key.fingerprints.push(field[9]);
    } else if (field[0] === 'uid' && field[1] !== 'r') key.userIds.push(userId(field[9]));
  }
  return keys;
}

const owns = (fingerprints: string[], keyId: string) => {
  const wanted = keyId.toUpperCase();
  return fingerprints.some(print => print.toUpperCase().endsWith(wanted));
};

/** Parses `gpg --with-colons --fingerprint --list-keys`; returns the primary keys that own keyId. */
export function parseKeys(output: string, keyId = ''): KeyInfo[] {
  return parseRecords(output).filter(key => owns(key.fingerprints, keyId)).map(({ fingerprints, ...info }) => info);
}

/** All local keys that may have made a signature with keyId; more than one means a short ID collision. */
export function matchKeys(keys: LocalKey[], keyId: string): LocalKey[] {
  return keys.filter(key => owns(key.fingerprints, keyId));
}

const batch = ['--batch', '--no-tty'];

async function gpg(program: string, args: string[], cwd: string, input?: string, signal?: AbortSignal): Promise<Result> {
  try {
    const result = await run(program, [...batch, ...args], cwd, input, signal);
    // Launchers may report a missing executable via their exit status.
    if (result.code === 127 || result.code === 9009) throw new GpgMissingError();
    return result;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new GpgMissingError();
    throw error;
  }
}

// Share the version probe across explicit key management requests.
// A repository may override the system executable with its own relative path.
const probes = new Map<string, Promise<void>>();
function checkProgram(program: string, repository: string): Promise<void> {
  const key = basename(program) === program || isAbsolute(program) ? program : resolve(repository, program);
  let probe = probes.get(key);
  if (!probe) {
    probe = gpg(program, ['--version'], repository).then(result => {
      if (result.code !== 0) throw new GpgMissingError();
    });
    probes.set(key, probe);
    void probe.catch(() => probes.delete(key));
  }
  return probe;
}

export async function gpgAvailable(repository: string): Promise<boolean> {
  try {
    await checkProgram(await gpgProgram(repository), repository);
    return true;
  } catch { return false; }
}

async function findKey(program: string, cwd: string, keyId: string, home: string[] = []): Promise<KeyInfo | undefined> {
  if (!isKeyId(keyId)) throw new Error('Invalid key ID');
  const listed = await gpg(program, [...home, '--with-colons', '--fingerprint', '--fingerprint', '--list-keys', '--', keyId], cwd);
  const keys = parseKeys(listed.stdout, keyId);
  if (keys.length > 1) throw new Error(`Several keys match ${keyId}; use gpg directly and compare fingerprints.`);
  return keys[0];
}

export function normalizeKeyId(value: string): string {
  if (!isKeyId(value)) throw new Error('Invalid key ID');
  return value.toUpperCase();
}

export async function cleanupKeyHome(program: string, directory: string, execute = run, remove = rm): Promise<void> {
  const paths = process.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(program) ? win32 : undefined;
  const gpgconf = paths ? paths.join(paths.dirname(program), 'gpgconf.exe') : join(dirname(program), 'gpgconf');
  try {
    await execute(gpgconf, ['--homedir', directory, '--kill', 'all'], directory);
  } catch {
    // Missing gpgconf must not prevent deletion of the inspection keyring.
  } finally {
    await remove(directory, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function withKeyHome<T>(repository: string, task: (program: string, directory: string) => Promise<T>): Promise<T> {
  const configured = await gpgProgram(repository);
  // Inspection commands run inside the temporary home, not the repository.
  const program = basename(configured) === configured ? configured : resolve(repository, configured);
  // Fail before contacting any keyserver if the key cannot be inspected.
  await checkProgram(program, repository);
  const directory = await mkdtemp(resolve(tmpdir(), 'igg-gpg-'));
  try {
    await chmod(directory, 0o700);
    return await task(program, directory);
  } finally {
    await cleanupKeyHome(program, directory);
  }
}

async function download(url: string): Promise<string> {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000), redirect: 'error' });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error(`HTTP ${response.status}`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  const reader = response.body.getReader();
  while (true) {
    const { done, value: chunk } = await reader.read();
    if (done) break;
    size += chunk.length;
    if (size > 8 * 1024 * 1024) {
      await reader.cancel();
      throw new Error('Public key response too large');
    }
    chunks.push(Buffer.from(chunk));
  }
  return publicKeyArmor(Buffer.concat(chunks));
}

function publicKeyArmor(data: Uint8Array): string {
  const armor = Buffer.from(data).toString('utf8').trim();
  if (!/^-----BEGIN PGP PUBLIC KEY BLOCK-----\r?\n[\s\S]+\n-----END PGP PUBLIC KEY BLOCK-----$/.test(armor)) {
    throw new Error('No armored public key');
  }
  return armor;
}

export class KeyLookupError extends Error {}

export async function lookupPublicKey(value: string, inspect: (armor: string, id: string) => Promise<KeyInfo | undefined>, wkd?: (id: string) => Promise<KeyInfo | undefined>): Promise<KeyInfo> {
  const id = normalizeKeyId(value);
  const urls = [];
  if (id.length === 40 || id.length === 16) {
    urls.push(`https://keys.openpgp.org/vks/v1/by-${id.length === 40 ? 'fingerprint' : 'keyid'}/${id}`);
  }
  for (const host of ['keyserver.ubuntu.com', 'pgp.mit.edu']) {
    urls.push(`https://${host}/pks/lookup?op=get&options=mr&search=0x${id}`);
  }
  const failures: string[] = [];
  for (const url of urls) {
    try {
      const info = await inspect(await download(url), id);
      if (info?.userIds.length) return info;
      failures.push(`${new URL(url).hostname}: no matching key with user IDs`);
    } catch (error) {
      if (error instanceof GpgMissingError) throw error;
      failures.push(`${new URL(url).hostname}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (wkd) {
    const info = await wkd(id);
    if (info?.userIds.length) return info;
    failures.push('WKD: no matching key with user IDs');
  }
  throw new KeyLookupError(failures.join(' | '));
}

// Relative paths also work with Git for Windows' bundled GPG.
async function inspectPublicKey(program: string, directory: string, armor: string, id: string) {
  await writeFile(join(directory, 'candidate.asc'), armor + '\n', { mode: 0o600 });
  const result = await gpg(program, ['--homedir', '.', '--import', '--', 'candidate.asc'], directory);
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'GPG import failed');
  return findKey(program, directory, id, ['--homedir', '.']);
}

export async function fetchPublicKey(program: string, directory: string, keyId: string, email?: string): Promise<KeyInfo> {
  const home = ['--homedir', '.'];
  const info = await lookupPublicKey(keyId, (armor, id) => inspectPublicKey(program, directory, armor, id),
    isEmail(email) ? async id => {
      await gpg(program, [...home, '--auto-key-locate', 'clear,wkd', '--locate-keys', '--', email], directory);
      return findKey(program, directory, id, home);
    } : undefined);
  return preparePublicKey(program, directory, info);
}

export async function loadPublicKey(program: string, directory: string, keyId: string, data: Uint8Array): Promise<KeyInfo> {
  const info = await inspectPublicKey(program, directory, publicKeyArmor(data), normalizeKeyId(keyId));
  if (!info?.userIds.length) throw new Error(`The file must contain public key ${keyId} with a user ID.`);
  return preparePublicKey(program, directory, info);
}

async function preparePublicKey(program: string, directory: string, info: KeyInfo): Promise<KeyInfo> {
  const candidate = join(directory, 'candidate.asc');
  const home = ['--homedir', '.'];
  // A response may contain extra keys. Only carry the previewed public key across.
  const exported = await gpg(program, [...home, '--armor', '--export', '--', info.fingerprint], directory);
  if (exported.code !== 0 || !exported.stdout) throw new Error(exported.stderr.trim() || 'GPG export failed');
  await writeFile(candidate, exported.stdout);
  return info;
}

export async function importFetchedKey(program: string, repository: string, directory: string, key: KeyInfo): Promise<void> {
  if (!isKeyId(key.fingerprint)) throw new Error('Invalid key ID');
  const result = await gpg(program, ['--import', '--', join(directory, 'candidate.asc')], repository);
  if (result.code !== 0 || !await findKey(program, repository, key.fingerprint)) throw new Error(result.stderr.trim() || 'GPG import failed');
}

/** The key as it is in the real keyring. */
export async function externalKey(repository: string, keyId: string): Promise<KeyInfo> {
  if (!isKeyId(keyId)) throw new Error('Invalid key ID');
  const program = await gpgProgram(repository);
  const key = await findKey(program, repository, keyId);
  if (!key) throw new Error(`Key ${keyId} is not in the GnuPG keyring.`);
  await guard(program, repository, key.fingerprint);
  return key;
}

export function parseSecretKeys(output: string): Set<string> {
  const ids = new Set<string>();
  let primary = false;
  for (const line of output.split(/\r?\n/)) {
    const fields = line.split(':');
    if (fields[0] === 'sec') {
      if (!isKeyId(fields[4])) throw new Error('Invalid secret key record');
      ids.add(fields[4].toUpperCase());
      primary = true;
    } else if (fields[0] === 'ssb') primary = false;
    else if (primary && fields[0] === 'fpr') {
      if (!isKeyId(fields[9])) throw new Error('Invalid secret key fingerprint');
      ids.add(fields[9].toUpperCase());
      primary = false;
    }
  }
  return ids;
}

async function listKeys(program: string, repository: string, command: '--list-keys' | '--list-secret-keys', signal?: AbortSignal) {
  const result = await gpg(program, ['--with-colons', '--fingerprint', '--fingerprint', command], repository, undefined, signal);
  // Some versions return 2 before creating the first keybox. Other failures
  // (notably permission errors) must never be treated as proof of ownership.
  if (result.code === 2 && !result.stdout.trim() &&
      (!result.stderr.trim() || /pubring\.kbx.*(?:no such file|not found|does not exist)/i.test(result.stderr))) return undefined;
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'Cannot inspect GPG keyring');
  return result.stdout;
}

async function secretKeys(program: string, repository: string, signal?: AbortSignal) {
  const listing = await listKeys(program, repository, '--list-secret-keys', signal);
  return listing === undefined ? undefined : parseSecretKeys(listing);
}

export function isExternal(fingerprint: string, secrets: Set<string>): boolean {
  const full = fingerprint.toUpperCase();
  return /^[A-F0-9]{40}$/.test(full) && !secrets.has(full) && !secrets.has(full.slice(-16)) && !secrets.has(full.slice(-8));
}

export async function readKeyring(repository: string, signal?: AbortSignal): Promise<{ available: boolean; keys: KeyInfo[]; local: LocalKey[]; localIds: Set<string> }> {
  const localIds = new Set<string>();
  try {
    const program = await gpgProgram(repository, signal);
    const listing = await listKeys(program, repository, '--list-keys', signal) ?? '';
    // Include signing subkeys and our own keys for matching, never for management.
    for (const line of listing.split(/\r?\n/)) {
      const [type, , , , id] = line.split(':', 5);
      if ((type === 'pub' || type === 'sub') && isKeyId(id)) localIds.add(id.toUpperCase());
    }
    const records = parseRecords(listing);
    if (!records.length) return { available: true, localIds, keys: [], local: [] };
    const secrets = await secretKeys(program, repository, signal);
    // Without the secret list ownership is unknown, so nothing is labelled or managed.
    if (!secrets) return { available: true, localIds, keys: [], local: [] };
    const local = records.map(record => ({ ...record, own: !isExternal(record.fingerprint, secrets) }));
    const keys = local.filter(key => !key.own).map(({ fingerprints, own, ...info }) => info);
    return { available: true, localIds, keys, local };
  } catch (error) {
    if (error instanceof GpgMissingError) return { available: false, localIds, keys: [], local: [] };
    throw error;
  }
}

export async function externalKeys(repository: string) {
  return (await readKeyring(repository)).keys;
}

async function guard(program: string, repository: string, fingerprint: string) {
  const secrets = await secretKeys(program, repository);
  if (!secrets) throw new Error('Cannot verify local secret keys.');
  if (!isExternal(fingerprint, secrets)) {
    throw new Error('Cannot modify a local secret key or an unsupported fingerprint.');
  }
}

// Recheck ownership after any confirmation dialog, using the same executable as the mutation.
export async function changeExternalKey(repository: string, fingerprint: string, action: 'trust' | 'revoke' | 'delete') {
  if (!isKeyId(fingerprint) || fingerprint.length !== 40) throw new Error('Invalid fingerprint');
  const program = await gpgProgram(repository);
  await guard(program, repository, fingerprint);
  const result = action === 'delete'
    ? await gpg(program, ['--yes', '--delete-key', '--', fingerprint], repository)
    : action === 'trust'
      ? await gpg(program, ['--quick-lsign-key', '--', fingerprint], repository)
      : await gpg(program, ['--import-ownertrust'], repository, `${fingerprint}:2:\n`);
  if (result.code !== 0) throw new Error(result.stderr.trim() || 'GPG key update failed');
}
