import { existsSync } from 'node:fs';
import { win32 } from 'node:path';

/**
 * Windows looks in the child's working directory (the repository) before PATH,
 * so a bare name could start a git.exe that ships with the project.
 */
export function resolveExecutable(name: string, env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform, exists = existsSync): string {
  if (/[\\/]/.test(name)) throw new Error('Expected executable name');
  if (platform !== 'win32') {
    // A bare command can resolve relative PATH entries against the child cwd.
    for (const dir of (env.PATH ?? '/usr/bin:/bin').split(':')) {
      if (!dir.startsWith('/')) continue;
      const candidate = dir + '/' + name;
      if (exists(candidate)) return candidate;
    }
    throw Object.assign(new Error('spawn ' + name + ' ENOENT'), { code: 'ENOENT' });
  }
  const file = /\.(exe|com)$/i.test(name) ? name : name + '.exe';
  for (const entry of (env.PATH ?? env.Path ?? '').split(win32.delimiter)) {
    const directory = entry.replace(/^"|"$/g, '');
    // Relative and drive-relative entries would point back into the repository.
    if (!/^(?:[a-z]:[\\/]|\\\\)/i.test(directory)) continue;
    const candidate = win32.join(directory, file);
    if (exists(candidate)) return candidate;
  }
  throw Object.assign(new Error('spawn ' + name + ' ENOENT'), { code: 'ENOENT' });
}
