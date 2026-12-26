import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function gpgFixture(t: import('node:test').TestContext, ...names: string[]) {
  for (const command of ['gpg', 'gpgconf', 'gpg-connect-agent']) {
    const probe = spawnSync(command, ['--version']);
    if ((probe.error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      t.skip(command + ' is not installed');
      return;
    }
    if (probe.error) throw probe.error;
  }
  // Leave room for Unix socket names even with a long per-user TMPDIR.
  const dir = await mkdtemp(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'igg-test-'));
  const previous = { HOME: process.env.HOME, GNUPGHOME: process.env.GNUPGHOME,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL, GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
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
  process.env.HOME = dir;
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = join(dir, 'gitconfig');
  process.env.GNUPGHOME = join(dir, names[0]);
  const agent = spawnSync('gpg-connect-agent', ['GETINFO pid', '/bye'], {
    env: { ...process.env, LC_ALL: 'C' }, encoding: 'utf8', timeout: 20000
  });
  if (agent.error) throw agent.error;
  if (agent.status !== 0) {
    if (!/IPC connect call failed|No agent running|Operation not permitted/.test(agent.stderr)) throw new Error(agent.stderr);
    t.skip('Cannot connect to gpg-agent in the temporary keyring');
    return;
  }
  return dir;
}
