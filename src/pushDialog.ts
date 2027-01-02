import { panelKeys } from './panelKeys';
import { GitCursor } from './gitCursor';
import * as vscode from 'vscode';
import { errorMessage } from './gitApi';
import { GitService, Commit } from './gitService';
import { gitText } from './gitProcess';
import { t } from './l10n';
import { previewPage, pushArguments, pushTips } from './push';
import { isProtectedBranch, isWebviewMessage } from './validation';
import { previewAssets, previewOptions, attachPreview } from './commandPreview';

export async function confirmForcePush(uri: vscode.Uri, source: string, remote: string, target: string) {
  const config = vscode.workspace.getConfiguration('git', uri);
  if (isProtectedBranch(config.get<string[]>('branchProtection', []), source, target))
    throw new Error(t('Cannot force push a protected branch.'));
  const confirm = t('Force Push');
  return !config.get('confirmForcePush', true) || await vscode.window.showWarningMessage(
    t('Force push {0} to {1}/{2}?', source, remote, target),
    { modal: true, detail: t('This can remove commits from the remote branch.') }, confirm) === confirm;
}

export async function showPushDialog(git: GitService, refresh: () => Promise<void>, selected?: string) {
  const source = selected ?? (await git.trackingBranch()).branch;
  if (!source) throw new Error(t('Check out a branch before pushing.'));
  const [names, dest] = await Promise.all([git.remoteNames(), git.pushDestination(undefined, source)]);
  if (!names.length) throw new Error(t('Configure a remote before pushing.'));
  const upstream = dest && names.includes(dest.remote) && dest.ref.startsWith('refs/heads/') ? dest : undefined;
  const version = await gitText(git.repository, ['--version']);
  const panel = vscode.window.createWebviewPanel('ideaGitGraph.push', t('Push...'), vscode.ViewColumn.Active,
    previewOptions());
  const view = panel.webview;
  const { nonce, meta, footer } = previewAssets(view);
  const build = (flags: string[], remote: string, target: string) => pushArguments({
    source, remote, target, upstream: flags.includes('upstream'), tags: flags.includes('tags'),
    allTags: flags.includes('allTags'), noVerify: flags.includes('noVerify'), force: flags.includes('force')
  }, version);
  attachPreview(panel, build);
  const root = git.repository;
  let request = new AbortController(), detail = new AbortController();
  let pushing = false, disposed = false;
  type Preview = { remote: string; target: string; revision: string; exclude?: string; id: number; count: number };
  let preview: Preview | undefined;
  const known = new Set<string>();
  const cursor = new GitCursor(), fileCursor = new GitCursor();
  let selectedHash = '', fileOffset = 0, moreFiles = false;
  const cache = new Map<string, Commit[]>();
  panel.onDidDispose(() => { disposed = true; request.abort(); detail.abort(); messages.dispose(); cursor.dispose(); fileCursor.dispose(); cache.clear(); });
  const messages = view.onDidReceiveMessage(async msg => {
    if (disposed || pushing || !vscode.workspace.isTrusted || !isWebviewMessage(msg)) return;
    let signal = request.signal;
    try {
      if (msg.type === 'ready') {
        await view.postMessage({ type: 'init', names, source, remote: upstream?.remote ?? (names.includes('origin') ? 'origin' : names[0]),
          target: upstream?.ref.slice('refs/heads/'.length) ?? source, upstream: !upstream });
        return;
      }
      if (msg.type === 'cancel') {
        request.abort(); detail.abort(); preview = undefined;
        return;
      }
      if (msg.type === 'fetch' || msg.type === 'preview' || msg.type === 'more') {
        const { id, remote, target } = msg;
        if (typeof id !== 'number' || typeof remote !== 'string' || !names.includes(remote) || typeof target !== 'string') return;
        const append = msg.type === 'more';
        if (append && (!preview || preview.id !== id || preview.target !== target || preview.remote !== remote)) return;
        request.abort();
        request = new AbortController();
        signal = request.signal;
        if (!append) { preview = undefined; known.clear(); detail.abort(); fileCursor.dispose(); selectedHash = ""; }
        if (msg.type === 'fetch') await gitText(root, ['fetch', '--', remote], { signal });
        const tips = await pushTips(root, remote, source, target, signal);
        signal.throwIfAborted();
        const skip = append && preview ? preview.count : 0;
        if (append && (preview?.revision !== tips.revision || preview.exclude !== tips.exclude))
          throw new Error(t('Branch tips changed. Refresh the preview.'));
        const requested = typeof msg.limit === 'number' && Number.isInteger(msg.limit) ? Math.min(250, Math.max(30, msg.limit)) : 50;
        const { limit } = previewPage(tips.hasTrackingRef && !!tips.exclude, requested, skip);
        if (!limit) return;
        const key = JSON.stringify([tips.revision, tips.exclude, skip, limit]);
        const rows = cache.get(key) ?? await git.log({ cursor, ...tips, signal, skip, limit: limit + 1 });
        signal.throwIfAborted();
        cache.delete(key);
        cache.set(key, rows);
        if (cache.size > 12) cache.delete(cache.keys().next().value!);
        const commits = rows.slice(0, limit);
        for (const commit of commits) known.add(commit.hash);
        preview = { ...tips, id, remote, target, count: skip + commits.length };
        await view.postMessage({ type: 'commits', id, append, commits, ...previewPage(tips.hasTrackingRef && !!tips.exclude, requested, skip, rows.length),
          lastFetchedAt: tips.lastFetchedAt, hasTrackingRef: tips.hasTrackingRef, existing: !!tips.exclude });
        return;
      }
      const current = preview;
      if (!current || current.id !== msg.id) return;
      if (msg.type === 'files' && typeof msg.hash === 'string' && known.has(msg.hash)) {
        detail.abort();
        detail = new AbortController();
        signal = detail.signal;
        const offset = selectedHash !== msg.hash ? 0 :
          msg.direction === 1 && moreFiles ? fileOffset + 1000 : msg.direction === -1 ? Math.max(0, fileOffset - 1000) : 0;
        const { files, more } = await git.diff(msg.hash, undefined, { signal, patch: false, fileLimit: 1000,
          page: { cursor: fileCursor, offset } });
        if (signal.aborted) return;
        selectedHash = msg.hash;
        fileOffset = offset;
        moreFiles = !!more;
        await view.postMessage({ type: 'files', id: current.id, hash: msg.hash, files, offset, more });
        return;
      }
      if (msg.type !== 'push') return;
      pushing = true;
      const { remote, target } = current;
      if (!Array.isArray(msg.flags)) return;
      const flags = msg.flags;
      const force = flags.includes('force');
      if (force && !await confirmForcePush(vscode.Uri.file(root), source, remote, target)) return;
      await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('Push...') }, async () => {
        const tips = await pushTips(root, remote, source, target, signal);
        if (tips.revision !== current.revision || tips.exclude !== current.exclude || !(await git.remoteNames(signal)).includes(remote))
          throw new Error(t('Branch tips changed. Refresh the preview.'));
        const args = build(flags, remote, target);
        try { await gitText(root, args, { signal }); }
        finally { await refresh(); }
      });
      panel.dispose();
    } catch (error) {
      if (!signal.aborted) {
        if (msg.type === 'push') void vscode.window.showErrorMessage(errorMessage(error));
        await view.postMessage({ type: 'error', id: msg.id, message: errorMessage(error) });
      }
    } finally {
      if (msg.type === 'push') {
        pushing = false;
        if (!disposed) await view.postMessage({ type: 'unlock' });
      }
    }
  });
  const labels = JSON.stringify({
    remote: t('Target remote'), target: t('Target branch'), refresh: t('Refresh preview'), push: t('Push'),
    allTags: t('Push all tags (--tags)'), noVerify: t('Skip pre-push hook (--no-verify)'),
    tags: t('Push reachable annotated tags (--follow-tags)'), force: t('Force with lease'), upstream: t('Set upstream'),
    loading: t('Loading…'), more: t('Show more'), files: t('Changed files'), outgoing: t('Outgoing commits'),
    existing: t('Compared with the local remote-tracking ref. Fetch to update it.'),
    missing: t('No remote-tracking ref. Showing all source commits.'), empty: t('No outgoing commits.')
  }).replace(/</g, '\\u003c');
  view.html = `<!DOCTYPE html><html><head>${meta}<style nonce="${nonce}">
  body { max-width:1100px; margin:auto; padding:20px; color:var(--vscode-foreground) }
  fieldset,footer { display:flex; flex-wrap:wrap; align-items:center; gap:12px; padding:8px 0; border:0 }
  input,select,button { font:inherit; border:1px solid var(--vscode-button-border,var(--border)); padding:6px 10px }
  input,select { color:var(--vscode-input-foreground); background:var(--vscode-input-background) }
  #target { flex:1; min-width:10em }
  button { cursor:pointer; color:var(--vscode-button-secondaryForeground); background:var(--vscode-button-secondaryBackground) }
  #push { margin-left:auto; background:var(--vscode-button-background); color:var(--vscode-button-foreground) }
  button:disabled { opacity:.5; cursor:default }
  :focus-visible { outline:1px solid var(--vscode-focusBorder) }
  main { display:grid; grid-template-columns:3fr 2fr; gap:12px }
  section { min-width:0; border:1px solid var(--border); overflow:auto; height:55vh }
  h3,p { padding:0 12px; overflow-wrap:anywhere }
  #warning {color:var(--vscode-editorWarning-foreground)}
  small,#status { color:var(--vscode-descriptionForeground) }
  small { display:block; margin-top:4px }
  #list button { width:100%; display:block; text-align:left; color:inherit; background:none; overflow-wrap:anywhere }
  #list button:hover { background:var(--vscode-list-hoverBackground) }
  #list button[aria-pressed=true] { color:var(--vscode-list-activeSelectionForeground); background:var(--vscode-list-activeSelectionBackground) }
  #list button[aria-pressed=true] small { color:inherit }
  @media(max-width:600px){ main { grid-template-columns:1fr } section {height:30vh} }
  </style></head><body>
  <fieldset id="controls"><strong id="source"></strong> → <select id="remote"></select><input id="target"><button id="refresh"></button></fieldset>
  <div><i class="codicon codicon-sync"></i> <span id="age"></span> <button id="fetch">Fetch now</button>
    <span id="warning" hidden><i class="codicon codicon-warning"></i> <span id="reason"></span></span></div>
  <div id="status" role="status"></div>
  <main><section><h3 id="outgoing"></h3><div id="list"></div><button id="more" hidden></button></section>
  <section><h3 id="files"></h3><div id="paths"></div></section></main>
  <footer><label><input id="upstream" type="checkbox"></label><label><input id="tags" type="checkbox"></label>
  <label><input id="allTags" type="checkbox"></label><label><input id="noVerify" type="checkbox"></label>
  <label><input id="force" type="checkbox"></label><button id="push" disabled></button></footer>
  <script nonce="${nonce}">(${panelKeys})();
  const api=acquireVsCodeApi(), labels=${labels}, get=id=>document.getElementById(id);
  const remote=get('remote'), target=get('target'), list=get('list'), paths=get('paths'), statusLine=get('status');
  let id=0, timer, selected, active;
  for(const key of ['push','refresh','outgoing','files','more']) get(key).textContent=labels[key];
  for(const key of ['remote','target']) get(key).setAttribute('aria-label',labels[key]);
  for(const key of ['force','tags','upstream','allTags','noVerify']) get(key).parentNode.append(labels[key]);
  for(const key of ['tags','allTags']) get(key).oninput=()=>{
    if(get(key).checked) get(key==='tags'?'allTags':'tags').checked=false;
  };
  const send=type=>api.postMessage({type,id,remote:remote.value,target:target.value,limit:Math.ceil(innerHeight/24)});
  function preview(fetchNow) {
    get("age").textContent=""; get("warning").hidden=true;
    document.dispatchEvent(new Event('preview'));
    clearTimeout(timer);
    send('cancel'); id++;
    list.replaceChildren(); paths.replaceChildren(); selected=active=undefined;
    get('push').disabled=get('more').hidden=true;
    statusLine.textContent=labels.loading;
    timer=setTimeout(()=>send(fetchNow===true?'fetch':'preview'),180);
  }
  document.addEventListener?.('keydown', event => {
    if (event.key === 'Escape' && !event.defaultPrevented) target.focus();
    if (event.key === 'F5' && !get('controls').disabled) { event.preventDefault(); preview(); }
  });
  get("fetch").onclick=()=>preview(true);
  target.oninput=remote.onchange=get('refresh').onclick=preview;
  get('more').onclick=()=>{ get('more').hidden=true; get('push').disabled=true; send('more'); };
  get('push').onclick=()=>{
    get('controls').disabled=get('push').disabled=true;
    for(const input of document.querySelectorAll('footer input,#more')) input.disabled=true;
    api.postMessage({type:'push',id,flags:Array.from(document.querySelectorAll('footer input:checked'),input=>input.id)});
  };
  window.addEventListener('message',({data})=>{
    if(data.type==='init'){
      for(const name of data.names) remote.add(new Option(name,name));
      get('source').textContent=data.source; remote.value=data.remote; target.value=data.target;
      get('upstream').checked=data.upstream; preview(); return;
    }
    if(data.type==='unlock'){
      get('controls').disabled=get('push').disabled=false;
      for(const input of document.querySelectorAll('footer input,#more')) input.disabled=false;
      return;
    }
    if(data.id!==id) return;
    if(data.type==='error'){ statusLine.textContent=data.message; return; }
    if(data.type==='files' && selected===data.hash){
      paths.replaceChildren();
      for(const direction of [-1,1]){
        if(direction<0?!data.offset:!data.more) continue;
        const control=document.createElement('button');
        control.textContent=direction<0?'←':'→';
        control.onclick=()=>api.postMessage({type:'files',id,hash:selected,direction});
        paths.append(control);
      }
      for(const file of data.files){
        const p=document.createElement('p'); p.textContent=file.status+'  '+file.path; paths.append(p);
      }
    }
    if(data.type!=='commits') return;
    const minutes=Math.max(0,Math.floor((Date.now()-data.lastFetchedAt)/60000));
    get('age').textContent=data.lastFetchedAt?'Last fetch '+new Intl.RelativeTimeFormat().format(-minutes,'minute'):'Last fetch unknown';
    get('warning').hidden=data.hasTrackingRef && !data.truncated;
    get('reason').textContent=(data.hasTrackingRef?'':'No upstream tracking ref. ')+(data.truncated?'Showing first 100 commits.':'');
    statusLine.textContent=data.existing?labels.existing:labels.missing;
    if(!data.commits.length) list.textContent=labels.empty;
    for(const commit of data.commits){
      const row=document.createElement('button'), meta=document.createElement('small');
      row.textContent=commit.hash.slice(0,8)+'  '+commit.subject;
      meta.textContent=commit.author+' · '+new Date(commit.date).toLocaleString();
      row.append(meta); list.append(row);
      row.onclick=()=>{
        active?.setAttribute('aria-pressed','false'); active=row; row.setAttribute('aria-pressed','true');
        selected=commit.hash; paths.textContent=labels.loading; api.postMessage({type:'files',id,hash:selected});
      };
    }
    get('more').hidden=!data.more; get('push').disabled=false;
  });
  </script>${footer}<script nonce="${nonce}">send('ready');</script></body></html>`;
}
