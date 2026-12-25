import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import Module from 'node:module';

test('editor blame follows the active line, configuration and lifecycle', async t => {
  const listeners: Record<string, (event?: any) => void> = {};
  const event = (name: string) => (handler: (event?: any) => void) => {
    listeners[name] = handler;
    return { dispose() { delete listeners[name]; } };
  };
  const calls: any[] = [];
  const processes: any[] = [];
  const repoEvents = [new EventEmitter(), new EventEmitter()];
  const repositories = ['/repo', '/repo/nested'].map((fsPath, index) => ({
    rootUri: { scheme: 'file', fsPath },
    state: { onDidChange: (listener: () => void) => {
      repoEvents[index].on('change', listener);
      return { dispose: () => repoEvents[index].off('change', listener) };
    } },
  }));
  const errors: unknown[][] = [];
  let repositoryError: Error | undefined;
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args); };
  t.after(() => { console.error = originalError; });
  let enabled: boolean | undefined;
  let decorationDisposed = false;
  const document = {
    uri: { scheme: 'file', fsPath: '/repo/nested/file.txt' },
    version: 1,
    getText: () => 'first\nmodified\n',
    lineAt: (line: number) => ({ range: { end: { line, character: 5 } } }),
  };
  const editor = {
    document,
    selection: { active: { line: 0 } },
    setDecorations: (_type: unknown, decorations: any[]) => calls.push(decorations),
  };
  const mock = {
    ThemeColor: class { constructor(public id: string) {} },
    MarkdownString: class { appendText(value: string) { return { value }; } },
    Range: class { constructor(public start: unknown, public end: unknown) {} },
    env: { language: 'en-US' },
    window: {
      activeTextEditor: editor,
      createTextEditorDecorationType: () => ({ dispose() { decorationDisposed = true; } }),
      onDidChangeActiveTextEditor: event('editor'),
      onDidChangeTextEditorSelection: event('selection'),
    },
    workspace: {
      isTrusted: true,
      getConfiguration: (section: string, uri: unknown) => {
        assert.equal(section, 'ideaGitGraph');
        assert.equal(uri, document.uri);
        return { get: (key: string, fallback: boolean) => {
          assert.equal(key, 'inlineBlame.enabled');
          return enabled ?? fallback;
        } };
      },
      onDidChangeTextDocument: event('change'),
      onDidSaveTextDocument: event('save'),
      onDidChangeConfiguration: event('configuration'),
      onDidGrantWorkspaceTrust: event('trust'),
    },
  };
  const spawn = (command: string, args: string[], options: any) => {
    const proc: any = new EventEmitter();
    proc.stdout = new EventEmitter();
    proc.stderr = { resume() {} };
    proc.stdin = new EventEmitter();
    proc.stdin.end = (text: string) => { proc.input = text; };
    proc.kill = () => { proc.killed = true; };
    Object.assign(proc, { command, args, options });
    processes.push(proc);
    return proc;
  };
  const loader = Module as unknown as { _load: (...args: any[]) => any };
  const original = loader._load;
  loader._load = function (id: string, ...args: any[]) {
    if (id === 'vscode') return mock;
    if (id === 'node:child_process') return { spawn };
    if (id === './gitApi') return { getGitRepositories: async () => {
      if (repositoryError) throw repositoryError;
      return repositories;
    } };
    return original.call(this, id, ...args);
  };
  t.after(() => { loader._load = original; });
  const { registerEditorBlame } = await import('../src/editorBlame');
  const subscriptions: { dispose(): void }[] = [];
  t.after(() => subscriptions.forEach(subscription => subscription.dispose()));
  registerEditorBlame({ subscriptions } as any);

  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(processes.length, 0);
  assert.equal(require('../../package.json').contributes.configuration.properties['ideaGitGraph.inlineBlame.enabled'].default, false);
  enabled = true;
  listeners.configuration({ affectsConfiguration: () => true });

  const waitForProcess = async (count: number) => {
    const deadline = Date.now() + 2000;
    while (processes.length < count && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(processes.length, count);
    return processes[count - 1];
  };
  const finish = (proc: any, author: string) => {
    proc.stdout.emit('data', Buffer.from(`abcd1234 1 1 1\nauthor ${author}\nauthor-time 1609459200\nsummary Example commit\n\tline\n`));
    proc.emit('close', 0);
  };

  const first = await waitForProcess(1);
  assert.equal(first.command, 'git');
  assert.deepEqual(first.args, ['blame', '--line-porcelain', '-L', '1,1', '--contents', '-', '--', 'file.txt']);
  assert.equal(first.options.cwd, '/repo/nested');
  assert.equal(first.options.shell, false);
  assert.equal(first.input, document.getText());
  finish(first, 'First Author');
  assert.match(calls.at(-1)[0].renderOptions.after.contentText, /First Author.*Example commit/);
  assert.equal(calls.at(-1)[0].range.start.line, 0);

  repoEvents[0].emit('change');
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(processes.length, 1);
  repoEvents[1].emit('change');
  const refreshed = await waitForProcess(2);
  finish(refreshed, 'Refreshed Author');
  assert.match(calls.at(-1)[0].renderOptions.after.contentText, /Refreshed Author/);

  repoEvents[1].emit('change');
  const unavailable = await waitForProcess(3);
  unavailable.emit('close', 128);
  assert.equal(errors.length, 0);
  repositoryError = new Error('repository lookup failed');
  listeners.selection({ textEditor: editor });
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.match(String(errors[0]?.[1]), /repository lookup failed/);
  repositoryError = undefined;

  editor.selection.active.line = 1;
  listeners.selection({ textEditor: editor });
  assert.deepEqual(calls.at(-1), []);
  const second = await waitForProcess(4);
  assert.equal(second.args[3], '2,2');
  editor.selection.active.line = 0;
  listeners.selection({ textEditor: editor });
  assert.equal(second.killed, true);
  finish(second, 'Stale Author');
  assert.deepEqual(calls.at(-1), []);
  const third = await waitForProcess(5);
  finish(third, 'Current Author');
  assert.match(calls.at(-1)[0].renderOptions.after.contentText, /Current Author/);

  enabled = false;
  listeners.configuration({ affectsConfiguration: (key: string) => key === 'ideaGitGraph.inlineBlame.enabled' });
  assert.deepEqual(calls.at(-1), []);
  assert.equal(repoEvents[1].listenerCount('change'), 0);
  await new Promise(resolve => setTimeout(resolve, 250));
  assert.equal(processes.length, 5);

  enabled = true;
  listeners.configuration({ affectsConfiguration: () => true });
  const fourth = await waitForProcess(6);
  fourth.emit('error', new Error('spawn failed'));
  assert.match(String(errors[1]?.[1]), /spawn failed/);
  subscriptions.forEach(subscription => subscription.dispose());
  assert.equal(fourth.killed, true);
  assert.equal(decorationDisposed, true);
  assert.equal(repoEvents[1].listenerCount('change'), 0);
  finish(fourth, 'Disposed Author');
  assert.deepEqual(calls.at(-1), []);
});