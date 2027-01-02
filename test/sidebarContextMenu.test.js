const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const { setup, Node } = require('./graphHarness.cjs');
const { parseGraphMessage } = require('../out/src/graphMessages');

const repoPath = '/work/project';
const local = 'feature/next', remote = 'origin/' + local, tag = 'v1.5.0';
const common = {
  'Checkout...': 'checkout', 'Compare with Current': 'compareCurrent',
  'Merge into Current...': 'merge', 'Rebase Current onto Here...': 'rebase',
  'Create Branch...': 'createBranch', 'Pin Branch': 'pinBranch',
  'Review Branch / Compare with Base': 'reviewBranch', 'Open PR Ref in Worktree': 'openReviewWorktree'
};
const menus = [
  ['local', local, 'refs/heads/' + local, { ...common, 'Rename Branch...': 'renameBranch',
    'Push...': 'pushDialog', 'Push (Force)...': 'pushForce', 'Delete Branch...': 'deleteBranch' }],
  ['remote', remote, 'refs/remotes/' + remote, { ...common, Fetch: 'fetch', 'Pull...': 'pull',
    'Push...': 'push', 'Delete Remote Branch...': 'deleteRemoteBranch' }],
  ['tags', tag, 'refs/tags/' + tag, { 'Checkout...': 'checkout', 'Create Branch...': 'createBranch',
    'Push Tag...': 'pushTag', 'Delete Tag...': 'deleteTag', 'Delete Remote Tag...': 'deleteRemoteTag' }]
];

function host() {
  const commands = new Map(), calls = [];
  const refs = menus.map(([, , name]) => ({ name }));
  const vscode = {
    workspace: { isTrusted: true },
    window: { showInputBox: async ({ value }) => { calls.push(['renameBranch', value]); } },
    commands: {
      registerCommand: (id, handler) => commands.set(id, handler),
      executeCommand: (id, data) => commands.get(id)(data)
    }
  };
  const load = Module._load;
  try {
    Module._load = function (id, ...args) {
      if (id === 'vscode') return vscode;
      if (id === '../pushDialog') return { showPushDialog: gitPush };
      if (id === '../refActions') return { createRefActions: () => ({ run: (...args) => calls.push(args) }) };
      return load.call(this, id, ...args);
    };
    function gitPush(git, refresh, target) { calls.push(['pushDialog', target]); }
    const { registerGraphCommands, routeSidebarCommand } = require('../out/src/commands/graph');
    commands.set('ideaGitGraph.review.branch', data => calls.push(['reviewBranch', data.repoPath, data.kind, data.target]));
    commands.set('ideaGitGraph.review.openWorktree', data => calls.push(['openReviewWorktree', data.repoPath, data.kind, data.target]));
    registerGraphCommands({
      panelDisposables: [], refs, service: { repository: repoPath }, selectedRepository: { rootUri: { fsPath: repoPath } },
      pins: { update: (ref, value) => calls.push([value ? 'pinBranch' : 'unpinBranch', ref]), visible: () => [] },
      send() {}, pushForce: (repo, target) => calls.push(['pushForce', target]),
      handleMessage(raw) {
        const message = parseGraphMessage(raw);
        calls.push([message.action ?? message.type, message.target, ...(message.kind ? [message.kind] : [])]);
      }
    });
    return { calls, route: raw => routeSidebarCommand(raw, repoPath, refs) };
  } finally { Module._load = load; }
}

class Element extends Node {
  contains(target) { return this === target || this.children.some(child => child.contains(target)); }
  focus() {}
}

