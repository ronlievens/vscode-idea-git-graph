const esbuild = require('esbuild');

const host = {
  entryPoints: ['src/extension.ts', 'src/rebaseEditor.ts', 'src/pageWorker.ts', 'src/mergeWorker.ts'],
  outdir: 'dist',
  platform: 'node',
  target: 'node18',
  bundle: true,
  external: ['vscode', './rebaseEditor', 'vscode-oniguruma'],
  // The UMD factory resolves relative imports at runtime from the bundle directory.
  alias: { 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' },
  logLevel: 'info'
};

module.exports = host;
if (require.main === module) {
  esbuild.build({ ...host, minify: true }).catch(() => { process.exitCode = 1; });
}
