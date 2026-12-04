import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cloudStatus, linkCloud, loadCloud, nextReportIn, reportCloud, runCloudLoop, unlinkCloud, type ReportSummary } from '../src/cloud.js';
import { cloudAccountId, cloudOrigin, eventProblem, parseRegistration } from '../src/cloud-protocol.js';
import { defaultConfig, loadConfig, paths, saveConfig, withConfigLock } from '../src/storage.js';
import { buildUsageReport, type UsageReport } from '../src/usage.js';
import type { PersistedState, StoredAccount, SubscriptionProfile, TeamAIConfig } from '../src/types.js';
import { commandId, fakeCloud, fakeRelay, inSeconds, serverKeyPair, type FakeCloud, type FakeRelay } from './cloud-fake.js';
import { rekeyIdentity } from '../src/rekey.js';
// A report moves old-form keys first (rekey.ts); no test asks the real Claude profile endpoint.
rekeyIdentity.claude = async () => null;

const NOW = Date.now();
const created = '2026-11-01T00:00:00.000Z';
const ACCOUNTS: StoredAccount[] = [
  { id: 'a1b2c3d4-0000-4000-8000-000000000001:0f0f0f0f-0000-4000-8000-000000000002', provider: 'claude', label: 'alice@example.com', enabled: true, priority: null, credentialId: 'claude:alice', createdAt: created, loggedInAt: '2026-11-20T01:02:03.000Z' },
  { id: 'ws-shared:user-1', provider: 'codex', label: 'bob@example.com', enabled: true, priority: null, credentialId: 'codex:bob', createdAt: created, ownership: 'personal' },
  { id: 'ws-shared:user-2', provider: 'codex', label: 'carol@example.com', enabled: true, priority: null, credentialId: 'codex:carol', createdAt: created },
  { id: 'grok-user', provider: 'grok', label: 'dave@example.com', enabled: true, priority: null, credentialId: 'grok:dave', createdAt: created },
];
const [ALICE, BOB, CAROL] = ACCOUNTS as [StoredAccount, StoredAccount, StoredAccount, StoredAccount];
const STATE: PersistedState = { version: 1, accounts: {
  'claude:alice': { usage: 0.5, resetsAt: NOW + 86_400_000, windows: { '7d': { usage: 0.5, resetsAt: NOW + 86_400_000 }, '7d_oi': { usage: 0.25, resetsAt: NOW + 86_400_000 } }, profile: { status: 'active', createdAt: null, rateLimitTier: 'default_claude_max_20x', orgType: null, hasClaudeMax: true, hasClaudePro: null, fetchedAt: NOW }, cooldownUntil: null, lastUsed: null, error: null },
  'codex:bob': { usage: 0.2, resetsAt: NOW + 3_600_000, windows: { primary: { usage: 0.2, resetsAt: NOW + 3_600_000, minutes: 300 }, secondary: { usage: 0.4, resetsAt: NOW + 5 * 86_400_000, minutes: 10_080 } }, cooldownUntil: null, lastUsed: null, error: null },
} };
const TOKEN = `tai-${randomBytes(24).toString('base64url')}`;

interface World { dir: string; relay: FakeRelay; cloud: FakeCloud; secrets: string[]; config: TeamAIConfig }

async function freePort(): Promise<number> {
  const probe = createServer(); await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const address = probe.address(); assert(address && typeof address !== 'string');
  await new Promise<void>((resolve) => probe.close(() => resolve())); return address.port;
}

// A sandboxed TeamAI home with made-up accounts, tokens and state, a fake
// relay on its control port, and a fake cloud server. Nothing here is real.
async function world(options: { relay?: boolean; link?: boolean } = {}): Promise<World> {
  const dir = await mkdtemp(join(tmpdir(), 'teamai-cloud-')); process.env.TEAMAI_HOME = dir;
  const relay = await fakeRelay(dir, TOKEN);
  const config: TeamAIConfig = { ...defaultConfig(), proxy: { ...defaultConfig().proxy, clientToken: TOKEN, controlPort: options.relay === false ? await freePort() : relay.port }, accounts: ACCOUNTS.map((a) => ({ ...a })) };
  await writeFile(join(dir, 'config.json'), JSON.stringify(config));
  const secrets: string[] = [];
  const credentials = Object.fromEntries(ACCOUNTS.map((a) => {
    const access = `sk-ant-oat01-${randomBytes(30).toString('base64url')}`; const refresh = `sk-ant-ort01-${randomBytes(30).toString('base64url')}`; secrets.push(access, refresh);
    return [a.credentialId, { accessToken: access, refreshToken: refresh, expiresAt: NOW + 7_200_000, accountId: a.id.split(':')[0] }];
  }));
  await writeFile(join(dir, 'credentials.json'), JSON.stringify(credentials));
  await writeFile(join(dir, 'state.json'), JSON.stringify(STATE));
  const cloud = await fakeCloud();
  secrets.push(cloud.registration.split('.')[0]!.replaceAll('-', '').slice(4));
  if (options.link !== false) await linkCloud(cloud.registration, cloud.url);
  return { dir, relay, cloud, secrets, config };
}
async function done(w: World): Promise<void> { await w.relay.close(); await w.cloud.close(); }

// A live /usage?redact=none answer as a current relay gives it, with fields the report must never carry.
function liveUsage(w: World, state: PersistedState = STATE, now?: number): UsageReport {
  const report = buildUsageReport(w.config, state, { source: 'live', level: 'none', live: [], now, tokens: ACCOUNTS.map((a) => ({ credentialId: a.credentialId, tokenExpiresAt: NOW + 7_200_000, legacyLoggedInAt: null })) });
  const alice = report.providers.claude.accounts[0] as unknown as Record<string, unknown>;
  alice.accessToken = w.secrets[0]; alice.credential = { refreshToken: w.secrets[1] };
  return report;
}

const signal = (id: number, account: StoredAccount, kind: string, detail?: Record<string, unknown>) => ({ id, at: new Date(NOW - 60_000 + id).toISOString(), kind, provider: account.provider, account: account.id, ...(detail ? { detail } : {}) });

test('account ids are derived UUIDs: stable per provider and TeamAI key, never the raw account id', () => {
  const expected = (provider: string, key: string): string => {
    const b = createHash('sha256').update(`teamai-cloud-account-v1\n${provider}\n${key}`).digest().subarray(0, 16);
    b[6] = (b[6]! & 0x0f) | 0x80; b[8] = (b[8]! & 0x3f) | 0x80; const h = b.toString('hex');
    return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
  };
  // Fixed vectors, so the derivation never changes under a device that already reported.
  assert.equal(cloudAccountId('claude', 'acct:org'), 'e0833722-8008-8d88-9c71-b5cddecf5feb');
  assert.equal(cloudAccountId('codex', 'ws-shared:user-1'), '13567b30-a70d-8664-a123-938d46028196');
  for (const [provider, key] of [['claude', 'acct:org'], ['codex', 'ws-shared:user-1'], ['codex', 'ws-shared:user-2'], ['claude', ALICE.id]] as const) {
    const id = cloudAccountId(provider, key);
    assert.equal(id, expected(provider, key));
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, 'version 8, RFC 4122 variant');
  }
  assert.notEqual(cloudAccountId('codex', 'ws-shared:user-1'), cloudAccountId('codex', 'ws-shared:user-2'), 'two members of one workspace stay apart');
  assert.notEqual(cloudAccountId('claude', 'x'), cloudAccountId('codex', 'x'), 'the provider is part of the id');
  assert.equal(cloudAccountId('claude', 'acct:org'), cloudAccountId('claude', 'acct:org'), 'the same account on another machine gets the same id');
});

test('--url takes https anywhere and plain http only for a loopback server', async () => {
  assert.equal(cloudOrigin('https://teamai.example.com'), 'https://teamai.example.com');
  assert.equal(cloudOrigin('https://teamai.example.com/'), 'https://teamai.example.com');
  assert.equal(cloudOrigin('http://127.0.0.1:5180'), 'http://127.0.0.1:5180');
  assert.equal(cloudOrigin('http://localhost:8180'), 'http://localhost:8180');
  assert.equal(cloudOrigin('http://[::1]:8180'), 'http://[::1]:8180');
  for (const bad of ['http://teamai.example.com', 'http://10.0.0.5:8180', 'http://127.0.0.1.example.com', 'ftp://teamai.example.com', 'https://teamai.example.com/api', 'https://u:p@teamai.example.com', 'teamai.example.com']) {
    assert.throws(() => cloudOrigin(bad), /--url/, bad);
  }
  const w = await world({ link: false });
  try {
    await assert.rejects(linkCloud(w.cloud.registration, 'http://teamai.example.com'), /https/);
    assert.equal(w.cloud.enrollRequests.length, 0, 'refused before anything is sent');
    assert.equal(await loadCloud(), null);
  } finally { await done(w); }
});

