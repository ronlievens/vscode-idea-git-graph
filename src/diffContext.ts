// Embedded in both webviews. Cache one snapshot per displayed diff.
export const diffContextScript = `
let contextRequest = 0, receiveContext;
function contextGaps(send) {
  let lines, waiting = [];
  const request = ++contextRequest;
  receiveContext = message => {
    if (message.request !== request) return;
    lines = message.lines;
    for (const show of waiting) show(message.error);
    waiting = [];
  };
  return (parent, start, end, render, above = false) => {
    if (end <= start) return;
    const bar = document.createElement('div');
    bar.className = 'hunk context';
    parent.appendChild(bar);
    for (const size of [5,20,Infinity]) {
      const button = document.createElement('button');
      button.textContent = size === Infinity ? 'Expand all' : 'Expand +' + size + ' lines';
      bar.appendChild(button);
      button.onclick = () => {
        const show = error => {
          for (const child of bar.children) child.disabled = false;
          if (error) { bar.title = error; return; }
          end = Math.min(end, lines.length);
          const from = above ? Math.max(start, end - size) : start;
          const to = above ? end : Math.min(end, start + size);
          const fragment = document.createDocumentFragment();
          for (let i = from; i < to; i++) render(fragment, lines[i], i);
          if (above) { bar.after(fragment); end = from; }
          else { bar.before(fragment); start = to; }
          if (start >= end) bar.remove();
        };
        if (lines) return show();
        for (const child of bar.children) child.disabled = true;
        if (waiting.push(show) === 1) send(request);
      };
    }
  };
}
`;
