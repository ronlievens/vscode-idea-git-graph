const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, Node } = require('./graphHarness.cjs');

function graph(extra = []) {
  class Element extends Node { focus() { this.focused = true; } }
  const { send, byClass, messages, getState, setState } = setup(undefined, Element);
  send({ type: 'init', refs: { head: 'main', local: ['alpha', 'main', 'zeta', 'alpha', ...extra], remote: ['origin/topic'] },
    recent: ['refs/remotes/origin/topic', 'refs/heads/zeta', 'refs/heads/main'] });
  send({ type: 'quickSelectBranch' });
  const input = byClass('branch-input');
  const key = (key, altKey = false) => input.events.keydown({ key, altKey, preventDefault() {}, stopPropagation() {} });
  return { send, input, key, list: byClass('branch-results'), byClass, messages, getState, setState };
}

test('Branch Quick Select prioritizes HEAD and recent refs, deduplicates and caps results', () => {
  const { input, list } = graph(Array.from({ length: 50001 }, (_, i) => 'topic/' + i));
  assert.ok(input.focused);
  assert.equal(list.children.length, 30);
  assert.deepEqual(Array.from(list.children.slice(0, 5), row => row.firstChild.textContent), ['All Branches', 'main', 'origin/topic', 'zeta', 'alpha']);
  input.value = 'TOPIC/50000';
  input.events.input();
  assert.equal(list.children.length, 1);
  assert.equal(list.firstChild.firstChild.textContent, 'topic/50000');
});

test('Enter filters and a second selection clears the branch', () => {
  const { key, list, messages, byClass } = graph();
  key('ArrowDown');
  key('Enter');
  assert.equal(messages.at(-1).filters.branch, 'main');
  byClass('branch-pill').click();
  list.children[1].click();
  assert.equal(messages.at(-1).filters.branch, '');
});

test('modifier clicks toggle multiple filters and Escape dismisses without checkout', () => {
  const { list, byClass, key, messages } = graph();
  const label = byClass('branch-pill').firstChild;
  const query = byClass('search-input');
  list.children[1].events.click({ ctrlKey: true });
  list.children[2].events.click({ metaKey: true });
  assert.equal(query.value, 'branch:main branch:origin/topic');
  assert.deepEqual(messages.at(-1).filters.branches, ['main','origin/topic']);
  assert.equal(label.textContent, '2 branches');
  const checked = list.children.filter(row => row.attributes['aria-checked'] === 'true');
  assert.deepEqual(checked.map(row => row.children[1].textContent), ['HEAD','Remote']);
  assert.ok(checked.every(row => row.children[2].classList.contains('codicon-check')));
  assert.equal(byClass('branch-popup').hidden, false);
  list.children[1].events.click({ metaKey: true });
  assert.equal(label.textContent, 'origin/topic');
  assert.equal(query.value, 'branch:origin/topic');
  key('Escape');
  assert.ok(byClass('branch-popup').hidden);
  assert.equal(messages.at(-1).type, 'filter');
});

test('click replaces a pending typed branch immediately and keeps one checkmark', () => {
  const { list, messages, byClass, getState, setState } = graph();
  setState({ filesPercent: 60 });
  const search = byClass('search-input');
  const pill = byClass('branch-pill');
  search.value = 'user:"A B"  branch:zeta  fix';
  search.events.input();
  assert.equal(pill.firstChild.textContent, 'zeta');
  list.children.find(row => row.firstChild.textContent === 'origin/topic').click();
  assert.equal(search.value, 'user:"A B"  branch:origin/topic  fix');
  assert.equal(messages.at(-1).type, 'filter');
  assert.equal(messages.at(-1).filters.query, search.value);
  assert.deepEqual({ ...getState() }, { filesPercent: 60, query: search.value });
  assert.ok(byClass('branch-popup').hidden);
  pill.click();
  const checked = list.children.filter(row => row.attributes['aria-checked'] === 'true');
  assert.deepEqual(checked.map(row => row.firstChild.textContent), ['origin/topic']);
  checked[0].click();
  assert.equal(search.value, 'user:"A B" fix');
  assert.equal(pill.firstChild.textContent, 'All Branches');
});