test('enrollment pins the server key, shows the device fingerprint and keeps no code secret', async () => {
  const w = await world({ link: false });
  try {
    assert.equal(parseRegistration('not a code'), null);
    const linked = await linkCloud(w.cloud.registration, w.cloud.url);
    assert.equal(linked.machineName, 'test-mbp (dev)'); assert.equal(linked.collectorId, w.cloud.collectorId);
    const store = await loadCloud(); assert(store);
    assert.equal(store.serverFingerprint, w.cloud.key.fingerprint);
    assert.equal(store.pending, undefined, 'the enrollment string is gone once linked');
    const text = await readFile(paths().cloud, 'utf8');
    assert.equal(text.includes(w.secrets.at(-1)!), false, 'the code secret is not kept');
    if (process.platform !== 'win32') assert.equal((await stat(paths().cloud)).mode & 0o777, 0o600);
    const device = createHash('sha256').update(Buffer.from(store.publicKey, 'base64url')).digest('hex').slice(0, 20);
    assert.equal(linked.fingerprint.replaceAll(' ', ''), device);
    const status = await cloudStatus();
    assert.match(status, new RegExp(device.match(/.{4}/g)!.join(' ')));
    assert.equal(status.includes(store.privateKey), false);
    await assert.rejects(linkCloud(w.cloud.registration, w.cloud.url), /already linked/);
  } finally { await done(w); }
});

test('an enrollment answer with another server key, or a wrong HMAC, is not trusted and leaves nothing behind', async () => {
  for (const mode of ['other-key', 'bad-mac'] as const) {
    const w = await world({ link: false });
    try {
      w.cloud.enrollMode = mode;
      await assert.rejects(linkCloud(w.cloud.registration, w.cloud.url), /did not verify/);
      assert.equal(await loadCloud(), null, `${mode}: the enrollment data is deleted`);
    } finally { await done(w); }
  }
});

test('a lost enrollment answer is fetched again with the same key', async () => {
  const w = await world({ link: false });
  try {
    w.cloud.enrollMode = 503;
    await assert.rejects(linkCloud(w.cloud.registration, w.cloud.url), /HTTP 503/);
    const pending = await loadCloud(); assert.equal(pending?.pending, w.cloud.registration, 'key and string kept for a retry');
    w.cloud.enrollMode = 'ok';
    await linkCloud(w.cloud.registration, w.cloud.url);
    assert.equal(w.cloud.enrollRequests.length, 2);
    assert.equal(w.cloud.enrollRequests[0]!.publicKey, w.cloud.enrollRequests[1]!.publicKey, 'the retry sends the same public key');
  } finally { await done(w); }
});

