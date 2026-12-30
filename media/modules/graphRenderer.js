import { rowHeight, jumpTip, scrollToCommit } from './virtualList.js';
import { state, session } from './state.js';
import { t, svgNode, el } from './dom.js';
import { commitList } from './history.js';

const LONG_EDGE_THRESHOLD = 16;
const laneSpacing = 15;
const laneX = lane => 8 + lane * laneSpacing;
const mid = () => rowHeight / 2;

const lanes = ['purple', 'blue', 'green', 'orange', 'yellow', 'red'];
const colors = lanes.map(name => `var(--lane-${name})`);
function jumpArrow(cx, { hash, stroke }, slot, up) {
  const target = state.commits[session.positions.get(hash)];
  const label = target?.subject && target.author
    ? t('Jump to "{subject}" by {author}', { subject: target.subject, author: target.author })
    : t('Jump to {hash}', { hash: hash.slice(0, 8) });
  const dx = (slot + .5) * laneSpacing;
  const direction = up ? -1 : 1;
  const stem = `M ${cx} ${mid()} l ${dx} ${direction * (mid() - 8)} v ${direction * 5}`;
  const d = `M ${cx + dx} ${up ? 3 : rowHeight - 3} ` + (up ? 'm -3 3 l 3 -3 3 3' : 'm -3 -3 l 3 3 3 -3');
  const group = svgNode('g', { class: 'graph-jump-target', color: stroke, 'data-target': hash,
    role: 'button', tabindex: 0, 'aria-label': label });
  const hit = svgNode('rect', { x: cx + dx - 8, y: up ? 0 : rowHeight - 16, width: 16, height: 16, fill: 'none' });
  group.append(svgNode('path', { class: 'edge-break', d: stem, stroke }), hit,
    svgNode('path', { class: 'jump-halo', d }), svgNode('path', { class: 'jump-chevron', d }));
  function showTip() {
    const box = hit.getBoundingClientRect();
    jumpTip.textContent = label;
    jumpTip.hidden = false;
    const width = jumpTip.offsetWidth, height = jumpTip.offsetHeight;
    const left = box.right + 8 + width <= window.innerWidth ? box.right + 8 : box.left - width - 8;
    jumpTip.style.left = Math.max(4, left) + 'px';
    jumpTip.style.top = Math.max(4, Math.min(box.top + 8 - height / 2, window.innerHeight - height - 4)) + 'px';
  }
  function hideTip() {
    if (!group.matches(':hover, :focus-visible')) jumpTip.hidden = true;
  }
  group.addEventListener('pointerenter', showTip);
  group.addEventListener('focus', showTip);
  group.addEventListener('pointerleave', hideTip);
  group.addEventListener('blur', hideTip);
  function jump(event) {
    event.stopPropagation();
    scrollToCommit(hash);
  }
  group.addEventListener('click', jump);
  group.addEventListener('keydown', event => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    if (!event.repeat) jump(event);
  });
  return group;
}

const straightRows = new Map();

const graphRows = [];
let checkpoint;

function evictPrefix(count) {
  state.commits.splice(0, count);
  graphRows.splice(0, count);
  session.positions.clear();
  state.commits.forEach((commit,index) => session.positions.set(commit.hash,index));
  if (checkpoint) {
    checkpoint.start -= count;
    for (const [hash,edge] of checkpoint.pending) {
      if (edge.children) edge.children = edge.children.filter(child => session.positions.has(child.hash));
      if (!edge.children?.length && edge.lane === undefined) checkpoint.pending.delete(hash);
    }
  }
}

