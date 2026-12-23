import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Webview } from 'vscode';
import { webviewSecurity } from '../src/webviewSecurity';
import { parseGraphMessage } from '../src/graphMessages';
import { commitArguments, defaults } from '../src/commitOptions';

test('webviews limit scripts and inline styles to a fresh nonce', () => {
  const view = { cspSource: 'https://webview.example' } as Webview;
  const { meta, nonce } = webviewSecurity(view, { icons: true, inlineStyle: true });
  assert.match(nonce, /^[0-9a-f]{32}$/);
  assert.notEqual(nonce, webviewSecurity(view).nonce);
  assert.ok(meta.includes("default-src 'none';"));
  assert.ok(meta.includes(`script-src 'nonce-${nonce}';`));
  assert.ok(meta.includes(`style-src ${view.cspSource} 'nonce-${nonce}';`));
  assert.doesNotMatch(meta, /unsafe-inline|unsafe-eval/);
});

test('graph rejects malformed actions and filters before dispatch', () => {
  const hash = 'a'.repeat(40);
  for (const payload of [
    null, [], { type: 'select', hash: '--all' }, { type: 'select', hash, compare: 1 },
    { type: 'diff', hash, path: '../secret' }, { type: 'diff', hash, path: '/secret' },
    { type: 'filter', filters: { regex: 'false' } }, { type: 'filter', filters: { branch: '--help' } },
    { type: 'submodule', action: 'update', path: 'a/../b' },
    { type: 'action', action: 'deleteTag', target: '-l' },
    { type: 'action', action: 'stashPop', target: 'HEAD' },
    { type: 'action', action: 'reset', target: 'main' },
    { type: 'action', action: 'bisectRun', target: 'test' },
    { type: 'importPublicKey', keyId: '0xdeadbeef' },
    { type: 'deletePublicKey', keyId: 'deadbeef', fingerprint: 'deadbeef' }
  ]) assert.equal(parseGraphMessage(payload), undefined);
  const diff = { type: 'diff', hash, path: '--output' };
  assert.deepEqual(parseGraphMessage(diff), { ...diff, compare: undefined });
  assert.deepEqual(parseGraphMessage({ type: 'importPublicKey', keyId: 'deadbeef', email: 'spoof@example.com' }),
    { type: 'importPublicKey', keyId: 'deadbeef', fingerprint: undefined });
});

test('author input cannot append flags or header lines', () => {
  assert.deepEqual(commitArguments({ ...defaults, author: '--amend -S' }),
    ['commit', '--author=--amend -S', '-F', '-']);
  assert.throws(() => commitArguments({ ...defaults, author: 'Name\n--amend' }), /Invalid author/);
});
