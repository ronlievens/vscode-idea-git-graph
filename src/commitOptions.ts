import { isHash } from './validation';
import { t } from './l10n';
import type { Memento } from 'vscode';
export interface CommitOptions {
  author: string;
  amend: boolean;
  signoff: boolean;
  format: boolean;
  organize: boolean;
  todo: boolean;
  after: 'none' | 'upstream' | 'remote';
}

export const defaults: CommitOptions = {
  author: '', amend: false, signoff: false,
  format: false, organize: false, todo: true, after: 'none'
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

export function commitArguments(options: CommitOptions, fixup?: string): string[] {
  const args = ['commit'];
  if (fixup !== undefined) {
    if (!isHash(fixup)) throw new Error(t('Invalid fixup target.'));
    args.push('--fixup=' + fixup);
  } else if (options.amend) args.push('--amend');
  if (!validOption('author', options.author)) throw new Error('Invalid author.');
  const author = options.author.trim();
  if (author) args.push('--author=' + author);
  if (options.signoff) args.push('--signoff');
  return fixup ? args : [...args, '-F', '-'];
}

export function todoScanner(hit: (file: string, hunk: string, line: string) => void) {
  let file = '', hunk = '', pending = '';
  return (chunk: string) => {
    const lines = (pending + chunk).split('\n');
    pending = lines.pop()!;
    for (const line of lines) {
      if (line.startsWith('diff --git ')) { file = line.slice(0, 512); hunk = ''; }
      else if (line.startsWith('@@ ')) hunk = line.slice(0, 180);
      else if (hunk && line.startsWith('+') && /\b(?:TODO|FIXME)\b/i.test(line)) hit(file, hunk, line);
    }
    return false;
  };
}

export type SigningSetting = 'missing' | 'invalid' | 'configured';

export function signingStatus(format: string, key: SigningSetting, signers: SigningSetting) {
  const issues: string[] = [];
  if (format === 'openpgp' && key === 'missing')
    issues.push(t('Git will use the default OpenPGP key. List fingerprints with gpg --list-secret-keys --keyid-format long, then run git config --local user.signingkey FINGERPRINT.'));
  if (format === 'openpgp' && key === 'invalid')
    issues.push(t('Check user.signingkey and list local signing keys with gpg --list-secret-keys.'));
  if (format === 'ssh') {
    if (key !== 'configured') issues.push(key === 'missing'
      ? t('Check agent keys with ssh-add -L. Run git config --local user.signingkey PATH_TO_PUBLIC_KEY.')
      : t('Check user.signingkey. Supply a readable SSH key file or a valid public key.'));
    if (signers !== 'configured') issues.push(signers === 'missing'
      ? t('Run git config --local gpg.ssh.allowedSignersFile PATH_TO_VERIFIED_SIGNERS. Each entry must pair a trusted principal with its public key.')
      : t('Check gpg.ssh.allowedSignersFile. Supply a readable list of principals and public keys.'));
  }
  return { format, issues, label: format === 'ssh' ? t('SSH signing') : format === 'openpgp' ? t('OpenPGP signing') : format };
}