test('All Branches is the searchable default and clears only branch terms', () => {
  const { input, key, list, byClass, messages } = graph();
  const label = byClass('branch-pill').firstChild;
  const search = byClass('search-input');
  assert.equal(label.textContent, 'All Branches');
  assert.equal(list.firstChild.attributes['aria-checked'], 'true');
  assert.ok(!search.value);
  search.value = 'branch:main fix branch:zeta';
  search.events.input();
  input.value = 'all br';
  input.events.input();
  assert.equal(list.children.length, 1);
  key('Enter');
  assert.equal(search.value, 'fix');
  assert.equal(messages.at(-1).filters.branch, '');
  assert.equal(label.textContent, 'All Branches');
  search.value = 'branch:main';
  search.events.input();
  assert.equal(label.textContent, 'main');
  search.value = '';
  search.events.input();
  assert.equal(label.textContent, 'All Branches');
});

test('returning to All Branches shows the newest rows and ignores late branch results', () => {
  const { send, list, messages, byClass } = graph();
  const log = byClass('commit-list');
  const main = { hash: 'abc1234', parents: [], subject: 'On main' };
  const other = { hash: 'def5678', parents: [], subject: 'On another branch' };
  const publish = ({ generation, filters }, commits) =>
    send({ type: 'state', generation, state: { filters, commits, reloadDetails: true } });

  list.children[1].click();
  const branch = messages.at(-1);
  publish(branch, [main]);
  assert.equal(byClass('subject').textContent, main.subject);
  log.scrollTop = 3200;
  byClass('branch-pill').click();
  list.firstChild.click();
  const all = messages.at(-1);
  assert.equal(all.filters.branch, '');
  send({ type: 'preview', generation: all.generation, commits: [other] });
  assert.equal(byClass('subject').textContent, other.subject);
  const fresh = { hash: 'ffe1234', parents: [], subject: 'New since preview' };
  publish(all, [fresh, other, main]);
  publish(branch, [main]);
  assert.equal(log.scrollTop, 0);
  assert.equal(log.attributes['aria-rowcount'], '3');
  assert.equal(byClass('subject').textContent, fresh.subject);
});

test('tags are searchable and filtering never promotes a recent checkout', () => {
  const {send, input, key, list, messages} = graph();
  send({type:'init', refs:{local:['main','release'],head:'main',tags:['release']}});
  input.value = 'release';
  input.events.input();
  assert.equal(list.children.length,2);
  key('ArrowDown');
  key('Enter');
  assert.equal(messages.at(-1).filters.branch,'refs/tags/release');
  send({type:'quickSelectBranch'});
  assert.equal(list.children[2].children[1].textContent,'Local');
  key('ArrowRight');
  assert.equal(list.firstChild.firstChild.textContent, 'All Branches');
});

test('unified picker toggles filters in the chosen root', () => {
  const {send,byClass,key,messages} = graph();
  send({type:'repositories', names:['alpha','beta'],selected:-1});
  send({type:'init',refs:{roots:['alpha','beta'].map(name => ({name,refs:['refs/heads/'+name],head:name}))}});
  send({type:'quickSelectBranch'});
  const selector = byClass('branch-repository');
  selector.value = '1';
  selector.events.change();
  key('ArrowDown');
  key('Enter');
  assert.equal(messages.at(-1).type,'rootFilters');
  assert.equal(messages.at(-1).roots[1].branch,'refs/heads/beta');
  send({type:'quickSelectBranch'});
  key('ArrowDown');
  key('Enter',true);
  assert.equal(messages.at(-1).roots[1].branch, '');
});

