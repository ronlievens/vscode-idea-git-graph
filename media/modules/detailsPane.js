import { clear, t, el, icon, button, displayDate, group, context, fileIcon, pathTree } from './dom.js';
import { send, session, vscode, state } from './state.js';
import { detailsPanel, detailsSplitter } from './layout.js';
import { syntax } from './filterBar.js';
import { scrollToCommit } from './virtualList.js';
import { clearSelection, setCompare } from './selection.js';

// Only signed commits get a row; unsigned is the norm and not worth the space.
function renderSignature(meta, detail) {
  clear(meta);
  const { status, signer, key } = detail.signature || {};
  if (!status || status === 'N') return;
  const setup = detail.signature.ssh ? detail.signature.diagnostic || t('SSH signature') : status === 'E' || status === 'U' ? t('Check the local GPG keyring and trust settings or gpg.ssh.allowedSignersFile for the signer and public key.') : '';
  const trust = {
    ultimate: t('Ultimate trust in the signer identity.'),
    fully: t('The signer identity meets the local trust policy.'),
    marginal: t('Limited trust. Verify the fingerprint independently.'),
    never: t('The local trust policy rejects this identity.'),
    undefined: t('No local trust decision for this identity.'),
    unknown: t('Trust could not be determined.')
  }[detail.signature.trust];
  const hint = [setup, trust, detail.signature.primary, {
    U: t('Confirm the signer identity and trust settings locally.'),
    E: detail.signature.ssh ? t('Check the SSH signer principal and public key.') : t('Run gpg --list-keys and check gpg.program.'),
    B: t('The signature does not match the commit.'),
    X: t('Check the signature expiration date.'),
    Y: t('Check whether a renewed public key is available.'),
    R: t('The signing key was revoked.')
  }[status]].filter(Boolean).join(' ');
  const [label, style, iconName] = {
    G: ['Good signature', 'good', 'pass'],
    U: ['Good signature (unknown trust)', 'good', 'pass'],
    E: ['Cannot verify (key may be missing)', 'info', 'info'],
    B: ['Bad signature', 'bad', 'error'],
    X: ['Good signature, expired', 'bad', 'error'],
    Y: ['Good signature, expired key', 'bad', 'error'],
    R: ['Good signature, revoked key', 'bad', 'error']
  }[status] || ['Unknown signature status', 'warning', 'question'];
  const badge = el('span', 'signature-badge signature-' + style);
  badge.title = [t(label), t('Git status: {status}', { status }), signer, key, hint].filter(Boolean).join(' · ');
  badge.setAttribute('role','status');
  badge.setAttribute('aria-label',badge.title);
  badge.append(icon(iconName));
  badge.append(el('span', '', [t(label), signer, key].filter(Boolean).join(' · ')));
  if (!detail.signature.ssh && status === 'E' && /^(?:[a-f0-9]{16}|[a-f0-9]{40}|[a-f0-9]{64})$/i.test(key)) {
    badge.append(button(t('Download Key'), t('Download OpenPGP key'), () => {
      send({ type: 'downloadKey', hash: detail.hash, request: session.detailRequest });
    }, 'download-key'));
  }
  meta.append(el('span', 'meta-label', t('Signature')), badge);
}

const detailSash = el('div', 'details-sash');
detailSash.tabIndex = 0;
detailSash.setAttribute('role', 'separator');
detailSash.setAttribute('aria-orientation', 'horizontal');
detailSash.setAttribute('aria-label', t('Resize changed files'));
detailSash.setAttribute('aria-valuemin', '15');
detailSash.setAttribute('aria-valuemax', '85');
let filesPercent;
function splitDetails(value, save = true) {
  filesPercent = Math.max(15, Math.min(85, Math.round(value)));
  detailsPanel.style.gridTemplateRows = `${filesPercent}fr 5px ${100 - filesPercent}fr`;
  detailSash.setAttribute('aria-valuenow', String(filesPercent));
  if (save) vscode.setState({ ...vscode.getState(), filesPercent });
}
detailSash.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  detailSash.setPointerCapture(event.pointerId);
  detailSash.classList.add('dragging');
  event.preventDefault();
});
detailSash.addEventListener('pointermove', event => {
  if (!detailSash.hasPointerCapture(event.pointerId)) return;
  const { top, height } = detailsPanel.getBoundingClientRect();
  splitDetails(100 * (event.clientY - top - 2.5) / (height - 5), false);
});
detailSash.addEventListener('lostpointercapture', () => {
  detailSash.classList.remove('dragging');
  splitDetails(filesPercent);
});
detailSash.addEventListener('keydown', event => {
  if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
  event.preventDefault();
  splitDetails(filesPercent + (event.key === 'ArrowUp' ? -5 : 5));
});

