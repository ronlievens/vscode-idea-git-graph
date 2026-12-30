import { el, t, button, icon, displayDate, svgNode } from './dom.js';
import { loadMore, endJump, rowHeight, renderCommits } from './virtualList.js';
import { state, send, session } from './state.js';
import { filters, changeQuery, toolbar } from './filterBar.js';
import { center } from './layout.js';
import { selectRow, clearSelection } from './selection.js';
import { renderDetails } from './detailsPane.js';
import { bisectBar, statsPanel } from './toolbar.js';

const commitList = el('div', 'commit-list');
commitList.setAttribute('role', 'grid');
commitList.setAttribute('aria-label', 'Commit graph');
commitList.setAttribute('aria-multiselectable', 'true');
const sentinel = el('div', 'page-sentinel');
sentinel.setAttribute('aria-hidden', 'true');
const pageStatus = el('div', 'page-status', t('Loading older commits…'));
pageStatus.setAttribute('role', 'status');
const older = button('Load older commits', 'Load older commits', () => loadMore(), 'text-button load-more');
older.hidden = true;
const retry = el('a', 'page-retry', t('Retry loading older commits'));
retry.href = '#';
retry.addEventListener('click', event => { event.preventDefault(); loadMore(); });
pageStatus.hidden = retry.hidden = true;
const jumpBanner = el('div', 'jump-banner');
const jumpLabel = el('span', 'jump-label');
jumpLabel.setAttribute('role', 'status');
jumpBanner.hidden = true;
jumpBanner.append(icon('loading codicon-modifier-spin'), jumpLabel,
  button(t('Cancel'), t('Cancel jump'), () => endJump(true), 'text-button jump-cancel'));
const timeline = el('label', 'timeline');
const scrubber = el('input', 'date-scrubber');
const stamp = el('span', 'scrubber-date');
timeline.hidden = true;
scrubber.type = 'range';
scrubber.min = '0';
scrubber.setAttribute('aria-label', t('Jump through loaded history'));
scrubber.addEventListener('input', () => {
  commitList.scrollTop = Number(scrubber.value) * rowHeight;
  updateTimeline(Number(scrubber.value));
});
function updateTimeline(index) {
  if (timeline.hidden) return;
  scrubber.max = String(Math.max(0, state.commits.length - 1));
  scrubber.value = String(index);
  stamp.textContent = displayDate(state.commits[index]?.date);
  scrubber.setAttribute('aria-valuetext', stamp.textContent);
}
timeline.append(scrubber, stamp);
let activity;

export function mountHistory(shortcuts) {
  activity = window.mountActivity({ el, button, svgNode, send, filters, center, changeQuery,
    repositoryName: i => session.rootNames[i] || state.rootName || 'Repository',
    choose(hash) {
      if (!state.refs.roots) return selectRow(hash);
      session.selectedHashes = [hash];
      state.selected = hash;
      state.details = state.compare = undefined;
      send({ type: 'activityDetail', hash, request: ++session.detailRequest });
      renderDetails();
    },
    switchView(active) {
      center.classList[active ? 'add' : 'remove']('activity-open');
      if (!active && state.selected && !session.positions.has(state.selected)) clearSelection();
      if (!active) { renderCommits(); renderDetails(); }
    }
  });
  center.append(toolbar, bisectBar, statsPanel, timeline, jumpBanner, activity.panel, commitList, shortcuts, pageStatus, retry, older);
}

export { activity, older, pageStatus, retry, commitList, timeline, jumpBanner, jumpLabel, updateTimeline, sentinel };
