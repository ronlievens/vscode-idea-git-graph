const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { commitViewHtml } = require('../out/src/commitViewHtml');

test('Changes Plus orders the composer, split button, options and file list', () => {
  const html = commitViewHtml({ asWebviewUri: () => 'icons' }, {});
  const positions = ['message','history','options','commit','more','drawer','files'].map(id => html.indexOf('id="' + id + '"'));
  assert.ok(positions.every((p,i) => p >= 0 && (!i || p > positions[i-1])));
  assert.ok(html.includes('Message (Ctrl+Enter to commit)'));
});

test('Changes Plus derives colors and text sizes from the webview theme', () => {
  const html = commitViewHtml({ asWebviewUri: () => 'icons' }, {});
  const css = html.match(/<style[^>]*>([\s\S]*?)<\/style>/)[1];
  assert.doesNotMatch(css, /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?)\s*\(/i);
  assert.doesNotMatch(css, /font-size:\s*[\d.]+px/i);
  for (const token of ['font-family', 'font-size', 'input-placeholderForeground', 'focusBorder', 'button-separator']) {
    assert.ok(css.includes('var(--vscode-' + token + ')'), token);
  }
  const rules = css.split('}');
  for (const selector of ['.row', 'summary']) {
    assert.ok(rules.some(rule => rule.includes(selector) && rule.includes(':focus-within') &&
      rule.includes('--vscode-list-activeSelectionBackground') && rule.includes('--vscode-list-activeSelectionForeground')),
      selector + ' uses matching selection colors on focus');
  }
});

function webview() {
  class Node {
    children = [];
    hidden = false;
    disabled = false;
    get lastElementChild() { return this.children.at(-1); }
    insertBefore(item, ref) { this.children.splice(this.children.indexOf(ref), 0, item); }
    attributes = {};
    value = '';
    append(...items) { this.children.push(...items); }
    replaceChildren(...items) { this.children = items; }
    descendants() { return this.children.flatMap(child => [child, ...child.descendants()]); }
    setAttribute(key, value) { this.attributes[key] = value; }
    focus() { document.activeElement = this; }
    click() { if (!this.disabled) this.onclick(); }
    querySelectorAll(selector) {
      if (selector === '[data-key]') return [toggle];
      return [nodes.push, nodes.sync, toggle, nodes.pushOnly, nodes.pullOnly, nodes.createPatch, nodes.stash].filter(item => !item.disabled);
    }
    querySelector(selector) {
      if (selector.startsWith('.problem')) return this.children.find(n => n.className.startsWith('problem-'));
      return this.querySelectorAll(selector)[0];
    }
  }
  const html = commitViewHtml({ asWebviewUri: () => 'icons' }, {});
  const nodes = Object.fromEntries([...html.matchAll(/\bid="(\w+)"/g)].map(([,id]) => [id, Object.assign(new Node(), {id})]));
  const toggle = Object.assign(new Node(), {dataset:{key:'amend'}});
  nodes.drawer.hidden = nodes.menu.hidden = true;
  nodes.amend.type = 'checkbox';
  const document = {
    scrollingElement: { scrollTop: 0 }, getElementById: id => nodes[id], createElement: tag => Object.assign(new Node(), {tag}), createDocumentFragment: () => new Node(),
    querySelector: () => new Node(), querySelectorAll: selector => selector.startsWith('#drawer') ? [nodes.amend]
      : [...Object.values(nodes), ...nodes.files.descendants().filter(node => node.tag === 'button')],
    addEventListener() {}
  };
  const sent = [];
  let receive;
  const window = { addEventListener: (_,fn) => {receive = fn;} };
  vm.runInNewContext(html.match(/<script[^>]*>([\s\S]*?)<\/script>/)[1], {
    navigator:{platform:'MacIntel'}, document, window, Option: class {}, acquireVsCodeApi: () => ({postMessage: msg => sent.push(msg)})
  });
  const update = data => receive({data:{root:'/repo', repositories:['/repo'], branch:'main', options:{amend:false}, files:[], ...data}});
  return {html, nodes, toggle, document, sent, receive, update};
}

