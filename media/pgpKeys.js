(() => {
  'use strict';
  const vscode = acquireVsCodeApi();
  const byId = id => document.getElementById(id);
  const banner = byId('unavailable');
  const external = byId('external');
  const unknown = byId('unknown');
  const progress = byId('progress');
  const scan = byId('scan');
  const rows = new Map();
  let busy = false;
  let scanning = false;
  let loading = true;
  let unavailable = false;

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function action(label, type, id, style = '') {
    const button = element('button', label, style);
    button.disabled = busy;
    button.addEventListener('click', () => vscode.postMessage({ type, id }));
    return button;
  }

  function trustStatus(key) {
    const trusted = key.ownerTrusted ?? key.valid;
    return key.revoked ? 'Revoked' : key.expired ? 'Expired' : trusted ? 'Valid' : 'Untrusted';
  }

  const badge = (status, style = status) => element('span', status, 'badge ' + style);
  const dates = key => element('p', `Created ${key.created || 'unknown'} · Expires ${key.expires || 'never'}`);

  function externalRow(key) {
    const row = element('article');
    const info = element('div');
    const header = element('header');
    const trusted = key.ownerTrusted ?? key.valid;
    header.append(element('h3', key.userIds[0] || 'Unknown signer'), badge(trustStatus(key)));
    info.append(header);
    if (key.userIds.length > 1) {
      const identities = element('details');
      identities.append(element('summary', 'Other user IDs'));
      for (const uid of key.userIds.slice(1)) identities.append(element('div', uid));
      info.append(identities);
    }
    const id = key.fingerprint;
    info.append(element('code', id.slice(-16)), element('code', id, 'fingerprint'), dates(key));
    const actions = element('div', '', 'actions');
    if (trusted) actions.append(action('Revoke Trust', 'revoke', id));
    else if (!key.revoked && !key.expired) actions.append(action('Trust', 'trust', id));
    actions.append(action('Copy Fingerprint', 'copy', id),
      action('Delete', 'delete', id, 'delete'));
    row.append(info, actions);
    return row;
  }

  // Keep the action button and keyboard focus stable while more results arrive.
  function updateRepositoryKey(key) {
    let row = rows.get(key.keyId);
    if (!row) {
      row = element('article');
      row.append(element('div'), element('div', '', 'actions'));
      rows.set(key.keyId, row);
      unknown.append(row);
    }
    const local = key.local;
    const state = `${key.canImport} ${local?.fingerprint ?? ''}`;
    if (row.dataset.state !== state) {
      row.dataset.state = state;
      const buttons = [];
      if (local) buttons.push(action('Copy Fingerprint', 'copy', local.fingerprint));
      else if (key.canImport) buttons.push(action('Lookup & Import', 'import', key.keyId, 'primary'));
      buttons.push(action('Copy Key ID', 'copyId', key.keyId));
      row.lastChild.replaceChildren(...buttons);
    }
    const count = key.commits + key.tags.length;
    if (row.dataset.count === String(count)) return;
    row.dataset.count = String(count);
    const info = element('div');
    if (local) {
      const header = element('header');
      header.append(element('h3', local.userIds[0] || 'Unknown signer'));
      if (local.own) header.append(badge('Your Key', 'Valid'));
      // Own keys only need a trust badge when they can no longer be used.
      if (!local.own || local.revoked || local.expired) header.append(badge(trustStatus(local)));
      info.append(header);
    }
    info.append(element('code', key.keyId));
    if (local) info.append(element('code', local.fingerprint, 'fingerprint'), dates(local));
    if (key.commits) {
      const commits = element('p', `${key.commits} commit${key.commits === 1 ? '' : 's'} · ${key.samples.map(hash => hash.slice(0, 12)).join(', ')}`);
      commits.title = key.samples.join('\n');
      info.append(commits);
    }
    if (key.tags.length <= 3) {
      for (const tag of key.tags) info.append(element('p', 'Tag ' + tag));
    } else {
      const tags = element('details');
      tags.open = Boolean(row.querySelector('details[open]'));
      tags.append(element('summary', `${key.tags.length} tags · ${key.tags[0]} and more`), element('p', key.tags.join(', ')));
      info.append(tags);
    }
    row.firstChild.replaceWith(info);
  }

  scan.addEventListener('click', () => {
    vscode.postMessage({ type: scanning ? 'stopScan' : unavailable ? 'ready' : 'scan' });
  });
  window.addEventListener('message', ({ data }) => {
    switch (data.type) {
      case 'start':
        loading = true;
        unavailable = scanning = false;
        banner.hidden = true;
        byId('repository').textContent = data.repository;
        external.replaceChildren(element('p', 'Reading local keyring…'));
        rows.clear();
        unknown.replaceChildren();
        progress.className = '';
        progress.textContent = "Click 'Scan Repository' to search recent commits and signed tags for PGP keys.";
        break;
      case 'unavailable':
        loading = false;
        unavailable = true;
        progress.textContent = '';
        banner.textContent = data.message;
        banner.hidden = false;
        external.replaceChildren();
        break;
      case 'external':
        loading = false;
        if (!data.keys.length) external.replaceChildren(element('p', 'No external public keys found.'));
        else external.replaceChildren(...data.keys.map(externalRow));
        break;
      case 'scanStarted':
        scanning = true;
        rows.clear();
        unknown.replaceChildren();
        progress.className = '';
        progress.textContent = 'Scanning…';
        break;
      case 'scanCancelled':
        scanning = false;
        progress.textContent = 'Scan cancelled';
        break;
      case 'scan':
        scanning = !data.done;
        progress.className = data.error ? 'error' : '';
        progress.textContent = data.error || `${scanning ? 'Scanning…' : 'Scan complete'} · ${data.commits} commits · ${data.tags} PGP-signed tags`;
        if (data.keys) {
          data.keys.forEach(updateRepositoryKey);
          if (data.done && !data.keys.length) unknown.append(element('p', 'No PGP signature keys found.'));
        }
        break;
      case 'busy':
        busy = data.value;
        for (const button of document.querySelectorAll('article button')) button.disabled = busy;
        break;
    }
    scan.disabled = loading || (busy && !scanning);
    scan.textContent = scanning ? 'Stop Scan' : unavailable ? 'Retry' : 'Scan Repository';
    scan.className = scanning ? 'stop' : 'primary';
  });
  vscode.postMessage({ type: 'ready' });
})();
