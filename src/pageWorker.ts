import { prepareLayout } from './laneLayout';
import { Worker, parentPort, workerData } from 'node:worker_threads';
import { join } from 'node:path';

type Input = { measure: unknown[] } | unknown[] | string |
  { commits: unknown[]; collapse: boolean } |
  { diff: string; byteThreshold?: number };

export function parseDiffRows(patch: string) {
  let oldNumber = 0, newNumber = 0, inHunk = false;
  let removed: unknown[] = [], added: unknown[] = [];
  const rows: unknown[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(removed.length, added.length); i++)
      rows.push({ left: removed[i], right: added[i], changed: true });
    removed = []; added = [];
  };
  for (const line of patch.split('\n')) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (header) {
      flush();
      inHunk = true;
      oldNumber = Number(header[1]);
      newNumber = Number(header[2]);
    } else if (inHunk && line.startsWith('-')) {
      removed.push({ number: oldNumber++, text: line.slice(1) });
    } else if (inHunk && line.startsWith('+')) {
      added.push({ number: newNumber++, text: line.slice(1) });
    } else if (inHunk && line.startsWith(' ')) {
      flush();
      const left = { number: oldNumber++, text: line.slice(1) };
      const right = { number: newNumber++, text: line.slice(1) };
      rows.push({ left, right });
    }
  }
  flush();
  return { rows, truncated: patch.endsWith('\n[Diff truncated]') };
}

function convert(value: Input) {
  if (typeof value === 'object' && 'diff' in value) return parseDiffRows(value.diff);
  if (typeof value === 'object' && 'measure' in value) return 4 * Buffer.byteLength(JSON.stringify(value.measure));
  if (typeof value !== 'string' && !Array.isArray(value)) return prepareLayout(value.commits, value.collapse);
  return typeof value === 'string' ? JSON.parse(value) : value.map(row => JSON.stringify(row));
}

if (workerData === 'commit-pages') {
  parentPort!.on('message', value => parentPort!.postMessage(convert(value)));
}

// CommitWindow serializes disk operations. Give each window its own codec
// so cancellation cannot interrupt a different window.
export class PageWorker {
  private worker?: Worker;
  private unavailable = false;
  private tail = Promise.resolve();
  private closed = false;

  convert<T>(value: Input, signal?: AbortSignal): Promise<T> {
    const job = this.tail.then(() => this.run<T>(value, signal));
    this.tail = job.then(() => {}, () => {});
    return job;
  }

  private async run<T>(value: Input, signal?: AbortSignal): Promise<T> {
    signal?.throwIfAborted();
    if (this.closed) throw Error('History closed');
    if (!this.unavailable) {
      try {
        const worker = this.worker ??= new Worker(join(__dirname, 'pageWorker.js'), { workerData: 'commit-pages' });
        return await new Promise<T>((resolve, reject) => {
          const finish = () => {
            worker.off('message', success).off('error', fail).off('exit', fail);
            signal?.removeEventListener('abort', abort);
            worker.unref();
          };
          const success = (data: T) => { finish(); resolve(data); };
          const fail = (error: unknown) => { finish(); reject(error); };
          const abort = () => { void worker.terminate(); };
          worker.ref(); worker.once('message', success).once('error', fail).once('exit', fail);
          signal?.addEventListener('abort', abort, { once: true });
          try { worker.postMessage(value); } catch (error) { fail(error); }
        });
      } catch {
        void this.worker?.terminate();
        this.worker = undefined;
        signal?.throwIfAborted();
        if (this.closed) throw Error('History closed');
        this.unavailable = true;
      }
    }
    return convert(value);
  }

  dispose() {
    this.closed = true;
    void this.worker?.terminate();
  }
}
