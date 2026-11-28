import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { AccountPool } from '../src/account-pool.js';
import { createProxy } from '../src/proxy.js';
import { syncPools } from '../src/runtime.js';
import { canonicalWindowName, rejectedWindow, serveSignals, SignalLog, windowNameFor } from '../src/signals.js';
import { defaultConfig, saveConfig, saveCredentials, upsertAccount } from '../src/storage.js';
import { buildUsageReport } from '../src/usage.js';
import type { OAuthCredential, PersistedState, Provider, StoredAccount, TeamAIConfig } from '../src/types.js';

const account = (id: string): { id: string; credentialId: string } => ({ id, credentialId: `cred-${id}` });

test('one refusal gives one event until a refresh goes through again', () => {
  const log = new SignalLog(undefined);
  log.refused('claude', account('a'), 400); log.refused('claude', account('a'), 400);
  log.refused('claude', account('a'), 403); log.refused('claude', account('b'), undefined);
  log.recovered('claude', account('a')); log.recovered('claude', account('a')); log.recovered('claude', account('b'));
  assert.deepEqual(log.after(0).events.map((e) => [e.kind, e.account, e.detail]), [['refresh.refused', 'a', { status: 400 }], ['refresh.recovered', 'a', undefined]]);
});

test('a quota event per window period; a subscription event per change; marks survive a restart', () => {
  const changes: number[] = []; const log = new SignalLog(undefined, () => changes.push(1));
  const reset = Date.now() + 3_600_000;
  log.quota('claude', account('a'), '5h', reset); log.quota('claude', account('a'), '5h', reset + 20_000);
  log.quota('claude', account('a'), '7d_oi', reset); log.quota('claude', account('a'), '5h', reset + 5 * 3_600_000);
  log.subscription('claude', account('a'), 'active'); log.subscription('claude', account('a'), 'Active'); log.subscription('claude', account('a'), 'past_due');
  log.subscription('claude', account('a'), null); log.subscription('claude', account('a'), '!!!');
  assert.deepEqual(log.after(0).events.map((e) => [e.kind, e.detail]), [
    ['quota.rejected', { window: '5h', status: 429 }], ['quota.rejected', { window: '7d_oi', status: 429 }], ['quota.rejected', { window: '5h', status: 429 }],
    ['subscription.changed', { code: 'active' }], ['subscription.changed', { code: 'past_due' }],
  ]);
  assert.equal(changes.length, 5, 'each event schedules a save');
  const restarted = new SignalLog(log.export());
  restarted.subscription('claude', account('a'), 'past_due'); restarted.refused('codex', account('c'), 401);
  const { next, events } = restarted.after(5);
  assert.equal(next, 6); assert.deepEqual(events.map((e) => [e.id, e.kind]), [[6, 'refresh.refused']], 'numbers go on from the saved log; no repeat of a known state');
});

test('the log is bounded and its cursor says when it restarted', () => {
  const log = new SignalLog(undefined, () => {}, 3);
  for (let i = 0; i < 5; i++) log.forbidden('codex', account(`a${i}`));
  const read = log.after(0);
  assert.deepEqual(read.events.map((e) => e.id), [3, 4, 5]); assert.equal(read.next, 5);
  assert.equal(new SignalLog(undefined).after(9).next, 0, 'a fresh log reads below any old cursor');
});

test('window names are the cloud\'s: largest unit, model code kept, Codex named by span', () => {
  assert.equal(windowNameFor(300), '5h'); assert.equal(windowNameFor(10_080), '7d'); assert.equal(windowNameFor(1_440), '1d'); assert.equal(windowNameFor(90), '90m');
  assert.equal(windowNameFor(0), null); assert.equal(windowNameFor(null), null);
  assert.equal(canonicalWindowName('7d_oi'), true); assert.equal(canonicalWindowName('24h'), false); assert.equal(canonicalWindowName('primary'), false);
  const claude = new Headers({ 'anthropic-ratelimit-unified-5h-status': 'allowed', 'anthropic-ratelimit-unified-7d-status': 'rejected', 'anthropic-ratelimit-unified-7d_oi-status': 'rejected' });
  assert.deepEqual(rejectedWindow('claude', claude, false), { name: '7d', key: '7d' });
  assert.deepEqual(rejectedWindow('claude', claude, true), { name: '7d_oi', key: '7d_oi' });
  assert.equal(rejectedWindow('claude', new Headers({ 'anthropic-ratelimit-unified-status': 'rejected' }), false), null, 'no window named: no event');
  const codex = new Headers({ 'x-codex-primary-used-percent': '40', 'x-codex-primary-window-minutes': '300', 'x-codex-secondary-used-percent': '100', 'x-codex-secondary-window-minutes': '10080' });
  assert.deepEqual(rejectedWindow('codex', codex, false), { name: '7d', key: 'secondary' });
  assert.equal(rejectedWindow('grok', codex, false), null);
});

