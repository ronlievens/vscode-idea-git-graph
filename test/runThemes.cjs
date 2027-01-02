delete process.env.ELECTRON_RUN_AS_NODE;
const executable = process.env.VSCODE_BIN || (process.platform === 'darwin' ? '/Applications/Visual Studio Code.app/Contents/MacOS/Code' : 'code');
for (const name of Object.keys(process.env)) if (name.startsWith('VSCODE_')) delete process.env[name];
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync, readFileSync } = require('node:fs');
const { join } = require('node:path');
const root = mkdtempSync(join(require('node:os').tmpdir(), 'graph-themes-'));
try {
  const git = (...args) => execFileSync('git', args, {cwd:root});
  git('init','-qb','main');
  require('node:fs').writeFileSync(join(root, 'sample.txt'),'Theme fixture');
  git('add','sample.txt');
  git('-c','user.name=Test','-c','user.email=test@example.org','commit','--no-gpg-sign','--allow-empty','-qm','Theme fixture');
  execFileSync(executable, [
    '--new-window','--disable-telemetry','--disable-updates','--disable-workspace-trust','--disable-extensions',
    '--skip-welcome','--skip-release-notes','--user-data-dir',join(root,'.git','profile'),
    '--extensions-dir',join(root,'.git','extensions'),
    '--extensionDevelopmentPath=' + process.cwd(), '--extensionTestsPath=' + join(__dirname, 'themeHost.js'), root
  ], {stdio:'inherit',timeout:120000, env:{...process.env, GRAPH_TEST_ROOT:root}});
  const result = JSON.parse(readFileSync(join(root,'.git','themes.json'),'utf8'));
  if (result.length !== 8) throw Error('Incomplete theme run');
  console.log(JSON.stringify(result));
} catch (error) {
  const fs = require('node:fs');

  for (const name of ['probe.json','themes.json']) {
    const path = join(root,'.git',name);
    if (fs.existsSync(path)) console.error('themeHost output', readFileSync(path,'utf8'));
  }
  const failure = join(root,'.git','failure.txt');
  if (fs.existsSync(failure)) console.error('themeHost error', readFileSync(failure,'utf8'));
  else {
    const logs = join(root,'.git','profile','logs');
    for (const file of fs.readdirSync(logs, {recursive:true}).filter(name => name.endsWith('exthost.log') || name.endsWith('renderer.log')))
      for (const line of readFileSync(join(logs,file),'utf8').split('\n').filter(line => /themeHost|test runner|extension tests|idea-git-graph/i.test(line)).slice(-6))
        console.error('themeHost', line);
  }
  throw error;
} finally { rmSync(root, {recursive:true,force:true}); }
