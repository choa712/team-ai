import { createHash, randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { claudeOrganization, codexUserId } from './auth.js';
import { withFileLock } from './process-identity.js';
import type { OAuthCredential, PersistedState, ProviderId, StoredAccount, TeamAIConfig } from './types.js';

const DEFAULT_GROK_PORT = 3458;

export function dataDir(): string {
  return process.env.TEAMAI_HOME || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'teamai');
}
export const paths = () => ({
  config: join(dataDir(), 'config.json'),
  credentials: join(dataDir(), 'credentials.json'),
  state: join(dataDir(), 'state.json'),
  server: join(dataDir(), 'server.json'),
  supervisor: join(dataDir(), 'supervisor.json'),
  codexAppBinding: join(dataDir(), 'codex-app-binding.json'),
  events: join(dataDir(), 'events.log'),
  // TeamAI Cloud enrollment: device key, pinned server key, report outbox (cloud.ts).
  // Not cloud.json: builds before the team share kept their TeamClaude Cloud key
  // there. Machines that update still have that file; it is never read or written.
  cloud: join(dataDir(), 'teamai-cloud.json'),
  // One <pid>.json per `teamai cloud run` while it reports (supervise has supervisor.json).
  cloudRuns: join(dataDir(), 'cloud-run'),
  // Requests and tokens per account and model, an hour at a time, until TeamAI Cloud confirms them (model-usage.ts).
  modelUsage: join(dataDir(), 'model-usage.json'),
});

export function defaultConfig(): TeamAIConfig {
  return { version: 1, proxy: { host: '127.0.0.1', claudePort: 3456, codexPort: 3457, grokPort: DEFAULT_GROK_PORT, controlPort: 3556, clientToken: `tai-${randomBytes(24).toString('base64url')}` }, switchThreshold: 0.98, warmupIntervalMs: 5 * 60_000, maxConcurrentPerAccount: 16, fableReserveThreshold: 0.8, accounts: [] };
}

// The port a provider's relay listens on. Grok's is optional in config (added
// later), so an older config falls back to the built-in default.
export function providerPort(proxy: TeamAIConfig['proxy'], id: ProviderId): number {
  return id === 'claude' ? proxy.claudePort : id === 'codex' ? proxy.codexPort : proxy.grokPort ?? DEFAULT_GROK_PORT;
}

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try { return JSON.parse(await readFile(path, 'utf8')) as T; } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback; throw error; }
}

// One temp file per write, not per process: a save that outlives its timeout
// can still be in flight when the next one starts, and sharing a temp name let
// the two interleave into one file.
let tempSeq = 0;
// commit, when given, is asked right before the rename and can veto it; the
// temp file is removed and false returned.
export async function atomicWrite(path: string, value: unknown, commit?: () => Promise<boolean>): Promise<boolean> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${++tempSeq}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    if (commit && !await commit()) return false;
    await rename(temp, path);
    return true;
  } finally { await rm(temp, { force: true }); }
}

