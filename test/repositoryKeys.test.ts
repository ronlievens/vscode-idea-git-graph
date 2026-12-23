import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createPgpKeysPanel } from '../src/pgpKeysPanel';
import { matchKeys, parseKeys, readKeyring } from '../src/keyImport';
import scans = require('../src/keyScan');
import { gpgFixture } from './gpgHome';

test('repository keys are enriched from the local public and secret keyrings', { skip: process.platform === 'win32' }, async t => {
  const dir = await gpgFixture(t, 'mine', 'theirs');
  execFileSync('git', ['init', '-q'], { cwd: dir });
  const gpg = (home: string, args: string[], input?: string | Buffer) =>
    execFileSync('gpg', ['--homedir', join(dir, home), '--batch', '--pinentry-mode', 'loopback', '--passphrase', '', ...args], { input, stdio: 'pipe' });
  gpg('mine', ['--quick-generate-key', 'Me <me@example.com>', 'ed25519', 'sign', '1y']);
  gpg('theirs', ['--quick-generate-key', 'Other <other@example.com>', 'ed25519', 'cert', '0']);
  const primary = parseKeys(gpg('theirs', ['--with-colons', '--list-keys']).toString())[0].fingerprint;
  gpg('theirs', ['--quick-add-key', primary, 'ed25519', 'sign', '0']);
  gpg('mine', ['--import'], gpg('theirs', ['--export']));

  const { local, keys } = await readKeyring(dir);
  const mine = local.find(key => key.own)!;
  const other = local.find(key => !key.own)!;
  assert.deepEqual(keys.map(key => key.fingerprint), [other.fingerprint]);
  const subkey = other.fingerprints.find(print => print !== other.fingerprint)!;
  const ids = [mine.fingerprint.slice(-16), subkey.slice(-16), 'DEADBEEFDEADBEEF'];
  assert.equal(matchKeys(local, subkey)[0], other);

  t.mock.method(scans, 'scanRepository', async () => {
    const scan = new scans.KeyScan();
    ids.forEach((id, index) => scan.tag(`v${index}`, id));
    return scan;
  });
  const messages: any[] = [];
  const copied: string[] = [];
  let receive!: (message: object) => Promise<void>;
  const webview = {
    asWebviewUri: (value: string) => value, cspSource: 'test',
    onDidReceiveMessage: (handler: typeof receive) => { receive = handler; return { dispose() {} }; },
    postMessage: (message: object) => messages.push(message)
  };
  const api = {
    workspace: { isTrusted: true }, Uri: { joinPath: join }, ViewColumn: { Active: 1 },
    env: { clipboard: { writeText: async (value: string) => { copied.push(value); } } },
    window: { createWebviewPanel: () => ({ webview, onDidDispose() {} }), setStatusBarMessage() {} }
  };
  createPgpKeysPanel(api as any, { extensionUri: dir } as any, dir, async () => {});
  await receive({ type: 'ready' });
  await receive({ type: 'scan' });

  const [own, imported, missing] = messages.at(-1).keys;
  assert.deepEqual([own.local.own, own.local.userIds[0], own.local.fingerprint, own.canImport],
    [true, 'Me <me@example.com>', mine.fingerprint, false]);
  assert.match(own.local.created, /^\d{4}-\d\d-\d\d$/);
  assert.match(own.local.expires, /^\d{4}-\d\d-\d\d$/);
  assert.deepEqual([imported.local.own, imported.local.userIds[0], imported.local.fingerprint, imported.canImport],
    [false, 'Other <other@example.com>', other.fingerprint, false]);
  assert.equal(imported.local.valid, false);
  assert.deepEqual([missing.local, missing.canImport], [undefined, true]);

  // Own keys can be copied, but never trusted, revoked, deleted or re-imported.
  const before = messages.length;
  for (const type of ['trust', 'revoke', 'delete']) await receive({ type, id: mine.fingerprint });
  await receive({ type: 'import', id: ids[0] });
  await receive({ type: 'import', id: subkey });
  assert.equal(messages.length, before);
  await receive({ type: 'copy', id: mine.fingerprint });
  await receive({ type: 'copy', id: other.fingerprint });
  await receive({ type: 'copyId', id: ids[2] });
  assert.deepEqual(copied, [mine.fingerprint, other.fingerprint, ids[2]]);
});
