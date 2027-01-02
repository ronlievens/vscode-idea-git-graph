import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitService } from '../src/gitService';
import { gpgFixture } from './gpgHome';

test('a missing signing key can be identified and the commit reverified after import', async t => {
  const cwd = await gpgFixture(t, 'signer', 'reader');
  if (!cwd) return;
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const identity = 'Test User <test@example.org>';
  execFileSync('gpg', ['--batch', '--passphrase', '', '--quick-gen-key', identity, 'ed25519', 'sign', '1d']);
  const publicKey = execFileSync('gpg', ['--export', identity]);
  git('init', '-q');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.org');
  git('commit', '--allow-empty', '-S', '-m', 'signed');
  const hash = git('rev-parse', 'HEAD');
  const service = new GitService(cwd);
  const verify = () => service.commitSignature(hash, new AbortController().signal);
  const good = await verify();
  assert.equal(good?.status, 'G');
  process.env.GNUPGHOME = join(cwd, 'reader');
  const missing = await verify();
  assert.equal(missing?.status, 'E');
  assert.match(missing!.key, /^[A-F0-9]{16,40}$/);
  assert.ok(good!.key.endsWith(missing!.key));
  execFileSync('gpg', ['--batch', '--import'], { input: publicKey });
  const imported = await verify();
  assert.equal(imported?.status, 'U');
  assert.equal(imported?.key, good?.key);
  assert.equal(imported?.signer, good?.signer);
  assert.notEqual(imported?.trust, good?.trust);
});

test('local signing configuration distinguishes OpenPGP, missing, invalid and configured SSH settings', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const cwd = await mkdtemp(join(tmpdir(), 'signing-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd });
  git('init', '-q');
  const service = new GitService(cwd);
  git('config', 'gpg.format', 'openpgp');
  assert.equal((await service.signingDiagnostics()).format, 'openpgp');
  git('config', 'gpg.format', 'ssh');
  git('config', 'user.signingkey', '');
  git('config', 'gpg.ssh.allowedSignersFile', '');
  assert.equal((await service.signingDiagnostics()).issues.length, 2);
  git('config', 'user.signingkey', './missing');
  git('config', 'gpg.ssh.allowedSignersFile', 'allowed');
  await writeFile(join(cwd, 'allowed'), 'malformed');
  assert.equal((await service.signingDiagnostics()).issues.length, 2);
  const { generateKeyPairSync } = await import('node:crypto');
  const publicBytes = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  const key = 'ssh-ed25519 ' + Buffer.concat([Buffer.from('AAAAC3NzaC1lZDI1NTE5AAAAIA==', 'base64'), publicBytes]).toString('base64');
  git('config', 'user.signingkey', 'key::' + key);
  assert.equal((await service.signingDiagnostics()).issues.length, 1);
  await writeFile(join(cwd, 'allowed'), 'test@example.org ' + key);
  assert.deepEqual((await service.signingDiagnostics()).issues, []);
});

test('SSH signature tooltip follows Git verification and local signer changes', async t => {
  const { mkdtemp, writeFile, readFile, rm } = await import('node:fs/promises');
  const cwd = await mkdtemp(join(tmpdir(), 'verify-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  try { execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', 'key'], { cwd }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return t.skip('ssh-keygen unavailable');
    throw error;
  }
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q');
  git('config', 'user.name', 'Signer');
  git('config', 'user.email', 'test@example.org');
  git('config', 'gpg.format', 'ssh');
  git('config', 'user.signingkey', join(cwd, 'key'));
  git('config', 'gpg.ssh.allowedSignersFile', join(cwd, 'allowed'));
  await writeFile(join(cwd, 'allowed'), 'test@example.org ' + await readFile(join(cwd, 'key.pub'), 'utf8'));
  git('commit', '--allow-empty', '-S', '-m', 'signed');
  const service = new GitService(cwd);
  const verify = () => service.commitSignature(git('rev-parse', 'HEAD'), new AbortController().signal);
  assert.deepEqual((await service.signingDiagnostics()).issues, []);
  assert.equal((await verify())?.status, 'G');
  await rm(join(cwd, 'allowed'));
  const missing = await verify();
  assert.ok(missing && 'diagnostic' in missing && String(missing.diagnostic).includes('allowedSignersFile'));
});

test('OpenPGP setup hints distinguish default key selection and invalid overrides', async () => {
  const { signingStatus } = await import('../src/commitOptions');
  assert.match(signingStatus('openpgp','missing','missing').issues.join(' '), /user.signingkey/);
  assert.match(signingStatus('openpgp','invalid','missing').issues.join(' '), /list-secret-keys/);
  assert.deepEqual(signingStatus('openpgp','configured','missing').issues, []);
});

test('avatar names use mailmap before local config and preserve raw commit identities', async t => {
  const { mkdtemp, writeFile, rm } = await import('node:fs/promises');
  const { resolveAvatars } = await import('../src/localAvatars');
  const cwd = await mkdtemp(join(tmpdir(),'avatar-'));
  t.after(() => rm(cwd,{recursive:true,force:true}));
  const git = (...args:string[]) => execFileSync('git',args,{cwd});
  git('init','-q');
  git('config','user.name','Local User');
  git('config','user.email','local@example.org');
  await writeFile(join(cwd,'.mailmap'),'Canonical Name <author@example.org>\n');
  const rows = ['author','local','other'].map(user => ({author:'Original',email:user+'@example.org',avatarName:''}));
  await resolveAvatars(cwd,rows,new AbortController().signal);
  assert.deepEqual(rows.map(row => row.avatarName),['Canonical Name','Local User','']);
  assert.ok(rows.every(row => row.author === 'Original'));
});
