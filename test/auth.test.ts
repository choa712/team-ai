import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { importAuth } from '../src/auth.js';
import { accountKey } from '../src/storage.js';

test('imports all OAuth accounts from TeamClaude config without modifying it', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamai-import-')); const path = join(dir, 'teamclaude.json');
  const fixture = JSON.stringify({ accounts: [
    { name: 'one@example.com', type: 'oauth', accountUuid: '11111111-1111-1111-1111-111111111111', accessToken: 'access-one', refreshToken: 'refresh-one', expiresAt: 123 },
    { name: 'two@example.com', type: 'oauth', accountUuid: '22222222-2222-2222-2222-222222222222', accessToken: 'access-two', refreshToken: 'refresh-two', expiresAt: 456 },
    { name: 'api-key', type: 'api', apiKey: 'excluded' },
  ] }, null, 2);
  await writeFile(path, fixture);
  const imported = await importAuth('claude', path);
  assert.equal(imported.length, 2); assert.equal(imported[1]?.credential.accountId, '22222222-2222-2222-2222-222222222222');
  assert.equal(await readFile(path, 'utf8'), fixture);
});

test('codex-multi-auth members of one workspace stay two accounts, keyed by their user', async () => {
  const jwt = (claims: Record<string, unknown>): string => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
  const token = (user: string): string => jwt({ 'https://api.openai.com/auth': { chatgpt_account_id: 'workspace-shared', chatgpt_user_id: user } });
  const dir = await mkdtemp(join(tmpdir(), 'teamai-codex-multi-auth-members-')); const path = join(dir, 'openai-codex-accounts.json');
  await writeFile(path, JSON.stringify({ version: 1, accounts: [
    { email: 'a@corp.com', accessToken: token('user-a'), refreshToken: 'ra', expiresAt: 1, accountId: 'workspace-shared' },
    { email: 'b@corp.com', accessToken: token('user-b'), refreshToken: 'rb', expiresAt: 1, accountId: 'workspace-shared' },
    { email: 'a@corp.com', accessToken: token('user-a'), refreshToken: 'ra2', expiresAt: 2, accountId: 'workspace-shared' },
  ] }));
  const imported = await importAuth('codex', path);
  assert.deepEqual(imported.map((row) => [row.label, row.credential.accountId, row.credential.userId]), [
    ['a@corp.com', 'workspace-shared', 'user-a'],
    ['b@corp.com', 'workspace-shared', 'user-b'],
  ], 'a second member is not dropped, and a repeated member is one account');
});

test('imports every codex-multi-auth account and preserves its selected workspace', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamai-codex-multi-auth-import-')); const path = join(dir, 'openai-codex-accounts.json');
  const fixture = JSON.stringify({
    version: 1,
    activeIndex: 1,
    accounts: [
      {
        email: 'one@example.com', accountLabel: 'Personal', accessToken: 'access-one', refreshToken: 'refresh-one', expiresAt: 123,
        accountId: 'workspace-one', currentWorkspaceIndex: 1,
        workspaces: [{ id: 'workspace-old', name: 'Old', enabled: true }, { id: 'workspace-one', name: 'Personal', enabled: true }],
      },
      {
        email: 'two@example.com', accountLabel: 'Work', accessToken: 'access-two', refreshToken: 'refresh-two', expiresAt: 456,
        accountId: 'workspace-two', currentWorkspaceIndex: 0,
        workspaces: [{ id: 'workspace-two', name: 'Work', enabled: true }],
      },
      { email: 'invalid@example.com', accountId: 'missing-token' },
    ],
  }, null, 2);
  await writeFile(path, fixture);
  const imported = await importAuth('codex', path);
  assert.equal(imported.length, 2);
  assert.deepEqual(imported.map((row) => ({ label: row.label, accountId: row.credential.accountId })), [
    { label: 'one@example.com', accountId: 'workspace-one' },
    { label: 'two@example.com', accountId: 'workspace-two' },
  ]);
  assert.equal(imported[0]?.credential.refreshToken, 'refresh-one');
  assert.equal(await readFile(path, 'utf8'), fixture);
});

test('imports the Codex user alongside the workspace so workspace members stay distinct', async () => {
  const jwt = (claims: Record<string, unknown>): string => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
  const dir = await mkdtemp(join(tmpdir(), 'teamai-import-')); const path = join(dir, 'auth.json');
  await writeFile(path, JSON.stringify({ tokens: {
    access_token: jwt({ exp: 100, 'https://api.openai.com/auth': { chatgpt_account_id: 'workspace', chatgpt_user_id: 'user-b' } }),
    id_token: jwt({ email: 'b@corp.com', sub: 'auth0|b', 'https://api.openai.com/auth': { chatgpt_account_id: 'workspace' } }),
    refresh_token: 'refresh', account_id: 'workspace',
  } }));
  const [imported] = await importAuth('codex', path);
  assert.equal(imported?.label, 'b@corp.com');
  assert.equal(imported?.credential.accountId, 'workspace'); assert.equal(imported?.credential.userId, 'user-b');
});

