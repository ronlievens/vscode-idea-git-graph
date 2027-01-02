import { panelKeys } from './panelKeys';
import { t } from './l10n';
import type { Webview, Uri } from 'vscode';
import { webviewSecurity } from './webviewSecurity';

export const changesPlusView = 'ideaGitGraph.changesPlusView';

const text = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const commit = () => `
<div class="composer">
  <textarea id="message" rows="1" placeholder="Message (Ctrl+Enter to commit)" aria-label="Commit Message" spellcheck="true"></textarea>
  <div class="tools">
    <button id="history" class="icon codicon codicon-history" title="Recent Commit Messages" aria-label="Recent Commit Messages"></button>
    <button id="templates" class="icon codicon codicon-file-code" title="Commit Templates" aria-label="Commit Templates"></button>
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
      <button id="fixup" role="menuitem">${text(t('Fixup Commit...'))}</button>
      <button role="menuitemcheckbox" aria-checked="false" data-key="amend">${text(t('Amend'))}</button>
      <button role="menuitemcheckbox" aria-checked="false" data-key="signoff">${text(t('Sign-off'))}</button>
    </div>
    <div id="syncActions" hidden>
      <button id="pushOnly" role="menuitem"><span class="codicon codicon-repo-push"></span>${text(t('Push'))}</button>
      <button id="pullOnly" role="menuitem"><span class="codicon codicon-repo-pull"></span>${text(t('Pull'))}</button>
    </div>
    <button id="pushDialog" role="menuitem"><span class="codicon codicon-repo-push"></span>${text(t('Push...'))}</button>
    <button id="createPatch" role="menuitem"><span class="codicon codicon-diff"></span>${text(t('Create Patch'))}</button>
    <button id="newList" role="menuitem"><span class="codicon codicon-new-folder"></span>${text(t('New Changelist...'))}</button>
    <button id="shelve" role="menuitem"><span class="codicon codicon-archive"></span>${text(t('Shelve Changes...'))}</button>
    <button id="stash" role="menuitem"><span class="codicon codicon-archive"></span>${text(t('Stash Changes'))}</button>
  </div>
</div>
<div id="drawer" role="group" aria-label="Commit Options" hidden>
  <div id="signingStatus" role="status" aria-atomic="true" hidden></div>
<fieldset><legend>Git</legend>
  <label class="author">Author<input id="author" type="text" placeholder="Name &lt;email&gt;"></label>
  <label><input id="amend" type="checkbox">Amend</label>
  <label><input id="signoff" type="checkbox">Sign-off</label>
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
<div id="files"></div>
<div id="shelf"></div>`;

