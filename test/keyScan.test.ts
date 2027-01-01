import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KeyScan, signedTag } from '../src/keyScan';
import { isExternal, parseKeys, parseSecretKeys } from '../src/keyImport';

test('repository scan merges all signer IDs across commits and tags with bounded samples', () => {
  const scan = new KeyScan();
  const id = 'AABBCCDD11223344';
  const commits = ['a', 'b', 'c', 'd'].map(c => c.repeat(40));
  for (const hash of commits) scan.commit(`${hash}\tE\t${id.toLowerCase()}\t`);
  for (const status of ['G', 'U', 'B', 'X']) scan.commit(`${commits[0]}\t${status}\tDEADBEEF\tSigner`);
  for (const key of ['', 'SHA256:abc', '--import']) scan.commit(`${commits[0]}\tE\t${key}\t`);
  scan.tag('v7.3.11', id);
  scan.tag('v7.3.12', id);
  assert.equal(scan.keys.size, 2);
  assert.equal(scan.keys.get('DEADBEEF')?.commits, 4);
  assert.deepEqual(scan.keys.get(id), { keyId: id, commits: 4, samples: commits.slice(0, 3), tags: ['v7.3.11', 'v7.3.12'] });
});

test('tag scan only schedules annotated OpenPGP signatures', () => {
  assert.equal(signedTag('tag\trelease/v1\t-----BEGIN PGP SIGNATURE-----'), 'release/v1');
  for (const line of ['tag\tunsigned\t', 'tag\tssh\t-----BEGIN SSH SIGNATURE-----', 'commit\tlight\t-----BEGIN PGP SIGNATURE-----', 'armor']) {
    assert.equal(signedTag(line), undefined);
  }
});

test('external key listing excludes secret keys and reads GPG validity separately from ownertrust', () => {
  const secrets = parseSecretKeys('sec:u:4096:1:AAAAAAAAAAAAAAAA:\nfpr:::::::::' + 'A'.repeat(40) + ':');
  const listing = ['u', 'f', '-', 'e', 'r'].map((validity, index) => {
    const id = 'ABCDE'[index];
    return `pub:${validity}:4096:1:${id.repeat(16)}:1316736000:::u:\nfpr:::::::::${id.repeat(40)}:`;
  }).join('\n');
  const keys = parseKeys(listing).filter(key => isExternal(key.fingerprint, secrets));
  assert.deepEqual(keys.map(key => key.fingerprint[0]), ['B', 'C', 'D', 'E']);
  assert.deepEqual(keys.map(key => key.valid), [true, false, false, false]);
  assert.ok(keys[2].expired);
  assert.ok(keys[3].revoked);
});

test('only full and ultimate ownertrust enable revocation', () => {
  const listing = ['f', 'u', 'm', 'q', '-', ''].map(owner =>
    `pub:f:4096:1:AAAAAAAAAAAAAAAA:1316736000:::${owner}:\nfpr:::::::::${'A'.repeat(40)}:`).join('\n');
  assert.deepEqual(parseKeys(listing).map(key => key.ownerTrusted), [true, true, false, false, false, false]);
});
