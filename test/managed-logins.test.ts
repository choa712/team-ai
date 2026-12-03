// Server-managed company logins (managed-logins.ts) against the stand-in TeamAI Cloud server and a
// relay control port whose POST /managed is the relay's own handler. Every token, code and id here is
// made up per test.
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync as rawRead, rmSync, writeFileSync } from 'node:fs';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AccountPool, ManagedTokenUnavailable } from '../src/account-pool.js';
import { cloudInternals, cloudStatus, linkCloud, loadCloud, reportCloud } from '../src/cloud.js';
import { cloudAccountId, type CloudProvider } from '../src/cloud-protocol.js';
import { accessLastsForHandOver, pollLogins, tokenIdentity, uploadLogin, uploadRefusal } from '../src/managed-logins.js';
import { defaultConfig, forgetManagedAccount, loadConfig, loadCredentials, markUploading, paths, pruneManagedLeftovers, saveConfig, saveCredentials, setHandingPollMs, upsertAccount } from '../src/storage.js';
setHandingPollMs(20);
import { buildUsageReport } from '../src/usage.js';
import type { OAuthCredential, Provider, StoredAccount, TeamAIConfig } from '../src/types.js';
import { commandId, fakeCloud, fakeRelay, inSeconds, type FakeCloud, type FakeRelay } from './cloud-fake.js';
import { rekeyIdentity, resetRekeyMemory } from '../src/rekey.js';
import { serveManaged } from '../src/runtime.js';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
// A report moves old-form keys first (rekey.ts); no test asks the real Claude profile endpoint.
rekeyIdentity.claude = async () => null;

const created = '2026-11-01T00:00:00.000Z';
const TOKEN = `tai-${randomBytes(24).toString('base64url')}`;
// Alice and Carol signed in on this PC; Dave is a personal account the server never names.
const ALICE: StoredAccount = { id: 'acct-alice:org-1', provider: 'claude', label: 'alice@example.com', enabled: true, priority: null, credentialId: 'claude:alice', createdAt: created };
const CAROL: StoredAccount = { id: 'ws-shared:user-2', provider: 'codex', label: 'carol@example.com', enabled: true, priority: 3, credentialId: 'codex:carol', createdAt: created, ownership: 'personal' };
const DAVE: StoredAccount = { id: 'acct-dave', provider: 'claude', label: 'dave@example.com', enabled: true, priority: null, credentialId: 'claude:dave', createdAt: created, ownership: 'personal' };
const CODE = `tlu_${randomBytes(16).toString('base64url').slice(0, 22)}`;

interface World { dir: string; relay: FakeRelay; cloud: FakeCloud; held: Record<string, OAuthCredential> }

async function world(): Promise<World> {
  const dir = await mkdtemp(join(tmpdir(), 'teamai-logins-')); process.env.TEAMAI_HOME = dir;
  const relay = await fakeRelay(dir, TOKEN);
  const config: TeamAIConfig = { ...defaultConfig(), proxy: { ...defaultConfig().proxy, clientToken: TOKEN, controlPort: relay.port }, accounts: [ALICE, CAROL, DAVE].map((a) => ({ ...a })) };
  await writeFile(join(dir, 'config.json'), JSON.stringify(config));
  const held = Object.fromEntries([ALICE, CAROL, DAVE].map((a) => [a.credentialId, { accessToken: `access-${randomBytes(12).toString('hex')}`, refreshToken: `refresh-${randomBytes(12).toString('hex')}`, expiresAt: Date.now() + 7_200_000, accountId: a.id.split(':')[0]! }]));
  await writeFile(join(dir, 'credentials.json'), JSON.stringify(held));
  await writeFile(join(dir, 'state.json'), JSON.stringify({ version: 1, accounts: {} }));
  const cloud = await fakeCloud();
  await linkCloud(cloud.registration, cloud.url);
  return { dir, relay, cloud, held };
}
async function done(w: World): Promise<void> { await w.relay.close(); await w.cloud.close(); }

// A Codex access token as the provider shapes it: the account and the user in its claims.
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
const codexToken = (account: string, user: string): string => `${b64({ alg: 'none' })}.${b64({ 'https://api.openai.com/auth': { chatgpt_account_id: account, chatgpt_user_id: user }, nonce: randomBytes(6).toString('hex') })}.sig`;
const claudeToken = (): string => `sk-ant-oat01-${randomBytes(24).toString('base64url')}`;

// One entry of the logins/access list, as the server writes it.
function login(provider: CloudProvider, key: string, options: { serverId?: string; token?: string; version?: number; name?: string | null; expiresInMs?: number } = {}) {
  return { accountId: options.serverId ?? randomUUID(), provider, providerAccountId: cloudAccountId(provider, key), name: options.name === undefined ? `${key}@example.com` : options.name,
    accessToken: options.token ?? (provider === 'codex' ? codexToken(...(key.split(':') as [string, string])) : claudeToken()), expiresAt: new Date(Date.now() + (options.expiresInMs ?? 3_600_000)).toISOString(), version: options.version ?? 1 };
}

// Move the last ask back in time, as minutes passing would.
async function lastAskedAgo(ms: number): Promise<void> {
  const store = JSON.parse(await readFile(paths().cloud, 'utf8')) as { logins?: { at: string } };
  store.logins!.at = new Date(Date.now() - ms).toISOString();
  await writeFile(paths().cloud, JSON.stringify(store));
}
const accessAsks = (w: World) => w.cloud.loginRequests.filter((r) => r.kind === 'access');
const account = async (credentialId: string) => (await loadConfig()).accounts.find((a) => a.credentialId === credentialId);

test('logins/access adds the company accounts it lists and takes over a separate sign-in; no refresh token is kept', async () => {
  const w = await world();
  const lookup = tokenIdentity.claude;
  tokenIdentity.claude = async () => ({ accountId: 'acct-erin', organizationId: 'org-9' });
  try {
    const erin = login('claude', 'acct-erin:org-9', { name: 'erin@example.com' });
    const carol = login('codex', CAROL.id, { version: 2 });
    const fresh = login('codex', 'ws-new:user-7', { name: null });
    w.cloud.loginList = [erin, carol, fresh];
    assert.equal((await reportCloud()).outcome, 'sent');
    // One signed ask with an empty body, after the report.
    assert.deepEqual(accessAsks(w).map((r) => r.text), ['{}']);
    const config = await loadConfig(); const credentials = await loadCredentials();
    const erinAccount = config.accounts.find((a) => a.id === 'acct-erin:org-9')!;
    assert.deepEqual([erinAccount.label, erinAccount.managed?.serverId, erinAccount.managed?.cloudId, erinAccount.managed?.version], ['erin@example.com', erin.accountId, erin.providerAccountId, 1]);
    assert.deepEqual(credentials[erinAccount.credentialId], { accessToken: erin.accessToken, refreshToken: null, expiresAt: Date.parse(erin.expiresAt), accountId: 'acct-erin', organizationId: 'org-9' });
    // Carol signed in here separately: the same row, now server-managed, its refresh token gone, its ids and settings kept.
    const carolAccount = config.accounts.find((a) => a.credentialId === CAROL.credentialId)!;
    assert.deepEqual([carolAccount.id, carolAccount.priority, carolAccount.ownership, carolAccount.managed?.version], [CAROL.id, 3, undefined, 2]);
    assert.deepEqual(credentials[CAROL.credentialId], { ...w.held[CAROL.credentialId], accessToken: carol.accessToken, expiresAt: Date.parse(carol.expiresAt), refreshToken: null });
    // A Codex account first met here gets the key its token's claims give, and a label without a name.
    const freshAccount = config.accounts.find((a) => a.id === 'ws-new:user-7')!;
    assert.equal(freshAccount.label, 'codex company account');
    assert.deepEqual(credentials[freshAccount.credentialId], { accessToken: fresh.accessToken, refreshToken: null, expiresAt: Date.parse(fresh.expiresAt), accountId: 'ws-new', userId: 'user-7' });
    // The accounts the server does not name are not touched.
    for (const other of [ALICE, DAVE]) assert.deepEqual(credentials[other.credentialId], w.held[other.credentialId]);
    assert.equal(w.relay.calls.filter((c) => c === 'POST /managed').length, 3);
    assert.deepEqual([(await loadCloud())!.logins?.outcome, (await loadCloud())!.logins?.held], ['received', 3]);
    assert.match(await cloudStatus(), /company logins 3 held from the server, last asked \S+ {2}received/);
    // Not due again within the five minutes: the next report asks nothing.
    await reportCloud();
    assert.equal(accessAsks(w).length, 1);
    // The next report names the accounts by the server's ids and carries no token.
    const last = w.cloud.reports.at(-1)!.text;
    for (const entry of [erin, carol, fresh]) { assert.ok(last.includes(entry.providerAccountId)); assert.equal(last.includes(entry.accessToken), false); }
  } finally { tokenIdentity.claude = lookup; await done(w); }
});

test('a token whose ids cannot be read lands under a key of its own, and the reports still name the server\'s account', async () => {
  const w = await world();
  const lookup = tokenIdentity.claude;
  tokenIdentity.claude = async () => null;
  try {
    const entry = login('claude', 'acct-unknown:org-2');
    w.cloud.loginList = [entry];
    await reportCloud();
    const stored = (await loadConfig()).accounts.find((a) => a.managed?.serverId === entry.accountId)!;
    assert.equal(stored.id, `cloud:${entry.providerAccountId}`);
    assert.equal((await loadCredentials())[stored.credentialId]!.accountId, '', 'no provider id is made up: the request goes without one');
    await reportCloud();
    const last = w.cloud.reports.at(-1)!.text;
    assert.ok(last.includes(entry.providerAccountId));
    assert.equal(last.includes(cloudAccountId('claude', stored.id)), false);
  } finally { tokenIdentity.claude = lookup; await done(w); }
});

test('asked every five minutes, sooner within ten minutes of expiry, never twice in a minute', async () => {
  const w = await world();
  try {
    const serverId = randomUUID();
    w.cloud.loginList = [login('codex', 'ws-new:user-7', { serverId, expiresInMs: 5 * 60_000 })];
    await reportCloud();
    assert.equal(accessAsks(w).length, 1);
    // Due by expiry, but asked less than a minute ago.
    await reportCloud();
    assert.equal(accessAsks(w).length, 1);
    await lastAskedAgo(2 * 60_000);
    const renewed = login('codex', 'ws-new:user-7', { serverId, expiresInMs: 2 * 3_600_000 });
    w.cloud.loginList = [renewed];
    await reportCloud();
    assert.equal(accessAsks(w).length, 2);
    const stored = (await loadConfig()).accounts.find((a) => a.id === 'ws-new:user-7')!;
    assert.equal((await loadCredentials())[stored.credentialId]!.accessToken, renewed.accessToken, 'the renewed token replaces the one about to expire');
    // Two hours left: not asked after two minutes, asked after five.
    await lastAskedAgo(2 * 60_000);
    await reportCloud();
    assert.equal(accessAsks(w).length, 2);
    const puts = w.relay.calls.filter((c) => c === 'POST /managed').length;
    await lastAskedAgo(5 * 60_000 + 1_000);
    await reportCloud();
    assert.equal(accessAsks(w).length, 3);
    assert.equal(w.relay.calls.filter((c) => c === 'POST /managed').length, puts, 'the same token at the same version is not handed over again');
  } finally { await done(w); }
});