test('a live report carries accounts, token times and events, and never a credential', async () => {
  const w = await world();
  try {
    w.relay.usage = liveUsage(w);
    w.relay.events = { next: 2, events: [signal(1, ALICE, 'refresh.refused', { status: 400 }), signal(2, BOB, 'quota.rejected', { window: '5h', status: 429 })] };
    const sent = await reportCloud();
    assert.equal(sent.outcome, 'sent'); assert.equal(sent.live, true);
    const report = w.cloud.reports[0]!;
    for (const secret of w.secrets) assert.equal(report.text.includes(secret), false, 'no token, refresh token or code secret in the body');
    assert.doesNotMatch(report.text, /accessToken|refreshToken|credential|"sk-/);
    const usage = report.body.usage as { source: string; providers: Record<string, { summary: unknown; accounts: Array<Record<string, unknown>> }> };
    assert.equal(usage.source, 'live');
    assert.deepEqual(Object.keys(usage.providers), ['claude', 'codex'], 'grok is not a cloud provider');
    const [alice] = usage.providers.claude!.accounts; const [bob, carol] = usage.providers.codex!.accounts;
    assert.equal(alice!.id, cloudAccountId('claude', ALICE.id)); assert.equal(alice!.label, 'alice@example.com', 'the admin-only dashboard gets a company address unmasked');
    assert.equal(bob!.label, '•••@ex•••••.com', 'a personal account stays masked'); assert.equal(carol!.label, 'carol@example.com');
    assert.equal(report.text.includes('bob@example.com'), false, 'the personal address never leaves');
    assert.deepEqual(Object.keys(alice!.windows as object), ['7d', '7d_oi']);
    assert.deepEqual(Object.keys(bob!.windows as object), ['5h', '7d'], 'Codex windows are named by their span');
    assert.equal(bob!.ownership, 'personal'); assert.equal(carol!.ownership, 'company');
    assert.notEqual(bob!.id, carol!.id);
    assert.deepEqual(usage.providers.codex!.summary, { accounts: 2, enabled: 2, available: 2 });
    const tokens = report.body.tokens as Array<Record<string, unknown>>;
    assert.deepEqual(tokens[0], { provider: 'claude', id: alice!.id, expiresAt: new Date(NOW + 7_200_000).toISOString(), loggedInAt: ALICE.loggedInAt, refreshExpiresAt: null });
    assert.equal(report.body.schema, 2);
    assert.deepEqual(report.body.events.map((e) => [e.kind, e.provider, e.accountId]), [['refresh.refused', 'claude', alice!.id], ['quota.rejected', 'codex', bob!.id]]);
    assert.ok(report.body.events[0]!.seq >= NOW && report.body.events[1]!.seq > report.body.events[0]!.seq, 'time-based, rising event numbers');
    // Acknowledged: the next report carries none of them again, and the relay's events are not read twice.
    await reportCloud();
    assert.deepEqual(w.cloud.reports[1]!.body.events, []);
    assert.ok(w.cloud.reports[1]!.body.seq > report.body.seq);
  } finally { await done(w); }
});

test('with a relay older than /usage the report comes from state.json, token times left out', async () => {
  const w = await world();
  try {
    const sent = await reportCloud();
    assert.equal(sent.live, false);
    const body = w.cloud.reports[0]!.body;
    assert.equal((body.usage as { source: string }).source, 'state');
    assert.deepEqual(body.relay, { version: JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version, healthy: true });
    const tokens = body.tokens as Array<Record<string, unknown>>;
    assert.equal('expiresAt' in tokens[0]!, false, 'only the relay knows the expiry: not measured');
    assert.equal(tokens[0]!.loggedInAt, ALICE.loggedInAt, 'the login time is in config.json');
    for (const secret of w.secrets) assert.equal(w.cloud.reports[0]!.text.includes(secret), false);
    assert.ok(w.relay.calls.includes('GET /usage?redact=none'));
    // Built from the files at the same level: a company address unmasked, a personal one masked here, the optional fields as config.json and state.json hold them.
    const providers = (body.usage as { providers: Record<string, { accounts: Array<Record<string, unknown>> }> }).providers;
    const alice = providers.claude!.accounts[0]!;
    assert.equal(alice.label, ALICE.label); assert.equal(providers.codex!.accounts[0]!.label, '•••@ex•••••.com');
    assert.equal(w.cloud.reports[0]!.text.includes(BOB.label), false);
    assert.deepEqual([alice.priority, alice.fableOnly, alice.measuredAt, alice.resetTickets, alice.cooldownReason, alice.measureError], [null, false, null, null, null, null]);
  } finally { await done(w); }
});

test('model usage rows ride the report; only the closed keys the signed answer confirms go back to the relay', async () => {
  const w = await world();
  try {
    const alice = cloudAccountId('claude', ALICE.id); const carol = cloudAccountId('codex', CAROL.id);
    const row = (accountId: string, provider: string, model: string, hour: string, closed: boolean) => ({ provider, accountId, model, hour, closed, requests: 3, unmeasuredRequests: 1, inputTokens: 10, outputTokens: 4, cacheReadTokens: 2, cacheWriteTokens: provider === 'codex' ? null : 0 });
    const closed = row(alice, 'claude', 'claude-sonnet-4-5', '2026-12-04T09:00:00.000Z', true);
    const open = row(carol, 'codex', 'gpt-5-codex', '2026-12-04T10:00:00.000Z', false);
    // One row out of range never leaves: requests 0.
    w.relay.modelUsage = [closed, open, { ...closed, model: 'claude-opus-4-1', requests: 0 }];
    await reportCloud();
    const sent = w.cloud.reports[0]!.body.modelUsage as Array<Record<string, unknown>>;
    assert.deepEqual(sent, [closed, open]);
    for (const secret of w.secrets) assert.equal(w.cloud.reports[0]!.text.includes(secret), false);
    assert.deepEqual(w.relay.acks, [{ rows: [{ provider: 'claude', accountId: alice, model: 'claude-sonnet-4-5', hour: '2026-12-04T09:00:00.000Z' }] }], 'the open row is not handed back');
    // An answer naming a key this report did not carry, or an open row, hands nothing back.
    w.cloud.answers.push(() => ({ status: 200, body: { seqAccepted: true, eventsAckedTo: 0, eventsRenumber: [], commandResultsAcked: [], commands: [], modelUsageAck: [{ provider: 'codex', accountId: carol, model: 'gpt-5-codex', hour: open.hour }, { provider: 'claude', accountId: alice, model: 'nope', hour: closed.hour }] } }));
    await reportCloud();
    assert.equal(w.relay.acks.length, 1);
    // An unsigned answer is not believed: nothing goes back.
    w.cloud.answers.push((report) => ({ status: 200, signature: 'none', body: { seqAccepted: true, eventsAckedTo: 0, eventsRenumber: [], commandResultsAcked: [], commands: [], modelUsageAck: (report.body.modelUsage as Array<Record<string, unknown>>).map(({ provider, accountId, model, hour }) => ({ provider, accountId, model, hour })) } }));
    assert.equal((await reportCloud()).outcome, 'unverified');
    assert.equal(w.relay.acks.length, 1);
    // A relay older than /model-usage: the report carries no field at all.
    w.relay.modelUsage = null;
    await reportCloud();
    assert.equal('modelUsage' in w.cloud.reports.at(-1)!.body, false);
  } finally { await done(w); }
});

test('with no relay running the report still goes, marked unhealthy', async () => {
  const w = await world({ relay: false });
  try {
    await reportCloud();
    assert.deepEqual((w.cloud.reports[0]!.body.relay as { healthy: boolean }).healthy, false);
    assert.equal((w.cloud.reports[0]!.body.usage as { source: string }).source, 'state');
  } finally { await done(w); }
});

type SentUsage = { providers: Record<string, { accounts: Array<Record<string, unknown>> }> };
const sentUsage = (w: World): SentUsage => w.cloud.reports.at(-1)!.body.usage as SentUsage;

test('the report names each account by its full address; a key-shaped, over-long or control-character label is left out', async () => {
  const w = await world();
  try {
    const key = `Ab3${randomBytes(30).toString('base64url')}`;
    const cases: Array<[string, boolean]> = [
      ['someone@example.com', true],
      // A run of 45 lower-case letters and digits: addresses have no upper case, so the whole-body key-shape check lets it through.
      ['first.last.engineeringteam0123456789averylongmailboxname@mail.subsidiary.example.com', true],
      [`${'m'.repeat(64)}@${'n'.repeat(63)}.${'p'.repeat(63)}.${'q'.repeat(57)}.com`, true],
      [`${'m'.repeat(64)}@${'n'.repeat(63)}.${'p'.repeat(63)}.${'q'.repeat(58)}.com`, false],
      [key, false],
      [`bell${String.fromCharCode(7)}@example.com`, false],
    ];
    assert.equal(cases[2]![0].length, 254); assert.equal(cases[3]![0].length, 255);
    for (const [label, kept] of cases) {
      const usage = liveUsage(w); usage.providers.codex.accounts[1]!.label = label; w.relay.usage = usage;
      assert.equal((await reportCloud()).outcome, 'sent', `the report goes either way (${label.length} chars)`);
      const carol = sentUsage(w).providers.codex!.accounts[1]!;
      assert.equal(carol.label, kept ? label : undefined, `${label.length} chars ${kept ? 'kept' : 'left out'}`);
      assert.equal(carol.id, cloudAccountId('codex', CAROL.id), 'the account still goes, by its id');
    }
    assert.equal(w.cloud.reports.some((r) => r.text.includes(key)), false, 'a key-shaped label never leaves');
  } finally { await done(w); }
});

test('a personal account stays masked: its label as the partial level masks it, and every address in its error and reasons; a company account goes unmasked', async () => {
  const w = await world();
  try {
    const usage = liveUsage(w);
    const [alice] = usage.providers.claude.accounts; const [bob, carol] = usage.providers.codex.accounts;
    const texts = (address: string) => ({ error: `token refresh failed: ${address} refused`, cooldownReason: `quota for ${address}`, measureError: `403 for ${address} and other.person@example.org` });
    Object.assign(bob!, { ownership: 'company', priority: 0, measuredAt: '2026-12-01T01:02:03.000Z', resetTickets: null, ...texts(BOB.label) });
    Object.assign(carol!, texts(CAROL.label));
    // A company account's reason naming personal accounts: theirs are masked, its own is not.
    carol!.cooldownReason = `shared limit with ${BOB.label}, BOB@EXAMPLE.COM and erin@example.com, not ${CAROL.label}`;
    // An account config.json does not have: the relay's ownership decides. One personal, one long enough that the old masked-label rule drops it.
    usage.providers.codex.accounts.push(
      { ...carol!, id: 'ws-shared:user-9', label: 'erin@example.com', ownership: 'personal', ...texts('erin@example.com') },
      { ...carol!, id: 'ws-shared:user-10', label: `${'m'.repeat(80)}@${'n'.repeat(60)}.com`, ownership: 'personal' },
      { ...carol!, id: 'ws-shared:user-11', label: 'Private Erin', ownership: 'personal', error: 'refresh refused for Private Erin' },
    );
    Object.assign(alice!, texts(ALICE.label));
    w.relay.usage = usage;
    await reportCloud();
    const report = w.cloud.reports.at(-1)!; const sent = sentUsage(w).providers;
    const [a] = sent.claude!.accounts; const [b, c, e, long] = sent.codex!.accounts;
    // Bob is personal in config.json: that wins over the relay's word, as for the ownership field itself.
    assert.equal(b!.ownership, 'personal');
    assert.deepEqual([b!.label, b!.error, b!.cooldownReason, b!.measureError], ['•••@ex•••••.com', 'token refresh failed: •••@ex•••••.com refused', 'quota for •••@ex•••••.com', '403 for •••@ex•••••.com and ot•••••••••n@ex•••••.org']);
    assert.deepEqual([b!.priority, b!.measuredAt, b!.resetTickets], [0, '2026-12-01T01:02:03.000Z', null], 'the optional fields go for a personal account too');
    assert.deepEqual([e!.ownership, e!.label, e!.error], ['personal', 'er•n@ex•••••.com', 'token refresh failed: er•n@ex•••••.com refused']);
    assert.equal(long!.ownership, 'personal'); assert.equal('label' in long!, false, 'a masked label over 128 characters is left out, as today');
    for (const account of [a!, c!]) assert.equal(account.ownership, 'company');
    assert.deepEqual([a!.label, a!.error, c!.label, c!.measureError], [ALICE.label, `token refresh failed: ${ALICE.label} refused`, CAROL.label, `403 for ${CAROL.label} and ot•••••••••n@ex•••••.org`]);
    assert.equal(c!.cooldownReason, `shared limit with •••@ex•••••.com, •••@EX•••••.COM and er•n@ex•••••.com, not ${CAROL.label}`, 'a personal address inside a company account\'s text is masked, whatever its case');
    assert.equal(report.text.includes('Private Erin'), false, 'a personal label the relay alone holds is masked in its own texts too');
    for (const address of [BOB.label, 'BOB@EXAMPLE.COM', 'erin@example.com', 'other.person@example.org', 'm'.repeat(80)]) assert.equal(report.text.includes(address), false, 'no personal address anywhere in the body');
  } finally { await done(w); }
});

test('priority, fable-only, reset tickets, the measuring time and the two reasons go when the relay gives them: as they are, nulled or left out', async () => {
  const w = await world();
  try {
    // fable-only is config.json's: GET /usage does not carry it.
    await withConfigLock(async () => { const config = await loadConfig(); config.accounts[0]!.fableOnly = true; await saveConfig(config); });
    const tickets = { general: 2, fable: 1, nextExpiry: '2026-12-20T00:00:00.000Z', readAt: '2026-12-01T00:00:00.000Z', stale: false };
    const usage = liveUsage(w);
    const [alice] = usage.providers.claude.accounts; const [bob, carol] = usage.providers.codex.accounts;
    Object.assign(alice!, { priority: 3, measuredAt: '2026-12-01T01:02:03.000Z', resetTickets: tickets, cooldownReason: 'quota', measureError: '403' });
    // A relay older than these fields gives none of them.
    for (const name of ['priority', 'measuredAt', 'resetTickets', 'cooldownReason', 'measureError']) delete (bob as unknown as Record<string, unknown>)[name];
    // An account the relay still holds and config.json no longer has: fable-only only when the relay says so.
    usage.providers.codex.accounts.push({ ...carol!, id: 'ws-shared:user-9', label: 'erin@example.com' }, { ...carol!, id: 'ws-shared:user-10', label: 'frank@example.com', fableOnly: true } as never);
    w.relay.usage = usage;
    await reportCloud();
    const sent = sentUsage(w).providers;
    const [a] = sent.claude!.accounts; const [b, c, e, f] = sent.codex!.accounts;
    assert.deepEqual([a!.priority, a!.fableOnly, a!.measuredAt, a!.resetTickets, a!.cooldownReason, a!.measureError], [3, true, '2026-12-01T01:02:03.000Z', tickets, 'quota', '403']);
    for (const name of ['priority', 'measuredAt', 'resetTickets', 'cooldownReason', 'measureError']) assert.equal(name in b!, false, `${name}: not given, left out`);
    assert.equal(b!.fableOnly, false, 'config.json has it off');
    assert.deepEqual([c!.priority, c!.measuredAt, c!.resetTickets, c!.cooldownReason, c!.measureError], [null, null, null, null, null], 'null where the relay says null (priority null is auto)');
    assert.equal('fableOnly' in e!, false); assert.equal(f!.fableOnly, true);

    // One field at a time on Carol: what the relay gives, and what the report carries (undefined: left out).
    const secret = w.secrets[0]!; const key = `Ab3${randomBytes(30).toString('base64url')}`;
    const cases: Array<[string, unknown, unknown]> = [
      ['priority', 0, 0], ['priority', 1, 1], ['priority', 9999, 9999], ['priority', -1, undefined], ['priority', 10_000, undefined], ['priority', 2.5, undefined], ['priority', '3', undefined],
      ['resetTickets', { general: 1000, fable: 0, nextExpiry: 'soon', readAt: '2026-12-01T00:00:00Z', stale: true, token: secret }, { general: 1000, fable: 0, nextExpiry: null, readAt: '2026-12-01T00:00:00.000Z', stale: true }],
      ['resetTickets', { general: -1, fable: 0, nextExpiry: null, readAt: null, stale: false }, undefined], ['resetTickets', { general: 1, fable: 1001, nextExpiry: null, readAt: null, stale: false }, undefined],
      ['resetTickets', { general: 1, fable: 1, nextExpiry: null, readAt: null, stale: 'no' }, undefined], ['resetTickets', 'none', undefined],
      ['measuredAt', '2026-12-01T01:02:03Z', '2026-12-01T01:02:03.000Z'], ['measuredAt', 'yesterday', null], ['measuredAt', 12_345, null],
      ['cooldownReason', 'network', 'network'], ['cooldownReason', key, null], ['cooldownReason', `a${String.fromCharCode(10)}b`, null], ['cooldownReason', 7, null], ['cooldownReason', 'x'.repeat(300), 'x'.repeat(200)],
      ['measureError', 'timeout', 'timeout'], ['measureError', key, null], ['measureError', 'm'.repeat(201), 'm'.repeat(200)],
    ];
    for (const [name, given, carried] of cases) {
      const next = liveUsage(w); (next.providers.codex.accounts[1] as unknown as Record<string, unknown>)[name] = given; w.relay.usage = next;
      assert.equal((await reportCloud()).outcome, 'sent');
      const account = sentUsage(w).providers.codex!.accounts[1]!;
      if (carried === undefined) assert.equal(name in account, false, `${name} ${JSON.stringify(given)}: left out`);
      else assert.deepEqual(account[name], carried, `${name} ${JSON.stringify(given)}`);
    }
    assert.equal(w.cloud.reports.some((r) => r.text.includes(secret) || r.text.includes(key)), false, 'nothing rides along in the tickets, nothing key-shaped in a reason');
  } finally { await done(w); }
});

// The renewal guess (plan D-370, B-050): a calendar date the usage report carries for a Claude account
// in good standing with a creation date. Dates are built from local parts at noon, so the tests hold
// in any time zone.
const at = (year: number, month: number, day: number): Date => new Date(year, month - 1, day, 12);
const localDate = (date: Date): string => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
// The fixture state with Alice's (Claude) and Bob's (Codex) profiles as given.
function stateWithProfiles(alice: Partial<SubscriptionProfile>, bob?: Partial<SubscriptionProfile>): PersistedState {
  const profile = (base: SubscriptionProfile | null | undefined, given: Partial<SubscriptionProfile>): SubscriptionProfile => ({ status: 'active', createdAt: null, rateLimitTier: null, orgType: null, hasClaudeMax: null, hasClaudePro: null, fetchedAt: NOW, ...base, ...given });
  return { ...STATE, accounts: { ...STATE.accounts, 'claude:alice': { ...STATE.accounts['claude:alice']!, profile: profile(STATE.accounts['claude:alice']!.profile, alice) }, ...(bob ? { 'codex:bob': { ...STATE.accounts['codex:bob']!, profile: profile(null, bob) } } : {}) } };
}

test('the renewal guess goes as a YYYY-MM-DD for a Claude account in good standing with a creation date, and is left out otherwise', async () => {
  const w = await world();
  try {
    const guessFor = async (alice: Partial<SubscriptionProfile>, now: Date, bob?: Partial<SubscriptionProfile>) => {
      w.relay.usage = liveUsage(w, stateWithProfiles(alice, bob), now.getTime());
      assert.equal((await reportCloud()).outcome, 'sent');
      const sent = sentUsage(w).providers; const claude = sent.claude!.accounts[0]!;
      for (const account of sent.codex!.accounts) assert.equal('renewalGuess' in account, false, 'only a Claude account has a guess');
      return 'renewalGuess' in claude ? claude.renewalGuess : undefined;
    };
    const created = at(2026, 10, 15).toISOString();
    assert.equal(await guessFor({ createdAt: created }, at(2026, 12, 1)), '2026-12-15');
    assert.equal(await guessFor({ createdAt: created }, at(2026, 12, 16)), '2027-01-15', 'the year rolls over');
    assert.equal(await guessFor({ createdAt: at(2026, 8, 31).toISOString() }, at(2027, 2, 10)), '2027-02-28', 'created on the 31st: clamped to the end of February');
    assert.equal(await guessFor({ createdAt: at(2026, 8, 31).toISOString() }, at(2026, 11, 5)), '2026-11-30');
    assert.equal(await guessFor({ createdAt: created, status: 'trialing' }, at(2026, 12, 1)), '2026-12-15');
    // No guess: an unhealthy status, no creation date, one that does not parse. A Codex account with a creation date has none either.
    assert.equal(await guessFor({ createdAt: created, status: 'past_due' }, at(2026, 12, 1)), undefined);
    assert.equal(await guessFor({ createdAt: null }, at(2026, 12, 1)), undefined);
    assert.equal(await guessFor({ createdAt: 'not a date' }, at(2026, 12, 1)), undefined);
    assert.equal(await guessFor({ createdAt: created }, at(2026, 12, 1), { createdAt: created }), '2026-12-15');
  } finally { await done(w); }
});

test('the renewal guess is a date for a personal account too: its label stays masked and no address comes with it', async () => {
  const w = await world();
  try {
    await withConfigLock(async () => { const config = await loadConfig(); config.accounts[0]!.ownership = 'personal'; await saveConfig(config); });
    w.relay.usage = liveUsage(w, stateWithProfiles({ createdAt: at(2026, 10, 15).toISOString() }), at(2026, 12, 1).getTime());
    await reportCloud();
    const alice = sentUsage(w).providers.claude!.accounts[0]!;
    assert.equal(alice.ownership, 'personal'); assert.equal(alice.label, 'al••e@ex•••••.com');
    assert.equal(alice.renewalGuess, '2026-12-15');
    assert.equal(w.cloud.reports.at(-1)!.text.includes(ALICE.label), false);
  } finally { await done(w); }
});

test('with no relay running the renewal guess is built from state.json, as teamai usage does', async () => {
  const w = await world({ relay: false });
  try {
    const today = new Date(); const createdToday = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12).toISOString();
    await writeFile(join(w.dir, 'state.json'), JSON.stringify(stateWithProfiles({ createdAt: createdToday })));
    const before = localDate(new Date()); await reportCloud(); const after = localDate(new Date());
    assert.ok([before, after].includes(sentUsage(w).providers.claude!.accounts[0]!.renewalGuess as string), 'created today: renews today (the same day of the month)');
  } finally { await done(w); }
});

