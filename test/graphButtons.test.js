const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, Node } = require('./graphHarness.cjs');

function graph() {
  class Element extends Node {
    querySelector(selector) {
      return selector === '.root-patch' ? ui.byClass('root-patch') : null;
    }
    focus() { this.focused = true; }
    setSelectionRange(start) { this.selectionStart = start; }
  }
  const ui = setup(undefined, Element);
  const buttons = () => ui.all().filter(node => node.tag === 'button');
  const button = title => {
    const found = buttons().find(node => node.title === title || node.textContent === title);
    assert.ok(found, title);
    return found;
  };
  const last = () => JSON.parse(JSON.stringify(ui.messages.at(-1)));
  return { ...ui, button, last };
}

test('manual refresh follows interval changes and toolbar commands dispatch once', () => {
  const { button, send, last, messages } = graph();
  const refresh = button('Refresh');
  assert.ok(refresh.hidden);
  for (const autoRefreshInterval of [0, 60, 0]) {
    send({ type: 'autoRefresh', autoRefreshInterval });
    assert.equal(refresh.hidden, autoRefreshInterval !== 0);
  }
  for (const [title,type] of [['Refresh','refresh'],['Show Reflog','showReflog'],['Add Worktree…','worktree']]) {
    const before = messages.length;
    button(title).click();
    assert.equal(messages.length, before + 1);
    assert.deepEqual(last(), { type });
  }
});

test('filter controls preserve the query, toggle options and dismiss with Escape', () => {
  const { button, byClass, last } = graph();
  const funnel = button('Filters');
  const search = byClass('search-input');
  search.value = 'branch:a branch:b user:A after:2026-02-01';
  funnel.click();
  assert.equal(byClass('query-menu').hidden, false);
  for (const [title,key] of [['Use regular expression','regex'],['Match case','caseSensitive'],
    ['Highlight Current Branch','highlight'],['Show My Branches','myBranches'],
    ['No Merges','noMerges'],['Collapse Linear Branches','collapse']]) {
    for (const enabled of [true,false]) {
      button(title).click();
      assert.equal(button(title).attributes['aria-pressed'], String(enabled));
      assert.equal(last().filters[key], enabled);
      assert.deepEqual(last().filters.branches, ['a','b']);
    }
  }
  for (const mode of ['literal','pattern','message']) {
    byClass('search-mode').click();
    assert.equal(last().filters.mode, mode);
    assert.equal(button('Use regular expression').hidden, mode !== 'message');
  }
  const view = byClass('graph-mode');
  for (const value of ['first','simple','all']) {
    view.value = value;
    view.events.change();
    assert.equal(last().filters.firstParent, value === 'first');
    assert.equal(last().filters.simplified, value === 'simple');
    assert.equal(last().filters.date, '2026-02-01');
    assert.equal(last().filters.user, 'A');
  }
  byClass('graph-toolbar').events.keydown({ key: 'Escape' });
  assert.equal(funnel.attributes['aria-expanded'], 'false');
  assert.ok(byClass('query-menu').hidden);
});

test('search help examples append filters and close restores focus', () => {
  const { button, byClass, all } = graph();
  const help = byClass('query-help');
  help.click();
  const query = byClass('search-input');
  query.value = '';
  const examples = all().filter(node => node.classList.contains('query-example'));
  assert.ok(examples.length);
  for (const example of examples) {
    example.click();
    assert.ok(query.value.endsWith(example.textContent));
  }
  button('Close search help').click();
  assert.equal(help.attributes['aria-expanded'], 'false');
  assert.ok(help.focused);
});

