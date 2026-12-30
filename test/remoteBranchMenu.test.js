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
test('keyboard shortcuts and remote filters target only the chosen repository', () => {
  const {setup,Node} = require('./graphHarness.cjs');
  const {send,byClass,messages} = setup(undefined,class extends Node { focus() {} });
  send({type:'repositories',names:['a','b'],selected:-1});
  send({type:'init',refs:{roots:['a','b'].map(name => ({name,refs:['refs/remotes/origin/shared']}))}});
  send({type:'quickSelectBranch'});
  const selector = byClass('branch-repository');
  selector.value = '1';
  selector.events.change();
  const input = byClass('branch-input');
  input.value = 'shared';
  input.events.input();
  input.events.keydown({key:'ArrowRight',preventDefault(){},stopPropagation(){}});
  const rows = byClass('branch-results').children;
  assert.ok(!rows.some(row => row.firstChild.textContent === 'Rename'));
  rows[0].click();
  assert.equal(messages.at(-1).type,'rootFilters');
  assert.equal(messages.at(-1).roots[1].branch,'refs/remotes/origin/shared');
  send({type:'popupShortcut',action:'update'});
  assert.deepEqual({...messages.at(-1)}, {type:'popupAction',repo:1,action:'update',target:'HEAD'});
});

test('IntelliJ shortcuts are scoped to graph and Changes Plus', () => {
  const bindings = manifest.contributes.keybindings.filter(item => item.command.includes('.popup.') || item.args === 'history');
  assert.equal(bindings.length,5);
  for (const item of bindings) {
    assert.match(item.when,/isWorkspaceTrusted/);
    assert.match(item.when,/changesPlusView/);
    assert.doesNotMatch(item.when,/editorTextFocus/);
  }
  assert.equal(bindings.find(item => item.args === 'history').key,'ctrl+m');
});

test('switching repositories resets the highlighted remote filter', () => {
  const {setup,Node} = require('./graphHarness.cjs');
  const {send,byClass,messages} = setup(undefined,class extends Node { focus() {} });
  send({type:'repositories',names:['a','b'],selected:-1});
  send({type:'init',refs:{roots:['a','b'].map(name => ({name,refs:['refs/remotes/origin/'+name]}))}});
  send({type:'quickSelectBranch'});
  const press = key => byClass('branch-input').events.keydown({key,preventDefault(){},stopPropagation(){}});
  press('ArrowDown');
  press('ArrowRight');
  const selector = byClass('branch-repository');
  selector.value = '1';
  selector.events.change();
  press('ArrowDown');
  press('ArrowRight');
  press('Enter');
  assert.equal(messages.at(-1).type,'rootFilters');
  assert.equal(messages.at(-1).roots[1].branch,'refs/remotes/origin/b');
});