let fileObserver;
const submoduleLogs = new WeakMap();
const filesPane = el('div', 'details-files');

function renderDetails() {
  if (session.syntaxOpen) {
    detailsPanel.hidden = detailsSplitter.hidden = false;
    if (detailsPanel.firstChild !== syntax) detailsPanel.replaceChildren(syntax);
    return;
  }
  clear(detailsPanel);
  detailsPanel.hidden = detailsSplitter.hidden = session.selectedHashes.length === 0;
  const detail = state.details;
  const info = el('div', 'details-content');
  if (!detailsPanel.hidden) detailsPanel.append(filesPane, detailSash, info);
  renderFiles(detail);
  if (!detail || detailsPanel.hidden) return;
  if (detail.range) {
    info.append(el('strong', '', detail.range));
    if (detail.overlaps.length) info.append(el('div', 'range-warning', t('Potential overlapping edits') + ' · ' + detail.overlaps.join(', ')));
    info.append(el('pre', 'range-patch', detail.patch || t('No changes')));
    return;
  }
  info.append(el('div', 'detail-hash', detail.hash));
  const browseLabel = t('Browse Repository at Revision');
  if (!state.refs.roots) info.append(button(browseLabel, browseLabel, () => send({ type: 'browseRevision', hash: detail.hash }), 'text-button'));
  const meta = el('div', 'metadata');
  const field = (label, value) => {
    if (value) meta.append(el('span', 'meta-label', t(label)), el('span', 'meta-value', value));
  };
  const person = (name, email) => [name, email && `<${email}>`].filter(Boolean).join(' ');
  if (session.containing) field('Branches', session.containing.join(', ') || 'None');
  field('Author', person(detail.author, detail.email));
  const committer = detail.committer;
  if (committer) {
    const otherDate = Date.parse(committer.date) !== Date.parse(detail.date);
    field('Committer', [person(committer.name, committer.email), otherDate && displayDate(committer.date)].filter(Boolean).join(' · '));
  }
  field('Date', displayDate(detail.date));
  if (detail.parents?.length) {
    const parents = el('span', 'meta-value parent-links');
    for (const hash of detail.parents) {
      parents.append(button(hash, t('Jump to {hash}', { hash }), () => scrollToCommit(hash), 'text-button parent-link'));
    }
    meta.append(el('span', 'meta-label', t('Parents')), parents);
  }
  field('Refs', (Array.isArray(detail.refs) ? detail.refs : []).join(', '));
  const signatureBox = el('div', 'commit-signature');
  renderSignature(signatureBox, detail);
  meta.append(signatureBox);
  if (detail.review) {
    const label = t('Active review') + ' · ' + detail.review;
    meta.append(button(label, label, () => send({ type:'activeReview', hash: detail.hash }), 'text-button'));
  }
  info.append(meta);
  function messageText(tag, cls, parts) {
    const node = el(tag, cls);
    for (const part of parts) {
      if (!part.url || !/^https?:\/\//i.test(part.url)) {
        node.append(document.createTextNode(part.text));
        continue;
      }
      const link = el('a', 'issue-link', part.text);
      link.href = part.url;
      link.title = part.text + ' · ' + part.url;
      link.addEventListener('click', event => {
        event.preventDefault();
        event.stopPropagation();
        send({ type: 'openIssue', url: part.url });
      });
      node.append(link);
    }
    info.append(node);
  }
  if (detail.subjectParts) {
    messageText('h2', 'details-title', detail.subjectParts.length ? detail.subjectParts : [{ text: t('(no message)') }]);
    if (detail.bodyParts?.length) messageText('pre', 'message-body', detail.bodyParts);
  } else {
    const [subject, ...lines] = (detail.message || t('(no message)')).split('\n');
    info.append(el('h2', 'details-title', subject));
    const body = lines.join('\n').replace(/^(?:[ \t\r]*\n)+/, '').trimEnd();
    if (body) info.append(el('pre', 'message-body', body));
  }
}

