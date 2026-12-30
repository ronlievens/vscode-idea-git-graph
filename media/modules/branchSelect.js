import { el, button, icon, t } from './dom.js';
import { state, session, send } from './state.js';
import { filters, emitFilters, selectBranch, activeBranches } from './filterBar.js';

export function mountBranchSelect() {
  const pill = button('', t('Quick Select Branch (Alt+B)'), open, 'branch-pill');
  const name = t('All Branches');
  const all = { name, key: name.toLowerCase() };
  const label = el('span', '', all.name);
  pill.append(label, icon('chevron-down'));
  const unified = document.currentScript?.dataset.unified === 'true';
  pill.hidden = unified;
  filters.prepend(pill);
  const popup = el('div', 'branch-popup');
  const input = el('input', 'branch-input');
  input.placeholder = t('Find a branch');
  input.setAttribute('aria-label', input.placeholder);
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-controls', 'branch-results');
  input.setAttribute('aria-expanded', 'true');
  const list = el('div', 'branch-results');
  list.id = 'branch-results';
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-multiselectable', 'true');
  popup.hidden = true;
  const repository = el('select','branch-repository');
  repository.setAttribute('aria-label', t('Repository'));
  repository.hidden = true;
  popup.append(input, repository, list);
  document.body.append(popup);

  let recent = [], sorted = [], matches = [], selected = 0, previousFocus;
  const index = new Map();
  const headName = () => root()?.head || state.refs.head || state.branch || 'HEAD';
  function resolve(active) {
    if (!active) return all;
    return index.get(active) || index.get('refs/heads/' + active) || index.get('refs/remotes/' + active);
  }
  function selection() {
    const value = scope()?.branch.value;
    return value ? value.split(' ') : activeBranches();
  }
  session.syncBranch = () => {
    const names = selection();
    label.textContent = names.length > 1 ? t('{count} branches', { count: names.length })
      : resolve(names[0])?.name || names[0] || all.name;
    if (!popup.hidden) render();
  };
  function update(history = recent) {
    recent = history;
    pill.hidden = unified && !state.refs.roots?.length;
    repository.hidden = !state.refs.roots;
    if (state.refs.roots) {
      repository.replaceChildren(...state.refs.roots.map(({name},i) => Object.assign(el('option','',name),{value:String(i)})));
      repository.value = String(repo);
    }
    index.clear();
    for (const [kind,prefix] of [['local','refs/heads/'],['remote','refs/remotes/'],['tags','refs/tags/']]) {
      const names = root() ? root().refs.filter(ref => ref.startsWith(prefix)).map(ref => ref.slice(prefix.length)) : state.refs[kind] || [];
      for (const name of names) {
        const ref = prefix + name;
        index.set(ref, { ref, name, kind, key:name.toLowerCase() });
      }
    }
    sorted = [...index.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    session.syncBranch();
  }

  function selectRoot() {
    if (state.refs.roots && selectedCommit !== state.selected) {
      selectedCommit = state.selected;
      const selected = Number(state.selected?.split(':')[0]);
      const enabled = session.rootScopes.findIndex(scope => scope.enabled.checked);
      repo = state.refs.roots[selected] ? selected : Math.max(0,enabled);
      update();
    }
  }
  function open() {
    selectRoot();
    if (popup.hidden) previousFocus = document.activeElement;
    popup.hidden = false;
    input.value = '';
    render();
    input.focus();
  }
  function close() {
    popup.hidden = true;
    (previousFocus || pill).focus?.();
  }
  let repo = 0, selectedCommit;
  const root = () => state.refs.roots?.[repo];
  const scope = () => root() && session.rootScopes[repo];
  repository.addEventListener('change', () => {
    repo = Number(repository.value);
    update();
    input.focus();
  });
  function filter(item, event = {}) {
    if (!item) return;
    const multi = item !== all && (event.ctrlKey || event.metaKey);
    const names = selection();
    const checked = names.some(name => resolve(name) === item);
    const group = scope();
    const qualified = group || item.kind === 'tags' || resolve(item.name) !== item || item.name.startsWith('-');
    const name = qualified ? item.ref : item.name;
    const next = item === all ? [] : multi
      ? checked ? names.filter(value => resolve(value) !== item) : [...names, name]
      : checked && names.length === 1 ? [] : [name];
    if (!multi) close();
    if (group) {
      // Git ref names cannot contain spaces.
      const ref = next.join(' ');
      if (ref && !Array.from(group.branch.options || []).some(option => option.value === ref))
        group.branch.append(Object.assign(el('option','',next.map(n => resolve(n)?.name || n).join(', ')),{value:ref}));
      group.branch.value = ref;
      group.enabled.checked = true;
      if (item === all) selectBranch([]);
      else emitFilters();
    } else selectBranch(next);
    if (multi && matches.includes(item)) highlight(matches.indexOf(item));
  }
  function highlight(i) {
    selected = i;
    for (let j = 0; j < matches.length; j++)
      list.children[j].setAttribute('aria-selected', String(j === i));
    input.setAttribute('aria-activedescendant', list.children[i].id);
    list.children[i].scrollIntoView?.({ block: 'nearest' });
  }
  function render() {
    const query = input.value.trim().toLowerCase();
    const head = 'refs/heads/' + headName();
    const names = selection();
    const active = new Set(names.length ? names.map(resolve) : [all]);
    const history = new Set(root()?.recent ?? recent);
    const priority = new Set([head, ...history]);
    const sections = { Recent:[], Local:[], Remote:[], Tags:[] };
    const seen = new Set();
    function include(item, group) {
      if (!item || seen.has(item) || sections[group].length >= 30) return;
      seen.add(item);
      sections[group].push(item);
    }
    for (const ref of priority) {
      const item = index.get(ref);
      if (item?.key.includes(query)) include(item,'Recent');
    }
    const group = item => item.kind === 'tags' ? 'Tags' : item.kind === 'local' ? 'Local' : 'Remote';
    for (const item of sorted) if (item.key.startsWith(query)) include(item,group(item));
    if (query) {
      for (const item of sorted) if (item.key.includes(query)) include(item,group(item));
    }
    matches = all.key.includes(query) ? [all] : [];
    if (!matches.length && !seen.size && query) {
      for (const item of sorted) {
        let start = 0;
        for (const char of query) {
          start = item.key.indexOf(char,start) + 1;
          if (!start) break;
        }
        if (start) include(item,group(item));
      }
    }
    // Reserve room for each matching section even with tens of thousands of local refs.
    const groups = Object.values(sections).filter(items => items.length);
    let remaining = 30 - matches.length;
    for (const [i,items] of groups.entries()) {
      const count = Math.min(items.length, remaining - groups.slice(i+1).reduce((n,g) => n + Math.min(g.length,3),0));
      matches.push(...items.slice(0,count));
      remaining -= count;
    }
    list.replaceChildren(...matches.map((item, i) => {
      const row = el('div', 'branch-option');
      row.id = 'branch-option-' + i;
      row.setAttribute('role', 'option');
      const checked = active.has(item);
      row.addEventListener('click', event => filter(item, event));
      row.setAttribute('aria-checked', String(checked));
      row.append(el('span', '', item.name));
      if (item !== all) row.append(el('small', '', item.ref === head ? 'HEAD' : group(item)));
      if (checked) row.append(icon('check'));
      return row;
    }));
    selected = 0;
    if (matches.length) highlight(0);
    else {
      input.removeAttribute('aria-activedescendant');
      list.append(el('small', '', t('No matching branches or tags')));
    }
  }
  input.addEventListener('input', render);
  input.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (!['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Escape') close();
    else if (event.key === 'Enter') filter(matches[selected], event);
    else if (matches.length) highlight((selected + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length);
  });
  popup.addEventListener('focusout', event => {
    if (event.relatedTarget && !popup.contains(event.relatedTarget)) popup.hidden = true;
  });
  popup.addEventListener('mousedown', event => {
    if (event.target !== input && event.target !== repository) event.preventDefault();
  });
  window.addEventListener('mousedown', event => {
    if (!popup.hidden && !popup.contains(event.target)) close();
  });
  return { update, open, shortcut(action) {
    if (popup.hidden) selectRoot();
    close();
    if (!root() && (unified || state.refs.roots)) return;
    send({type:'popupAction', ...(root() ? {repo} : {}), action, target:'HEAD'});
  }, setRecent(history) { recent = history; if (!popup.hidden) render(); } };
}