test('a renewal guess from the relay that is not a real date in 2000-2099 is dropped, never sent', async () => {
  const w = await world();
  try {
    const key = `Ab3${randomBytes(30).toString('base64url')}`;
    const cases: Array<[unknown, string | undefined]> = [
      ['2026-12-15', '2026-12-15'], ['2000-01-01', '2000-01-01'], ['2099-12-31', '2099-12-31'], ['2028-02-29', '2028-02-29'], ['2026-04-30', '2026-04-30'],
      ['2026-02-29', undefined], ['2026-02-30', undefined], ['2026-04-31', undefined], ['2026-13-01', undefined], ['2026-00-10', undefined], ['2026-12-00', undefined], ['2026-12-32', undefined],
      ['1999-12-31', undefined], ['2100-01-01', undefined], ['0000-01-01', undefined],
      ['2026-12-15T00:00:00Z', undefined], ['2026-12-15T00:00:00.000Z', undefined], ['2026-12-15\n', undefined], [' 2026-12-15', undefined], ['2026-12-15 ', undefined],
      ['2026/12/15', undefined], ['2026-1-5', undefined], ['26-12-15', undefined], ['20261215', undefined], ['２０２６-12-15', undefined], ['Dec 15 2026', undefined], ['', undefined],
      [null, undefined], [20_261_215, undefined], [true, undefined], [{}, undefined], [['2026-12-15'], undefined], [{ date: '2026-12-15' }, undefined],
      ['alice@example.com', undefined], [key, undefined],
    ];
    for (const [given, carried] of cases) {
      const next = liveUsage(w); (next.providers.claude.accounts[0] as unknown as Record<string, unknown>).renewalGuess = given; w.relay.usage = next;
      assert.equal((await reportCloud()).outcome, 'sent');
      const account = sentUsage(w).providers.claude!.accounts[0]!;
      if (carried === undefined) assert.equal('renewalGuess' in account, false, `${JSON.stringify(given)}: left out`);
      else assert.equal(account.renewalGuess, carried, JSON.stringify(given));
    }
    assert.equal(w.cloud.reports.some((r) => r.text.includes(key)), false, 'a rejected value is not sent in some other field either');
  } finally { await done(w); }
});