test('presentation settings send each option and enforce column limits', () => {
  const { send, button, byClass, last } = graph();
  const menu = button('Presentation Settings');
  menu.click();
  byClass('presentation-option').click();
  assert.deepEqual(last(), { type: 'setCollapseLongEdges', collapseLongEdges: false });
  for (const [label,key,value] of [['Highlight Own Commits','highlightOwnCommits',false],
    ['Dim Merge Commits','dimMergeCommits',false],['Show Cherry-Picked','showCherryPicked',true],
    ['Show Author Avatars','showAvatars',false],['Show Timeline','showTimeline',true]]) {
    menu.click();
    button(label).click();
    assert.deepEqual(last(), { type:'setGraphOption', key, value });
    assert.equal(menu.attributes['aria-expanded'], 'false');
  }
  send({ type:'graphConfig', columns:['author','hash'] });
  menu.click();
  const [,author,hash] = byClass('column-menu').children;
  assert.ok(author.children[1].disabled && hash.children[2].disabled);
  for (const move of [author.children[2],hash.children[1]]) {
    move.click();
    assert.deepEqual(last(), { type:'setColumns', columns:['hash','author'] });
  }
  author.firstChild.click();
  assert.deepEqual(last().columns,['hash']);
  send({ type:'graphConfig', columns:['hash'] });
  assert.ok(byClass('column-menu').children[1].firstChild.disabled);
  button('Subject').click();
  assert.deepEqual(last().columns,['hash','subject']);
});

test('statistics scopes and month select a dated history, timeline returns to graph', () => {
  const { button, byClass, last, send } = graph();
  button('History statistics').click();
  for (const action of ['File','Folder','Branch']) {
    button(action).click();
    assert.deepEqual(last(), { type:'statistics', action });
  }
  send({type:'statistics',branch:'main',path:'src',stats:{authors:[],months:[
    { month:'2024-02', commits:1, added:2, deleted:0, authors:[] }]}});
  byClass('stats-chart').firstChild.click();
  assert.equal(last().filters.until,'2024-02-29');
  assert.equal(last().filters.path,'src');
  button('History statistics').click();
  assert.deepEqual(last(), {type:'statistics',action:'close'});
  for (const segment of byClass('view-switcher').children.slice().reverse()) {
    segment.click();
    assert.equal(segment.attributes['aria-pressed'],'true');
    assert.equal(byClass('activity-panel').hidden,segment.textContent === 'Graph');
  }
});

test('repository picker and batch commands use enabled roots', () => {
  const { send, button, byClass, last } = graph();
  const picker = byClass('repository-picker');
  assert.ok(picker.hidden);
  send({type:'repositories',names:['a','b'],selected:-1});
  assert.equal(picker.hidden,false);
  for (const name of ['History statistics','Highlight Own Commits','Show Cherry-Picked']) assert.ok(button(name).hidden);
  byClass('root-scope').firstChild.firstChild.checked = false;
  for (const [title,action] of [['Fetch','fetch'],['Pull','pull'],['Push preview','preview']]) {
    button(title).click();
    assert.deepEqual(last(), {type:'rootBatch', action, repos:[1]});
  }
  picker.value = '1';
  picker.events.change();
  assert.deepEqual(last(), {type:'repository',repo:1});
});

test('bisect buttons, tested commit jump and cancellation', () => {
  const { send, button, byClass, last } = graph();
  send({type:'state',state:{bisectActive:true,bisectBanner:{label:'Testing',head:'abc',tested:[{hash:'def',status:'good'}]}}});
  for (const action of ['good','bad','skip','run','reset']) {
    button(action === 'run' ? 'Run Command' : action[0].toUpperCase()+action.slice(1)).click();
    assert.deepEqual(last(), {type:'bisect',action});
  }
  button('Testing').click();
  assert.equal(last().hash,'abc');
  byClass('jump-cancel').click();
  assert.equal(last().type,'cancelJump');
  const log = byClass('history-bar').children[1];
  log.selectedIndex = 1;
  log.events.change();
  assert.equal(last().hash,'def');
  send({type:'state',state:{bisectActive:false}});
  assert.ok(byClass('history-bar').hidden);
});

test('sidebar group, checkout, stash, worktree and submodule controls target their own rows', () => {
  const { send, button, byClass, last } = graph();
  send({type:'init',refs:{local:['main','topic'],head:'main',stashes:['stash@{0}: On main: test'],
    worktrees:[{path:'/tmp/tree',branch:'topic'}],submodules:[{path:'lib',status:'+'}]}});
  const group = byClass('group-heading');
  group.click();
  assert.equal(byClass('group-heading').attributes['aria-expanded'],'false');
  byClass('group-heading').click();
  button('Select topic').click();
  button('Select topic').events.dblclick();
  assert.deepEqual(last(), {type:'action',action:'checkout',target:'topic',kind:'local'});
  button('Checkout topic').click();
  assert.equal(last().action,'checkout');
  for (const action of ['Apply','Pop','Drop']) {
    button(action).click();
    assert.deepEqual(last(), {type:'action',action:'stash'+action,target:'stash@{0}'});
  }
  byClass('worktree-name').click();
  assert.deepEqual(last(), {type:'worktree',path:'/tmp/tree'});
  for (const [label,action] of [['Update','update'],['Sync','sync'],['Open Submodule Folder','open']]) {
    button(label).click();
    assert.deepEqual(last(), {type:'submodule',action,path:'lib'});
  }
});

