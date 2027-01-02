const report = result => console.log(JSON.stringify(result));
// Run after compilation with node --expose-gc test/benchmarkGraph.cjs.
// Isolated measurement of the service and the disk window, without VS Code.
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const { once } = require('node:events');
const { GitService } = require('../out/src/gitService');
const { GitCursor } = require('../out/src/gitCursor');
const { CommitWindow } = require('../out/src/commitWindow');

const size = 1_000_100;
const limit = 500;
function benchmarkRendering() {
  const { wideGraph } = require('./graphHarness.cjs');
  const start = performance.now();
  const view = wideGraph(250000);
  const layout = performance.now() - start;
  const times = [];
  for (let i = 0; i < 100; i++) {
    const now = performance.now();
    view.scroll(125000 + i);
    times.push(performance.now() - now);
  }
  const stats = view.stats();
  if (stats.rows > 30 || stats.canvases !== 1 || !stats.arcs) throw Error('Virtual rendering invariant failed');
  report({ simulatedCanvas: stats, layoutMs: layout, scrollP95Ms: times.sort((a,b) => a-b)[95] });
}
async function benchmark() {
  benchmarkRendering();
  if (process.argv.includes('--render-only')) return;
  const root = mkdtempSync(join(tmpdir(), 'idea-sprint-'));
  const cursor = new GitCursor(), window = new CommitWindow();
  try {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    git('init', '-qb', 'main');
    const child = spawn('git', ['fast-import', '--quiet'], { cwd: root, stdio: ['pipe', 'ignore', 'inherit'] });
    const done = once(child, 'close');
    for (let i = 0; i < size; i += 100) {
      let data = '';
      for (let j = i; j < i + 100; j++) {
        data += `commit refs/heads/main\ncommitter T <t@example.org> ${1600000000 + j} +0000\ndata ${String(j).length}\n${j}\n\n`;
      }
      if (!child.stdin.write(data)) await once(child.stdin, 'drain');
    }
    child.stdin.end('commit refs/heads/files\ncommitter T <t@example.org> 1602000000 +0000\ndata 4\ntest\n' +
      Array.from({length:10000}, (_,i) => 'M 100644 inline f' + String(i).padStart(5,'0') + '\ndata 1\nx\n').join('') + '\n');
    if ((await done)[0]) throw Error('fast-import failed');
    git('commit-graph', 'write', '--reachable');
    const commits = Number(git('rev-list', '--count', 'main'));
    const tip = git('rev-parse', 'HEAD').trim();
    execFileSync('git', ['update-ref', '--stdin'], { cwd: root,
      input: Array.from({length:10000}, (_,i) => 'create refs/remotes/origin/b' + i + ' ' + tip + '\n').join('') });
    git('pack-refs','--all');
    const remoteRefs = git('for-each-ref','--format=%(refname)','refs/remotes').trim().split('\n').length;
    report({commits, remoteRefs});
    if (commits < 1000000 || remoteRefs < 10000) throw Error('Fixture too small');
    global.gc();
    const baseline = process.memoryUsage().heapUsed;
    let peakHeapDeltaMiB = 0;
    function sampleHeap() {
      peakHeapDeltaMiB = Math.max(peakHeapDeltaMiB, (process.memoryUsage().heapUsed - baseline) / 1048576);
      if (peakHeapDeltaMiB >= 150) throw Error('Graph heap budget exceeded: ' + peakHeapDeltaMiB);
    }
    const service = new GitService(root), signal = new AbortController().signal;
    for (const [phase, budget] of [['cold', 500], ['warm', 150]]) {
      const probe = new GitCursor();
      let last = performance.now(), block = 0;
      const tick = () => {
        const now = performance.now();
        block = Math.max(block, now - last - 1);
        last = now;
      };
      const timer = setInterval(tick, 1);
      const start = last;
      try {
        const page = await service.log({cursor:probe, all:true, skip:0, limit, signal});
        await window.reserve(page, signal);
        const layout = await window.layout(page, true, signal);
        if (layout.rows.length !== limit) throw Error('Incomplete worker layout');
        tick();
        const ms = performance.now() - start;
        sampleHeap();
        report({phase, ms, block, peakHeapDeltaMiB});
        if (page.length !== limit || ms >= budget || block >= 16) throw Error(phase + ' first page gate failed');
      } finally { clearInterval(timer); probe.dispose(); }
    }
    const sidebarStart = performance.now();
    let firstBatch;
    const pin = 'refs/remotes/origin/b1';
    await service.indexedRefs(signal, () => {}, batch => {
      if (firstBatch !== undefined) return;
      firstBatch = performance.now() - sidebarStart;
      if (!batch[0].head || !batch.some(ref => ref.name === pin)) throw Error('Priority refs missing');
    }, [pin]);
    report({firstSidebarBatchMs:firstBatch});
    if (!(firstBatch < 250)) throw Error('Slow first sidebar batch');
    const controller = new AbortController();
    const pending = service.log({all:true, skip:0, limit:size, signal:controller.signal});
    const abortStart = performance.now();
    controller.abort();
    await require('node:assert/strict').rejects(pending, {name:'AbortError'});
    const abortMs = performance.now() - abortStart;
    report({abortMs});
    if (abortMs >= 100) throw Error('Slow abort');
    const files = git('rev-parse', 'files').trim();
    git('branch', '-D', 'files');
    const fileCursor = new GitCursor();
    const pageTimes = [];
    const diffStart = performance.now();
    try {
      for (let offset = 0; offset < 10000; offset += limit) {
        const start = performance.now();
        const page = await service.diff(files, undefined, { signal, patch:false, fileLimit:limit, page:{cursor:fileCursor, offset} });
        pageTimes.push(performance.now() - start);
        if (page.files.length !== limit || !!page.more !== (offset + limit < 10000) ||
            page.files.some((f,i) => f.path !== 'f' + String(offset+i).padStart(5,'0'))) throw Error('Diff gap at ' + offset);
      }
    } finally { fileCursor.dispose(); }
    const diffMs = performance.now() - diffStart;
    if (diffMs > 5000) throw Error('Slow diff pagination ' + diffMs);
    const oldest = git('rev-list', '--max-parents=0', 'main').trim();
    const jump = await service.jumpWindow(oldest, signal);
    if (jump.length !== 1 || jump[0].subject !== '0') throw Error('Deep jump failed');
    execFileSync('git', ['update-ref', '--stdin'], { cwd: root,
      input: Array.from({length: 40000}, (_,i) => 'create refs/remotes/origin/b' + (10000+i) + ' ' + tip + '\n').join('') });
    const startRefs = performance.now();
    const { refs, byHash } = await service.indexedRefs(signal);
    const lookup = performance.now();
    for (let i = 0; i < 100000; i++) {
      if (!(byHash.get(tip)?.length >= 50000) || byHash.has(String(i))) throw Error('Ref index mismatch');
    }
    const lookupMs = performance.now() - lookup;
    report({diffMs, maxDiffPageMs: Math.max(...pageTimes), lookupMs});
    if (lookupMs > 250) throw Error('Slow ref lookup');
    report({ refs: refs.length, refsMs: performance.now() - startRefs });
    let active = [], times = [], max = 0;
    for (let skip = 0; skip < size; skip += limit) {
      const start = performance.now();
      const page = await service.log({ cursor, all: true, skip, limit: limit + 1, signal });
      if (page.length !== Math.min(limit + 1, size - skip) ||
          page.some((c, i) => Number(c.subject) !== size - 1 - skip - i)) throw Error('Gap at ' + skip);
      active.push(...page.slice(0, limit));
      await window.trim(active, signal);
      sampleHeap();
      max = Math.max(max, active.length);
      times.push(performance.now() - start);
      if (times.length === 500 || skip + limit >= size) {
        global.gc?.();
        times.sort((a,b) => a - b);
        report({ skip, p95ms: times[Math.floor(times.length * .95)], max,
          heapMiB: Math.round(process.memoryUsage().heapUsed / 1048576) });
        if (times[Math.floor(times.length * .95)] > 100 || process.memoryUsage().heapUsed > 256 * 1048576)
          throw Error('Page latency or heap budget exceeded');
        times = [];
      }
    }
    active = await window.shift(active, true, signal);
    if (Number(active[0].subject) !== size - 1 - window.offset || max > window.capacity)
      throw Error('Window invariant failed');
  } finally {
    cursor.dispose();
    window.dispose();
    rmSync(root, { recursive: true, force: true });
  }
}
benchmark().then(() => report({passed:true})).catch(error => { report({passed:false,error:String(error)}); process.exitCode = 1; });