function prepareGraph(appendFrom) {
  if (appendFrom === undefined) {
    session.positions = new Map();
    checkpoint = undefined;
  }
  const commits = state.commits;
  for (let i = appendFrom ?? 0; i < commits.length; i++) session.positions.set(commits[i].hash, i);
  let { pending, lanes, free, next, width, start } = checkpoint ??
    { pending: new Map(), lanes: new Map(), free: 0, next: 0, width: 16, start: 0 };
  const lanePalette = [];
  function setLane(index, stroke) {
    while (lanePalette.length <= index) lanePalette.push(0);
    lanePalette[index] = colors.indexOf(stroke) + 1;
  }
  for (const [index, stroke] of lanes) setLane(index, stroke);
  session.graphWidth = width;
  checkpoint = undefined;
  function leftmost() {
    while (lanes.has(free)) free++;
    return free;
  }
  const fresh = (avoid) => {
    let color = colors[next++ % colors.length];
    if (color === avoid) color = colors[next++ % colors.length];
    return color;
  };
  // Only the last threshold rows can change from continuous to broken edges on append.
  const boundary = commits.length - (session.collapseLongEdges ? LONG_EDGE_THRESHOLD : 0);
  graphRows.length = commits.length;
  for (let row = start; row < commits.length; row++) {
    if (row === boundary) {
      checkpoint = { pending, lanes, free, next, width: session.graphWidth, start: row };
      lanes = new Map(lanes);
      pending = new Map(pending);
      for (const [hash, edge] of pending) pending.set(hash, { ...edge, children: edge.children?.slice() });
    }
    const commit = commits[row];
    const parents = Array.isArray(commit.parents) ? commit.parents : [];
    const segment = pending.get(commit.hash);
    pending.delete(commit.hash);
    const lane = segment?.lane ?? leftmost();
    if (lanes.delete(lane)) {
      lanePalette[lane] = 0;
      while (lanePalette.length && !lanePalette.at(-1)) lanePalette.pop();
    }
    free = Math.min(free, lane);
    // A single digit per lane avoids retaining an array of pairs per row.
    const before = lanePalette.join('');
    const branch = Array.isArray(commit.refs) && commit.refs.some(ref => /^refs\/(heads|remotes)\//.test(ref));
    const color = !segment || segment.shared || (branch && !segment.split) ? fresh(segment?.color) : segment.color;
    const edges = [];
    const outgoing = [];
    const reconnect = segment?.children ?? [];
    parents.forEach((parent, index) => {
      const distance = (session.positions.get(parent) ?? state.commits.length) - row;
      // A clock-skewed parent already passed its row and cannot close a new lane.
      if (distance <= 0) {
        if (distance < 0) reconnect.push({ hash: parent, stroke: color });
        return;
      }
      let edge = pending.get(parent);
      if (edge) edge.shared = true;
      else {
        const split = parents.length > 1;
        edge = { color: split ? fresh(color) : color, split };
        pending.set(parent, edge);
      }
      if (session.collapseLongEdges && distance > LONG_EDGE_THRESHOLD) {
        (edge.children ??= []).push({ hash: commit.hash, stroke: edge.color });
        outgoing.push({ hash: parent, stroke: edge.color });
        return;
      }
      if (edge.lane === undefined) {
        edge.lane = index === 0 ? lane : leftmost();
        lanes.set(edge.lane, edge.color);
        setLane(edge.lane, edge.color);
      }
      edges.push({ target: edge.lane, stroke: edge.color });
      session.graphWidth = Math.max(session.graphWidth, laneX(edge.lane) + 8);
    });
    const slots = Math.max(outgoing.length, reconnect.length);
    session.graphWidth = Math.max(session.graphWidth, laneX(lane) + (slots ? slots * laneSpacing + 1 : 8));
    const incoming = segment?.lane !== undefined && segment.color;
    // Linear runs share one immutable drawing per theme lane.
    const straight = !lane && !slots && !before.length && incoming === color &&
      edges.length === 1 && edges[0].target === 0 && edges[0].stroke === color;
    if (straight && straightRows.has(color)) graphRows[row] = straightRows.get(color);
    else {
      graphRows[row] = { lane, color, before, edges, incoming, outgoing, reconnect };
      if (straight) straightRows.set(color, graphRows[row]);
    }
  }
  if (!session.collapseLongEdges) checkpoint = { pending, lanes, free, next, width: session.graphWidth, start: commits.length };
  return session.positions;
}
function renderGraphRow(index, commit, isHead, wide) {
  const { lane, color, before, edges, incoming, outgoing, reconnect } = graphRows[index];
  const graph = wide && !outgoing.length && !reconnect.length ? el('span', 'graph') :
    svgNode('svg', { width: session.graphWidth, height: rowHeight, 'aria-hidden': !outgoing.length && !reconnect.length, class: 'graph' });
  const cx = wide ? wideX(lane) : laneX(lane);
  if (!wide) {
    for (let i = 0; i < before.length; i++) {
      const stroke = colors[before[i] - 1];
      if (!stroke) continue;
      graph.append(svgNode('path', { class: 'secondary-lane', d: `M ${laneX(i)} 0 V ${rowHeight}`, stroke }));
    }
    if (incoming) graph.append(svgNode('path', { d: `M ${cx} 0 V ${mid()}`, stroke: incoming }));
    for (const { target, stroke } of edges) {
      const line = target === lane ? `v ${mid()}` : `l ${laneX(target) - cx} ${mid()}`;
      graph.append(svgNode('path', { d: `M ${cx} ${mid()} ${line}`, stroke }));
    }
  }
  reconnect.forEach((edge, slot) => graph.append(jumpArrow(cx, edge, slot, true)));
  outgoing.forEach((edge, slot) => graph.append(jumpArrow(cx, edge, slot, false)));
  if (!wide) {
    if (isHead) graph.append(svgNode('circle', { class: 'head-ring', cx, cy: mid(), r: 7, fill: 'none', stroke: color }));
    if (commit.suspect) graph.append(svgNode('circle', { cx, cy: mid(), r: 7, fill: 'none', stroke: 'var(--lane-yellow)', 'stroke-dasharray': '3 2', 'stroke-width': 2 }));
    const isMerge = commit.parents?.length > 1;
    graph.append(svgNode('circle', {
      class: isMerge ? 'commit-node merge-node' : 'commit-node',
      cx, cy: mid(), r: 4, fill: color, stroke: isMerge ? color : 'none'
    }));
  }
  return graph;
}

const canvas = el('canvas', 'graph graph-canvas');
canvas.setAttribute('aria-hidden', 'true');
const wideX = lane => 8 + lane * laneSpacing * 124 / (session.graphWidth - 16);
function paintGraph() {
  if (!canvas.isConnected || !session.visibleRows.size) return;
  const slot = session.visibleRows.get(session.visibleStart).querySelector('.graph');
  const height = session.visibleRows.size * rowHeight;
  const ratio = window.devicePixelRatio || 1;
  const width = slot.getBoundingClientRect().width;
  canvas.style.left = slot.getBoundingClientRect().left - commitList.getBoundingClientRect().left + 'px';
  canvas.style.top = session.visibleStart * rowHeight + 'px';
  canvas.style.width = width + 'px';
  canvas.style.height = height + 'px';
  if (canvas.width !== Math.ceil(width * ratio)) canvas.width = Math.ceil(width * ratio);
  if (canvas.height !== Math.ceil(height * ratio)) canvas.height = Math.ceil(height * ratio);
  const ctx = canvas.getContext('2d');
  ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
  ctx.clearRect(0, 0, width, height);
  const style = getComputedStyle(canvas);
  const token = name => style.getPropertyValue('--vscode-' + name).trim();
  const decorations = ['untracked', 'modified', 'added', 'conflicting', 'modified', 'deleted'];
  const palette = new Map(colors.map((value, i) => [value,
    token('charts-' + lanes[i]) || token('gitDecoration-' + decorations[i] + 'ResourceForeground') ||
    token('foreground') || style.color]));
  function paint(property, value) {
    if (value) ctx[property] = value;
  }
  const contrast = document.body.matches('.vscode-high-contrast, .vscode-high-contrast-light');
  for (const [index, row] of session.visibleRows) {
    const { lane, color, before, edges, incoming } = graphRows[index];
    const commit = state.commits[index];
    const selected = row.classList.contains('selected');
    const override = selected || contrast ? getComputedStyle(row).color : '';
    const x = wideX(lane), y = (index - session.visibleStart) * rowHeight;
    function line(from, top, to, bottom, stroke) {
      paint('strokeStyle', override || palette.get(stroke));
      ctx.beginPath();
      ctx.moveTo(from, y + top);
      ctx.lineTo(to, y + bottom);
      ctx.stroke();
    }
    ctx.lineWidth = 1;
    ctx.setLineDash([5, 3]);
    for (let i = 0; i < before.length; i++) {
      if (+before[i]) line(wideX(i), 0, wideX(i), rowHeight, colors[before[i] - 1]);
    }
    ctx.setLineDash([]);
    ctx.lineWidth = selected ? 3 : 1.75;
    if (incoming) line(x, 0, x, mid(), incoming);
    for (const edge of edges) line(x, mid(), wideX(edge.target), rowHeight, edge.stroke);
    paint('strokeStyle', override || palette.get(color));
    if (commit.hash === state.headHash || commit.suspect) {
      if (commit.suspect) { ctx.setLineDash([3, 2]); paint('strokeStyle', palette.get(colors[4])); }
      ctx.beginPath();
      ctx.arc(x, y + mid(), 7, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    ctx.beginPath();
    ctx.arc(x, y + mid(), selected ? 5 : 4, 0, Math.PI * 2);
    paint('fillStyle', commit.parents?.length > 1 ? token('editor-background') || palette.get(color) : palette.get(color));
    ctx.fill();
    paint('strokeStyle', override || palette.get(color));
    ctx.stroke();
  }
}
if (typeof MutationObserver !== 'undefined') new MutationObserver(paintGraph)
  .observe(document.body, { attributes: true, attributeFilter: ['class', 'style', 'data-vscode-theme-id'] });

export { prepareGraph, paintGraph, canvas, renderGraphRow, evictPrefix };
