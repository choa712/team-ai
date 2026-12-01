import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { AccountPool } from '../src/account-pool.js';
import { codexProvider } from '../src/providers.js';
import { defaultConfig } from '../src/storage.js';
import type { OAuthCredential, PersistedState, StoredAccount, SubscriptionProfile, TeamAIConfig } from '../src/types.js';
import { buildUsageReport, formatUsageTable, requestUrl, serveUsage } from '../src/usage.js';

const NOW = Date.UTC(2026, 10, 17, 12, 0, 0);
const stored = (id: string, provider: 'claude' | 'codex', label: string, enabled = true): StoredAccount => ({ id, provider, label, enabled, priority: null, credentialId: `cred-${id}`, createdAt: '' });
function fixture(): { config: TeamAIConfig; state: PersistedState } {
  const config = { ...defaultConfig(), accounts: [stored('a', 'claude', 'alice@example.com'), stored('b', 'claude', 'bob@example.com'), stored('c', 'codex', 'carol@example.com', false)] };
  const state: PersistedState = {
    version: 1,
    accounts: {
      'cred-a': { usage: 0.42, resetsAt: NOW + 3_600_000, windows: { '5h': { usage: 0.42, resetsAt: NOW + 3_600_000 }, '7d': { usage: 0.1, resetsAt: NOW + 86_400_000 }, stale: { usage: 0.9, resetsAt: NOW - 1 } }, profile: { status: null, createdAt: null, rateLimitTier: 'default_claude_max_20x', orgType: null, hasClaudeMax: true, hasClaudePro: false, fetchedAt: NOW }, measuredAt: NOW - 60_000, cooldownUntil: null, lastUsed: null, error: null },
      'cred-b': { usage: 0.99, resetsAt: null, windows: {}, cooldownUntil: NOW + 60_000, lastUsed: null, error: 'refresh failed for bob@example.com' },
    },
  };
  return { config, state };
}

test('usage report masks labels by default and keeps credentials out', () => {
  const { config, state } = fixture();
  const report = buildUsageReport(config, state, { source: 'state', now: NOW });
  const text = JSON.stringify(report);
  assert.doesNotMatch(text, /alice@example\.com|bob@example\.com|carol@example\.com/);
  assert.doesNotMatch(text, /tai-|accessToken|refreshToken|clientToken/);
  assert.match(report.providers.claude.accounts[1]!.error!, /^refresh failed for •••@ex•+\.com$/);
  const raw = buildUsageReport(config, state, { source: 'state', level: 'none', now: NOW });
  assert.equal(raw.providers.claude.accounts[0]!.label, 'alice@example.com');
  assert.equal(buildUsageReport(config, state, { source: 'state', level: 'full', now: NOW }).providers.codex.accounts[0]!.label, 'account #3');
});

test('usage report computes windows, availability and the next reset', () => {
  const { config, state } = fixture();
  const report = buildUsageReport(config, state, { source: 'state', now: NOW });
  const [alice, bob] = report.providers.claude.accounts;
  assert.deepEqual(Object.keys(alice!.windows), ['5h', '7d'], 'a window past its reset is dropped');
  assert.deepEqual(alice!.windows['5h'], { usage: 0.42, resetsAt: new Date(NOW + 3_600_000).toISOString(), resetsInMs: 3_600_000 });
  assert.equal(alice!.plan, 'default_claude_max_20x');
  assert.equal(alice!.available, true);
  assert.equal(bob!.available, false); assert.equal(bob!.cooldownUntil, new Date(NOW + 60_000).toISOString());
  assert.equal(alice!.inflight, null, 'state.json has no in-flight count');
  assert.deepEqual(report.providers.claude.summary, { accounts: 2, enabled: 2, available: 1, nextResetAt: new Date(NOW + 3_600_000).toISOString() });
  const carol = report.providers.codex.accounts[0]!;
  assert.equal(carol.available, false); assert.equal(carol.usage, null); assert.deepEqual(carol.windows, {});
  assert.deepEqual(report.providers.codex.summary, { accounts: 1, enabled: 0, available: 0, nextResetAt: null });
  const table = formatUsageTable(report);
  assert.match(table, /claude: 1\/2 available, next reset 1h/);
  assert.match(table, /5h 42% \(1h\)/); assert.match(table, /\[cooldown, error\]/); assert.match(table, /\[off\]/);
});

