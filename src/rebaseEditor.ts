// Git invokes this file as the sequence editor, then invokes its copy from
// rebase-merge so that a later --continue can still apply the saved messages.
import { execFileSync } from 'node:child_process';
import { copyFileSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

function run(action: string, value: string, todo: string) {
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
  const head = () => execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
  if (action === 'mark') {
    writeFileSync(marker, head(), { mode: 0o600 });
  } else if (action === 'amend' && (value === 'squash' || readFileSync(marker, 'utf8') !== head())) {
    execFileSync('git', ['commit', '--amend', '--allow-empty', '--cleanup=verbatim', '-F',
      join(__dirname, 'git-graph-message-' + value)], { stdio: 'inherit' });
  }
}

if (require.main === module) run(process.argv[2], process.argv[3], process.argv[4]);
