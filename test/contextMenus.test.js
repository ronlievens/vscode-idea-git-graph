const { test } = require('node:test');
const assert = require('node:assert/strict');
const manifest = require('../package.json');
const labels = require('../package.nls.json');

test('manifest menus and localized strings resolve without orphaned entries', () => {
  const commands = new Set(manifest.contributes.commands.map(item => item.command));
  for (const entry of Object.values(manifest.contributes.menus).flat()) {
    if (entry.command) assert.ok(commands.has(entry.command), entry.command);
  }
  const references = [...JSON.stringify(manifest).matchAll(/%([\w.]+)%/g)].map(match => match[1]);
  assert.deepEqual(new Set(Object.keys(labels)), new Set(references));
});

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

test('patch commands have localized titles, icons and only Apply Patch appears in the title toolbar', () => {
  for (const id of ['ideaGitGraph.applyPatch', 'ideaGitGraph.createPatch']) {
    const command = manifest.contributes.commands.find(entry => entry.command === id);
    assert.match(command.icon, /^\$\(.+\)$/);
    assert.ok(labels[command.title.slice(1, -1)]);
  }
  const menus = manifest.contributes.menus;
  assert.deepEqual(menus['view/title'].filter(item => item.command === 'ideaGitGraph.applyPatch'), [
    {command:'ideaGitGraph.applyPatch', when:'view == ideaGitGraph.changesPlusView', group:'navigation@4'}
  ]);
  assert.equal(manifest.contributes.commands.find(item => item.command === 'ideaGitGraph.applyPatch').enablement, 'isWorkspaceTrusted');
  for (const menu of ['scm/inputBox', 'scm/title', 'view/title']) {
    assert.ok(!menus[menu]?.some(item => item.command === 'ideaGitGraph.createPatch'));
  }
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
  for (const [i,action] of ['refreshChangesPlus','open','changesPlus.updateProject','applyPatch'].entries()) {
    const id = 'ideaGitGraph.' + action;
    assert.equal(toolbar[i].command,id);
    assert.equal(toolbar[i].group,'navigation@' + (i+1));
    assert.ok(manifest.contributes.commands.find(item => item.command === id)?.icon, id);
  }
});

test('Changes Plus keeps view switches out of the title toolbar', () => {
  const menu = manifest.contributes.menus['view/title'].filter(item => item.when.startsWith('view == ideaGitGraph.changesPlusView'));
  assert.deepEqual(menu.map(item => item.command), [
    'ideaGitGraph.refreshChangesPlus', 'ideaGitGraph.open', 'ideaGitGraph.changesPlus.updateProject',
    'ideaGitGraph.applyPatch', 'ideaGitGraph.openPgpKeys'
  ]);
  assert.ok(menu.every(item => item.group.startsWith('navigation')));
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

test('Git palette shortcut is available in all four trusted panels', () => {
  const binding = manifest.contributes.keybindings.find(item => item.command === 'ideaGitGraph.palette');
  assert.equal(binding.key, 'ctrl+alt+g');
  assert.match(binding.when, /isWorkspaceTrusted/);
  for (const id of ['ideaGitGraph','ideaGitGraph.merge','ideaGitGraph.push','ideaGitGraph.changesPlusView'])
    assert.ok(binding.when.includes('webviewId == ' + id));
});
