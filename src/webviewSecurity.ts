import { randomBytes } from 'node:crypto';
import type { Webview } from 'vscode';

export function webviewSender(view: Webview, active: () => boolean) {
  return (message: object) => active() && view.postMessage(message);
}

export function webviewSecurity(view: Webview, options: { images?: boolean; icons?: boolean; inlineStyle?: boolean } = {}) {
  const nonce = randomBytes(16).toString('hex');
  const styles = view.cspSource + (options.inlineStyle ? ` 'nonce-${nonce}'` : '');
  const fonts = options.icons ? ` font-src ${view.cspSource};` : '';
  const images = options.images ? ` img-src ${view.cspSource};` : '';
  const policy = `default-src 'none'; base-uri 'none'; form-action 'none'; style-src ${styles};${fonts}${images} script-src 'nonce-${nonce}';`;
  return { nonce, meta: `<meta http-equiv="Content-Security-Policy" content="${policy}">` };
}
