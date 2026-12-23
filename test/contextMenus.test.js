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
test('create patch is offered for a single commit', () => {
  assert.ok(manifest.contributes.menus['webview/context'].some(entry => entry.command === 'ideaGitGraph.context.createPatch' && entry.when.endsWith('webviewSection == commit')));
});

test('patch commands are source control title buttons with an icon and a localized title', () => {
  for (const id of ['ideaGitGraph.applyPatch', 'ideaGitGraph.createPatch']) {
    const command = manifest.contributes.commands.find(entry => entry.command === id);
    assert.match(command.icon, /^\$\(.+\)$/);
    assert.ok(labels[command.title.slice(1, -1)]);
    assert.ok(manifest.contributes.menus['scm/title'].some(entry => entry.command === id && entry.group.startsWith('navigation')));
  }
});

test('PGP Keys appears next to the Source Control patch buttons', () => {
  const id = 'ideaGitGraph.openPgpKeys';
  const command = manifest.contributes.commands.find(entry => entry.command === id);
  assert.equal(labels[command.title.slice(1, -1)], 'PGP Keys');
  assert.equal(command.icon, '$(key)');
  const button = manifest.contributes.menus['scm/title'].find(entry => entry.command === id);
  assert.ok(button.group.startsWith('navigation'));
  assert.doesNotMatch(button.when, /ideaGitGraph\.gpgAvailable/);
  assert.doesNotMatch(command.enablement, /gpgAvailable/);
});

test('command categories group short, localized titles in the palette', () => {
  const commands = new Map();
  for (const entry of manifest.contributes.commands) {
    assert.equal(entry.category, 'IDEA Git Graph', entry.command);
    const title = labels[entry.title.slice(1, -1)];
    assert.ok(title, entry.command);
    assert.doesNotMatch(title, /^(?:IDEA )?Git Graph: |from Local Changes|Manage External/);
    commands.set(entry.command, title);
  }
  assert.deepEqual(manifest.contributes.menus['scm/title'].map(item => commands.get(item.command)),
    ['Git Graph', 'Update Project', 'Stash Changes', 'Apply Patch', 'Create Patch', 'PGP Keys']);
});
