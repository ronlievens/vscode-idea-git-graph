let vs;
const assert = require('node:assert/strict');
const { setTimeout: delay } = require('node:timers/promises');
const { join } = require('node:path');
async function checkThemes() {
  const rootUri = vs.workspace.workspaceFolders[0].uri;
  const api = (await vs.extensions.getExtension('vscode.git').activate()).getAPI(1);
  for (let i=0; i<100 && !api.getRepository(rootUri); i++) await delay(100);
  assert.ok(api.getRepository(rootUri));
  const graph = await vs.extensions.getExtension('ronlievens.idea-git-graph').activate();
  await vs.commands.executeCommand('ideaGitGraph.open', {rootUri});
  const webview = graph.graphWebview();
  assert.ok(webview);
  const results = [];
  let sample;
  const listener = webview.onDidReceiveMessage(message => {
    if (message.type === 'themeSample') {
      sample = message;
      require('node:fs').writeFileSync(join(rootUri.fsPath,'.git','probe.json'), JSON.stringify({sample,results}));
    }
  });
  try {
    for (const renderer of ['svg','canvas']) {
      if (renderer === 'canvas') {
        // Exercise the same wide-lane layout used by the scalability fixture.
        const commits = Array.from({length:128}, (_,i) => ({
          hash:String(i+1).padStart(40,'0'), subject:'Wide graph ' + i,
          parents:i < 64 ? [String(i+65).padStart(40,'0')] : []
        }));
        await webview.postMessage({type:'graphConfig', collapseLongEdges:false});
        await webview.postMessage({type:'state', state:{commits}});
      }
      for (const [theme, css] of [['Light Modern','vscode-light'],['Dark Modern','vscode-dark'],
      ['Default High Contrast','vscode-high-contrast'],['Default High Contrast Light','vscode-high-contrast-light']]) {
        await vs.workspace.getConfiguration('workbench').update('colorTheme',theme,vs.ConfigurationTarget.Global);
        sample = undefined;
        for (let i=0; i<40; i++) {
          await webview.postMessage({type:'themeProbe'});
          await delay(100);
          if (sample?.theme.split(' ').includes(css) && sample.visible && sample.renderer === renderer) break;
        }
        assert.ok(sample?.theme.split(' ').includes(css) && sample.visible && sample.renderer === renderer, JSON.stringify({theme,sample}));
        assert.ok(sample.background && sample.foreground && sample.foreground !== sample.background);
        results.push({theme,rows:sample.rows,renderer:sample.renderer});
      }
    }
    await require('node:fs/promises').writeFile(join(rootUri.fsPath,'.git','themes.json'), JSON.stringify(results));
  } finally { listener.dispose(); }
};

exports.run = async () => {
  try { vs = require('vscode'); await checkThemes(); }
  catch (error) {
    await require('node:fs/promises').writeFile(join(process.env.GRAPH_TEST_ROOT, '.git','failure.txt'), error.stack);
    throw error;
  }
};
