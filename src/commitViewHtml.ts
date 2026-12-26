import { t } from './l10n';
import type { Webview, Uri } from 'vscode';
import { webviewSecurity } from './webviewSecurity';

export const changesPlusView = 'ideaGitGraph.changesPlusView';

const text = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const commit = () => `
<div class="composer">
  <textarea id="message" rows="4" placeholder="Message (Ctrl+Enter to commit)" aria-label="Commit Message" spellcheck="true"></textarea>
  <div class="tools">
    <button id="history" class="icon codicon codicon-history" title="Commit History" aria-label="Commit History"></button>
    <button id="options" aria-expanded="false" aria-controls="drawer" class="icon codicon codicon-gear" title="Commit Options" aria-label="Commit Options"></button>
  </div>
</div>
<div class="primary-action">
  <div class="split">
    <button id="commit"><span id="primaryIcon" class="codicon codicon-check" aria-hidden="true"></span><span id="verb">Commit</span></button>
    <button id="more" class="codicon codicon-chevron-down" aria-haspopup="menu" aria-expanded="false" aria-controls="menu"></button>
  </div>
  <div id="menu" role="menu" hidden>
    <div id="commitActions">
      <button id="push" role="menuitem"><span class="codicon codicon-cloud-upload"></span>${text(t('Commit & Push'))}</button>
      <button id="sync" role="menuitem"><span class="codicon codicon-sync"></span>${text(t('Commit & Sync'))}</button>
      <div role="separator"></div>
      <button role="menuitemcheckbox" aria-checked="false" data-key="amend">${text(t('Amend'))}</button>
      <button role="menuitemcheckbox" aria-checked="false" data-key="signoff">${text(t('Sign-off'))}</button>
      <button role="menuitemcheckbox" aria-checked="false" data-key="sign">${text(t('GPG/SSH Sign'))}</button>
    </div>
    <div id="syncActions" hidden>
      <button id="pushOnly" role="menuitem"><span class="codicon codicon-repo-push"></span>${text(t('Push'))}</button>
      <button id="pullOnly" role="menuitem"><span class="codicon codicon-repo-pull"></span>${text(t('Pull'))}</button>
    </div>
    <button id="createPatch" role="menuitem"><span class="codicon codicon-diff"></span>${text(t('Create Patch'))}</button>
    <button id="stash" role="menuitem"><span class="codicon codicon-archive"></span>${text(t('Stash Changes'))}</button>
  </div>
</div>
<div id="drawer" hidden>
<fieldset><legend>Git</legend>
  <label class="author">Author<input id="author" type="text" placeholder="Name &lt;email&gt;"></label>
  <label><input id="amend" type="checkbox">Amend</label>
  <label><input id="signoff" type="checkbox">Sign-off</label>
  <label><input id="sign" type="checkbox">GPG/SSH Sign</label>
</fieldset>
<fieldset><legend>Commit Checks</legend>
  <label><input id="format" type="checkbox">Format modified files</label>
  <label><input id="organize" type="checkbox">Organize imports</label>
  <label><input id="todo" type="checkbox" title="Scan added lines for TODO and FIXME">Check TODO</label>
</fieldset>
<fieldset><legend>After Commit</legend>
  <select id="after" aria-label="After Commit">
    <option value="none">None</option>
    <option value="upstream">Push to upstream</option>
    <option value="remote">Push to remote...</option>
  </select>
</fieldset></div>
<div id="files"></div>`;

