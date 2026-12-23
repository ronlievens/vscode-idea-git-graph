interface Change { start: number; end: number; insert: string[] }

// Myers shortest edit path. Bound the trace for unrelated large inputs,
// treating the remaining region as one replacement when exhausted.
function changes(a: string[], b: string[]): Change[] {
  let first = 0, n = a.length, m = b.length;
  while (first < n && a[first] === b[first]) first++;
  while (n > first && m > first && a[n - 1] === b[m - 1]) { n--; m--; }
  if (first === n && first === m) return [];
  const trace: Int32Array[] = [];
  for (let d = 0; d <= 2048 && first < n && first < m; d++) {
    const row = new Int32Array(d + 1);
    trace.push(row);
    for (let i = 0; i <= d; i++) {
      const prev = trace[d - 1];
      let x = d ? Math.max(i ? prev[i - 1] + 1 : -1, i < d ? prev[i] : -1) : first;
      let y = x - (2 * i - d);
      while (x < n && y < m && a[x] === b[y]) { x++; y++; }
      row[i] = x;
      if (x !== n || y !== m) continue;
      const edits: Change[] = [];
      for (let step = d; step > 0; step--) {
        const last = trace[step - 1];
        const deletion = i > 0 && (i === step || last[i - 1] >= last[i]);
        if (deletion) i--;
        x = last[i];
        y = x - (2 * i - step + 1);
        const end = x + Number(deletion);
        const insert = deletion ? [] : [b[y]];
        const next = edits[edits.length - 1];
        if (next && next.start === end) {
          next.start = x;
          if (!deletion) next.insert.unshift(b[y]);
        } else edits.push({ start: x, end, insert });
      }
      return edits.reverse();
    }
  }
  return [{ start: first, end: n, insert: b.slice(first, m) }];
}

function words(base: string, value: string) {
  if (base === value) return [[value, false] as [string, boolean]];
  const tokens = (s: string) => s.match(/[\p{L}\p{N}_]+|\s+|./gu) ?? [];
  const a = tokens(base), result: [string, boolean][] = [];
  let pos = 0;
  for (const edit of changes(a, tokens(value))) {
    result.push([a.slice(pos, edit.start).join(''), false], [edit.insert.join(''), true]);
    pos = edit.end;
  }
  result.push([a.slice(pos).join(''), false]);
  return result.filter(([s]) => s);
}

export function mergeStages(base: string | null, left: string | null, right: string | null) {
  const lines = (s: string | null) => s?.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const a = lines(base);
  const piece = (original: string, l: string, r: string, kind: 'same'|'left'|'right'|'both'|'conflict') => ({
    base: original, left: l, right: r, kind, result: kind === 'both' ? l : original,
    leftWords: words(original, l), rightWords: words(original, r)
  });
  // Absence differs from an empty blob. Delete/modify decisions affect the entire file.
  if (left === null || right === null || base === null) {
    return [piece(base ?? '', left ?? '', right ?? '', left === right ? 'both'
      : base === null && left === null ? 'right' : base === null && right === null ? 'left' : 'conflict')];
  }
  const edits = [left, right].flatMap((s, side) => changes(a, lines(s)).map(e => ({ ...e, side })))
    .sort((x, y) => x.start - y.start || x.end - y.end);
  const pieces: ReturnType<typeof piece>[] = [];
  let cursor = 0;
  function gap(end: number) {
    const value = a.slice(cursor, end).join('');
    if (value) pieces.push(piece(value, value, value, 'same'));
  }
  for (let i = 0; i < edits.length;) {
    const start = edits[i].start;
    gap(start);
    let end = edits[i].end;
    const group = [edits[i++]];
    while (i < edits.length && (edits[i].start < end ||
      (end === start && edits[i].start === start && edits[i].end === start))) {
      end = Math.max(end, edits[i].end);
      group.push(edits[i++]);
    }
    function render(side: number) {
      let pos = start, value = '';
      for (const e of group) if (e.side === side) {
        value += a.slice(pos, e.start).join('') + e.insert.join('');
        pos = e.end;
      }
      return value + a.slice(pos, end).join('');
    }
    const original = a.slice(start, end).join(''), l = render(0), r = render(1);
    pieces.push(piece(original, l, r, l === r ? 'both' : original === r ? 'left' : original === l ? 'right' : 'conflict'));
    cursor = end;
  }
  gap(a.length);
  return pieces;
}

export function historyStack<T>(initial: T) {
  const states = [{ name: '', value: initial }];
  let index = 0;
  return {
    get value() { return states[index].value; },
    get undoName() { return states[index].name; },
    get redoName() { return states[index + 1]?.name; },
    push(name: string, value: T) {
      states.splice(++index, Infinity, { name, value });
      if (index > 200) { states.shift(); index--; }
    },
    undo() { if (index) index--; },
    redo() { if (index + 1 < states.length) index++; }
  };
}
