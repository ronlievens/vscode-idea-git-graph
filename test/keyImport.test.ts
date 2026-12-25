import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { cleanupKeyHome, readKeyring, lookupPublicKey, normalizeKeyId, isEmail, isKeyId, parseKeys, parseSecretKeys, isExternal, externalKeys, changeExternalKey } from '../src/keyImport';
import { deletePublicKey, importKeyWorkflow, KeyMessage, trustKeyWorkflow } from '../src/keyWorkflows';
import { gpgFixture } from './gpgHome';
import { scanRepository } from '../src/keyScan';
import { tagSignatures } from '../src/tagSignatures';

test('accepts only hexadecimal key IDs and plain e-mail addresses', () => {
  for (const id of ['38DBBDC86092693E', 'abcdef12', 'A'.repeat(40)]) assert.ok(isKeyId(id), id);
  for (const id of ['', 'abc', '0xDEADBEEF', '--keyserver', '38DBBDC8;rm', '38DBBDC8\n', 'A'.repeat(41), 'SHA256:abc', 5]) assert.ok(!isKeyId(id), String(id));
  assert.ok(isEmail('greg@kernel.org'));
  for (const email of ['-o@x.org', 'a b@x.org', 'Greg <g@x.org>', 'g@localhost']) assert.ok(!isEmail(email), email);
});

test('reads key metadata, matches subkeys and keeps user IDs on one line', () => {
  const listing = [
    'pub:-:4096:1:38DBBDC86092693E:1316736000:::-:::scESC::::::23::0:',
    `fpr:::::::::${'A'.repeat(24)}38DBBDC86092693E:`,
    'uid:-::::1316736000::HASH::Greg\\x3a K\\x0aFingerprint\\x3a fake <g@x.org>::::::::::0:',
    'sub:-:4096:1:1111111111111111:1316736000::::::e::::::23:',
    `fpr:::::::::${'B'.repeat(24)}1111111111111111:`,
  ].join('\r\n');
  const [key] = parseKeys(listing, '1111111111111111');
  assert.equal(key.fingerprint, 'A'.repeat(24) + '38DBBDC86092693E');
  assert.deepEqual(key.userIds, ['Greg: K Fingerprint: fake <g@x.org>']);
  assert.equal(key.type, 'RSA 4096');
  assert.equal(key.created, '2011-09-23');
  assert.deepEqual(parseKeys(listing, 'DEADBEEF'), []);
});

const armor = '-----BEGIN PGP PUBLIC KEY BLOCK-----\nexample\n-----END PGP PUBLIC KEY BLOCK-----';
const sample = { fingerprint: 'A'.repeat(40), userIds: ['Signer <signer@example.com>'], created: '', expires: '', type: 'RSA', valid: false, ownerTrusted: false, revoked: false, expired: false };

test('404 falls through to Ubuntu and normalizes a lowercase key ID', async (t) => {
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(url);
    return urls.length === 1 ? new Response(null, { status: 404 }) : new Response(armor);
  });
  assert.equal(await lookupPublicKey('abcdef0123456789', async (body, id) => {
    assert.equal(body, armor);
    assert.equal(id, 'ABCDEF0123456789');
    return sample;
  }), sample);
  assert.deepEqual(urls, [
    'https://keys.openpgp.org/vks/v1/by-keyid/ABCDEF0123456789',
    'https://keyserver.ubuntu.com/pks/lookup?op=get&options=mr&search=0xABCDEF0123456789'
  ]);
  assert.throws(() => normalizeKeyId('0xabcdef0123456789'));
});

test('VKS fingerprint without user IDs falls back to Ubuntu before preview', async t => {
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(url);
    return new Response(armor);
  });
  const result = await lookupPublicKey(sample.fingerprint.toLowerCase(), async () =>
    urls.length === 1 ? { ...sample, userIds: [] } : sample);
  assert.equal(result, sample);
  assert.deepEqual(urls, [
    'https://keys.openpgp.org/vks/v1/by-fingerprint/' + sample.fingerprint,
    'https://keyserver.ubuntu.com/pks/lookup?op=get&options=mr&search=0x' + sample.fingerprint
  ]);
});

test('short IDs skip VKS and WKD runs last after network errors and invalid armor', async t => {
  const order: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    order.push(new URL(url).hostname);
    if (order.length === 1) throw new Error('offline');
    return new Response('<html>unavailable</html>');
  });
  const result = await lookupPublicKey('abcdef12', async () => assert.fail(), async id => {
    order.push('WKD ' + id);
    return sample;
  });
  assert.equal(result, sample);
  assert.deepEqual(order, ['keyserver.ubuntu.com', 'pgp.mit.edu', 'WKD ABCDEF12']);
});

