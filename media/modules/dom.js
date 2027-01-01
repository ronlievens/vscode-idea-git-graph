import { locale } from './state.js';

const t = (key, values = {}) => {
  return key.replace(/\{(\w+)\}/g, (match, name) => Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match);
};
const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  return node;
};
const button = (label, title, handler, className = '') => {
  const node = el('button', className, label);
  node.type = 'button';
  if (title) {
    node.title = title;
    if (!label || !/[a-z0-9]/i.test(label)) node.setAttribute('aria-label', title);
  }
  node.addEventListener('click', handler);
  return node;
};
const clear = (node) => node.replaceChildren();
const timestamp = new Intl.DateTimeFormat(locale, {
  year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric'
});
const displayDate = (value) => {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : timestamp.format(date);
};
const relativeTime = new Intl.RelativeTimeFormat(locale, { numeric: 'auto' });
const timeUnits = [['year', 31536000], ['month', 2592000], ['week', 604800], ['day', 86400], ['hour', 3600], ['minute', 60], ['second', 1]];
const relativeDate = (value) => {
  const seconds = (value.getTime() - Date.now()) / 1000;
  const [unit, size] = timeUnits.find(([, size]) => Math.abs(seconds) >= size) || timeUnits.at(-1);
  return relativeTime.format(Math.round(seconds / size), unit);
};
const icon = (name) => {
  const node = el('span', 'codicon codicon-' + name);
  node.setAttribute('aria-hidden', 'true');
  return node;
};
const fileIcon = (path) => {
  const extension = path.split('.').pop().toLowerCase();
  if (['json', 'jsonc'].includes(extension)) return 'json';
  if (['md', 'markdown'].includes(extension)) return 'markdown';
  if (['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'ico'].includes(extension)) return 'file-media';
  if (extension === 'pdf') return 'file-pdf';
  if (['zip', 'gz', 'tar', '7z'].includes(extension)) return 'file-zip';
  if (['js', 'jsx', 'ts', 'tsx', 'css', 'scss', 'html', 'xml', 'py', 'java', 'go', 'rs', 'c', 'cpp', 'h', 'sh'].includes(extension)) return 'file-code';
  return 'file';
};
const context = (node, values) => node.setAttribute('data-vscode-context', JSON.stringify(values));
const collapsed = new Set();
function pathTree(items, branches = false) {
  const folder = (name, path) => ({ name, path, children: new Map(), entries: [], count: 0 });
  const root = folder('', '');
  for (const item of items) {
    const parts = (branches ? item : item.path).split('/');
    const name = parts.pop();
    let node = root;
    for (const part of parts) {
      if (!node.children.has(part)) {
        const child = folder(part, node.path ? node.path + '/' + part : part);
        node.children.set(part, child);
        if (branches) node.entries.push({ child });
      }
      node = node.children.get(part);
      node.count++;
    }
    node.entries.push(branches ? { ref: item, name } : item);
  }
  return root;
}

function group(key, label, count, keys = [key], folderIcon = false) {
  const section = el('details', 'tree-group');
  section.open = !keys.some((item) => collapsed.has(item));
  section.addEventListener('toggle', () => {
    if (key.startsWith('refs:') && refSearch.value.trim()) return;
    for (const item of keys) {
      if (section.open) collapsed.delete(item); else collapsed.add(item);
    }
  });
  const heading = el('summary', 'group-heading');
  if (folderIcon) heading.append(icon('folder'));
  heading.append(el('span', '', label), el('span', 'count', count));
  section.append(heading);
  return section;
}

const refSearch = el('input', 'ref-search-input');
function svgNode(name, attrs) {
  const node = document.createElementNS(svgNS, name);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
  return node;
}
const svgNS = 'http://www.w3.org/2000/svg';

export { collapsed, el, refSearch, t, icon, button, clear, svgNode, displayDate, group, context, pathTree, relativeDate, timestamp, fileIcon };