const commits = ['abc1234','def5678'].map(hash => ({hash,subject:hash,parents:[]}));
const files = [{path:'test.js',status:'M'}];

test('commit selection, browse, diff, file pages, parent jump and close', () => {
  const { send, button, byClass, last } = graph();
  const hash = commits[0].hash;
  send({type:'state',state:{commits}});
  byClass('commit-main').events.click({});
  assert.equal(last().type,'select');
  const request = last().request;
  send({type:'details',details:{hash,files,parents:['deadbee'],more:true,offset:1}});
  button('Browse Repository at Revision').click();
  assert.deepEqual(last(),{type:'browseRevision',hash});
  byClass('file-row').click();
  assert.deepEqual(last(),{type:'diff',hash,...files[0]});
  for (const previous of [true,false]) {
    byClass('file-page').children[previous ? 0 : 1].click();
    assert.deepEqual(last(),{type:'showAllFiles',request,previous});
  }
  send({type:'detailFiles',hash,files,more:true,fileCount:501});
  byClass('load-remaining').click();
  assert.deepEqual(last(),{type:'showAllFiles',request,previous:false});
  byClass('parent-link').click();
  assert.equal(last().hash,'deadbee');
  byClass('details-close').click();
  assert.ok(!byClass('details-close'));
});

test('shift selection opens multi-file diff and clears comparison', () => {
  const { send, button, byClass, last } = graph();
  send({type:'state',state:{commits}});
  byClass('commit-main').events.click({});
  button('Select def5678').events.click({shiftKey:true});
  const {hash,compare} = last();
  assert.equal(compare,commits[0].hash);
  send({type:'details',details:{hash,files}});
  byClass('multi-diff').click();
  assert.deepEqual(last(),{type:'multiDiff',hash,compare});
  button('Clear comparison').click();
  assert.ok(!byClass('comparison'));
});

test('unified file preview chunk and hunk navigation retain file and request', () => {
  const { send, button, byClass, last } = graph();
  const hash = '0:abc1234', path = files[0].path;
  send({type:'repositories',names:['a','b'],selected:-1});
  send({type:'state',state:{refs:{roots:[{name:'a',refs:['refs/heads/main']}]},commits:[{...commits[0],repo:0,hash}]}});
  button('refs/heads/main').click();
  assert.equal(last().roots[0].branch,'refs/heads/main');
  byClass('commit-main').events.click({});
  const request = last().request;
  send({type:'details',details:{hash,files}});
  byClass('file-row').click();
  assert.deepEqual(last(),{type:'rootPatch',hash,path,request,offset:0});
  send({type:'rootPatch',hash,path,patch:{truncated:true,offset:10,end:20,bytes:50,nextHunk:40}});
  for (const [name,offset] of [['First Chunk',0],['Load Next Chunk',20],['Jump to Next Hunk',40]]) {
    button(name).click();
    assert.deepEqual(last(),{type:'rootPatch',hash,path,request,offset});
  }
});

test('collapsed history loads older rows and retries a failed page', () => {
  const { send, byClass, last } = graph();
  send({type:'state',state:{commits,filters:{collapse:true},hasMore:true}});
  const older = byClass('load-more');
  assert.equal(older.hidden,false);
  older.click();
  assert.equal(last().type,'loadMore');
  assert.ok(older.hidden);
  send({type:'pageError',message:'failed'});
  const retry = byClass('page-retry');
  assert.equal(retry.hidden,false);
  retry.events.click({preventDefault(){}});
  assert.equal(last().loaded,2);
  assert.ok(retry.hidden);
});
