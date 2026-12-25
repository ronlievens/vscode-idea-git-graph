/// <reference lib="dom" />
/// <reference lib="dom.asynciterable" />
import type { historyStack, mergeStages } from './merge';

export const styles = `
body{margin:0;padding:0;display:flex;flex-direction:column;height:100vh;background:var(--vscode-editor-background)}
header,section,nav div,footer{display:flex;align-items:center;gap:6px;padding:7px 10px;flex-wrap:wrap;border-bottom:1px solid var(--vscode-panel-border)}
nav{max-height:24vh;overflow:auto}nav:only-child{max-height:none}
body:has(main:empty) nav{max-height:none}
strong{margin-right:auto;overflow-wrap:anywhere}button{font:inherit;border:0;border-radius:3px;padding:4px 8px;cursor:pointer;color:var(--vscode-button-secondaryForeground);background:var(--vscode-button-secondaryBackground)}
button:hover{background:var(--vscode-button-secondaryHoverBackground)}button:disabled{opacity:.45;cursor:default}
.primary{color:var(--vscode-button-foreground);background:var(--vscode-button-background)}
.badge{background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);padding:3px 8px;border-radius:12px}
section:empty,main:empty{display:none}main{display:grid;grid-template-columns:1fr 58px 1.15fr 58px 1fr;min-height:0;flex:1}
article{min-width:0;display:flex;flex-direction:column}footer{height:22px;font-weight:bold}
.pane{position:relative;overflow:auto;flex:1;min-height:0;scrollbar-width:thin}
pre,textarea,.numbers{margin:0;font:var(--vscode-editor-font-size,13px)/22px var(--vscode-editor-font-family,monospace);tab-size:4;white-space:pre}
pre{padding-left:54px;width:max-content;min-width:calc(100% - 54px);position:relative}
textarea{position:absolute;left:54px;top:0;resize:none;overflow:hidden;padding:0;border:none;background:transparent;color:inherit;outline:none;width:calc(100% - 54px)}
.numbers{position:absolute;top:0;width:44px;text-align:right;color:var(--vscode-editorLineNumber-foreground);user-select:none;pointer-events:none}
.band{position:absolute;left:0;right:0;pointer-events:none;border-left:3px solid var(--color);background:color-mix(in srgb,var(--color) 14%,transparent)}
.same{display:none}.left{--color:var(--vscode-charts-blue)}.right{--color:var(--vscode-charts-green)}.conflict{--color:var(--vscode-gitDecoration-conflictingResourceForeground,var(--vscode-charts-orange))}.both,.done{--color:var(--vscode-disabledForeground)}
mark{background:color-mix(in srgb,var(--color) 32%,transparent);color:inherit}
aside{position:relative;overflow:hidden;margin-top:37px;background:var(--vscode-sideBar-background)}
svg{position:absolute;width:100%;height:100%}aside div{position:absolute;display:flex;gap:2px;left:3px}
aside button{padding:1px 5px;height:20px;font-weight:bold}aside .done{opacity:.65}
`;

