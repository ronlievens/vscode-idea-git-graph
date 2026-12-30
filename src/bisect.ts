import { gitText } from './gitProcess';
import type { GitService } from './gitService';
import { t } from './l10n';

export type BisectAction = 'start' | 'good' | 'bad' | 'skip' | 'run' | 'reset';

export function parseBisectOutput(output: string) {
  const match = /^([a-f0-9]{40}|[a-f0-9]{64}) is the first (?:bad|'bad'|"bad") commit\s*$/im.exec(output);
  const steps = /(?:roughly (\d+) steps?\)|^bisect_steps=(\d+)\s*$)/m.exec(output);
  return { culprit: match?.[1], steps: steps ? Number(steps[1] ?? steps[2]) : undefined };
}

export async function bisectLabel(git: GitService, marks: Map<string, string>, signal?: AbortSignal) {
  if ([...marks.values()].includes('bad') && [...marks.values()].includes('good')) {
    const { steps } = parseBisectOutput(await git.bisectProgress(signal).catch(() => ''));
    if (steps !== undefined) return steps === 1 ? t('Bisect in progress (~1 step)') : t('Bisect in progress (~{0} steps)', steps);
  }
  return t('Bisect in progress');
}

export async function bisectGraph(git: GitService, marks: Map<string, string>, signal: AbortSignal) {
  const suspects = new Set<string>();
  const bad = [...marks].find(([, status]) => status === 'bad')?.[0];
  let tail = '';
  const [head, label, log] = await Promise.all([
    git.revision('HEAD', signal), bisectLabel(git, marks, signal),
    gitText(git.repository, ['bisect', 'log'], { signal }),
    bad && [...marks.values()].includes('good') && gitText(git.repository,
      ['rev-list', bad, '--not', '--glob=refs/bisect/good-*'], { signal, allowUnbounded: true, consume(chunk) {
        const lines = (tail + chunk).split('\n');
        tail = lines.pop()!;
        for (const hash of lines) suspects.add(hash);
        return false;
      } })
  ]);
  const tested = Array.from(log.matchAll(/^git bisect (good|bad|skip) ([a-f0-9]+)/gm), ([, status, hash]) => ({ status, hash }));
  return { suspects, banner: { head, label, tested } };
}

/** One executable and literal arguments. Quotes group spaces without invoking a shell. */
export function bisectCommand(value: string): string[] {
  const invalid = () => new Error(t('Enter a program and arguments. Put shell expressions in a test script.'));
  if (/[\0\r\n;&|<>`$]/.test(value)) throw invalid();
  const args: string[] = [];
  let quote = '', word = '', started = false;
  for (const char of value) {
    if (quote) {
      if (char === quote) quote = '';
      else word += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) args.push(word);
      started = false;
      word = '';
    } else {
      word += char;
      started = true;
    }
  }
  if (started) args.push(word);
  if (quote || !args[0] || args[0].startsWith('-') || !/^[\w./:+\\-]+$/.test(args[0])) throw invalid();
  const program = args[0].split(/[\\/]/).pop()!;
  if (/^(?:(?:ba|da|z|k|c|fi)?sh|cmd|powershell|pwsh)(?:\.exe)?$/i.test(program)
      && args.slice(1).some(arg => /^(-[a-z]*c|\/c|-command|-encodedcommand)$/i.test(arg))) throw invalid();
  return args;
}
