// Old-form account keys moved to the current form (rekey.ts). Every token and id here is made up.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { forgetDroppedCredentials, legacyKey, rekeyIdentity, rekeyLegacyAccounts, resetRekeyMemory, CLAUDE_CHECK_EVERY_MS } from '../src/rekey.js';
import { defaultConfig, loadConfig, loadCredentials, paths, saveCredentials } from '../src/storage.js';
import type { OAuthCredential, StoredAccount } from '../src/types.js';

const created = '2026-09-27T00:00:00.000Z';
const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
const codexToken = (account: string, user?: string): string => `${b64({ alg: 'none' })}.${b64({ 'https://api.openai.com/auth': { chatgpt_account_id: account, ...(user ? { chatgpt_user_id: user } : {}) } })}.sig`;
const claudeToken = (): string => `sk-ant-oat01-${randomBytes(18).toString('base64url')}`;
const cred = (accountId: string, accessToken: string, expiresAt: number, extra: Partial<OAuthCredential> = {}): OAuthCredential => ({ accessToken, refreshToken: `refresh-${randomBytes(8).toString('hex')}`, expiresAt, accountId, ...extra });
const stored = (id: string, provider: 'claude' | 'codex', credentialId: string, extra: Partial<StoredAccount> = {}): StoredAccount => ({ id, provider, label: `${credentialId}@example.com`, enabled: true, priority: 2, credentialId, createdAt: created, ...extra });

async function home(accounts: StoredAccount[], credentials: Record<string, OAuthCredential>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'teamai-rekey-')); process.env.TEAMAI_HOME = dir;
  await writeFile(join(dir, 'config.json'), JSON.stringify({ ...defaultConfig(), accounts }));
  await writeFile(join(dir, 'credentials.json'), JSON.stringify(credentials));
  resetRekeyMemory();
}
const byCredential = async (credentialId: string) => (await loadConfig()).accounts.find((a) => a.credentialId === credentialId);
function claudeSays(answer: (token: string) => { accountId: string; organizationId?: string } | null): { calls: string[]; restore: () => void } {
  const before = rekeyIdentity.claude; const calls: string[] = [];
  rekeyIdentity.claude = async (token) => { calls.push(token); return answer(token); };
  return { calls, restore: () => { rekeyIdentity.claude = before; } };
}

test('a Claude record keyed by the account alone moves to account:organization and keeps everything else', async () => {
  const token = claudeToken();
  await home([stored('acct-1', 'claude', 'claude:one', { ownership: 'personal', fableOnly: true })], { 'claude:one': cred('acct-1', token, 100) });
  const before = await readFile(paths().credentials, 'utf8');
  const lookup = claudeSays(() => ({ accountId: 'acct-1', organizationId: 'org-9' }));
  try {
    const result = await rekeyLegacyAccounts();
    assert.deepEqual([result.rekeyed, result.merged, result.waiting], [1, 0, 0]);
    const account = (await byCredential('claude:one'))!;
    assert.equal(account.id, 'acct-1:org-9');
    assert.deepEqual([account.credentialId, account.createdAt, account.priority, account.ownership, account.fableOnly, account.label], ['claude:one', created, 2, 'personal', true, 'claude:one@example.com']);
    assert.ok(account.rekeyedAt && account.keyChecked);
    assert.equal(legacyKey(account), false);
    assert.equal(await readFile(paths().credentials, 'utf8'), before, 'the login file is not touched by a move');
    assert.deepEqual(lookup.calls, [token], 'the stored access token asked once, never renewed');
  } finally { lookup.restore(); }
});

test('a Claude login with no organization is confirmed in its form and asked no more', async () => {
  await home([stored('acct-2', 'claude', 'claude:two')], { 'claude:two': cred('acct-2', claudeToken(), 100) });
  const lookup = claudeSays(() => ({ accountId: 'acct-2' }));
  try {
    assert.equal((await rekeyLegacyAccounts()).checked, 1);
    const account = (await byCredential('claude:two'))!;
    assert.deepEqual([account.id, account.rekeyedAt, legacyKey(account)], ['acct-2', undefined, false]);
    await rekeyLegacyAccounts({ now: Date.now() + 2 * CLAUDE_CHECK_EVERY_MS });
    assert.equal(lookup.calls.length, 1);
  } finally { lookup.restore(); }
});

