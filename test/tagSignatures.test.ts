import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { parseVerification, tagSignatures } from '../src/tagSignatures';

const status = (...lines: string[]) => lines.map(line => `[GNUPG:] ${line}`).join('\n');

test('maps GnuPG status output to tag signature statuses', () => {
  const good = ['GOODSIG ABCD Test User <t@example.com>', 'VALIDSIG FFFFABCD'];
  assert.deepEqual(parseVerification(status(...good, 'TRUST_FULLY 0 pgp'), 0), { status: 'valid', key: 'ABCD', signer: 'Test User <t@example.com>' });
  for (const trust of ['TRUST_UNDEFINED 0 pgp', 'TRUST_NEVER 0 pgp', 'TRUST_MARGINAL 0 pgp']) {
    assert.equal(parseVerification(status(...good, trust), 0).status, 'untrusted');
  }
  assert.equal(parseVerification(status('EXPKEYSIG ABCD T', 'VALIDSIG F', 'TRUST_ULTIMATE'), 0).reason, 'expired');
  assert.equal(parseVerification(status('REVKEYSIG ABCD T', 'VALIDSIG F'), 1).reason, 'revoked');
  assert.deepEqual(parseVerification(status('ERRSIG ABCD 22 10 00 0 9', 'NO_PUBKEY ABCD'), 1), { status: 'missing-key', signer: '', key: 'ABCD' });
  assert.equal(parseVerification(status('BADSIG ABCD T'), 1).status, 'bad');
});

test('maps SSH verification output to tag signature statuses', () => {
  assert.deepEqual(parseVerification('Good "git" signature for t@example.com with ED25519 key SHA256:abc\n', 0), { status: 'valid', signer: 't@example.com', key: 'SHA256:abc' });
  assert.deepEqual(parseVerification('Good "git" signature with ED25519 key SHA256:abc\nNo principal matched.\n', 1), { status: 'untrusted', signer: '', key: 'SHA256:abc' });
  assert.equal(parseVerification('Could not verify signature.\nSignature verification failed: incorrect signature\n', 1).status, 'bad');
  assert.equal(parseVerification('error: gpg.ssh.allowedSignersFile needs to be configured\n', 1).status, 'missing-key');
});

test('verifies lightweight, annotated and GPG-signed tags', { skip: spawnSync('gpg', ['--version']).status !== 0 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-tags-'));
  const previous = process.env.GNUPGHOME;
  process.env.GNUPGHOME = join(dir, 'keys');
  t.after(async () => {
    spawnSync('gpgconf', ['--kill', 'all']);
    if (previous === undefined) delete process.env.GNUPGHOME;
    else process.env.GNUPGHOME = previous;
    await rm(dir, { recursive: true, force: true });
  });
  await mkdir(join(dir, 'keys'), { mode: 0o700 });
  execFileSync('gpg', ['--batch', '--passphrase', '', '--quick-gen-key', 'Tagger <t@example.com>', 'default', 'default', 'never'], { stdio: 'ignore' });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Tagger');
  git('config', 'user.email', 't@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('config', 'gpg.format', 'openpgp');
  git('config', 'gpg.program', 'gpg');
  git('commit', '-q', '--allow-empty', '-m', 'first');
  git('tag', '--no-sign', 'light');
  git('tag', '--no-sign', '-a', 'annotated', '-m', 'annotated');
  git('tag', '-s', 'signed', '-m', 'signed');
  const refs = ['refs/tags/light', 'refs/tags/annotated', 'refs/tags/signed'];
  const results = await tagSignatures(dir, refs);
  assert.deepEqual(results.map(tag => tag.status), ['unsigned', 'unsigned', 'valid']);
  assert.equal(results[2].signer, 'Tagger <t@example.com>');

  await mkdir(join(dir, 'empty'), { mode: 0o700 });
  process.env.GNUPGHOME = join(dir, 'empty');
  const [unknown] = await tagSignatures(dir, ['refs/tags/signed']);
  assert.equal(unknown.status, 'missing-key');
  assert.equal(unknown.key, results[2].key);
  spawnSync('gpgconf', ['--kill', 'all']);
  process.env.GNUPGHOME = join(dir, 'keys');
});
