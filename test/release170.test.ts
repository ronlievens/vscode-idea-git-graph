import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CherryCache, parseCherry } from '../src/cherry';
import { previewPage, pushArguments, pushTips } from '../src/push';
import { GitService } from '../src/gitService';

const hash = 'a'.repeat(40);
test('push arguments keep refspecs separate and gate force-if-includes on Git version', () => {
  const options = { source: 'topic', target: 'team/topic', remote: 'origin', upstream: false, tags: false, force: false };
  const end = ['--', 'origin', 'refs/heads/topic:refs/heads/team/topic'];
  assert.deepEqual(pushArguments(options), ['push', ...end]);
  assert.deepEqual(pushArguments({ ...options, upstream: true, tags: true }), ['push', '--set-upstream', '--follow-tags', ...end]);
  for (const [version, flags] of [['2.29', []], ['2.30', ['--force-if-includes']], ['3.0', ['--force-if-includes']]] as const)
    assert.deepEqual(pushArguments({ ...options, force: true }, 'git version ' + version), ['push', '--force-with-lease', ...flags, ...end]);
  assert.throws(() => pushArguments({ ...options, target: 'bad:ref' }));
});

test('cherry marks only equivalent patches', () => {
  assert.deepEqual(parseCherry('+ ' + hash + '\n- ' + 'b'.repeat(40) + '\n- invalid\n'), ['b'.repeat(40)]);
});

test('outgoing history uses both tips and cherry detects a replay of a different hash', async t => {
  const root = await mkdtemp(join(tmpdir(), 'igg-push-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('commit', '-qm', 'base', '--allow-empty');
  git('remote', 'add', 'origin', '/local/project.git');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  git('switch', '-qc', 'topic');
  await writeFile(join(root, 'file'), 'changed');
  git('add', 'file');
  git('commit', '-qm', 'edit');
  const tip = git('rev-parse', 'HEAD');
  git('switch', '-q', 'main');
  git('commit', '--allow-empty', '-qm', 'other');
  git('cherry-pick', tip);
  const head = git('rev-parse', 'HEAD');
  const controller = new AbortController();
  const { signal } = controller;
  const cache = new CherryCache();
  assert.deepEqual(await cache.applied(root, head, tip, signal), [tip]);
  const service = new GitService(root);
  await writeFile(join(root, '.git', 'FETCH_HEAD'), '');
  const tips = await pushTips(root, 'origin', 'topic', 'new', signal);
  assert.equal(tips.hasTrackingRef, false);
  assert.ok(tips.lastFetchedAt && tips.lastFetchedAt <= Date.now() + 1000);
  assert.deepEqual(previewPage(false, 80, 80, 21), { limit: 20, truncated: true, more: false });
  assert.equal(previewPage(false, 250, 0, 100).truncated, false);
  const outgoing = await service.log({ ...await pushTips(root, 'origin', 'topic', 'main', signal), signal });
  assert.deepEqual(outgoing.map(c => c.hash), [tip]);
  assert.equal(outgoing[0].email, 'test@example.com');
  assert.equal((await service.log(await pushTips(root, 'origin', 'topic', 'new', signal))).length, 2);
  await assert.rejects(pushTips(root, 'origin', 'topic', 'bad..name', signal));
  controller.abort();
  await assert.rejects(cache.applied(root, head, tip, signal), { name: 'AbortError' });
});

test('push panel previews files, rejects protected force and stale tips, then publishes to a local bare remote', async t => {
  const root = await mkdtemp(join(tmpdir(), 'igg-panel-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('config', 'commit.gpgsign', 'false');
  git('init', '--bare', '-q', 'remote.git');
  git('remote', 'add', 'origin', join(root, 'remote.git'));
  await writeFile(join(root, 'a'), 'content');
  git('add', 'a');
  git('commit', '-qm', 'one');
  const listeners: ((message: object) => Promise<void>)[] = [];
  const receive = (msg: object) => Promise.all(listeners.map(fn => fn(msg)));
  const disposers: (() => void)[] = [];
  let refreshed = 0, disconnected = false;
  const sent: any[] = [];
  const errors: string[] = [];
  const panel = {
    onDidDispose(fn: () => void) { disposers.push(fn); }, dispose() { disposers.forEach(fn => fn()); },
    webview: { html: '', asWebviewUri: String, cspSource: 'test', postMessage(value: object) { sent.push(value); },
      onDidReceiveMessage(fn: typeof listeners[number]) { listeners.push(fn); return { dispose() { disconnected = true; } }; } }
  };
  const vscode = {
    l10n: { t: (value: string) => value }, ViewColumn: { Active: 1 }, ProgressLocation: { Notification: 1 }, Uri: { file: (path: string) => path, joinPath: join },
    workspace: { isTrusted: true, getConfiguration: () => ({ get: () => ['release/*'] }) },
    window: { createWebviewPanel: () => panel, showErrorMessage: (text: string) => errors.push(text),
      withProgress: (_options: unknown, run: () => Promise<void>) => run() }
  };
  const loader = require('node:module');
  const original = loader._load;
  try {
    loader._load = (id: string, ...args: unknown[]) => id === 'vscode' ? vscode : original.call(loader, id, ...args);
    const { showPushDialog } = require('../src/pushDialog') as typeof import('../src/pushDialog');
    require('../src/commandPreview').configurePreview('/extension');
    await showPushDialog(new GitService(root), async () => { refreshed++; });
  } finally { loader._load = original; }
  assert.doesNotThrow(() => new Function(panel.webview.html.split(/<script[^>]*>/)[1].split('</script>')[0]));
  await receive({ type: 'ready' });
  assert.equal(sent.at(-1).target, 'main');
  const preview = { type: 'preview', id: 1, remote: 'origin', target: 'release/topic' };
  await receive({ ...preview, type: 'command', flags: ['allTags', 'noVerify'], sequence: 1 });
  assert.equal(sent.at(-1).command, 'git push --tags --no-verify -- origin refs/heads/main:refs/heads/release/topic');
  await receive({ ...preview, type: 'command', flags: [], sequence: 2 });
  assert.equal(sent.at(-1).command, 'git push -- origin refs/heads/main:refs/heads/release/topic');
  await receive(preview);
  assert.equal(sent.at(-1).commits[0].subject, 'one');
  await receive({ type: 'files', id: 1, hash: git('rev-parse', 'HEAD') });
  assert.equal(sent.at(-1).files[0].path, 'a');
  await receive({ type: 'push', id: 1, flags: ['force'] });
  assert.match(errors.pop()!, /protected/);
  git('commit', '--allow-empty', '-qm', 'two');
  await receive({ type: 'push', id: 1, flags: [] });
  assert.match(errors.pop()!, /tips changed/);
  await receive({ ...preview, id: 2 });
  await receive({ type: 'push', id: 2, flags: ['upstream'] });
  assert.deepEqual(errors, []);
  assert.equal(refreshed, 1);
  assert.ok(disconnected);
  assert.equal(git('rev-parse', '@{u}'), git('rev-parse', 'HEAD'));
  assert.equal(git('config', 'branch.main.merge'), 'refs/heads/release/topic');
});