test('the relay never renews a server-managed account: a 401 or an expired token waits for the server', async () => {
  let refreshed = 0;
  const provider: Provider = { id: 'codex', label: 'Codex', upstreamBase: 'https://example.test', normalizePath: (p) => p, buildHeaders: (h) => h, rewriteBody: (b) => b, readQuota: () => null,
    classifyFailure: () => ({ kind: 'fatal', retryAfterMs: 0 }), refresh: async (c) => { refreshed++; return c; } };
  const stored: StoredAccount = { id: 'm', provider: 'codex', label: 'm', enabled: true, priority: null, credentialId: 'codex:m', createdAt: created, managed: { version: 4, serverId: randomUUID(), cloudId: randomUUID() } };
  const pool = new AccountPool(provider, [stored], { 'codex:m': { accessToken: 't', refreshToken: null, expiresAt: Date.now() + 3_600_000, accountId: 'm' } }, { version: 1, accounts: {} });
  const live = pool.accounts[0]!;
  await pool.refresh(live);
  // An upstream 401 forces a refresh: refused here, marked for the collector, healing on its own.
  const refused = await pool.refresh(live, true).then(() => null, (error: unknown) => error);
  assert.ok(refused instanceof ManagedTokenUnavailable);
  assert.equal(pool.recordRefreshFailure(live, refused), 'unreachable');
  assert.match(live.error!, /^server-managed token refused upstream/);
  live.credential = { ...live.credential, expiresAt: Date.now() - 1 };
  await assert.rejects(pool.refresh(live), /^ManagedTokenUnavailable: server-managed token expired/);
  assert.equal(refreshed, 0, 'the provider is never asked');
});

test('an account refused upstream is asked for again within the minute, naming the version that failed', async () => {
  const w = await world();
  try {
    const serverId = randomUUID();
    w.cloud.loginList = [login('codex', 'ws-new:user-7', { serverId, version: 3 })];
    await reportCloud();
    const stored = (await account('codex:ws-new:user-7'))!;
    // What the relay shows after an upstream 401 on it (account-pool.ts ManagedTokenUnavailable).
    const usage = buildUsageReport(await loadConfig(), { version: 1, accounts: {} }, { source: 'live', level: 'none', live: [] });
    const row = usage.providers.codex.accounts.find((a) => a.id === stored.id)! as unknown as Record<string, unknown>;
    row.error = 'server-managed token refused upstream; asking TeamAI Cloud for a new one';
    w.relay.usage = usage;
    const again = login('codex', 'ws-new:user-7', { serverId, version: 3 });
    w.cloud.loginList = [again];
    await lastAskedAgo(61_000);
    await reportCloud();
    assert.deepEqual(accessAsks(w).at(-1)!.body, { stale: [{ accountId: serverId, version: 3 }] });
    assert.equal((await loadCredentials())[stored.credentialId]!.accessToken, again.accessToken, 'taken even at the same version');
  } finally { await done(w); }
});

test('no answer, an unsigned answer or a refusal changes nothing held: the token is used until it expires', async () => {
  const w = await world();
  try {
    const entry = login('codex', 'ws-new:user-7');
    w.cloud.loginList = [entry];
    await reportCloud();
    const before = JSON.stringify([await loadConfig(), await loadCredentials()].map((v) => (Array.isArray((v as TeamAIConfig).accounts) ? (v as TeamAIConfig).accounts.map((a) => ({ ...a, managed: { ...a.managed, receivedAt: undefined } })) : v)));
    const unchanged = async () => assert.equal(JSON.stringify([await loadConfig(), await loadCredentials()].map((v) => (Array.isArray((v as TeamAIConfig).accounts) ? (v as TeamAIConfig).accounts.map((a) => ({ ...a, managed: { ...a.managed, receivedAt: undefined } })) : v))), before);
    const outcomes: string[] = [];
    for (const answer of [
      { status: 503, body: { error: 'unavailable' } },
      { status: 200, body: { logins: [], drop: [] }, signature: 'none' as const },
      { status: 200, body: { logins: [], drop: [] }, signature: 'other-key' as const },
      { status: 200, body: { logins: [], drop: [] }, signature: 'wrong-status' as const },
      { status: 200, body: { drop: [entry.accountId] } },
      // One entry not well formed refuses the whole list: the account it names is not dropped for it.
      { status: 200, body: { logins: [{ ...entry, version: 0 }], drop: [] } },
      { status: 200, body: { logins: [entry], drop: 'all' } },
    ]) {
      w.cloud.loginAnswers.push(() => answer);
      await lastAskedAgo(5 * 60_000 + 1_000);
      await reportCloud();
      outcomes.push(`${(await loadCloud())!.logins!.outcome}`);
      await unchanged();
    }
    assert.deepEqual(outcomes, ['refused', 'unverified', 'unverified', 'unverified', 'malformed', 'malformed', 'malformed']);
    // The server not answering at all.
    const store = (await loadCloud())!; store.origin = 'http://127.0.0.1:9';
    const view = await cloudInternals.readRelay(await loadConfig(), 0);
    assert.equal((await pollLogins(store, view, { force: true }))?.outcome, 'unreachable');
    await unchanged();
  } finally { await done(w); }
});

test('the list is the whole truth: an account it stops naming or names in drop goes; one it never named stays', async () => {
  const w = await world();
  const lookup = tokenIdentity.claude;
  tokenIdentity.claude = async () => ({ accountId: 'acct-erin', organizationId: 'org-9' });
  try {
    const kept = login('codex', 'ws-new:user-7'); const erin = login('claude', 'acct-erin:org-9'); const carol = login('codex', CAROL.id);
    w.cloud.loginList = [kept, erin, carol];
    await reportCloud();
    assert.equal((await loadConfig()).accounts.filter((a) => a.managed).length, 3);
    // Erin still listed but named in drop; Carol (taken over from a separate sign-in) no longer listed.
    w.cloud.loginList = [kept, erin]; w.cloud.loginDrop = [erin.accountId];
    await lastAskedAgo(5 * 60_000 + 1_000);
    await reportCloud();
    const config = await loadConfig(); const credentials = await loadCredentials();
    assert.deepEqual(config.accounts.map((a) => a.credentialId).sort(), [ALICE.credentialId, DAVE.credentialId, 'codex:ws-new:user-7'].sort());
    assert.deepEqual(Object.keys(credentials).sort(), [ALICE.credentialId, DAVE.credentialId, 'codex:ws-new:user-7'].sort(), 'their tokens leave the disk too');
    for (const other of [ALICE, DAVE]) assert.deepEqual(credentials[other.credentialId], w.held[other.credentialId]);
    assert.equal((await loadCloud())!.logins!.held, 1);
  } finally { tokenIdentity.claude = lookup; await done(w); }
});

test('login.drop forgets a server-managed account at once; with no relay running its token goes at the next start', async () => {
  const w = await world();
  try {
    const entry = login('codex', 'ws-new:user-7');
    w.cloud.loginList = [entry];
    await reportCloud();
    const id = commandId();
    // An older disable for it still under way (config.json could not be written then).
    const stopped = commandId();
    const saved = JSON.parse(await readFile(paths().cloud, 'utf8')) as Record<string, unknown>;
    saved.running = [{ id: stopped, kind: 'account.disable', provider: 'codex', accountId: entry.providerAccountId, localId: 'ws-new:user-7', expiresAt: inSeconds(600) }];
    saved.cmdSeqs = { [`codex:${entry.providerAccountId}`]: 1 };
    await writeFile(paths().cloud, JSON.stringify(saved));
    // A relay that has not taken it yet keeps it under way.
    w.relay.sync = 'stale';
    w.cloud.loginList = [];
    w.cloud.commands = [w.cloud.signCommand({ id, cmdSeq: 2, kind: 'login.drop', provider: 'codex', accountId: entry.providerAccountId, expiresAt: inSeconds(300) })];
    await reportCloud();
    assert.deepEqual((await loadCloud())!.running, [], 'the drop ends the older command under way');
    assert.deepEqual((await loadCloud())!.commands.filter((c) => c.id === stopped).map((c) => [c.result, c.reason]), [['rejected', 'stale']]);
    w.relay.sync = 'ok';
    assert.equal((await account('codex:ws-new:user-7')), undefined);
    assert.equal((await loadCredentials())['codex:ws-new:user-7'], undefined);
    assert.deepEqual((await loadCloud())!.commands.filter((c) => c.id === id).map((c) => [c.kind, c.result]), [['login.drop', 'done']]);
    // A separately signed-in account is not one to drop: nothing happens to it.
    w.cloud.commands = [w.cloud.signCommand({ id: commandId(), cmdSeq: 1, kind: 'login.drop', provider: 'claude', accountId: cloudAccountId('claude', DAVE.id), expiresAt: inSeconds(300) })];
    await reportCloud();
    assert.deepEqual((await loadCredentials())[DAVE.credentialId], w.held[DAVE.credentialId]);
    // With the relay stopped: off config.json now, the token at the relay's next start.
    const second = login('codex', 'ws-two:user-8');
    w.cloud.loginList = [second];
    await lastAskedAgo(5 * 60_000 + 1_000);
    await reportCloud();
    assert.ok(await account('codex:ws-two:user-8'));
    await w.relay.close();
    w.cloud.loginList = [];
    w.cloud.commands = [w.cloud.signCommand({ id: commandId(), cmdSeq: 1, kind: 'login.drop', provider: 'codex', accountId: second.providerAccountId, expiresAt: inSeconds(300) })];
    await reportCloud();
    assert.equal(await account('codex:ws-two:user-8'), undefined);
    assert.equal((await loadCloud())!.commands.at(-1)!.result, 'done');
    assert.equal(await pruneManagedLeftovers(), 1);
    assert.equal((await loadCredentials())['codex:ws-two:user-8'], undefined);
  } finally { await done(w); }
  // No relay: the collector takes the account off config.json without reading credentials.json; the relay's start deletes the token.
  const dir = await mkdtemp(join(tmpdir(), 'teamai-logins-')); process.env.TEAMAI_HOME = dir;
  const managed: StoredAccount = { id: 'k', provider: 'codex', label: 'k', enabled: true, priority: null, credentialId: 'codex:k', createdAt: created, managed: { version: 1, serverId: randomUUID(), cloudId: randomUUID() } };
  await saveConfig({ ...defaultConfig(), accounts: [managed] });
  await saveCredentials({ 'codex:k': { accessToken: 'a', refreshToken: null, expiresAt: 1, accountId: 'k' }, 'codex:spare': { accessToken: 'b', refreshToken: 'r', expiresAt: 1, accountId: 's' } });
  assert.equal(await forgetManagedAccount('codex:k'), true);
  assert.equal((await loadConfig()).accounts.length, 0);
  assert.equal(await pruneManagedLeftovers(), 1);
  assert.deepEqual(Object.keys(await loadCredentials()), ['codex:spare'], 'a login with a refresh token is never pruned');
});

