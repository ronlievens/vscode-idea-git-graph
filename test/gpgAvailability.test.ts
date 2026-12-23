import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changeExternalKey, externalKeys, gpgAvailable, GpgMissingError, lookupPublicKey, readKeyring, windowsGpgPaths, withKeyHome } from '../src/keyImport';
import { importKeyWorkflow, manageExternalKeys } from '../src/keyWorkflows';
import { KeyScan, signedTag } from '../src/keyScan';
import scans = require('../src/keyScan');
import { createPgpKeysPanel } from '../src/pgpKeysPanel';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'igg-availability-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const program = join(dir, 'test-gpg');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir });
  git('init', '-q');
  git('config', 'gpg.openpgp.program', program);
  git('config', 'gpg.format', 'ssh');
  const stub = (script: string) => writeFile(program, '#!/bin/sh\n' + script + '\n', { mode: 0o755 });
  return { dir, stub };
}

test('ENOENT gives an empty background list and blocks imports before any network request', async t => {
  const { dir } = await fixture(t);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network request'); });
  assert.equal(await gpgAvailable(dir), false);
  assert.deepEqual(await readKeyring(dir), { available: false, keys: [], local: [], localIds: new Set() });
  assert.deepEqual(await externalKeys(dir), []);
  const messages: string[] = [];
  const api = { window: { showInformationMessage: (text: string) => messages.push(text) } } as any;
  await manageExternalKeys(api, dir, async () => {});
  assert.match(messages[0], /GPG is not installed/);
  await assert.rejects(importKeyWorkflow(api, dir, 'DEADBEEF', undefined, async () => {}), GpgMissingError);
  assert.equal(fetch.mock.callCount(), 0);
});

function panelFixture(dir: string) {
  let dispose!: () => void;
  const messages: any[] = [];
  let receive!: (message: object) => Promise<void>;
  const webview = {
    asWebviewUri: (value: string) => value, cspSource: 'test',
    onDidReceiveMessage: (handler: typeof receive) => { receive = handler; return { dispose() { } }; },
    postMessage: (message: object) => messages.push(message)
  };
  const api = {
    workspace: { isTrusted: true }, Uri: { joinPath: join }, ViewColumn: { Active: 1 },
    window: { createWebviewPanel: () => ({ webview, onDidDispose(handler: () => void) { dispose = handler; } }) }
  };
  const tab = createPgpKeysPanel(api as any, { extensionUri: dir } as any, dir, async () => {});
  return { tab, receive, dispose, messages };
}

test('repository scans are manual, cancellable, restartable and stopped on disposal', async t => {
  const { dir, stub } = await fixture(t);
  await stub('exit 0');
  const { tab, receive, dispose, messages } = panelFixture(dir);
  const signals: AbortSignal[] = [];
  t.mock.method(scans, 'scanRepository', async (_repo: string, signal: AbortSignal, progress: (scan: KeyScan) => void) => {
    signals.push(signal);
    const partial = new KeyScan();
    partial.tag('v1', 'DEADBEEF');
    progress(partial);
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    // A delayed completion from a stopped scan must not overwrite newer results.
    return partial;
  });
  await receive({ type: 'ready' });
  await tab.refresh();
  assert.deepEqual(messages.map(m => m.type), ['start', 'external', 'start', 'external']);
  assert.equal(signals.length, 0);
  const first = receive({ type: 'scan' });
  assert.equal(messages.at(-2).type, 'scanStarted');
  assert.equal(messages.at(-1).keys[0].keyId, 'DEADBEEF');
  await receive({ type: 'stopScan' });
  assert.ok(signals[0].aborted);
  assert.equal(messages.at(-1).type, 'scanCancelled');
  const second = receive({ type: 'scan' });
  await first;
  assert.equal(signals.length, 2);
  assert.equal(signals[1].aborted, false);
  assert.equal(messages.at(-1).done, false);
  const count = messages.length;
  dispose();
  await second;
  assert.ok(signals[1].aborted);
  assert.equal(messages.length, count);
});

test('a panel that loses GPG disables scanning and keyring changes', async t => {
  const { dir } = await fixture(t);
  const { messages, receive } = panelFixture(dir);
  await receive({ type: 'ready' });
  await receive({ type: 'scan' });
  await receive({ type: 'import', id: 'DEADBEEF' });
  await receive({ type: 'trust', id: 'A'.repeat(40) });
  assert.deepEqual(messages.map(message => message.type), ['start', 'unavailable']);
  assert.match(messages[1].message, /PGP key management is disabled/);
  assert.ok(!messages.some(message => message.type === 'busy'));
});