test('the report picks the renewal guess and nothing else of what the relay adds around it', async () => {
  const w = await world();
  try {
    const usage = liveUsage(w, stateWithProfiles({ createdAt: at(2026, 10, 15).toISOString() }), at(2026, 12, 1).getTime());
    const extras = { createdAt: '2026-10-15T12:00:00.000Z', profile: { createdAt: '2026-10-15T12:00:00.000Z', status: 'active' }, nextRenewal: '2026-12-15', renewalGuessSource: 'profile.createdAt-marker', renewalGuesses: ['2026-12-15'] };
    Object.assign(usage.providers.claude.accounts[0]!, extras);
    w.relay.usage = usage;
    await reportCloud();
    const alice = sentUsage(w).providers.claude!.accounts[0]!;
    assert.equal(alice.renewalGuess, '2026-12-15');
    for (const name of Object.keys(extras)) assert.equal(name in alice, false, `${name} stays behind`);
    assert.equal(w.cloud.reports.at(-1)!.text.includes('profile.createdAt-marker'), false);
  } finally { await done(w); }
});

test('an answer that does not verify deletes nothing and carries out nothing', async () => {
  for (const mode of ['none', 'other-key', 'wrong-status'] as const) {
    const w = await world();
    try {
      w.relay.events = { next: 1, events: [signal(1, ALICE, 'refresh.refused', { status: 401 })] };
      const accountId = cloudAccountId('codex', CAROL.id);
      const command = w.cloud.signCommand({ id: commandId(), cmdSeq: 1, kind: 'account.disable', provider: 'codex', accountId, expiresAt: inSeconds(600) });
      w.cloud.answers.push((report) => ({ status: 200, signature: mode, body: { seqAccepted: true, eventsAckedTo: report.body.events[0]!.seq, eventsRenumber: [], commandResultsAcked: [], commands: [command] } }));
      const sent = await reportCloud();
      assert.equal(sent.outcome, 'unverified', mode);
      const store = await loadCloud();
      assert.equal(store!.events.length, 1, `${mode}: the event stays`);
      assert.equal(store!.commands.length, 0, `${mode}: no command was looked at`);
      const config = JSON.parse(await readFile(join(w.dir, 'config.json'), 'utf8')) as TeamAIConfig;
      assert.equal(config.accounts.find((a) => a.id === CAROL.id)!.enabled, true);
    } finally { await done(w); }
  }
});

test('events: acknowledged ones go, ones the server could not store get new numbers, the rest stay', async () => {
  const w = await world();
  try {
    w.relay.events = { next: 3, events: [signal(1, ALICE, 'refresh.refused', { status: 400 }), signal(2, ALICE, 'refresh.recovered'), signal(3, BOB, 'request.forbidden', { status: 403 })] };
    // The second event's number clashed with a stored one: renumbered. Stored up to the first only.
    w.cloud.answers.push((report) => ({ status: 200, body: { seqAccepted: true, eventsAckedTo: report.body.events[0]!.seq, eventsRenumber: [1], commandResultsAcked: [], commands: [] } }));
    await reportCloud();
    const [first, second, third] = w.cloud.reports[0]!.body.events;
    const store = await loadCloud();
    assert.deepEqual(store!.events.map((e) => e.kind), ['request.forbidden', 'refresh.recovered'], 'unacknowledged kept, the renumbered one moved to the end');
    assert.equal(store!.events[0]!.seq, third!.seq, 'an unacknowledged event keeps its number');
    assert.ok(store!.events[1]!.seq > third!.seq && store!.events[1]!.seq !== second!.seq, 'a new number, above every one used');
    assert.ok(first);
    await reportCloud();
    assert.deepEqual(w.cloud.reports[1]!.body.events.map((e) => e.kind), ['request.forbidden', 'refresh.recovered'], 'oldest first');
    assert.deepEqual((await loadCloud())!.events, []);
  } finally { await done(w); }
});

test('a signed 422 sets the named events aside and the next report counts them', async () => {
  const w = await world();
  try {
    w.relay.events = { next: 2, events: [signal(1, ALICE, 'refresh.refused', { status: 400 }), signal(2, BOB, 'subscription.changed', { code: 'past_due' })] };
    w.cloud.answers.push((report) => ({ status: 422, body: { error: 'secret_shaped', events: [report.body.events[1]!.seq] } }));
    const sent = await reportCloud();
    assert.equal(sent.outcome, 'events-set-aside');
    let store = await loadCloud();
    assert.equal(store!.quarantined, 1); assert.deepEqual(store!.quarantine.map((e) => e.kind), ['subscription.changed']);
    await reportCloud();
    const events = w.cloud.reports[1]!.body.events;
    assert.deepEqual(events.map((e) => e.kind), ['refresh.refused', 'event.quarantined']);
    assert.deepEqual(events[1]!.detail, { count: 1 }); assert.equal('provider' in events[1]!, false); assert.equal('accountId' in events[1]!, false);
    store = await loadCloud(); assert.equal(store!.events.length, 0);
    assert.match(await cloudStatus(), /set aside +1 event/);
    // An unsigned 422 sets nothing aside.
    w.relay.events = { next: 3, events: [...w.relay.events.events, signal(3, ALICE, 'refresh.recovered')] };
    w.cloud.answers.push((report) => ({ status: 422, signature: 'none', body: { error: 'secret_shaped', events: [report.body.events[0]!.seq] } }));
    assert.equal((await reportCloud()).outcome, 'unverified');
    assert.equal((await loadCloud())!.quarantined, 1);
  } finally { await done(w); }
});