export function commitViewHtml(view: Webview, icons: Uri) {
  const { nonce, meta } = webviewSecurity(view, { images: true, icons: true, inlineStyle: true });
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${meta}
<link rel="stylesheet" href="${view.asWebviewUri(icons)}">
<style nonce="${nonce}">
:root {
  font-size:var(--vscode-font-size);
  --gap:var(--vscode-spacing-size40,.3rem);
  --inset:var(--vscode-spacing-size60,.46rem);
  --gutter:var(--vscode-spacing-size120,.92rem);
  --icon-size:var(--vscode-codiconFontSize,1.25rem);
  --action-size:calc(var(--icon-size) + var(--gap))
}
* { box-sizing:border-box }
body { margin:0; padding:var(--inset) var(--gutter); color:var(--vscode-foreground); background:var(--vscode-sideBar-background); font-family:var(--vscode-font-family) }
#progress { position:fixed; top:0; left:0; right:0; height:2px; z-index:100; overflow:hidden; pointer-events:none }
#progress::before {
  content:''; display:block; width:2%; height:100%;
  background: var(--vscode-progressBar-background);
  animation:progress 4s linear infinite
}
@keyframes progress {
  from { transform:translateX(0) scaleX(1) }
  50% { transform:translateX(2500%) scaleX(3) }
  to { transform:translateX(4900%) scaleX(1) }
}
button,input,textarea,select { font:inherit; color:inherit; border:0; padding:0; border-radius:2px }
button { cursor:pointer; background:none }
button:disabled { opacity:.5; cursor:default }
:focus-visible,input:focus,textarea:focus,select:focus { outline:1px solid var(--vscode-focusBorder); outline-offset:-1px }
input[type=text],textarea,select { padding:var(--gap) var(--inset); width:100%; min-width:0 }
input[type=text],textarea { background:var(--vscode-input-background); color:var(--vscode-input-foreground); border:1px solid var(--vscode-input-border) }
textarea::placeholder,input::placeholder { color:var(--vscode-input-placeholderForeground); opacity:1 }
.composer { position:relative; border-radius:4px }
textarea { display:block; border-radius:inherit; line-height:1.4; padding-right:calc(2 * var(--action-size) + var(--gutter)); resize:vertical; min-height:4.6em }
.tools { position:absolute; top:var(--gap); right:var(--gap); display:flex; gap:1px }
.codicon[class*='codicon-'] { font-size:var(--icon-size) }
button.icon { flex:none; width:var(--action-size); height:var(--action-size); color:var(--vscode-icon-foreground); opacity:.8 }
button.icon:hover,button.icon:focus-visible { opacity:1; background:var(--vscode-toolbar-hoverBackground) }
#options[aria-expanded=true] { background:var(--vscode-toolbar-activeBackground); opacity:1 }
.primary-action { position:relative; margin:var(--gap) 0 var(--inset) }
.split { display:flex; border-radius:4px; overflow:hidden }
.split > button { min-height:2.15rem; background:var(--vscode-button-background); color:var(--vscode-button-foreground); border:1px solid var(--vscode-button-border) }
.split > button:disabled { opacity:0.4; pointer-events:none; cursor:default }
.split > button:hover:enabled,.split > button[aria-expanded=true] { background:var(--vscode-button-hoverBackground) }
#commit { flex:1; display:flex; align-items:center; justify-content:center; gap:var(--gap); border-radius:4px 0 0 4px; border-right:0 }
#more { display:flex; width:2.1rem; border-radius:0 4px 4px 0; border-left:0 }
#more::before { margin:auto }
#more::after { content:''; order:-1; width:1px; height:var(--icon-size); align-self:center; background:var(--vscode-button-separator) }
#menu { position:absolute; z-index:2; right:0; top:calc(100% + var(--gap)); padding:var(--gap); width:min(16.6rem,100%); background:var(--vscode-menu-background,var(--vscode-editorWidget-background)); color:var(--vscode-menu-foreground); border:1px solid var(--vscode-menu-border,var(--vscode-contrastBorder)); border-radius:4px; box-shadow:0 2px 8px var(--vscode-widget-shadow) }
#menu button { width:100%; display:flex; align-items:center; gap:var(--inset); padding:var(--gap) var(--vscode-spacing-size80,.6rem); text-align:left }
#menu button:enabled:is(:hover,:focus-visible) { background:var(--vscode-menu-selectionBackground,var(--vscode-list-activeSelectionBackground)); color:var(--vscode-menu-selectionForeground,var(--vscode-list-activeSelectionForeground)) }
#menu [role=separator] { margin:var(--gap) var(--inset); border-top:1px solid var(--vscode-menu-separatorBackground,var(--vscode-panel-border)) }
#menu [aria-checked]::before { content:''; width:var(--icon-size); text-align:center }
#menu [aria-checked=true]::before { content:'✓' }
label { display:flex; align-items:center; gap:var(--inset); min-height:1.7em; cursor:pointer }
input[type=checkbox] {
  appearance:none; display:grid; place-items:center; flex:none; width:1em; height:1em; margin:0; cursor:pointer;
  background:var(--vscode-checkbox-background); border:1px solid var(--vscode-checkbox-border);
  color:var(--vscode-checkbox-foreground); border-radius:3px
}
input[type=checkbox]:checked::before { content:''; width:.54em; height:.23em; border:solid currentColor; border-width:0 0 1.5px 1.5px; transform:translateY(-1px) rotate(-45deg) }
input[type=checkbox]:focus-visible { outline-offset:1px }
input[type=checkbox]:disabled { opacity:.5; cursor:default }
fieldset { margin:0 0 var(--vscode-spacing-size80,.6rem); padding:0; min-width:0; border:0 }
legend { font-size:.85em; font-weight:600; text-transform:uppercase; color:var(--vscode-descriptionForeground); padding:0; margin-bottom:var(--gap) }
.author,#repository { margin-bottom:var(--gap) }
select { background:var(--vscode-dropdown-background); color:var(--vscode-dropdown-foreground); border:1px solid var(--vscode-dropdown-border) }
.bulk { display:flex; flex:none; margin-left:auto; opacity:0; pointer-events:none }
summary:is(:hover,:focus-within) > .bulk { opacity:1; pointer-events:auto }
.count { flex:none; background:var(--vscode-badge-background); color:var(--vscode-badge-foreground); border-radius:1em; font-size:.85em; padding:1px var(--inset); line-height:1.3 }
summary,.row { display:flex; align-items:center; gap:var(--gap); min-height:1.7em; padding-right:var(--vscode-spacing-size100,.77rem); color:var(--vscode-foreground) }
summary { cursor:pointer; padding-left:var(--gap); font-weight:600 }
summary::-webkit-details-marker { display:none }
details[open] > summary > .codicon-chevron-right { transform:rotate(90deg) }
.folder > summary { font-weight:400 }
.children { padding-left:var(--idea-tree-indent, 8px) }
#files { margin:1px calc(-1 * var(--gutter)) 0 }
.row { padding-left:var(--vscode-spacing-size80,.6rem) }
:is(summary,.row):hover { background:var(--vscode-list-hoverBackground); color:var(--vscode-list-hoverForeground,var(--vscode-foreground)) }
:is(summary,.row):is(:focus-within,:active) {
  background:var(--vscode-list-activeSelectionBackground,var(--vscode-list-hoverBackground));
  color:var(--vscode-list-activeSelectionForeground,var(--vscode-foreground))
}
summary:focus,.file:focus { outline:1px solid var(--vscode-list-focusAndSelectionOutline,var(--vscode-list-focusOutline,var(--vscode-focusBorder))); outline-offset:-1px }
.file { flex:1; display:flex; align-self:stretch; align-items:center; gap:var(--gap); min-width:0; text-align:left }
img.file-type { width:var(--icon-size); height:var(--icon-size) }
.problem-error { color:var(--vscode-problemsErrorIcon-foreground) }
.problem-warning { color:var(--vscode-problemsWarningIcon-foreground) }
.file-type { flex:0 0 var(--icon-size); text-align:center; font-size:.85em; font-weight:700; color:var(--vscode-symbolIcon-fileForeground,var(--vscode-foreground)) }
.file-type.codicon { font-size:1.08em; font-weight:normal }
.file-type.blue { color:var(--vscode-charts-blue) }
.file-type.purple { color:var(--vscode-charts-purple) }
.file-type.yellow { color:var(--vscode-charts-yellow) }
.file-type.orange { color:var(--vscode-charts-orange) }
.file-type.green { color:var(--vscode-charts-green) }
.name,.dir,.section-title { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.name { flex:0 1 auto; font-weight:400 }
.dir { color:var(--vscode-descriptionForeground); font-size:.9em; flex:1 2 auto; min-width:0 }
.row .icon { width:0; overflow:hidden; opacity:0; margin-left:calc(-1 * var(--gap)) }
.row:is(:hover,:focus-within) .icon { width:var(--action-size); margin-left:0; opacity:1 }
.status { flex:none; width:1.25em; text-align:center; font-size:.85em; font-weight:400 }
.status.M { color:var(--vscode-gitDecoration-modifiedResourceForeground) }
.status.A { color:var(--vscode-gitDecoration-addedResourceForeground) }
.status.D { color:var(--vscode-gitDecoration-deletedResourceForeground) }
.status.U { color:var(--vscode-gitDecoration-untrackedResourceForeground) }
.status.R { color:var(--vscode-gitDecoration-renamedResourceForeground) }
.status.conflict { color:var(--vscode-gitDecoration-conflictingResourceForeground) }
:is(summary,.row):is(:focus-within,:active) :is(.dir,.file-type,.status,.icon) { color:inherit }
#empty { color:var(--vscode-descriptionForeground); padding:var(--gap) 0 }
</style></head>
<body>
<div id="progress" role="progressbar" aria-label="Changes Plus" hidden></div>
<div id="empty">Looking for a Git repository…</div>
<main hidden><select id="repository" aria-label="Repository" hidden></select>
${commit()}</main>
<script nonce="${nonce}">
const api = acquireVsCodeApi();
const get = id => document.getElementById(id);
let root = '', isLoading = false;
const send = (type, data = {}) => api.postMessage({type, root, ...data});
const message = get('message');
const shortcut = /Mac/i.test(globalThis.navigator?.platform || '') ? '⌘Enter' : 'Ctrl+Enter';
const list = get('files');
let rows = [], tree, branch, upstream, ahead, behind, primary;
function element(tag, cls, text) {
  const node = document.createElement(tag);
  node.className = cls;
  if (text) node.textContent = text;
  return node;
}
let folderInfo = {};
function themedIcon(url, fallback) {
  if (!url) return fallback;
  const image = element('img','file-type');
  image.alt = '';
  image.onerror = () => image.replaceWith(fallback);
  image.src = url;
  return image;
}
function badge(severity, text) {
  return element('span',severity === 2 ? 'problem-error' : 'problem-warning',text);
}
function fileIcon(name) {
  const ext = name.toLowerCase().split('.').pop();
  let icon;
  switch (ext) {
    case 'c': icon = element('span','file-type blue','C'); break;
    case 'h': icon = element('span','file-type purple','H'); break;
    case 'cc': case 'cpp': case 'cxx': case 'hpp': icon = element('span','file-type blue','C++'); break;
    case 'ts': case 'tsx': icon = element('span','file-type blue','TS'); break;
    case 'js': case 'jsx': case 'mjs': case 'cjs': icon = element('span','file-type yellow','JS'); break;
    case 'py': icon = element('span','file-type blue','Py'); break;
    case 'json': case 'jsonc': icon = element('span','file-type yellow codicon codicon-json'); break;
    case 'md': case 'mdx': icon = element('span','file-type blue codicon codicon-markdown'); break;
    case 'html': case 'xml': case 'vue': icon = element('span','file-type orange codicon codicon-code'); break;
    case 'css': case 'scss': case 'less': icon = element('span','file-type purple','#'); break;
    case 'sh': case 'ps1': case 'bat': icon = element('span','file-type green codicon codicon-terminal'); break;
    case 'png': case 'jpg': case 'jpeg': case 'svg': case 'gif': case 'webp':
      icon = element('span','file-type purple codicon codicon-file-media'); break;
    case 'sql': icon = element('span','file-type yellow codicon codicon-database'); break;
    case 'txt': case 'log': icon = element('span','file-type codicon codicon-file-text'); break;
    default: icon = element('span','file-type codicon codicon-file-code');
  }
  icon.setAttribute('aria-hidden','true');
  return icon;
}
const collapsed = new Set();
function section(parent, key, title, staged, directory, count) {
  const folder = count === undefined;
  const details = element('details',folder ? 'folder' : 'group');
  const summary = element('summary','heading');
  summary.append(element('span','codicon codicon-chevron-right'));
  const info = folderInfo[staged + '/' + directory];
  if (folder) summary.append(themedIcon(info?.icon,element('span','codicon codicon-folder')));
  summary.append(element('span','section-title',title));
  const actions = element('span','bulk');
  function action(kind, icon, label) {
    const button = element('button','icon codicon codicon-' + icon);
    button.title = label;
    button.setAttribute('aria-label',folder ? label + ' in ' + directory : label);
    button.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      if (kind === 'openChanges') send('openChanges',{staged});
      else send('bulk',{action:kind, folder:directory});
    };
    actions.append(button);
  }
  if (!folder) action('openChanges','diff-multiple','Open Changes');
  if (staged) action('unstage','remove',folder ? 'Unstage Changes' : 'Unstage All Changes');
  else {
    action('discard','discard',folder ? 'Discard Changes' : 'Discard All Changes');
    action('stage','plus',folder ? 'Stage Changes' : 'Stage All Changes');
  }
  summary.append(actions);
  if (folder && info?.severity) summary.append(badge(info.severity,'●'));
  if (!folder) summary.append(element('span','count',String(count)));
  const children = element('div','children');
  details.open = !collapsed.has(key);
  details.ontoggle = () => details.open ? collapsed.delete(key) : collapsed.add(key);
  details.append(summary,children);
  parent.append(details);
  return children;
}
function problemBadge(file) {
  return badge(file.severity, (file.problems > 9 ? '9+' : file.problems) + ',');
}
function patchBadges(badges) {
  const folders = new Set();
  for (const change of badges) for (const staged of [true,false]) {
    const entry = fileNodes.get(staged + '/' + change.path);
    if (!entry || (entry.file.severity === change.severity && entry.file.problems === change.problems)) continue;
    const {file,node} = entry;
    Object.assign(file,change);
    node.querySelector('.problem-error,.problem-warning')?.remove();
    if (file.problems) node.insertBefore(problemBadge(file),node.lastElementChild);
    if (tree) for (let folder = node.closest('.folder'); folder; folder = folder.parentElement.closest('.folder'))
      folders.add(folder);
  }
  for (const folder of folders) {
    const [summary,children] = folder.children;
    summary.querySelector('.problem-error,.problem-warning')?.remove();
    const severity = children.querySelector('.row .problem-error') ? 2 : children.querySelector('.row .problem-warning') ? 1 : 0;
    if (severity) summary.append(badge(severity,'●'));
  }
}
function fileRow(file, name, directory) {
  const row = element('div','row');
  const target = {path:file.path, staged:file.staged};
  const label = element('button','file');
  label.title = (file.oldPath ? file.oldPath + ' → ' : '') + file.path;
  label.onclick = () => send('diff',target);
  label.append(themedIcon(file.icon,fileIcon(name)), element('span','name',name));
  if (directory) label.append(element('span','dir',directory));
  row.append(label);
  const actions = [['open','go-to-file','Open File']];
  if (file.status !== 'U') actions.push(['discard','discard','Discard Changes']);
  actions.push(file.staged ? ['unstage','remove','Unstage Changes'] : ['stage','plus','Stage Changes']);
  for (const [action,icon,title] of actions) {
    const button = element('button','icon codicon codicon-' + icon);
    button.title = title;
    button.setAttribute('aria-label',title + ' ' + file.path);
    button.onclick = () => send(action,target);
    row.append(button);
  }
  const code = file.status === '?' ? 'U' : file.status === 'U' ? '!' : file.status;
  const status = element('span','status ' + (code === '!' ? 'conflict' : code),code);
  status.title = ({A:'Added', M:'Modified', D:'Deleted', '?':'Untracked', R:'Renamed', U:'Unresolved'})[file.status];
  if (file.problems) row.append(problemBadge(file));
  row.append(status);
  return row;
}
let fileNodes = new Map();
const sameFile = (file, previous) => previous &&
  ['path','status','oldPath','staged','icon','severity','problems'].every(key => file[key] === previous[key]);