function renderFiles(detail) {
  fileObserver?.disconnect();
  fileObserver = undefined;
  clear(filesPane);
  if (detailsPanel.hidden) return;
  const heading = el('header', 'details-heading');
  const close = button('', t('Close commit details (Esc)'), clearSelection, 'details-close');
  close.setAttribute('aria-label', t('Close commit details'));
  close.append(icon('close'));
  const list = Array.isArray(detail?.files) ? detail.files : [];
  const total = detail?.total ?? list.length;
  const count = detail?.fileCount ?? (detail?.more ? total + '+' : total);
  const top = filesPane;
  const content = el('div', 'files-content');
  heading.append(el('h2', 'files-heading', detail?.files ? t('CHANGED FILES · {count}', { count }) : t('Loading commit details…')), close);
  top.append(heading);
  if (state.compare || detail?.range) {
    const comparison = el('div', 'comparison', detail?.range ? t('Selected commits') + ' · ' + session.selectedHashes.length
      : t('Comparing with {hash}', { hash: state.compare.slice(0, 12) }));
    comparison.append(button(t('Clear comparison'), '', () => setCompare(null), 'text-button'));
    top.append(comparison);
  }
  if (!detail?.files) return;
  top.append(content);
  if (detail.truncation) top.append(el('div', 'file-page', t('Preview limited to {count} files', { count: detail.truncation.limit })));
  const files = detail.expanded ? list : list.slice(0, 500);
  const remaining = (detail.fileCount ?? list.length) - files.length;
  if (!detail.expanded && remaining > 0) {
    const label = t('Show remaining {count} files', { count: remaining });
    top.append(button(label, label, () => {
      if (detail.more) return send({ type: 'showAllFiles', request: session.detailRequest, previous: false });
      detail.expanded = true;
      renderFiles(detail);
    }, 'load-remaining'));
  }
  if (state.refs.roots) {
    const preview = el('div', 'root-patch');
    for (const file of files) content.append(button(file.status + '  ' + file.path, file.path, () => {
      preview.textContent = '…';
      preview.dataset.path = file.path;
      send({ type: 'rootPatch', hash: detail.hash, path: file.path, offset: 0, request: session.detailRequest });
    }, 'file-row'));
    content.append(preview);
    return;
  }
  if (detail.range) {
    for (const file of files) content.append(el('div', 'meta-value', file.status + '  ' + file.path));
    return;
  }
  if (state.compare && files.length) {
    content.append(button(t('Open multi-file diff'), t('Show all changes'), () => send({ type: 'multiDiff', hash: detail.hash, compare: state.compare }), 'text-button multi-diff'));
  }
  if (detail.fileCount == null && (detail.more || detail.offset)) {
    const banner = el('div', 'file-page', (detail.offset + 1) + '–' + total);
    for (const previous of [true,false]) {
      if (previous ? !detail.offset : !detail.more) continue;
      const label = previous ? '←' : '→';
      const remaining = detail.fileCount - total;
      const text = remaining > 0 ? t('Next files ({count} remaining)', { count: remaining }) : t('Next files');
      banner.append(button(previous ? label : text + ' →', label, () => send({ type: 'showAllFiles', request: session.detailRequest, previous }), 'text-button'));
    }
    content.append(banner);
  }
  function* renderFolder(node, parent) {
    for (let child of node.children.values()) {
      const names = [child.name];
      const keys = ['files:' + child.path];
      while (!child.entries.length && child.children.size === 1) {
        child = child.children.values().next().value;
        names.push(child.name);
        keys.push('files:' + child.path);
      }
      const folder = group(keys[0], names.join('/'), child.count, keys, true);
      folder.classList.add('file-folder');
      parent.append(folder);
      yield* renderFolder(child, folder);
    }
    for (const file of node.entries) {
      const fileButton = button('', t('Open diff for {path}', { path: file.path }), () => send({ type: 'diff', path: file.path, hash: detail.hash, ...(state.compare ? { compare: state.compare } : {}), ...(file.status ? { status: file.status } : {}) }), 'file-row');
      context(fileButton, { webviewSection: 'file', target: file.path, path: file.path, hash: detail.hash, ...(state.compare ? { compare: state.compare } : {}), ...(file.status ? { status: file.status } : {}), ...(file.oldPath ? { oldPath: file.oldPath } : {}) });
      const status = typeof file.status === 'string' ? file.status.charAt(0).toUpperCase() : '';
      fileButton.append(icon(fileIcon(file.path)), el('span', 'file-path', file.path.split('/').pop()));
      if (status) fileButton.append(el('span', 'file-status status-' + (/^[A-Z]$/.test(status) ? status : 'unknown'), `(${status})`));
      if (file.oldPath) fileButton.title += ` (${file.oldPath} → ${file.path})`;
      if (file.submodule) {
        const { old, next } = file.submodule;
        fileButton.title = t('Open submodule graph') + ' · ' + file.path;
        fileButton.append(el('span', 'submodule-hashes', (old || '—') + ' → ' + (next || '—')));
        fileButton.classList.add('submodule-range');
        const log = el('span', 'submodule-log', file.log || '');
        submoduleLogs.set(file, log);
        fileButton.append(log);
      }
      parent.append(fileButton);
      if (session.focusFilesRequest === session.detailRequest) {
        session.focusFilesRequest = undefined;
        if (document.activeElement?.classList.contains('commit-main')) fileButton.focus();
      }
      yield;
    }
  }
  const rows = renderFolder(pathTree(files), content);
  const batch = detail.more && detail.fileCount == null ? 100 : 500;
  if (files.length <= batch) {
    while (!rows.next().done) {}
    return;
  }
  const sentinel = el('div');
  top.append(sentinel);
  const observer = fileObserver = new IntersectionObserver(entries => {
    if (observer === fileObserver && content.isConnected !== false && entries.some(entry => entry.isIntersecting)) drawBatch();
  }, { root: top, rootMargin: '600px' });
  function drawBatch() {
    observer.unobserve(sentinel);
    for (let i = 0; i < batch; i++) if (rows.next().done) return;
    observer.observe(sentinel);
  }
  drawBatch();
}

