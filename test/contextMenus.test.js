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

test('patch commands have localized titles, icons and distinct SCM menus', () => {
  for (const id of ['ideaGitGraph.applyPatch', 'ideaGitGraph.createPatch']) {
    const command = manifest.contributes.commands.find(entry => entry.command === id);
    assert.match(command.icon, /^\$\(.+\)$/);
    assert.ok(labels[command.title.slice(1, -1)]);
  }
  const menus = manifest.contributes.menus;
  assert.ok(menus['view/title'].some(entry => entry.when === 'view == ideaGitGraph.changesPlusView' && entry.command === 'ideaGitGraph.applyPatch' && entry.group.startsWith('navigation')));
  for (const menu of ['scm/inputBox', 'scm/title', 'view/title']) {
    assert.ok(!menus[menu]?.some(item => item.command === 'ideaGitGraph.createPatch'));
  }
});

test('PGP Keys appears next to the Source Control patch buttons', () => {
  const id = 'ideaGitGraph.openPgpKeys';
  const command = manifest.contributes.commands.find(entry => entry.command === id);
  assert.equal(labels[command.title.slice(1, -1)], 'PGP Keys');
  assert.equal(command.icon, '$(key)');
  const button = manifest.contributes.menus['view/title'].find(entry => entry.command === id);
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
    ['Git Graph']);
});

test('built-in Git menus expose only the Git Graph button', () => {
  const menus = manifest.contributes.menus;
  const locations = ['scm/title', 'scm/inputBox', 'scm/sourceControl', 'scm/resourceGroup/context', 'scm/resourceState/context'];
  const visible = locations.flatMap(location => (menus[location] ?? [])
    .map(item => [location, item]));
  assert.deepEqual(visible, [['scm/title', { command: 'ideaGitGraph.open', when: 'scmProvider == git', group: 'navigation@1' }]]);
});

test('amend with staged changes is offered only on the HEAD commit', () => {
  const command = 'ideaGitGraph.context.amendHead';
  const entry = manifest.contributes.commands.find(item => item.command === command);
  assert.equal(labels[entry.title.slice(1, -1)], 'Amend HEAD with Staged Changes...');
  assert.deepEqual(manifest.contributes.menus['webview/context'].filter(item => item.command === command),
    [{ command, when: 'webviewId == ideaGitGraph && webviewSection == commit && isHead' }]);
});

test('Changes Plus exposes repository icons in the native title toolbar', () => {
  const toolbar = manifest.contributes.menus['view/title'].filter(item =>
    item.when === 'view == ideaGitGraph.changesPlusView' && item.group.startsWith('navigation@'));
  for (const [i,action] of ['refreshChangesPlus','open','updateProject','applyPatch','openPgpKeys'].entries()) {
    const id = 'ideaGitGraph.' + action;
    assert.equal(toolbar[i].command,id);
    assert.equal(toolbar[i].group,'navigation@' + (i+1));
    assert.ok(manifest.contributes.commands.find(item => item.command === id)?.icon, id);
  }
});

test('Changes Plus exposes a single direct mode toggle and no overflow or Commit shortcut', () => {
  const view = 'view == ideaGitGraph.changesPlusView';
  const menu = manifest.contributes.menus['view/title'].filter(item => item.when.startsWith(view));
  assert.equal(menu.length, 7);
  assert.ok(menu.every(item => item.group.startsWith('navigation')));
  for (const [mode, prefix, icon] of [['Tree', '!', '$(list-tree)'], ['List', '', '$(list-flat)']]) {
    const command = 'ideaGitGraph.changesPlus' + mode;
    const when = view + ' && ' + prefix + 'ideaGitGraph.changesPlusTreeView';
    assert.deepEqual(menu.find(item => item.command === command), {command, when, group:'navigation'});
    assert.equal(manifest.contributes.commands.find(item => item.command === command).icon, icon);
  }
});

test('commit menu offers only Start before bisect and only mark, skip and reset during bisect', () => {
  const prefix = 'ideaGitGraph.context.bisect';
  const actions = manifest.contributes.menus['webview/context'].filter(item => item.command.startsWith(prefix));
  assert.equal(actions.length, 5);
  for (const action of ['Start', 'Good', 'Bad', 'Skip', 'Reset']) {
    const condition = action === 'Start' ? '!bisectActive' : 'bisectActive';
    assert.equal(actions.find(item => item.command === prefix + action)?.when,
      'webviewId == ideaGitGraph && webviewSection == commit && ' + condition);
  }
});

test('merge and rebase are available on non-HEAD commit rows', () => {
  for (const action of ['merge', 'rebase']) {
    assert.ok(manifest.contributes.menus['webview/context'].some(entry =>
      entry.command === 'ideaGitGraph.context.' + action &&
      entry.when === 'webviewId == ideaGitGraph && webviewSection == commit && !isHead'));
  }
});

test('commands requiring a graph or file context are hidden in the palette', () => {
  const hidden = new Set(manifest.contributes.menus.commandPalette.filter(item => item.when === 'false').map(item => item.command));
  for (const {command} of manifest.contributes.menus['webview/context']) assert.ok(hidden.has(command), command);
  assert.ok(hidden.has('ideaGitGraph.explorer.history'));
  assert.ok(!hidden.has('ideaGitGraph.open'));
  assert.ok(!hidden.has('ideaGitGraph.updateProject'));
});