// Serialized into the nonce-protected webview. Keep browser code self-contained.
export function mergeClient(api: { postMessage(msg: unknown): void }, stack: typeof historyStack) {
  const header = document.querySelector('header')!, nav = document.querySelector('nav')!;
  const toolbar = document.querySelector('section')!, main = document.querySelector('main')!;
  function add<K extends keyof HTMLElementTagNameMap>(parent: ParentNode, tag: K, text = '', cls = '') {
    const node = document.createElement(tag);
    node.textContent = text;
    node.className = cls;
    parent.append(node);
    return node;
  }
  function button(parent: Element, label: string, click: () => void, title = label, cls = '') {
    const b = add(parent, 'button', label, cls);
    b.title = title;
    b.onclick = click;
    return b;
  }
  let dirty = false;
  function send(msg: object) {
    document.body.inert = true;
    api.postMessage(msg);
  }
  function leave(msg: object) {
    send({ ...msg, dirty });
  }
  window.onmessage = ({ data }) => {
    if (data.type === 'idle') document.body.inert = false;
    if (data.type === 'status') {
      header.replaceChildren();
      nav.replaceChildren();
      add(header, 'strong', 'Conflicts · ' + data.label);
      button(header, 'Refresh', () => send({ type: 'refresh' }));
      if (data.operation) for (const action of ['Continue', 'Skip', 'Abort']) {
        if (action === 'Skip' && data.operation === 'merge') continue;
        button(header, action, () => leave({ type: 'operation', operation: data.operation, action: action.toLowerCase() }));
      }
      for (const { name, unresolved } of data.files) {
        const row = add(nav, 'div');
        add(row, 'strong', name);
        add(row, 'span', unresolved ? 'Unresolved' : 'Resolved', 'badge');
        if (unresolved) button(row, 'Open in 3-Way Merge Tool', () => leave({ type: 'open', name }));
      }
    }
    if (data.type === 'file' || data.type === 'close') {
      dirty = false;
      window.onkeydown = window.onresize = null;
      toolbar.replaceChildren();
      main.replaceChildren();
      if (data.type === 'file') editor(data.name, data.pieces, data.leftDeleted, data.rightDeleted);
    }
  };
  function editor(name: string, pieces: ReturnType<typeof mergeStages>, leftDeleted: boolean, rightDeleted: boolean) {
    const initial = pieces.map(p => ({ text: p.result, decision: '' }));
    const history = stack(initial);
    const pending = (i: number) => !history.value[i].decision && !['same','both'].includes(pieces[i].kind);
    const conflicts = () => pieces.map((_, i) => i).filter(i => pending(i) && pieces[i].kind === 'conflict');
    function record(label: string, state: typeof initial) {
      history.push(label, state);
      render();
    }
    function choose(i: number, decision: 'left'|'right'|'ignore'|'') {
      const state = history.value.slice();
      const p = pieces[i];
      state[i] = { decision, text: !decision ? p.result : decision === 'ignore' ? state[i].text : p[decision] };
      record(({ left:'Accept Yours', right:'Accept Theirs', ignore:'Ignore', '':'Restore' })[decision], state);
    }
    function apply(side?: string) {
      const state = history.value.map((s, i) => {
        const p = pieces[i];
        return pending(i) && (!side || side === p.kind) && (p.kind === 'left' || p.kind === 'right')
          ? { text: p[p.kind], decision: p.kind } : s;
      });
      if (state.some((s, i) => s !== history.value[i])) record('Apply ' + (side || 'all') + ' non-conflicting', state);
    }
    let selected = -1;
    function navigate(step: number) {
      const list = conflicts();
      if (!list.length) return;
      selected = (step > 0 ? list.find(i => i > selected) : list.reverse().find(i => i < selected)) ?? list[0];
      panes.forEach((pane, k) => {
        pane.scrollTop = ranges[k][selected][0] - pane.clientHeight / 3;
        synced[k] = pane.scrollTop;
      });
      draw();
    }
    button(toolbar, '✦ Apply All Non-Conflicting', () => apply());
    button(toolbar, 'Left', () => apply('left'), 'Apply Non-Conflicting Left');
    button(toolbar, 'Right', () => apply('right'), 'Apply Non-Conflicting Right');
    button(toolbar, '↑', () => navigate(-1), 'Previous Conflict (Shift+F7)');
    button(toolbar, '↓', () => navigate(1), 'Next Conflict (F7)');
    const undo = button(toolbar, 'Undo', () => { history.undo(); render(); });
    const redo = button(toolbar, 'Redo', () => { history.redo(); render(); });
    const badge = add(toolbar, 'span', '', 'badge');
    button(toolbar, 'Apply & Stage', () => {
      const decision = history.value[0]?.decision;
      send({ type: 'save', name, text: input.value, pending: pieces.some((_, i) => pending(i)),
        remove: (leftDeleted && rightDeleted && !decision) || (leftDeleted && decision === 'left') || (rightDeleted && decision === 'right') });
    }, 'Save and stage', 'primary');
    window.onkeydown = e => {
      if (e.key === 'F7') { e.preventDefault(); navigate(e.shiftKey ? -1 : 1); }
      if ((e.ctrlKey || e.metaKey) && ['z','y'].includes(e.key.toLowerCase())) {
        e.preventDefault();
        (e.shiftKey || e.key.toLowerCase() === 'y' ? redo : undo).click();
      }
    };
    const gutters: HTMLElement[] = [];
    const panes = [leftDeleted ? 'Yours · deleted' : 'Yours', 'Result', rightDeleted ? 'Theirs · deleted' : 'Theirs'].map((label, k) => {
      if (k) gutters.push(add(main, 'aside'));
      const article = add(main, 'article');
      add(article, 'footer', label);
      return add(article, 'div', '', 'pane');
    });
    const layers = panes.map(p => add(p, 'div'));
    const numbers = panes.map(p => add(p, 'div', '', 'numbers'));
    const content = panes.map(p => add(p, 'pre'));
    const input = add(panes[1], 'textarea');
    input.wrap = 'off';
    input.spellcheck = false;
    input.setAttribute('aria-label', 'Merge result');
    for (const k of [0,2]) for (const p of pieces) {
      const span = add(content[k], 'span', '', p.kind === 'conflict' ? 'conflict' : k ? 'right' : 'left');
      for (const [word, changed] of k ? p.rightWords : p.leftWords) add(span, changed ? 'mark' : 'span', word);
    }
    // Map a contiguous textarea replacement back to the affected hunk intervals.
    input.oninput = () => {
      input.scrollTop = input.scrollLeft = 0;
      const old = history.value.map(s => s.text).join(''), value = input.value;
      let start = 0, end = old.length, tail = value.length;
      while (start < input.selectionStart && start < old.length && old[start] === value[start]) start++;
      while (end > start && tail > start && old[end-1] === value[tail-1]) { end--; tail--; }
      let pos = 0, inserted = false;
      const state = history.value.map((s, i) => {
        const from = pos;
        pos += s.text.length;
        const here = !inserted && (pos > start || i === pieces.length - 1 || pos === start && pending(i) && start === end);
        if (!here && (pos <= start || from >= end)) return s;
        inserted ||= here;
        const text = s.text.slice(0, Math.max(0, start-from)) + (here ? value.slice(start, tail) : '') + s.text.slice(Math.max(0, end-from));
        return { text, decision: 'manual' };
      });
      record('Edit Result', state);
    };
    const ranges: number[][][] = [[],[],[]];
    function draw() {
      const offsets = panes.map(pane => pane.scrollTop);
      const heights = gutters.map(g => g.clientHeight);
      gutters.forEach((g, side) => {
        const fragment = document.createDocumentFragment();
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        fragment.append(svg);
        let last = -22;
        pieces.forEach((p, i) => {
          const key = side ? 'right' : 'left';
          if (p.kind !== key && p.kind !== 'conflict' && p.kind !== 'both') return;
          const [a,b] = ranges[side][i].map(y => y - offsets[side]);
          const [c,d] = ranges[side+1][i].map(y => y - offsets[side+1]);
          if (Math.max(b,d) < 0 || Math.min(a,c) > heights[side]) return;
          const path = document.createElementNS(ns, 'path');
          path.setAttribute('d', `M0 ${a} C30 ${a} 28 ${c} 58 ${c} V${d} C28 ${d} 30 ${b} 0 ${b} Z`);
          path.setAttribute('class', pending(i) ? p.kind : 'done');
          path.style.fill = pending(i) ? 'color-mix(in srgb,var(--color) 38%,transparent)' : 'color-mix(in srgb,var(--color) 12%,transparent)';
          svg.append(path);
          if (p.kind === 'both' || (!pending(i) && side && p.kind === 'conflict')) return;
          const actions = add(fragment, 'div', '', pending(i) ? '' : 'done');
          last = Math.max(last + 21, Math.min(heights[side] - 21, (a+c)/2));
          actions.style.top = last + 'px';
          if (!pending(i)) button(actions, '↶', () => choose(i, ''), 'Restore hunk');
          else {
            button(actions, side ? '<<' : '>>', () => choose(i, key), side ? 'Accept Theirs' : 'Accept Yours');
            button(actions, '×', () => choose(i, 'ignore'),
              p.kind === 'conflict' ? 'Dismiss both changes and keep Result' : 'Ignore change');
          }
        });
        g.replaceChildren(fragment);
      });
    }
    function size() {
      input.style.width = 'calc(100% - 54px)';
      input.style.width = input.scrollWidth + 'px';
      input.scrollTop = input.scrollLeft = 0;
      draw();
    }
    const bands = layers.map(() => new Map<number, HTMLElement>());
    function render() {
      dirty = history.value !== initial;
      undo.disabled = !history.undoName;
      redo.disabled = !history.redoName;
      undo.textContent = ('Undo ' + history.undoName).trim();
      redo.textContent = ('Redo ' + (history.redoName || '')).trim();
      badge.textContent = conflicts().length + ' conflicts';
      const text = history.value.map(s => s.text).join('');
      if (input.value !== text) input.value = text;
      layers.forEach((layer, k) => {
        if (k !== 1 && ranges[k].length) {
          bands[k].forEach((band, i) => band.className = 'band ' + (pending(i) ? pieces[i].kind : 'done'));
          return;
        }
        let y = 0;
        pieces.forEach((p,i) => {
          const value = k === 1 ? history.value[i].text : k ? p.right : p.left;
          const start = y;
          y += (value.split('\n').length - 1) * 22;
          const height = Math.max(value ? 22 : 3, y-start);
          ranges[k][i] = [start,start+height];
          if (p.kind === 'same' || k !== 1 && p.kind === (k ? 'left' : 'right')) return;
          const node = bands[k].get(i) ?? add(layer, 'div');
          node.className = 'band ' + (pending(i) ? p.kind : 'done');
          bands[k].set(i, node);
          node.style.top = start + 'px';
          node.style.height = height + 'px';
        });
        if (content[k].style.height === y+22 + 'px') return;
        numbers[k].textContent = Array.from({ length:y/22+1 }, (_,i) => i+1).join('\n');
        content[k].style.height = y+22 + 'px';
        if (k === 1) input.style.height = y+22 + 'px';
      });
      size();
    }
    window.onresize = size;
    let frame = 0;
    const synced = [-1,-1,-1];
    panes.forEach((pane,k) => pane.onscroll = () => {
      if (pane.scrollTop !== synced[k]) {
        const ratio = pane.scrollTop / Math.max(1,pane.scrollHeight-pane.clientHeight);
        panes.forEach((other,j) => {
          if (j === k) return;
          other.scrollTop = ratio * (other.scrollHeight-other.clientHeight);
          synced[j] = other.scrollTop;
        });
        synced[k] = pane.scrollTop;
      }
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; draw(); });
    });
    render();
  }
  send({ type:'ready' });
}