test('teamai cloud upload: the code comes from the prompt, the refresh token goes once and signed, and the account becomes server-managed', async () => {
  const w = await world();
  try {
    const serverId = randomUUID();
    const served = login('codex', CAROL.id, { serverId, version: 1 });
    const logs: string[] = [];
    // A report goes out while the code is being typed: what it saved is not undone by the upload.
    let reported = { seq: 0, at: '' };
    const readCode = async (): Promise<string> => {
      await reportCloud(); const after = (await loadCloud())!; reported = { seq: after.reportSeq, at: after.lastSent! };
      w.cloud.loginList = [served];
      w.cloud.loginAnswers.push((request) => (request.kind === 'upload' ? { status: 200, body: { accountId: serverId, version: 1 } } : undefined));
      return ` ${CODE}\n`;
    };
    assert.equal(await uploadLogin('carol@example.com', { readCode, log: (line) => logs.push(line) }), CAROL.label);
    assert.deepEqual([(await loadCloud())!.reportSeq >= reported.seq, (await loadCloud())!.lastSent], [true, reported.at]);
    const upload = w.cloud.loginRequests.find((r) => r.kind === 'upload')!;
    assert.deepEqual(upload.body, { code: CODE, refreshToken: w.held[CAROL.credentialId]!.refreshToken }, 'no access token goes');
    // The relay stopped renewing it before the token was read, then took the server's token.
    assert.deepEqual(w.relay.calls.filter((c) => c === 'POST /sync' || c === 'POST /managed'), ['POST /sync', 'POST /managed', 'POST /managed'], 'stop renewing, hand over, take the server token');
    const stored = (await account(CAROL.credentialId))!;
    assert.deepEqual([stored.managed?.serverId, stored.managed?.version, stored.managed?.uploading], [serverId, 1, undefined]);
    const credential = (await loadCredentials())[CAROL.credentialId]!;
    assert.deepEqual([credential.refreshToken, credential.accessToken], [null, served.accessToken]);
    assert.match(logs.join('\n'), /서버가 주는 접속 토큰을 씁니다/);
    // The code and the old refresh token are nowhere on disk.
    for (const file of await readdir(w.dir)) {
      const text = await readFile(join(w.dir, file), 'utf8').catch(() => '');
      assert.equal(text.includes(CODE) || text.includes(w.held[CAROL.credentialId]!.refreshToken!), false, file);
    }
    await assert.rejects(uploadLogin('carol@example.com', { readCode: async () => CODE }), /이미 서버가 관리합니다/);
  } finally { await done(w); }
});

test('an upload the server refuses leaves the account renewing here as before, with the reason in Korean', async () => {
  const w = await world();
  try {
    const cases: Array<[{ status: number; body: unknown; signature?: 'none' }, RegExp]> = [
      [{ status: 403, body: { error: 'invalid_code' } }, /새 코드를 받습니다/],
      [{ status: 409, body: { error: 'account_mismatch' } }, /코드를 받은 계정이 아닙니다/],
      [{ status: 503, body: { error: 'unavailable' } }, /지금 로그인을 받을 수 없습니다/],
      [{ status: 429, body: { error: 'rate_limited' } }, /1분 뒤/],
    ];
    for (const [answer, reason] of cases) {
      w.cloud.loginAnswers.push(() => answer);
      await assert.rejects(uploadLogin('carol@example.com', { readCode: async () => CODE, log: () => undefined }), reason);
      assert.equal((await account(CAROL.credentialId))!.managed, undefined);
      assert.deepEqual((await loadCredentials())[CAROL.credentialId], w.held[CAROL.credentialId]);
    }
    const asked = w.cloud.loginRequests.length;
    // A relay that does not confirm it stopped renewing: nothing is read or sent, nothing is held.
    w.relay.sync = 'reset';
    await assert.rejects(uploadLogin('carol@example.com', { readCode: async () => CODE }), /아무것도 보내지 않았습니다/);
    assert.equal((await account(CAROL.credentialId))!.managed, undefined);
    // A relay older than server-managed logins answers the sync but would go on renewing: nothing is sent.
    w.relay.sync = 'old';
    await assert.rejects(uploadLogin('carol@example.com', { readCode: async () => CODE }), /새 판으로 띄운 뒤/);
    assert.equal((await account(CAROL.credentialId))!.managed, undefined);
    w.relay.sync = 'ok';
    await assert.rejects(uploadLogin('carol@example.com', { readCode: async () => 'tlu_short' }), /모양이 맞지 않습니다/);
    await assert.rejects(uploadLogin('nobody@example.com', { readCode: async () => CODE }), /계정이 이 PC 에 없습니다/);
    assert.equal(w.cloud.loginRequests.length, asked, 'nothing is sent for a bad code or an unknown account');
    assert.equal(w.cloud.loginRequests.some((r) => r.kind === 'access'), false);
    for (const [status, error, reason] of [[403, 'not_issuer_machine', /이 PC 에서 쓰도록/], [403, 'forbidden', /소유자인 관리자만/], [403, 'not_company', /회사 계정으로 등록되지/], [409, 'refresh_refused', /다시 로그인한 뒤/],
      [401, null, /서명을 받지 않았습니다/], [410, null, /해제됐습니다/], [429, null, /1분 뒤/]] as const) {
      assert.match(uploadRefusal(status, error ? { error } : null), reason);
    }
  } finally { await done(w); }
});

test('an upload whose result is not known holds the account: no renewal here until the list names it or it is signed in to again', async () => {
  const w = await world();
  try {
    for (const answer of [
      { status: 200, body: { accountId: randomUUID(), version: 1 }, signature: 'none' as const },
      { status: 409, body: { error: 'refresh_refused' }, signature: 'none' as const },
      { status: 502, body: { error: 'refresh_failed' } },
    ]) {
      w.cloud.loginAnswers.push(() => answer);
      await assert.rejects(uploadLogin('carol@example.com', { readCode: async () => CODE, log: () => undefined }), /결과를 확인하지 못했습니다.*갱신을 멈춰 둡니다/);
      assert.deepEqual((await account(CAROL.credentialId))!.managed, { version: 0, uploading: true }, 'held: the relay does not renew it');
      assert.deepEqual((await loadCredentials())[CAROL.credentialId], w.held[CAROL.credentialId]);
    }
    // A later upload the server refuses does not release it: the earlier one may still have landed.
    w.cloud.loginAnswers.push(() => ({ status: 403, body: { error: 'invalid_code' } }));
    await assert.rejects(uploadLogin('carol@example.com', { readCode: async () => CODE, log: () => undefined }), /새 코드를 받습니다/);
    assert.deepEqual((await account(CAROL.credentialId))!.managed, { version: 0, uploading: true });
    // A sign-in to it again releases it: that login is this PC's own.
    const { upsertAccount } = await import('../src/storage.js');
    await upsertAccount('codex', CAROL.label, { ...w.held[CAROL.credentialId]!, accessToken: 'access-relogged', refreshToken: 'refresh-relogged', userId: 'user-2' });
    assert.equal((await account(CAROL.credentialId))!.managed, undefined);
    // Held again, then the server's list names it: it turns server-managed and its refresh token goes.
    w.cloud.loginAnswers.push(() => ({ status: 502, body: { error: 'refresh_failed' } }));
    await assert.rejects(uploadLogin('carol@example.com', { readCode: async () => CODE, log: () => undefined }), /결과를 확인하지 못했습니다/);
    // A held account the list does not name is left as it is: it is not server-managed yet.
    w.cloud.loginList = [];
    await reportCloud();
    assert.deepEqual((await account(CAROL.credentialId))!.managed, { version: 0, uploading: true });
    const entry = login('codex', CAROL.id, { version: 1 });
    w.cloud.loginList = [entry];
    await lastAskedAgo(5 * 60_000 + 1_000);
    await reportCloud();
    const stored = (await account(CAROL.credentialId))!;
    assert.deepEqual([stored.managed?.serverId, stored.managed?.uploading], [entry.accountId, undefined]);
    assert.deepEqual([(await loadCredentials())[CAROL.credentialId]!.refreshToken, (await loadCredentials())[CAROL.credentialId]!.accessToken], [null, entry.accessToken]);
    // Once server-managed, a list without it drops it.
    w.cloud.loginList = [];
    await lastAskedAgo(5 * 60_000 + 1_000);
    await reportCloud();
    assert.equal(await account(CAROL.credentialId), undefined);
  } finally { await done(w); }
});

test('a server answer that took the login holds the account even when saving the hand-over fails', async () => {
  const w = await world();
  try {
    // The server takes it, and this PC cannot read its login file back the moment the answer is in.
    w.cloud.loginAnswers.push(() => { writeFileSync(paths().credentials, '{ not json'); return { status: 200, body: { accountId: randomUUID(), version: 1 } }; });
    await assert.rejects(uploadLogin('carol@example.com', { readCode: async () => CODE, log: () => undefined }));
    assert.deepEqual((await account(CAROL.credentialId))!.managed, { version: 0, uploading: true }, 'held: the spent refresh token is not renewed here');
  } finally { await done(w); }
});

test('a login.drop that could not be carried out is not recorded, so the next send of it tries again', async () => {
  const w = await world();
  try {
    const entry = login('codex', 'ws-new:user-7');
    w.cloud.loginList = [entry];
    await reportCloud();
    await w.relay.close();
    const drop = w.cloud.signCommand({ id: commandId(), cmdSeq: 1, kind: 'login.drop', provider: 'codex', accountId: entry.providerAccountId, expiresAt: inSeconds(300) });
    w.cloud.commands = [drop];
    // config.json cannot be locked for writing while the command arrives (its lock directory is a file).
    const lock = `${paths().config}.lock.d`;
    w.cloud.answers.push((report) => { rmSync(lock, { recursive: true, force: true }); writeFileSync(lock, ''); return { status: 200, body: { seqAccepted: true, eventsAckedTo: 0, eventsRenumber: [], commandResultsAcked: report.body.commandResults.map((r) => r.id), commands: [drop] } }; });
    await reportCloud();
    rmSync(lock, { force: true });
    assert.equal((await loadCloud())!.commands.some((c) => c.id === drop.id), false);
    assert.ok(await account('codex:ws-new:user-7'));
    w.cloud.commands = [drop];
    await reportCloud();
    assert.equal(await account('codex:ws-new:user-7'), undefined);
    assert.equal((await loadCloud())!.commands.find((c) => c.id === drop.id)?.result, 'done');
  } finally { await done(w); }
});