test('an event the server would refuse is never queued: it is set aside on arrival', async () => {
  const w = await world();
  try {
    w.relay.events = { next: 3, events: [signal(1, ALICE, 'quota.rejected', { window: '300m', status: 429 }), signal(2, ALICE, 'refresh.refused', { status: 403 }), signal(3, ALICE, 'request.forbidden', { status: 403 })] };
    await reportCloud();
    assert.deepEqual(w.cloud.reports[0]!.body.events.map((e) => e.kind), ['request.forbidden', 'event.quarantined']);
    assert.equal((await loadCloud())!.quarantined, 2);
    const good = { seq: 1, at: '2026-11-29T00:00:00Z', kind: 'quota.rejected' as const, provider: 'claude' as const, accountId: cloudAccountId('claude', 'x'), detail: { window: '5h', status: 429 } };
    assert.equal(eventProblem(good), null);
    assert.equal(eventProblem({ ...good, detail: { window: '24h', status: 429 } }), 'detail', 'a day is 1d, never 24h (D-342)');
    assert.equal(eventProblem({ ...good, at: '2026-02-30T00:00:00Z' }), 'at');
    assert.equal(eventProblem({ ...good, accountId: 'not-a-uuid' }), 'account');
    assert.equal(eventProblem({ seq: 2, at: good.at, kind: 'event.quarantined', provider: 'claude', detail: { count: 1 } }), 'account', 'an accountless kind names no provider');
    assert.equal(eventProblem({ ...good, kind: 'subscription.changed', detail: { code: 'a'.repeat(25) } }), 'detail');
  } finally { await done(w); }
});

test('commands: only a v2 signature for this device, unexpired, newer than the last one run, for a known account', async () => {
  const w = await world();
  try {
    const bob = cloudAccountId('codex', BOB.id); const carol = cloudAccountId('codex', CAROL.id);
    const ids = Array.from({ length: 8 }, commandId);
    const base = { provider: 'codex', expiresAt: inSeconds(600) };
    w.cloud.commands = [
      w.cloud.signCommand({ ...base, id: ids[0]!, cmdSeq: 5, kind: 'account.disable', accountId: carol }),
      w.cloud.signCommand({ ...base, id: ids[1]!, cmdSeq: 4, kind: 'account.enable', accountId: carol }),
      w.cloud.signCommand({ ...base, id: ids[2]!, cmdSeq: 1, kind: 'account.disable', accountId: bob }, { version: 1 }),
      w.cloud.signCommand({ ...base, id: ids[3]!, cmdSeq: 1, kind: 'account.disable', accountId: bob }, { collectorId: `col_${'0'.repeat(32)}` }),
      w.cloud.signCommand({ ...base, id: ids[4]!, cmdSeq: 1, kind: 'account.disable', accountId: bob, expiresAt: inSeconds(-5) }),
      w.cloud.signCommand({ ...base, id: ids[5]!, cmdSeq: 1, kind: 'account.disable', accountId: cloudAccountId('codex', 'nobody') }),
      { ...w.cloud.signCommand({ ...base, id: ids[6]!, cmdSeq: 1, kind: 'account.disable', accountId: bob }), kind: 'shell.run' },
      { ...w.cloud.signCommand({ ...base, id: ids[7]!, cmdSeq: 1, kind: 'account.disable', accountId: bob }, { key: serverKeyPair().privateKey }) },
    ];
    const sent = await reportCloud();
    assert.equal(sent.executed, 1);
    const store = await loadCloud();
    assert.deepEqual(store!.results.map((r) => [r.result, r.reason]), [
      ['done', null], ['rejected', 'stale'], ['rejected', 'bad_signature'], ['rejected', 'bad_signature'],
      ['rejected', 'expired'], ['rejected', 'unknown_account'], ['rejected', 'unknown_kind'], ['rejected', 'bad_signature'],
    ]);
    const config = JSON.parse(await readFile(join(w.dir, 'config.json'), 'utf8')) as TeamAIConfig;
    assert.equal(config.accounts.find((a) => a.id === CAROL.id)!.enabled, false);
    assert.equal(config.accounts.find((a) => a.id === BOB.id)!.enabled, true, 'nothing else ran');
    // Sent again before the result arrived: answered again, never run twice.
    w.cloud.commands = [w.cloud.signCommand({ ...base, id: ids[0]!, cmdSeq: 5, kind: 'account.disable', accountId: carol })];
    await reportCloud();
    assert.deepEqual(w.cloud.reports[1]!.body.commandResults.map((r) => r.id), ids, 'the results go in the next report');
    assert.deepEqual((await loadCloud())!.results.map((r) => [r.id, r.result]), [[ids[0], 'done']]);
    assert.equal(w.relay.calls.filter((c) => c === 'POST /sync').length, 1);
    assert.match(await cloudStatus(), /account\.disable codex ca••l@ex•••••\.com → done/);
  } finally { await done(w); }
});

test('disable and enable flip the account the way teamai disable does, and the relay takes it', async () => {
  const w = await world();
  try {
    const carol = cloudAccountId('codex', CAROL.id);
    const config = async () => (JSON.parse(await readFile(join(w.dir, 'config.json'), 'utf8')) as TeamAIConfig).accounts.find((a) => a.id === CAROL.id)!;
    w.cloud.commands = [w.cloud.signCommand({ id: commandId(), cmdSeq: 1, kind: 'account.disable', provider: 'codex', accountId: carol, expiresAt: inSeconds(600) })];
    await reportCloud();
    assert.equal((await config()).enabled, false);
    assert.equal(w.relay.calls.at(-1), 'POST /sync', 'the running relay is told to re-read config.json');
    assert.deepEqual((await loadCloud())!.results.map((r) => r.result), ['done']);
    // A relay older than /sync takes it through its re-measure, which syncs first.
    w.relay.sync = 404;
    w.cloud.commands = [w.cloud.signCommand({ id: commandId(), cmdSeq: 2, kind: 'account.enable', provider: 'codex', accountId: carol, expiresAt: inSeconds(600) })];
    await reportCloud();
    assert.equal((await config()).enabled, true);
    assert.deepEqual(w.relay.calls.slice(-2), ['POST /sync', 'GET /probe']);
    const results = (await loadCloud())!.results;
    assert.equal(results.at(-1)!.result, 'done');
    // The next report shows the account on and carries both results.
    await reportCloud();
    const codex = (w.cloud.reports.at(-1)!.body.usage as { providers: Record<string, { accounts: Array<{ id: string; enabled: boolean }> }> }).providers.codex!;
    assert.equal(codex.accounts.find((a) => a.id === carol)!.enabled, true);
  } finally { await done(w); }
});

test('a relay that does not take the change is asked again at every report, and answered failed with a fixed reason once the command expired', async () => {
  const w = await world();
  try {
    const carol = cloudAccountId('codex', CAROL.id); const id = commandId();
    const resultOf = (command: string) => w.cloud.reports.at(-1)!.body.commandResults.find((r) => r.id === command);
    // The relay answers /sync with its pools, and they still hold the account on.
    w.relay.sync = 'stale';
    const disable = { id, cmdSeq: 1, kind: 'account.disable', provider: 'codex', accountId: carol, expiresAt: inSeconds(600) };
    w.cloud.commands = [w.cloud.signCommand(disable)];
    await reportCloud();
    let store = (await loadCloud())!;
    assert.deepEqual(store.results, [], 'no answer yet');
    assert.deepEqual(store.running!.map((e) => [e.id, e.written]), [[id, true]], 'config.json holds it');
    assert.match(await cloudStatus(), /under way\s+account\.disable codex \S+ until \S+, waiting for the relay to take it/);
    // The relay takes it at the next report; a resend meanwhile is not a new command, nor stale.
    w.relay.sync = 'ok';
    w.cloud.commands = [w.cloud.signCommand(disable)];
    await reportCloud();
    assert.deepEqual(resultOf(id), { id, result: 'done', reason: null });
    store = (await loadCloud())!;
    assert.deepEqual(store.running, []);
    assert.equal(store.results.some((r) => r.id === id && r.result !== 'done'), false);
    // One the relay never takes is answered failed once it expired, and not before.
    w.relay.sync = 'stale';
    const late = commandId();
    w.cloud.commands = [w.cloud.signCommand({ id: late, cmdSeq: 1, kind: 'account.disable', provider: 'codex', accountId: cloudAccountId('codex', BOB.id), expiresAt: inSeconds(3) })];
    await reportCloud();
    await reportCloud();
    assert.equal(resultOf(late), undefined, 'still under way');
    await new Promise((resolve) => setTimeout(resolve, 3_100));
    await reportCloud();
    assert.deepEqual(resultOf(late), { id: late, result: 'failed', reason: 'local_error' });
    assert.deepEqual((await loadCloud())!.running, []);
  } finally { await done(w); }
});

