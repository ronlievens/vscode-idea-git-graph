'use strict';
const report = result => console.log(JSON.stringify(result));
// Run the production host services and bundled picker in one standalone Node process.
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, basename } = require('node:path');
const { setup, Node } = require('./graphHarness.cjs');

let children = 0, measured = 0;
const spawn = cp.spawn;
cp.spawn = function(file, ...args) {
  if (/^git(?:\.exe)?$/i.test(basename(file))) children++;
  return spawn.call(this, file, ...args);
};
const { GitService } = require('../out/src/gitService');
const { Shelf } = require('../out/src/shelf');
const { localDirectory } = require('../out/src/changelists');
const { TrackingQueue } = require('../out/src/branchSidebar');

async function measure(label, task) {
  global.gc?.();
  const base = process.memoryUsage();
  const before = children;
  let heap = 0, rss = 0, lag = 0, first;
  let last = performance.now();
  const sample = () => {
    const now = performance.now();
    lag = Math.max(lag, now - last - 5);
    last = now;
    const memory = process.memoryUsage();
    heap = Math.max(heap, memory.heapUsed - base.heapUsed);
    rss = Math.max(rss, memory.rss - base.rss);
  };
  const timer = setInterval(sample, 5);
  const start = performance.now();
  try {
    await task(() => { first ??= performance.now() - start; });
    measured += children - before;
    const elapsed = performance.now() - start;
    sample();
    const mb = bytes => (bytes / 1048576).toFixed(2);
    report({ label, firstUsableMs: +(first ?? elapsed).toFixed(2), totalMs: +elapsed.toFixed(2),
      maxEventLoopDelayMs: +lag.toFixed(2), peakHeapDeltaMiB: mb(heap), peakRSSDeltaMiB: mb(rss),
      gitChildren: children - before });
  } finally { clearInterval(timer); }
}

async function benchmark(root) {
  const run = (...args) => cp.execFileSync('git', args, {cwd:root, encoding:'utf8'}).trim();
  const write = (name,data) => fs.writeFile(join(root,name),data);
  run('init','-q','-b','main');
  run('config','user.name','Benchmark');
  run('config','user.email','benchmark@example.invalid');
  run('config','commit.gpgsign','false');
  const lines = Array.from({length:100000}, (_,i) => 'large text line '+i+'\n');
  await write('large.txt', lines.join(''));
  await write('binary', Buffer.alloc(2**20));
  await write('modified','base');
  run('add','.');
  run('commit','-qm','base');
  const git = new GitService(root);
  const signal = new AbortController().signal;
  await fs.mkdir(join(root,'dirty'));
  for (let i=0; i<10000; i+=100)
    await Promise.all(Array.from({length:100}, (_,j) => write('dirty/'+(i+j),'new')));
  await write('modified','changed');
  await measure('porcelain v2 / 10,001 paths', async () => {
    const entries = await git.status(true,signal);
    assert.equal(entries.length,10001);
    assert.equal(entries.filter(entry => entry.index === '?').length,10000);
  });
  await fs.rm(join(root,'dirty'),{recursive:true});
  lines[10] = 'first change\n';
  lines[90000] = 'second change\n';
  await write('large.txt',lines.join(''));
  const binary = Buffer.alloc(2**20, 42);
  binary[0] = 0;
  await write('binary',binary);
  const shelf = await Shelf.open(git,await localDirectory(git));
  await measure('shelf / two text hunks and binary', async ready => {
    const entry = await shelf.create('benchmark',['large.txt','binary'],signal);
    ready();
    assert.equal((await shelf.hunkChoices(entry,'large.txt')).length,2);
    await shelf.restoreHunks(entry,'large.txt',[0],signal);
    const text = await fs.readFile(join(root,'large.txt'),'utf8');
    assert.ok(text.includes('first change') && !text.includes('second change'));
    await shelf.unshelve(entry.id,['binary'],true,signal);
    assert.deepEqual(await fs.readFile(join(root,'binary')),binary);
  });

  const local = Array.from({length:50001}, (_,i) => 'topic/'+String(i).padStart(5,'0'));
  const allowed = new Set(local.map(name => 'refs/heads/'+name));
  // Materialize the visible subset in Git. The webview receives the entire index.
  for (const name of local.slice(0,40)) run('branch','--track',name,'main');
  let sidebar;
  class IntersectionObserver {
    constructor(callback) { sidebar = callback; }
    observe() {}
    disconnect() {}
  }
  const {send,byClass,messages} = setup({IntersectionObserver,setTimeout,clearTimeout},class extends Node { focus() {} });
  await measure('Alt+B / 50,001 indexed refs', async ready => {
    send({type:'init',refs:{local,tracked:local,trackingGeneration:1}});
    send({type:'quickSelectBranch'});
    const input = byClass('branch-input');
    const list = byClass('branch-results');
    assert.equal(list.children.length,30);
    ready();
    input.value = 'topic/50000';
    input.events.input();
    assert.equal(list.children.length,1);
    assert.equal(list.firstChild.firstChild.textContent,input.value);
    input.value = 'tpc000';
    input.events.input();
    assert.ok(list.children.length > 0 && list.children.length <= 30);
    input.value = 'topic/000';
    input.events.input();
    assert.ok(!messages.some(m => m.type === 'trackVisible'));
    sidebar(local.slice(0,30).map((name,i) => ({
      target: {dataset: {track:'refs/heads/'+name}}, isIntersecting:i<8
    })));
  });
  const requests = messages.filter(m => m.type === 'trackVisible');
  assert.equal(requests.length,1);
  assert.deepEqual([...requests[0].names],local.slice(0,8).map(name => 'refs/heads/'+name));
  await measure('visible tracking / stale generation cancellation', async ready => {
    const queue = new TrackingQueue();
    let generation = 1;
    const walked = [];
    const published = [];
    const enqueue = (names,id) => queue.enqueue(signal, () => generation === id, names, allowed, batch => {
      assert.ok(batch.length <= 32);
      walked.push(...batch);
      return git.branchTracking(signal,batch);
    }, counts => { ready(); published.push(...counts); });
    const before = children;
    const visible = requests[0].names;
    await enqueue(visible,1);
    assert.deepEqual(walked,[...visible]);
    assert.equal(published.length,8);
    assert.equal(children-before,1);
    const next = local.slice(8,40).map(name => 'refs/heads/'+name);
    const active = enqueue(next,1);
    const stale = enqueue(visible,1);
    await Promise.resolve();
    generation++;
    await Promise.all([active,stale]);
    assert.equal(published.length,8);
    assert.deepEqual(walked,[...visible,...next]);
    assert.equal(children-before,2);
  });
  report({measured});
}

(async () => {
  const root = await fs.mkdtemp(join(tmpdir(),'idea-graph-benchmark-'));
  try { await benchmark(root); }
  finally {
    cp.spawn = spawn;
    await fs.rm(root,{recursive:true,force:true});
  }
})().catch(error => { report({passed:false,error:String(error)}); process.exitCode = 1; });