const shell = { skip: process.platform === 'win32' };
test('GPG version is probed once per executable across concurrent callers', shell, async t => {
  const { dir, stub } = await fixture(t);
  await stub('echo "$*" >> probes');
  assert.deepEqual(await Promise.all([gpgAvailable(dir), gpgAvailable(dir)]), [true, true]);
  assert.equal(await gpgAvailable(dir), true);
  assert.equal((await readFile(join(dir, 'probes'), 'utf8')).trim(), '--batch --no-tty --version');
});

test('empty output and absent pubring.kbx are empty keyrings, distinct from command not found', shell, async t => {
  const { dir, stub } = await fixture(t);
  for (const script of ['exit 0', 'echo "gpg: pubring.kbx: No such file or directory" >&2; exit 2']) {
    await stub(script);
    assert.deepEqual(await readKeyring(dir), { available: true, keys: [], local: [], localIds: new Set() });
  }
  await stub('exit 127');
  assert.deepEqual(await readKeyring(dir), { available: false, keys: [], local: [], localIds: new Set() });
});

test('an empty secret list allows external keys but failed checks never authorize modifications', shell, async t => {
  const { dir, stub } = await fixture(t);
  const fingerprint = 'A'.repeat(40);
  const script = (secret: string) => `case "$*" in
    *--list-secret-keys*) ${secret} ;;
    *--list-keys*) echo 'pub:-:4096:1:AAAAAAAAAAAAAAAA:'; echo 'fpr:::::::::${fingerprint}:' ;;
    *) exit 0 ;;
  esac`;
  await stub(script('exit 0'));
  assert.equal((await externalKeys(dir))[0].fingerprint, fingerprint);
  await stub(script('echo "pubring.kbx: Permission denied" >&2; exit 2'));
  await assert.rejects(externalKeys(dir), /Permission denied/);
  await assert.rejects(changeExternalKey(dir, fingerprint, 'delete'), /Permission denied/);
  await stub(script('echo "pubring.kbx: No such file" >&2; exit 2'));
  assert.deepEqual(await externalKeys(dir), []);
  await assert.rejects(changeExternalKey(dir, fingerprint, 'trust'), /Cannot verify/);
});

test('SSH signatures cannot become OpenPGP lookup requests', async t => {
  const ssh = 'SHA256:AbC+/123456789';
  const scan = new KeyScan();
  scan.commit(`${'a'.repeat(40)}\tE\t${ssh}\tAlice`);
  scan.tag('v1', ssh);
  assert.equal(signedTag('tag\tv1\t-----BEGIN SSH SIGNATURE-----'), undefined);
  assert.equal(scan.keys.size, 0);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw new Error('unexpected network request'); });
  await assert.rejects(lookupPublicKey(ssh, async () => undefined), /Invalid key ID/);
  assert.equal(fetch.mock.callCount(), 0);
});

test('Windows GPG resolution tries PATH, the selected Git installation and standard locations', () => {
  const paths = windowsGpgPaths('D:\\Tools\\Git\\cmd\\git.exe', 'E:\\Git\\mingw64\\libexec\\git-core', { PATH: 'C:\\GnuPG\\bin' });
  assert.deepEqual(paths.slice(0, 4), [
    'C:\\GnuPG\\bin\\gpg.exe',
    'D:\\Tools\\Git\\usr\\bin\\gpg.exe',
    'E:\\Git\\usr\\bin\\gpg.exe',
    'C:\\Program Files\\Git\\usr\\bin\\gpg.exe'
  ]);
});


test('inspection homes are private and removed even when inspection throws', async t => {
  const { dir, stub } = await fixture(t);
  await stub('exit 0');
  let home = '';
  await assert.rejects(withKeyHome(dir, async (_, directory) => {
    home = directory;
    if (process.platform !== 'win32') assert.equal((await stat(home)).mode & 0o777, 0o700);
    throw new Error('inspection failed');
  }), /inspection failed/);
  assert.ok(home);
  await assert.rejects(stat(home), { code: 'ENOENT' });
});