test('overlapping tag and local branch keep distinct intents', () => {
  const {send,input,key,list,messages} = graph();
  send({type:'init',refs:{local:['Push'],tags:['Push'],tracked:['Push']}});
  input.value = 'push';
  input.events.input();
  assert.deepEqual(list.children.map(row => row.children[1].textContent),['Local','Tags']);
  key('ArrowRight');
  assert.equal(list.children.length, 2);
  key('ArrowDown');
  key('Enter');
  assert.equal(messages.at(-1).filters.branch, 'refs/tags/Push');
});

test('branch popup opens with search and only branch and tag results', () => {
  const {send,byClass,input,list} = graph();
  send({type:'init',refs:{local:['a/one'],remote:['origin/main'],tags:['v1']}});
  send({type:'quickSelectBranch'});
  const popup = byClass('branch-popup');
  assert.equal(popup.firstChild,input);
  assert.equal(input.placeholder,'Find a branch');
  assert.ok(input.focused);
  assert.deepEqual(popup.children.filter(node => !node.hidden).slice(),[input,list]);
  for (const name of ['branch-more','branch-checkout','branch-controls','branch-top-actions','branch-control','branch-visibility'])
    assert.ok(!byClass(name));
  assert.deepEqual(list.children.map(row => row.firstChild.textContent),['All Branches','a/one','origin/main','v1']);
  input.value = 'ftch';
  input.events.input();
  assert.equal(list.firstChild.textContent,'No matching branches or tags');
});

test('sidebar Checkout preserves nested branch names with and without an upstream header', async () => {
  const { parseGraphMessage } = require('../out/src/graphMessages');
  const { sidebarRef } = require('../out/src/refCheckout');
  const Module = require('node:module');
  const commands = new Map();
  const vscode = { commands: { registerCommand: (id, handler) => commands.set(id, handler) } };
  const load = Module._load;
  try {
    Module._load = function (id, ...args) {
      return id === 'vscode' ? vscode : load.call(this, id, ...args);
    };
    require('../out/src/commands/graph').registerGraphCommands({
      panelDisposables: [], handleMessage: message => message
    });
  } finally { Module._load = load; }
  for (const [kind, target, tracked, expected] of [
    ['local', 'feature/next', true, 'refs/heads/feature/next'],
    ['local', 'feature/next', false, 'refs/heads/feature/next'],
    ['remote', 'origin/feature/next', false, 'refs/remotes/origin/feature/next']
  ]) {
    const { send, all, byClass, messages } = setup();
    send({ type: 'state', state: { branch: 'main', refs: { head: 'main', local: ['main', 'feature/next'],
      remote: ['origin/feature/next'], tracked: tracked ? [target] : [] } } });
    const row = all().find(node => node.classList.contains('ref-row') &&
      JSON.parse(node.attributes['data-vscode-context']).target === target);
    const context = JSON.parse(row.attributes['data-vscode-context']);
    assert.equal(context.isHead, false);
    assert.equal(context.webviewSection, 'branch');
    row.events.contextmenu?.({ preventDefault() {}, stopPropagation() {}, clientX: 10, clientY: 10 });
    const menu = byClass('branch-menu');
    if (tracked) {
      send({ type: 'tracking', counts: [{ ref: expected, upstream: 'origin/feature/next', ahead: 0, behind: 0 }] });
      assert.match(menu.firstChild.textContent, /^origin\/feature\/next/);
    } else assert.equal(menu.firstChild.textContent, 'Checkout...');
    menu.remove = () => {};
    menu.children.find(item => item.textContent === 'Checkout...').click();
    const command = messages.at(-1);
    assert.equal(command.type, 'sidebarCommand');
    const payload = await commands.get('ideaGitGraph.context.' + command.action)(command);
    const message = parseGraphMessage(payload);
    assert.equal(message.action, 'checkout');
    assert.equal(sidebarRef(message.kind, message.target), expected);
  }
});
