import type * as vscode from 'vscode';
import { withKeyHome, fetchPublicKey, loadPublicKey, KeyLookupError, GpgMissingError, importFetchedKey, KeyInfo, externalKey, readKeyring, gpgMissingMessage, changeExternalKey, isEmail, isKeyId } from './keyImport';
import { t } from './l10n';

type Api = Pick<typeof vscode, 'window' | 'ProgressLocation'>;
export type KeyMessage = { type: 'keyImport' | 'keyTrust' | 'keyChanged'; keyId: string; state: 'fetching' | 'running' | 'done' | 'idle' };
type Send = (message: KeyMessage) => PromiseLike<unknown>;

const grouped = (fingerprint: string) => fingerprint.match(/.{1,4}/g)?.join(' ') ?? fingerprint;
const signer = (key: KeyInfo) => key.userIds[0] ?? t('unknown signer');

function describe(key: KeyInfo): string {
  const shown = key.userIds.slice(0, 5);
  return [
    ...shown.map(id => `Signer: ${id}`),
    key.userIds.length > shown.length ? `… and ${key.userIds.length - shown.length} more user IDs` : '',
    `Fingerprint: ${grouped(key.fingerprint)}`,
    `Created: ${key.created} | Type: ${key.type}${key.expires ? ` | Expires: ${key.expires}` : ''}`,
    key.revoked ? 'Warning: This key has been revoked.' : key.expired ? 'Warning: This key has expired.' : '',
  ].filter(Boolean).join('\n');
}

async function ask(api: Api, level: 'showInformationMessage' | 'showWarningMessage', message: string, detail: string, action: string): Promise<boolean> {
  const accept: vscode.MessageItem = { title: action };
  const show = api.window[level].bind(api.window) as (message: string, options: vscode.MessageOptions, ...items: vscode.MessageItem[]) => Thenable<vscode.MessageItem | undefined>;
  const choice = await show(message, { modal: true, detail }, accept, { title: 'Cancel', isCloseAffordance: true });
  return choice === accept;
}

function failure(action: string, keyId: string, error: unknown): Error {
  if (error instanceof GpgMissingError) return error;
  return new Error(t('Could not {0} public key {1}: {2}', action, keyId, error instanceof Error ? error.message : String(error)));
}

export async function importKeyWorkflow(api: Api & Pick<typeof vscode, 'workspace'>, repository: string, keyId: string, email: string | undefined, send: Send): Promise<void> {
  if (!isKeyId(keyId)) throw new Error('Invalid key ID');
  let imported = false;
  const report = (state: KeyMessage['state']) => send({ type: 'keyImport', keyId, state });
  try {
    await report('fetching');
    const preview = (file?: Uint8Array) => withKeyHome(repository, async (program, directory) => {
      if (!file) {
        const domain = isEmail(email) ? email.split('@')[1] : undefined;
        const hosts = 'keys.openpgp.org, keyserver.ubuntu.com, pgp.mit.edu';
        const wkd = domain ? `\nWKD may send ${email} to openpgpkey.${domain} or ${domain}.` : '';
        if (!await ask(api, 'showInformationMessage', 'Look up public key online?', `Key ID ${keyId} may be sent to ${hosts}.${wkd}`, 'Look Up')) return;
      }
      const key = file
        ? await loadPublicKey(program, directory, keyId, file)
        : await api.window.withProgress(
          { location: api.ProgressLocation.Notification, title: t('Looking up key {0}…', keyId) },
          () => fetchPublicKey(program, directory, keyId, email));
      if (!await ask(api, 'showInformationMessage', 'Public key found', `${describe(key)}\n\nImport this public key into your local GPG keyring?`, 'Import')) return;
      await report('running');
      await importFetchedKey(program, repository, directory, key);
      imported = true;
    });
    try {
      await preview();
    } catch (error) {
      if (!(error instanceof KeyLookupError)) throw error;
      const detail = 'Ask the signer for an ASCII-armored public key (.asc) that includes a user ID. Verify the full fingerprint with the signer before importing.';
      if (!await ask(api, 'showWarningMessage', t('No usable public key found online for {0}', keyId), detail, 'Choose File…')) return;
      const files = await api.window.showOpenDialog({ canSelectMany: false, filters: { 'Public key': ['asc', 'pgp', 'txt'] } });
      if (!files?.length) return;
      await preview(await api.workspace.fs.readFile(files[0]));
    }
    if (!imported) return;
    void api.window.showInformationMessage(t('Imported public key {0}. It is not trusted yet.', keyId));
  } catch (error) {
    throw failure('import', keyId, error);
  } finally {
    await report(imported ? 'done' : 'idle');
  }
}

