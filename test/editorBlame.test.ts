import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { setTimeout as wait } from 'node:timers/promises';

test('editor insights share blame, cancel stale reads and route trusted hover and symbol actions', async t => {
  const events: Record<string, (event?: any) => any> = {};
  const event = (name: string) => (handler: (event?: any) => any) => {
    events[name] = handler;
    return { dispose() { delete events[name]; } };
  };
  const doc = {
    uri: { scheme: 'file', fsPath: '/repo/nested/file.txt', toString: () => 'file:///repo/nested/file.txt' },
    version: 1, lineCount: 3, offsetAt: () => 15, getText: () => 'first\nmodified\n',
    lineAt: (line: number) => ({ range: { end: { line, character: 5 } } })
  };
  const repo = { rootUri: { fsPath: '/repo/nested' }, state: { onDidChange: event('repo') } };
  const calls: any[][] = [], heat: any[][] = [];
  const editor = {
    document: doc, selection: { active: { line: 0 } },
    setDecorations: (type: any, items: any[]) => (type.after ? calls : heat).push(items)
  };
  const config: Record<string, unknown> = {};
  const hash = 'a'.repeat(40);
  const reads: AbortSignal[] = [];
  let copied = '', messages = 0, disposed = false;
  const mock = {
    SymbolKind: { Function: 12, Method: 5, Interface: 10, Class: 4 },
    ThemeColor: class { constructor(public id: string) {} },
    EventEmitter: class { fire() {} dispose() {} },
    Hover: class { constructor(public contents: any) {} },
    CodeLens: class { constructor(public range: any, public command: any) {} },
    MarkdownString: class {
      value = '';
      appendText(text: string) { this.value += text; return this; }
      appendMarkdown(text: string) { this.value += text; return this; }
    },
    Range: class { constructor(public start: unknown, public end: unknown) {} },
    env: { language: 'en-US', clipboard: { writeText: (text: string) => copied = text } },
    l10n: { t: (s: string, ...args: string[]) => s.replace(/\{(\d+)\}/g, (_, i) => args[i]) },
    commands: {
      registerCommand: (id: string, handler: () => void) => event(id)(handler),
      executeCommand: async () => [{ kind: 12, range: { start: { line: 0 }, end: { line: 2, character: 0 } }, children: [] }]
    },
    languages: {
      registerHoverProvider: (_: unknown, provider: any) => event('hover')(provider.provideHover),
      registerCodeLensProvider: (_: unknown, provider: any) => event('lenses')(provider.provideCodeLenses)
    },
    window: {
      activeTextEditor: editor,
      createTextEditorDecorationType: (type: any) => ({ ...type, dispose() { disposed = true; } }),
      onDidChangeActiveTextEditor: event('editor'), onDidChangeTextEditorSelection: event('selection')
    },
    workspace: {
      isTrusted: true,
      getConfiguration: () => ({ get: (key: string, fallback: unknown) => config[key] ?? fallback,
        update: (key: string, value: unknown) => config[key] = value }),
      onDidChangeTextDocument: event('change'), onDidSaveTextDocument: event('save'),
      onDidCloseTextDocument: event('close'), onDidChangeConfiguration: event('config'), onDidGrantWorkspaceTrust: event('trust')
    }
  };
  const loader = Module as any;
  const original = loader._load;
  loader._load = function (id: string, ...args: any[]) {
    if (id === 'vscode') return mock;
    if (id === './gitApi') return { getGitApi: async () => ({ getRepository: () => repo }) };
    if (id === './gitProcess') return { gitText: async (root: string, args: string[], options: any) => {
      if (args[0] === 'remote') return '';
      if (args[0] === 'show') { messages++; return 'Subject\n\nBody TASK-42'; }
      assert.equal(root, '/repo/nested');
      assert.deepEqual(args.slice(-5), ['--porcelain', '--contents', '-', '--', 'file.txt']);
      assert.equal(options.input, doc.getText());
      reads.push(options.signal);
      options.consume(hash.slice(0, 10));
      options.consume(hash.slice(10) + ' 1 1 1\nauthor Ada\nauthor-time 1609459200\nsummary Example\n\tfirst\n' +
        '0'.repeat(40) + ' 2 2 1\nauthor Not Committed Yet\n\tmodified\n');
      return '';
    } };
    return original.call(this, id, ...args);
  };
  t.after(() => { loader._load = original; });
  const { registerEditorBlame } = await import('../src/editorBlame');
  const subscriptions: { dispose(): void }[] = [];
  const { createCodeLensProvider } = await import('../src/codeLens');
  const source = registerEditorBlame({ subscriptions } as any, async () => true);
  subscriptions.push((await import('vscode')).languages.registerCodeLensProvider({ scheme: 'file' }, createCodeLensProvider(source)));
  t.after(() => subscriptions.splice(0).forEach(item => item.dispose()));
  await wait(220);
  assert.equal(reads.length, 0);
  config['inlineBlame.enabled'] = true;
  config.autolinks = [{ prefix: 'TASK-', url: 'https://issues.example/<num>' }];
  events['ideaGitGraph.toggleHeatmap']();
  events.config({ affectsConfiguration: () => true });
  await wait(230);
  assert.match(calls.at(-1)![0].renderOptions.after.contentText, /Ada.*Example/);
  assert.equal(heat.at(-1)!.length, 1);
  editor.selection.active.line = 1;
  await events.selection({ textEditor: editor });
  assert.equal(calls.at(-1)![0].renderOptions.after.contentText, 'Uncommitted changes');
  const token = { isCancellationRequested: false, onCancellationRequested: event('cancel') };
  const lenses = await (events.lenses as any)(doc, token);
  assert.equal(lenses.length, 2);
  assert.equal(lenses[1].command.title, '1 author (1 commit)');
  assert.deepEqual(lenses[1].command.arguments, [doc.uri.toString(), 0, 1]);
  assert.deepEqual(lenses[0].command.arguments, [doc.uri.toString(), 0, hash]);
  const provide = events.lenses as any;
  assert.deepEqual(await provide(doc, { ...token, isCancellationRequested: true }), []);
  doc.lineCount = 5001;
  assert.deepEqual(await provide(doc, token), []);
  doc.lineCount = 3;
  config['codeLens.enabled'] = false;
  assert.deepEqual(await provide(doc, token), []);
  config['codeLens.enabled'] = true;
  config['codeLens.authors.enabled'] = false;
  assert.equal((await provide(doc, token)).length, 1);
  assert.equal(messages, 0);
  const { contents } = await (events.hover as any)(doc, { line: 0 }, token);
  assert.match(contents.value, /Body \[TASK-42\]\(https:\/\/issues.example\/42\)/);
  assert.equal(contents.isTrusted.enabledCommands.length, 3);
  await (events['ideaGitGraph.editor.copy'] as any)(doc.uri.toString(), 0, hash);
  assert.equal(copied, hash);
  assert.equal(reads.length, 1);
  doc.version++;
  events.change({ document: doc, contentChanges: [{}] });
  assert.equal(reads[0].aborted, true);
  assert.deepEqual(await provide(doc, token), []);
  assert.equal(reads.length, 1);
  await wait(800);
  events.repo();
  assert.equal(reads[1].aborted, true);
  await wait(230);
  assert.equal(reads.length, 3);
  events.editor();
  assert.equal(reads[2].aborted, true);
  subscriptions.splice(0).forEach(item => item.dispose());
  assert.equal(disposed, true);
  assert.equal(events.repo, undefined);
});
