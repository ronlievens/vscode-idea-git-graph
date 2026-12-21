const { test } = require('node:test');
const assert = require('node:assert/strict');
const manifest = require('../package.json');
const labels = require('../package.nls.json');

test('commit selection menu exposes all selection actions', () => {
  for (const action of ['multiSquash', 'multiCherryPick', 'copyRevisions', 'createPatch', 'multiRevert', 'multiDrop']) {
    const id = `ideaGitGraph.context.${action}`;
    const command = manifest.contributes.commands.find(entry => entry.command === id);
    assert.ok(command, `${id} is contributed`);
    assert.ok(labels[command.title.slice(1, -1)]);
    assert.ok(manifest.contributes.menus['webview/context'].some(entry => entry.command === id && entry.when.includes('webviewSection == commitSelection')));
  }
});

test('commit menu exposes edit commit message', () => {
  const id = 'ideaGitGraph.context.editMessage';
  const command = manifest.contributes.commands.find(entry => entry.command === id);
  assert.equal(labels[command.title.slice(1, -1)], 'Edit Commit Message...');
  assert.ok(manifest.contributes.menus['webview/context'].some(entry => entry.command === id && entry.when.includes('webviewSection == commit')));
});