test('a running relay that does not confirm a drop leaves it to be tried again; once it routes nothing there, it is done', async () => {
  const w = await world();
  try {
    const entry = login('codex', 'ws-new:user-7');
    w.cloud.loginList = [entry];
    await reportCloud();
    const drop = w.cloud.signCommand({ id: commandId(), cmdSeq: 1, kind: 'login.drop', provider: 'codex', accountId: entry.providerAccountId, expiresAt: inSeconds(300) });
    w.relay.managed = 503; w.relay.sync = 'reset';
    w.cloud.commands = [drop];
    await reportCloud();
    assert.equal((await loadCloud())!.commands.some((c) => c.id === drop.id), false, 'not recorded: tried again at the next send');
    assert.equal(await account('codex:ws-new:user-7'), undefined, 'off config.json already, so no relay start loads it');
    // Sent again while the relay still does not answer its sync: still not done.
    w.cloud.commands = [drop];
    await reportCloud();
    assert.equal((await loadCloud())!.commands.some((c) => c.id === drop.id), false);
    w.relay.managed = undefined; w.relay.sync = 'ok';
    w.cloud.commands = [drop];
    await reportCloud();
    assert.equal((await loadCloud())!.commands.find((c) => c.id === drop.id)?.result, 'done');
    // The drop's number is kept: an older command for the account, sent late, is stale.
    w.cloud.loginList = [entry];
    await lastAskedAgo(5 * 60_000 + 1_000);
    await reportCloud();
    assert.ok(await account('codex:ws-new:user-7'));
    const older = w.cloud.signCommand({ id: commandId(), cmdSeq: 0 + 1, kind: 'account.disable', provider: 'codex', accountId: entry.providerAccountId, expiresAt: inSeconds(300) });
    w.cloud.commands = [older];
    await reportCloud();
    assert.deepEqual([(await loadCloud())!.commands.find((c) => c.id === older.id)?.reason, (await account('codex:ws-new:user-7'))!.enabled], ['stale', true]);
  } finally { await done(w); }
});

test('a save between the relay writing a server token and its sync takes the new token, whatever its expiry', () => {
  const provider: Provider = { id: 'codex', label: 'Codex', upstreamBase: 'https://example.test', normalizePath: (p) => p, buildHeaders: (h) => h, rewriteBody: (b) => b, readQuota: () => null, classifyFailure: () => ({ kind: 'fatal', retryAfterMs: 0 }), refresh: async (c) => c };
  const managed: StoredAccount = { id: 'm', provider: 'codex', label: 'm', enabled: true, priority: null, credentialId: 'codex:m', createdAt: created, managed: { version: 2, serverId: randomUUID(), cloudId: randomUUID() } };
  const old = { accessToken: 'old', refreshToken: null, expiresAt: Date.now() + 3_600_000, accountId: 'm' };
  const pool = new AccountPool(provider, [managed], { 'codex:m': old }, { version: 1, accounts: {} });
  assert.equal(pool.adoptCredentials({ 'codex:m': { ...old, accessToken: 'new', expiresAt: old.expiresAt - 60_000 } }), 1);
  assert.equal(pool.accounts[0]!.credential.accessToken, 'new');
  // A refresh token in memory never outlives the hand-over: the file without it wins.
  pool.accounts[0]!.credential = { ...pool.accounts[0]!.credential, refreshToken: 'spent' };
  assert.equal(pool.adoptCredentials({ 'codex:m': { ...old, accessToken: 'new', expiresAt: old.expiresAt - 60_000 } }), 1);
  assert.equal(pool.accounts[0]!.credential.refreshToken, null);
  // A login landing in memory before the files: the new token, no refresh token, server-managed.
  const separate = new AccountPool(provider, [{ ...managed, managed: undefined }], { 'codex:m': { ...old, refreshToken: 'r' } }, { version: 1, accounts: {} });
  const back = separate.takeManaged('codex:m', { accessToken: 'landed', expiresAt: old.expiresAt - 60_000, managed: { version: 3, serverId: randomUUID(), cloudId: randomUUID() } });
  assert.deepEqual([separate.accounts[0]!.credential.accessToken, separate.accounts[0]!.credential.refreshToken, separate.accounts[0]!.managed?.version], ['landed', null, 3]);
  // The files could not be written: memory goes back, the refresh token with it.
  back!();
  assert.deepEqual([separate.accounts[0]!.credential.accessToken, separate.accounts[0]!.credential.refreshToken, separate.accounts[0]!.managed], [old.accessToken, 'r', undefined]);
  assert.equal(separate.takeManaged('codex:other', { managed: { version: 1 } }), null);
  // An account renewed here keeps the rule it had: only a later expiry is taken.
  const local = new AccountPool(provider, [{ ...managed, managed: undefined }], { 'codex:m': { ...old, refreshToken: 'r' } }, { version: 1, accounts: {} });
  assert.equal(local.adoptCredentials({ 'codex:m': { ...old, accessToken: 'new', refreshToken: 'r2', expiresAt: old.expiresAt - 60_000 } }), 0);
});

test('a login lands only after a renewal under way has finished, so undoing it keeps the renewed refresh token', async () => {
  let release!: (credential: OAuthCredential) => void;
  const provider: Provider = { id: 'codex', label: 'Codex', upstreamBase: 'https://example.test', normalizePath: (p) => p, buildHeaders: (h) => h, rewriteBody: (b) => b, readQuota: () => null, classifyFailure: () => ({ kind: 'fatal', retryAfterMs: 0 }),
    refresh: () => new Promise<OAuthCredential>((resolve) => { release = resolve; }) };
  const stored: StoredAccount = { id: 'm', provider: 'codex', label: 'm', enabled: true, priority: null, credentialId: 'codex:m', createdAt: created };
  const pool = new AccountPool(provider, [stored], { 'codex:m': { accessToken: 'a0', refreshToken: 'r0', expiresAt: Date.now() - 1, accountId: 'm' } }, { version: 1, accounts: {} });
  const live = pool.accounts[0]!;
  const renewing = pool.refresh(live, true);
  const landing = pool.takeManagedSettled('codex:m', { accessToken: 'landed', expiresAt: Date.now() + 3_600_000, managed: { version: 1 } });
  release({ accessToken: 'a1', refreshToken: 'r1', expiresAt: Date.now() + 3_600_000, accountId: 'm' });
  await renewing; const back = await landing;
  assert.deepEqual([live.credential.accessToken, live.credential.refreshToken], ['landed', null]);
  back!();
  assert.deepEqual([live.credential.accessToken, live.credential.refreshToken], ['a1', 'r1'], 'the renewal, not the spent token');
});

test('an account taken off the fleet mid-request finishes that request only and is not saved back', () => {
  const provider: Provider = { id: 'codex', label: 'Codex', upstreamBase: 'https://example.test', normalizePath: (p) => p, buildHeaders: (h) => h, rewriteBody: (b) => b, readQuota: () => null, classifyFailure: () => ({ kind: 'fatal', retryAfterMs: 0 }), refresh: async (c) => c };
  const stored: StoredAccount = { id: 'm', provider: 'codex', label: 'm', enabled: true, priority: null, credentialId: 'codex:m', createdAt: created };
  const credentials = { 'codex:m': { accessToken: 't', refreshToken: null, expiresAt: Date.now() + 3_600_000, accountId: 'm' } };
  const pool = new AccountPool(provider, [stored], credentials, { version: 1, accounts: {} });
  pool.accounts[0]!.inflight = 1;
  pool.sync([], credentials);
  assert.deepEqual([pool.accounts.length, pool.accounts[0]!.enabled, pool.accounts[0]!.draining], [1, false, true]);
  // Back on the fleet: it serves again.
  pool.sync([stored], credentials);
  assert.deepEqual([pool.accounts[0]!.enabled, pool.accounts[0]!.draining], [true, false]);
});

