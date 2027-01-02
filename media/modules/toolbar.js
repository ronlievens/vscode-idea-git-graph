import { el, t, button, icon, clear, svgNode } from './dom.js';
import { send, session, state } from './state.js';
import { timeline } from './history.js';
import { scrollToCommit, renderCommits } from './virtualList.js';
import { changeQuery, toolbar, filters, search, funnel, popover } from './filterBar.js';
import { prepareGraph } from './graphRenderer.js';

const repository = el('select', 'repository-picker');
repository.hidden = true;
repository.setAttribute('aria-label', t('Repository'));
repository.addEventListener('change', () => send({ type: 'repository', repo: Number(repository.value) }));
const presentationMenu = el('div', 'presentation-menu');
presentationMenu.hidden = true;
presentationMenu.setAttribute('role', 'menu');
const presentation = button('', t('Presentation Settings'), () => showPresentation(presentationMenu.hidden), 'presentation-button');
presentation.setAttribute('aria-label', presentation.title);
presentation.setAttribute('aria-haspopup', 'menu');
presentation.setAttribute('aria-expanded', 'false');
presentation.append(icon('eye'), icon('chevron-down'));
presentationMenu.setAttribute('aria-label', presentation.title);

const edgeToggle = button('', '', () => {
  setEdgeMode(!session.collapseLongEdges);
  send({ type: 'setCollapseLongEdges', collapseLongEdges: session.collapseLongEdges });
  showPresentation(false);
}, 'presentation-option');
edgeToggle.setAttribute('role', 'menuitemcheckbox');
edgeToggle.setAttribute('aria-checked', 'true');
edgeToggle.append(icon('check'), document.createTextNode(t('Collapse Long Edges (Jump Arrows)')));
presentationMenu.append(edgeToggle);
const options = { highlightOwnCommits: true, dimMergeCommits: true, showCherryPicked: false, showAvatars: true, showLocalAvatars: true, showRemoteAvatars: true, showTimeline: false };
const labels = { graph: 'Graph', subject: 'Subject', author: 'Author', date: 'Date', hash: 'Hash', repo: 'Repo' };

const presentationOptions = {};

