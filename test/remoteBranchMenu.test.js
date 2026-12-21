const { test } = require('node:test');
const assert = require('node:assert/strict');
const manifest = require('../package.json');
const labels = require('../package.nls.json');

test('remote branch deletion is contributed only to the remote branch menu', () => {
  const command = 'ideaGitGraph.context.deleteRemoteBranch';
  const entry = manifest.contributes.commands.find(item => item.command === command);
  assert.equal(entry.title, '%command.deleteRemoteBranch%');
  assert.equal(labels['command.deleteRemoteBranch'], 'Delete Remote Branch...');
  const menu = manifest.contributes.menus['webview/context'].filter(item => item.command === command);
  assert.equal(menu.length, 1);
  assert.match(menu[0].when, /webviewId == ideaGitGraph/);
  assert.match(menu[0].when, /webviewSection == branch/);
  assert.match(menu[0].when, /kind == remote/);
});