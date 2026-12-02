import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { renameSync, writeFileSync } from 'node:fs';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { hasServableAccount, legacyPorts, listenersHealthy, recordedServerPid, runningPid, syncPools } from '../src/runtime.js';
import type { AccountPool } from '../src/account-pool.js';
import { defaultConfig, paths, saveConfig } from '../src/storage.js';
import type { StoredAccount, TeamAIConfig } from '../src/types.js';

const config = (proxy: Partial<TeamAIConfig['proxy']>): TeamAIConfig => ({ ...defaultConfig(), proxy: { ...defaultConfig().proxy, ...proxy } });
const defaults = defaultConfig().proxy;

test('health requires both control and provider listeners to be open', () => {
  assert.equal(listenersHealthy([{ listening: true }, { listening: true }]), true);
  assert.equal(listenersHealthy([{ listening: true }, { listening: false }]), false);
  assert.equal(listenersHealthy([{ listening: true }]), false, 'control-only is degraded');
});

test('a moved port still answers on the built-in default', () => {
  // The case this exists for: a session started before the config was edited
  // holds the old port in its environment and cannot be told about the new one.
  const moved = config({ claudePort: defaults.claudePort + 10, codexPort: defaults.codexPort + 10 });
  assert.deepEqual(legacyPorts(moved, 'claude'), [defaults.claudePort]);
  assert.deepEqual(legacyPorts(moved, 'codex'), [defaults.codexPort]);
});

test('an unmoved port lists nothing to alias', () => {
  assert.deepEqual(legacyPorts(config({}), 'claude'), []);
  assert.deepEqual(legacyPorts(config({}), 'codex'), []);
});

test('explicitly declared legacy ports are kept alongside the default', () => {
  const moved = config({ claudePort: 4000, legacyPorts: { claude: [3900, 3901] } });
  assert.deepEqual(legacyPorts(moved, 'claude'), [3900, 3901, defaults.claudePort]);
});

test('the live port is never aliased to itself, however it is listed', () => {
  const moved = config({ claudePort: 3900, legacyPorts: { claude: [3900, 3901] } });
  assert.equal(legacyPorts(moved, 'claude').includes(3900), false);
  // A config left on the default must not try to bind its own port twice.
  const same = config({ legacyPorts: { claude: [defaults.claudePort] } });
  assert.deepEqual(legacyPorts(same, 'claude'), []);
});

test('duplicate and invalid entries are dropped', () => {
  const moved = config({ claudePort: 4000, legacyPorts: { claude: [3900, 3900, 0, -1, 1.5] } });
  assert.deepEqual(legacyPorts(moved, 'claude'), [3900, defaults.claudePort]);
});

test('a live PID is unhealthy when the authenticated control port is not answering', async () => {
  const oldHome = process.env.TEAMAI_HOME;
  const home = await mkdtemp(join(tmpdir(), 'teamai-runtime-health-'));
  process.env.TEAMAI_HOME = home;
  const config = defaultConfig();
  config.proxy.controlPort = 0;
  const control = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${config.proxy.clientToken}`) { res.writeHead(401).end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ status: 'ok', pid: process.pid }));
  });
  try {
    await new Promise<void>((resolve) => control.listen(0, '127.0.0.1', resolve));
    const address = control.address(); assert(address && typeof address !== 'string'); config.proxy.controlPort = address.port;
    await saveConfig(config);
    await writeFile(paths().server, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { mode: 0o600 });
    assert.equal(await recordedServerPid(), process.pid);
    assert.equal(await runningPid(), process.pid);
    await new Promise<void>((resolve) => control.close(() => resolve()));
    assert.equal(await recordedServerPid(), process.pid, 'the process is still alive');
    assert.equal(await runningPid(), null, 'health requires the control endpoint, not only kill(pid, 0)');
  } finally {
    if (control.listening) await new Promise<void>((resolve) => control.close(() => resolve()));
    if (oldHome === undefined) delete process.env.TEAMAI_HOME; else process.env.TEAMAI_HOME = oldHome;
  }
});

test('pool updates run one at a time, each reading config.json in its own turn', async () => {
  const oldHome = process.env.TEAMAI_HOME;
  try {
    process.env.TEAMAI_HOME = await mkdtemp(join(tmpdir(), 'teamai-sync-'));
    const account = (enabled: boolean): StoredAccount => ({ id: 'acct', provider: 'codex', label: 'a@example.com', enabled, priority: null, credentialId: 'codex:acct', createdAt: '' });
    await saveConfig({ ...defaultConfig(), accounts: [account(true)] });
    const applied: boolean[] = [];
    const pool = {
      provider: { id: 'codex' }, accounts: [],
      sync(stored: StoredAccount[]) {
        applied.push(stored[0]!.enabled);
        // While the first update applies its read, a block lands in config.json (written the way saveConfig writes).
        if (applied.length === 1) { const next = `${paths().config}.next`; writeFileSync(next, JSON.stringify({ ...defaultConfig(), accounts: [account(false)] })); renameSync(next, paths().config); }
        return { added: 0, removed: 0 };
      },
    } as unknown as AccountPool;
    await Promise.all([syncPools([pool]), syncPools([pool])]);
    assert.deepEqual(applied, [true, false], 'the second update read the file after the first one applied, so the block holds');
  } finally {
    if (oldHome === undefined) delete process.env.TEAMAI_HOME; else process.env.TEAMAI_HOME = oldHome;
  }
});

// The test runServer applies through AccountPool: an account counts once its
// credential is stored, whether or not it is enabled.
test('hasServableAccount: only an account with its credential gives the relay something to serve', () => {
  const stored = (id: string, enabled = true): StoredAccount => ({ id, provider: 'claude', label: `${id}@example.com`, enabled, priority: null, credentialId: `cred-${id}`, createdAt: '2026-01-01T00:00:00Z' });
  const credential = { accessToken: 'a', refreshToken: 'r', expiresAt: 0, accountId: 'acct' };
  assert.equal(hasServableAccount([], {}), false);
  assert.equal(hasServableAccount([stored('one')], {}), false);
  assert.equal(hasServableAccount([stored('one')], { 'cred-other': credential }), false);
  assert.equal(hasServableAccount([stored('one')], { 'cred-one': credential }), true);
  assert.equal(hasServableAccount([stored('off', false)], { 'cred-off': credential }), true);
  // The file is parsed without a schema: a file holding null or a string has no login.
  assert.equal(hasServableAccount([stored('one')], null), false);
  assert.equal(hasServableAccount([stored('one')], JSON.parse('"cred-one"')), false);
});

test('hasServableAccount: a PC holding only server-managed company accounts has something to serve', () => {
  // TeamAI Cloud hands them out: in config.json and credentials.json like any other, with an access token and no refresh token.
  const company: StoredAccount = { id: 'ws-co:user-1', provider: 'codex', label: 'company codex account', enabled: true, priority: null, credentialId: 'codex:ws-co:user-1', createdAt: '2026-12-02T00:00:00Z', managed: { version: 1, serverId: '6f1c0a52-3c1e-4f43-9a51-2d7d0c1b9e01', cloudId: '0b6a3c1e-2d4f-8a51-9c7d-1e2f3a4b5c6d' } };
  assert.equal(hasServableAccount([company], { 'codex:ws-co:user-1': { accessToken: 'a', refreshToken: null, expiresAt: Date.now() + 60_000, accountId: 'ws-co', userId: 'user-1' } }), true);
  assert.equal(hasServableAccount([company], {}), false, 'not yet received: nothing to serve until the server hands it out');
});