test('the relay checks what it is handed on POST /managed', async () => {
  const w = await world();
  try {
    const post = (body: unknown) => fetch(`http://127.0.0.1:${w.relay.port}/managed`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    const good = { action: 'put', provider: 'codex', accountKey: 'ws-new:user-7', label: 'x', version: 1, serverId: randomUUID(), cloudId: randomUUID(), expiresAt: new Date().toISOString(), credential: { accessToken: 'a', accountId: '', expiresAt: Date.now() } };
    for (const bad of [null, [], 'put', { ...good, serverId: 'nope' }, { ...good, version: 0 }, { ...good, credential: { ...good.credential, expiresAt: 'soon' } }, { ...good, credential: null }, { ...good, provider: 'other' }, { action: 'drop' }]) {
      assert.equal((await post(bad)).status, 400);
    }
    assert.equal((await post(good)).status, 200);
    assert.equal((await loadCredentials())['codex:ws-new:user-7']!.refreshToken, null);
  } finally { await done(w); }
});

// ---------------------------------------------------------------------------
// The offer (choa 2026-12-03): company accounts go to the server with no code, and "기기 반영"
// (logins.sync) asks for the list at once.

const uploads = (w: World) => w.cloud.loginRequests.filter((r) => r.kind === 'upload');
const offerOf = (serverId: string, provider: CloudProvider, key: string) => ({ accountId: serverId, provider, providerAccountId: cloudAccountId(provider, key) });

test('an offered company account this PC is signed in to goes over by itself, with no code, and comes back server-managed', async () => {
  const w = await world();
  try {
    const serverId = randomUUID();
    w.cloud.loginOffer = [offerOf(serverId, 'claude', ALICE.id)];
    const served = login('claude', ALICE.id, { serverId, version: 1 });
    // The upload is taken; after it the server lists the account (and offers it no more).
    w.cloud.loginAnswers.push(
      () => undefined,
      (request) => { if (request.kind !== 'upload') return undefined; w.cloud.loginList = [served]; w.cloud.loginOffer = []; return { status: 200, body: { accountId: serverId, version: 1 } }; },
    );
    assert.equal((await reportCloud()).outcome, 'sent');
    const sent = uploads(w);
    assert.equal(sent.length, 1);
    assert.deepEqual(sent[0]!.body, { auto: true, accountId: serverId, refreshToken: w.held[ALICE.credentialId]!.refreshToken, accessToken: w.held[ALICE.credentialId]!.accessToken }, 'no code, the server\'s account id, the refresh token once and the current access token');
    // Asked again right after the hand-over: the access token arrives in the same report.
    assert.equal(accessAsks(w).length, 2);
    const stored = (await account(ALICE.credentialId))!;
    assert.deepEqual([stored.managed?.serverId, stored.managed?.version, stored.managed?.uploading], [serverId, 1, undefined]);
    assert.deepEqual([(await loadCredentials())[ALICE.credentialId]!.refreshToken, (await loadCredentials())[ALICE.credentialId]!.accessToken], [null, served.accessToken]);
    assert.match(await cloudStatus(), /handed over {4}1 of 1 offered/);
    // Nothing is offered any more: the next cycle sends nothing.
    await lastAskedAgo(5 * 60_000 + 1_000);
    await reportCloud();
    assert.equal(uploads(w).length, 1);
    // No refresh token on disk anywhere but where it was handed from, which is now empty.
    for (const file of await readdir(w.dir)) {
      const text = await readFile(join(w.dir, file), 'utf8').catch(() => '');
      assert.equal(text.includes(w.held[ALICE.credentialId]!.refreshToken!), false, file);
    }
  } finally { await done(w); }
});

test('the offer sends nothing that is not offered, not this PC\'s own login of that account, or marked personal here', async () => {
  const w = await world();
  try {
    // Missing field (an older server) and an empty list: nothing goes.
    await reportCloud();
    w.cloud.loginOffer = [];
    await lastAskedAgo(5 * 60_000 + 1_000); await reportCloud();
    // Another Claude account than Alice's, Dave (Claude, personal here) and Carol (Codex, personal here).
    w.cloud.loginOffer = [offerOf(randomUUID(), 'claude', 'acct-someone:org-5'), offerOf(randomUUID(), 'claude', DAVE.id), offerOf(randomUUID(), 'codex', CAROL.id),
      // Alice's account id under the other provider: not her login.
      offerOf(randomUUID(), 'codex', ALICE.id)];
    await lastAskedAgo(5 * 60_000 + 1_000); await reportCloud();
    assert.equal(accessAsks(w).length, 3);
    assert.equal(uploads(w).length, 0);
    for (const one of [ALICE, CAROL, DAVE]) {
      assert.equal((await account(one.credentialId))!.managed, undefined);
      assert.deepEqual((await loadCredentials())[one.credentialId], w.held[one.credentialId]);
    }
    assert.equal((await loadCloud())!.logins?.handOver, undefined, 'nothing this PC holds was offered');
    // An offer that is not well formed is ignored whole; the list in the same answer still applies.
    const entry = login('codex', 'ws-new:user-7');
    w.cloud.loginList = [entry];
    w.cloud.loginOffer = [offerOf(randomUUID(), 'claude', ALICE.id), { accountId: 'not-a-uuid', provider: 'claude', providerAccountId: randomUUID() }];
    await lastAskedAgo(5 * 60_000 + 1_000); await reportCloud();
    assert.equal(uploads(w).length, 0);
    assert.ok(await account('codex:ws-new:user-7'), 'the list is applied');
    w.cloud.loginOffer = { not: 'a list' };
    await lastAskedAgo(5 * 60_000 + 1_000); await reportCloud();
    assert.equal(uploads(w).length, 0);
  } finally { await done(w); }
});

test('a refused hand-over leaves the account renewing here, and it goes again only while it is still offered', async () => {
  const w = await world();
  try {
    const serverId = randomUUID();
    w.cloud.loginOffer = [offerOf(serverId, 'claude', ALICE.id)];
    const refusals: Array<{ status: number; body: unknown }> = [
      { status: 409, body: { error: 'not_offered' } }, { status: 409, body: { error: 'already_used' } },
      { status: 409, body: { error: 'upload_in_progress' } }, { status: 409, body: { error: 'access_token_needed' } },
      { status: 429, body: { error: 'rate_limited' } },
    ];
    for (const refusal of refusals) {
      w.cloud.loginAnswers.push(() => undefined, (request) => (request.kind === 'upload' ? refusal : undefined));
      if (accessAsks(w).length) await lastAskedAgo(5 * 60_000 + 1_000);
      assert.equal((await reportCloud()).outcome, 'sent', 'a refusal never fails the report');
      const stored = (await account(ALICE.credentialId))!;
      assert.equal(stored.managed, undefined, `${refusal.status} keeps it here`);
      assert.deepEqual((await loadCredentials())[ALICE.credentialId], w.held[ALICE.credentialId]);
      const error = (refusal.body as { error: string }).error;
      // Only a signed reason is shown: a 429 is not signed, so its body is not taken at its word.
      assert.deepEqual([(await loadCloud())!.logins?.handOver?.notHanded, (await loadCloud())!.logins?.handOver?.last], [1, refusal.status === 429 ? '429' : `${refusal.status} ${error}`]);
    }
    assert.equal(uploads(w).length, refusals.length, 'tried once per cycle while offered');
    assert.match(await cloudStatus(), /handed over {4}0 of 1 offered at \S+, last not handed: 429$/m);
    // No longer offered: not tried again.
    w.cloud.loginOffer = [];
    await lastAskedAgo(5 * 60_000 + 1_000); await reportCloud();
    assert.equal(uploads(w).length, refusals.length);
    // An answer whose result is not known holds the account, as the code flow does; offered again, it goes.
    w.cloud.loginOffer = [offerOf(serverId, 'claude', ALICE.id)];
    w.cloud.loginAnswers.push(() => undefined, (request) => (request.kind === 'upload' ? { status: 500, body: {} } : undefined));
    await lastAskedAgo(5 * 60_000 + 1_000); await reportCloud();
    assert.equal((await account(ALICE.credentialId))!.managed?.uploading, true, 'held: no renewal here');
    w.cloud.loginAnswers.push(() => undefined, (request) => { if (request.kind !== 'upload') return undefined; w.cloud.loginList = [login('claude', ALICE.id, { serverId })]; w.cloud.loginOffer = []; return { status: 200, body: { accountId: serverId, version: 1 } }; });
    await lastAskedAgo(5 * 60_000 + 1_000); await reportCloud();
    assert.deepEqual([(await account(ALICE.credentialId))!.managed?.serverId, (await account(ALICE.credentialId))!.managed?.uploading], [serverId, undefined]);
  } finally { await done(w); }
});

test('an offered account whose access token ends within 2 minutes waits; once the relay renews it, it goes with that token', async () => {
  const w = await world();
  try {
    const serverId = randomUUID();
    w.cloud.loginOffer = [offerOf(serverId, 'claude', ALICE.id)];
    // 90 seconds left: nothing goes, nothing is marked, the login stays as it was.
    const ending = { ...w.held, [ALICE.credentialId]: { ...w.held[ALICE.credentialId]!, expiresAt: Date.now() + 90_000 } };
    await saveCredentials(ending);
    assert.equal((await reportCloud()).outcome, 'sent');
    assert.equal(uploads(w).length, 0, 'no upload with an access token about to end');
    assert.equal((await account(ALICE.credentialId))!.managed, undefined);
    assert.deepEqual((await loadCredentials())[ALICE.credentialId], ending[ALICE.credentialId]);
    assert.deepEqual([(await loadCloud())!.logins?.handOver?.notHanded, (await loadCloud())!.logins?.handOver?.last], [1, 'local access_expiring']);
    // No expiry stored at all counts as ending too.
    await saveCredentials({ ...w.held, [ALICE.credentialId]: { ...w.held[ALICE.credentialId]!, expiresAt: null } });
    await lastAskedAgo(5 * 60_000 + 1_000); await reportCloud();
    assert.equal(uploads(w).length, 0);
    // Renewed by the relay (a new access token, an hour left): still offered, so it goes, with that token.
    const renewed = { ...w.held, [ALICE.credentialId]: { ...w.held[ALICE.credentialId]!, accessToken: `access-${randomBytes(12).toString('hex')}`, expiresAt: Date.now() + 3_600_000 } };
    await saveCredentials(renewed);
    w.cloud.loginAnswers.push(
      () => undefined,
      (request) => { if (request.kind !== 'upload') return undefined; w.cloud.loginList = [login('claude', ALICE.id, { serverId, version: 1 })]; w.cloud.loginOffer = []; return { status: 200, body: { accountId: serverId, version: 1 } }; },
    );
    await lastAskedAgo(5 * 60_000 + 1_000); await reportCloud();
    assert.equal(uploads(w).length, 1);
    assert.deepEqual(uploads(w)[0]!.body, { auto: true, accountId: serverId, refreshToken: renewed[ALICE.credentialId]!.refreshToken, accessToken: renewed[ALICE.credentialId]!.accessToken });
    assert.equal(accessLastsForHandOver(Date.now() + 120_000 + 5_000), true);
    assert.equal(accessLastsForHandOver(Date.now() + 119_000), false);
  } finally { await done(w); }
});

test('an account held by an upload whose result was not known goes again when offered, even with its access token ending', async () => {
  const w = await world();
  try {
    const serverId = randomUUID();
    w.cloud.loginOffer = [offerOf(serverId, 'claude', ALICE.id)];
    // The first upload's result is not known: the account is held, and the relay no longer renews it.
    w.cloud.loginAnswers.push(() => undefined, (request) => (request.kind === 'upload' ? { status: 502, body: {} } : undefined));
    await reportCloud();
    assert.equal((await account(ALICE.credentialId))!.managed?.uploading, true, 'held');
    assert.equal(uploads(w)[0]!.body.accessToken, w.held[ALICE.credentialId]!.accessToken, 'the first try carried the access token');
    // Its access token runs out while it is held: it is not stuck waiting for a renewal that never
    // comes. Offered again, it goes as before, without the spent access token.
    const ending = { ...w.held, [ALICE.credentialId]: { ...w.held[ALICE.credentialId]!, expiresAt: Date.now() + 30_000 } };
    await saveCredentials(ending);
    w.cloud.loginAnswers.push(
      () => undefined,
      (request) => { if (request.kind !== 'upload') return undefined; w.cloud.loginList = [login('claude', ALICE.id, { serverId, version: 1 })]; w.cloud.loginOffer = []; return { status: 200, body: { accountId: serverId, version: 1 } }; },
    );
    await lastAskedAgo(5 * 60_000 + 1_000); await reportCloud();
    assert.equal(uploads(w).length, 2);
    assert.deepEqual(uploads(w)[1]!.body, { auto: true, accountId: serverId, refreshToken: w.held[ALICE.credentialId]!.refreshToken });
    assert.deepEqual([(await account(ALICE.credentialId))!.managed?.serverId, (await account(ALICE.credentialId))!.managed?.uploading], [serverId, undefined]);
  } finally { await done(w); }
});

test('a held account the server answers access_token_needed is released: renewed here again, it goes with a fresh access token', async () => {
  const w = await world();
  try {
    const serverId = randomUUID();
    w.cloud.loginOffer = [offerOf(serverId, 'claude', ALICE.id)];
    w.cloud.loginAnswers.push(() => undefined, (request) => (request.kind === 'upload' ? { status: 502, body: {} } : undefined));
    await reportCloud();
    assert.equal((await account(ALICE.credentialId))!.managed?.uploading, true, 'held');
    // Held with its access token ending: it goes without one, and the server answers that it needs one
    // (it has never used this refresh token). Every retry would be the same, so the hold ends here.
    await saveCredentials({ ...w.held, [ALICE.credentialId]: { ...w.held[ALICE.credentialId]!, expiresAt: Date.now() + 30_000 } });
    w.cloud.loginAnswers.push(() => undefined, (request) => (request.kind === 'upload' ? { status: 409, body: { error: 'access_token_needed' } } : undefined));
    await lastAskedAgo(5 * 60_000 + 1_000); await reportCloud();
    assert.equal(uploads(w).length, 2);
    assert.equal(uploads(w)[1]!.body.accessToken, undefined);
    assert.equal((await account(ALICE.credentialId))!.managed, undefined, 'released: the relay renews it again');
    assert.equal((await loadCredentials())[ALICE.credentialId]!.refreshToken, w.held[ALICE.credentialId]!.refreshToken, 'the refresh token stays here');
    assert.deepEqual([(await loadCloud())!.logins?.handOver?.notHanded, (await loadCloud())!.logins?.handOver?.last], [1, '409 access_token_needed']);
    // The relay renewed it: still offered, it goes with the fresh access token.
    const renewed = { ...w.held, [ALICE.credentialId]: { ...w.held[ALICE.credentialId]!, accessToken: `access-${randomBytes(12).toString('hex')}`, expiresAt: Date.now() + 3_600_000 } };
    await saveCredentials(renewed);
    w.cloud.loginAnswers.push(
      () => undefined,
      (request) => { if (request.kind !== 'upload') return undefined; w.cloud.loginList = [login('claude', ALICE.id, { serverId, version: 1 })]; w.cloud.loginOffer = []; return { status: 200, body: { accountId: serverId, version: 1 } }; },
    );
    await lastAskedAgo(5 * 60_000 + 1_000); await reportCloud();
    assert.equal(uploads(w).length, 3);
    assert.equal(uploads(w)[2]!.body.accessToken, renewed[ALICE.credentialId]!.accessToken);
    assert.deepEqual([(await account(ALICE.credentialId))!.managed?.serverId, (await account(ALICE.credentialId))!.managed?.uploading], [serverId, undefined]);
  } finally { await done(w); }
});

test('an account still keyed in the old form is never handed over; once its key moves, the offer for the new id goes', async () => {
  const w = await world();
  const lookup = rekeyIdentity.claude;
  try {
    // Erin: a company Claude login stored before the organization joined the key.
    const erin: StoredAccount = { id: 'acct-erin', provider: 'claude', label: 'erin@example.com', enabled: true, priority: null, credentialId: 'claude:erin', createdAt: created };
    const config = await loadConfig(); config.accounts.push(erin); await saveConfig(config);
    const held = { ...(await loadCredentials()), [erin.credentialId]: { accessToken: claudeToken(), refreshToken: `refresh-${randomBytes(12).toString('hex')}`, expiresAt: Date.now() + 3_600_000, accountId: 'acct-erin' } };
    await saveCredentials(held);
    resetRekeyMemory();
    // Its identity cannot be read yet: offered under its old id, nothing goes. (Dave, personal and in
    // the old form too, waits as well.)
    const serverId = randomUUID();
    w.cloud.loginOffer = [offerOf(serverId, 'claude', erin.id)];
    await reportCloud();
    assert.equal(uploads(w).length, 0);
    assert.deepEqual([(await account(erin.credentialId))!.id, (await account(erin.credentialId))!.managed], ['acct-erin', undefined]);
    assert.match(await cloudStatus(), /old-form keys {2}0 moved to the current key, 2 waiting for identity/);
    // The profile names the organization: the key moves before the next report is built, and the
    // offer for the new id goes.
    rekeyIdentity.claude = async () => ({ accountId: 'acct-erin', organizationId: 'org-7' });
    resetRekeyMemory();
    const served = login('claude', 'acct-erin:org-7', { serverId, version: 1 });
    w.cloud.loginOffer = [offerOf(serverId, 'claude', 'acct-erin:org-7')];
    w.cloud.loginAnswers.push(
      () => undefined,
      (request) => { if (request.kind !== 'upload') return undefined; w.cloud.loginList = [served]; w.cloud.loginOffer = []; return { status: 200, body: { accountId: serverId, version: 1 } }; },
    );
    await lastAskedAgo(5 * 60_000 + 1_000); await reportCloud();
    assert.equal((await account(erin.credentialId))!.id, 'acct-erin:org-7');
    assert.equal(uploads(w).length, 1);
    assert.deepEqual(uploads(w)[0]!.body, { auto: true, accountId: serverId, refreshToken: held[erin.credentialId]!.refreshToken, accessToken: held[erin.credentialId]!.accessToken });
    assert.match(await cloudStatus(), /old-form keys {2}1 moved to the current key, 1 waiting for identity/);
  } finally { rekeyIdentity.claude = lookup; await done(w); }
});

test('logins.sync asks for the list at once, whatever the five minutes say, and is answered done', async () => {
  const w = await world();
  try {
    const entry = login('codex', 'ws-new:user-7');
    w.cloud.loginList = [entry];
    await reportCloud();
    assert.equal(accessAsks(w).length, 1);
    // Within the five minutes: a plain report asks nothing.
    await reportCloud();
    assert.equal(accessAsks(w).length, 1);
    // Two syncs in one answer make one ask; the cloud's new list (and offer) are applied right away.
    const second = login('codex', 'ws-two:user-8');
    w.cloud.loginList = [entry, second];
    const [a, b] = [commandId(), commandId()];
    w.cloud.commands = [w.cloud.signSync(a, inSeconds(300)), w.cloud.signSync(b, inSeconds(300))];
    await reportCloud();
    assert.equal(accessAsks(w).length, 2);
    assert.ok(await account('codex:ws-two:user-8'));
    assert.deepEqual((await loadCloud())!.commands.filter((c) => c.id === a || c.id === b).map((c) => [c.kind, c.result, c.reason]), [['logins.sync', 'done', null], ['logins.sync', 'done', null]]);
    // The results go out with the next report; sent again before they were acknowledged, nothing runs twice.
    w.cloud.commands = [w.cloud.signSync(a, inSeconds(300))];
    await reportCloud();
    assert.equal(accessAsks(w).length, 2);
    assert.ok(w.cloud.reports.some((r) => r.text.includes(a)));
    // A bad signature, another kind on the signed line, or an expired one: nothing is asked.
    w.cloud.commands = [{ ...w.cloud.signSync(commandId(), inSeconds(300)), sig: w.cloud.signSync(commandId(), inSeconds(300)).sig },
      w.cloud.signSync(commandId(), inSeconds(300), { kind: 'collector.unlink' }), w.cloud.signSync(commandId(), inSeconds(-1))];
    await reportCloud();
    assert.equal(accessAsks(w).length, 2);
    assert.deepEqual((await loadCloud())!.commands.slice(-3).map((c) => [c.kind, c.result, c.reason]), [['logins.sync', 'rejected', 'bad_signature'], ['logins.sync', 'rejected', 'bad_signature'], ['logins.sync', 'rejected', 'expired']]);
    // A signed list the relay could not take (POST /managed refused): failed, not done.
    w.relay.managed = 500;
    w.cloud.loginList = [entry, second, login('codex', 'ws-three:user-9')];
    const d = commandId();
    w.cloud.commands = [w.cloud.signSync(d, inSeconds(300))];
    await reportCloud();
    assert.deepEqual((await loadCloud())!.commands.filter((x) => x.id === d).map((x) => [x.result, x.reason]), [['failed', 'local_error']]);
    delete w.relay.managed;
    // With no relay running there is nothing to serve the list to: failed, so it can be pressed again.
    await w.relay.close();
    const c = commandId();
    w.cloud.commands = [w.cloud.signSync(c, inSeconds(300))];
    await reportCloud();
    assert.deepEqual((await loadCloud())!.commands.filter((x) => x.id === c).map((x) => [x.result, x.reason]), [['failed', 'local_error']]);
  } finally { await done(w); }
});

test('an offered account is checked for personal and marked as being handed over in one step', async () => {
  const w = await world();
  try {
    // Dave is personal: not marked, so nothing of his is read.
    assert.equal(await markUploading(DAVE.credentialId, true, { skipPersonal: true }), null);
    assert.equal((await account(DAVE.credentialId))!.managed, undefined);
    // Alice is not: marked, and a mark as personal now meets managed.uploading (the CLI and the dashboard refuse it).
    assert.equal((await markUploading(ALICE.credentialId, true, { skipPersonal: true }))?.managed?.uploading, true);
    await markUploading(ALICE.credentialId, false);
    assert.equal((await account(ALICE.credentialId))!.managed, undefined);
  } finally { await done(w); }
});

test('a sign-in or import for a provider with a hand-over under way waits for it to end, so a new login is never sent or lost', async () => {
  const w = await world();
  try {
    const serverId = randomUUID();
    w.cloud.loginOffer = [offerOf(serverId, 'claude', ALICE.id)];
    // Another Claude account signed in while Alice's account is being handed over.
    const bob: OAuthCredential = { accessToken: `access-${randomBytes(12).toString('hex')}`, refreshToken: `refresh-${randomBytes(12).toString('hex')}`, expiresAt: Date.now() + 7_200_000, accountId: 'acct-bob', organizationId: 'org-1' };
    let importing: Promise<StoredAccount> | null = null; let landedDuring: boolean | null = null;
    w.relay.onSync = async () => {
      if (importing) return;
      importing = upsertAccount('claude', 'bob@example.com', bob, { personal: true });
      await new Promise((r) => setTimeout(r, 120));
      landedDuring = (await loadConfig()).accounts.some((a) => a.label === 'bob@example.com');
    };
    w.cloud.loginAnswers.push(() => undefined, (request) => { if (request.kind !== 'upload') return undefined; w.cloud.loginList = [login('claude', ALICE.id, { serverId })]; w.cloud.loginOffer = []; return { status: 200, body: { accountId: serverId, version: 1 } }; });
    await reportCloud();
    w.relay.onSync = undefined;
    assert.equal(landedDuring, false, 'nothing was written while the hand-over was under way');
    // The login that went is the one the PC held when the hand-over began.
    assert.equal(uploads(w)[0]!.body.refreshToken, w.held[ALICE.credentialId]!.refreshToken);
    // Once it ended, Bob's sign-in lands with its own token and personal mark: nothing of it was lost.
    const landed = await importing!;
    assert.equal(landed.ownership, 'personal');
    assert.equal((await loadCredentials())[landed.credentialId]!.refreshToken, bob.refreshToken);
  } finally { await done(w); }
});

test('a hand-over finishes only on the login that went: one replaced meanwhile keeps its token and its personal mark', async () => {
  const w = await world();
  try {
    const serverId = randomUUID();
    w.cloud.loginOffer = [offerOf(serverId, 'claude', ALICE.id)];
    // A delete is refused while it is under way.
    w.relay.onSync = async () => { if (!w.relay.onSync) return; w.relay.onSync = undefined; const { removeAccount } = await import('../src/storage.js'); assert.equal(await removeAccount(ALICE.credentialId), false); };
    const fresh = `refresh-${randomBytes(12).toString('hex')}`;
    // After the token went and before the finish, the account is replaced by a new personal login
    // (a path that wrote the files directly, as a delete and add again would).
    w.cloud.loginAnswers.push(() => undefined, (request) => {
      if (request.kind !== 'upload') return undefined;
      const config = JSON.parse(rawRead(join(w.dir, 'config.json'), 'utf8')) as TeamAIConfig;
      const credentials = JSON.parse(rawRead(join(w.dir, 'credentials.json'), 'utf8')) as Record<string, OAuthCredential>;
      const alice = config.accounts.find((a) => a.credentialId === ALICE.credentialId)!;
      delete alice.managed; alice.ownership = 'personal';
      credentials[ALICE.credentialId] = { ...credentials[ALICE.credentialId]!, refreshToken: fresh };
      writeFileSync(join(w.dir, 'config.json'), JSON.stringify(config)); writeFileSync(join(w.dir, 'credentials.json'), JSON.stringify(credentials));
      w.cloud.loginOffer = [];
      return { status: 200, body: { accountId: serverId, version: 1 } };
    });
    await reportCloud();
    assert.equal(uploads(w).length, 1);
    const stored = (await account(ALICE.credentialId))!;
    assert.deepEqual([stored.ownership, stored.managed], ['personal', undefined]);
    assert.equal((await loadCredentials())[ALICE.credentialId]!.refreshToken, fresh, 'the new login is not spent');
  } finally { await done(w); }
});

test('an offer goes only with the account it names: a row taken over by another login before the mark sends nothing', async () => {
  const w = await world();
  try {
    w.cloud.loginOffer = [offerOf(randomUUID(), 'claude', ALICE.id)];
    // While the relay is asked to stop renewing (after the choice), Alice's row now holds another organization's login.
    w.relay.onSync = async () => {
      if (!w.relay.onSync) return; w.relay.onSync = undefined;
      const config = JSON.parse(rawRead(join(w.dir, 'config.json'), 'utf8')) as TeamAIConfig;
      config.accounts.find((a) => a.credentialId === ALICE.credentialId)!.id = 'acct-alice:org-other';
      writeFileSync(join(w.dir, 'config.json'), JSON.stringify(config));
    };
    await reportCloud();
    assert.equal(uploads(w).length, 0, 'nothing is sent for a row that is no longer the offered account');
    assert.match(String((await loadCloud())!.logins?.handOver?.last), /local/);
  } finally { await done(w); }
});

// ---------------------------------------------------------------------------
// The remove list (choa 2026-12-03, "PC 에서 빼기"): `remove: [{ accountId, provider, providerAccountId }]`.

const removedOf = async () => (await loadCloud())!.logins?.removed;

test('remove takes a sign-in made on this PC off it, tokens and all, through the relay; status counts it', async () => {
  const w = await world();
  try {
    w.cloud.loginRemove = [offerOf(randomUUID(), 'claude', ALICE.id)];
    await reportCloud();
    assert.equal(await account(ALICE.credentialId), undefined);
    const credentials = await loadCredentials();
    assert.equal(credentials[ALICE.credentialId], undefined, 'its refresh and access tokens leave the disk too');
    for (const other of [CAROL, DAVE]) assert.deepEqual(credentials[other.credentialId], w.held[other.credentialId]);
    assert.ok(w.relay.calls.includes('POST /managed'), 'the relay removes it, as it alone writes the tokens');
    const removed = (await removedOf())!;
    assert.deepEqual([removed.total, removed.personalKept, typeof removed.at], [1, 0, 'string']);
    const status = await cloudStatus();
    assert.match(status, /removed by TeamAI Cloud: 1 \(last \S+\)/);
    assert.ok(!status.includes(w.held[ALICE.credentialId]!.accessToken) && !status.includes(w.held[ALICE.credentialId]!.refreshToken!) && !status.includes(ALICE.label), 'no token or address in the status');
    // Asked again with the account gone: nothing more is removed, and the count stays.
    await lastAskedAgo(5 * 60_000 + 1_000);
    await reportCloud();
    assert.equal((await removedOf())!.total, 1);
  } finally { await done(w); }
});

test('remove takes a server-managed account off too, even while the list still names it', async () => {
  const w = await world();
  try {
    const serverId = randomUUID(); const entry = login('codex', 'ws-new:user-7', { serverId });
    w.cloud.loginList = [entry];
    await reportCloud();
    assert.ok((await account('codex:ws-new:user-7'))?.managed);
    w.cloud.loginRemove = [offerOf(serverId, 'codex', 'ws-new:user-7')];
    await lastAskedAgo(5 * 60_000 + 1_000);
    await reportCloud();
    assert.equal(await account('codex:ws-new:user-7'), undefined);
    assert.equal((await loadCredentials())['codex:ws-new:user-7'], undefined);
    assert.equal((await removedOf())!.total, 1);
    // The next answer does not put it back while `remove` still names it.
    await lastAskedAgo(5 * 60_000 + 1_000);
    await reportCloud();
    assert.equal(await account('codex:ws-new:user-7'), undefined);
  } finally { await done(w); }
});

test('remove leaves an account marked personal on this PC and counts it apart', async () => {
  const w = await world();
  try {
    w.cloud.loginRemove = [offerOf(randomUUID(), 'claude', DAVE.id)];
    await reportCloud();
    assert.equal((await account(DAVE.credentialId))?.ownership, 'personal');
    assert.deepEqual((await loadCredentials())[DAVE.credentialId], w.held[DAVE.credentialId]);
    assert.equal(w.relay.calls.filter((c) => c === 'POST /managed').length, 0, 'nothing is asked of the relay');
    assert.deepEqual(await removedOf(), { total: 0, personalKept: 1 });
    assert.match(await cloudStatus(), /removed by TeamAI Cloud: 0, kept as personal: 1/);
    // The relay refuses one marked personal by the time it gets there.
    const asked = await serveManaged(Readable.from([Buffer.from(JSON.stringify({ action: 'remove', credentialId: DAVE.credentialId }))]) as unknown as IncomingMessage);
    assert.deepEqual([asked.status, asked.body], [409, { error: 'personal' }]);
    assert.ok(await account(DAVE.credentialId));
    // A server-managed account marked personal here afterwards stays too, listed or not.
    const serverId = randomUUID(); const entry = login('codex', 'ws-new:user-7', { serverId });
    w.cloud.loginList = [entry];
    await lastAskedAgo(5 * 60_000 + 1_000);
    await reportCloud();
    const config = await loadConfig(); config.accounts.find((a) => a.credentialId === 'codex:ws-new:user-7')!.ownership = 'personal'; await saveConfig(config);
    for (const list of [[entry], []]) {
      w.cloud.loginList = list; w.cloud.loginRemove = [offerOf(randomUUID(), 'claude', DAVE.id), offerOf(serverId, 'codex', 'ws-new:user-7')];
      await lastAskedAgo(5 * 60_000 + 1_000);
      await reportCloud();
      assert.ok((await loadCredentials())['codex:ws-new:user-7'], `kept while the list ${list.length ? 'names' : 'no longer names'} it`);
      assert.equal((await account('codex:ws-new:user-7'))?.ownership, 'personal');
      assert.deepEqual(await removedOf(), { total: 0, personalKept: 2 });
    }
  } finally { await done(w); }
});

test('remove waits while a hand-over or a renewal is under way, and goes on a later cycle', async () => {
  const w = await world();
  try {
    w.cloud.loginRemove = [offerOf(randomUUID(), 'claude', ALICE.id)];
    await markUploading(ALICE.credentialId, true);
    await reportCloud();
    assert.ok(await account(ALICE.credentialId), 'not during a hand-over');
    assert.equal((await removedOf())?.total ?? 0, 0);
    await markUploading(ALICE.credentialId, false);
    // A renewal under way: the relay answers busy, and the account stays.
    const busy = await serveManaged(Readable.from([Buffer.from(JSON.stringify({ action: 'remove', credentialId: ALICE.credentialId }))]) as unknown as IncomingMessage, undefined, (id) => id === ALICE.credentialId);
    assert.deepEqual([busy.status, busy.body], [409, { error: 'busy' }]);
    w.relay.managed = 409;
    await lastAskedAgo(5 * 60_000 + 1_000);
    await reportCloud();
    assert.ok(await account(ALICE.credentialId), 'not while the relay says busy');
    w.relay.managed = undefined;
    await lastAskedAgo(5 * 60_000 + 1_000);
    await reportCloud();
    assert.equal(await account(ALICE.credentialId), undefined, 'asked again, it goes');
    assert.equal((await loadCredentials())[ALICE.credentialId], undefined);
    assert.equal((await removedOf())!.total, 1);
  } finally { await done(w); }
});

test('a remove list with one malformed entry is ignored whole; the logins and drop in the same answer still apply', async () => {
  const w = await world();
  try {
    const old = login('codex', 'ws-new:user-7');
    w.cloud.loginList = [old];
    await reportCloud();
    assert.ok(await account('codex:ws-new:user-7'));
    w.cloud.loginList = [login('codex', 'ws-other:user-8')];
    w.cloud.loginRemove = [offerOf(randomUUID(), 'claude', ALICE.id), { accountId: 'not-a-uuid', provider: 'claude', providerAccountId: cloudAccountId('claude', 'acct-x') }];
    await lastAskedAgo(5 * 60_000 + 1_000);
    await reportCloud();
    assert.ok(await account(ALICE.credentialId), 'nothing is removed on a list the PC cannot read');
    assert.equal(await account('codex:ws-new:user-7'), undefined, 'the list still drops the one it stopped naming');
    assert.ok((await account('codex:ws-other:user-8'))?.managed, 'and adds the one it names');
    assert.equal(await removedOf(), undefined);
    for (const bad of ['not a list', [{ accountId: randomUUID(), provider: 'gemini', providerAccountId: randomUUID() }]]) {
      w.cloud.loginRemove = bad;
      await lastAskedAgo(5 * 60_000 + 1_000);
      await reportCloud();
      assert.ok(await account(ALICE.credentialId));
    }
  } finally { await done(w); }
});

test('remove needs the provider to match as well as the provider account id', async () => {
  const w = await world();
  try {
    w.cloud.loginRemove = [{ accountId: randomUUID(), provider: 'codex', providerAccountId: cloudAccountId('claude', ALICE.id) }];
    await reportCloud();
    assert.ok(await account(ALICE.credentialId));
    assert.deepEqual((await loadCredentials())[ALICE.credentialId], w.held[ALICE.credentialId]);
    assert.equal((await removedOf())?.total ?? 0, 0);
  } finally { await done(w); }
});

// ---------------------------------------------------------------------------
// Codex records an older import keyed by an OpenAI organization id (`org-…`) instead of the ChatGPT
// account (rekey.ts). Seen on a real PC on 2026-12-03: `org-…:user-…`, already marked checked, beside the
// server-managed copy of the same login under `<ChatGPT account>:user-…`. Every id here is made up.
const ORG = 'org-Fake0rgId0000000000000';
const CHATGPT = '7f3c2a10-1111-4222-8333-00000000c0de';
const ORG_KEY = `${ORG}:user-erin`; const CHATGPT_KEY = `${CHATGPT}:user-erin`;
const earlier = '2026-09-27T01:00:00.000Z';

// Erin's old record, as an older version stored and re-keyed it, plus (optionally) the server's copy.
async function orgKeyedErin(options: { personal?: boolean; serverCopy?: { serverId: string; token: string; expiresIso: string } } = {}): Promise<{ local: OAuthCredential; server?: OAuthCredential }> {
  const config = await loadConfig();
  config.accounts.push({ id: ORG_KEY, provider: 'codex', label: 'erin@example.com', enabled: true, priority: 1, credentialId: 'codex:erin-old', createdAt: earlier, keyChecked: earlier, rekeyedAt: earlier, ...(options.personal ? { ownership: 'personal' as const } : {}) });
  const local: OAuthCredential = { accessToken: codexToken(CHATGPT, 'user-erin'), refreshToken: `refresh-${randomBytes(12).toString('hex')}`, expiresAt: Date.now() + 3_600_000, accountId: ORG };
  const credentials: Record<string, OAuthCredential> = { ...(await loadCredentials()), 'codex:erin-old': local };
  let server: OAuthCredential | undefined;
  if (options.serverCopy) {
    const s = options.serverCopy;
    config.accounts.push({ id: CHATGPT_KEY, provider: 'codex', label: 'erin@example.com', enabled: true, priority: null, credentialId: `codex:${CHATGPT_KEY}`, createdAt: created, managed: { version: 1, serverId: s.serverId, cloudId: cloudAccountId('codex', CHATGPT_KEY), expiresAt: s.expiresIso, receivedAt: created } });
    server = { accessToken: s.token, refreshToken: null, expiresAt: Date.parse(s.expiresIso), accountId: CHATGPT, userId: 'user-erin' };
    credentials[`codex:${CHATGPT_KEY}`] = server;
  }
  await saveConfig(config); await saveCredentials(credentials);
  return { local, ...(server ? { server } : {}) };
}
// The Codex account ids the last report named.
const reportedCodexIds = (w: World): string[] => ((w.cloud.reports.at(-1)!.body.usage as { providers: { codex?: { accounts: Array<{ id: string }> } } }).providers.codex?.accounts ?? []).map((a) => a.id);

test('an organization-keyed Codex record whose corrected key the server manages is removed through the relay; the report names the server\'s account only', async () => {
  const w = await world();
  try {
    const serverId = randomUUID(); const served = login('codex', CHATGPT_KEY, { serverId });
    const { server } = await orgKeyedErin({ serverCopy: { serverId, token: served.accessToken, expiresIso: served.expiresAt } });
    w.cloud.loginList = [served];
    await reportCloud();
    assert.ok(w.relay.calls.includes('POST /managed'), 'removed by the relay, which alone writes the tokens');
    assert.equal(await account('codex:erin-old'), undefined);
    assert.equal((await loadCredentials())['codex:erin-old'], undefined, 'its tokens leave the disk too');
    // The server's copy stays as it was handed out.
    assert.equal((await account(`codex:${CHATGPT_KEY}`))?.managed?.serverId, serverId);
    assert.equal((await loadCredentials())[`codex:${CHATGPT_KEY}`]!.accessToken, server!.accessToken);
    for (const other of [CAROL, DAVE]) assert.deepEqual((await loadCredentials())[other.credentialId], w.held[other.credentialId]);
    const ids = reportedCodexIds(w);
    assert.ok(ids.includes(cloudAccountId('codex', CHATGPT_KEY)));
    assert.ok(!ids.includes(cloudAccountId('codex', ORG_KEY)), 'the organization-keyed id is not reported');
    assert.ok(!w.cloud.reports.at(-1)!.text.includes('org-'));
    // Dave (personal, Claude, old form, no profile here) waits throughout.
    assert.match(await cloudStatus(), /old-form keys {2}0 moved to the current key, 1 removed as a copy of a server-managed account, 1 waiting for identity/);
  } finally { await done(w); }
});

test('an organization-keyed copy of a server-managed account that is marked personal here stays, and the status says so', async () => {
  const w = await world();
  try {
    const serverId = randomUUID(); const served = login('codex', CHATGPT_KEY, { serverId });
    const { local } = await orgKeyedErin({ personal: true, serverCopy: { serverId, token: served.accessToken, expiresIso: served.expiresAt } });
    w.cloud.loginList = [served];
    await reportCloud();
    assert.equal(w.relay.calls.filter((c) => c === 'POST /managed').length, 0, 'nothing is asked of the relay');
    const kept = (await account('codex:erin-old'))!;
    assert.deepEqual([kept.id, kept.ownership], [ORG_KEY, 'personal']);
    assert.deepEqual((await loadCredentials())['codex:erin-old'], local);
    const status = await cloudStatus();
    assert.match(status, /old-form keys {2}1 kept because marked personal here: the same login as a server-managed account/);
    assert.ok(!status.includes('erin@example.com') && !status.includes(local.refreshToken!), 'no address or token in the status');
  } finally { await done(w); }
});

test('an organization-keyed record is never handed over, and moves, credential and all, only through a relay that makes the move', async () => {
  const w = await world();
  try {
    const { local } = await orgKeyedErin();
    // The server offers the id the old record was reported under; a relay older than `rekey` runs.
    w.cloud.loginOffer = [offerOf(randomUUID(), 'codex', ORG_KEY)];
    w.relay.managed = 400;
    await reportCloud();
    assert.equal(uploads(w).length, 0, 'the server would refuse it (account_mismatch)');
    assert.equal((await account('codex:erin-old'))!.id, ORG_KEY);
    assert.deepEqual((await loadCredentials())['codex:erin-old'], local, 'nothing is written past the relay');
    // Erin, and Dave (personal, Claude, old form, no profile here), who waits throughout.
    assert.match(await cloudStatus(), /old-form keys {2}0 moved to the current key, 2 waiting for identity/);
    // A relay that makes the move: the key and the credential's account move together.
    delete w.relay.managed; w.cloud.loginOffer = [];
    const asked = w.relay.calls.filter((c) => c === 'POST /managed').length;
    await lastAskedAgo(5 * 60_000 + 1_000); await reportCloud();
    const moved = (await account('codex:erin-old'))!;
    assert.deepEqual([moved.id, moved.priority, moved.createdAt, moved.label], [CHATGPT_KEY, 1, earlier, 'erin@example.com']);
    assert.deepEqual((await loadCredentials())['codex:erin-old'], { ...local, accountId: CHATGPT, userId: 'user-erin' });
    assert.ok(w.relay.calls.filter((c) => c === 'POST /managed').length > asked, 'moved by the relay');
    const ids = reportedCodexIds(w);
    assert.ok(ids.includes(cloudAccountId('codex', CHATGPT_KEY)) && !ids.includes(cloudAccountId('codex', ORG_KEY)));
    assert.ok(!w.cloud.reports.at(-1)!.text.includes('org-'));
    assert.match(await cloudStatus(), /old-form keys {2}1 moved to the current key, 1 waiting for identity/);
  } finally { await done(w); }
});

test('an old copy is removed only by a relay that checks again under the lock that the server\'s copy is still there; with an older relay or none answering it waits', async () => {
  const w = await world();
  try {
    const serverId = randomUUID(); const served = login('codex', CHATGPT_KEY, { serverId });
    const { local } = await orgKeyedErin({ serverCopy: { serverId, token: served.accessToken, expiresIso: served.expiresAt } });
    w.cloud.loginList = [served];
    const intact = async (why: string) => { assert.equal((await account('codex:erin-old'))?.id, ORG_KEY, why); assert.deepEqual((await loadCredentials())['codex:erin-old'], local, why); };
    // A relay older than `remove-copy` answers 400: nothing is removed.
    w.relay.managed = 400;
    await reportCloud();
    await intact('an older relay');
    // Erin, and Dave (personal, Claude, old form, no profile here), who waits throughout.
    assert.match(await cloudStatus(), /old-form keys {2}0 moved to the current key, 2 waiting for identity/);
    // No relay answering (none running, or one still starting): nothing is removed here either.
    await w.relay.close();
    await reportCloud();
    await intact('no relay answering');
    // The relay's own check, with the files as they are when it takes the lock: the server's copy gone
    // since the collector decided, and the record stays, the only login left.
    const withCopy = await readFile(paths().config, 'utf8');
    const config = await loadConfig(); config.accounts = config.accounts.filter((a) => a.credentialId !== `codex:${CHATGPT_KEY}`); await saveConfig(config);
    // The relay holds the record's renewals first (`leave`), while its files are still all there.
    const left: string[] = [];
    const ask = () => serveManaged(Readable.from([Buffer.from(JSON.stringify({ action: 'remove-copy', credentialId: 'codex:erin-old' }))]) as unknown as IncomingMessage, undefined, undefined,
      async (credentialId) => { left.push(credentialId); assert.ok((await loadCredentials())[credentialId], 'held before anything is removed'); });
    const refused = await ask();
    assert.deepEqual([refused.status, refused.body], [409, { error: 'changed' }]);
    await intact('the server\'s copy is gone');
    // With the server's copy there, it goes, tokens and all; a personal mark is refused like `remove`.
    await writeFile(paths().config, withCopy);
    const removed = await ask();
    assert.deepEqual([removed.status, removed.body], [200, { removed: true }]);
    assert.equal(await account('codex:erin-old'), undefined);
    assert.equal((await loadCredentials())['codex:erin-old'], undefined);
    assert.ok((await account(`codex:${CHATGPT_KEY}`))?.managed);
    assert.deepEqual(left, ['codex:erin-old', 'codex:erin-old']);
  } finally { await done(w); }
});
