import { spawn } from 'node:child_process';

export type TagSignatureStatus = 'valid' | 'untrusted' | 'missing-key' | 'bad' | 'unsigned';
export interface TagSignature {
  name: string;
  status: TagSignatureStatus;
  signer: string;
  key: string;
  /** Why a mathematically good signature is not trusted. */
  reason?: 'expired' | 'revoked';
  /** Tagger address, set when the public key is missing so it can be looked up. */
  email?: string;
}
type Verification = Omit<TagSignature, 'name'>;

/** Parses the stderr of `git verify-tag --raw` for a signed tag: GnuPG status lines or ssh-keygen text. */
export function parseVerification(output: string, code: number | null): Verification {
  const gpg = new Map<string, string[]>();
  for (const [, keyword, rest] of output.matchAll(/^\[GNUPG:\] (\S+) ?(.*?)\r?$/gm)) gpg.set(keyword, rest.split(' '));
  const signature = (keyword: string) => {
    const [key, ...signer] = gpg.get(keyword) ?? [];
    return { key: key ?? '', signer: signer.join(' ') };
  };
  if (gpg.has('BADSIG')) return { status: 'bad', ...signature('BADSIG') };
  if (gpg.has('REVKEYSIG')) return { status: 'untrusted', reason: 'revoked', ...signature('REVKEYSIG') };
  for (const keyword of ['EXPKEYSIG', 'EXPSIG']) {
    if (gpg.has(keyword)) return { status: 'untrusted', reason: 'expired', ...signature(keyword) };
  }
  if (gpg.has('GOODSIG')) {
    const trusted = gpg.has('VALIDSIG') && (gpg.has('TRUST_FULLY') || gpg.has('TRUST_ULTIMATE'));
    return { status: trusted ? 'valid' : 'untrusted', ...signature('GOODSIG') };
  }
  if (gpg.has('NO_PUBKEY') || gpg.has('ERRSIG')) {
    return { status: 'missing-key', signer: '', key: (gpg.get('NO_PUBKEY') ?? gpg.get('ERRSIG'))![0] };
  }

  const ssh = /^Good "git" signature (?:for (.+) )?with \S+ key (\S+?)\r?$/m.exec(output);
  if (ssh) {
    const [, signer = '', key] = ssh;
    if (signer && code === 0) return { status: 'valid', signer, key };
    const reason = /revoked/i.test(output) ? 'revoked' : /expired/i.test(output) ? 'expired' : undefined;
    return { status: 'untrusted', signer, key, ...(reason ? { reason } : {}) };
  }
  if (/^Signature verification failed/m.test(output)) return { status: 'bad', signer: '', key: '' };
  // Signed, but Git could not check it (no gpg, or no SSH allowedSignersFile).
  return { status: 'missing-key', signer: '', key: '' };
}

function git(repository: string, args: string[]): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: repository, shell: false, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, stdio: ['ignore', 'pipe', 'pipe'] });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.on('error', reject);
    child.on('close', code => resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') }));
  });
}

async function verifyTag(repository: string, ref: string): Promise<TagSignature> {
  const name = ref.replace(/^refs\/tags\//, '');
  const unsigned: TagSignature = { name, status: 'unsigned', signer: '', key: '' };
  const resolved = await git(repository, ['rev-parse', '--verify', '--end-of-options', ref]);
  if (resolved.code !== 0) throw new Error(resolved.stderr.trim());
  const object = resolved.stdout.trim();
  // Fails for lightweight tags, whose ref points straight at the commit.
  const tag = await git(repository, ['cat-file', 'tag', object]);
  if (tag.code !== 0 || !/^-----BEGIN (PGP SIGNATURE|PGP MESSAGE|SSH SIGNATURE|SIGNED MESSAGE)-----\r?$/m.test(tag.stdout)) return unsigned;
  const result = await git(repository, ['verify-tag', '--raw', object]);
  const verification = parseVerification(result.stderr, result.code);
  const email = verification.status === 'missing-key' ? /^tagger [^<\n]*<([^>\n]*)>/m.exec(tag.stdout)?.[1] : undefined;
  return { name, ...verification, ...(email ? { email } : {}) };
}

/** Verifies full tag ref names one at a time, so a heavily tagged commit does not start many gpg processes. */
export async function tagSignatures(repository: string, refs: string[]): Promise<TagSignature[]> {
  const results: TagSignature[] = [];
  for (const ref of refs) results.push(await verifyTag(repository, ref));
  return results;
}
