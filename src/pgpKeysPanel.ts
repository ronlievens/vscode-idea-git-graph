import type * as vscode from 'vscode';
import { errorMessage } from './gitApi';
import { GpgMissingError, gpgMissingMessage, isKeyId, readKeyring } from './keyImport';
import { KeyScan, scanRepository } from './keyScan';
import { deletePublicKey, importKeyWorkflow, KeyMessage, revokeTrustWorkflow, trustKeyWorkflow } from './keyWorkflows';

export function createPgpKeysPanel(api: typeof vscode, context: vscode.ExtensionContext, repository: string,
  notify: (message: KeyMessage) => PromiseLike<unknown>) {
  const media = api.Uri.joinPath(context.extensionUri, 'media');
  const panel = api.window.createWebviewPanel('ideaGitGraph.pgpKeys', 'PGP Keys', api.ViewColumn.Active, {
    enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media]
  });
  const view = panel.webview;
  const asset = (name: string) => view.asWebviewUri(api.Uri.joinPath(media, name));
  let controller: AbortController | undefined;
  let refreshId = 0;
  let loaded = false;
  let disposed = false;
  let busy = false;
  let external = new Set<string>();
  let discovered = new Set<string>();
  let localIds = new Set<string>();
  const post = (message: object) => { if (!disposed) void view.postMessage(message); };

  function stopScan() {
    controller?.abort();
    controller = undefined;
  }

  async function refresh() {
    if (disposed || !api.workspace.isTrusted) return;
    stopScan();
    const id = ++refreshId;
    loaded = false;
    discovered.clear();
    external.clear();
    localIds.clear();
    post({ type: 'start', repository });

    try {
      const ring = await readKeyring(repository);
      if (disposed || id !== refreshId) return;
      if (!ring.available) {
        post({ type: 'unavailable', message: gpgMissingMessage });
        return;
      }
      localIds = ring.localIds;
      external = new Set(ring.keys.map(key => key.fingerprint));
      loaded = true;
      post({ type: 'external', keys: ring.keys });
    } catch (error) {
      if (id === refreshId) post({ type: 'unavailable', message: errorMessage(error) });
    }
  }

  async function startScan() {
    if (!loaded || controller) return;
    controller = new AbortController();
    const { signal } = controller;
    discovered.clear();
    post({ type: 'scanStarted' });
    function update(scan: KeyScan, done: boolean) {
      if (signal.aborted) return;
      discovered = new Set(scan.keys.keys());
      const keys = [...scan.keys.values()].map(key => ({ ...key, canImport: !localIds.has(key.keyId) }));
      post({ type: 'scan', keys, commits: scan.commits, tags: scan.tags, done });
    }
    try {
      update(await scanRepository(repository, signal, scan => update(scan, false)), true);
    } catch (error) {
      if (!signal.aborted) {
        stopScan();
        post({ type: 'scan', done: true, error: errorMessage(error) });
      }
    } finally {
      if (controller?.signal === signal) controller = undefined;
    }
  }

  panel.onDidDispose(() => { disposed = true; stopScan(); });
  view.onDidReceiveMessage(async message => {
    if (!message || disposed) return;
    if (message.type === 'stopScan' && controller) {
      stopScan();
      post({ type: 'scanCancelled' });
      return;
    }
    if (!api.workspace.isTrusted || busy) return;
    if (message.type === 'ready') return refresh();
    if (message.type === 'scan') return startScan();
    const id = message.id;
    if (!isKeyId(id)) return;
    if (message.type === 'copyId' || message.type === 'import') {
      if (!discovered.has(id)) return;
      if (message.type === 'import' && localIds.has(id)) return;
    } else if (!external.has(id)) return;
    busy = true;
    post({ type: 'busy', value: true });
    try {
      switch (message.type) {
        case 'import': await importKeyWorkflow(api, repository, id, undefined, notify); break;
        case 'trust': await trustKeyWorkflow(api, repository, id, notify); break;
        case 'revoke': await revokeTrustWorkflow(api, repository, id, notify); break;
        case 'delete': await deletePublicKey(api, repository, id.slice(-16), id, notify); break;
        case 'copyId':
        case 'copy':
          await api.env.clipboard.writeText(id);
          api.window.setStatusBarMessage(message.type === 'copyId' ? 'PGP key ID copied' : 'PGP fingerprint copied', 2500);
          break;
      }
    } catch (error) {
      if (error instanceof GpgMissingError) await refresh();
      else void api.window.showErrorMessage(errorMessage(error));
    } finally {
      busy = false;
      post({ type: 'busy', value: false });
    }
  });
  view.html = `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${view.cspSource}; script-src ${view.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${asset('pgpKeys.css')}">
</head><body>
<main>
<p id="unavailable" role="status" hidden></p>
<section aria-labelledby="external-title">
<h2 id="external-title">Imported External PGP Keys</h2>
<p>Keys with local secret material are excluded.</p>
<div id="external"></div>
</section>
<section aria-labelledby="unknown-title">
<header><h2 id="unknown-title">Repository Keys</h2><button id="scan" class="primary" disabled>Scan Repository</button></header>
<p id="repository"></p>
<p id="progress" role="status"></p>
<div id="unknown"></div>
</section>
</main>
<script src="${asset('pgpKeys.js')}"></script>
</body></html>`;
  return {
    panel, refresh,
    get repository() { return repository; },
    reveal(path: string) {
      panel.reveal();
      if (path === repository) return;
      repository = path;
      refresh();
    }
  };
}