test('Codex records: the workspace-only key moves to account:user from the token, with no request; no user leaves it as it is', async () => {
  await home([stored('ws-1', 'codex', 'codex:a'), stored('ws-2', 'codex', 'codex:b')], { 'codex:a': cred('ws-1', codexToken('ws-1', 'user-a'), 100), 'codex:b': cred('ws-2', codexToken('ws-2'), 100) });
  const lookup = claudeSays(() => { throw new Error('no Claude request for Codex'); });
  try {
    const result = await rekeyLegacyAccounts();
    assert.deepEqual([result.rekeyed, result.checked], [1, 1]);
    assert.equal((await byCredential('codex:a'))!.id, 'ws-1:user-a');
    assert.equal((await byCredential('codex:b'))!.id, 'ws-2');
    assert.equal(legacyKey((await byCredential('codex:b'))!), false);
    assert.equal(lookup.calls.length, 0);
  } finally { lookup.restore(); }
});

test('no move without a confirmed identity: an unreadable profile or another person\'s account leaves the record, asked again later', async () => {
  await home([stored('acct-3', 'claude', 'claude:three'), stored('acct-4', 'claude', 'claude:four')], { 'claude:three': cred('acct-3', claudeToken(), 100), 'claude:four': cred('acct-4', claudeToken(), 100) });
  const lookup = claudeSays((token) => token === lookup.calls[0] ? null : { accountId: 'acct-someone-else', organizationId: 'org-1' });
  try {
    const result = await rekeyLegacyAccounts();
    assert.deepEqual([result.rekeyed, result.checked, result.waiting], [0, 0, 2]);
    for (const id of ['claude:three', 'claude:four']) assert.equal(legacyKey((await byCredential(id))!), true);
    // Within the half hour nothing is asked again; after it, it is.
    await rekeyLegacyAccounts(); assert.equal(lookup.calls.length, 2);
    await rekeyLegacyAccounts({ now: Date.now() + CLAUDE_CHECK_EVERY_MS + 1_000 }); assert.equal(lookup.calls.length, 4);
  } finally { lookup.restore(); }
});

test('one login stored under both forms: the copy with the later token stays, the other goes, whichever form it had', async () => {
  for (const legacyNewer of [false, true]) {
    await home([stored('acct-5', 'claude', 'claude:old'), stored('acct-5:org-2', 'claude', 'claude:new', { priority: 1 })],
      { 'claude:old': cred('acct-5', claudeToken(), legacyNewer ? 300 : 100), 'claude:new': cred('acct-5', claudeToken(), 200, { organizationId: 'org-2' }) });
    const lines: string[] = [];
    const lookup = claudeSays(() => ({ accountId: 'acct-5', organizationId: 'org-2' }));
    try {
      const result = await rekeyLegacyAccounts({ log: (line) => lines.push(line), mergeDuplicates: true });
      const kept = legacyNewer ? 'claude:old' : 'claude:new'; const gone = legacyNewer ? 'claude:new' : 'claude:old';
      assert.deepEqual([result.merged, result.dropped], [1, [gone]]);
      const accounts = (await loadConfig()).accounts;
      assert.deepEqual(accounts.map((a) => [a.credentialId, a.id]), [[kept, 'acct-5:org-2']]);
      const credentials = await loadCredentials();
      assert.ok(credentials[kept]); assert.equal(credentials[gone], undefined);
      assert.equal(lines.length, 1);
      for (const line of lines) for (const value of Object.values(credentials)) assert.equal(line.includes(value.accessToken) || line.includes(value.refreshToken ?? '\u0000'), false, 'no token in the log');
    } finally { lookup.restore(); }
  }
});