test('Changes Plus shows a themed 2px progress bar and locks commit and bulk actions only while loading', () => {
  const {html, nodes, update, sent} = webview();
  assert.match(html, /<div id="progress"[^>]*role="progressbar"[^>]* hidden>/);
  const track = html.match(/#progress\s*\{([^}]+)\}/)[1];
  assert.match(track, /position:\s*fixed/);
  assert.match(track, /top:\s*0\b/);
  assert.match(track, /height:\s*2px/);
  const indicator = html.match(/#progress::before\s*\{([^}]+)\}/)[1];
  assert.match(indicator, /background:\s*var\(--vscode-progressBar-background\);/);
  assert.match(indicator, /animation:[^;]*infinite/);
  const files = [{path:'src/file', status:'M', staged:true}, {path:'src/new', status:'?', staged:false}];
  for (const [tree, isLoading] of [[false,false], [false,true], [true,true], [true,false]]) {
    update({files, tree, isLoading});
    assert.equal(nodes.progress.hidden, !isLoading);
    const bulk = nodes.files.descendants().filter(node => node.className === 'bulk');
    assert.equal(bulk.length, tree ? 4 : 2);
    for (const button of [nodes.commit, nodes.more, nodes.push, nodes.sync, ...bulk.flatMap(group => group.children)]) {
      assert.equal(button.disabled, isLoading, button.title);
    }
    if (isLoading) {
      const before = sent.length;
      nodes.message.onkeydown({key:'Enter', ctrlKey:true, preventDefault(){}});
      assert.equal(sent.length, before);
    }
  }
});

test('Changes Plus selects Commit or Amend before Publish Branch and Sync Changes', () => {
  const {nodes, update, sent} = webview();
  for (const staged of [true, false]) {
    update({files:[{path:'file', status:'M', staged}], upstream:staged, ahead:1, message:''});
    assert.equal(nodes.verb.textContent, 'Commit');
    assert.equal(nodes.primaryIcon.className, 'codicon codicon-check');
    assert.equal(nodes.commit.disabled, false);
    assert.equal(nodes.more.hidden, false);
    assert.equal(nodes.more.disabled, false);
    assert.equal(nodes.commitActions.hidden, false);
    nodes.more.click();
    nodes.createPatch.click();
    assert.equal(nodes.menu.hidden, true);
    assert.deepEqual({...sent.at(-1)}, {type:"createPatch", root:"/repo"});
    nodes.more.click();
    nodes.stash.click();
    assert.equal(nodes.menu.hidden, true);
    assert.deepEqual({...sent.at(-1)}, {type:"stash", root:"/repo"});
  }
  update({options:{amend:true}});
  assert.equal(nodes.verb.textContent, 'Amend');
  assert.equal(nodes.commit.disabled, false);
  assert.equal(nodes.more.disabled, false);
  nodes.commit.click();
  assert.equal(sent.at(-1).type, 'commit');
  nodes.amend.checked = false;
  nodes.amend.oninput();
  assert.equal(nodes.verb.textContent, 'Publish Branch');
  assert.equal(nodes.primaryIcon.className, 'codicon codicon-cloud-upload');
  assert.equal(nodes.more.hidden, false);
  assert.equal(nodes.more.disabled, false);
  for (const type of ['createPatch', 'stash']) {
    nodes.more.click();
    assert.equal(nodes.menu.hidden, false);
    nodes[type].click();
    assert.deepEqual({...sent.at(-1)}, {type, root:'/repo'});
  }
  assert.equal(nodes.commit.disabled, false);
  nodes.commit.click();
  assert.deepEqual({...sent.at(-1)}, {type:'publish', root:'/repo', branch:'main'});
  update({upstream:true, ahead:1, options:{amend:true}});
  assert.equal(nodes.verb.textContent, 'Amend');
});

test('Sync Changes updates counters on a clean tree and offers standalone Push and Pull', () => {
  const {nodes, update, sent, document} = webview();
  for (const [ahead,behind,label] of [[1,0,'1↑'],[0,2,'2↓'],[1,2,'1↑ 2↓']]) {
    update({upstream:true, ahead, behind});
    assert.equal(nodes.verb.textContent, 'Sync Changes ' + label);
    assert.equal(nodes.primaryIcon.className, 'codicon codicon-sync');
    assert.equal(nodes.commit.disabled, false);
    assert.equal(nodes.more.hidden, false);
    assert.equal(nodes.commitActions.hidden, true);
    assert.equal(nodes.syncActions.hidden, false);
  }
  nodes.commit.click();
  assert.deepEqual({...sent.at(-1)}, {type:'sync', root:'/repo', branch:'main'});
  for (const action of ['push','pull']) {
    nodes.more.click();
    assert.equal(document.activeElement, nodes.pushOnly);
    nodes[action + 'Only'].click();
    assert.deepEqual({...sent.at(-1)}, {type:action, root:'/repo', branch:'main'});
    assert.equal(nodes.menu.hidden, true);
  }
  nodes.more.click();
  update({upstream:true, ahead:1, isLoading:true});
  assert.equal(nodes.menu.hidden, true);
  assert.equal(nodes.commit.disabled, true);
  assert.equal(nodes.more.disabled, true);
  update({upstream:true, ahead:1, isLoading:false});
  const before = sent.length;
  nodes.message.onkeydown({key:'Enter',metaKey:true,preventDefault(){}});
  assert.equal(sent.length, before);
});

test('a clean up-to-date branch keeps the secondary menu available even with a draft', () => {
  const {nodes, update} = webview();
  update({upstream:true, ahead:0, behind:0});
  assert.equal(nodes.verb.textContent, 'Commit');
  assert.equal(nodes.commit.disabled, true);
  assert.equal(nodes.more.disabled, false);
  nodes.more.click();
  assert.equal(nodes.menu.hidden, false);
  nodes.message.value = 'draft';
  nodes.message.oninput();
  assert.equal(nodes.commit.disabled, true);
  assert.equal(nodes.more.disabled, false);
  update({branch:undefined, message:''});
  assert.equal(nodes.verb.textContent, 'Commit');
  assert.equal(nodes.commit.disabled, true);
  assert.equal(nodes.more.disabled, false);
});

test('clearing a draft keeps commit actions enabled until changes disappear or the view is busy', () => {
  const {nodes, update, sent} = webview();
  const files = [{path:'file', status:'M', staged:true}];
  update({files, message:'draft'});
  nodes.message.value = '   ';
  nodes.message.oninput();
  assert.equal(nodes.commit.disabled, false);
  assert.equal(nodes.more.disabled, false);
  nodes.more.click();
  nodes.push.click();
  assert.equal(sent.at(-1).type, 'commit');
  assert.equal(sent.at(-1).push, true);
  assert.equal(sent.at(-1).message, '   ');
  for (const state of [{files, isLoading:true}, {files:[], upstream:true}]) {
    update({files});
    nodes.more.click();
    assert.equal(nodes.menu.hidden, false);
    update(state);
    assert.equal(nodes.commit.disabled, true);
    assert.equal(nodes.more.disabled, !!state.isLoading);
    assert.equal(nodes.menu.hidden, true);
    assert.equal(nodes.more.attributes['aria-expanded'], 'false');
  }
});

test('split menu shares Amend, keeps staged and unstaged actions separate and sends the selected action', () => {
  const {nodes, toggle, document, sent, receive} = webview();
  const files = [{path:'src/file.c',status:'M',staged:true},{path:'new.h',status:'?',staged:false}];
  receive({data:{branch:'feature/test',root:'/repo',repositories:['/repo'],message:'test',options:{amend:false},files}});
  assert.equal(nodes.message.placeholder,'Message (⌘Enter to commit on "feature/test")');
  const [staged, changes] = nodes.files.children[0].children;
  assert.equal(staged.children[0].children[1].textContent,'Staged Changes');
  assert.equal(changes.children[0].children.at(-1).textContent,'1');
  function checkActions(section, folder, titles, actions) {
    const buttons = section.children[0].children.at(folder ? -1 : -2).children;
    assert.deepEqual(buttons.map(b => b.title), titles);
    buttons.forEach((button,i) => {
      let prevented = false;
      button.onclick({preventDefault() { prevented = true; }, stopPropagation() {}});
      assert.ok(prevented);
      if (actions[i] === 'openChanges') {
        assert.match(button.className, /\bcodicon-diff-multiple\b/);
        assert.equal(button.attributes['aria-label'], 'Open Changes');
        assert.deepEqual({...sent.at(-1)}, {type:'openChanges', root:'/repo', staged:section === staged});
      } else {
        assert.deepEqual({...sent.at(-1)}, {type:'bulk', root:'/repo', action:actions[i], folder});
      }
    });
  }
  checkActions(staged, '', ['Open Changes','Unstage All Changes'], ['openChanges','unstage']);
  checkActions(changes, '', ['Open Changes','Discard All Changes','Stage All Changes'], ['openChanges','discard','stage']);
  const stagedFile = staged.children[1].children[0];
  const untracked = changes.children[1].children[0];
  assert.equal(stagedFile.children[0].children[0].textContent,'C');
  assert.equal(untracked.children[0].children[0].textContent,'H');
  assert.equal(untracked.children[0].children[1].className,'name');
  assert.equal(untracked.children.at(-1).textContent,'U');
  stagedFile.children.at(-2).click();
  assert.equal(sent.at(-1).type,'unstage');
  untracked.children.at(-2).click();
  assert.equal(sent.at(-1).type,'stage');
  nodes.commit.click();
  assert.equal(sent.at(-1).type,'commit');
  receive({data:{root:'/repo',repositories:['/repo'],tree:true,options:{},files}});
  assert.equal(nodes.files.children[0].children[0].children[1].children[0].className,'folder');
  checkActions(nodes.files.children[0].children[0].children[1].children[0], 'src', ['Unstage Changes'], ['unstage']);
  receive({data:{root:'/repo',repositories:['/repo'],tree:true,options:{},files:[files[0],{...files[1],path:'src/lib/new.h'}]}});
  const src = nodes.files.children[0].children[1].children[1].children[0];
  checkActions(src.children[1].children[0], 'src/lib', ['Discard Changes','Stage Changes'], ['discard','stage']);
  nodes.options.click();
  assert.equal(nodes.drawer.hidden,false);
  nodes.more.click();
  assert.equal(document.activeElement,nodes.push);
  nodes.menu.onkeydown({key:'ArrowDown',preventDefault(){}});
  assert.equal(document.activeElement,nodes.sync);
  toggle.click();
  assert.equal(nodes.amend.checked,true);
  assert.equal(nodes.verb.textContent,'Amend');
  assert.equal(sent.at(-1).key,'amend');
  assert.equal(nodes.menu.hidden,true);
  for (const id of ['push','sync']) {
    nodes.more.click();
    nodes[id].click();
    assert.equal(sent.at(-1)[id],true);
    assert.deepEqual([...sent.at(-1).paths],['src/file.c']);
  }
  nodes.message.onkeydown({key:'Enter',metaKey:true,preventDefault(){}});
  assert.equal(sent.at(-1).type,'commit');
  assert.equal(sent.at(-1).sync,false);
  assert.equal(sent.at(-1).push,false);
  function groupTitles(files) {
    receive({data:{root:'/repo',repositories:['/repo'],options:{},files}});
    return nodes.files.children[0].children.map(group => group.children[0].children[1].textContent);
  }
  assert.deepEqual(groupTitles([files[0]]), ['Staged Changes']);
  assert.deepEqual(groupTitles([files[1]]), ['Changes']);
  assert.deepEqual(groupTitles([]), []);
});

test('Changes Plus refreshes themed icons and problem badges without a Git change', () => {
  const {nodes, receive} = webview();
  const file = {path:'src/file.ts',status:'M',staged:false};
  const data = {root:'/repo',repositories:['/repo'],tree:true,options:{},files:[file]};
  receive({data});
  receive({data:{...data, files:[{...file,icon:'file.svg',severity:2,problems:1}],
    folders:{'false/src':{icon:'folder.svg',severity:2}}}});
  const folder = nodes.files.children[0].children[0].children[1].children[0];
  assert.equal(folder.children[0].children[1].src,'folder.svg');
  assert.equal(folder.children[0].children.at(-1).textContent,'●');
  const row = folder.children[1].children[0];
  assert.equal(row.children[0].children[0].src,'file.svg');
  assert.equal(row.children.at(-2).textContent,'1,');
  assert.equal(row.children.at(-1).textContent,'M');
});

test('branch and badge patches preserve rows, draft selection and scroll', () => {
  const { nodes, document, receive, update } = webview();
  const files = [true, false].map(staged => ({path:'a', status:'M', staged}));
  update({files});
  const rows = nodes.files.descendants().filter(n => n.className === 'row');
  nodes.message.focus();
  nodes.message.value = 'draft';
  nodes.message.selectionStart = 2;
  document.scrollingElement.scrollTop = 90;
  receive({data:{type:'updateState', root:'/repo', repositories:['/repo'], branch:'next', options:{}}});
  receive({data:{type:'updateState', root:'/repo', badges:[{path:'a',severity:2,problems:3}]}});
  assert.equal(rows.length, 2);
  for (const row of rows) {
    assert.ok(nodes.files.descendants().includes(row));
    assert.equal(row.children.at(-2).textContent, '3,');
  }
  update({files:[...files, {path:'b',status:'?',staged:false}]});
  assert.equal(document.activeElement, nodes.message);
  assert.equal(nodes.message.value, 'draft');
  assert.equal(nodes.message.selectionStart, 2);
  assert.equal(document.scrollingElement.scrollTop, 90);
});