export function commitViewHtml(view: Webview, icons: Uri) {
  const { nonce, meta } = webviewSecurity(view, { images: true, icons: true });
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
input[type=text],.composer { background:var(--vscode-input-background); color:var(--vscode-input-foreground); border:1px solid var(--vscode-input-border) }
textarea::placeholder,input::placeholder { color:var(--vscode-input-placeholderForeground); opacity:1 }
.composer { display:flex; align-items:flex-start; border-radius:4px }
.composer:focus-within { outline:1px solid var(--vscode-focusBorder); outline-offset:-1px }
.composer textarea { flex:1; background:var(--vscode-input-background); padding-right:var(--gap) }
.composer textarea:focus { outline:none }
textarea { display:block; border-radius:inherit; line-height:1.4; resize:vertical; field-sizing:content; min-height:max(calc(1lh + 2 * var(--gap)), var(--tools-height, 0px)) }
.tools { display:flex; flex-direction:column; flex:none; gap:1px; padding:2px 2px 2px 0 }
.codicon[class*='codicon-'] { font-size:var(--icon-size) }
button.icon { flex:none; width:var(--action-size); height:var(--action-size); color:var(--vscode-icon-foreground); opacity:.8 }
button.icon:hover,button.icon:focus-visible { opacity:1; background:var(--vscode-toolbar-hoverBackground) }
#options[aria-expanded=true] { background:var(--vscode-toolbar-activeBackground); opacity:1 }
.primary-action { position:relative; margin:var(--gap) 0 var(--inset) }
.split { display:flex; border-radius:4px; overflow:hidden }
.load-remaining,.split > button,#welcome button { min-height:2.15rem; background:var(--vscode-button-background); color:var(--vscode-button-foreground); border:1px solid var(--vscode-button-border,var(--vscode-contrastBorder,var(--vscode-button-background))) }
.split > button:disabled { opacity:0.4; pointer-events:none; cursor:default }
.load-remaining:hover,.split > button:hover:enabled,.split > button[aria-expanded=true],#welcome button:hover:enabled { background:var(--vscode-button-hoverBackground) }
#commit { flex:1; display:flex; align-items:center; justify-content:center; gap:var(--gap); border-radius:4px 0 0 4px; border-right:0 }
#more { display:flex; width:2.1rem; border-radius:0 4px 4px 0; border-left:0 }
#more::before { margin:auto }
#more::after { content:''; order:-1; width:1px; height:var(--icon-size); align-self:center; background:var(--vscode-button-separator) }
#changesMenu { position:fixed; z-index:20; max-width:100vw; max-height:100vh; overflow:auto; padding:var(--gap); background:var(--vscode-menu-background,var(--vscode-editorWidget-background)); color:var(--vscode-menu-foreground); border:1px solid var(--vscode-menu-border,var(--border)); border-radius:4px; box-shadow:0 2px 8px var(--vscode-widget-shadow) }
#changesMenu .hint { margin-left:auto; opacity:.75 }
#menu { position:absolute; z-index:2; right:0; top:calc(100% + var(--gap)); padding:var(--gap); width:min(16.6rem,100%); background:var(--vscode-menu-background,var(--vscode-editorWidget-background)); color:var(--vscode-menu-foreground); border:1px solid var(--vscode-menu-border,var(--vscode-contrastBorder)); border-radius:4px; box-shadow:0 2px 8px var(--vscode-widget-shadow) }
:is(#menu,#changesMenu) button { width:100%; display:flex; align-items:center; gap:var(--inset); padding:var(--gap) var(--vscode-spacing-size80,.6rem); text-align:left }
:is(#menu,#changesMenu) button:enabled:is(:hover,:focus-visible) { background:var(--vscode-menu-selectionBackground,var(--vscode-list-activeSelectionBackground)); color:var(--vscode-menu-selectionForeground,var(--vscode-list-activeSelectionForeground)) }
:is(#menu,#changesMenu) [role=separator] { margin:var(--gap) var(--inset); border-top:1px solid var(--vscode-menu-separatorBackground,var(--border)) }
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
.group > summary > .bulk, summary:is(:hover,:focus-within) > .bulk { opacity:1; pointer-events:auto }
.count { flex:none; background:var(--vscode-badge-background); color:var(--vscode-badge-foreground); border-radius:1em; font-size:.85em; padding:1px var(--inset); line-height:1.3 }
#files { overflow-anchor:none }
.viewport-row { overflow:hidden }
.viewport-row > details > summary,.viewport-row > .row { height:100%; box-sizing:border-box }
.viewport-row > details { height:100% }
summary,.row { display:flex; align-items:center; gap:var(--gap); min-height:1.7em; padding-right:var(--vscode-spacing-size100,.77rem); color:var(--vscode-foreground) }
summary { cursor:pointer; padding-left:var(--gap); font-weight:600 }
summary::-webkit-details-marker { display:none }
details[open] > summary > .codicon-chevron-right { transform:rotate(90deg) }
.folder > summary { font-weight:400 }
.children { padding-left:var(--idea-tree-indent, 8px) }
#shelf:not(:empty) { border-top:1px solid var(--border); margin-top:var(--inset); padding-top:var(--inset) }
.list-header { font-weight:400 }
.list-header.active { font-weight:700; color:var(--vscode-textLink-foreground) }
.list-header.drop { background:var(--vscode-list-dropBackground); outline:1px solid var(--vscode-focusBorder) }
.row,summary { user-select:none }
summary.picked { background:var(--vscode-list-inactiveSelectionBackground); color:var(--vscode-list-inactiveSelectionForeground) }
.shelf-meta { color:var(--vscode-descriptionForeground); font-size:.9em; margin-left:auto; overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.shelf-tools { display:flex; align-items:center; gap:var(--gap); margin-block:var(--gap) }
.shelf-tools .shelf-file { min-width:0 }
.bulk button[aria-pressed=true], .shelf-tools button[aria-pressed=true] { background:var(--vscode-inputOption-activeBackground); color:var(--vscode-inputOption-activeForeground) }
.shelf-file { display:flex; align-items:center; gap:var(--gap); width:100%; min-height:1.75em; text-align:left }
.shelf-file:hover { background:var(--vscode-list-hoverBackground) }
#files { margin:1px calc(-1 * var(--gutter)) 0 }
.row { padding-left:var(--vscode-spacing-size80,.6rem) }
:is(summary,.row):hover { background:var(--vscode-list-hoverBackground); color:var(--vscode-list-hoverForeground,var(--vscode-foreground)) }
summary:is(:focus-within,:active), .row.selected {
  background:var(--vscode-list-activeSelectionBackground,var(--vscode-list-hoverBackground));
  color:var(--vscode-list-activeSelectionForeground,var(--vscode-foreground))
}
summary:focus,.file:focus { outline:1px solid var(--vscode-list-focusAndSelectionOutline,var(--vscode-list-focusOutline,var(--vscode-focusBorder))); outline-offset:-1px }
.file { flex:1; display:flex; align-self:stretch; align-items:center; gap:var(--gap); min-width:0; text-align:left }
img.file-type { width:var(--icon-size); height:var(--icon-size) }
#signingStatus { padding:4px; background:var(--vscode-badge-background); color:var(--vscode-badge-foreground); border:1px solid var(--vscode-contrastBorder) }
.problem-error { color:var(--vscode-problemsErrorIcon-foreground) }
.problem-warning { color:var(--vscode-problemsWarningIcon-foreground) }
.file-type { flex:0 0 var(--icon-size); text-align:center; font-size:.85em; font-weight:700; color:var(--vscode-symbolIcon-fileForeground,var(--vscode-foreground)) }
.file-type.codicon { font-size:1.08em; font-weight:normal }
.file-type.blue { color:var(--vscode-charts-blue, var(--vscode-textLink-foreground, var(--vscode-foreground))) }
.file-type.purple { color:var(--vscode-charts-purple, var(--vscode-textLink-foreground, var(--vscode-foreground))) }
.file-type.yellow { color:var(--vscode-charts-yellow, var(--vscode-textLink-foreground, var(--vscode-foreground))) }
.file-type.orange { color:var(--vscode-charts-orange, var(--vscode-textLink-foreground, var(--vscode-foreground))) }
.file-type.green { color:var(--vscode-charts-green, var(--vscode-textLink-foreground, var(--vscode-foreground))) }
.name,.dir,.section-title { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.name { flex:0 1 auto; font-weight:400 }
.dir { color:var(--vscode-descriptionForeground); font-size:.9em; flex:1 2 auto; min-width:0 }
.status { flex:none; width:1.25em; text-align:center; font-size:.85em; font-weight:400 }
.status.M { color:var(--vscode-gitDecoration-modifiedResourceForeground, var(--vscode-charts-blue, var(--vscode-textLink-foreground, var(--vscode-foreground)))) }
.status.A { color:var(--vscode-gitDecoration-addedResourceForeground, var(--vscode-charts-green, var(--vscode-textLink-foreground, var(--vscode-foreground)))) }
.status.D { color:var(--vscode-gitDecoration-deletedResourceForeground, var(--vscode-charts-red, var(--vscode-textLink-foreground, var(--vscode-foreground)))) }
.status.untracked { color:var(--vscode-gitDecoration-untrackedResourceForeground, var(--vscode-charts-green, var(--vscode-textLink-foreground, var(--vscode-foreground)))) }
.status.R { color:var(--vscode-gitDecoration-renamedResourceForeground, var(--vscode-charts-purple, var(--vscode-textLink-foreground, var(--vscode-foreground)))) }
.status.conflict { color:var(--vscode-gitDecoration-conflictingResourceForeground, var(--vscode-errorForeground, var(--vscode-foreground))) }
:is(summary:focus-within,summary:active,.row.selected) :is(.dir,.file-type,.status,.icon) { color:inherit }
#empty { padding:var(--gap) 0; line-height:1.5 }
#welcome { max-width:300px; margin:auto }
#welcome p { margin:0 0 var(--gutter) }
#welcome button { width:100%; margin-bottom:var(--inset); padding:var(--gap) var(--inset); border-radius:4px; overflow-wrap:anywhere }
#welcome :focus-visible { outline-offset:2px }
#welcome a { color:var(--vscode-textLink-foreground); text-decoration:none }
#welcome a:hover,#welcome a:focus-visible { color:var(--vscode-textLink-activeForeground); text-decoration:underline }
</style></head>
<body>
<div id="progress" role="progressbar" aria-label="Changes Plus" hidden></div>
<div id="empty">
  <span id="searching">${text(t('Looking for a Git repository…'))}</span>
  <div id="welcome" hidden>
    <p id="noFolder">${text(t('In order to use Git features, you can open a folder containing a Git repository.'))}</p>
    <p id="noRepository">${text(t("The folder currently open doesn't have a Git repository."))}</p>
    <button id="openFolder">${text(t('Open Folder'))}</button>
    <button id="initRepository">${text(t('Initialize Repository'))}</button>
    <a href="https://code.visualstudio.com/docs/sourcecontrol/overview">${text(t('Learn more about Git in VS Code'))}</a>
  </div>
</div>
<div id="changesMenu" role="menu" hidden></div>
<main hidden><select id="repository" aria-label="Repository" hidden></select>
${commit()}</main>
<script nonce="${nonce}">(${panelKeys})();
const api = acquireVsCodeApi();
const get = id => document.getElementById(id);
let root = '', isLoading = false;
const send = (type, data = {}) => api.postMessage({type, root, ...data});
for (const action of ['openFolder', 'initRepository']) get(action).onclick = () => send(action);
const message = get('message');
const shortcut = /Mac/i.test(globalThis.navigator?.platform || '') ? '⌘Enter' : 'Ctrl+Enter';
const list = get('files');
let rows = [], sortMode = 'Path', tree, branch, upstream, ahead, behind, primary;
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
const selectedPaths = new Set();
// A partially staged path has two rows but only one context-menu target.
const selectedStaged = new Set();
function clearSelection() {
  selectedPaths.clear();
  selectedStaged.clear();
}
function pick(file) {
  selectedPaths.add(file.path);
  if (file.staged) selectedStaged.add(file.path);
  else selectedStaged.delete(file.path);
}
const isPicked = file => selectedPaths.has(file.path) && selectedStaged.has(file.path) === !!file.staged;
const included = new Set();
let checkboxes = false;
let stagedPaths = new Set();
let dragged = [], lastLists = '', lastShelf = '';
function context(node,webviewSection,data) {
  node.setAttribute('data-vscode-context', JSON.stringify({root,webviewSection,...data}));
}
function groupHeader(parent,key,title,count,open) {
  const details = element('details','group');
  const summary = element('summary','heading');
  const children = element('div','children');
  summary.append(element('span','codicon codicon-chevron-right'),element('span','section-title',title));
  if (count !== undefined) summary.append(element('span','count',String(count)));
  details.open = open ? !collapsed.has(key) : expanded.has(key);
  details.ontoggle = () => {
    if (open) details.open ? collapsed.delete(key) : collapsed.add(key);
    else details.open ? expanded.add(key) : expanded.delete(key);
  };
  details.append(summary,children);
  parent.append(details);
  return {summary,children};
}
const expanded = new Set();
function listHeader(parent,item,active,count) {
  const {summary,children} = groupHeader(parent,item.id,item.name,count,true);
  summary.listId = item.id;
  summary.className = 'list-header' + (active ? ' active' : '');
  summary.title = [active && captions.active,item.message].filter(Boolean).join(' · ');
  const data = {listId:item.id};
  context(summary,'changelist',{...data,defaultList:item.id === 'default',activeList:active});
  if (active) summary.append(element('span','codicon codicon-check'));
  const actions = element('span','bulk');
  for (const [action,icon,label] of [['activateList','target',captions.activate],['commitList','check',captions.commitList],['shelve','archive',captions.shelve]]) {
    if (action === 'activateList' ? active : !count) continue;
    const button = element('button','icon codicon codicon-' + icon);
    button.title = label;
    button.setAttribute('aria-label',label);
    button.onclick = event => { event.preventDefault(); event.stopPropagation(); send(action,data); };
    actions.append(button);
  }
  summary.append(actions);
  summary.ondragover = event => {
    if (!dragged.length || isLoading) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    summary.classList.add('drop');
  };
  summary.ondragleave = () => summary.classList.remove('drop');
  summary.ondrop = event => {
    event.preventDefault();
    summary.classList.remove('drop');
    if (dragged.length && !isLoading) send('moveList',{...data,paths:dragged});
    dragged = [];
  };
  return children;
}
let shelfSequence = 0, shelfTimer, shelfResults, shelfQuery = '', shelfTree, byName = false;
function shelfButton(parent,icon,label,click) {
  const button = element('button','icon codicon codicon-' + icon);
  button.title = label;
  button.setAttribute('aria-label',label);
  button.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    click();
  };
  parent.append(button);
  return button;
}
function shelfCheck(parent,label,value,selection,update) {
  const box = element('input','');
  box.type = 'checkbox';
  box.checked = selection.has(value);
  box.setAttribute('aria-label',label);
  box.onclick = event => event.stopPropagation();
  box.onchange = () => {
    if (box.checked) selection.add(value);
    else selection.delete(value);
    update();
  };
  parent.append(box);
}
function renderShelf(entries) {
  const key = JSON.stringify(entries);
  if (key === lastShelf) return;
  lastShelf = key;
  shelfResults = undefined;
  clearTimeout(shelfTimer);
  shelfSequence++;
  const shelf = get('shelf');
  shelf.replaceChildren();
  if (!entries.length) return;
  const body = groupHeader(shelf,'shelf',captions.shelf,entries.length,true).children;
  const tools = element('div','shelf-tools');
  const input = element('input','');
  input.type = 'text';
  input.placeholder = input.title = captions.searchShelf;
  input.setAttribute('aria-label',input.title);
  input.value = shelfQuery;
  tools.append(input);
  const list = element('div','');
  body.append(tools,list);
  const selected = new Set(), fileSelections = new Map();
  const sort = shelfButton(tools,'sort-precedence',captions.byName,() => { byName = !byName; draw(); });
  shelfTree ??= tree;
  const mode = shelfButton(tools,'list-tree',captions.asTree,() => { shelfTree = !shelfTree; draw(); });
  const exportButton = shelfButton(tools,'export',captions.exportSelected,() => send('exportShelf',{shelfIds:[...selected]}));
  const deleteButton = shelfButton(tools,'trash',captions.deleteSelected,() => send('deleteShelf',{shelfIds:[...selected]}));
  function update() { exportButton.hidden = deleteButton.hidden = !selected.size; }
  let matches;
  function draw() {
    update();
    sort.setAttribute('aria-label',sort.title = byName ? captions.byDate : captions.byName);
    mode.setAttribute('aria-label',mode.title = shelfTree ? captions.asList : captions.asTree);
    sort.setAttribute('aria-pressed',String(byName));
    mode.setAttribute('aria-pressed',String(!!shelfTree));
    list.replaceChildren();
    const visible = entries.filter(entry => !matches || matches.has(entry.id));
    if (byName) visible.sort((a,b) => a.name.localeCompare(b.name));
    if (!visible.length) list.append(element('span','shelf-meta',captions.noMatches));
    for (const entry of visible) renderEntry(entry);
  }
  function search() {
    clearTimeout(shelfTimer);
    const sequence = ++shelfSequence;
    shelfQuery = input.value;
    selected.clear();
    fileSelections.clear();
    shelfResults = undefined;
    if (!shelfQuery.trim()) { matches = undefined; draw(); return; }
    matches = new Map();
    list.replaceChildren();
    update();
    shelfResults = results => { matches = new Map(results); draw(); };
    shelfTimer = setTimeout(() => send('searchShelf',{query:shelfQuery,sequence}),150);
  }
  input.oninput = search;
  search();
  function renderEntry(entry) {
    const paths = matches && new Set(matches.get(entry.id));
    const files = paths ? entry.files.filter(file => paths.has(file.path)) : entry.files;
    const {summary,children} = groupHeader(list,entry.id,entry.name,files.length,!!matches);
    const meta = [entry.branchName || entry.baseCommitHash.slice(0,8),new Date(entry.timestamp).toLocaleString()].filter(Boolean).join(' · ');
    summary.title = entry.name + ' · ' + meta;
    summary.append(element('span','shelf-meta',meta));
    context(summary,'shelfEntry',{shelfId:entry.id});
    shelfCheck(summary,entry.name,entry.id,selected,update);
    const chosen = fileSelections.get(entry.id) || new Set();
    fileSelections.set(entry.id,chosen);
    const restore = shelfButton(summary,'cloud-download',captions.restoreSelected,
      () => send('unshelve',{shelfId:entry.id,paths:[...chosen]}));
    restore.hidden = !chosen.size;
    const renderFiles = () => {
      if (children.children.length) return;
      const folders = new Map();
      for (const file of files) {
        let parent = children, directory = entry.id;
        const parts = file.path.split('/');
        const name = parts.pop();
        if (shelfTree) for (const part of parts) {
          directory += '/' + part;
          if (!folders.has(directory)) folders.set(directory,groupHeader(parent,directory,part,undefined,true).children);
          parent = folders.get(directory);
        }
        const data = {shelfId:entry.id,path:file.path};
        const row = element('div','shelf-tools');
        shelfCheck(row,file.path,file.path,chosen,() => { restore.hidden = !chosen.size; });
        const button = element('button','shelf-file');
        const status = {modified:'M',added:'A',renamed:'R',deleted:'D'}[file.status];
        button.append(element('span','status ' + status,status),element('span','name',shelfTree ? name : file.path));
        button.title = file.path;
        context(button,'shelfFile',data);
        button.onclick = () => send('previewShelf',data);
        row.append(button);
        parent.append(row);
      }
    };
    if (matches || expanded.has(entry.id)) renderFiles();
    summary.onclick = renderFiles;
  }
}
function section(parent, key, title, staged, directory, count, listId) {
  const folder = count === undefined;
  const details = element('details',folder ? 'folder' : 'group');
  const summary = element('summary','heading');
  summary.append(element('span','codicon codicon-chevron-right'));
  summary.listId = listId;
  const info = folderInfo[staged + '/' + directory];
  if (folder) {
    const item = summary.change = {directory,staged,listId};
    summary.oncontextmenu = event => changeMenu(event,item);
    summary.onclick = event => {
      if (event.button === 2) return;
      if (event.ctrlKey || event.metaKey || event.shiftKey) event.preventDefault();
      selectItem(item,event);
    };
  }
  if (folder && selectedPaths.size && members(summary.change).every(isPicked)) summary.className = 'heading picked';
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
      const scope = listId ? {listId} : {};
      if (kind === 'cycleSort' || kind === 'toggleTree') send(kind);
      else if (kind === 'openChanges') send('openChanges',{staged,...scope});
      else send('bulk',{action:kind, folder:directory,...scope});
    };
    actions.append(button);
    return button;
  }
  if (!folder) {
    const sort = action('cycleSort','sort-precedence','Sort Changes: ' + sortMode + ' (Click to switch)');
    sort.setAttribute('aria-pressed',String(sortMode !== 'Path'));
    action('toggleTree',tree ? 'list-flat' : 'list-tree',tree ? 'View as List' : 'View as Tree');
    action('openChanges','diff-multiple','Open Changes');
  }
  if (staged) action('unstage','remove',folder ? 'Unstage Changes' : 'Unstage All Changes');
  else {
    if (!listId) action('discard','discard',folder ? 'Discard Changes' : 'Discard All Changes');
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
function describeProblems(row,file) {
  row.dataset.severity = String(file.severity || 0);
  row.title = file.problems ? file.problems + (file.problems === 1 ? ' problem' : ' problems') : '';
}
function patchBadges(badges) {
  if (virtual) {
    const changes = new Map(badges.map(change => [change.path,change]));
    for (const file of rows) if (changes.has(file.path)) Object.assign(file,changes.get(file.path));
    for (const info of Object.values(folderInfo)) info.severity = 0;
    if (tree) for (const file of rows) if (file.severity) {
      let path = file.path;
      while (path.includes('/')) {
        path = path.slice(0,path.lastIndexOf('/'));
        const info = folderInfo[file.staged + '/' + path];
        if (info) info.severity = Math.max(info.severity,file.severity);
      }
    }
    virtual.invalidate();
    return;
  }
  const folders = new Set();
  const updates = new Map(badges.map(change => [change.path,change]));
  for (const entry of fileNodes.values()) {
    const change = updates.get(entry.file.path);
    if (!change || (entry.file.severity === change.severity && entry.file.problems === change.problems)) continue;
    const {file,node} = entry;
    Object.assign(file,change);
    describeProblems(node,file);
    if (tree) for (let folder = node.closest('.folder'); folder; folder = folder.parentElement.closest('.folder'))
      folders.add(folder);
  }
  for (const folder of folders) {
    const [summary,children] = folder.children;
    summary.querySelector('.problem-error,.problem-warning')?.remove();
    const severity = children.querySelector('.row[data-severity="2"]') ? 2 : children.querySelector('.row[data-severity="1"]') ? 1 : 0;
    if (severity) summary.append(badge(severity,'●'));
  }
}
const popup = get('changesMenu');
let anchor, scoped = false;
function members(item) {
  return item.directory ? rows.filter(f => f.staged === item.staged && (!item.listId || item.listId === f.listId)
    && f.path.startsWith(item.directory + '/')) : [item];
}
function treeItems(includeCollapsed = false) {
  if (virtual) return includeCollapsed ? virtual.allFiles() : virtual.items();
  const items = [];
  function visit(node) {
    if (node.change) { items.push(node.change); return; }
    for (const child of node.children) {
      visit(child);
      if (!includeCollapsed && node.open === false) break;
    }
  }
  visit(list);
  return items;
}
function highlight() {
  for (const {file,node} of fileNodes.values()) node.className = isPicked(file) ? 'row selected' : 'row';
  for (const heading of list.querySelectorAll('.folder > summary')) {
    if (heading.change) heading.className = members(heading.change).every(isPicked) ? 'heading picked' : 'heading';
  }
}
function selectItem(item,event = {}) {
  const toggle = event.ctrlKey || event.metaKey;
  const items = event.shiftKey ? treeItems() : [];
  const index = target => items.findIndex(i => target && i.path === target.path && i.directory === target.directory
    && i.staged === target.staged && i.listId === target.listId);
  const a = index(anchor), b = index(item);
  if (!toggle) clearSelection();
  if (a >= 0 && b >= 0) {
    for (const i of items.slice(Math.min(a,b),Math.max(a,b)+1)) {
      if (!i.directory || i === items[a] || i === items[b]) for (const f of members(i)) pick(f);
    }
  } else {
    anchor = item;
    const files = members(item), remove = toggle && files.every(isPicked);
    for (const f of files) {
      if (!remove) pick(f);
      else {
        selectedPaths.delete(f.path);
        selectedStaged.delete(f.path);
      }
    }
  }
  highlight();
}
function menuSelection(item) {
  if (!members(item).every(isPicked)) selectItem(item);
  const ordered = new Map();
  for (const file of treeItems(true)) {
    if (!file.directory && isPicked(file)) ordered.set(file.path,file);
  }
  // A folder can include files beyond the virtual tree's loaded rows.
  if (ordered.size < selectedPaths.size) for (const file of rows) if (isPicked(file)) ordered.set(file.path,file);
  return [...ordered.values()];
}
function scopeCommit(paths) {
  scoped = true;
  included.clear();
  for (const path of paths) included.add(path);
  fileNodes.clear();
  lastLists = '';
  render(rows,tree,folderInfo,currentLists,activeGroup);
  message.focus();
}
let currentLists = [];
function changeMenu(event,item) {
  event.preventDefault();
  event.stopPropagation();
  if (isLoading) return;
  const files = menuSelection(item);
  const paths = files.map(file => file.path);
  if (!paths.length) return;
  const data = {paths,stagedPaths:files.filter(f => f.staged).map(f => f.path)};
  const onlyStaged = files.every(f => f.staged);
  const conflict = files.some(f => f.status === 'U');
  const untracked = files.every(f => f.status === '?');
  const commonList = files.every(f => f.listId === files[0].listId) ? files[0].listId : undefined;
  showMenu(false);
  popup.replaceChildren();
  function separator() {
    const line = element('div');
    line.setAttribute('role','separator');
    popup.append(line);
  }
  function add(action,icon,title,key,disabled = false) {
    const button = element('button','');
    button.dataset.action = action;
    button.setAttribute('role','menuitem');
    button.disabled = disabled;
    button.append(element('span','codicon codicon-' + icon),element('span','',title));
    if (key) button.append(element('span','hint',key));
    button.onclick = () => {
      popup.hidden = true;
      if (action === 'commitFiles') scopeCommit(paths);
      else if (action === 'showDiff' && files.length === 1) openChange(files[0],data);
      else if (action === 'editList') send(action,{...data,listId:commonList || activeGroup});
      else if (action === 'shelve' || action === 'silentShelve') send(action,{...data,listId:commonList});
      else send(action,data);
    };
    popup.append(button);
  }
  add('commitFiles','check','Commit Files...',shortcut);
  add('rollback','discard','Rollback...',null,conflict);
  add('moveList','folder-opened','Move to Another Changelist...');
  separator();
  add('showDiff','diff','Show Diff');
  add('diffNewTab','split-horizontal','Show Diff in a New Tab');
  if (files.length === 1 && files[0].status === 'M') add('hunkAction','list-selection','Hunk Actions...');
  add('open','go-to-file','Jump to Source','F4');
  add('copyReference','copy','Copy Path/Reference...');
  add('showLocalHistory','history','Show Local History');
  add('compareLocalHistory','git-compare','Compare with Local History');
  add('compareRef','git-compare','Compare with Branch, Tag or Revision...');
  separator();
  add('deleteFiles','trash','Delete...','Delete',!untracked);
  add('stage','plus','Add to VCS',null,onlyStaged);
  if (files.some(f => f.staged)) add('unstage','remove','Unstage Changes');
  add('ignoreFile','exclude','Add to .gitignore',null,!untracked);
  separator();
  add('newList','new-folder','New Changelist...');
  add('editList','edit','Edit Changelist...');
  add('selectionPatch','diff','Create Patch from Local Changes...',null,conflict);
  add('copyPatch','clippy','Copy as Patch to Clipboard',null,conflict);
  add('shelve','archive','Shelve Changes...',null,conflict);
  add('silentShelve','archive','Shelve Silently',null,conflict);
  popup.hidden = false;
  popup.scrollTop = 0;
  popup.style.left = Math.max(0,Math.min(event.clientX,window.innerWidth-popup.offsetWidth))+'px';
  popup.style.top = Math.max(0,Math.min(event.clientY,window.innerHeight-popup.offsetHeight))+'px';
  popup.querySelector('button:enabled').focus();
  return paths;
}
document.addEventListener('pointerdown',e => { if (!popup.contains(e.target)) popup.hidden = true; });
window.addEventListener('blur',() => popup.hidden = true);
popup.onkeydown = e => {
  const items = [...popup.querySelectorAll('button:enabled')];
  if (e.key === 'Escape' || e.key === 'Tab') {
    popup.hidden = true;
    if (e.key === 'Escape') { e.preventDefault(); list.focus(); }
    return;
  }
  if (e.key === 'Home' || e.key === 'End') {
    e.preventDefault();
    items[e.key === 'Home' ? 0 : items.length - 1]?.focus();
    return;
  }
  const action = ({F4:'open',Delete:'deleteFiles'})[e.key] ||
    (e.key === 'Enter' && (e.ctrlKey || e.metaKey) ? 'commitFiles' : undefined);
  if (action) { e.preventDefault(); items.find(i => i.dataset.action === action)?.click(); }
  if (['ArrowDown','ArrowUp'].includes(e.key)) {
    e.preventDefault();
    items[(items.indexOf(document.activeElement)+items.length+(e.key === 'ArrowDown'?1:-1))%items.length].focus();
  }
};
let current, activeGroup;
function openChange(file,selection = {}) {
  current = file;
  send('diff', {...selection,path:file.path, staged:file.staged});
}
function navigateChange(direction) {
  const files = rows.filter(file => file.status === 'M' && (!activeGroup || file.listId === activeGroup));
  if (!files.length) return;
  const at = files.findIndex(file => file.path === current?.path && file.staged === current.staged);
  const next = files[at < 0 ? (direction > 0 ? 0 : files.length - 1) : (at + direction + files.length) % files.length];
  openChange(next);
  for (const {file,node} of fileNodes.values()) if (file === next) node.scrollIntoView?.({block:'nearest'});
}
function fileRow(file, name, directory) {
  const row = element('div',isPicked(file) ? 'row selected' : 'row');
  const label = element('button','file');
  label.title = (file.oldPath ? file.oldPath + ' → ' : '') + file.path;
  const selection = () => isPicked(file) ? [...selectedPaths] : [file.path];
  const shelfTarget = (paths = selection()) => {
    return {paths, changelistId:paths.length === 1 ? file.listId : undefined};
  };
  const updateContext = paths => context(row,'changeFile',{...shelfTarget(paths),historyPath:file.path});
  updateContext();
  row.draggable = true;
  row.change = file;
  row.listId = file.listId;
  row.dataset.filePath = row.dataset.path = file.path;
  row.dataset.nodeType = 'file';
  row.oncontextmenu = event => {
    updateContext(event && changeMenu(event,file));
  };
  row.ondragstart = event => {
    dragged = selection();
    event.dataTransfer.setData('text/plain',dragged.join('\\n'));
    event.dataTransfer.effectAllowed = 'move';
  };
  row.ondragend = () => { dragged = []; };
  label.onclick = event => {
    if (event?.button === 2) return;
    label.focus({preventScroll:true});
    selectItem(file,event);
  };
  row.onclick = event => {
    if (event.target === row || event.target === status) label.onclick(event);
  };
  label.ondblclick = event => {
    if (!event.ctrlKey && !event.metaKey && !event.shiftKey) openChange(file);
  };
  row.ondblclick = event => {
    if (event.target === row || event.target === status) label.ondblclick(event);
  };
  label.onkeydown = event => {
    if (event.key !== 'Enter' || event.isComposing) return;
    event.preventDefault();
    if (!event.repeat) openChange(file);
  };
  label.append(themedIcon(file.icon,fileIcon(name)), element('span','name',name));
  if (directory) label.append(element('span','dir',directory));
  if ((checkboxes || scoped) && (file.staged || !stagedPaths.has(file.path))) {
    const box = element('input','commit-checkbox');
    box.type = 'checkbox';
    box.checked = included.has(file.path);
    box.title = (file.staged ? 'Include staged changes · ' : 'Include working changes · ') + file.path;
    box.setAttribute('aria-label',box.title);
    box.onchange = () => {
      if (box.checked) included.add(file.path); else included.delete(file.path);
    };
    row.append(box);
  }
  row.append(label);
  const code = file.status;
  const status = element('span','status ' + (code === 'U' ? 'conflict' : code === '?' ? 'untracked' : code),code);
  status.title = ({A:'Added', M:'Modified', D:'Deleted', '?':'Untracked', R:'Renamed', U:'Unresolved'})[file.status];
  describeProblems(row,file);
  if (file.hunkBadge) label.title += ' · ' + file.hunkBadge;
  row.append(status);
  return row;
}
let fileNodes = new Map();
let virtual;
function virtualFiles(lists, activeList, membersToShow = rows) {
  const groups = new Map(lists.map(item => [item.id, []]));
  if (lists.length > 1) for (const file of membersToShow) groups.get(file.listId)?.push(file);
  const model = [];
  function group(parent, members, staged, listId) {
    const files = members.filter(file => file.staged === staged);
    if (!files.length) return;
    const title = staged ? 'Staged Changes' : 'Changes';
    const key = (listId ? listId + '/' : '') + title;
    const root = {key, args:[key,title,staged,'',files.length,listId], children:[]};
    parent.push(root);
    const folders = new Map();
    for (const file of files) {
      let container = root, directory = '';
      if (tree) for (const part of file.path.split('/').slice(0,-1)) {
        directory += (directory ? '/' : '') + part;
        const id = key + '/' + directory;
        if (!folders.has(id)) {
          const folder = {key:id,args:[id,part,staged,directory,undefined,listId],children:[]};
          folders.set(id,folder);
          container.children.push(folder);
        }
        container = folders.get(id);
      }
      container.children.push({file});
    }
  }
  if (lists.length > 1) {
    for (const item of lists) {
      const members = groups.get(item.id);
      const entry = {key:item.id,item,count:new Set(members.map(file => file.path)).size,children:[]};
      model.push(entry);
      for (const staged of [true,false]) group(entry.children,members,staged,item.id);
    }
  } else for (const staged of [true,false]) group(model,membersToShow,staged);
  let flat, first, last, visible = new Map(), height;
  function flatten() {
    flat = [];
    function visit(items,depth) {
      for (const item of items) {
        item.depth = depth;
        flat.push(item);
        if (item.children && !collapsed.has(item.key)) visit(item.children,depth+1);
      }
    }
    visit(model,0);
    visible.clear();
    paint(true);
  }
  function build(entry) {
    const box = element('div','viewport-row');
    box.style.paddingLeft = 'calc(' + entry.depth + ' * var(--idea-tree-indent, 8px))';
    if (entry.file) {
      const file = entry.file, path = file.path.split('/');
      const node = fileRow(file,path.pop(),tree ? '' : path.join('/'));
      box.append(node);
    } else {
      if (entry.item) listHeader(box,entry.item,entry.key === activeList,entry.count);
      else section(box,...entry.args);
      const details = box.children[0];
      details.ontoggle = () => {
        if (!box.isConnected || details.open === !collapsed.has(entry.key)) return;
        if (details.open) collapsed.delete(entry.key); else collapsed.add(entry.key);
        const index = flat.indexOf(entry);
        flatten();
        focus(index);
      };
    }
    if (isLoading) for (const button of box.querySelectorAll('button')) button.disabled = true;
    return box;
  }
  function paint(force = false) {
    if (!root || !virtual) return;
    if (force || !height) height = Math.ceil(parseFloat(getComputedStyle(list).fontSize) * 1.9);
    const top = -list.getBoundingClientRect().top;
    const start = Math.min(flat.length,Math.max(0,Math.floor(top / height) - 8));
    const end = Math.max(start,Math.min(flat.length,Math.ceil((top + window.innerHeight) / height) + 8));
    if (!force && first === start && last === end) return;
    first = start; last = end;
    const active = document.activeElement;
    const fragment = document.createDocumentFragment(), next = new Map();
    function spacer(count) {
      const node = element('div','viewport-gap');
      node.style.height = (count * height) + 'px';
      fragment.append(node);
    }
    spacer(start);
    fileNodes.clear();
    for (let i=start;i<end;i++) {
      const entry = flat[i], box = visible.get(i) || build(entry);
      box.style.height = height + 'px';
      box.dataset.index = String(i);
      if (entry.file) fileNodes.set(entry.file.staged + '/' + entry.file.path, {file:entry.file,node:box.children[0]});
      next.set(i,box);
      fragment.append(box);
    }
    spacer(flat.length-end);
    if (membersToShow.length < rows.length) {
      const more = element('button','load-remaining','Show remaining ' + (rows.length - membersToShow.length) + ' files');
      more.title = 'Preview limited to ' + membersToShow.length + ' files. Load more';
      more.onclick = () => virtualFiles(lists,activeList);
      fragment.append(more);
    }
    visible = next;
    list.replaceChildren(fragment);
    if (active && list.contains(active)) active.focus({preventScroll:true});
  }
  function focus(index) {
    if (index < 0 || index >= flat.length) return;
    const y = list.getBoundingClientRect().top + index * height;
    if (y < 0 || y + height > window.innerHeight) window.scrollBy(0,y < 0 ? y : y + height - window.innerHeight);
    paint();
    visible.get(index)?.querySelector('summary,.file')?.focus({preventScroll:true});
  }
  function allFiles(items = model) {
    return items.flatMap(item => item.file ? [item.file] : allFiles(item.children));
  }
  virtual = {paint, allFiles, items:() => flat.flatMap(({file,args}) => file ? [file] : args?.[3]
    ? [{directory:args[3],staged:args[2],listId:args[5]}] : []), invalidate() { visible.clear(); paint(true); }};
  virtual.navigate = event => {
    const box = event.target.closest('.viewport-row');
    if (!box) return;
    const i = Number(box.dataset.index);
    const next = {ArrowUp:i-1,ArrowDown:i+1,Home:0,End:flat.length-1}[event.key];
    if (next !== undefined) { event.preventDefault(); focus(next); }
  };
  flatten();
}
list.onkeydown = event => {
  if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'a') return virtual?.navigate(event);
  event.preventDefault();
  event.stopPropagation();
  const focused = event.target.closest('.row,summary');
  const id = focused?.listId ?? activeGroup;
  const files = treeItems().filter(item => !item.directory && (currentLists.length <= 1 || item.listId === id));
  clearSelection();
  for (const file of files) pick(file);
  anchor = files[0];
  highlight();
};
let paintPending = false;
function scheduleFiles() {
  if (!virtual || paintPending) return;
  paintPending = true;
  requestAnimationFrame(() => { paintPending = false; virtual?.paint(); });
}
window.addEventListener('scroll', scheduleFiles, {passive:true});
window.addEventListener('resize', () => virtual?.paint(true));
if (typeof ResizeObserver !== 'undefined') {
  new ResizeObserver(scheduleFiles).observe(document.body);
  new ResizeObserver(([entry]) => {
    message.style.setProperty('--tools-height', entry.borderBoxSize[0].blockSize + 'px');
  }).observe(document.querySelector('.tools'), { box: 'border-box' });
}

const sameFile = (file, previous) => previous &&
  ['path','status','oldPath','staged','listId','hunkBadge','icon','severity','problems'].every(key => file[key] === previous[key]);
function render(files, asTree = false, folders = {}, lists = [], activeList) {
  currentLists = lists;
  popup.hidden = true;
  stagedPaths = new Set(files.filter(file => file.staged).map(file => file.path));
  const available = new Set(files.map(file => file.path));
  const retained = new Map();
  for (const file of files) {
    if (selectedPaths.has(file.path) && (!retained.has(file.path) || isPicked(file))) retained.set(file.path,file);
  }
  clearSelection();
  for (const file of retained.values()) pick(file);
  if (anchor?.path) anchor = retained.get(anchor.path) || files.find(f => f.path === anchor.path && f.staged === anchor.staged);
  for (const path of included) if (!available.has(path)) included.delete(path);
  const key = JSON.stringify([lists,activeList,scoped,checkboxes,sortMode]);
  const sameLists = !virtual && key === lastLists;
  if (files.length > 200) {
    rows = files;
    tree = asTree;
    folderInfo = folders;
    virtualFiles(lists,activeList,files.slice(0,500));
    return;
  }
  virtual = undefined;

  lastLists = key;
  if (sameLists && tree === asTree && rows.length === files.length &&
      files.every((file,i) => file.path === rows[i].path && file.staged === rows[i].staged && file.listId === rows[i].listId) &&
      JSON.stringify(folderInfo) === JSON.stringify(folders)) {
    for (const file of files) {
      const entry = fileNodes.get(file.staged + '/' + file.path + '/' + file.listId);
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
  const groups = new Map(lists.map(item => [item.id, []]));
  if (lists.length > 1) {
    for (const file of files) groups.get(file.listId)?.push(file);
    for (const item of lists) {
      const members = groups.get(item.id);
      const parent = listHeader(fragment,item,item.id === activeList,new Set(members.map(file => file.path)).size);
      renderGroup(parent,members,true,item.id);
      renderGroup(parent,members,false,item.id);
    }
  } else {
    renderGroup(fragment,files,true);
    renderGroup(fragment,files,false);
  }
  function renderGroup(container,members,staged,listId) {
    const group = members.filter(file => file.staged === staged);
    if (!group.length) return;
    const title = staged ? 'Staged Changes' : 'Changes';
    const keyPrefix = listId ? listId + '/' + title : title;
    const body = section(container,keyPrefix,title,staged,'',group.length,listId);
    const folders = new Map();
    for (const file of group) {
      const path = file.path.split('/');
      const name = path.pop();
      let parent = body, key = keyPrefix;
      if (tree) for (const part of path) {
        key += '/' + part;
        if (!folders.has(key)) folders.set(key,section(parent,key,part,staged,key.slice(keyPrefix.length + 1),undefined,listId));
        parent = folders.get(key);
      }
      const id = staged + '/' + file.path + '/' + file.listId;
      const cached = previous.get(id);
      const node = sameFile(file, cached?.file) ? cached.node : fileRow(file,name,tree ? '' : path.join('/'));
      node.className = isPicked(file) ? 'row selected' : 'row';
      fileNodes.set(id, {file,node});
      parent.append(node);
    }
  }
  list.replaceChildren(fragment);
  if (scroll !== undefined) document.scrollingElement.scrollTop = scroll;
}
get('repository').onchange = e => send('repository', {path:e.target.value});
const captions = ${JSON.stringify({
  active: t('Active Changelist'), activate: t('Set Active Changelist'), commitList: t('Commit Changelist...'),
  searchShelf: t('Search names, files or patch content'), byName: t('Sort by Name'), byDate: t('Sort by Date'),
  asTree: t('Tree'), asList: t('List'), deleteSelected: t('Delete Selected Shelves'),
  exportSelected: t('Export Selected Shelves'), restoreSelected: t('Unshelve Selected Files'), noMatches: t('No matches'),
  shelf: t('Shelf'), shelve: t('Shelve Changes...'),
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
  get('fixup').disabled = !rows.length || isLoading;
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
get('templates').onclick = () => send('templates');
get('options').onclick = () => {
  const drawer = get('drawer');
  drawer.hidden = !drawer.hidden;
  if (!drawer.hidden) send('signingStatus');
  get('options').setAttribute('aria-expanded', String(!drawer.hidden));
};
function commitFiles(action) {
  showMenu(false);
  send('commit', {message:message.value, ...(action === 'fixup' ? {fixup:true} : {}), push:action === 'push', sync:action === 'sync',
    ...(checkboxes || scoped ? { included:[...included] } : {}), paths:rows.filter(f => f.staged).map(f => f.path)});
}
function branchAction(action) {
  showMenu(false);
  send(action, {branch});
}
get('commit').onclick = () => primary === 'commit' ? commitFiles('commit') : branchAction(primary);
for (const action of ['push','sync','fixup']) get(action).onclick = () => commitFiles(action);
for (const action of ['newList','shelve']) get(action).onclick = () => { showMenu(false); send(action); };
get('pushDialog').onclick = () => { showMenu(false); send('pushDialog'); };
get("createPatch").onclick = () => { showMenu(false); send("createPatch"); };
get("stash").onclick = () => { showMenu(false); send("stash"); };
get('pushOnly').onclick = () => branchAction('push');
get('pullOnly').onclick = () => branchAction('pull');
window.addEventListener('message', ({data}) => {
  if (data.type === 'signingStatus') {
    if (data.root !== root) return;
    const box = get('signingStatus');
    const { label, issues } = data.status;
    box.hidden = false;
    box.replaceChildren(element('span', 'codicon codicon-' + (issues.length ? 'warning' : 'info')), ' ' + [label, ...issues].join(' · '));
    box.title = box.textContent;
    return;
  }
  if (data.type === 'committed') {
    if (root === data.root && scoped) {
      scoped = false;
      included.clear();
      fileNodes.clear();
      lastLists = '';
      render(rows,tree,folderInfo,currentLists,activeGroup);
    }
    return;
  }
  if (data.type === 'silentShelveSelection') {
    if (root === data.root) send('silentShelve',{paths:[...(selectedPaths.size ? selectedPaths : included)]});
    return;
  }
  if (data.type === 'focusMessage') return message.focus();
  if (data.type === 'navigateChange') return navigateChange(data.direction);
  if (data.type === 'shelfResults') {
    if (root === data.root && data.sequence === shelfSequence) shelfResults?.(data.results);
    return;
  }
  if (data.type === 'treeIndent') return document.documentElement.style.setProperty('--idea-tree-indent', data.indent + 'px');
  if (data.badges) {
    if (root === data.root) patchBadges(data.badges);
    return;
  }
  if (root !== data.root || checkboxes !== !!data.checkboxes) {
    scoped = false;
    anchor = undefined;
    checkboxes = !!data.checkboxes;
    included.clear();
    fileNodes.clear();
  }
  const wasLoading = isLoading;
  isLoading = data.isLoading === true;
  get('progress').hidden = !isLoading;
  if (isLoading || root !== data.root || branch !== data.branch) { popup.hidden = true; showMenu(false); }
  if (root !== data.root) {
    current = undefined;
    virtual = undefined;
    fileNodes.clear();
    clearSelection();
    dragged = [];
    lastLists = lastShelf = '';
    clearTimeout(shelfTimer);
    shelfQuery = '';
    shelfSequence++;
    tree = undefined;
    rows = [];
  }
  if (root !== data.root) {
    get('signingStatus').hidden = true;
    root = data.root;
    if (root && !get('drawer').hidden) send('signingStatus');
  }
  get('empty').hidden = !!root;
  document.querySelector('main').hidden = !root;
  if (!root) {
    get('searching').hidden = true;
    get('welcome').hidden = false;
    get('noFolder').hidden = get('openFolder').hidden = !!data.hasFolder;
    get('noRepository').hidden = get('initRepository').hidden = !data.hasFolder;
    return;
  }
  ({branch, upstream, ahead, behind} = data);
  message.placeholder = 'Message (' + shortcut + ' to commit' + (branch ? ' on "' + branch + '"' : '') + ')';
  const selector = get('repository');
  selector.hidden = data.repositories.length < 2;
  if (selector.length !== data.repositories.length || data.repositories.some((v,i) => selector.options[i]?.value !== v))
    selector.replaceChildren(...data.repositories.map(v => new Option(v,v)));
  selector.value = root;
  if (data.message !== undefined && message.value !== data.message) message.value = data.message;
  if (data.files) {
    sortMode = data.sortMode ?? 'Path';
    render(data.files,data.tree,data.folders,data.lists,data.activeList);
    activeGroup = data.activeList;
    renderShelf(data.shelves || []);
  }
  if (wasLoading !== isLoading || (isLoading && data.files))
    for (const field of document.querySelectorAll('main :is(button,input,select,textarea)')) field.disabled = isLoading;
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

export function submoduleGraphHtml(view: Webview, path: string, old: string | undefined, next: string | undefined, log: string) {
  const { nonce, meta } = webviewSecurity(view);
  const hashes = new Set<string>();
  const rows = log.trimEnd().split('\n').map(line => {
    const match = /^([ |*\\/._-]*\*[ |*\\/._-]*)([a-f0-9]{40}|[a-f0-9]{64})( .*)?$/.exec(line);
    if (!match) return text(line);
    const [, lanes, hash, subject] = match;
    hashes.add(hash);
    return `${lanes}<button data-hash="${hash}">${hash.slice(0, 10)}${text(subject || '')}</button>`;
  });
  const html = `<!doctype html><html><head>${meta}<style nonce="${nonce}">
    button { font:inherit; white-space:pre; color:inherit; background:none; border:none; padding:0; cursor:pointer }
    button:hover,button:focus { background:var(--vscode-list-hoverBackground) }
    pre,code { font-family:var(--vscode-editor-font-family) }
    code { color:var(--vscode-textLink-foreground); overflow-wrap:anywhere }
    pre { line-height:1.6; overflow:auto }
  </style></head><body><h2>${text(path)}</h2>
  <code>${text(old || '—')} → ${text(next || '—')}</code>
  <pre>${log ? rows.join('\n') : text(t('No commits in this range.'))}</pre>
  <script nonce="${nonce}">
    const api = acquireVsCodeApi();
    document.addEventListener('click', event => {
      if (event.target.dataset.hash) api.postMessage(event.target.dataset.hash);
    });
  </script></body></html>`;
  return { html, hashes };
}

export function commandFooter() {
  return `<details class="command-preview" open>
    <summary>${text(t('Git command'))}</summary>
    <div><code aria-live="polite"></code>
      <button type="button" class="codicon codicon-copy" title="${text(t('Copy Command'))}" aria-label="${text(t('Copy Command'))}" disabled></button>
    </div>
  </details>`;
}
