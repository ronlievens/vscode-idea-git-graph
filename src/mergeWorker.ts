import { parentPort, workerData } from 'node:worker_threads';
import { tokenizeMerge } from './mergeTokens';

const { texts, scope, paths, theme, rules } = workerData;
void tokenizeMerge(texts, scope, paths, theme, rules).then(
  highlight => parentPort!.postMessage(highlight),
  () => parentPort!.postMessage(undefined)
);