// Text files that are not JSON (the Codex config.toml): same temp-and-rename,
// and the same veto as atomicWrite (asked right before the rename).
export async function atomicWriteText(path: string, contents: string, commit?: () => Promise<boolean>): Promise<boolean> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${process.pid}.${++tempSeq}.tmp`;
  try {
    await writeFile(temp, contents, { mode: 0o600 });
    if (commit && !await commit()) return false;
    await rename(temp, path);
    return true;
  } finally { await rm(temp, { force: true }); }
}


// The activity log: one line per relay event, appended as it happens. The ring
// in state.json keeps 200 events, which under a busy fleet is four minutes —
// both 2026-09-27 blips had scrolled out of it before anyone looked. Rotated
// once a write would carry the file past maxBytes; one previous file is kept
// as `.1`, so the log is bounded at twice the cap.
export async function appendLog(path: string, lines: string[], maxBytes = 8 * 1024 * 1024): Promise<void> {
  if (!lines.length) return;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const chunk = `${lines.join('\n')}\n`;
  let size = 0;
  try { size = (await stat(path)).size; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  if (size > 0 && size + Buffer.byteLength(chunk) > maxBytes) await rename(path, `${path}.1`);
  await appendFile(path, chunk, { mode: 0o600 });
}

export async function loadConfig(): Promise<TeamAIConfig> { return readJson(paths().config, defaultConfig()); }
export async function saveConfig(config: TeamAIConfig): Promise<void> { await atomicWrite(paths().config, config); }
// Every read-modify-write of config.json holds this lock from the read to the
// write. The TeamAI Cloud collector flips `enabled` in the background, and a
// write from an older read would undo its block or drop an account added since.
export async function withConfigLock<T>(fn: () => Promise<T>): Promise<T> { return withFileLock(`${paths().config}.lock`, fn); }
export async function loadCredentials(): Promise<Record<string, OAuthCredential>> { return readJson(paths().credentials, {}); }
export async function saveCredentials(value: Record<string, OAuthCredential>): Promise<void> { await atomicWrite(paths().credentials, value); }
// The file exactly as stored, for a writer that must not overwrite what another
// process (a re-login in the TUI) wrote after it last looked.
export async function readCredentialsText(): Promise<string> {
  try { return await readFile(paths().credentials, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return ''; throw error; }
}
// Write only if the file still reads as expected; false means it changed since
// and nothing was written. The check sits after the temp write, so a save
// delayed for minutes is judged against the file as it is when it lands.
export async function saveCredentialsIfUnchanged(value: Record<string, OAuthCredential>, expected: string, current: () => boolean = () => true): Promise<boolean> {
  return atomicWrite(paths().credentials, value, async () => current() && await readCredentialsText() === expected);
}
export async function loadState(): Promise<PersistedState> { return readJson(paths().state, { version: 1, accounts: {}, events: [] }); }
export async function saveState(value: PersistedState, commit?: () => Promise<boolean>): Promise<boolean> { return atomicWrite(paths().state, value, commit); }

// The key a stored account is known by: the account id, plus the user for a
// Codex workspace that several members share, or the organization for a Claude
// person who holds more than one subscription.
export function accountKey(credential: OAuthCredential): string {
  if (credential.userId) return `${credential.accountId}:${credential.userId}`;
  return credential.organizationId ? `${credential.accountId}:${credential.organizationId}` : credential.accountId;
}

// Codex accounts stored before the user joined the key are keyed by the
// workspace alone. Such a record is adopted only when it holds the same user;
// another member of that workspace gets a row of their own instead of
// overwriting it.
async function legacyAccount(config: TeamAIConfig, credentials: Record<string, OAuthCredential>, provider: ProviderId, label: string, credential: OAuthCredential): Promise<StoredAccount | undefined> {
  if (credential.organizationId) return legacyClaudeAccount(config, credentials, provider, credential);
  if (!credential.userId) return undefined;
  return config.accounts.find((a) => {
    if (a.provider !== provider || a.id !== credential.accountId) return false;
    // The held token's user decides when it has one; the label (an email) is
    // only a fallback, since two members without an email claim share a label.
    const held = credentials[a.credentialId]; const heldUser = held ? codexUserId(held.accessToken) : null;
    return heldUser ? heldUser === credential.userId : a.label === label;
  });
}

// Claude accounts stored before the organization joined the key are keyed by
// the person alone. Such a record is adopted when its token belongs to the same
// organization, or when its token can no longer be renewed: a re-login usually
// follows exactly that, and keeping the dead record beside the new one would
// leave a duplicate that only errors. A Claude token is opaque, so telling
// takes a profile call; only when upstream cannot be reached does the login get
// a row of its own — a duplicate can be disabled, an overwritten subscription
// cannot be recovered.
async function legacyClaudeAccount(config: TeamAIConfig, credentials: Record<string, OAuthCredential>, provider: ProviderId, credential: OAuthCredential): Promise<StoredAccount | undefined> {
  for (const a of config.accounts) {
    if (a.provider !== provider || a.id !== credential.accountId) continue;
    const held = credentials[a.credentialId]; if (!held) continue;
    if (held.organizationId) { if (held.organizationId === credential.organizationId) return a; continue; }
    const found = await claudeOrganization(held);
    if (found === 'lost') return a;
    if (found === 'unknown') continue;
    // A renewal spent the stored refresh token, so the renewed credential is
    // kept even when this login turns out to be another organization's.
    if (found.renewed) credentials[a.credentialId] = { ...found.renewed, ...(found.organizationId ? { organizationId: found.organizationId } : {}) };
    if (found.organizationId === credential.organizationId) return a;
  }
  return undefined;
}

// `personal` marks the account the user's own for TeamAI Cloud (`--private`);
// without it a re-login keeps whatever ownership the account already had.
//
// A hand-over to TeamAI Cloud under way reads one of this provider's refresh tokens and may send it.
// Which account a sign-in lands on is known only after the legacy lookups, which may renew a stored
// token; so while any of this provider's accounts is being handed over (seconds, 5 minutes at most), a
// sign-in or import waits for it to end before anything is looked up, renewed or written. It waits
// rather than fails: the credential it carries may be one a finished OAuth sign-in cannot give again.
export async function upsertAccount(provider: ProviderId, label: string, credential: OAuthCredential, options: { personal?: boolean } = {}): Promise<StoredAccount> {
  for (;;) {
    const done = await withConfigLock(async () => {
      if ((await loadConfig()).accounts.some((a) => a.provider === provider && handingNow(a))) return null;
      return upsertLocked(provider, label, credential, options);
    });
    if (done) return done;
    await new Promise((resolve) => setTimeout(resolve, HANDING_POLL_MS));
  }
}
// How often a sign-in looks again while a hand-over is under way (tests make it shorter).
export let HANDING_POLL_MS = 1_000;
export const setHandingPollMs = (ms: number): void => { HANDING_POLL_MS = ms; };

async function upsertLocked(provider: ProviderId, label: string, credential: OAuthCredential, options: { personal?: boolean }): Promise<StoredAccount> {
  const config = await loadConfig();
  const credentials = await loadCredentials();
  const key = accountKey(credential);
  const existing = config.accounts.find((a) => a.provider === provider && a.id === key) || await legacyAccount(config, credentials, provider, label, credential);
  const credentialId = existing?.credentialId || `${provider}:${key}`;
  const account: StoredAccount = existing || { id: key, provider, label, enabled: true, priority: null, credentialId, createdAt: new Date().toISOString() };
  // A migrated record keeps its credentialId, so its saved usage history stays attached.
  account.id = key;
  account.label = label || account.label;
  // A sign-in or import now: the cloud reads it to see a re-login clear a refused refresh.
  account.loggedInAt = new Date().toISOString();
  if (options.personal) account.ownership = 'personal';
  // A sign-in releases an account held by an upload whose result was not known: renewing it here is
  // this sign-in's own login, not the refresh token the server may hold.
  if (account.managed?.uploading) delete account.managed;
  if (!existing) config.accounts.push(account);
  credentials[credentialId] = credential;
  await saveCredentials(credentials);
  await saveConfig(config);
  return account;
}

export async function removeAccount(credentialId: string): Promise<boolean> {
  return withConfigLock(async () => {
    const config = await loadConfig(); const credentials = await loadCredentials(); const before = config.accounts.length;
    // Not while a hand-over to TeamAI Cloud is under way: it read this account's refresh token.
    if (handingNow(config.accounts.find((account) => account.credentialId === credentialId))) return false;
    config.accounts = config.accounts.filter((account) => account.credentialId !== credentialId); delete credentials[credentialId];
    if (config.accounts.length === before) return false;
    await Promise.all([saveConfig(config), saveCredentials(credentials)]); return true;
  });
}

// TeamAI Cloud's `remove` (choa 2026-12-03, "PC 에서 빼기"): the same removal as by hand, under the same
// lock, of an account an administrator took off this PC, whether the server or a sign-in here put it
// here. An account marked personal on this PC stays, and one being handed over waits for a later cycle.
// `stillWanted`, asked under the same lock with the files as they are then, can refuse ('changed'): the
// reason the caller decided to remove the account no longer holds (rekey.ts sameAsManagedNow).
export async function removeAccountForCloud(credentialId: string, stillWanted?: (config: TeamAIConfig, credentials: Record<string, OAuthCredential>, account: StoredAccount) => boolean): Promise<'removed' | 'personal' | 'busy' | 'missing' | 'changed'> {
  return withConfigLock(async () => {
    const config = await loadConfig(); const account = config.accounts.find((a) => a.credentialId === credentialId);
    if (!account) return 'missing';
    if (account.ownership === 'personal') return 'personal';
    if (handingNow(account)) return 'busy';
    const credentials = await loadCredentials();
    if (stillWanted && !stillWanted(config, credentials, account)) return 'changed';
    config.accounts = config.accounts.filter((a) => a.credentialId !== credentialId); delete credentials[credentialId];
    await Promise.all([saveConfig(config), saveCredentials(credentials)]); return 'removed';
  });
}

// One server account (`managed.serverId`) held under two or more server-managed records
// (managed-logins.ts removeDuplicateLogins): the relay removes a copy only while, under the config lock
// with the files as they are then, both it and the record kept (`keep`) are still server-managed records
// of that provider and that server account, neither being uploaded. A kept record gone, moved to another
// server account or taken back by an upload, and nothing is removed (removeAccountForCloud 'changed').
export const duplicateOfKept = (keep: string, serverId: string) => (config: TeamAIConfig, _credentials: Record<string, OAuthCredential>, account: StoredAccount): boolean => {
  const heldAs = (a: StoredAccount | undefined): boolean => !!a && a.provider === account.provider && !!a.managed && !a.managed.uploading && a.managed.serverId === serverId;
  return heldAs(account) && heldAs(config.accounts.find((a) => a.credentialId === keep));
};

// ---------------------------------------------------------------------------
// Server-managed company accounts (bs-teamai-cloud security design 4.18.8)

export type ManagedInfo = { version: number; serverId: string; cloudId: string; expiresAt: string };

// The token TeamAI Cloud handed out for an account it renews: an access token and its expiry, never a
// refresh token. The account is added when this PC does not hold it yet, and an account this PC
// signed in to separately is taken over: its refresh token is dropped, so this PC never renews it,
// and the provider ids it was signed in with stay.
export async function putManagedAccount(provider: ProviderId, accountKeyValue: string, label: string, credential: OAuthCredential, managed: ManagedInfo): Promise<StoredAccount> {
  return withConfigLock(async () => {
    const config = await loadConfig(); const credentials = await loadCredentials();
    const existing = config.accounts.find((a) => a.provider === provider && a.id === accountKeyValue);
    const credentialId = existing?.credentialId ?? `${provider}:${accountKeyValue}`;
    const account: StoredAccount = existing ?? { id: accountKeyValue, provider, label, enabled: true, priority: null, credentialId, createdAt: new Date().toISOString() };
    if (!existing) config.accounts.push(account);
    account.label = account.label || label;
    // A company account: a personal declaration cannot stand on an account the server hands out.
    delete account.ownership;
    account.managed = { ...managed, receivedAt: new Date().toISOString() };
    const held = credentials[credentialId];
    credentials[credentialId] = held
      ? { ...held, accessToken: credential.accessToken, expiresAt: credential.expiresAt, refreshToken: null, accountId: held.accountId || credential.accountId }
      : { ...credential, refreshToken: null };
    await saveCredentials(credentials);
    // config.json not written: the login file goes back as it was, so a local login is never left
    // without its refresh token on an account config.json does not mark server-managed.
    try { await saveConfig(config); } catch (error) {
      if (held) credentials[credentialId] = held; else delete credentials[credentialId];
      await saveCredentials(credentials).catch(() => undefined);
      throw error;
    }
    return account;
  });
}

// Forget a server-managed account: off the fleet, and its access token off disk (login.drop, or the
// account left the list the server gives this PC). A separately signed-in account is not touched.
export async function dropManagedAccount(credentialId: string): Promise<boolean> {
  return withConfigLock(async () => {
    const config = await loadConfig(); const account = config.accounts.find((a) => a.credentialId === credentialId);
    if (!account?.managed) return false;
    const credentials = await loadCredentials();
    config.accounts = config.accounts.filter((a) => a.credentialId !== credentialId); delete credentials[credentialId];
    await Promise.all([saveConfig(config), saveCredentials(credentials)]);
    return true;
  });
}

// The same with no relay running, for the collector, which never reads credentials.json: the account
// leaves config.json, so no relay start serves it again, and its access token goes when one starts
// (pruneManagedLeftovers).
export async function forgetManagedAccount(credentialId: string): Promise<boolean> {
  return withConfigLock(async () => {
    const config = await loadConfig();
    if (!config.accounts.some((a) => a.credentialId === credentialId && a.managed)) return false;
    config.accounts = config.accounts.filter((a) => a.credentialId !== credentialId);
    await saveConfig(config);
    return true;
  });
}

// At the relay's start: an access token no account names and with no refresh token beside it is a
// server-managed account forgotten while no relay ran. Nothing can use it; it is deleted.
export async function pruneManagedLeftovers(): Promise<number> {
  return withConfigLock(async () => {
    const config = await loadConfig(); const credentials = await loadCredentials();
    const named = new Set(config.accounts.map((a) => a.credentialId));
    const leftovers = Object.keys(credentials).filter((id) => !named.has(id) && !credentials[id]!.refreshToken);
    for (const id of leftovers) delete credentials[id];
    if (leftovers.length) await saveCredentials(credentials);
    return leftovers.length;
  });
}

// `teamai cloud upload` marks the account first, so a running relay stops renewing it before its
// refresh token is read and sent; then either finishes the hand-over or takes the mark back.
// `skipPersonal` (the offer, 2026-12-03): an account marked personal is not marked and null comes back.
// The check and the mark are one step under the config lock, and `teamai ownership ... personal` (and
// the dashboard's m) refuse an account marked as being handed over, so no personal account can be
// read and sent by an offer.
export async function markUploading(credentialId: string, on: boolean, options: { skipPersonal?: boolean } = {}): Promise<StoredAccount | null> {
  return withConfigLock(async () => {
    const config = await loadConfig(); const account = config.accounts.find((a) => a.credentialId === credentialId);
    if (!account) return null;
    if (on && options.skipPersonal && account.ownership === 'personal') return null;
    if (on) account.managed = { version: account.managed?.version ?? 0, uploading: true, handing: new Date().toISOString() };
    else if (account.managed?.uploading) delete account.managed;
    await saveConfig(config);
    return account;
  });
}

// A hand-over under way, started less than 5 minutes ago (one older is a process that stopped mid-way).
export const HANDING_MAX_MS = 5 * 60_000;
export const handingNow = (account: StoredAccount | undefined): boolean => {
  const since = Date.parse(account?.managed?.handing ?? '');
  return !!account?.managed?.uploading && Number.isFinite(since) && Date.now() - since < HANDING_MAX_MS;
};

// The hand-over ended without the account turning server-managed but it stays held (the outcome was
// not known): a sign-in may release it again.
export async function endHanding(credentialId: string): Promise<void> {
  await withConfigLock(async () => {
    const config = await loadConfig(); const account = config.accounts.find((a) => a.credentialId === credentialId);
    if (!account?.managed?.handing) return;
    delete account.managed.handing; await saveConfig(config);
  });
}

// The server took the login: the refresh token is the server's alone now (it already renewed it once,
// so the one here is spent) and is dropped. The account stays, as a server-managed one, with the
// access token it holds until the server's next one arrives (the collector asks right after).
// `sent` is the tokenGeneration of the refresh token that went: when the account here is no longer the
// one being handed over (deleted and added again, signed in to again), nothing is touched and false
// comes back, so a new login is never spent by an earlier hand-over.
export async function finishUpload(credentialId: string, managed: Omit<ManagedInfo, 'expiresAt'>, sent?: string): Promise<boolean> {
  return withConfigLock(async () => {
    const config = await loadConfig(); const credentials = await loadCredentials();
    const account = config.accounts.find((a) => a.credentialId === credentialId); const held = credentials[credentialId];
    if (!account || !held) return false;
    // Still the login that went: marked as being handed over, or already finished by this hand-over (a
    // relay save may have written the spent token back, and it is taken off again).
    if (sent !== undefined && ((!account.managed?.uploading && account.managed?.serverId !== managed.serverId) || tokenGeneration(held.refreshToken) !== sent)) return false;
    account.managed = { ...managed, receivedAt: new Date().toISOString() };
    delete account.ownership;
    credentials[credentialId] = { ...held, refreshToken: null };
    await saveCredentials(credentials);
    await saveConfig(config);
    return true;
  });
}

// Names a refresh token without holding it: what a hand-over sent, compared at its finish.
export const tokenGeneration = (refreshToken: string | null | undefined): string => createHash('sha256').update(refreshToken ?? '').digest('hex');

// Whether the account is still the one a hand-over read: marked as being handed over, holding the same
// refresh token. The relay checks it before it takes a hand-over into memory.
export async function stillHandingOver(credentialId: string, sent: string): Promise<boolean> {
  const config = await loadConfig(); const account = config.accounts.find((a) => a.credentialId === credentialId);
  return !!account?.managed?.uploading && tokenGeneration((await loadCredentials())[credentialId]?.refreshToken) === sent;
}