export function mountDetailsPane() {
  splitDetails(vscode.getState?.()?.filesPercent ?? 55, false);
}

export { renderDetails, filesPane, submoduleLogs, renderFiles, renderSignature };

export function renderRootPatch({ hash, path, patch }) {
  const preview = detailsPanel.querySelector('.root-patch');
  if (!preview || preview.dataset.path !== path) return;
  preview.replaceChildren();
  function load(title, offset) {
    preview.append(button(title, title, () => send({ type: 'rootPatch', hash, path, offset, request: session.detailRequest }), 'text-button'));
  }
  if (patch.truncated) {
    if (patch.truncation) preview.append(el('div', 'file-page', patch.truncation.reason === 'maxLines'
      ? t('Preview limited to {count} lines', { count: patch.truncation.limit })
      : t('Preview limited to {count} bytes', { count: patch.truncation.limit })));
    preview.append(el('div', 'file-page', 'Lines ' + patch.firstLine + '–' + patch.lastLine + ' / ' + patch.lines +
      ' · bytes ' + (patch.offset + 1) + '–' + patch.end + ' / ' + patch.bytes));
    if (patch.offset) load('First Chunk', 0);
    if (patch.end < patch.bytes) load('Load Next Chunk', patch.end);
    if (patch.nextHunk >= 0) load('Jump to Next Hunk', patch.nextHunk);
  }
  preview.append(el('pre', '', patch.text));
  preview.scrollTop = 0;
}