function render(files, asTree = false, folders = {}) {
  if (tree === asTree && rows.length === files.length &&
      files.every((file,i) => file.path === rows[i].path && file.staged === rows[i].staged) &&
      JSON.stringify(folderInfo) === JSON.stringify(folders)) {
    for (const file of files) {
      const entry = fileNodes.get(file.staged + '/' + file.path);
      if (sameFile(file, entry.file)) { entry.file = file; continue; }
      const path = file.path.split('/');
      const node = fileRow(file,path.pop(),tree ? '' : path.join('/'));
      entry.node.replaceWith(node);
      Object.assign(entry, {file,node});
    }
    rows = files;
    return;
  }
  const previous = tree === asTree ? fileNodes : new Map();
  folderInfo = folders;
  rows = files;
  tree = asTree;
  const scroll = document.scrollingElement?.scrollTop;
  fileNodes = new Map();
  const fragment = document.createDocumentFragment();
  for (const staged of [true,false]) {
    const group = files.filter(file => file.staged === staged);
    if (!group.length) continue;
    const title = staged ? 'Staged Changes' : 'Changes';
    const body = section(fragment,title,title,staged,'',group.length);
    const folders = new Map();
    for (const file of group) {
      const path = file.path.split('/');
      const name = path.pop();
      let parent = body, key = title;
      if (tree) for (const part of path) {
        key += '/' + part;
        if (!folders.has(key)) folders.set(key,section(parent,key,part,staged,key.slice(title.length + 1)));
        parent = folders.get(key);
      }
      const id = staged + '/' + file.path;
      const cached = previous.get(id);
      const node = sameFile(file, cached?.file) ? cached.node : fileRow(file,name,tree ? '' : path.join('/'));
      fileNodes.set(id, {file,node});
      parent.append(node);
    }
  }
  list.replaceChildren(fragment);
  if (scroll !== undefined) document.scrollingElement.scrollTop = scroll;
}
get('repository').onchange = e => send('repository', {path:e.target.value});
const captions = ${JSON.stringify({
  commit: t('Commit Actions'), sync: t('Sync Actions'),
  moreCommit: t('More Commit Actions'), moreSync: t('More Sync Actions')
}).replace(/</g, '\\u003c')};
const menu = get('menu'), more = get('more');
function showMenu(open) {
  menu.hidden = !open;
  more.setAttribute('aria-expanded', String(open));
  if (open) menu.querySelector('button:enabled').focus();
}
more.onclick = () => showMenu(menu.hidden);
more.onkeydown = e => {
  if (e.key === 'ArrowDown') { e.preventDefault(); showMenu(true); }
};
menu.onkeydown = e => {
  if (e.key === 'Escape') { showMenu(false); more.focus(); return; }
  if (!['ArrowDown','ArrowUp','Home','End'].includes(e.key)) return;
  e.preventDefault();
  const items = [...menu.querySelectorAll('button:enabled')];
  const next = items.indexOf(document.activeElement) + (e.key === 'ArrowDown' ? 1 : -1);
  items[e.key === 'Home' ? 0 : e.key === 'End' ? items.length - 1 : (next + items.length) % items.length].focus();
};
function dismiss(e) {
  if (!menu.hidden && !menu.contains(e.target) && e.target !== more) showMenu(false);
}
document.addEventListener('pointerdown', dismiss);
document.addEventListener('focusin', dismiss);
const toggles = menu.querySelectorAll('[data-key]');
function primaryButton(amend) {
  if (branch && !rows.length && !amend) {
    if (!upstream) return {action:'publish', icon:'cloud-upload', label:'Publish Branch'};
    if (ahead > 0 || behind > 0) {
      const counts = (ahead > 0 ? ' ' + ahead + '↑' : '') + (behind > 0 ? ' ' + behind + '↓' : '');
      return {action:'sync', icon:'sync', label:'Sync Changes' + counts};
    }
  }
  return {action:'commit', icon:'check', label:amend ? 'Amend' : 'Commit'};
}
function updatePrimary() {
  const amend = get('amend').checked;
  const {action, icon, label} = primaryButton(amend);
  const commit = action === 'commit', sync = action === 'sync';
  const disabled = isLoading || (commit && !rows.length && !amend);
  if (primary !== action || disabled) showMenu(false);
  primary = action;
  get('primaryIcon').className = 'codicon codicon-' + icon;
  get('verb').textContent = label;
  get('commit').title = label + (commit ? ' (' + shortcut + ')' : '');
  get('commit').disabled = disabled;
  more.disabled = isLoading || !root;
  more.title = sync ? captions.moreSync : captions.moreCommit;
  more.setAttribute('aria-label', more.title);
  menu.setAttribute('aria-label', sync ? captions.sync : captions.commit);
  get('commitActions').hidden = !commit;
  get('syncActions').hidden = !sync;
  get('push').disabled = get('sync').disabled = !commit || disabled;
  get('pushOnly').disabled = get('pullOnly').disabled = !sync || isLoading;
  for (const button of toggles) button.disabled = !commit || isLoading;
}
function syncToggles() {
  updatePrimary();
  for (const button of toggles) button.setAttribute('aria-checked', String(get(button.dataset.key).checked));
}
for (const field of document.querySelectorAll('#drawer input,#after')) {
  field.oninput = () => {
    syncToggles();
    send('option', {key:field.id, value:field.type === 'checkbox' ? field.checked : field.value});
  };
}
for (const button of toggles) {
  button.onclick = () => {
    const field = get(button.dataset.key);
    field.checked = !field.checked;
    field.oninput();
    showMenu(false);
    more.focus();
  };
}
message.oninput = () => send('draft', {message:message.value});
message.onkeydown = e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.isComposing) {
    e.preventDefault();
    if (primary === 'commit') get('commit').click();
  }
};
get('history').onclick = () => send('history');
get('options').onclick = () => {
  const drawer = get('drawer');
  drawer.hidden = !drawer.hidden;
  get('options').setAttribute('aria-expanded', String(!drawer.hidden));
};
function commitFiles(action) {
  showMenu(false);
  send('commit', {message:message.value, push:action === 'push', sync:action === 'sync',
    paths:rows.filter(f => f.staged).map(f => f.path)});
}
function branchAction(action) {
  showMenu(false);
  send(action, {branch});
}
get('commit').onclick = () => primary === 'commit' ? commitFiles('commit') : branchAction(primary);
for (const action of ['push','sync']) get(action).onclick = () => commitFiles(action);
get("createPatch").onclick = () => { showMenu(false); send("createPatch"); };
get("stash").onclick = () => { showMenu(false); send("stash"); };
get('pushOnly').onclick = () => branchAction('push');
get('pullOnly').onclick = () => branchAction('pull');
window.addEventListener('message', ({data}) => {
  if (data.type === 'treeIndent') return document.documentElement.style.setProperty('--idea-tree-indent', data.indent + 'px');
  if (data.badges) {
    if (root === data.root) patchBadges(data.badges);
    return;
  }
  const wasLoading = isLoading;
  isLoading = data.isLoading === true;
  get('progress').hidden = !isLoading;
  if (isLoading || root !== data.root || branch !== data.branch) showMenu(false);
  if (root !== data.root) {
    fileNodes.clear();
    tree = undefined;
    rows = [];
  }
  root = data.root;
  get('empty').hidden = !!root;
  get('empty').textContent = 'Open a local Git repository to commit changes.';
  document.querySelector('main').hidden = !root;
  if (!root) return;
  ({branch, upstream, ahead, behind} = data);
  message.placeholder = 'Message (' + shortcut + ' to commit' + (branch ? ' on "' + branch + '"' : '') + ')';
  const selector = get('repository');
  selector.hidden = data.repositories.length < 2;
  if (selector.length !== data.repositories.length || data.repositories.some((v,i) => selector.options[i]?.value !== v))
    selector.replaceChildren(...data.repositories.map(v => new Option(v,v)));
  selector.value = root;
  if (data.message !== undefined && message.value !== data.message) message.value = data.message;
  if (data.files) render(data.files,data.tree,data.folders);
  if (wasLoading !== isLoading || (isLoading && data.files))
    for (const field of document.querySelectorAll('button,input,select,textarea')) field.disabled = isLoading;
  for (const [key,value] of Object.entries(data.options)) {
    const field = get(key);
    if (!field) continue;
    if (field.type === 'checkbox') field.checked = value;
    else if (field.value !== value && (field !== document.activeElement || key !== 'author')) field.value = value;
  }
  syncToggles();
});
send('ready');
</script></body></html>`;
}
