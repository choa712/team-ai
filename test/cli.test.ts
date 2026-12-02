import assert from 'node:assert/strict';
import { access, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

test('import --dry-run validates a codex-multi-auth file without writing TeamAI state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'teamai-cli-dry-run-')); const source = join(root, 'accounts.json'); const home = join(root, 'teamai');
  await writeFile(source, JSON.stringify({ accounts: [{
    email: 'one@example.com', accessToken: 'access-one', refreshToken: 'refresh-one', expiresAt: 123,
    accountId: 'workspace-one', currentWorkspaceIndex: 0, workspaces: [{ id: 'workspace-one', enabled: true }],
  }] }));
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', 'tsx', cli, 'import', 'codex', '--from', source, '--dry-run'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', env: { ...process.env, TEAMAI_HOME: home },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Would import 1 codex account/);
  await assert.rejects(access(join(home, 'config.json')));
});

test('autostart takes on, off or status; anything else is the usage line, and nothing runs', async () => {
  const home = await mkdtemp(join(tmpdir(), 'teamai-cli-autostart-'));
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', 'tsx', cli, 'autostart', 'enable'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', env: { ...process.env, TEAMAI_HOME: home } });
  assert.equal(result.status, 1);
  assert.equal(result.stderr.trim(), 'teamai: Usage: teamai autostart on [--no-start] | off | status');
  // supervise's --teamai-home needs a folder; without one nothing is started.
  const bare = spawnSync(process.execPath, ['--import', 'tsx', cli, 'supervise', '--keep-relay', '--teamai-home'], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', env: { ...process.env, TEAMAI_HOME: home } });
  assert.equal(bare.status, 1);
  assert.equal(bare.stderr.trim(), 'teamai: Usage: teamai supervise [--keep-relay] [--teamai-home DIR]');
  await assert.rejects(access(join(home, 'supervisor.json')));
});

// With no account the relay would exit at once ("No accounts configured"), so
// start must not wait for it: it goes straight to the dashboard, which is where
// the first account is added. Without a terminal that stops at the TTY check,
// and no server was started (no server-start.log, no server.json).
test('start with no account opens the dashboard without starting the relay', async () => {
  const home = await mkdtemp(join(tmpdir(), 'teamai-cli-start-empty-'));
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', 'tsx', cli, 'start'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', env: { ...process.env, TEAMAI_HOME: home }, timeout: 20_000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /TUI requires a terminal/);
  assert.doesNotMatch(result.stderr, /No accounts configured|did not start|did not bring the server up/);
  await assert.rejects(access(join(home, 'server-start.log')));
  await assert.rejects(access(join(home, 'server.json')));
});

// An unreadable login file is not "no account": start tries the relay as
// before, and the relay's own error is what the user sees.
test('start with an unreadable login file still starts the relay and reports its error', async () => {
  const home = await mkdtemp(join(tmpdir(), 'teamai-cli-start-badlogin-'));
  await writeFile(join(home, 'config.json'), JSON.stringify({ accounts: [{ id: 'one', provider: 'claude', label: 'one@example.com', enabled: true, priority: null, credentialId: 'cred-one', createdAt: '2026-01-01T00:00:00Z' }] }));
  await writeFile(join(home, 'credentials.json'), '{not json');
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', 'tsx', cli, 'start'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8', env: { ...process.env, TEAMAI_HOME: home }, timeout: 30_000,
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /TeamAI server did not start/);
  await access(join(home, 'server-start.log'));
});
