import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCommitActionWorkflow } from '../src/commitActions';

test('message dialogs are pre-filled with the original commit messages', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'igg-message-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const previous = { ...process.env };
  t.after(() => { process.env = previous; });
  Object.assign(process.env, { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 't@example.com' });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir }).toString().trim();
  const commit = async (name: string, message: string) => {
    await writeFile(join(dir, name), name);
    git('add', name); git('commit', '-q', '--cleanup=verbatim', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  git('config', 'commit.gpgSign', 'false');
  await commit('base', 'base');
  const first = 'Fix <parser> & "quotes"\n\n# not a comment\nSecond body line';
  const one = await commit('one', first);
  const two = await commit('two', 'two');
  const three = await commit('three', 'three\n\nbody');

  const shown: string[] = [];
  let reply: object | undefined;
  const vscode = {
    l10n: { t: (message: string) => message }, ViewColumn: { Active: 1 },
    window: {
      createWebviewPanel() {
        let receive!: (message: object) => void;
        let dispose!: () => void;
        return {
          onDidDispose(handler: () => void) { dispose = handler; },
          dispose() { dispose(); },
          webview: {
            cspSource: 'test',
            onDidReceiveMessage(handler: typeof receive) { receive = handler; return { dispose() {} }; },
            set html(value: string) {
              const text = /<textarea[^>]*>\n([\s\S]*?)<\/textarea>/.exec(value)![1];
              shown.push(text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
              // Without a reply the person closes the tab.
              queueMicrotask(() => reply ? receive(reply) : dispose());
            }
          }
        };
      },
      showWarningMessage: async () => undefined
    }
  };
  const Module = require('node:module');
  const original = Module._load;
  const loader = t.mock.method(Module, '_load', function(this: unknown, request: string, ...args: unknown[]) {
    return request === 'vscode' ? vscode : original.call(this, request, ...args);
  });
  t.after(() => loader.mock.restore());

  assert.equal(await runCommitActionWorkflow(dir, 'editMessage', one), false);
  assert.equal(shown.at(-1), first);
  // Selection order does not matter: history order does.
  reply = { type: 'cancel' };
  assert.equal(await runCommitActionWorkflow(dir, 'multiSquash', [three, one, two]), false);
  assert.equal(shown.at(-1), `${first}\n\ntwo\n\nthree\n\nbody`);
  assert.equal(git('rev-parse', 'HEAD'), three);
  await assert.rejects(runCommitActionWorkflow(dir, 'multiSquash', [one]), /at least two/);
  assert.equal(shown.length, 2);
});
