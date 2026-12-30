// Standalone script shared by the nonce-protected webview and Node tests.
namespace GraphQuery {
  export interface ParsedFilterState {
    query: string;
    text: string;
    messageOnly: boolean;
    hash: string;
    branch: string;
    branches?: string[];
    user: string;
    path: string;
    date: string;
    until: string;
    pickaxe: string;
    pattern: boolean;
    firstParent: boolean;
    noMerges: boolean;
    collapse: boolean;
  }

  export function quote(value: string) {
    return /[\s"\\]/.test(value) ? JSON.stringify(value) : value;
  }

  export function day(value: string, now = new Date()) {
    const preset = /^last-(\d{1,4})-days$/.exec(value);
    if (preset) {
      const start = new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate() - Number(preset[1])));
      return start.toISOString().slice(0, 10);
    }
    if (/^1 (day|week|month|year) ago$/.test(value)) return value;
    return /^\d{4}-\d\d-\d\d$/.test(value) && Number.isFinite(Date.parse(value)) &&
      new Date(value).toISOString().startsWith(value) ? value : '';
  }

  const tokens = (query: string) => query.matchAll(/(?:[^\s"]|"(?:\\.|[^"\\])*"?)+/g);

  export function withBranch(query: string, names: string | string[]) {
    const value = (Array.isArray(names) ? names : [names]).filter(Boolean)
      .map(name => /^[\w./-]+$/.test(name) ? name : JSON.stringify(name)).join(' branch:');
    let result = '', offset = 0, replaced = false;
    for (const match of tokens(query)) {
      const token = match[0];
      if (!/^branch:/i.test(token)) continue;
      const before = query.slice(offset, match.index);
      offset = match.index! + token.length;
      if (value && !replaced) {
        result += before + token.slice(0, 7) + value;
        replaced = true;
      } else {
        result = (result + before).trimEnd();
        while (/\s/.test(query.charAt(offset))) offset++;
        if (result && offset < query.length) result += ' ';
      }
    }
    result += query.slice(offset);
    if (!value || replaced) return result;
    return query + (query && !/\s$/.test(query) ? ' ' : '') + 'branch:' + value;
  }

  export function parse(query: string, now = new Date()): ParsedFilterState {
    const state = { query, text: '', messageOnly: false, hash: '', branch: '', user: '', path: '', date: '', until: '',
      pickaxe: '', pattern: false, firstParent: false, noMerges: false, collapse: false };
    const words = [];
    let tag = '';
    const branches = new Set<string>();
    for (const [token] of tokens(query)) {
      const split = token.indexOf(':');
      const key = token.slice(0, split).toLowerCase();
      const decode = (s: string) => s.startsWith('"') ? s.slice(1).replace(/"$/, '').replace(/\\(["\\])/g, '$1') : s;
      const value = decode(token.slice(split + 1));
      if (split > 0 && value) {
        switch (key) {
          case 'user': case 'author': state.user = value; continue;
          case 'message': state.messageOnly = true; words.push(value); continue;
          case 'hash':
            if (/^[a-f0-9]{1,64}$/i.test(value)) { state.hash = value.toLowerCase(); continue; }
            break;
          case 'tag': tag = 'refs/tags/' + value; continue;
          case 'branch': branches.add(value); continue;
          case 'path': state.path = [state.path, value].filter(Boolean).join(','); continue;
          case 'date': case 'after': case 'before': {
            const date = day(value, now);
            if (date) { state[key === 'before' ? 'until' : 'date'] = date; continue; }
            break;
          }
          case 'code': case 'diff': state.pickaxe = value; state.pattern = key === 'diff'; continue;
          case 'is':
            if (value === 'first-parent') { state.firstParent = true; continue; }
            if (value === 'no-merges') { state.noMerges = true; continue; }
            if (value === 'collapsed') { state.collapse = true; continue; }
        }
      }
      words.push(decode(token));
    }
    state.text = words.join(' ');
    state.branch = branches.values().next().value || tag;
    if (branches.size > 1) return { ...state, branches: [...branches] };
    return state;
  }

  export function format(f: Partial<ParsedFilterState>) {
    const terms = f.messageOnly && f.text ? ['message:' + quote(f.text)] : f.text ? [parse(f.text).text === f.text ? f.text : JSON.stringify(f.text)] : [];
    for (const [key, value] of [['hash', f.hash], ['author', f.user], ...(f.branches ?? [f.branch]).map(name => ['branch', name]), ['path', f.path],
      ['after', f.date], ['before', f.until], [f.pattern ? 'diff' : 'code', f.pickaxe]])
      if (value) terms.push(key + ':' + quote(value));
    if (f.firstParent) terms.push('is:first-parent');
    if (f.noMerges) terms.push('is:no-merges');
    if (f.collapse) terms.push('is:collapsed');
    return terms.join(' ');
  }
}
Object.assign(globalThis, { GraphQuery });