// Only HTTPS is mocked. Inspection, import, verification and deletion use real GnuPG.
const skip = process.platform === 'win32' || spawnSync('gpg', ['--version']).status !== 0;
test('imports only after the preview is accepted and trusts only after two confirmations', { skip }, async t => {
  const dir = await gpgFixture(t, 'author', 'user');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  execFileSync('gpg', ['--batch', '--passphrase', '', '--quick-gen-key', 'Signer <signer@example.com>', 'default', 'default', 'never'], { stdio: 'ignore' });
  const published = execFileSync('gpg', ['--armor', '--export'], { encoding: 'utf8' });
  t.mock.method(globalThis, 'fetch', async () => new Response(published));
  git('init', '-q');
  git('config', '--global', 'user.name', 'Signer');
  git('config', '--global', 'user.email', 'signer@example.com');
  git('commit', '-q', '-S', '--allow-empty', '-m', 'first');
  git('tag', '-s', 'v1', '-m', 'v1');

  process.env.GNUPGHOME = join(dir, 'user');
  const temporaryHomes = async () => (await readdir(tmpdir())).filter(name => name.startsWith('igg-gpg-')).length;
  const before = await temporaryHomes();
  const verify = async () => (await tagSignatures(dir, ['refs/tags/v1']))[0];
  const keyId = (await verify()).key;
  const scan = async () => (await scanRepository(dir, new AbortController().signal)).keys;
  assert.deepEqual((await scan()).get(keyId), { keyId, commits: 1, samples: [git('rev-parse', 'HEAD')], tags: ['v1'] });

  // Real Git leaves %GK empty if the configured executable cannot start.
  git('config', 'gpg.openpgp.program', join(dir, 'absent-gpg'));
  assert.equal((await verify()).status, 'missing-key');
  assert.equal(git('log', '-1', '--format=%G?'), 'N');
  git('config', '--unset', 'gpg.openpgp.program');

  let answers: string[] = [];
  const asked: { message: string; detail: string }[] = [];
  const sent: KeyMessage[] = [];
  const reply = async (message: string, options?: { detail: string }, ...items: { title: string }[]) => {
    if (!options) return undefined;
    asked.push({ message, detail: options.detail });
    const answer = answers.shift();
    return items.find(item => item.title === answer);
  };
  const api = { ProgressLocation: { Notification: 15 }, window: { showInformationMessage: reply, showWarningMessage: reply, withProgress: (_: unknown, task: () => unknown) => task() } } as any;
  const send = async (message: KeyMessage) => { sent.push(message); };

  answers = ['Cancel'];
  await importKeyWorkflow(api, dir, keyId, 'signer@example.com', send);
  assert.match(asked.shift()!.detail, /keys.openpgp.org.*keyserver.ubuntu.com.*pgp.mit.edu.*openpgpkey.example.com/s);
  answers = ['Look Up', 'Cancel'];
  await importKeyWorkflow(api, dir, keyId, undefined, send);
  asked.shift();
  assert.equal(asked[0].message, 'Public key found');
  assert.match(asked[0].detail, /Import this public key into your local GPG keyring/);
  assert.match(asked[0].detail, /Signer: Signer <signer@example\.com>\nFingerprint: ([0-9A-F]{4} ){9}[0-9A-F]{4}\nCreated: \d{4}-/);
  assert.equal((await verify()).status, 'missing-key', 'the real keyring is untouched');
  assert.equal(sent.at(-1)!.state, 'idle');
  assert.equal(await temporaryHomes(), before);

  // A stripped key, a 404 and a timeout leave only the signer's file.
  const offline = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('openpgp')) return new Response(armor);
    if (url.includes('ubuntu')) return new Response(null, { status: 404 });
    throw new Error('timeout');
  });
  api.window.showOpenDialog = async () => [{ path: 'signer.asc' }];
  api.workspace = { fs: { readFile: async () => Buffer.from(published) } };
  answers = ['Look Up', 'Choose File…'];
  await assert.rejects(importKeyWorkflow(api, dir, '79BE3E4300411886', undefined, send), /file must contain public key 79BE3E4300411886/);
  assert.equal((await verify()).status, 'missing-key');
  answers = ['Look Up', 'Choose File…', 'Cancel'];
  await importKeyWorkflow(api, dir, keyId, undefined, send);
  assert.equal(asked.at(-1)!.message, 'Public key found');
  assert.equal((await verify()).status, 'missing-key');
  answers = ['Look Up', 'Choose File…', 'Import'];
  await importKeyWorkflow(api, dir, keyId, undefined, send);
  offline.mock.restore();
  assert.equal((await verify()).status, 'untrusted');
  assert.equal(sent.at(-1)!.state, 'done');
  assert.ok((await scan()).has(keyId));
  assert.ok((await readKeyring(dir)).localIds.has(keyId));
  assert.equal(await temporaryHomes(), before);

  for (const refusal of [['Cancel'], ['Continue', 'Cancel']]) {
    answers = [...refusal];
    await trustKeyWorkflow(api, dir, keyId, send);
    assert.equal((await verify()).status, 'untrusted');
  }
  execFileSync('gpg', ['--batch', '--passphrase', '', '--quick-gen-key', 'Local <local@example.com>', 'ed25519', 'cert', 'never'], { stdio: 'ignore' });
  answers = ['Continue', 'Trust Key'];
  await trustKeyWorkflow(api, dir, keyId, send);
  assert.equal(asked.at(-2)!.message, 'Trust this public key?');
  assert.match(asked.at(-1)!.detail, /Verify the fingerprint independently/);
  assert.match(asked.at(-1)!.message, /^Locally sign the public key of Signer <signer@example\.com>/);
  assert.equal((await verify()).status, 'valid');
  assert.deepEqual(sent.at(-1), { type: 'keyTrust', keyId, state: 'done' });

  const [key] = await externalKeys(dir);
  assert.equal(key.valid, true);
  assert.equal(key.ownerTrusted, false);
  await assert.rejects(deletePublicKey(api, dir, keyId, '--delete-key', send), /Invalid/);
  await assert.rejects(deletePublicKey(api, dir, keyId, 'A'.repeat(40), send), /mismatch/);
  answers = ['Cancel', 'Remove Key'];
  await deletePublicKey(api, dir, keyId, key.fingerprint, send);
  assert.equal((await verify()).status, 'valid');
  await deletePublicKey(api, dir, keyId, key.fingerprint, send);
  assert.equal((await verify()).status, 'missing-key');
  assert.ok((await scan()).has(keyId));
  assert.ok(!(await readKeyring(dir)).localIds.has(keyId));
  assert.deepEqual(sent.at(-1), { type: 'keyChanged', keyId, state: 'done' });

  process.env.GNUPGHOME = join(dir, 'author');
  assert.deepEqual(await externalKeys(dir), []);
  for (const action of ['trust', 'revoke', 'delete'] as const) {
    await assert.rejects(changeExternalKey(dir, key.fingerprint, action), /local secret key/);
  }
  assert.equal((await verify()).status, 'valid');
});

