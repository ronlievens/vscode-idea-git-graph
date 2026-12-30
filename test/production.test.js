const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

test('packaged entry loads with the VS Code host and ships its editor helper', () => {
  const entry = require.resolve('..');
  assert.equal(entry, path.resolve(__dirname, '../dist/extension.js'));
  assert.ok(fs.existsSync(path.join(path.dirname(entry), 'rebaseEditor.js')));
  const load = Module._load;
  try {
    Module._load = function (id, ...args) {
      return id === 'vscode' ? { SymbolKind: {}, workspace: { isTrusted: false } } : load.call(this, id, ...args);
    };
    assert.doesNotThrow(() => require(entry).activate({}));
  } finally { Module._load = load; }
});

test('hunk parsing rejects gitlinks', () => {
  const { parseHunks } = require('../out/src/hunks');
  const raw = 'diff --git a/-f b/-f\nindex abc..def 100644\n--- a/-f\n+++ b/-f\n@@ -1 +1 @@\n-old\r\n+new\r\n';
  assert.throws(() => parseHunks(raw.replace('100644', '160000'), '-f'));
});
