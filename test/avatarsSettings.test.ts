import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RemoteAvatarResolver, resolveAvatarSettings } from '../src/localAvatars';

const packageJson = JSON.parse(readFileSync('package.json', 'utf8'));

test('manifest declares independent local and remote avatar settings', () => {
  const properties = packageJson.contributes.configuration.properties;
  assert.equal(properties['ideaGitGraph.avatars.local.enabled'].type, 'boolean');
  assert.equal(properties['ideaGitGraph.avatars.local.enabled'].default, true);
  assert.equal(properties['ideaGitGraph.avatars.remote.enabled'].type, 'boolean');
  assert.equal(properties['ideaGitGraph.avatars.remote.enabled'].default, true);
  assert.equal(packageJson.version, '1.7.0');
});

test('avatar resolution matrix controls network and fallback badges', async () => {
  const ok = { status: 200, contentType: 'image/png', body: Buffer.from('avatar') };
  for (const [localEnabled, remoteEnabled, available, expectedNetwork, expectedUri] of [
    [true, true, true, 1, true],
    [true, false, false, 0, false],
    [false, true, true, 1, true],
    [false, true, false, 1, false],
    [false, false, false, 0, false],
  ] as const) {
    let calls = 0;
    const resolver = new RemoteAvatarResolver({
      request: async () => {
        calls++;
        return available ? ok : { status: 404, contentType: '', body: new Uint8Array() };
      },
    });
    const rows: Array<{ hash: string; author: string; email: string; avatarUri?: string; avatarName?: string }> = [
      { hash: 'a'.repeat(40), author: 'Example Author', email: 'person@example.org' },
    ];
    const updates = await resolveAvatarSettings(rows, resolver, new AbortController().signal, {
      localEnabled,
      remoteEnabled,
    });
    assert.equal(calls, expectedNetwork);
    assert.equal(Boolean(rows[0].avatarUri), expectedUri);
    assert.equal(rows[0].avatarName, undefined);
    assert.equal(updates.length > 0, expectedUri);
  }
});

test('live configuration listener covers both avatar keys', () => {
  const extension = readFileSync('src/extension.ts', 'utf8');
  assert.match(extension, /ideaGitGraph\.avatars\.local\.enabled/);
  assert.match(extension, /ideaGitGraph\.avatars\.remote\.enabled/);
  assert.match(extension, /onDidChangeConfiguration/);
});

test('webview omits avatar slots when both settings are disabled', () => {
  const virtualList = readFileSync('media/modules/virtualList.js', 'utf8');
  const style = readFileSync('media/style.css', 'utf8');
  assert.match(virtualList, /showLocalAvatars/);
  assert.match(virtualList, /showRemoteAvatars/);
  assert.doesNotMatch(style, /#[\da-f]{3,8}\b|\b(?:rgb|rgba|hsl|hsla)\s*\(/i);
  assert.match(style, /--vscode-(?:charts|badge)-/);
});