test('secret listings protect primary fingerprints and key IDs, skipping subkey fingerprints', () => {
  const full = 'A'.repeat(40);
  const secrets = parseSecretKeys([
    'sec:u:4096:1:AAAAAAAAAAAAAAAA:', 'fpr:::::::::' + full + ':',
    'ssb:u:4096:1:BBBBBBBBBBBBBBBB:', 'fpr:::::::::' + 'B'.repeat(40) + ':',
    'sec:u:4096:1:cccccccccccccccc:', 'fpr:::::::::' + 'c'.repeat(40) + ':'
  ].join('\r\n'));
  assert.deepEqual(secrets, new Set([full, full.slice(-16), 'C'.repeat(16), 'C'.repeat(40)]));
  assert.equal(isExternal(full.toLowerCase(), secrets), false);
  assert.equal(isExternal('D'.repeat(24) + full.slice(-16), secrets), false);
  assert.equal(isExternal('D'.repeat(40), secrets), true);
  assert.throws(() => parseSecretKeys('sec::::invalid:'), /Invalid/);
});

test('inspection cleanup kills only the temporary home before retrying removal even if gpgconf fails', async () => {
  for (const [program, directory, expected] of [
    [join(tmpdir(), 'bin', 'gpg'), join(tmpdir(), 'temp keyring'), join(tmpdir(), 'bin', process.platform === 'win32' ? 'gpgconf.exe' : 'gpgconf')],
    [String.raw`C:\Program Files\Git\usr\bin\gpg.exe`, String.raw`C:\Users\Test User\Temp\igg-gpg-test`, String.raw`C:\Program Files\Git\usr\bin\gpgconf.exe`]
  ]) {
    const calls: unknown[] = [];
    await cleanupKeyHome(program, directory, async (command, args, cwd) => {
      calls.push([command, args, cwd]);
      throw new Error('gpgconf unavailable');
    }, async (path, options) => { calls.push([path, options]); });
    assert.deepEqual(calls, [
      [expected, ['--homedir', directory, '--kill', 'all'], directory],
      [directory, { recursive: true, force: true, maxRetries: 3 }]
    ]);
  }
});