test('the cleanup command: one last report with its result, then the key is gone', async () => {
  const w = await world();
  try {
    const id = commandId();
    w.cloud.commands = [w.cloud.signUnlink(id, inSeconds(3600))];
    const sent = await reportCloud();
    assert.equal(sent.outcome, 'unlinked');
    assert.equal(w.cloud.reports.length, 2);
    assert.deepEqual(w.cloud.reports[1]!.body.commandResults, [{ id, result: 'done', reason: null }]);
    assert.equal(await loadCloud(), null, 'enrollment and key deleted');
    await assert.rejects(reportCloud(), /not linked/);
  } finally { await done(w); }
});

test('a cleanup command that does not verify is refused and the key stays', async () => {
  const w = await world();
  try {
    const id = commandId();
    w.cloud.commands = [{ ...w.cloud.signUnlink(id, inSeconds(3600)), expiresAt: inSeconds(7200) }, w.cloud.signUnlink(commandId(), inSeconds(-1))];
    assert.equal((await reportCloud()).outcome, 'sent');
    assert.deepEqual((await loadCloud())!.results.map((r) => r.reason), ['bad_signature', 'expired']);
  } finally { await done(w); }
});

test('an unsigned 410 deletes nothing; unlink deletes the key here', async () => {
  const w = await world();
  try {
    w.relay.events = { next: 1, events: [signal(1, ALICE, 'refresh.refused', { status: 400 })] };
    w.cloud.answers.push(() => ({ status: 410, signature: 'none', body: { error: 'unlinked' } }));
    assert.equal((await reportCloud()).outcome, 'gone');
    const store = await loadCloud(); assert.equal(store!.events.length, 1); assert.ok(store!.gone);
    assert.match(await cloudStatus(), /says this device is unlinked/);
    assert.match(await unlinkCloud(), /Deleted the enrollment and the device key/);
    assert.equal(await loadCloud(), null);
  } finally { await done(w); }
});

test('a stale-seq answer changes nothing and is shown', async () => {
  const w = await world();
  try {
    w.relay.events = { next: 1, events: [signal(1, ALICE, 'refresh.refused', { status: 400 })] };
    w.cloud.answers.push(() => ({ status: 200, body: { seqAccepted: false, eventsAckedTo: 0, eventsRenumber: [], commandResultsAcked: [], commands: [] } }));
    assert.equal((await reportCloud()).outcome, 'stale-seq');
    assert.equal((await loadCloud())!.events.length, 1);
    assert.match(await cloudStatus(), /took 1 report\(s\) as old/);
  } finally { await done(w); }
});

test('the loop reports at once, again right after a command ran, and stops when asked', async () => {
  const w = await world();
  try {
    w.cloud.commands = [w.cloud.signCommand({ id: commandId(), cmdSeq: 1, kind: 'account.disable', provider: 'codex', accountId: cloudAccountId('codex', CAROL.id), expiresAt: inSeconds(600) })];
    const controller = new AbortController(); const lines: string[] = [];
    const loop = runCloudLoop({ signal: controller.signal, log: (line) => lines.push(line) });
    const deadline = Date.now() + 8_000;
    while (w.cloud.reports.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort(); await loop;
    assert.ok(w.cloud.reports.length >= 2, 'the result went out seconds later, not a minute later');
    assert.deepEqual(w.cloud.reports[1]!.body.commandResults.map((r) => r.result), ['done']);
    assert.deepEqual(lines, ['report sent (HTTP 200)']);
  } finally { await done(w); }
});

test('a TeamClaude Cloud cloud.json left by an older build neither blocks linking nor changes', async () => {
  const w = await world({ link: false });
  try {
    const legacy = join(process.env.TEAMAI_HOME!, 'cloud.json');
    const text = '{"url":"https://teamclaude.example","key":"tc-fixture-not-a-key"}\n';
    await writeFile(legacy, text, { mode: 0o600 });
    await linkCloud(w.cloud.registration, w.cloud.url);
    assert(await loadCloud());
    assert.notEqual(paths().cloud, legacy);
    assert.equal(await readFile(legacy, 'utf8'), text);
  } finally { await done(w); }
});

test('a damaged enrollment file is reported without quoting it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamai-cloud-bad-')); process.env.TEAMAI_HOME = dir;
  await writeFile(join(dir, 'teamai-cloud.json'), '{"version":1,"privateKey":"MC4CAQAwBQYDK2VwBCIEIDONOTQUOTEME');
  await assert.rejects(loadCloud(), (error: Error) => !error.message.includes('DONOTQUOTEME') && /does not parse/.test(error.message));
});

test('a relay that is there but does not answer leaves the command under way; one that is not running needs nothing', async () => {
  for (const [relay, expected] of [[true, []], [false, ['done']]] as const) {
    const w = await world({ relay });
    try {
      w.relay.sync = 'reset';
      w.cloud.commands = [w.cloud.signCommand({ id: commandId(), cmdSeq: 1, kind: 'account.disable', provider: 'codex', accountId: cloudAccountId('codex', CAROL.id), expiresAt: inSeconds(600) })];
      await reportCloud();
      const store = (await loadCloud())!;
      assert.deepEqual(store.results.map((r) => r.result), expected, relay ? 'the relay may still route on the old flag' : 'the relay starts from config.json');
      assert.equal(store.running!.length, relay ? 1 : 0);
    } finally { await done(w); }
  }
});

test('a command is checked against the clock when it runs: one that expired while the answer was on the way is refused', async () => {
  const w = await world();
  try {
    const carol = cloudAccountId('codex', CAROL.id);
    // Valid for one to two more seconds when the report starts; the answer takes 2.5 seconds.
    const command = w.cloud.signCommand({ id: commandId(), cmdSeq: 1, kind: 'account.disable', provider: 'codex', accountId: carol, expiresAt: inSeconds(2) });
    w.cloud.answers = [() => ({ status: 200, body: { seqAccepted: true, eventsAckedTo: 0, eventsRenumber: [], commandResultsAcked: [], commands: [command] }, delayMs: 2_500 })];
    assert.equal((await reportCloud()).executed, 0);
    assert.deepEqual((await loadCloud())!.results.map((r) => [r.result, r.reason]), [['rejected', 'expired']]);
    assert.equal((await loadConfig()).accounts.find((a) => a.id === CAROL.id)!.enabled, true, 'nothing ran');
  } finally { await done(w); }
});

test('a disable is saved as running before the account is touched, and finished at the next report if the process stopped', async () => {
  const w = await world();
  try {
    const carol = cloudAccountId('codex', CAROL.id); const id = commandId();
    const seen: Array<string | undefined> = [];
    w.relay.onSync = async () => { seen.push((await loadCloud())?.running?.[0]?.id); };
    w.cloud.commands = [w.cloud.signCommand({ id, cmdSeq: 1, kind: 'account.disable', provider: 'codex', accountId: carol, expiresAt: inSeconds(600) })];
    await reportCloud();
    assert.deepEqual(seen, [id], 'on disk while the relay takes it');
    assert.deepEqual((await loadCloud())!.running, [], 'cleared with its result');
    // The process stopped after saving the number and before the result: the state that leaves behind.
    const stopped = commandId();
    const store = (await loadCloud())!;
    store.cmdSeqs[`codex:${cloudAccountId('codex', BOB.id)}`] = 1;
    store.running = [{ id: stopped, kind: 'account.disable', provider: 'codex', accountId: cloudAccountId('codex', BOB.id), localId: BOB.id, account: 'b••@ex•••••.com', expiresAt: inSeconds(600) }];
    await writeFile(paths().cloud, JSON.stringify(store));
    w.relay.onSync = undefined;
    await reportCloud();
    assert.equal((await loadConfig()).accounts.find((a) => a.id === BOB.id)!.enabled, false, 'finished without being sent again');
    assert.deepEqual(w.cloud.reports.at(-1)!.body.commandResults.find((r) => r.id === stopped), { id: stopped, result: 'done', reason: null }, 'this report carries its result');
    // Sent again after all: answered the same, not refused as stale, and not run twice.
    w.cloud.commands = [w.cloud.signCommand({ id: stopped, cmdSeq: 1, kind: 'account.disable', provider: 'codex', accountId: cloudAccountId('codex', BOB.id), expiresAt: inSeconds(600) })];
    const syncs = w.relay.calls.filter((c) => c === 'POST /sync').length;
    await reportCloud();
    assert.deepEqual((await loadCloud())!.results.map((r) => [r.id, r.result]), [[stopped, 'done']]);
    assert.equal(w.relay.calls.filter((c) => c === 'POST /sync').length, syncs);
  } finally { await done(w); }
});

