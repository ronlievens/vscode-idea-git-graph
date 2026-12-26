// Standalone script shared by the nonce-protected webview and Node tests.
namespace GraphQuery {
  export interface ParsedFilterState {
    query: string;
    text: string;
    branch: string;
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

  export function parse(query: string, now = new Date()): ParsedFilterState {
    const state = { query, text: '', branch: '', user: '', path: '', date: '', until: '',
      pickaxe: '', pattern: false, firstParent: false, noMerges: false, collapse: false };
    const words = [];
    for (const [token] of query.matchAll(/(?:[^\s"]|"(?:\\.|[^"\\])*"?)+/g)) {
      const split = token.indexOf(':');
      const key = token.slice(0, split).toLowerCase();
      const decode = (s: string) => s.startsWith('"') ? s.slice(1).replace(/"$/, '').replace(/\\(["\\])/g, '$1') : s;
      const value = decode(token.slice(split + 1));
      if (split > 0 && value) {
        switch (key) {
          case 'user': case 'author': state.user = value; continue;
          case 'branch': state.branch = value; continue;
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
    return state;
  }

  export function format(f: Partial<ParsedFilterState>) {
    const terms = f.text ? [parse(f.text).text === f.text ? f.text : JSON.stringify(f.text)] : [];
    for (const [key, value] of [['author', f.user], ['branch', f.branch], ['path', f.path],
      ['after', f.date], ['before', f.until], [f.pattern ? 'diff' : 'code', f.pickaxe]])
      if (value) terms.push(key + ':' + quote(value));
    if (f.firstParent) terms.push('is:first-parent');
    if (f.noMerges) terms.push('is:no-merges');
    if (f.collapse) terms.push('is:collapsed');
    return terms.join(' ');
  }
}
Object.assign(globalThis, { GraphQuery });