test('live status from the pool adds in-flight counts and cooldown reasons', () => {
  const { config, state } = fixture();
  const credential: OAuthCredential = { accessToken: 'secret', refreshToken: null, expiresAt: null, accountId: 'x' };
  const pool = new AccountPool(codexProvider, [config.accounts[2]!], { 'cred-c': credential }, state);
  pool.accounts[0]!.inflight = 2; pool.accounts[0]!.cooldownUntil = NOW + 5_000; pool.accounts[0]!.cooldownReason = 'network';
  assert.deepEqual(pool.liveStatus(), [{ credentialId: 'cred-c', inflight: 2, cooldownUntil: NOW + 5_000, cooldownReason: 'network' }]);
  const report = buildUsageReport(config, state, { source: 'live', now: NOW, live: pool.liveStatus() });
  const carol = report.providers.codex.accounts[0]!;
  assert.equal(carol.inflight, 2); assert.equal(carol.cooldownReason, 'network');
  assert.doesNotMatch(JSON.stringify(report), /secret/);
});

test('GET /usage serves the report and rejects an unknown redact level', async () => {
  const { config, state } = fixture();
  const levels: string[] = [];
  const server = createServer((req, res) => void serveUsage(requestUrl(req)!, res, (level) => { levels.push(level); return buildUsageReport(config, state, { source: 'live', level, now: NOW }); }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)); const address = server.address(); assert(address && typeof address !== 'string');
  try {
    const ok = await fetch(`http://127.0.0.1:${address.port}/usage`);
    assert.equal(ok.status, 200); assert.equal(ok.headers.get('cache-control'), 'no-store');
    const body = await ok.json() as { source: string; providers: { claude: { accounts: unknown[] } } };
    assert.equal(body.source, 'live'); assert.equal(body.providers.claude.accounts.length, 2);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/usage?redact=full`)).status, 200);
    assert.equal((await fetch(`http://127.0.0.1:${address.port}/usage?redact=bogus`)).status, 400);
    assert.deepEqual(levels, ['partial', 'full']);
  } finally { server.close(); }
});

test('an account past its reset reads as cleared, as the server would route it', () => {
  const { config, state } = fixture();
  state.accounts['cred-b'] = { usage: 0.99, resetsAt: NOW - 1_000, windows: {}, cooldownUntil: NOW + 60_000, lastUsed: null, error: null };
  const bob = buildUsageReport(config, state, { source: 'state', now: NOW }).providers.claude.accounts[1]!;
  assert.equal(bob.usage, null); assert.equal(bob.cooldownUntil, null); assert.equal(bob.available, true);
});

test('a request target that does not parse yields null instead of throwing', () => {
  assert.equal(requestUrl({ url: '//' } as never), null);
  assert.equal(requestUrl({ url: '/usage?redact=full' } as never)?.searchParams.get('redact'), 'full');
});

test('usage report carries Claude reset tickets with their age, and the table names them', () => {
  const { config, state } = fixture();
  state.accounts['cred-a']!.resetCredits = { general: 1, fable: 3, nextExpiry: NOW + 86_400_000, readAt: NOW - 60_000 };
  state.accounts['cred-b']!.resetCredits = { general: 0, fable: 2, nextExpiry: null, readAt: NOW - 3 * 86_400_000 };
  const report = buildUsageReport(config, state, { source: 'state', now: NOW });
  const [a, b] = report.providers.claude.accounts;
  assert.deepEqual(a?.resetTickets, { general: 1, fable: 3, nextExpiry: new Date(NOW + 86_400_000).toISOString(), readAt: new Date(NOW - 60_000).toISOString(), stale: false });
  assert.equal(b?.resetTickets?.stale, true);
  assert.equal(report.providers.codex.accounts[0]?.resetTickets, null);
  const table = formatUsageTable(report);
  assert.match(table, /resets R1 F3(?! \(stale\))/);
  assert.match(table, /resets F2 \(stale\)/);
});

test('usage report says whether an error heals on its own or needs a re-login', () => {
  const { config, state } = fixture();
  state.accounts['cred-a'] = { ...state.accounts['cred-a']!, error: 'token refresh unreachable (ETIMEDOUT); retrying', errorKind: 'unreachable' };
  const report = buildUsageReport(config, state, { source: 'state', now: NOW });
  const [alice, bob] = report.providers.claude.accounts;
  assert.equal(alice!.errorKind, 'unreachable'); assert.equal(bob!.errorKind, 'refused');
  const table = formatUsageTable(report);
  assert.match(table, /\[retrying\]/); assert.match(table, /error/);
});

// The guess of the next monthly renewal (plan D-370): a local calendar date, built at a fixed local
// noon from local date parts so the tests hold in any time zone.
const at = (year: number, month: number, day: number): Date => new Date(year, month - 1, day, 12);
function renewalGuessFor(now: Date, provider: 'claude' | 'codex', profile: Partial<SubscriptionProfile> | null): string | null {
  const config = { ...defaultConfig(), accounts: [stored('g', provider, 'g@example.com')] };
  const full: SubscriptionProfile | null = profile && { status: 'active', createdAt: null, rateLimitTier: null, orgType: null, hasClaudeMax: true, hasClaudePro: null, fetchedAt: 0, ...profile };
  const state: PersistedState = { version: 1, accounts: { 'cred-g': { usage: null, resetsAt: null, windows: {}, profile: full, cooldownUntil: null, lastUsed: null, error: null } } };
  return buildUsageReport(config, state, { source: 'state', now: now.getTime() }).providers[provider].accounts[0]!.renewalGuess;
}

