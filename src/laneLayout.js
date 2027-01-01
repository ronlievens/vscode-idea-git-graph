const LONG_EDGE_THRESHOLD = 16;
const laneSpacing = 15;
const laneX = lane => 8 + lane * laneSpacing;


const lanes = ['purple', 'blue', 'green', 'orange', 'yellow', 'red'];
const colors = lanes.map(name => `var(--lane-${name})`);

export { colors, lanes, laneX, laneSpacing };
export function layout(commits, session, graphRows, checkpoint, straightRows) {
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
      const distance = (session.positions.get(parent) ?? commits.length) - row;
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
  return checkpoint;
}

export function prepareLayout(commits, collapseLongEdges) {
  const session = { positions: new Map(commits.map((row, i) => [row.hash, i])), collapseLongEdges, graphWidth: 16 };
  const rows = [];
  const checkpoint = layout(commits, session, rows, undefined, new Map());
  return { rows, width: session.graphWidth, collapseLongEdges, checkpoint: checkpoint && {
    ...checkpoint, pending: [...checkpoint.pending], lanes: [...checkpoint.lanes]
  }};
}