test('a Claude credential carries its organization, and a Team seat says so in its label', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'teamai-claude-import-'));
  const original = globalThis.fetch; t.after(() => { globalThis.fetch = original; });
  let type = 'claude_team';
  globalThis.fetch = (async () => new Response(JSON.stringify({ account: { uuid: 'person', email: 'me@corp.com' }, organization: { uuid: `org-${type}`, organization_type: type } }))) as typeof fetch;
  const file = join(dir, 'credentials.json');
  await writeFile(file, JSON.stringify({ claudeAiOauth: { accessToken: 'token', refreshToken: 'refresh', expiresAt: 1 } }));
  const [team] = await importAuth('claude', file);
  assert.equal(team?.label, 'me@corp.com (Team)'); assert.equal(team?.credential.organizationId, 'org-claude_team'); assert.equal(team?.credential.accountId, 'person');
  type = 'claude_max';
  const [personal] = await importAuth('claude', file);
  assert.equal(personal?.label, 'me@corp.com'); assert.equal(personal?.credential.organizationId, 'org-claude_max');
});

test('imports the xAI sign-in from a Grok auth.json without modifying it, and skips others', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamai-grok-')); const path = join(dir, 'auth.json');
  const fixture = JSON.stringify({
    'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828': { key: 'access-grok', refresh_token: 'refresh-grok', expires_at: '2026-11-20T07:04:11.917164Z', user_id: 'user-1', email: 'g@example.com', auth_mode: 'oidc' },
    'https://acme.okta.com::client': { key: 'sso-token', user_id: 'sso-user', email: 'corp@example.com' },
  });
  await writeFile(path, fixture);
  const [result, ...rest] = await importAuth('grok', path);
  assert.equal(rest.length, 0);
  assert.equal(result!.label, 'g@example.com');
  assert.deepEqual(result!.credential, { accessToken: 'access-grok', refreshToken: 'refresh-grok', expiresAt: Date.parse('2026-11-20T07:04:11.917Z'), accountId: 'user-1' });
  assert.equal(await readFile(path, 'utf8'), fixture);
  await writeFile(path, JSON.stringify({ 'https://acme.okta.com::client': { key: 'k', user_id: 'u' } }));
  await assert.rejects(importAuth('grok', path), /No Grok sign-in/);
});

test('a Codex import keys by the ChatGPT account the token names, never a workspace or file id that is an organization id', async () => {
  // Made-up ids: the token's ChatGPT account and an OpenAI organization id.
  const chatgpt = '7f3c2a10-1111-4222-8333-00000000c0de'; const org = 'org-Fake0rgId0000000000000';
  const jwt = (claims: Record<string, unknown>): string => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.s`;
  const access = jwt({ exp: 100, 'https://api.openai.com/auth': { chatgpt_account_id: chatgpt, chatgpt_user_id: 'user-f' } });
  const dir = await mkdtemp(join(tmpdir(), 'teamai-import-org-'));
  // codex-multi-auth: the selected workspace id is the organization (how the 9/27 record came to be).
  const multi = join(dir, 'openai-codex-accounts.json');
  await writeFile(multi, JSON.stringify({ version: 1, accounts: [
    { email: 'f@example.com', accessToken: access, refreshToken: 'rf', expiresAt: 1, accountId: org, currentWorkspaceIndex: 0, workspaces: [{ id: org, name: 'Team', enabled: true }] },
    // No account in the token: nothing else to go on, so the workspace id is kept as before (rekey.ts waits on it).
    { email: 'g@example.com', accessToken: 'opaque-access', refreshToken: 'rg', expiresAt: 1, currentWorkspaceIndex: 0, workspaces: [{ id: org, name: 'Team', enabled: true }] },
  ] }));
  const imported = await importAuth('codex', multi);
  assert.deepEqual(imported.map((row) => [row.label, row.credential.accountId, row.credential.userId]), [['f@example.com', chatgpt, 'user-f'], ['g@example.com', org, undefined]]);
  // Codex CLI's auth.json: the token's claim wins over the file's account_id.
  const single = join(dir, 'auth.json');
  await writeFile(single, JSON.stringify({ tokens: { access_token: access, id_token: jwt({ email: 'f@example.com' }), refresh_token: 'rf', account_id: org } }));
  const [one] = await importAuth('codex', single);
  assert.deepEqual([one?.credential.accountId, one?.credential.userId], [chatgpt, 'user-f']);
  // The key those make is the one TeamAI Cloud derives from the token: `<ChatGPT account>:<user>`.
  assert.equal(accountKey(one!.credential), `${chatgpt}:user-f`);
});
