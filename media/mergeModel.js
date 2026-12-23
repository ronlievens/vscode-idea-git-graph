'use strict';

const MergeModel = (() => {
  const diff = typeof module === 'undefined' ? Diff : require('diff');
  const lines = text => text.match(/[^\n]*\n|[^\n]+$/g) || [];

  // Use half-open base offsets so insertions do not swallow adjacent changes.
  function edits(base, side, key) {
    const changes = diff.diffArrays(base, side, { timeout: 1000 });
    if (!changes) return [{ start: 0, end: base.length, value: side.join(''), key }];
    const result = [];
    let offset = 0, current;
    for (const change of changes) {
      if (!change.added && !change.removed) {
        current = undefined;
        offset += change.count;
        continue;
      }
      if (!current) {
        current = { start: offset, end: offset, value: '', key };
        result.push(current);
      }
      if (change.removed) current.end = offset += change.count;
      else current.value += change.value.join('');
    }
    return result;
  }

  function simple({ base, yours, theirs }) {
    if (!base || !yours || !theirs) return;
    const source = Array.from(base);
    const changes = [...edits(source, Array.from(yours), 'yours'), ...edits(source, Array.from(theirs), 'theirs')];
    changes.sort((a, b) => a.start - b.start);
    let offset = 0, text = '', last;
    for (const edit of changes) {
      if (edit.start === last?.start && edit.end === last.end && edit.value === last.value) continue;
      if (edit.start < offset || edit.start === last?.start) return;
      text += source.slice(offset, edit.start).join('') + edit.value;
      offset = edit.end;
      last = edit;
    }
    return text + source.slice(offset).join('');
  }

  function classify(h, mode = 0) {
    const normalize = s => !mode ? s : s.replace(mode === 1 ? /[^\S\n]/g : /\s/g, '');
    const [base, left, right] = [h.base, h.yours, h.theirs].map(normalize);
    if (left === base && right === base) return {};
    if (left !== right && left !== base && right !== base) return { kind: 'conflict' };
    const side = left === base ? 'theirs' : 'yours';
    const value = h[side];
    const kind = !value ? 'removed' : left === right ? 'same' : 'single';
    return { kind, side, value };
  }

  function hunks(content) {
    const base = lines(content.base);
    const keys = ['yours', 'theirs'];
    const changes = keys.flatMap(key => edits(base, lines(content[key]), key)).sort((a, b) => a.start - b.start);
    const groups = [];
    for (const edit of changes) {
      const prev = groups[groups.length - 1];
      if (prev && (edit.start < prev.end || edit.start === prev.start)) {
        prev.end = Math.max(prev.end, edit.end);
        prev.edits.push(edit);
      } else groups.push({ start: edit.start, end: edit.end, edits: [edit] });
    }
    let previous = 0, offset = 0;
    const delta = { yours: 0, theirs: 0 };
    return groups.map(group => {
      const { start, end } = group;
      offset += base.slice(previous, start).join('').length;
      const h = { start: offset, base: base.slice(start, end).join(''), line: {}, applied: [], dismissed: [] };
      h.end = offset += h.base.length;
      previous = end;
      for (const key of keys) {
        h.line[key] = start + delta[key];
        let pos = start, value = '';
        for (const edit of group.edits.filter(e => e.key === key)) {
          value += base.slice(pos, edit.start).join('') + edit.value;
          pos = edit.end;
        }
        h[key] = value + base.slice(pos, end).join('');
        delta[key] += lines(h[key]).length - (end - start);
      }
      return h;
    });
  }

  // Track result ranges across both free-form textarea edits and gutter replacements.
  function replace(state, start, end, value, target) {
    const shift = value.length - (end - start);
    state.text = state.text.slice(0, start) + value + state.text.slice(end);
    for (const h of state.hunks) {
      if (h === target) { h.end += shift; continue; }
      if (h.end < start || (h.end === start && h.start < start)) continue;
      if (h.start > end || (h.start === end && (target || end > start))) {
        h.start += shift;
        h.end += shift;
        continue;
      }
      h.start = Math.min(start, h.start);
      h.end = Math.max(end, h.end) + shift;
      h.done = true;
      h.applied = [];
      h.dismissed = [];
    }
  }

  function choose(state, h, key, dismiss = false) {
    if (dismiss) {
      if (!h.dismissed.includes(key)) h.dismissed.push(key);
      h.done = ['yours', 'theirs'].every(k => h.dismissed.includes(k) || h[k] === h.base || h.applied.includes(k));
      return;
    }
    if (h.applied.includes(key)) return;
    const both = h.yours === h.theirs;
    const prior = h.applied.length && !both ? state.text.slice(h.start, h.end) : '';
    const separator = prior && h[key] && !prior.endsWith('\n') ? '\n' : '';
    replace(state, h.start, h.end, prior + separator + h[key], h);
    h.applied = both ? ['yours', 'theirs'] : [...h.applied, key];
    h.done = true;
  }

  function bulk(state, mode, wand) {
    for (const h of state.hunks) {
      if (h.done) continue;
      const { kind, side } = classify(h, mode);
      if (!wand && side) choose(state, h, side);
      if (wand && kind === 'conflict') {
        const value = simple(h);
        if (value === undefined) continue;
        replace(state, h.start, h.end, value, h);
        h.applied = ['yours', 'theirs'];
        h.done = true;
      }
    }
  }
  return { lines, hunks, classify, simple, choose, replace, bulk };
})();
if (typeof module !== 'undefined') module.exports = MergeModel;
