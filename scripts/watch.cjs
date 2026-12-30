const { spawn } = require('node:child_process');
const esbuild = require('esbuild');

async function watch() {
  const bundle = await esbuild.context({
    entryPoints: ['media/main.js'],
    bundle: true,
    outfile: 'out/webview/main.js',
    logLevel: 'info'
  });
  const host = await esbuild.context(require('./host.cjs'));
  await Promise.all([bundle.watch(), host.watch()]);
  const compiler = spawn(process.execPath, [require.resolve('typescript/bin/tsc'), '--watch', '-p', './'], { stdio: 'inherit' });
  compiler.on('exit', async code => {
    await Promise.all([bundle.dispose(), host.dispose()]);
    process.exitCode = code ?? 0;
  });
}

watch();