test('GET /events answers after the cursor, oldest first, times in ISO', async () => {
  const log = new SignalLog(undefined); log.forbidden('codex', account('a')); log.refused('claude', account('b'), 401);
  const server = createServer((req, res) => serveSignals(new URL(req.url ?? '/', 'http://localhost'), res, log));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)); const address = server.address(); assert(address && typeof address !== 'string');
  try {
    const answer = await (await fetch(`http://127.0.0.1:${address.port}/events?after=1`)).json() as { next: number; events: Array<{ id: number; at: string; kind: string }> };
    assert.equal(answer.next, 2); assert.deepEqual(answer.events.map((e) => [e.id, e.kind]), [[2, 'refresh.refused']]);
    assert.match(answer.events[0]!.at, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/events?after=-1`)).status, 400);
  } finally { server.close(); }
});

const stored = (id: string, provider: 'claude' | 'codex' = 'claude'): StoredAccount => ({ id, provider, label: `${id}@example.com`, enabled: true, priority: null, credentialId: id, createdAt: '' });
const credential = (id: string, expiresAt: number | null = null): OAuthCredential => ({ accessToken: `t-${id}`, refreshToken: `r-${id}`, expiresAt, accountId: id });

test('the pool records a refused refresh once, its recovery, a block once, and subscription changes', async () => {
  let refuse = true;
  const provider: Provider = {
    id: 'claude', label: 'Claude', upstreamBase: 'http://127.0.0.1:9', normalizePath: (p) => p, buildHeaders: (h) => h, rewriteBody: (b) => b, readQuota: () => null,
    classifyFailure: () => ({ kind: 'fatal', retryAfterMs: 0 }),
    refresh: async (c) => { if (refuse) throw Object.assign(new Error('OAuth refresh failed (400)'), { status: 400 }); return { ...c, accessToken: 'new', expiresAt: Date.now() + 3_600_000 }; },
    fetchProfile: async () => ({ status: 'past_due', createdAt: null, rateLimitTier: null, orgType: null, hasClaudeMax: null, hasClaudePro: null, fetchedAt: Date.now() }),
  };
  const state: PersistedState = { version: 1, accounts: {} };
  const pool = new AccountPool(provider, [stored('a')], { a: credential('a', Date.now() - 1_000) }, state);
  const log = new SignalLog(undefined); pool.signals = log;
  await pool.refreshLapsed(); await pool.refreshLapsed();
  refuse = false; await pool.refreshLapsed();
  pool.markBlocked(pool.accounts[0]!); pool.markBlocked(pool.accounts[0]!);
  await pool.refreshProfiles(); await pool.refreshProfiles();
  assert.deepEqual(log.after(0).events.map((e) => [e.kind, e.provider, e.account, e.detail]), [
    ['refresh.refused', 'claude', 'a', { status: 400 }], ['refresh.recovered', 'claude', 'a', undefined],
    ['request.forbidden', 'claude', 'a', { status: 403 }], ['subscription.changed', 'claude', 'a', { code: 'past_due' }],
  ]);
  assert.deepEqual(pool.tokenTimes().map((t) => t.credentialId), ['a']);
});

test('the proxy records a quota 429 by its window and a 403 that benched an account, not a request 401 or a 5xx', async () => {
  const upstream = createServer(async (req, res) => {
    req.resume(); await new Promise<void>((resolve) => req.once('end', resolve));
    const who = req.headers['x-account'];
    if (who === 'quota') { res.writeHead(429, { 'anthropic-ratelimit-unified-5h-status': 'rejected', 'anthropic-ratelimit-unified-5h-reset': String(Math.floor(Date.now() / 1000) + 3600) }).end('{}'); return; }
    if (who === 'forbidden') { res.writeHead(403).end('{}'); return; }
    if (who === 'broken') { res.writeHead(503).end('{}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve)); const up = upstream.address(); assert(up && typeof up !== 'string');
  const provider: Provider = {
    id: 'claude', label: 'Claude', upstreamBase: `http://127.0.0.1:${up.port}`, normalizePath: () => '/v1/messages', rewriteBody: (b) => b, readQuota: () => null, refresh: async (c) => c,
    buildHeaders: (incoming, account) => { const h = new Headers(incoming); h.set('x-account', account.id); return h; },
    classifyFailure: (status) => status === 429 ? { kind: 'quota', retryAfterMs: 60_000 } : status === 403 ? { kind: 'forbidden', retryAfterMs: 60_000 } : status >= 500 ? { kind: 'transient', retryAfterMs: 1 } : { kind: 'fatal', retryAfterMs: 0 },
  };
  const accounts = [{ ...stored('quota'), priority: 1 }, { ...stored('forbidden'), priority: 2 }, { ...stored('broken'), priority: 3 }, { ...stored('good'), priority: 4 }];
  const pool = new AccountPool(provider, accounts, Object.fromEntries(accounts.map((a) => [a.id, credential(a.id)])), { version: 1, accounts: {} });
  const log = new SignalLog(undefined); pool.signals = log;
  const proxy = createProxy(pool, 'local', () => {}); await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve)); const address = proxy.address(); assert(address && typeof address !== 'string');
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/v1/messages`, { method: 'POST', headers: { authorization: 'Bearer local', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(response.status, 200); await response.text();
    assert.deepEqual(log.after(0).events.map((e) => [e.kind, e.account, e.detail]), [['quota.rejected', 'quota', { window: '5h', status: 429 }], ['request.forbidden', 'forbidden', { status: 403 }]]);
  } finally { proxy.close(); upstream.close(); }
});

test('usage report: ownership, login time (config first, then the old fork\'s credential), token expiry only when live', () => {
  const config: TeamAIConfig = { ...defaultConfig(), accounts: [{ ...stored('a'), ownership: 'personal', loggedInAt: '2026-11-20T01:02:03.000Z' }, stored('b'), stored('c', 'codex')] };
  const state: PersistedState = { version: 1, accounts: {} };
  const live = buildUsageReport(config, state, { source: 'live', tokens: [{ credentialId: 'a', tokenExpiresAt: 1_800_000_000_000, legacyLoggedInAt: null }, { credentialId: 'b', tokenExpiresAt: null, legacyLoggedInAt: 1_790_000_000_000 }] });
  const [a, b] = live.providers.claude.accounts;
  assert.deepEqual([a!.ownership, a!.loggedInAt, a!.tokenExpiresAt], ['personal', '2026-11-20T01:02:03.000Z', new Date(1_800_000_000_000).toISOString()]);
  assert.deepEqual([b!.ownership, b!.loggedInAt, b!.tokenExpiresAt], ['company', new Date(1_790_000_000_000).toISOString(), null]);
  const fromState = buildUsageReport(config, state, { source: 'state' });
  assert.equal('tokenExpiresAt' in fromState.providers.claude.accounts[0]!, false);
});

test('login and import record the time; --private and teamai ownership set what the cloud is told', async () => {
  const home = await mkdtemp(join(tmpdir(), 'teamai-ownership-')); const previous = process.env.TEAMAI_HOME; process.env.TEAMAI_HOME = home;
  try {
    const first = await upsertAccount('codex', 'one@example.com', { accessToken: 'a', refreshToken: null, expiresAt: null, accountId: 'ws', userId: 'u1' }, { personal: true });
    assert.equal(first.ownership, 'personal'); assert.ok(Number.isFinite(Date.parse(first.loggedInAt ?? '')));
    const again = await upsertAccount('codex', 'one@example.com', { accessToken: 'b', refreshToken: null, expiresAt: null, accountId: 'ws', userId: 'u1' });
    assert.equal(again.ownership, 'personal', 'a re-login without --private keeps the declaration');
    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url)); const cwd = fileURLToPath(new URL('..', import.meta.url));
    const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', cli, ...args], { cwd, encoding: 'utf8', env: { ...process.env, TEAMAI_HOME: home } });
    const company = run('ownership', 'codex', 'one@example.com', 'company');
    assert.equal(company.status, 0, company.stderr); assert.match(company.stdout, /Ownership company/);
    assert.equal((JSON.parse(await readFile(join(home, 'config.json'), 'utf8')) as TeamAIConfig).accounts[0]!.ownership, undefined);
    assert.equal(run('ownership', 'codex', 'one@example.com', 'shared').status, 1);
    await writeFile(join(home, 'source.json'), JSON.stringify({ accounts: [{ email: 'two@example.com', accessToken: 'x', accountId: 'ws2', currentWorkspaceIndex: 0, workspaces: [{ id: 'ws2' }] }] }));
    const imported = run('import', 'codex', '--from', join(home, 'source.json'), '--private');
    assert.equal(imported.status, 0, imported.stderr); assert.match(imported.stdout, /\(personal\)/);
  } finally { process.env.TEAMAI_HOME = previous; }
});

test('POST /sync takes a switched-off account into the pool at once and says so', async () => {
  const home = await mkdtemp(join(tmpdir(), 'teamai-sync-')); const previous = process.env.TEAMAI_HOME; process.env.TEAMAI_HOME = home;
  try {
    const provider: Provider = { id: 'codex', label: 'Codex', upstreamBase: 'http://127.0.0.1:9', normalizePath: (p) => p, buildHeaders: (h) => h, rewriteBody: (b) => b, readQuota: () => null, classifyFailure: () => ({ kind: 'fatal', retryAfterMs: 0 }), refresh: async (c) => c };
    const accounts = [stored('a', 'codex'), stored('b', 'codex')];
    const credentials = { a: credential('a'), b: credential('b') };
    const pool = new AccountPool(provider, accounts, credentials, { version: 1, accounts: {} });
    await saveCredentials(credentials);
    await saveConfig({ ...defaultConfig(), accounts: [{ ...accounts[0]!, enabled: false }, accounts[1]!] });
    assert.equal(pool.acquire('s')?.id, 'a'); pool.release(pool.accounts[0]!);
    const result = await syncPools([pool]);
    assert.deepEqual(result.accounts, [{ provider: 'codex', id: 'a', enabled: false }, { provider: 'codex', id: 'b', enabled: true }]);
    assert.equal(pool.acquire('t')?.id, 'b', 'routing no longer picks the switched-off account');
  } finally { process.env.TEAMAI_HOME = previous; }
});

test('403s in one burst are one event; codes are normalised; a damaged saved log is served without throwing', async () => {
  const log = new SignalLog(undefined);
  log.forbidden('codex', account('a')); log.forbidden('codex', account('a')); log.forbidden('codex', account('b'));
  log.subscription('claude', account('a'), 'Past-Due');
  log.quota('claude', account('a'), '5h', 1_800_000_000_000.4); log.quota('claude', account('a'), '5h', 1_800_000_000_000.4);
  assert.deepEqual(log.after(0).events.map((e) => [e.kind, e.account, e.detail]), [
    ['request.forbidden', 'a', { status: 403 }], ['request.forbidden', 'b', { status: 403 }], ['subscription.changed', 'a', { code: 'past_due' }], ['quota.rejected', 'a', { window: '5h', status: 429 }],
  ]);
  const damaged = new SignalLog({ next: 2, items: [{ id: 1, at: Number.NaN, kind: 'request.forbidden', provider: 'codex', account: 'a' }, { id: 5, at: Date.now(), kind: 'refresh.recovered', provider: 'claude', account: 'b' }, { id: 6, at: Date.now(), kind: 'shell.run', provider: 'claude', account: 'b' }] as never, marks: { x: 1 } as never });
  assert.deepEqual(damaged.after(0).events.map((e) => e.id), [5]);
  damaged.forbidden('codex', account('c'));
  assert.equal(damaged.after(5).events[0]!.id, 6, 'numbering goes on past the highest saved id');
});

test('a re-login clears a refusal so a refusal of the new credential is reported', () => {
  const log = new SignalLog(undefined);
  log.refused('claude', account('a'), 401); log.relogged(account('a')); log.refused('claude', account('a'), 401);
  assert.equal(log.after(0).events.filter((e) => e.kind === 'refresh.refused').length, 2);
});
