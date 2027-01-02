import type * as vscode from 'vscode';
import { webviewSecurity, webviewSender } from './webviewSecurity';
import { isRecord } from './validation';
import { errorMessage } from './gitApi';
import { GpgMissingError, gpgMissingMessage, isKeyId, LocalKey, matchKeys, readKeyring } from './keyImport';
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
  let listing: AbortController | undefined;
  let loaded = false;
  let disposed = false;
  let busy = false;
  let external = new Set<string>();
  let discovered = new Set<string>();
  let localIds = new Set<string>();
  let local: LocalKey[] = [];
  // Own keys may only be copied; they never enter `external`, which authorizes changes.
  let own = new Set<string>();
  const isLocal = (id: string) => localIds.has(id) || matchKeys(local, id).length > 0;
  const post = webviewSender(view, () => !disposed);

  function stopScan() {
    controller?.abort();
    controller = undefined;
  }

  async function refresh() {
    if (disposed || !api.workspace.isTrusted) return;
    stopScan();
    listing?.abort();
    listing = new AbortController();
    const { signal } = listing;
    loaded = false;
    discovered.clear();
    external.clear();
    localIds.clear();
    local = [];
    own.clear();
    post({ type: 'start', repository });

    try {
      const ring = await readKeyring(repository, signal);
      if (signal.aborted) return;
      if (!ring.available) {
        post({ type: 'unavailable', message: gpgMissingMessage });
        return;
      }
      localIds = ring.localIds;
      local = ring.local;
      own = new Set(local.filter(key => key.own).map(key => key.fingerprint));
      external = new Set(ring.keys.map(key => key.fingerprint));
      loaded = true;
      post({ type: 'external', keys: ring.keys });
    } catch (error) {
      if (!signal.aborted) post({ type: 'unavailable', message: errorMessage(error) });
    } finally {
      if (listing?.signal === signal) listing = undefined;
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
      const keys = [...scan.keys.values()].map(key => {
        const matches = matchKeys(local, key.keyId);
        // An ambiguous short ID must not be attributed to either signer.
        const match = matches.length === 1 ? matches[0] : undefined;
        return { ...key, canImport: !isLocal(key.keyId), local: match && (({ fingerprints, ...info }) => info)(match) };
      });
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

  const messages = view.onDidReceiveMessage(async (message: unknown) => {
    if (disposed || !isRecord(message) || typeof message.type !== 'string') return;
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
      if (message.type === 'import' && isLocal(id)) return;
    } else if (message.type === 'copy') {
      if (!external.has(id) && !own.has(id)) return;
    } else if (!['trust', 'revoke', 'delete'].includes(message.type) || !external.has(id)) return;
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
  panel.onDidDispose(() => {
    disposed = true;
    messages.dispose();
    listing?.abort();
    stopScan();
  });
  const { nonce, meta } = webviewSecurity(view);
  view.html = `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8">
${meta}
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${asset('pgpKeys.css')}">
</head><body>
<main>
<p id="unavailable" role="status" hidden></p>
<section aria-labelledby="external-title">
<h2 id="external-title">Imported External PGP Keys</h2>
<p>Keys with local secret material are excluded.</p>
<p>Valid means GnuPG accepts the identity under your trust policy. For an untrusted key, verify the full fingerprint with the signer before certifying it. Expired and revoked keys need a current replacement.</p>
<div id="external"></div>
</section>
<section aria-labelledby="unknown-title">
<header><h2 id="unknown-title">Repository Keys</h2><button id="scan" class="primary" disabled>Scan Repository</button></header>
<p id="repository"></p>
<p id="progress" role="status"></p>
<div id="unknown"></div>
</section>
</main>
<script nonce="${nonce}" src="${asset('pgpKeys.js')}"></script>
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