const { route, calls } = host();
for (const [kind, target, ref, actions] of menus) test(kind + ' sidebar routes every item before dismissal', async () => {
  const { send, window, body, messages, byClass, all } = setup(undefined, Element);
  send({ type: 'init', repoPath, refs: { local: [local], remote: [remote], tags: [tag], tracked: [local] } });
  const row = all().find(node => node.classList.contains('ref-row') &&
    JSON.parse(node.attributes['data-vscode-context']).target === target);
  for (const [label, action] of Object.entries(actions)) {
    row.events.contextmenu({ clientX: 20, clientY: 30, preventDefault() {}, stopPropagation() {} });
    const menu = byClass('branch-menu');
    const buttons = menu.children.filter(item => item.tag === 'button');
    assert.deepEqual(buttons.map(item => item.textContent).sort(), Object.keys(actions).sort());
    const before = messages.length;
    const expected = { type: 'sidebarCommand', repoPath, kind, target, action };
    menu.remove = () => {
      assert.deepEqual(messages.slice(before).map(value => ({ ...value })), [expected]);
      body.children.splice(body.children.indexOf(menu), 1);
    };
    function press(node) {
      window.pointerdown({ target: node });
      let prevented = false;
      menu.events.mousedown({ target: node, button: 0, preventDefault() { prevented = true; } });
      assert.ok(prevented);
      menu.events.focusout({ relatedTarget: null });
      assert.equal(byClass('branch-menu'), menu);
    }
    if (kind === 'local') {
      send({ type: 'tracking', counts: [{ ref, upstream: remote, behind: 0, ahead: 2 }] });
      assert.equal(menu.firstChild.textContent, remote + ' ↙ 0 / ↗ 2');
      press(menu.firstChild);
      menu.firstChild.events.click?.();
      assert.equal(messages.length, before);
    }
    const item = buttons.find(button => button.textContent === label);
    press(item);
    item.click();
    assert.equal(byClass('branch-menu'), undefined);
    await route(messages.at(-1));
    let result = [action, target];
    if (['compareCurrent', 'checkout'].includes(action)) result.push(kind);
    if (['merge', 'rebase', 'createBranch', 'pinBranch'].includes(action)) result = [action, ref];
    if (['reviewBranch', 'openReviewWorktree'].includes(action)) result = [action, repoPath, kind, target];
    if (['fetch', 'pull', 'push'].includes(action)) result = [action + 'RemoteBranch', target];
    assert.deepEqual(calls.splice(0), [result]);
    await route({ ...expected, repoPath: '/other' });
    await route({ ...expected, target: 'missing' });
    assert.deepEqual(calls, []);
  }
});

test('pinned branch can be dismissed or unpinned without dispatching twice', async () => {
  const { send, window, body, messages, byClass } = setup(undefined, Element);
  const ref = 'refs/heads/' + local;
  send({ type: 'init', repoPath, refs: { local: [local], remote: [], tags: [], pinned: [ref] } });
  const row = byClass('ref-row');
  function open() {
    row.events.contextmenu({ clientX: 10, clientY: 10, preventDefault() {}, stopPropagation() {} });
    const menu = byClass('branch-menu');
    menu.remove = () => body.children.splice(body.children.indexOf(menu), 1);
    return menu.children.find(item => item.textContent === 'Unpin Branch');
  }
  const before = messages.length;
  const stale = open();
  window.pointerdown({ target: body });
  assert.equal(byClass('branch-menu'), undefined);
  const item = open();
  stale.click();
  item.click();
  item.click();
  assert.equal(messages.length, before + 1);
  assert.deepEqual({ ...messages.at(-1) }, { type: 'sidebarCommand', repoPath, kind: 'local', target: local, action: 'unpinBranch' });
  await route(messages.at(-1));
  assert.deepEqual(calls.splice(0), [['unpinBranch', ref]]);
});

test('branch menu shares one focus highlight between pointer and arrow keys', () => {
  let focused;
  class Focusable extends Element {
    focus() { focused = this; }
  }
  const { send, byClass } = setup(undefined, Focusable);
  send({ type: 'init', repoPath, refs: { local: [local], remote: [], tags: [], tracked: [local] } });
  byClass('ref-row').events.contextmenu({ clientX: 20, clientY: 30, preventDefault() {}, stopPropagation() {} });
  const menu = byClass('branch-menu');
  const buttons = menu.children.filter(item => item.tag === 'button');
  const rename = buttons.find(item => item.textContent === 'Rename Branch...');
  const arrow = key => menu.events.keydown({ key, target: focused, preventDefault() {}, stopPropagation() {} });
  assert.equal(focused, menu);
  buttons[0].events.mouseenter();
  assert.equal(focused, buttons[0]);
  rename.events.mouseenter();
  assert.equal(focused, rename);
  arrow('ArrowDown');
  assert.equal(focused.textContent, 'Pin Branch');
  rename.events.mousemove();
  assert.equal(focused, rename);
  rename.events.mouseleave();
  assert.equal(focused, menu);
  arrow('ArrowUp');
  assert.equal(focused, buttons.at(-1));
  menu.events.mouseleave();
  assert.equal(focused, menu);
  arrow('ArrowDown');
  assert.equal(focused, buttons[0]);
});