test('the expiry is checked once the config lock is held, and a command under way that expired before it was written is refused', async () => {
  const w = await world();
  try {
    const carol = cloudAccountId('codex', CAROL.id); const id = commandId();
    w.cloud.commands = [w.cloud.signCommand({ id, cmdSeq: 1, kind: 'account.disable', provider: 'codex', accountId: carol, expiresAt: inSeconds(2) })];
    let pending: Promise<ReportSummary> | undefined;
    // Valid when the answer comes, expired by the time the lock is free.
    await withConfigLock(async () => {
      pending = reportCloud();
      while (w.cloud.reports.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      // Waiting for the lock, before the account is touched: the number and the command are on disk together.
      const during = (await loadCloud())!;
      assert.equal(during.cmdSeqs[`codex:${carol}`], 1);
      assert.deepEqual(during.running!.map((e) => [e.id, e.written ?? false]), [[id, false]]);
    });
    await pending;
    assert.deepEqual((await loadCloud())!.results.map((r) => [r.result, r.reason]), [['rejected', 'expired']]);
    assert.equal((await loadConfig()).accounts.find((a) => a.id === CAROL.id)!.enabled, true, 'nothing written');
    // Left behind by a process that stopped before writing, found after it expired.
    const stopped = commandId();
    const store = (await loadCloud())!;
    store.running = [{ id: stopped, kind: 'account.disable', provider: 'codex', accountId: cloudAccountId('codex', BOB.id), localId: BOB.id, expiresAt: inSeconds(-60) }];
    await writeFile(paths().cloud, JSON.stringify(store));
    await reportCloud();
    assert.deepEqual(w.cloud.reports.at(-1)!.body.commandResults.find((r) => r.id === stopped), { id: stopped, result: 'rejected', reason: 'expired' });
    assert.equal((await loadConfig()).accounts.find((a) => a.id === BOB.id)!.enabled, true, 'an expired enable or disable never runs late');
  } finally { await done(w); }
});

test('a newer command for an account ends the one still under way for it', async () => {
  const w = await world();
  try {
    const carol = cloudAccountId('codex', CAROL.id); const first = commandId(); const second = commandId();
    w.relay.sync = 'stale';
    w.cloud.commands = [w.cloud.signCommand({ id: first, cmdSeq: 1, kind: 'account.disable', provider: 'codex', accountId: carol, expiresAt: inSeconds(600) })];
    await reportCloud();
    w.cloud.commands = [w.cloud.signCommand({ id: second, cmdSeq: 2, kind: 'account.enable', provider: 'codex', accountId: carol, expiresAt: inSeconds(600) })];
    // The relay misses the first again at the start of this report, so the second arrives while the first is under way; it takes the second.
    let syncs = 0;
    w.relay.onSync = async () => { syncs++; if (syncs === 2) w.relay.sync = 'ok'; };
    await reportCloud();
    const store = (await loadCloud())!;
    assert.deepEqual(store.results.map((r) => [r.id, r.result, r.reason]), [[first, 'rejected', 'stale'], [second, 'done', null]]);
    assert.equal((await loadConfig()).accounts.find((a) => a.id === CAROL.id)!.enabled, true);
  } finally { await done(w); }
});

test('a disable waits for a config change in progress and keeps it: config.json writers share one lock', async () => {
  const w = await world();
  try {
    const carol = cloudAccountId('codex', CAROL.id);
    w.cloud.commands = [w.cloud.signCommand({ id: commandId(), cmdSeq: 1, kind: 'account.disable', provider: 'codex', accountId: carol, expiresAt: inSeconds(600) })];
    let pending: Promise<ReportSummary> | undefined;
    await withConfigLock(async () => {
      // Read before the command runs, as a login or the dashboard would, and written after it would have run.
      const config = await loadConfig();
      pending = reportCloud();
      while (w.cloud.reports.length === 0) await new Promise((resolve) => setTimeout(resolve, 20));
      await new Promise((resolve) => setTimeout(resolve, 500));
      config.accounts.push({ id: 'erin-key', provider: 'claude', label: 'erin@example.com', enabled: true, priority: null, credentialId: 'claude:erin', createdAt: created });
      await saveConfig(config);
    });
    await pending;
    const accounts = (await loadConfig()).accounts;
    assert.equal(accounts.find((a) => a.id === CAROL.id)!.enabled, false, 'the disable holds');
    assert.ok(accounts.some((a) => a.id === 'erin-key'), 'the account added meanwhile stays');
    assert.deepEqual((await loadCloud())!.results.map((r) => r.result), ['done']);
  } finally { await done(w); }
});

test('a cleanup carried out but not finished (the process stopped) finishes when it comes again', async () => {
  const w = await world();
  try {
    const id = commandId(); const expiresAt = inSeconds(3600);
    const store = (await loadCloud())!;
    store.commands.push({ id, at: new Date().toISOString(), kind: 'collector.unlink', result: 'done', reason: null });
    await writeFile(paths().cloud, JSON.stringify(store));
    w.cloud.commands = [w.cloud.signUnlink(id, expiresAt)];
    assert.equal((await reportCloud()).outcome, 'unlinked');
    assert.equal(await loadCloud(), null);
  } finally { await done(w); }
});

test('a report number saved while the clock ran ahead does not keep every report too far ahead', async () => {
  const w = await world();
  try {
    const store = (await loadCloud())!; store.reportSeq = Date.now() + 10 * 3_600_000;
    await writeFile(paths().cloud, JSON.stringify(store));
    await reportCloud();
    assert.ok(w.cloud.reports[0]!.body.seq <= Date.now() + 61_000);
  } finally { await done(w); }
});

test('scheduling: seconds after a command, back-off on failure, Retry-After within 15 minutes, daily only after an hour of 410s', () => {
  const base: ReportSummary = { outcome: 'sent', accounts: 1, events: 0, results: 0, executed: 0, live: true, digest: '' };
  const now = Date.now();
  assert.deepEqual(nextReportIn(base, 3, now), { delayMs: 60_000, failures: 0 });
  assert.equal(nextReportIn({ ...base, executed: 1 }, 0, now).delayMs, 2_000);
  assert.deepEqual(nextReportIn({ ...base, outcome: 'unverified' }, 0, now), { delayMs: 60_000, failures: 1 });
  assert.equal(nextReportIn({ ...base, outcome: 'unverified' }, 2, now).delayMs, 240_000);
  assert.equal(nextReportIn({ ...base, outcome: 'failed' }, 10, now).delayMs, 15 * 60_000);
  assert.equal(nextReportIn(null, 0, now).delayMs, 60_000);
  assert.equal(nextReportIn({ ...base, outcome: 'busy', retryAfterMs: 15 * 60_000 }, 0, now).delayMs, 15 * 60_000);
  assert.equal(nextReportIn({ ...base, outcome: 'gone', goneSince: new Date(now - 60_000).toISOString() }, 0, now).delayMs, 60_000, 'one 410 is not enough');
  assert.equal(nextReportIn({ ...base, outcome: 'gone', goneSince: new Date(now - 2 * 3_600_000).toISOString() }, 5, now).delayMs, 24 * 3_600_000);
});

test('an unsigned Retry-After of a day is honoured for 15 minutes at most', async () => {
  const w = await world();
  try {
    w.cloud.answers.push(() => ({ status: 503, signature: 'none', headers: { 'retry-after': '86400' }, body: { error: 'unavailable' } }));
    const sent = await reportCloud();
    assert.equal(sent.outcome, 'busy'); assert.equal(sent.retryAfterMs, 15 * 60_000);
  } finally { await done(w); }
});

test('stopping the loop does not wait out a slow server', async () => {
  const w = await world();
  try {
    w.cloud.answers.push(() => ({ status: 200, delayMs: 20_000, body: {} }));
    const controller = new AbortController();
    const loop = runCloudLoop({ signal: controller.signal, log: () => {} });
    const deadline = Date.now() + 5_000;
    while (w.cloud.reports.length < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    const stoppedAt = Date.now(); controller.abort(); await loop;
    assert.ok(Date.now() - stoppedAt < 3_000, 'the report in flight is cut');
    assert.equal((await loadCloud())!.last?.outcome, 'unreachable', 'and nothing was taken from the cut answer');
  } finally { await done(w); }
});
