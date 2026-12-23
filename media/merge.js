(() => {
  'use strict';
  const vscode = acquireVsCodeApi();
  const send = (type, path, extra) => vscode.postMessage({ type, path, ...extra });
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  function button(label, action, icon, cls = '') {
    const node = el('button', cls, cls.includes('iconOnly') ? '' : label);
    node.title = label;
    node.setAttribute('aria-label', label);
    if (icon) node.prepend(el('span', 'codicon codicon-' + icon));
    node.onclick = action;
    return node;
  }
  function select(label, options, change) {
    const node = el('select');
    node.setAttribute('aria-label', label);
    options.forEach(text => node.append(el('option', '', text)));
    node.onchange = () => change(node.selectedIndex);
    return node;
  }
  const names = { merge: 'Merge', rebase: 'Rebase', 'cherry-pick': 'Cherry-pick', revert: 'Revert' };
  function header(op, path) {
    const bar = el('header');
    bar.append(el('strong', '', path || names[op.kind] || 'Conflicts'), el('span', 'branch', op.yours),
      el('span', 'muted', op.kind === 'rebase' ? '→ onto →' : '←'), el('span', 'branch', op.theirs));
    if (op.progress) bar.append(el('span', 'muted', op.progress));
    return bar;
  }

  function dashboard({ operation, rows }) {
    const main = el('main');
    const bar = header(operation);
    bar.append(button('Refresh', () => send('refresh'), 'refresh', 'iconOnly push'));
    const count = rows.filter(row => !row.resolved).length;
    main.append(bar, el('h2', '', count ? count + ' unresolved' : rows.length ? 'All conflicts resolved' : 'No conflicts'));
    for (const { path, badge, resolved, special } of rows) {
      const row = el('section', 'file');
      row.append(el('span', 'codicon codicon-' + (resolved ? 'pass ok' : 'file')), el('strong', '', path),
        el('span', resolved ? 'badge ok' : 'badge', resolved || badge), el('span', 'push'));
      if (resolved) row.append(button('Undo', () => send('undo', path), 'discard'));
      else if (!special) row.append(button('Accept Yours', () => send('yours', path)),
        button('Accept Theirs', () => send('theirs', path)), button('Merge…', () => send('edit', path), 'merge', 'primary'));
      main.append(row);
    }
    if (operation.kind) {
      const controls = el('footer');
      controls.append(button('Abort', () => send('abort'), 'close'));
      if (operation.kind !== 'merge') controls.append(button('Skip', () => send('skip'), 'debug-step-over'));
      const proceed = button('Continue', () => send('continue'), 'arrow-right', 'primary push');
      proceed.disabled = count > 0;
      controls.append(proceed);
      main.append(controls);
    }
    document.body.replaceChildren(main);
  }

  function decision(data) {
    const main = el('main');
    main.append(header(data.operation, data.path), el('h2', '', (data.binary ? 'Binary file · ' : '') + data.badge));
    for (const key of ['yours', 'theirs']) {
      const title = key === 'yours' ? 'Yours' : 'Theirs';
      const row = el('section', 'file');
      row.append(el('strong', '', title + ' · ' + data.operation[key]), el('span', 'muted', data[key] ? 'File present' : 'File deleted'));
      if (data[key]) row.append(button('Keep ' + title, () => send(key, data.path), 'check', 'push'));
      main.append(row);
    }
    const footer = el('footer');
    footer.append(button('Delete File', () => send('delete', data.path), 'trash'), button('Close', () => send('close'), '', 'push'));
    main.append(footer);
    document.body.replaceChildren(main);
  }

  const kinds = { conflict: 'Conflict', same: 'Same on both sides', single: 'One side only', removed: 'Removed lines' };
  const keys = ['yours', 'result', 'theirs'];
  const height = 22;
  const lines = MergeModel.lines;
  function editor(data) {
    const crlf = /\r\n/.test(data.content.base || data.content.yours);
    const content = {};
    for (const [key, value] of Object.entries(data.content)) {
      if (typeof value === 'string') content[key] = value.replace(/\r\n/g, '\n');
    }
    let state = { text: content.base, hunks: MergeModel.hunks(content) };
    let whitespace = 0, highlight = 0, active = -1, remaining = 0;
    const past = [], future = [];
    const bar = header(data.operation, data.path);
    const toolbar = el('div', 'toolbar'), legend = el('div', 'legend');
    const titles = el('div', 'grid titles'), scroll = el('div', 'scroll'), grid = el('div', 'grid');
    const input = el('textarea');
    input.wrap = 'off';
    input.spellcheck = false;
    input.setAttribute('aria-label', 'Result');
    const panes = {}, gutters = {};
    for (const key of keys) {
      if (key !== 'yours') {
        const gutter = gutters[key === 'result' ? 'yours' : 'theirs'] = el('div', 'gutter');
        grid.append(gutter);
        titles.append(el('span'));
      }
      const title = key === 'result' ? 'Result · editable' : (key === 'yours' ? 'Yours' : 'Theirs') + ' · ' + data.operation[key];
      titles.append(el('strong', '', title));
      const pane = el('div', 'pane');
      panes[key] = el('div', 'code');
      pane.append(panes[key]);
      if (key === 'result') pane.append(input);
      grid.append(pane);
    }
    scroll.append(grid);
    const find = el('input');
    const sizeInput = () => { input.style.width = panes.result.scrollWidth + 'px'; };
    window.onresize = sizeInput;
    find.placeholder = 'Find in panes';
    find.hidden = true;
    const search = () => {
      find.hidden = false;
      find.focus();
      find.select();
    };
    find.onkeydown = event => {
      if (event.key === 'Escape') { find.hidden = true; input.focus(); }
      if (event.key === 'Enter' && find.value) window.find(find.value, false, event.shiftKey, true);
    };
    const undo = button('Undo', () => history(past, future), 'discard', 'iconOnly');
    const redo = button('Redo', () => history(future, past), 'redo', 'iconOnly');
    bar.append(find, button('Find', search, 'search', 'iconOnly push'),
      button('Close', () => send('close')), button('Apply', () => send('apply', data.path,
        { result: crlf ? state.text.replace(/\n/g, '\r\n') : state.text, remaining }), 'check', 'primary'));
    toolbar.append(button('Previous Change (Shift+F7)', () => navigate(-1), 'arrow-up', 'iconOnly'),
      button('Next Change (F7)', () => navigate(1), 'arrow-down', 'iconOnly'), undo, redo,
      button('Apply All Non-Conflicting', () => change(() => MergeModel.bulk(state, whitespace, false)), 'check-all'),
      button('Resolve Simple Conflicts', () => change(() => MergeModel.bulk(state, whitespace, true)), 'wand'),
      select('Whitespace', ['Do not ignore', 'Ignore whitespaces', 'Ignore whitespaces and empty lines'], i => { whitespace = i; render(); }),
      select('Highlight', ['Highlight words', 'Highlight lines'], i => { highlight = i; render(); }));
    document.body.replaceChildren(bar, toolbar, legend, titles, scroll);

    function change(action) {
      past.push(structuredClone(state));
      if (past.length > 100) past.shift();
      future.length = 0;
      action();
      render();
    }
    function history(from, to) {
      if (!from.length) return;
      to.push(state);
      state = from.pop();
      render();
    }
    function navigate(step) {
      const visible = state.hunks.filter(h => MergeModel.classify(h, whitespace).kind);
      if (!visible.length) return;
      active = (active < 0 && step < 0 ? visible.length - 1 : (active + step + visible.length) % visible.length);
      const h = visible[active];
      input.focus({ preventScroll: true });
      input.setSelectionRange(h.start, h.end);
      scroll.scrollTop = state.text.slice(0, h.start).split('\n').length * height - scroll.clientHeight / 3;
    }
    window.onkeydown = event => {
      const key = event.key.toLowerCase();
      if (key === 'f7') navigate(event.shiftKey ? -1 : 1);
      else if (event.metaKey || event.ctrlKey) {
        if (key === 'f') search();
        else if (key === 'z' && event.target !== find) (event.shiftKey ? redo : undo).click();
        else return;
      } else return;
      event.preventDefault();
    };
    input.oninput = () => {
      const old = state.text, value = input.value;
      let start = 0, suffix = 0;
      const limit = Math.min(old.length, value.length);
      while (start < limit && start < input.selectionStart && old[start] === value[start]) start++;
      while (suffix < limit - start && old[old.length - suffix - 1] === value[value.length - suffix - 1]) suffix++;
      change(() => MergeModel.replace(state, start, old.length - suffix, value.slice(start, value.length - suffix)));
    };

    function ribbon(key, h, kind, from, to, result) {
      const gutter = gutters[key];
      const side = h[key];
      if (side === h.base && !h.applied.includes(key)) return;
      const unused = h.done && h.applied.length && !h.applied.includes(key);
      const left = key === 'yours';
      const top = Math.min(from, to) * height;
      const y = (from * height - top), z = (to * height - top);
      const a = y + (lines(side).length * height || 3), b = z + (lines(result).length * height || 3);
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', kind + (h.done ? ' trace' : ''));
      svg.style.top = top + 'px';
      svg.setAttribute('height', Math.max(a, b));
      if (!left) svg.style.transform = 'scaleX(-1)';
      const path = document.createElementNS(svg.namespaceURI, 'path');
      path.setAttribute('d', `M0 ${y} C32 ${y} 32 ${z} 64 ${z} V${b} C32 ${b} 32 ${a} 0 ${a} Z`);
      svg.append(path);
      if (!unused) gutter.append(svg);
      if (h.applied.includes(key) || h.dismissed.includes(key) || (h.done && !h.applied.length)) return;
      const actions = el('div', 'actions');
      actions.style.top = from * height + 'px';
      const take = button('Accept ' + key, () => change(() => MergeModel.choose(state, h, key)), left ? 'chevron-right' : 'chevron-left', 'iconOnly');
      take.append(take.firstChild.cloneNode());
      actions.append(take, button('Ignore ' + key, () => change(() => MergeModel.choose(state, h, key, true)), 'close', 'iconOnly'));
      gutter.append(actions);
    }

    function paint(key, text, marks) {
      const fragment = document.createDocumentFragment();
      text.split('\n').forEach((line, i) => {
        const mark = marks.get(i);
        const row = el('div', 'line' + (mark ? ' ' + mark.kind + (mark.done ? ' trace' : '') : ''));
        row.dataset.number = i + 1;
        if (mark && !highlight && !mark.done && line.length < 5000) {
          const words = Diff.diffWordsWithSpace(mark.other, line, { timeout: 20 });
          if (words) {
            for (const part of words) if (!part.removed) row.append(el('span', part.added ? 'word' : '', part.value));
          } else row.textContent = line;
        } else row.textContent = line;
        fragment.append(row);
      });
      panes[key].replaceChildren(fragment);
    }

    function render() {
      if (input.value !== state.text) input.value = state.text;
      undo.disabled = !past.length;
      redo.disabled = !future.length;
      for (const gutter of Object.values(gutters)) gutter.replaceChildren();
      const counts = { conflict: 0, same: 0, single: 0, removed: 0 };
      const marks = { yours: new Map(), result: new Map(), theirs: new Map() };
      let previous = 0, line = 0;
      for (const h of state.hunks) {
        const { kind } = MergeModel.classify(h, whitespace);
        if (!kind) continue;
        if (!h.done) counts[kind]++;
        line += state.text.slice(previous, h.start).split('\n').length - 1;
        previous = h.start;
        const result = state.text.slice(h.start, h.end);
        for (const key of keys) {
          const center = key === 'result';
          const start = center ? line : h.line[key];
          const value = center ? result : h[key];
          if (!center) ribbon(key, h, kind, start, line, result);
          const other = (center ? (h.yours === h.base ? h.theirs : h.yours) : result).split('\n');
          lines(value).forEach((_, i) => marks[key].set(start + i, { kind, done: h.done, other: other[i] || '' }));
        }
      }
      remaining = Object.values(counts).reduce((a, b) => a + b, 0);
      legend.replaceChildren(...Object.keys(kinds).map(kind => el('span', kind, kinds[kind] + '  ' + counts[kind])));
      for (const key of keys) paint(key, key === 'result' ? state.text : content[key], marks[key]);
      input.style.height = (state.text.split('\n').length + 1) * height + 'px';
      sizeInput();
    }
    if (data.auto) change(() => MergeModel.bulk(state, 0, false));
    else render();
  }

  window.addEventListener('message', ({ data }) => {
    window.onkeydown = null;
    window.onresize = null;
    if (data.type === 'dashboard') dashboard(data);
    else if (data.binary || !data.yours || !data.theirs) decision(data);
    else editor(data);
  });
  send('ready');
})();
