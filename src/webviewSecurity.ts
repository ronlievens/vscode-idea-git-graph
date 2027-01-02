import { randomBytes } from 'node:crypto';
import type { Webview } from 'vscode';

export function webviewSender(view: Webview, active: () => boolean) {
  return (message: object) => active() && view.postMessage(message);
}

const theme = `
body {
  color:var(--vscode-editor-foreground); background:var(--vscode-editor-background);
  accent-color:var(--vscode-focusBorder);
  --border:var(--vscode-contrastBorder,var(--vscode-panel-border,var(--vscode-editorGroup-border,var(--vscode-foreground))));
  --added:var(--vscode-diffEditor-insertedTextBackground,var(--vscode-diffEditor-insertedLineBackground));
  --removed:var(--vscode-diffEditor-removedTextBackground,var(--vscode-diffEditor-removedLineBackground));
}
body:is(.vscode-dark,.vscode-high-contrast) { color-scheme:dark }
body:is(.vscode-light,.vscode-high-contrast-light) { color-scheme:light }
::selection { background:var(--vscode-editor-selectionBackground); color:var(--vscode-editor-selectionForeground,inherit) }
::-webkit-scrollbar { width:10px; height:10px }
::-webkit-scrollbar-thumb { background:var(--vscode-scrollbarSlider-background) }
::-webkit-scrollbar-thumb:hover { background:var(--vscode-scrollbarSlider-hoverBackground) }
::-webkit-scrollbar-thumb:active { background:var(--vscode-scrollbarSlider-activeBackground) }
::-webkit-scrollbar-corner { background:var(--vscode-editor-background) }
:focus-visible { outline:1px solid var(--vscode-focusBorder); outline-offset:-1px }
:is(.added,.add) { background:var(--added) }
:is(.removed,.remove) { background:var(--removed) }
body:is(.vscode-high-contrast,.vscode-high-contrast-light) {
  --border:var(--vscode-contrastBorder,var(--vscode-foreground));
  --added:var(--vscode-diffEditor-insertedLineBackground,var(--vscode-editor-background));
  --removed:var(--vscode-diffEditor-removedLineBackground,var(--vscode-editor-background));
}
body:is(.vscode-high-contrast,.vscode-high-contrast-light) :is(.added,.add,.removed,.remove) {
  box-shadow:inset 3px 0 var(--change-accent,currentColor)
}
.added,.add { --change-accent:var(--vscode-gitDecoration-addedResourceForeground,var(--vscode-charts-green, var(--vscode-textLink-foreground, var(--vscode-foreground)))) }
.removed,.remove { --change-accent:var(--vscode-gitDecoration-deletedResourceForeground,var(--vscode-charts-red, var(--vscode-textLink-foreground, var(--vscode-foreground)))) }
body:is(.vscode-high-contrast,.vscode-high-contrast-light) :is(.selected,.picked,[aria-pressed=true],:focus-visible) {
  outline:1px solid var(--vscode-contrastActiveBorder,var(--vscode-focusBorder)); outline-offset:-1px
}
body:is(.vscode-high-contrast,.vscode-high-contrast-light) :is(button,summary,tr):hover {
  outline:1px dashed var(--vscode-contrastActiveBorder,var(--vscode-focusBorder)); outline-offset:-1px
}
`;

export function webviewSecurity(view: Webview, options: { images?: boolean; dataImages?: boolean; icons?: boolean } = {}) {
  const nonce = randomBytes(16).toString('hex');
  const styles = `${view.cspSource} 'nonce-${nonce}'`;
  const fonts = options.icons ? ` font-src ${view.cspSource};` : '';
  const images = options.images ? ` img-src ${view.cspSource}${options.dataImages ? ' data:' : ''};` : '';
  const policy = `default-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; style-src ${styles};${fonts}${images} script-src 'nonce-${nonce}';`;
  return { nonce, meta: `<meta http-equiv="Content-Security-Policy" content="${policy}"><style nonce="${nonce}">${theme}</style>` };
}