test('renewalGuess: the next monthly renewal for a Claude account in good standing, as a local YYYY-MM-DD', () => {
  const guess = (now: Date, created: Date, status: string | null = 'active') => renewalGuessFor(now, 'claude', { createdAt: created.toISOString(), status });
  assert.equal(guess(at(2026, 12, 1), at(2026, 10, 15)), '2026-12-15');
  assert.equal(guess(at(2026, 12, 15), at(2026, 10, 15)), '2026-12-15', 'today counts');
  assert.equal(guess(at(2026, 12, 16), at(2026, 10, 15)), '2027-01-15', 'past this month: next month, across the year end');
  assert.equal(guess(at(2026, 12, 31), at(2025, 1, 5)), '2027-01-05');
  assert.equal(guess(at(2026, 12, 1), at(2026, 10, 15), null), '2026-12-15', 'no status is unknown, not unhealthy');
  assert.equal(guess(at(2026, 12, 1), at(2026, 10, 15), 'trialing'), '2026-12-15');
});

test('renewalGuess: created on the 31st keeps the day where the month has it and clamps where it does not', () => {
  const guess = (now: Date) => renewalGuessFor(now, 'claude', { createdAt: at(2026, 8, 31).toISOString() });
  assert.equal(guess(at(2026, 12, 1)), '2026-12-31');
  assert.equal(guess(at(2026, 11, 5)), '2026-11-30', 'November has 30 days');
  assert.equal(guess(at(2027, 2, 10)), '2027-02-28', 'February 2027 has 28 days');
  assert.equal(guess(at(2028, 2, 10)), '2028-02-29', 'February 2028 has 29 days');
  assert.equal(guess(at(2026, 12, 31)), '2026-12-31');
  assert.equal(guess(at(2027, 1, 31)), '2027-01-31');
  assert.equal(guess(at(2027, 2, 1)), '2027-02-28', 'Jan 31 has passed');
  assert.equal(renewalGuessFor(at(2026, 12, 31), 'claude', { createdAt: at(2026, 8, 30).toISOString() }), '2027-01-30');
});

test('renewalGuess: null for Codex, an account not in good standing, and a missing or unreadable creation date', () => {
  const created = at(2026, 10, 15).toISOString(); const now = at(2026, 12, 1);
  assert.equal(renewalGuessFor(now, 'codex', { createdAt: created }), null, 'only Claude has a guess, whatever a profile holds');
  assert.equal(renewalGuessFor(now, 'claude', { createdAt: created, status: 'past_due' }), null);
  assert.equal(renewalGuessFor(now, 'claude', { createdAt: created, status: 'canceled' }), null);
  assert.equal(renewalGuessFor(now, 'claude', { createdAt: null }), null);
  assert.equal(renewalGuessFor(now, 'claude', { createdAt: 'not a date' }), null);
  assert.equal(renewalGuessFor(now, 'claude', null), null, 'a profile not read yet');
  const { config, state } = fixture();
  const report = buildUsageReport(config, state, { source: 'state', now: NOW });
  assert.deepEqual([...report.providers.claude.accounts, ...report.providers.codex.accounts].map((a) => a.renewalGuess), [null, null, null], 'an account with no profile or creation date');
});

test('renewalGuess is a date and nothing else: it reaches the JSON as a string without an address', () => {
  const config = { ...defaultConfig(), accounts: [stored('g', 'claude', 'g@example.com')] };
  const profile: SubscriptionProfile = { status: 'active', createdAt: at(2026, 10, 15).toISOString(), rateLimitTier: null, orgType: null, hasClaudeMax: true, hasClaudePro: null, fetchedAt: 0 };
  const state: PersistedState = { version: 1, accounts: { 'cred-g': { usage: null, resetsAt: null, windows: {}, profile, cooldownUntil: null, lastUsed: null, error: null } } };
  const parsed = JSON.parse(JSON.stringify(buildUsageReport(config, state, { source: 'state', level: 'full', now: at(2026, 12, 1).getTime() }))) as { providers: { claude: { accounts: Array<Record<string, unknown>> } } };
  assert.equal(parsed.providers.claude.accounts[0]!.renewalGuess, '2026-12-15');
  assert.doesNotMatch(String(parsed.providers.claude.accounts[0]!.renewalGuess), /@/);
});