for (const [key, label] of [['highlightOwnCommits', 'Highlight Own Commits'], ['dimMergeCommits', 'Dim Merge Commits'], ['showCherryPicked', 'Show Cherry-Picked'], ['showAvatars', 'Show Author Avatars'], ['showTimeline', 'Show Timeline']]) {
  const item = button('', t(label), () => {
    send({ type: 'setGraphOption', key, value: !options[key] });
    showPresentation(false);
  }, 'presentation-option');
  item.setAttribute('role', 'menuitemcheckbox');
  item.setAttribute('aria-checked', String(options[key]));
  item.append(icon('check'), document.createTextNode(t(label)));
  presentationMenu.append(item);
  presentationOptions[key] = item;
}
const columnMenu = el('div', 'column-menu');
presentationMenu.append(columnMenu);
function renderColumns() {
  columnMenu.replaceChildren(el('strong', '', t('Columns')));
  const save = value => send({ type: 'setColumns', columns: value });
  for (const key of [...session.columns, ...Object.keys(labels).filter(name => !session.columns.includes(name))]) {
    const row = el('div', 'column-option');
    const index = session.columns.indexOf(key);
    const toggle = button('', t(labels[key]), () => save(index < 0 ? [...session.columns, key] : session.columns.filter(k => k !== key)), 'presentation-option');
    toggle.setAttribute('role', 'menuitemcheckbox');
    toggle.setAttribute('aria-checked', String(index >= 0));
    toggle.disabled = index >= 0 && session.columns.length === 1;
    toggle.append(icon('check'), document.createTextNode(t(labels[key])));
    row.append(toggle);
    if (index >= 0) for (const step of [-1, 1]) {
      const move = button(step < 0 ? '←' : '→', t(step < 0 ? 'Move column left' : 'Move column right'), () => {
        const order = [...session.columns];
        order.splice(index, 1);
        order.splice(index + step, 0, key);
        save(order);
      }, 'text-button');
      move.disabled = !session.columns[index + step];
      row.append(move);
    }
    columnMenu.append(row);
  }
}
renderColumns();
function applyPresentation(values) {
  if (values.columns) { session.columns = values.columns; renderColumns(); }
  for (const key of Object.keys(options)) {
    if (typeof values[key] !== 'boolean') continue;
    options[key] = values[key];
    if (key === 'showTimeline') timeline.hidden = !options.showTimeline;
    if (presentationOptions[key]) presentationOptions[key].setAttribute('aria-checked', String(values[key]));
  }
}
const bisectBar = el('div', 'history-bar');
const statsPanel = el('section', 'stats-panel');
bisectBar.hidden = statsPanel.hidden = true;
function showBisect(info) {
  bisectBar.hidden = !info;
  state.bisectHead = info?.head;
  clear(bisectBar);
  if (!info) return;
  const log = el('select');
  log.title = t('Tested commits');
  log.append(el('option', '', log.title + ' (' + info.tested.length + ')'));
  for (const { status, hash } of info.tested) log.append(el('option', '', status.toUpperCase() + ' ' + hash.slice(0, 8)));
  log.addEventListener('change', () => {
    const entry = info.tested[log.selectedIndex - 1];
    if (entry) scrollToCommit(entry.hash);
    log.selectedIndex = 0;
  });
  bisectBar.append(button(info.label, info.head, () => scrollToCommit(info.head)), log);
  for (const action of ['good', 'bad', 'skip', 'run', 'reset']) {
    const label = action === 'run' ? 'Run Command' : action[0].toUpperCase() + action.slice(1);
    bisectBar.append(button(t(label), '', () => send({ type: 'bisect', action })));
  }
}
const scopes = el('div', 'history-bar');
const statsStatus = el('span');
const chart = el('div', 'stats-chart');
const contributors = el('div', 'stats-authors');
for (const action of ['File', 'Folder', 'Branch']) {
  scopes.append(button(t(action), '', () => {
    statsStatus.textContent = t('Loading…');
    send({ type: 'statistics', action });
  }));
}
scopes.append(statsStatus);
statsPanel.append(scopes, chart, contributors);
const statsToggle = button('', t('History statistics'), () => {
  statsPanel.hidden = !statsPanel.hidden;
  statsToggle.setAttribute('aria-expanded', String(!statsPanel.hidden));
  if (statsPanel.hidden) send({ type: 'statistics', action: 'close' });
  statsStatus.textContent = '';
}, 'presentation-button');
statsToggle.append(icon('graph'));
statsToggle.setAttribute('aria-label', statsToggle.title);
function showStats({ stats: { authors, months }, path, branch }) {
  clear(chart);
  const names = items => items.map(([name, count]) => name + ' (' + count + ')').join(' · ');
  const label = branch.replace(/^refs\/(heads|remotes)\//, '') + (path ? ' · ' + path : '');
  scopes.title = label;
  let commits = 1, churn = 1;
  for (const item of months) {
    commits = Math.max(commits, item.commits);
    churn = Math.max(churn, item.added, item.deleted);
  }
  for (const item of months) {
    const { month, added, deleted } = item;
    const title = month + ' · ' + item.commits + ' commits · +' + added + ' −' + deleted + '\n' + names(item.authors);
    const column = button('', title, () => {
      const [year, number] = month.split('-').map(Number);
      changeQuery({ branch, path, date: month + '-01', until: month + '-' + new Date(year, number, 0).getDate() });
    });
    const svg = svgNode('svg', { width: 48, height: 48 });
    for (const [x, value, max, color] of [[2, item.commits, commits, 'blue'], [17, added, churn, 'green'], [32, deleted, churn, 'red']]) {
      const height = value && Math.max(1, value * 48 / max);
      svg.append(svgNode('rect', { x, y: 48 - height, width: 13, height, class: 'series-' + color }));
    }
    column.append(svg, el('span', '', month));
    chart.append(column);
  }
  chart.scrollLeft = chart.scrollWidth;
  contributors.textContent = label + ' · ' + t('Commits / + / −') + ' · ' + (names(authors) || t('No commits'));
}
function showPresentation(open, focus = true) {
  presentationMenu.hidden = !open;
  presentation.setAttribute('aria-expanded', String(open));
  if (focus) (open ? edgeToggle : presentation).focus();
}
function setEdgeMode(collapse) {
  if (collapse === session.collapseLongEdges) return;
  session.collapseLongEdges = collapse;
  edgeToggle.setAttribute('aria-checked', String(collapse));
  prepareGraph();
  renderCommits();
}
export function mountToolbar() {
  const row = el('div', 'toolbar-row');
  row.append(repository, filters, presentation, statsToggle, funnel);
  toolbar.append(row, search, presentationMenu, popover);
  window.addEventListener('pointerdown', event => {
    if (!popover.hidden && !popover.contains(event.target) && !funnel.contains(event.target)) {
      popover.hidden = true;
      funnel.setAttribute('aria-expanded', 'false');
    }
    if (!presentationMenu.hidden && !presentation.contains(event.target) && !presentationMenu.contains(event.target))
      showPresentation(false, false);
  });
  toolbar.addEventListener('focusout', event => {
    if (!presentationMenu.hidden && !presentationMenu.contains(event.relatedTarget) && event.relatedTarget !== presentation)
      showPresentation(false, false);
  });
}

export { presentationMenu, showPresentation, bisectBar, statsPanel, options, showStats, statsStatus, repository, statsToggle, presentationOptions, applyPresentation, setEdgeMode, showBisect };
