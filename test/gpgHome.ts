import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function gpgFixture(t: import('node:test').TestContext, ...names: string[]) {
  // Leave room for Unix socket names even with a long per-user TMPDIR.
  const dir = await mkdtemp(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'igg-test-'));
  const previous = { GNUPGHOME: process.env.GNUPGHOME, GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL };
  t.after(async () => {
    try {
      for (const name of names) spawnSync('gpgconf', ['--homedir', join(dir, name), '--kill', 'all']);
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });
  for (const name of names) await mkdir(join(dir, name), { mode: 0o700 });
  process.env.GIT_CONFIG_GLOBAL = join(dir, 'gitconfig');
  process.env.GNUPGHOME = join(dir, names[0]);
  return dir;
}
