(() => {
  function collapse(rows, keep, expanded) {
    const children = new Map();
    for (const row of rows) for (const parent of row.parents || [])
      children.set(parent, (children.get(parent) || 0) + 1);
    const linear = row => row?.parents?.length === 1 && children.get(row.hash) === 1 &&
      !row.refs?.length && !row.bisect && !keep.has(row.hash);
    const result = [];
    for (let i = 0; i < rows.length; i++) {
      const first = rows[i];
      let end = i;
      while (linear(rows[end]) && linear(rows[end + 1]) && rows[end].parents[0] === rows[end + 1].hash) end++;
      if (end === i || expanded.has(first.hash)) result.push(first);
      else result.push({ ...first, parents: rows[end].parents, folded: end - i + 1 });
      if (expanded.has(first.hash)) for (let j = i + 1; j <= end; j++) result.push(rows[j]);
      i = end;
    }
    return result;
  }
  if (typeof module !== 'undefined') module.exports = { collapse };
  else window.collapseRows = collapse;
})();
