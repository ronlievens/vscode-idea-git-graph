(() => {
  const vscode = acquireVsCodeApi();
  const send = (type, id) => vscode.postMessage({ type, id });
  const [search, hide] = document.querySelectorAll('input');
  const [repo, status] = document.querySelectorAll('select');
  const main = document.querySelector('main');
  const rows = new Map();
  const node = (tag, text, className = '') => {
    const element = document.createElement(tag);
    element.textContent = text;
    element.className = className;
    return element;
  };
  function render(e) {
    const article = node('article', '');
    const row = node('div', '', 'row');
    const duration = node('small', '');
    const action = (label, type) => {
      const button = node('button', label);
      button.onclick = () => send(type, e.id);
      return button;
    };
    row.append(node('small', new Date(e.timestamp).toLocaleString()), node('strong', e.repository),
      node('code', e.command), node('span', e.status + (e.code == null ? '' : ' (' + e.code + ')'), e.status),
      duration, action('Copy Command', 'copy'));
    if (e.status === 'running') row.append(action('Cancel', 'cancel'));
    article.append(row);
    const details = node('details', '');
    details.append(node('summary', 'stdout / stderr'));
    details.ontoggle = () => {
      while (details.children.length > 1) details.lastChild.remove();
      if (!details.open) return;
      for (const key of ['stdout', 'stderr']) {
        details.append(node('strong', key, key), node('pre', e[key] || '—'));
      }
      if (e.more) details.append(action('Show more', 'more'));
    };
    if (e.stdout || e.stderr) article.append(details);
    const old = rows.get(e.id);
    if (old) {
      details.open = old.details.open;
      old.article.replaceWith(article);
    } else main.prepend(article);
    rows.set(e.id, { e, article, duration, details });
    duration.textContent = (e.duration ?? Date.now() - e.timestamp) + ' ms';
  }
  function filter() {
    const term = search.value.toLowerCase();
    let count = 0;
    for (const { e, article } of rows.values()) {
      article.hidden = !!((repo.value && repo.value !== e.repository) ||
        (status.value && status.value !== e.status) || (hide.checked && e.read) ||
        (term && ![e.command, e.stdout, e.stderr].some(s => s.toLowerCase().includes(term))));
      if (!article.hidden) count++;
    }
    document.querySelector('small').textContent = count + ' / ' + rows.size;
  }
  window.addEventListener('message', ({ data }) => {
    if (data.full) {
      const old = rows.get(data.id);
      if (old) render({ ...old.e, ...data.full, more: false });
    } else if (data.ids) {
      const ids = new Set(data.ids);
      for (const [id, row] of rows) if (!ids.has(id)) {
        row.article.remove();
        rows.delete(id);
      }
      data.changes.reverse().forEach(render);
      const selected = repo.value;
      repo.length = 1;
      const names = new Set([...rows.values()].map(row => row.e.repository));
      for (const name of [...names].sort()) repo.add(new Option(name, name));
      if (names.has(selected)) repo.value = selected;
    }
    filter();
  });
  setInterval(() => {
    for (const { e, duration } of rows.values()) if (e.status === 'running')
      duration.textContent = (Date.now() - e.timestamp) + ' ms';
  }, 250);
  document.querySelector('header').oninput = filter;
  document.querySelector('button').onclick = () => send('clear');
  send('ready');
})();
