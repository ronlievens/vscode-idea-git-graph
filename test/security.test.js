const test = require('node:test');
const assert = require('node:assert');
const { readFileSync, readdirSync } = require('node:fs');
const { resolveExecutable } = require('../out/src/executable');
const { parseGraphMessage } = require('../out/src/graphMessages');
const { issueLinks, BlameCache } = require('../out/src/blame');

test('Windows resolution never picks a binary from the working directory', () => {
  const seen = [];
  const env = { PATH: '.;tools;C:relative;\\rooted;C:\\Git\\cmd' };
  const found = resolveExecutable('git', env, 'win32', path => (seen.push(path), true));
  assert.strictEqual(found, 'C:\\Git\\cmd\\git.exe');
  assert.deepStrictEqual(seen, [found]);
  assert.throws(() => resolveExecutable('git', { PATH: '.' }, 'win32', () => true), { code: 'ENOENT' });
  assert.strictEqual(resolveExecutable('git', { PATH: '.:tools:/bin' }, 'linux', () => true), '/bin/git');
});

test('option-like revisions and escaping paths are rejected', () => {
  for (const target of ['--upload-pack=x', '-D', 'a\0b'])
    assert.strictEqual(parseGraphMessage({ type: 'action', action: 'merge', target }), undefined);
  for (const path of ['../x', '/etc/passwd', 'a/../../x'])
    assert.strictEqual(parseGraphMessage({ type: 'diff', hash: 'a'.repeat(40), path }), undefined);
});

test('issue links stay on http(s) and markup stays text', () => {
  const rules = [{ prefix: 'X-', url: 'javascript:alert(<num>)' }, { prefix: 'Y-', url: 'command:run?<num>' }];
  const parts = issueLinks('<img src=x onerror=1> X-1 Y-2', rules);
  assert.ok(parts.every(part => !part.url));
  assert.strictEqual(parts.map(part => part.text).join(''), '<img src=x onerror=1> X-1 Y-2');
});

test('webview scripts use no HTML string sinks', () => {
  for (const name of readdirSync('media', { recursive: true }).filter(name => name.endsWith('.js')))
    assert.doesNotMatch(readFileSync('media/' + name, 'utf8'), /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/);
});

test('closing a document evicts only its blame snapshots', () => {
  const cache = new BlameCache();
  cache.entries.set(JSON.stringify(['file:///a', 1]), [{}]);
  cache.entries.set(JSON.stringify(['file:///ab', 1]), [{}]);
  cache.size = 2;
  cache.delete('file:///a');
  assert.deepStrictEqual([...cache.entries.keys()], [JSON.stringify(['file:///ab', 1])]);
  assert.strictEqual(cache.size, 1);
});

test('webview paint stays theme-driven, including high-contrast lanes and badges', () => {
  const css = readFileSync('media/style.css', 'utf8');
  assert.match(css, /\.vscode-high-contrast-light\) \.graph path\[stroke\] \{[^}]*stroke: currentColor/);
  assert.match(css, /\.commit-row\.selected \{[^}]*outline:[^;]*--vscode-contrastBorder[^;]*--vscode-focusBorder/);
  assert.match(css, /\.commit-row:focus-within \{[^}]*outline:[^;]*--vscode-contrastActiveBorder[^;]*--vscode-focusBorder/);
  assert.match(css, /\.commit-row\.selected \{[^}]*color: var\(--vscode-list-activeSelectionForeground, var\(--vscode-foreground\)\)/);
  assert.doesNotMatch(css, /\btransparent\b/i);
  assert.match(css, /\.vscode-high-contrast-light\) :is\([^)]*\.repo-badge/);
});

test('webview theme fallbacks end in usable VS Code tokens', () => {
  for (const file of ['media/style.css', 'out/webview/main.js', 'src/commitViewHtml.ts', 'src/webviewSecurity.ts']) {
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/var\(\s*--vscode-([\w-]+)\s*/g)) {
      const token = match[1];
      const vulnerable = /^(charts|gitDecoration)-/.test(token);
      if (!vulnerable && file !== 'media/style.css') continue;
      const start = match.index + match[0].length;
      let end = start;
      let depth = 1;
      while (end < source.length && depth) {
        if (source[end] === '(') depth++;
        if (source[end] === ')') depth--;
        end++;
      }
      assert.equal(depth, 0, token);
      const tail = source.slice(start, end - 1).trim();
      const label = file + ' ' + token;
      if (vulnerable) {
        assert.match(tail, /^,\s*(?:var\(--vscode-[\w-]+,\s*)*var\(--vscode-(?:foreground|editor-foreground|focusBorder|textLink-foreground)\)\)*$/, label);
      } else if (!tail) {
        assert.match(token, /^(foreground|editor-foreground|editor-background|font-family|editorSuggestWidget-(background|border|foreground|selectedBackground))$/, label);
      } else {
        assert.match(tail, /^,\s*(?:(?:var\(--vscode-[\w-]+,\s*)*var\(--(?:vscode-[\w-]+|border)\)\)*|sans-serif|monospace|13px)$/, label);
      }
    }
  }
});

test('option-like filenames remain literal Git operands', async () => {
  const { GitService } = require('../out/src/gitService');
  const service = new GitService(process.cwd());
  const calls = [];
  service.run = async (args, input) => calls.push([args, input]);
  await service.stageChanges(['--help', '-n'], true);
  assert.deepStrictEqual(calls, [[['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], '--help\0-n\0']]);
  await assert.rejects(service.checkoutRef('refs/heads/--help'));
  await assert.rejects(service.stageChanges(['C:/escape'], true));
  assert.equal(calls.length, 1);
});

test('shelf and history reject traversal and linked metadata', async t => {
  const { Shelf } = require('../out/src/shelf');
  const { snapshots } = require('../out/src/localHistory');
  const { mkdtemp, rm, symlink, writeFile } = require('node:fs/promises');
  const { join } = require('node:path');
  const root = await mkdtemp(join(require('node:os').tmpdir(), 'shelf-security-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const shelf = await Shelf.open({}, root);
  await assert.rejects(shelf.get('../outside'), /Invalid shelf/);
  const id = require('node:crypto').randomUUID();
  await writeFile(join(root, 'outside'), '{}');
  await symlink('../outside', join(root, 'shelf', id + '.json'));
  await assert.rejects(shelf.get(id), /Invalid shelf/);
  for (const id of ['../outside', 'abcd../x', 'abcd.txt:stream', 'abcd.\0']) {
    assert.deepEqual(snapshots({ resource: 'x', entries: [{ id, timestamp: 1 }] }, 'x'), []);
  }
});
