// Each displayed diff owns its pending requests. Ignore replies after replacement.
export const diffContextScript = `
let contextRequest = 0, receiveContext;
function contextGaps(send) {
  const pending = new Map();
  receiveContext = message => {
    const show = pending.get(message.request);
    pending.delete(message.request);
    show?.(message);
  };
  return (parent, start, end, render, above = false, join) => {
    if (end <= start) return;
    const bar = document.createElement('div');
    bar.className = 'hunk context';
    parent.appendChild(bar);
    for (const up of above ? [true] : end === Infinity ? [false] : [false,true]) {
      const button = document.createElement('button');
      button.textContent = 'Expand 20 lines ' + (up ? 'up' : 'down');
      bar.appendChild(button);
      let amount = 20;
      button.title = 'Drag vertically or use + and - to adjust context';
      const resize = value => {
        amount = Math.max(1, Math.min(20, value));
        button.textContent = 'Expand ' + amount + ' lines ' + (up ? 'up' : 'down');
      };
      button.onkeydown = event => {
        if (event.key === '+' || event.key === '-') {
          event.preventDefault();
          resize(amount + (event.key === '+' ? 1 : -1));
        }
      };
      button.onpointerdown = event => {
        button.setPointerCapture(event.pointerId);
        const initial = amount;
        button.onpointermove = move => resize(initial + Math.round((move.clientY - event.clientY) / (up ? -5 : 5)));
        button.onlostpointercapture = () => { button.onpointermove = null; };
      };
      button.onclick = () => {
        for (const child of bar.children) child.disabled = true;
        const from = up ? Math.max(start, end - amount) : start;
        const count = Math.min(amount, end - from);
        const request = ++contextRequest;
        pending.set(request, ({lines, error}) => {
          for (const child of bar.children) child.disabled = false;
          if (error) { bar.title = error; return; }
          const fragment = document.createDocumentFragment();
          lines.forEach((text, i) => render(fragment, text, from + i));
          if (up) { bar.after(fragment); end = from; }
          else { bar.before(fragment); start += lines.length; }
          if (start >= end || lines.length < count) {
            if (start >= end && !above) join?.();
            bar.remove();
          }
        });
        send(request, from, count);
      };
    }
  };
}
`;
