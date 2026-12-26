// Git invokes this file as the sequence editor, then invokes its copy from
// rebase-merge so that a later --continue can still apply the saved messages.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';

// This file is copied next to the rebase todo list, so it cannot import helpers.
function gitPath() {
  const windows = process.platform === 'win32';
  const found = (process.env.PATH ?? process.env.Path ?? (windows ? '' : '/usr/bin:/bin')).split(delimiter)
    .filter(entry => isAbsolute(entry) && (!windows || /^(?:[a-z]:[\\/]|\\\\)/i.test(entry)))
    .map(entry => join(entry, windows ? 'git.exe' : 'git')).find(path => existsSync(path));
  if (!found) throw new Error('git not found on PATH');
  return found;
}

function run(action: string, value: string, todo: string) {
  if (action === 'preserve') {
    // Keep Git's label/reset/merge instructions and only replace the picks.
    const plan = readFileSync(value, 'utf8').trim().split('\n').map(line => line.split(' '));
    const result = readFileSync(todo, 'utf8').replace(/^pick ([a-f0-9]+)\b/gm, (_, short) => {
      const index = plan.findIndex(([, hash]) => hash.startsWith(short));
      if (index < 0) throw new Error('Unexpected rebase commit');
      return plan.splice(index, 1)[0].join(' ');
    });
    if (plan.length) throw new Error('Incomplete merge plan');
    writeFileSync(todo, result);
    return;
  }
  if (action === 'install') {
    const source = dirname(value), destination = dirname(todo);
    for (const name of readdirSync(source)) {
      if (name.startsWith('git-graph-message-')) copyFileSync(join(source, name), join(destination, name));
    }
    copyFileSync(__filename, join(destination, 'git-graph-editor.cjs'));
    copyFileSync(value, todo);
    return;
  }
  if (!/^(?:\d+|squash)$/.test(value)) throw new Error('Invalid rebase step');
  const marker = join(__dirname, 'git-graph-head-' + value);
  const head = () => execFileSync(gitPath(), ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (action === 'mark') {
    writeFileSync(marker, head(), { mode: 0o600 });
  } else if (action === 'amend' && (value === 'squash' || readFileSync(marker, 'utf8') !== head())) {
    execFileSync(gitPath(), ['commit', '--amend', '--allow-empty', '--cleanup=verbatim', '-F',
      join(__dirname, 'git-graph-message-' + value)], { stdio: 'inherit' });
  }
}

if (require.main === module) run(process.argv[2], process.argv[3], process.argv[4]);