test('while a relay runs, a login stored under both forms is left as it is: no copy goes, no token is touched', async () => {
  await home([stored('acct-11', 'claude', 'claude:old'), stored('acct-11:org-8', 'claude', 'claude:new')],
    { 'claude:old': cred('acct-11', claudeToken(), 900), 'claude:new': cred('acct-11', claudeToken(), 100, { organizationId: 'org-8' }) });
  const [config, credentials] = [await readFile(paths().config, 'utf8'), await readFile(paths().credentials, 'utf8')];
  const lookup = claudeSays(() => ({ accountId: 'acct-11', organizationId: 'org-8' }));
  try {
    const result = await rekeyLegacyAccounts();
    assert.deepEqual([result.duplicates, result.merged, result.rekeyed, result.dropped], [1, 0, 0, []]);
    assert.equal(await readFile(paths().config, 'utf8'), config);
    assert.equal(await readFile(paths().credentials, 'utf8'), credentials);
  } finally { lookup.restore(); }
});

test('a personal mark on the copy that goes stays on the copy that is kept', async () => {
  await home([stored('acct-10', 'claude', 'claude:old', { ownership: 'personal' }), stored('acct-10:org-6', 'claude', 'claude:new')],
    { 'claude:old': cred('acct-10', claudeToken(), 100), 'claude:new': cred('acct-10', claudeToken(), 900, { organizationId: 'org-6' }) });
  const lookup = claudeSays(() => ({ accountId: 'acct-10', organizationId: 'org-6' }));
  try {
    assert.equal((await rekeyLegacyAccounts({ mergeDuplicates: true })).merged, 1);
    const accounts = (await loadConfig()).accounts;
    assert.deepEqual(accounts.map((a) => [a.credentialId, a.ownership]), [['claude:new', 'personal']]);
  } finally { lookup.restore(); }
});

test('the other copy held by the server, or a record being handed over, is never touched', async () => {
  const handing = { version: 0, uploading: true, handing: new Date().toISOString() };
  await home([stored('acct-6', 'claude', 'claude:six'), stored('acct-6:org-3', 'claude', 'claude:server', { managed: { version: 2, serverId: 's', cloudId: 'c' } }), stored('acct-7', 'claude', 'claude:seven', { managed: handing })],
    { 'claude:six': cred('acct-6', claudeToken(), 900), 'claude:server': cred('acct-6', claudeToken(), 100, { refreshToken: null }), 'claude:seven': cred('acct-7', claudeToken(), 100) });
  const before = await readFile(paths().config, 'utf8');
  const lookup = claudeSays(() => ({ accountId: 'acct-6', organizationId: 'org-3' }));
  try {
    const result = await rekeyLegacyAccounts();
    assert.deepEqual([result.rekeyed, result.merged], [0, 0]);
    assert.equal(await readFile(paths().config, 'utf8'), before);
    assert.equal(lookup.calls.length, 1, 'the record being handed over is not even asked about');
  } finally { lookup.restore(); }
});

test('a renewal saved while the identity is asked keeps its new token: a move writes only the key', async () => {
  await home([stored('acct-8', 'claude', 'claude:eight')], { 'claude:eight': cred('acct-8', claudeToken(), 100) });
  const renewed = cred('acct-8', claudeToken(), 500);
  const lookup = claudeSays(() => ({ accountId: 'acct-8', organizationId: 'org-4' }));
  const plain = rekeyIdentity.claude;
  // The relay renews and saves the login while the profile request is under way.
  rekeyIdentity.claude = async (token) => { await saveCredentials({ 'claude:eight': renewed }); return plain(token); };
  try {
    assert.equal((await rekeyLegacyAccounts()).rekeyed, 1);
    assert.equal((await byCredential('claude:eight'))!.id, 'acct-8:org-4');
    assert.deepEqual((await loadCredentials())['claude:eight'], renewed);
  } finally { lookup.restore(); }
});

test('a dropped copy written back by a relay save before its sync is removed only while nothing names it', async () => {
  await home([stored('acct-9:org-5', 'claude', 'claude:kept')], { 'claude:kept': cred('acct-9', claudeToken(), 100), 'claude:gone': cred('acct-9', claudeToken(), 50) });
  await forgetDroppedCredentials(['claude:gone', 'claude:kept']);
  assert.deepEqual(Object.keys(await loadCredentials()), ['claude:kept']);
});
