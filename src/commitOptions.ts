import type { Memento } from 'vscode';
export interface CommitOptions {
  author: string;
  amend: boolean;
  signoff: boolean;
  sign: boolean;
  format: boolean;
  organize: boolean;
  todo: boolean;
  after: 'none' | 'upstream' | 'remote';
}

export const defaults: CommitOptions = {
  author: '', amend: false, signoff: false, sign: false,
  format: false, organize: false, todo: false, after: 'none'
};

function validOption(key: string, value: unknown): key is keyof CommitOptions {
  if (!Object.prototype.hasOwnProperty.call(defaults, key) ||
      typeof value !== typeof defaults[key as keyof CommitOptions]) return false;
  if (key === 'author') return !/[\0\r\n]/.test(String(value));
  return key !== 'after' || ['none', 'upstream', 'remote'].includes(String(value));
}

// Keep unsent messages out of persistent storage.
export class CommitDraft {
  message = '';
  options: CommitOptions;
  private readonly key: string;

  constructor(private readonly storage: Memento, root: string) {
    this.key = 'ideaGitGraph.commitOptions:' + root;
    this.options = { ...defaults };
    for (const [key, value] of Object.entries(storage.get(this.key) ?? {})) {
      if (validOption(key, value)) this.options = { ...this.options, [key]: value };
    }
  }

  async change(key: string, value: unknown, headMessage: () => Promise<string>) {
    if (!validOption(key, value)) return;
    this.options = { ...this.options, [key]: value };
    await this.storage.update(this.key, this.options);
    if (key === 'amend' && value && !this.message.trim()) {
      const previous = await headMessage();
      if (this.options.amend && !this.message.trim()) this.message = previous;
    }
  }

  async committed() {
    this.message = '';
    this.options = { ...this.options, amend: false };
    await this.storage.update(this.key, this.options);
  }
}

export function commitArguments(options: CommitOptions): string[] {
  const args = ['commit'];
  if (options.amend) args.push('--amend');
  if (!validOption('author', options.author)) throw new Error('Invalid author.');
  const author = options.author.trim();
  if (author) args.push('--author=' + author);
  if (options.signoff) args.push('--signoff');
  if (options.sign) args.push('-S');
  return [...args, '-F', '-'];
}

export function addedTodos(diff: string): string[] {
  const hits: string[] = [];
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) inHunk = false;
    else if (line.startsWith('@@ ')) inHunk = true;
    else if (inHunk && line.startsWith('+') && /\b(?:TODO|FIXME)\b/i.test(line)) hits.push(line.slice(1).trim());
  }
  return hits;
}
