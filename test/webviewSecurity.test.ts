import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Webview } from 'vscode';
import { webviewSecurity } from '../src/webviewSecurity';
import { parseGraphMessage } from '../src/graphMessages';
import { commitArguments, defaults } from '../src/commitOptions';

test('webviews limit scripts and inline styles to a fresh nonce', () => {
  const view = { cspSource: 'https://webview.example' } as Webview;
  const { meta, nonce } = webviewSecurity(view, { icons: true });
  assert.ok(meta.includes(`<style nonce="${nonce}">`));
  for (const token of ['.vscode-high-contrast-light', '.vscode-high-contrast)', '--vscode-editor-background',
    '--vscode-scrollbarSlider-background', '--vscode-diffEditor-insertedLineBackground']) assert.ok(meta.includes(token));
  assert.match(nonce, /^[0-9a-f]{32}$/);
  assert.notEqual(nonce, webviewSecurity(view).nonce);
  assert.ok(meta.includes("default-src 'none';"));
  assert.ok(meta.includes(`script-src 'nonce-${nonce}';`));
  assert.ok(meta.includes(`style-src ${view.cspSource} 'nonce-${nonce}';`));
  assert.doesNotMatch(meta, /unsafe-inline|unsafe-eval/);
});

test('data images are enabled only for webviews that need cached avatar URIs', () => {
  const view = { cspSource: 'https://webview.example' } as Webview;
  const defaultPolicy = webviewSecurity(view, { images: true }).meta;
  const avatarPolicy = webviewSecurity(view, { images: true, dataImages: true }).meta;
  assert.ok(defaultPolicy.includes(`img-src ${view.cspSource};`));
  assert.ok(!defaultPolicy.includes('data:'));
  assert.ok(avatarPolicy.includes(`img-src ${view.cspSource} data:;`));
});

test('graph rejects malformed actions and filters before dispatch', () => {
  const hash = 'a'.repeat(40);
  for (const payload of [
    null, [], { type: 'select', hash: '--all' }, { type: 'select', hash, compare: 1 },
    { type: 'diff', hash, path: '../secret' }, { type: 'diff', hash, path: '/secret' },
    { type: 'filter', filters: { regex: 'false' } }, { type: 'filter', filters: { branch: '--help' } },
    { type: 'filter', filters: { branch: 'main', branches: ['main', '--all'] } },
    { type: 'filter', filters: { branch: 'main', branches: ['other', 'main'] } },
    { type: 'submodule', action: 'update', path: 'a/../b' },
    { type: 'action', action: 'deleteTag', target: '-l' },
    { type: 'action', action: 'stashPop', target: 'HEAD' },
    { type: 'action', action: 'reset', target: 'main' },
    { type: 'action', action: 'bisectRun', target: 'test' },
  ]) assert.equal(parseGraphMessage(payload), undefined);
  const diff = { type: 'diff', hash, path: '--output' };
  assert.deepEqual(parseGraphMessage(diff), { ...diff, compare: undefined });
});

test('author input cannot append flags or header lines', () => {
  assert.deepEqual(commitArguments({ ...defaults, author: '--amend -S' }),
    ['commit', '--author=--amend -S', '-F', '-']);
  assert.throws(() => commitArguments({ ...defaults, author: 'Name\n--amend' }), /Invalid author/);
});

import { readFileSync, readdirSync } from 'node:fs';
import { submoduleGraphHtml } from '../src/commitViewHtml';

test('all webview templates use the shared CSP and nonce', () => {
  for (const file of readdirSync('src').filter(file => file.endsWith('.ts'))) {
    const source = readFileSync('src/' + file, 'utf8');
    if (!source.includes('<script')) continue;
    if (file === 'pushDialog.ts') {
      assert.match(source, /import .*previewAssets.* from '.\/commandPreview'/);
      assert.match(source, /const \{ nonce, meta, footer \} = previewAssets\(view\)/);
    } else assert.match(source, /webviewSecurity\(/, file);
    assert.doesNotMatch(source, /<script(?! nonce="\$\{nonce\}")/, file);
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/, file);
  }
  for (const icons of [true, false]) for (const images of [true, false]) {
    const { meta, nonce } = webviewSecurity({ cspSource: 'https://example.org' } as Webview, { icons, images });
    for (const directive of ["default-src 'none'", "object-src 'none'", "base-uri 'none'", `script-src 'nonce-${nonce}'`])
      assert.ok(meta.includes(directive + ';'));
    assert.doesNotMatch(meta, /unsafe-inline|unsafe-eval/);
  }
});

test('repository text cannot close script or inject markup in graph HTML', () => {
  const attack = '</script><img src=x onerror=alert(1)>';
  const log = '* ' + 'a'.repeat(40) + ' subject ' + attack + '\nAuthor: ' + attack + '\n+' + attack;
  const { html } = submoduleGraphHtml({ cspSource: 'https://example.org' } as Webview, attack, 'branch' + attack, undefined, log);
  assert.ok(!html.includes(attack));
  assert.equal(html.match(/&lt;img/g)?.length, 5);
  assert.equal(parseGraphMessage({ type: 'filter', filters: { text: 'a'.repeat(32769) } }), undefined);
});
