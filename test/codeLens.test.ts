import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

test('CodeLens resolves nested and flat symbols once per snapshot and skips cancelled or oversized documents', async t => {
  const range = (line: number) => ({ start: { line }, end: { line: 3, character: 0 } });
  let queries = 0, reads = 0;
  const mock = {
    window: { activeTextEditor: { visibleRanges: [] as any[] } },
    SymbolKind: { Class: 1, Function: 2, Method: 3, Interface: 4 },
    Range: class { constructor(public start: unknown) {} },
    CodeLens: class { constructor(public range: unknown, public command: unknown) {} },
    workspace: { isTrusted: true, getConfiguration: () => ({
      get: (key: string, fallback: unknown) => key === 'codeLens.maxLines' ? 3 : fallback
    }) },
    commands: { executeCommand: async () => {
      queries++;
      return [
        { kind: 1, range: range(0), children: [{ kind: 3, range: range(1), children: [] }] },
        { kind: 2, location: { range: range(2) } }, { kind: 5 }
      ];
    } },
    l10n: { t: (s: string, ...args: unknown[]) => s.replace(/\{(\d+)\}/g, (_, i) => String(args[i])) }
  };
  const loader = Module as any;
  const original = loader._load;
  loader._load = function (id: string, ...args: unknown[]) {
    return id === 'vscode' ? mock : original.call(this, id, ...args);
  };
  t.after(() => { loader._load = original; });
  const { createCodeLensProvider } = await import('../src/codeLens');
  const controller = new AbortController();
  const provider = createCodeLensProvider({
    signalFor: () => controller.signal, formatDate: () => 'yesterday',
    load: async () => {
      reads++;
      return { lines: ['a', 'b', 'b'].map((hash, authorTime) => ({ hash, authorTime, author: hash, authorEmail: hash })) };
    }
  } as any);
  const doc = { uri: { scheme: 'file' }, version: 1, lineCount: 4 };
  const token = { isCancellationRequested: false };
  const provide = () => provider.provideCodeLenses(doc as any, token as any);
  assert.deepEqual(await provide(), []);
  assert.equal(queries, 0);
  doc.lineCount = 3;
  const pending = provide();
  token.isCancellationRequested = true;
  assert.deepEqual(await pending, []);
  assert.equal(reads, 0);
  token.isCancellationRequested = false;
  const lenses = (await provide())!;
  assert.equal(lenses.length, 6);
  assert.equal(lenses[0].command?.command, 'ideaGitGraph.editor.graph');
  assert.equal(lenses[0].command?.title, 'b, yesterday');
  assert.equal(lenses[1].command?.title, '2 authors (2 commits)');
  assert.deepEqual(lenses[3].command?.arguments?.slice(1), [1, 2]);
  assert.equal(queries, 1);
  doc.version++;
  await provide();
  assert.equal(queries, 2);
  mock.window.activeTextEditor.visibleRanges.push({ start: {line: 50001}, end: {line: 50021} });
  doc.lineCount = 100000;
  Object.assign(doc, { lineAt: (i: number) => ({ text: i === 50002 ? 'function visible() {}' : '', range: range(i) }) });
  mock.commands.executeCommand = async () => [];
  const viewport = createCodeLensProvider({
    signalFor: () => controller.signal, formatDate: () => 'now',
    loadRange: async (_: unknown, from: number, to: number) => {
      assert.deepEqual([from, to], [49981, 50041]);
      const lines = [];
      lines[50002] = { hash: 'abc', author: 'A', authorEmail: 'a', authorTime: 1 };
      return { lines };
    }
  } as any);
  assert.equal((await viewport.provideCodeLenses(doc as any, token as any))?.length, 2);
});
