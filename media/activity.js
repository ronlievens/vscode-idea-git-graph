window.mountActivity = ({ el, button, svgNode, send, filters, choose, changeQuery, repositoryName, switchView }) => {
  const panel = el('div', 'activity-panel');
  panel.hidden = true;
  const controls = el('div', 'activity-controls');
  const chart = el('div', 'activity-chart');
  const status = el('span');
  const graph = button('Graph', 'Graph', () => set(false), 'view-segment');
  const timeline = button('Timeline', 'Timeline', () => set(true), 'view-segment');
  graph.setAttribute('aria-pressed', 'true');
  timeline.setAttribute('aria-pressed', 'false');
  const switcher = el('div', 'view-switcher');
  switcher.append(graph, timeline);
  filters.append(switcher);
  function selector(label, options, value) {
    const node = el('select');
    node.setAttribute('aria-label', label);
    for (const option of options) node.append(el('option', '', option));
    node.value = value;
    node.addEventListener('change', () => {
      if (node === group && (group.value === 'File' || group.value === 'Folder' || fileLanes || !points.length)) {
        invalidate();
        refresh();
      } else draw();
    });
    controls.append(node);
    return node;
  }
  const zoom = selector('Zoom', ['Days', 'Weeks', 'Months'], 'Months');
  const group = selector('Group by', ['Branch', 'Author', 'Repository', 'File', 'Folder', 'Commit Type'], 'Branch');
  controls.append(status);
  panel.append(controls, chart);
  let id = 0, points = [], commitTypes = [], fileLanes;
  function invalidate() {
    if (panel.hidden) return;
    id++;
    send({ type: 'activity' });
    points = [];
    fileLanes = undefined;
    chart.onscroll = null;
    chart.replaceChildren();
    status.textContent = 'Loading…';
  }
  function refresh() {
    if (!panel.hidden) {
      status.textContent = 'Loading…';
      send({ type: 'activity', id: ++id, group: group.value === 'Commit Type' ? 'commitType' : group.value.toLowerCase() });
    }
  }
  function set(active) {
    if (active === !panel.hidden) return;
    if (!active) invalidate();
    panel.hidden = !active;
    graph.setAttribute('aria-pressed', String(!active));
    timeline.setAttribute('aria-pressed', String(active));
    switchView(active);
    refresh();
  }
  function receive(message) {
    if (message.id !== id || panel.hidden) return;
    commitTypes = message.commitTypes || [];
    points = message.points || [];
    fileLanes = message.lanes;
    status.textContent = message.error || (points.length ? points.length + (message.truncated ? '+' : '') + ' commits · Drag to filter dates' : 'No commits');
    if (fileLanes) {
      if (message.partialFiles) status.textContent += ' · Partial file history';
      if (!fileLanes.length) status.textContent = 'No file changes';
      else if (message.capped || message.fileLimit === 20) {
        status.textContent += ' · Top ' + message.fileLimit + (group.value === 'Folder' ? ' folders' : ' files') + ' · use path: to filter';
      }
    }
    draw();
  }
  function draw() {
    chart.onscroll = null;
    chart.replaceChildren();
    if (!points.length) return;
    const day = 86400000;
    const month = zoom.value === 'Months';
    const week = zoom.value === 'Weeks';
    const bucket = date => {
      const d = new Date(date);
      if (month) return d.getFullYear() * 12 + d.getMonth();
      const n = Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / day;
      return week ? Math.floor((n + 3) / 7) : n;
    };
    const iso = n => new Date(month ? Date.UTC(Math.floor(n / 12), n % 12, 1) : (week ? n * 7 - 3 : n) * day).toISOString().slice(0, 10);
    const lanes = new Map(), tags = new Map();
    let first = Infinity, last = -Infinity;
    const addPoint = (key, point) => {
      const n = bucket(point.date);
      if (!Number.isFinite(n)) return;
      first = Math.min(first, n);
      last = Math.max(last, n);
      if (!lanes.has(key)) lanes.set(key, new Map());
      const lane = lanes.get(key);
      if (!lane.has(n)) lane.set(n, []);
      lane.get(n).push(point);
      if (point.tags) {
        if (!tags.has(n)) tags.set(n, new Set());
        for (const tag of point.tags) tags.get(n).add(tag);
      }
    };
    if (fileLanes) {
      for (const [path, indices] of fileLanes) {
        for (const index of indices) addPoint(path, points[index]);
      }
    } else {
      for (const point of points) {
        addPoint(group.value === 'Commit Type' ? point.commitType
          : group.value === 'Repository' ? repositoryName(point.repo)
          : group.value === 'Author' ? point.author : point.branch || 'Other history', point);
      }
    }
    if (!lanes.size) return;
    const left = 150, step = Math.max(26, Math.min(110, (chart.clientWidth - left) / (last - first + 1)));
    const x = n => left + (n - first + .5) * step;
    const height = 60 + lanes.size * 40;
    const svg = svgNode('svg', { width: left + (last - first + 1) * step, height });
    const add = (name, attrs, text) => {
      const node = svgNode(name, attrs);
      if (text) node.textContent = text;
      svg.append(node);
      return node;
    };
    const title = (node, value) => {
      const tooltip = svgNode('title', {});
      tooltip.textContent = value;
      node.append(tooltip);
    };
    const stride = Math.ceil(92 / step);
    for (let n = first; n <= last; n += stride) {
      add('line', { x1: x(n), x2: x(n), y1: 22, y2: height });
      add('text', { x: x(n), y: 15, 'text-anchor': 'middle' }, iso(n).slice(0, month ? 7 : 10));
    }
    for (const [n, names] of tags) {
      const label = [...names].join(', ');
      title(add('line', { class: 'release', x1: x(n), x2: x(n), y1: 38, y2: height }), label);
      title(add('text', { class: 'release', x: x(n), y: 34 }, label.slice(0, Math.floor(step / 7))), label);
    }
    const labels = svgNode('g', { class: 'activity-labels' });
    labels.append(svgNode('rect', { x: 0, y: 0, width: left, height }));
    let y = 76;
    const names = group.value === 'Commit Type' ? commitTypes.filter(type => lanes.has(type)) : lanes.keys();
    for (const name of names) {
      const lane = lanes.get(name);
      add('line', { x1: left, x2: left + (last - first + 1) * step, y1: y + 19, y2: y + 19 });
      const caption = svgNode('text', { x: 8, y: y + 4 });
      caption.textContent = name.length <= 19 ? name : fileLanes ? '…' + name.slice(-18) : name.slice(0, 18) + '…';
      // The unified search treats commas as separators and trims each path.
      const path = group.value === 'Folder' ? name === '(root)' ? '' : name.slice(0, -1) : name;
      if (fileLanes && path && !path.includes(',') && path.trim() === path) {
        caption.style.cursor = 'pointer';
        caption.setAttribute('role', 'button');
        caption.setAttribute('tabindex', '0');
        const filter = () => changeQuery({ path });
        caption.addEventListener('click', filter);
        caption.addEventListener('keydown', e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); filter(); }
        });
      }
      title(caption, name);
      labels.append(caption);
      for (const [n, rows] of lane) {
        const label = name + ' · ' + iso(n) + ' · ' + rows.length + ' commits · ' + rows[0].hash;
        const circle = add('circle', { cx: x(n), cy: y, r: Math.min(12, 4 + Math.sqrt(rows.length)),
          tabindex: 0, role: 'button', 'aria-label': label });
        title(circle, label);
        let index = 0;
        const open = () => { choose(rows[index].hash); index = (index + 1) % rows.length; };
        circle.addEventListener('click', open);
        circle.addEventListener('keydown', e => {
          if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
        });
      }
      y += 40;
    }
    svg.append(labels);
    const brush = add('rect', { class: 'brush', y: 0, height, width: 0 });
    const at = e => Math.min(last, Math.max(first, first + Math.floor((e.clientX - svg.getBoundingClientRect().left - left) / step)));
    let start;
    svg.addEventListener('pointerdown', e => {
      if (e.button !== 0 || e.target.tagName === 'circle' || e.clientX < chart.getBoundingClientRect().left + left) return;
      start = at(e);
      svg.setPointerCapture(e.pointerId);
    });
    svg.addEventListener('pointermove', e => {
      if (start === undefined) return;
      brush.setAttribute('x', x(Math.min(start, at(e))) - step / 2);
      brush.setAttribute('width', (Math.abs(start - at(e)) + 1) * step);
    });
    svg.addEventListener('pointercancel', () => { start = undefined; brush.setAttribute('width', 0); });
    svg.addEventListener('pointerup', e => {
      if (start === undefined) return;
      const end = Math.max(start, at(e));
      const date = iso(Math.min(start, at(e)));
      start = undefined;
      const until = new Date(Date.parse(iso(end + 1)) - day).toISOString().slice(0, 10);
      changeQuery({ date, until });
    });
    chart.append(svg);
    chart.onscroll = () => labels.setAttribute('transform', 'translate(' + chart.scrollLeft + ' 0)');
    chart.scrollLeft = chart.scrollWidth;
    chart.onscroll();
  }
  return { panel, set, invalidate, refresh, receive, get active() { return !panel.hidden; } };
};