export async function trustKeyWorkflow(api: Api, repository: string, keyId: string, send: Send): Promise<void> {
  try {
    const key = await externalKey(repository, keyId);
    if (key.revoked || key.expired) throw new Error(t('A revoked or expired key cannot be trusted'));
    const identity = `Signer: ${key.userIds.join('\n')}\nFingerprint: ${grouped(key.fingerprint)}`;
    if (!await ask(api, 'showInformationMessage', 'Trust this public key?', identity, 'Continue')) return;
    const sure = `Locally sign the public key of ${signer(key)} (${keyId})?`;
    const scope = `${identity}\n\nVerify the fingerprint independently before continuing. Your GPG key will certify all identities on this key locally. Owner trust separately controls whether you rely on this signer to certify other people. Manage this certification in GnuPG.`;
    if (!await ask(api, 'showWarningMessage', sure, scope, 'Trust Key')) return;
    await changeExternalKey(repository, key.fingerprint, 'trust');
    await send({ type: 'keyTrust', keyId, state: 'done' });
  } catch (error) {
    throw failure('trust', keyId, error);
  }
}

export async function deletePublicKey(api: Api, repository: string, keyId: string, fingerprint: unknown, send: Send) {
  if (!isKeyId(keyId) || !isKeyId(fingerprint)) throw new Error('Invalid key ID or fingerprint');
  const key = await externalKey(repository, keyId);
  if (key.fingerprint !== fingerprint.toUpperCase()) throw new Error('Public key fingerprint mismatch');
  const question = `Remove external PGP public key for ${signer(key)} (${keyId}) from your local GPG keyring?`;
  if (!await ask(api, 'showWarningMessage', question, grouped(key.fingerprint), 'Remove Key')) return;
  await changeExternalKey(repository, key.fingerprint, 'delete');
  await send({ type: 'keyChanged', keyId, state: 'done' });
}

export async function revokeTrustWorkflow(api: Api, repository: string, fingerprint: string, send: Send) {
  const key = await externalKey(repository, fingerprint);
  const keyId = key.fingerprint.slice(-16);
  if (!await ask(api, 'showWarningMessage', `Revoke trust for ${signer(key)} (${keyId})?`, grouped(key.fingerprint), 'Revoke Trust')) return;
  await changeExternalKey(repository, key.fingerprint, 'revoke');
  await send({ type: 'keyChanged', keyId, state: 'done' });
}

export async function manageExternalKeys(api: Api & Pick<typeof vscode, 'env'>, repository: string, send: Send) {
  const { available, keys } = await readKeyring(repository);
  if (!keys.length) {
    void api.window.showInformationMessage(available ? 'No external PGP public keys found.' : gpgMissingMessage);
    return;
  }
  const picked = await api.window.showQuickPick(keys.map(key => ({
    label: signer(key), description: key.fingerprint.slice(-16), detail: key.fingerprint
  })), { placeHolder: 'Choose an external PGP public key', matchOnDetail: true });
  if (!picked) return;
  const { description: keyId, detail: fingerprint } = picked;
  const key = keys.find(item => item.fingerprint === fingerprint)!;
  const trust = key.ownerTrusted ? ['Revoke Trust'] : key.valid || key.revoked || key.expired ? [] : ['Trust Key'];
  const action = await api.window.showQuickPick([...trust, 'Delete Public Key', 'Copy Fingerprint'], { placeHolder: picked.label });
  switch (action) {
    case 'Trust Key': return trustKeyWorkflow(api, repository, fingerprint, send);
    case 'Copy Fingerprint': return api.env.clipboard.writeText(fingerprint);
    case 'Delete Public Key': return deletePublicKey(api, repository, keyId, fingerprint, send);
    case 'Revoke Trust': return revokeTrustWorkflow(api, repository, fingerprint, send);
  }
}
