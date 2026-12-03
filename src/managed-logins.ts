// Company accounts TeamAI Cloud signs in and renews (bs-teamai-cloud security design 4.18; the server's
// login API, feature/261202-server-logins).
//
// The server holds the account's refresh token and is the only one that renews it: two refreshers of
// one rotating refresh token sign each other out. This PC gets an access token and its expiry, keeps
// no refresh token, and never asks the provider for a new token. Two parts live here:
//
// - pollLogins(), run after a signed report answer: POST logins/access every 5 minutes, and sooner
//   when a held token is within 10 minutes of expiry or was refused upstream (sent back as `stale`).
//   The answer's list is the whole truth: a company account it names is added, or a separate sign-in
//   to the same account is taken over; a server-managed account it no longer names, or names in
//   `drop`, is forgotten;
// - uploadLogin(), `teamai cloud upload <account>`: an administrator hands an account this PC is
//   signed in to over to the server, with a one-time code from the dashboard read from stdin;
// - the offer (choa 2026-12-03): the access answer's `offer` names company accounts the server holds no
//   working login for. One this PC is signed in to itself is handed over the same way, with
//   `"auto": true` and the server's account id instead of a code, plus its current access token (with
//   at least HAND_OVER_ACCESS_MIN_MS left) so the server can check whose login it is before it renews
//   anything. Nothing else is ever sent: an account not offered, or one this PC marks personal, stays
//   here as it is;
// - the remove list (choa 2026-12-03, "PC 에서 빼기"): the access answer's `remove` names company
//   accounts an administrator took off this PC. Each one here with that provider and provider account
//   id goes, a sign-in made on this PC included, the way `teamai accounts` removes one; one this PC
//   marks personal stays, and one being handed over or renewed waits for a later cycle;
// - one server account held twice (2026-12-03): two or more server-managed records with one server id,
//   after the server merged two of its account rows into one. One stays (keptCopy) and the running relay
//   removes the others (removeDuplicateLogins).
//
// Both calls are signed like a report (only the path line differs) and their answers count only when
// the pinned server key signed them for this very request (loginResponseSigningText).
//
// The relay alone writes credentials.json: the collector hands it each access token over the control
// port (POST /managed) and never reads the file. The upload is a command the administrator runs, not
// the collector, and reads the one account's refresh token it hands over.
import { createInterface } from 'node:readline/promises';
import { claudeIdentity, codexIdentity } from './auth.js';
import { maskLabel } from './redact.js';
import { legacyKey, organizationKeyed } from './rekey.js';
import { cloudInternals, loadCloud, type CloudStore, type RelayView } from './cloud.js';
import { CLOUD_PROVIDERS, cloudAccountId, loginResponseSigningText, requestSigningTextAt, responseSignatureVerifies, serverKeyFromSpki, sha256Hex, signWithDeviceKey, UUID, type CloudProvider } from './cloud-protocol.js';
import { withFileLock } from './process-identity.js';
import { accountKey, endHanding, finishUpload, forgetManagedAccount, handingNow, loadConfig, loadCredentials, markUploading, tokenGeneration, withConfigLock } from './storage.js';
import type { OAuthCredential, StoredAccount, TeamAIConfig } from './types.js';

export const LOGIN_PATHS = {
  upload: (collector: string): string => `/api/v1/collectors/${collector}/logins/upload`,
  access: (collector: string): string => `/api/v1/collectors/${collector}/logins/access`,
};

// How often the list is asked for, how long before expiry a held token is asked for again, and the
// least time between two asks whatever is due (the server takes 30 a minute from a device).
export const ACCESS_EVERY_MS = 5 * 60_000;
export const REFETCH_BEFORE_MS = 10 * 60_000;
export const ACCESS_MIN_GAP_MS = 60_000;
// An offered account goes with its current access token so the server can check whose login it is
// before it renews anything (a renewal spends this PC's refresh token). One with less than this left
// waits for the relay's own renewal and goes on a later cycle while it is still offered.
export const HAND_OVER_ACCESS_MIN_MS = 2 * 60_000;
// The error the relay sets on a server-managed account whose token expired or was refused upstream
// (account-pool.ts ManagedTokenUnavailable).
const STALE_ERROR = /^server-managed token/;
// The dashboard's one-time code: `tlu_` and 22 base64url characters.
const UPLOAD_CODE = /^tlu_[A-Za-z0-9_-]{22}$/;

// The account id the reports and the commands use for a stored account: the one the server gave a
// server-managed account, else the one derived from its key.
export const cloudIdOf = (account: StoredAccount): string => account.managed?.cloudId ?? cloudAccountId(account.provider as CloudProvider, account.id);

// ---------------------------------------------------------------------------
// Signed calls

type Signed = { status: number; answer: Record<string, unknown> | null; verified: boolean } | null;

// One signed POST to a login path. The answer is kept only when the pinned server key signed it for
// this request (path, timestamp and body); otherwise only its status is. Null when the server did not
// answer at all.
async function signedPost(store: CloudStore, path: string, payload: Record<string, unknown>, signal?: AbortSignal): Promise<Signed> {
  const text = JSON.stringify(payload);
  const timestamp = Math.floor(Date.now() / 1000); const requestSha = sha256Hex(text);
  const signature = signWithDeviceKey(store.privateKey, requestSigningTextAt(store.origin, path, store.collectorId!, timestamp, requestSha));
  let reply: Awaited<ReturnType<typeof cloudInternals.post>>;
  try {
    reply = await cloudInternals.post(`${store.origin}${path}`, { 'content-type': 'application/json', 'teamai-collector': store.collectorId!, 'teamai-timestamp': String(timestamp), 'teamai-signature': `ed25519=${signature}` }, text, signal);
  } catch { return null; }
  const serverKey = store.serverPublicKey ? serverKeyFromSpki(store.serverPublicKey) : null;
  const signedText = loginResponseSigningText(store.origin, store.collectorId!, path, timestamp, requestSha, reply.status, sha256Hex(reply.bytes));
  const verified = !!serverKey && !!store.serverFingerprint && responseSignatureVerifies(serverKey.key, store.serverFingerprint, reply.header('teamai-response-signature'), signedText);
  return { status: reply.status, answer: verified ? cloudInternals.parseJson(reply.bytes) : null, verified };
}

// ---------------------------------------------------------------------------
// The list (POST logins/access)

export interface ServerLogin {
  serverId: string; provider: CloudProvider; cloudId: string; name: string | null;
  accessToken: string; expiresAt: number; expiresIso: string; version: number;
}

// The signed 200 of logins/access. The list is the whole truth, so it is taken whole or not at all:
// one entry that is not well formed, a drop list that is not one, or more entries than any PC holds,
// and the answer is null and nothing held changes.
const MAX_LOGINS = 500;
export function parseLogins(answer: Record<string, unknown> | null): { logins: ServerLogin[]; drop: Set<string> } | null {
  if (!answer || !Array.isArray(answer.logins) || answer.logins.length > MAX_LOGINS) return null;
  if (answer.drop !== undefined && (!Array.isArray(answer.drop) || answer.drop.length > MAX_LOGINS || !answer.drop.every((id) => typeof id === 'string' && UUID.test(id)))) return null;
  const logins: ServerLogin[] = [];
  for (const item of answer.logins) {
    const v = item as Record<string, unknown> | null;
    if (!v || typeof v !== 'object' || typeof v.accountId !== 'string' || !UUID.test(v.accountId) || !CLOUD_PROVIDERS.includes(v.provider as CloudProvider)) return null;
    if (typeof v.providerAccountId !== 'string' || !UUID.test(v.providerAccountId) || typeof v.accessToken !== 'string' || !v.accessToken || v.accessToken.length > 16_384) return null;
    const expiresAt = typeof v.expiresAt === 'string' ? Date.parse(v.expiresAt) : NaN;
    if (!Number.isFinite(expiresAt) || !Number.isSafeInteger(v.version) || (v.version as number) < 1) return null;
    if (v.name !== null && v.name !== undefined && typeof v.name !== 'string') return null;
    const name = typeof v.name === 'string' && v.name.length > 0 && v.name.length <= 300 ? v.name : null;
    logins.push({ serverId: v.accountId.toLowerCase(), provider: v.provider as CloudProvider, cloudId: v.providerAccountId.toLowerCase(), name, accessToken: v.accessToken, expiresAt, expiresIso: v.expiresAt as string, version: v.version as number });
  }
  const drop = new Set(((answer.drop ?? []) as string[]).map((id) => id.toLowerCase()));
  return { logins, drop };
}

// One entry of the access answer's `offer` (a company account the server wants a login for) or `remove`
// (one an administrator took off this PC): { accountId, provider, providerAccountId }.
export interface Offer { serverId: string; provider: CloudProvider; cloudId: string }

// The access answer's `offer` or `remove`. Missing (a server older than the field) is an empty list. One
// entry that is not well formed, or more than any PC holds, and the whole field is ignored: nothing is
// sent or deleted on an answer the PC cannot read. The login list is read on its own and is not affected.
function parseAccountList(list: unknown): Offer[] | null {
  if (list === undefined) return [];
  if (!Array.isArray(list) || list.length > MAX_LOGINS) return null;
  const entries: Offer[] = [];
  for (const item of list) {
    const v = item as Record<string, unknown> | null;
    if (!v || typeof v !== 'object' || typeof v.accountId !== 'string' || !UUID.test(v.accountId) || !CLOUD_PROVIDERS.includes(v.provider as CloudProvider)) return null;
    if (typeof v.providerAccountId !== 'string' || !UUID.test(v.providerAccountId)) return null;
    entries.push({ serverId: v.accountId.toLowerCase(), provider: v.provider as CloudProvider, cloudId: v.providerAccountId.toLowerCase() });
  }
  return entries;
}
export const parseOffer = (answer: Record<string, unknown> | null): Offer[] | null => parseAccountList(answer?.offer);
export const parseRemove = (answer: Record<string, unknown> | null): Offer[] | null => parseAccountList(answer?.remove);

const matches = (account: StoredAccount, login: ServerLogin): boolean =>
  account.provider === login.provider && (account.managed?.serverId === login.serverId || cloudIdOf(account) === login.cloudId);

// The provider's own ids for a token the server handed out, so an account first met here gets the key
// a sign-in on this PC would give it. Codex reads them from the token; Claude asks its profile. Tests
// replace these.
export const tokenIdentity: Record<CloudProvider, (accessToken: string) => Promise<Pick<OAuthCredential, 'accountId' | 'organizationId' | 'userId'> | null>> = {
  claude: (accessToken) => claudeIdentity(accessToken),
  codex: async (accessToken) => codexIdentity(accessToken),
};

// Where a login lands: the account this PC already holds for it (its key and provider ids stay), or a
// new one under the key its token's ids give, when that key is the account the server named. A token
// whose ids cannot be read or give another account still lands, under a key of its own.
async function placeLogin(local: StoredAccount | undefined, login: ServerLogin): Promise<{ key: string; label: string; credential: OAuthCredential }> {
  const label = login.name ?? `${login.provider} company account`;
  const base = { accessToken: login.accessToken, refreshToken: null, expiresAt: login.expiresAt };
  if (local) return { key: local.id, label, credential: { ...base, accountId: '' } };
  const ids = await tokenIdentity[login.provider](login.accessToken).catch(() => null);
  const key = ids ? accountKey({ ...base, ...ids }) : null;
  return { key: key && cloudAccountId(login.provider, key) === login.cloudId ? key : `cloud:${login.cloudId}`, label, credential: { ...base, accountId: ids?.accountId ?? '', ...(ids?.organizationId ? { organizationId: ids.organizationId } : {}), ...(ids?.userId ? { userId: ids.userId } : {}) } };
}

// Hand a login to the relay, which writes credentials.json and takes the token into its pool.
async function putLogin(config: TeamAIConfig, login: ServerLogin, placed: Awaited<ReturnType<typeof placeLogin>>, signal?: AbortSignal): Promise<boolean> {
  const answer = await cloudInternals.relayPost(config, '/managed', { action: 'put', provider: login.provider, accountKey: placed.key, label: placed.label, version: login.version, serverId: login.serverId, cloudId: login.cloudId, expiresAt: login.expiresIso, credential: placed.credential }, signal);
  return cloudInternals.answered(answer) && answer.status === 200;
}

// Tell the relay to forget a server-managed account. With no relay running there is no token in use:
// the account leaves config.json here (this process never reads credentials.json), and the relay's
// next start deletes the token it left.
export async function dropManaged(config: TeamAIConfig, account: StoredAccount, signal?: AbortSignal): Promise<boolean> {
  const answer = await cloudInternals.relayPost(config, '/managed', { action: 'drop', credentialId: account.credentialId }, signal);
  if (cloudInternals.answered(answer) && answer.status === 200) return true;
  // The relay did not confirm: the account leaves config.json here, so no relay start loads it again.
  await forgetManagedAccount(account.credentialId);
  return !(await relayRoutes(config, account.provider as CloudProvider, cloudIdOf(account), signal));
}

// Whether a relay still routes requests to the account with this cloud id: false when no relay runs,
// or its sync shows the account gone or switched off (a request under way finishing); true when it
// still serves it or did not answer, so a drop is tried again.
export async function relayRoutes(config: TeamAIConfig, provider: CloudProvider, cloudId: string, signal?: AbortSignal): Promise<boolean> {
  const sync = await cloudInternals.relayCall(config, '/sync', { method: 'POST', signal });
  if (!cloudInternals.answered(sync)) return !sync.down;
  if (sync.status !== 200 || !Array.isArray(sync.json?.accounts)) return true;
  return (sync.json!.accounts as Array<{ provider?: unknown; id?: unknown; enabled?: unknown }>).some((a) => a.provider === provider && typeof a.id === 'string' && a.enabled !== false
    && (cloudAccountId(provider, a.id) === cloudId || a.id === `cloud:${cloudId}`));
}

export interface LoginsOutcome { outcome: 'received' | 'unreachable' | 'unverified' | 'refused' | 'malformed'; status?: number; received: number; dropped: number; failed: number; handOver?: HandOverCount; removal?: RemovalCount; duplicates?: RemovalCount }
// What the `remove` of one access answer came to: accounts that left this PC, ones kept because they are
// marked personal here, and ones asked again next cycle (a hand-over or a renewal under way). The same
// for the second records of one server account it took off (`duplicates`).
export interface RemovalCount { removed: number; personalKept: number; waiting: number }
type Tally = { total: number; at?: string; personalKept: number };
// A running total of what left this PC, with the time of the last; the personal ones kept are this
// answer's count (the server keeps naming them). An answer not read leaves it as it was.
const tallied = (before: Tally | undefined, count: RemovalCount | undefined, at: string): Tally | undefined =>
  count && (before || count.removed || count.personalKept) ? { total: (before?.total ?? 0) + count.removed, ...(count.removed ? { at } : before?.at ? { at: before.at } : {}), personalKept: count.personalKept } : before;
// What the offer of one access answer came to: accounts offered that this PC holds itself, how many
// went over, and the last refusal or failure in a short form (status and reason, never a token).
export interface HandOverCount { offered: number; handed: number; notHanded: number; last?: string }
export interface PollOptions { force?: boolean; signal?: AbortSignal; offers?: boolean; log?: (line: string) => void }

type Row = { id: string; error?: string | null; tokenExpiresAt?: string | null };
function relayRows(view: RelayView): Map<string, Row> {
  const rows = new Map<string, Row>();
  for (const [provider, group] of Object.entries(view.report?.providers ?? {})) for (const row of (group as { accounts?: Row[] } | undefined)?.accounts ?? []) rows.set(`${provider}\n${row.id}`, row);
  return rows;
}

// Ask for the list when it is due, and apply it. Runs only with a relay that answers: the relay alone
// writes the tokens, and with none running there is nothing to serve them to (a PC linked to TeamAI
// Cloud starts its relay with no account for this). Callers hold the cloud lock. Null when not due.
export async function pollLogins(store: CloudStore, view: RelayView, options: PollOptions = {}): Promise<LoginsOutcome | null> {
  if (!view.running || !store.collectorId) return null;
  const now = Date.now(); const config = await loadConfig(); const rows = relayRows(view);
  const held = config.accounts.filter((a) => a.managed && !a.managed.uploading && CLOUD_PROVIDERS.includes(a.provider as CloudProvider));
  // Refused upstream or expired: asked for again, naming the version that failed.
  const stale = held.filter((a) => a.managed!.serverId && STALE_ERROR.test(rows.get(`${a.provider}\n${a.id}`)?.error ?? '')).map((a) => ({ accountId: a.managed!.serverId!, version: a.managed!.version }));
  const soon = held.some((a) => { const expiry = Date.parse(rows.get(`${a.provider}\n${a.id}`)?.tokenExpiresAt ?? a.managed!.expiresAt ?? ''); return !Number.isFinite(expiry) || expiry - now < REFETCH_BEFORE_MS; });
  const last = Date.parse(store.logins?.at ?? '') || 0;
  if (!options.force && now - last < ACCESS_EVERY_MS && !((stale.length > 0 || soon) && now - last >= ACCESS_MIN_GAP_MS)) return null;

  const outcome: LoginsOutcome = { outcome: 'received', received: 0, dropped: 0, failed: 0 };
  const finish = async (result: LoginsOutcome): Promise<LoginsOutcome> => {
    // Removals add up with the time of the last; the personal ones kept are this answer's count (the
    // server keeps naming them until it is told otherwise). An answer not read leaves both as they were.
    const removed = tallied(store.logins?.removed, result.removal, new Date(now).toISOString());
    const duplicates = tallied(store.logins?.duplicates, result.duplicates, new Date(now).toISOString());
    store.logins = { at: new Date(now).toISOString(), outcome: result.outcome, ...(result.status !== undefined ? { status: result.status } : {}), held: (await loadConfig()).accounts.filter((a) => a.managed && !a.managed.uploading).length,
      ...(result.handOver?.offered ? { handOver: { at: new Date(now).toISOString(), ...result.handOver } } : store.logins?.handOver ? { handOver: store.logins.handOver } : {}),
      ...(removed ? { removed } : {}), ...(duplicates ? { duplicates } : {}) };
    await cloudInternals.saveCloud(store); return result;
  };
  const reply = await signedPost(store, LOGIN_PATHS.access(store.collectorId), stale.length ? { stale } : {}, options.signal);
  // No answer, or one this key did not sign: what is held is used until it expires, and asked for again.
  if (!reply) return finish({ ...outcome, outcome: 'unreachable' });
  if (reply.status !== 200) return finish({ ...outcome, outcome: 'refused', status: reply.status });
  if (!reply.verified) return finish({ ...outcome, outcome: 'unverified', status: 200 });
  const list = parseLogins(reply.answer);
  if (!list) return finish({ ...outcome, outcome: 'malformed', status: 200 });

  // `remove` (choa 2026-12-03): accounts an administrator took off this PC. A login it names is not
  // taken, and the account goes below whoever put it here. Not readable: nothing is removed.
  const removal = parseRemove(reply.answer);
  if (!removal) options.log?.('TeamAI Cloud: 서버가 보낸 빼기 목록(remove)을 읽지 못해 이번에는 아무 계정도 빼지 않았습니다.');
  const named = (entry: { provider: string; cloudId: string }): boolean => (removal ?? []).some((r) => r.provider === entry.provider && r.cloudId === entry.cloudId);
  const removalCount: RemovalCount = { removed: 0, personalKept: 0, waiting: 0 };
  const staleIds = new Set(stale.map((s) => s.accountId));
  // The logins this answer lands: not dropped, not removed.
  const landing = list.logins.filter((login) => !list.drop.has(login.serverId) && !named(login));
  // One server account held under two or more records goes down to one before the list lands. The others
  // leave through the relay, and its token lands on the record kept whatever the relay answered: a copy
  // refused (marked personal) or whose answer was lost is never written over or given the server's token.
  const duplicates: RemovalCount = { removed: 0, personalKept: 0, waiting: 0 };
  const kept = await removeDuplicateLogins(config, landing, duplicates, options);
  for (const login of landing) {
    // An account still marked as being uploaded is one whose upload result was not known (the upload
    // itself holds the cloud lock): listed, the server has it, and it turns server-managed here.
    const keep = kept.get(`${login.provider}\n${login.serverId}`);
    const local = (keep ? config.accounts.find((a) => a.credentialId === keep) : undefined) ?? config.accounts.find((a) => matches(a, login));
    // Nothing new: the same version and expiry, and not refused.
    if (local?.managed && local.managed.serverId === login.serverId && local.managed.version === login.version && local.managed.expiresAt === login.expiresIso && !staleIds.has(login.serverId)) continue;
    if (await putLogin(config, login, await placeLogin(local, login), options.signal)) outcome.received++; else outcome.failed++;
  }
  // The list is the whole truth: a server-managed account it does not name, or names in `drop`, goes.
  for (const account of held) {
    // One `remove` names goes below, with its guards (a server-managed account can be marked personal).
    if (named({ provider: account.provider, cloudId: cloudIdOf(account) })) continue;
    if (list.logins.some((login) => !list.drop.has(login.serverId) && matches(account, login))) continue;
    if (await dropManaged(config, account, options.signal)) outcome.dropped++; else outcome.failed++;
  }
  // What `remove` names, whoever put it here: a sign-in on this PC, a server-managed account, or one
  // held by a hand-over.
  if (removal?.length) await removeNamed(config, removal, removalCount, options);
  if (removal) outcome.removal = removalCount;
  outcome.duplicates = duplicates;
  if (options.offers === false) return finish({ ...outcome, status: 200 });
  // The offer, after the list: an account handed over now is not in this answer, and is not dropped.
  const offers = parseOffer(reply.answer);
  if (!offers) options.log?.('TeamAI Cloud: 서버가 보낸 올리기 요청(offer)을 읽지 못해 아무것도 올리지 않았습니다.');
  const handOver = await takeOffers(store, offers ?? [], options);
  const result = await finish({ ...outcome, status: 200, ...(handOver.offered ? { handOver } : {}) });
  // One went over: the server now holds it, so its access token is asked for at once (once, without
  // looking at offers again), and the list that comes back says whether this PC keeps it.
  if (handOver.handed > 0) {
    await pollLogins(store, view, { ...options, force: true, offers: false }).catch(() => null);
    if (store.logins) { store.logins.handOver = { at: new Date(now).toISOString(), ...handOver }; await cloudInternals.saveCloud(store); }
  }
  return result;
}

// Remove each account `remove` names that is still here: same provider and provider account id,
// whoever put it here. The relay removes it the way `teamai accounts` does, under the config lock, and
// its pools let it go. One marked personal here stays; one being handed over, or whose token the relay
// is renewing, is asked again next cycle (the server names it until a report no longer lists it).
async function removeNamed(config: TeamAIConfig, removal: Offer[], count: RemovalCount, options: PollOptions): Promise<void> {
  const accounts = (await loadConfig()).accounts;
  for (const entry of removal) {
    for (const local of accounts.filter((a) => a.provider === entry.provider && cloudIdOf(a) === entry.cloudId)) {
      const name = maskLabel(local.label, 'partial', 0);
      if (local.ownership === 'personal') { count.personalKept++; continue; }
      if (handingNow(local)) { count.waiting++; continue; }
      const answer = await cloudInternals.relayPost(config, '/managed', { action: 'remove', credentialId: local.credentialId }, options.signal);
      const said = cloudInternals.answered(answer) ? answer : null;
      if (said?.status === 200) {
        if (said.json?.removed === true) { count.removed++; options.log?.(`TeamAI Cloud: 관리자가 뺀 ${entry.provider} ${name} 계정을 이 PC 에서 지웠습니다.`); }
      } else if (said?.status === 409 && said.json?.error === 'personal') count.personalKept++;
      else count.waiting++;
    }
  }
}

// Which of the records holding one server account stays: the one whose cloud id is the provider account
// id the answer delivers for that server account, then one keyed in the current form (no `org-…`
// account part, rekey.ts), then the higher login version, then the newest; on a full tie the first held.
export function keptCopy(copies: StoredAccount[], deliveredCloudId: string): StoredAccount {
  const rank = (a: StoredAccount): number[] => [a.managed?.cloudId === deliveredCloudId ? 1 : 0, organizationKeyed(a) ? 0 : 1, a.managed?.version ?? 0, Date.parse(a.createdAt) || 0];
  return copies.reduce((best, a) => {
    const [mine, theirs] = [rank(a), rank(best)];
    const differ = mine.findIndex((value, i) => value !== theirs[i]);
    return differ >= 0 && mine[differ]! > theirs[differ]! ? a : best;
  });
}

// One server account this answer lands, held here under two or more server-managed records: the server
// merged two of its account rows into one, and each record came in under one of them (seen 2026-12-03:
// two cloud ids of one Codex login now name one server account). rekey.ts moves or removes only records
// signed in here, so both stayed and the pool listed the account twice. One stays (keptCopy); each other
// goes the way `remove-copy` takes one off: the running relay stops renewing it, waits out a renewal
// under way and checks again under the config lock that the record kept is still there with the same
// server id (`remove-duplicate`). Nothing here writes the files: with no relay answering, or one older
// than that action, the copies wait for the next answer. A record being uploaded or handed over is
// neither kept nor removed, and one signed in here carries no server id and is not looked at. One marked
// personal here is refused by the relay and counted. Answers the record kept for each server account
// held more than once (`provider\nserverId` to its credential id): the list lands that one's token there.
async function removeDuplicateLogins(config: TeamAIConfig, landing: ServerLogin[], count: RemovalCount, options: PollOptions): Promise<Map<string, string>> {
  const kept = new Map<string, string>();
  for (const login of landing) {
    const copies = config.accounts.filter((a) => a.provider === login.provider && a.managed?.serverId === login.serverId && !a.managed.uploading);
    if (copies.length < 2) continue;
    const keep = keptCopy(copies, login.cloudId);
    kept.set(`${login.provider}\n${login.serverId}`, keep.credentialId);
    for (const copy of copies) {
      if (copy === keep) continue;
      const answer = await cloudInternals.relayPost(config, '/managed', { action: 'remove-duplicate', credentialId: copy.credentialId, keep: keep.credentialId, serverId: login.serverId }, options.signal);
      const said = cloudInternals.answered(answer) ? answer : null;
      if (said?.status === 200) {
        if (said.json?.removed === true) { count.removed++; options.log?.(`TeamAI Cloud: 서버 계정 하나를 두 번 가진 ${login.provider} ${maskLabel(copy.label, 'partial', 0)} 기록 하나를 이 PC 에서 지웠습니다.`); }
      } else if (said?.status === 409 && said.json?.error === 'personal') count.personalKept++;
      else count.waiting++;
    }
  }
  return kept;
}

// Hand over each offered account this PC is signed in to itself: same provider, the provider account
// id the offer names, not marked personal here, and not server-managed already (one held by an upload
// whose result was not known may go again). Callers hold the cloud lock.
async function takeOffers(store: CloudStore, offers: Offer[], options: PollOptions): Promise<HandOverCount> {
  const count: HandOverCount = { offered: 0, handed: 0, notHanded: 0 };
  if (offers.length === 0) return count;
  const config = await loadConfig();
  const credentials = await loadCredentials();
  for (const offer of offers) {
    const local = config.accounts.find((a) => a.provider === offer.provider && cloudIdOf(a) === offer.cloudId);
    if (!local || local.ownership === 'personal' || (local.managed && !local.managed.uploading)) continue;
    // Still keyed in the old form (rekey.ts): the server would renew the token before finding the
    // identity does not match the id it offered, and the renewal spends this PC's refresh token.
    if (legacyKey(local)) continue;
    count.offered++;
    const name = maskLabel(local.label, 'partial', 0);
    // The access token goes with it, and must outlive the server's check: one about to end waits for
    // the relay's renewal, and goes on a later cycle while the account is still offered. An account held
    // by an upload whose result was not known is not renewed here, so it never waits for that: it goes
    // as before, with its access token only while that still lasts (handOver).
    if (!local.managed?.uploading && !accessLastsForHandOver(credentials[local.credentialId]?.expiresAt)) {
      count.notHanded++;
      count.last = 'local access_expiring';
      options.log?.(`TeamAI Cloud: ${offer.provider} ${name} 계정은 접근 토큰이 곧 끝나 이번에는 올리지 않았습니다. 중계가 갱신한 뒤 다음에 올립니다.`);
      continue;
    }
    try {
      await handOver(store, config, local, { auto: true, accountId: offer.serverId }, options.signal);
      count.handed++;
      options.log?.(`TeamAI Cloud: ${offer.provider} ${name} 계정을 서버에 올렸습니다 (자동).`);
    } catch (error) {
      count.notHanded++;
      const short = error instanceof HandOverError ? error.short : 'local';
      count.last = short;
      options.log?.(`TeamAI Cloud: ${offer.provider} ${name} 계정을 올리지 않았습니다 (${short}). 서버가 다시 요청하면 다음에 다시 올립니다.`);
    }
  }
  return count;
}

// ---------------------------------------------------------------------------
// Handing an account over (teamai cloud upload <account>)

export type UploadDeps = { readCode?: () => Promise<string>; log?: (line: string) => void; signal?: AbortSignal };

// The code from the dashboard, read from stdin: on the command line it would stay in the shell's
// history and in the process list.
async function promptCode(): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return (await rl.question('관리자 화면에서 받은 올리기 코드: ')).trim(); } finally { rl.close(); }
}

// What each refusal means for the person at the keyboard. 403 and 409 carry a signed reason.
const KEEPS = ' 이 PC 는 이 계정을 예전처럼 씁니다.';
const REASONS: Record<string, string> = {
  invalid_code: '코드가 맞지 않거나, 이미 썼거나, 10분이 지났습니다. 관리자 화면에서 새 코드를 받습니다.' + KEEPS,
  not_issuer_machine: '이 코드는 이 PC 에서 쓰도록 발급되지 않았습니다. 관리자 화면에서 이 PC 를 골라 새 코드를 받습니다.' + KEEPS,
  forbidden: '이 PC 의 소유자인 관리자만 올릴 수 있습니다. 관리자 화면에서 이 PC 의 소유자를 확인합니다.' + KEEPS,
  not_company: '이 계정은 회사 계정으로 등록되지 않았습니다. 관리자 화면에서 회사 계정으로 정한 뒤 새 코드로 올립니다.' + KEEPS,
  refresh_refused: '공급사가 이 로그인을 거절했습니다. teamai login 으로 이 계정에 다시 로그인한 뒤 새 코드로 올립니다.',
  account_mismatch: '이 로그인은 코드를 받은 계정이 아닙니다. 코드를 받은 계정을 골라 다시 올립니다.' + KEEPS,
  access_token_needed: '서버가 이 로그인의 접근 토큰으로 계정을 먼저 확인해야 합니다. 중계가 접근 토큰을 갱신한 뒤 서버가 다시 요청하면 다시 올립니다.' + KEEPS,
};

// Whether an access token expiring at `expiresAt` (epoch ms, as stored) has HAND_OVER_ACCESS_MIN_MS left.
export const accessLastsForHandOver = (expiresAt: number | null | undefined, now = Date.now()): boolean =>
  typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt - now >= HAND_OVER_ACCESS_MIN_MS;
// Answers that come before the server uses the token: the signature, the device, the rate, the
// server not taking logins now, or a request it could not read.
const NOT_USED = [400, 401, 404, 410, 413, 415, 429, 503];
// The reason for a refusal: a signed 403 or 409, or one of NOT_USED.
export function uploadRefusal(status: number, answer: Record<string, unknown> | null): string {
  const reason = typeof answer?.error === 'string' ? answer.error : null;
  if ((status === 403 || status === 409) && reason && REASONS[reason]) return REASONS[reason]!;
  if (status === 401) return '서버가 이 PC 의 서명을 받지 않았습니다. teamai cloud status 로 연결을 확인합니다.' + KEEPS;
  if (status === 410) return '이 PC 는 TeamAI Cloud 에서 해제됐습니다. 관리자에게 다시 연결을 요청합니다.' + KEEPS;
  if (status === 429) return '요청이 많아 잠시 막혔습니다. 1분 뒤 다시 실행합니다.' + KEEPS;
  if (status === 503) return 'TeamAI Cloud 가 지금 로그인을 받을 수 없습니다. 잠시 뒤 다시 실행합니다.' + KEEPS;
  return `서버가 로그인을 받지 않았습니다 (HTTP ${status}).` + KEEPS;
}

const findBySelector = (config: TeamAIConfig, selector: string): StoredAccount[] =>
  config.accounts.filter((a) => a.id === selector || a.label === selector || a.credentialId === selector);

// A hand-over that did not go through. `short` is what a log or `teamai cloud status` may show: the
// HTTP status and the server's reason code, or `local` for a stop on this PC; never a token.
class HandOverError extends Error {
  readonly short: string;
  constructor(message: string, status?: number, reason?: string | null) {
    super(message);
    this.short = status === undefined ? 'local' : `${status}${reason ? ` ${reason}` : ''}`;
  }
}

// What goes with the refresh token: the dashboard's one-time code, or for an offered account the
// server's account id and `auto` (no code).
type HandOverClaim = { code: string } | { auto: true; accountId: string };

// Hand one account's refresh token to the server. Callers hold the cloud lock. Throws a HandOverError
// when it did not go through; returns once the server took it and this PC stopped renewing it.
async function handOver(store: CloudStore, config: TeamAIConfig, account: StoredAccount, claim: HandOverClaim, signal?: AbortSignal): Promise<void> {
  // 1. The relay stops renewing it, lands any renewal under way and saves, before the token is read.
  // Held by an earlier upload whose result was not known: a refusal of this one does not show the
  // earlier one never reached the server, so the hold stays whatever this one gets.
  // Read again inside the lock: another upload of the same account may have run in between.
  const current = (await loadConfig()).accounts.find((a) => a.credentialId === account.credentialId);
  if (!current) throw new HandOverError(`"${account.label}" 계정이 이 PC 에 없습니다. teamai accounts 로 이름을 확인합니다.`);
  if (current.managed && !current.managed.uploading) throw new HandOverError('이 계정은 이미 서버가 관리합니다.');
  const heldBefore = current.managed?.uploading === true;
  // An offered account this PC marks personal is never read or sent: checked and marked in one step
  // under the config lock, and a mark as personal is refused while the account is being handed over.
  if (!(await markUploading(account.credentialId, true, { skipPersonal: 'auto' in claim }))) throw new HandOverError('auto' in claim ? '개인 계정은 올리지 않습니다.' : `"${account.label}" 계정이 이 PC 에 없습니다. teamai accounts 로 이름을 확인합니다.`);
  let handed = false; let held = heldBefore;
  try {
    // The relay must say it stopped renewing (a 200), or not be running at all: one that does not
    // answer in time may still be renewing, and the token on disk would then be the one it replaces.
    const sync = await cloudInternals.relayCall(config, '/sync', { method: 'POST', timeoutMs: 30_000, signal });
    if (cloudInternals.answered(sync) ? sync.status !== 200 : !sync.down) throw new HandOverError('실행 중인 중계가 이 계정의 갱신을 멈췄는지 확인하지 못했습니다. 아무것도 보내지 않았습니다. teamai doctor 로 중계를 확인한 뒤 다시 실행합니다.');
    // The relay must name this account as being handed over: one older than server-managed logins
    // answers the sync too, but goes on renewing the account.
    const named = cloudInternals.answered(sync) && Array.isArray(sync.json?.accounts) && (sync.json!.accounts as Array<{ provider?: unknown; id?: unknown; managed?: unknown }>).some((a) => a.provider === account.provider && a.id === account.id && a.managed === 'uploading');
    if (cloudInternals.answered(sync) && !named) throw new HandOverError('실행 중인 중계가 이 계정의 갱신을 멈추지 않았습니다(서버 관리 로그인 전의 판일 수 있습니다). 아무것도 보내지 않았습니다. teamai restart 로 중계를 새 판으로 띄운 뒤 다시 실행합니다.');
    // Read under the config lock, with the account still marked by this hand-over and (for an offer)
    // not personal: a sign-in, an import or a mark as personal is refused while it is marked.
    const read = await withConfigLock(async () => {
      const now = (await loadConfig()).accounts.find((a) => a.credentialId === account.credentialId);
      if (!now?.managed?.uploading || !now.managed.handing || ('auto' in claim && now.ownership === 'personal')) return null;
      // Still the account that was chosen (for an offer: the one whose provider and provider account id
      // the offer names). A sign-in to another organization may have taken over this row's credential id
      // before the mark; then its token is not this account's and nothing goes.
      if (now.provider !== account.provider || now.id !== account.id || cloudIdOf(now) !== cloudIdOf(account)) return null;
      const credential = (await loadCredentials())[account.credentialId];
      return { refreshToken: credential?.refreshToken ?? undefined, accessToken: credential?.accessToken, expiresAt: credential?.expiresAt };
    });
    if (read === null) throw new HandOverError('넘기는 동안 이 계정이 바뀌었습니다(다시 로그인, 개인 표시). 아무것도 보내지 않았습니다.');
    const refreshToken = read.refreshToken;
    if (!refreshToken) throw new HandOverError('이 PC 에 이 계정의 갱신 토큰이 없습니다. teamai login 으로 다시 로그인한 뒤 올립니다.');
    // An offer goes with the current access token, so the server can check whose login it is before it
    // renews anything. One about to end (or missing) does not go: the relay renews it, and it goes on a
    // later cycle while it is still offered. An account held by an earlier upload whose result was not
    // known is the exception: the relay does not renew a held account, so waiting would keep it stuck
    // until its access token ran out. It goes as before, with the access token only while it lasts, and
    // the server decides (a signed refusal keeps it held, as any refusal of a held account does).
    // The code flow sends the refresh token alone, as before.
    const fresh = Boolean(read.accessToken) && accessLastsForHandOver(read.expiresAt);
    if ('auto' in claim && !fresh && !heldBefore) throw new HandOverError('접근 토큰이 곧 끝나 이번에는 올리지 않았습니다. 중계가 갱신한 뒤 다음에 올립니다.');
    const body = 'auto' in claim && fresh ? { ...claim, refreshToken, accessToken: read.accessToken! } : { ...claim, refreshToken };
    // 2. Hand it over. Only a signed 200 counts; anything else leaves this PC renewing it as before.
    const reply = await signedPost(store, LOGIN_PATHS.upload(store.collectorId!), body, signal);
    const serverId = typeof reply?.answer?.accountId === 'string' && UUID.test(reply.answer.accountId) ? reply.answer.accountId.toLowerCase() : null;
    const version = reply?.answer?.version;
    if (!reply || reply.status !== 200 || !reply.verified || !serverId || !Number.isSafeInteger(version) || (version as number) < 1) {
      const reason = reply?.verified && typeof reply.answer?.error === 'string' ? reply.answer.error.slice(0, 40) : null;
      // A signed access_token_needed says the server has never used this refresh token (it answers so
      // only for a token it holds no record of, before anything is renewed). So an earlier upload whose
      // result was not known did not spend it either: the hold ends and the relay renews it again; the
      // account goes, with a fresh access token, at a later ask while it is still offered.
      if (reply?.verified && reply.status === 409 && reason === 'access_token_needed') held = false;
      // Turned away before the token was used, or a reason the server signed: renewing here goes on.
      if (reply && (NOT_USED.includes(reply.status) || (reply.verified && (reply.status === 403 || reply.status === 409)))) throw new HandOverError(uploadRefusal(reply.status, reply.answer), reply.status, reason);
      // Anything else may have reached the server, which renews the token at once: renewing the spent
      // one here as well could sign the server's out. The account stays held (no renewal here) until
      // the server's list names it, a new upload succeeds, or it is signed in to again.
      held = true;
      throw new HandOverError(`올리기 결과를 확인하지 못했습니다${reply ? ` (HTTP ${reply.status}${reply.verified ? '' : ', 서명 없음'})` : ' (서버 응답 없음)'}. 서버가 받았을 수 있어 이 PC 는 이 계정의 갱신을 멈춰 둡니다. 관리자 화면에서 이 계정이 올라갔는지 확인합니다. 올라갔으면 teamai supervise 가 도는 동안 서버 관리 계정으로 바뀝니다. 올라가지 않았으면 새 코드로 다시 올리거나 teamai login 으로 다시 로그인합니다.`, reply?.status ?? 0, reply ? (reply.verified ? 'unknown' : 'unsigned') : 'no_answer');
    }
    // 3. The server renewed the refresh token once, so the one here is spent: off this PC, which
    // takes access tokens from the server from now on, starting with the one asked for right away.
    // From here the refresh token here is spent: if saving the hand-over fails, the account stays held.
    held = true;
    const managed = { version: version as number, serverId, cloudId: cloudIdOf(account) };
    // A running relay takes the hand-over itself (memory, then files), so no save of its can write the
    // spent refresh token back; with none running, or one that does not confirm, it is written here.
    // `sent` names the token that went, so the finish touches the account only while it is still that
    // login (not deleted and added again, or signed in to again, meanwhile).
    const sent = tokenGeneration(refreshToken);
    const relayed = await cloudInternals.relayPost(config, '/managed', { action: 'handed', credentialId: account.credentialId, ...managed, sent }, signal);
    if (!cloudInternals.answered(relayed) || (relayed.status !== 200 && relayed.status !== 409)) {
      for (let attempt = 0; attempt < 3; attempt++) {
        if (!(await finishUpload(account.credentialId, managed, sent))) break;
        await cloudInternals.relayCall(config, '/sync', { method: 'POST', signal });
        if (!(await loadCredentials())[account.credentialId]?.refreshToken) break;
      }
    }
    handed = true;
  } finally {
    if (!handed && !held) { await markUploading(account.credentialId, false); await cloudInternals.relayCall(config, '/sync', { method: 'POST', signal }); }
    // Held (the outcome was not known, or an earlier hold): no longer under way, so a sign-in may
    // release it again.
    else if (!handed) await endHanding(account.credentialId);
  }
}

export async function uploadLogin(selector: string, deps: UploadDeps = {}): Promise<string> {
  const log = deps.log ?? ((line: string) => console.error(line));
  const linked = await loadCloud();
  if (!linked?.collectorId || !linked.serverPublicKey) throw new Error('이 PC 는 TeamAI Cloud 에 연결되지 않았습니다. 관리자가 준 설치 한 줄(teamai setup)을 먼저 실행합니다.');
  const config = await loadConfig();
  const found = findBySelector(config, selector);
  if (found.length !== 1) throw new Error(found.length ? `"${selector}" 와 맞는 계정이 여럿입니다. teamai accounts 가 보이는 id 로 지정합니다.` : `"${selector}" 계정이 이 PC 에 없습니다. teamai accounts 로 이름을 확인합니다.`);
  const account = found[0]!;
  if (!CLOUD_PROVIDERS.includes(account.provider as CloudProvider)) throw new Error('TeamAI Cloud 는 Claude 와 Codex 계정만 받습니다.');
  if (account.managed && !account.managed.uploading) throw new Error('이 계정은 이미 서버가 관리합니다.');
  const code = (await (deps.readCode ?? promptCode)()).trim();
  if (!UPLOAD_CODE.test(code)) throw new Error('올리기 코드 모양이 맞지 않습니다. 관리자 화면에 보이는 tlu_ 로 시작하는 코드를 그대로 넣습니다.');

  return withFileLock(cloudInternals.lockPath(), async () => {
    // The store as it is now: a report may have saved numbers and results while the code was typed.
    const store = await loadCloud();
    if (!store?.collectorId || !store.serverPublicKey) throw new Error('이 PC 는 TeamAI Cloud 에 연결되지 않았습니다. 관리자가 준 설치 한 줄(teamai setup)을 먼저 실행합니다.');
    await handOver(store, config, account, { code }, deps.signal);
    const view = await cloudInternals.readRelay(config, store.eventCursor, deps.signal);
    const got = await pollLogins(store, view, { force: true, signal: deps.signal }).catch(() => null);
    const kept = (await loadConfig()).accounts.some((a) => a.credentialId === account.credentialId);
    log(got?.outcome !== 'received' ? '올렸습니다. 이제 서버가 이 계정을 갱신합니다. 이 PC 는 teamai supervise 가 돌 때 서버에서 접속 토큰을 받습니다.'
      : kept ? '올렸습니다. 이제 서버가 이 계정을 갱신하고, 이 PC 는 서버가 주는 접속 토큰을 씁니다.'
        : '올렸습니다. 이 PC 에는 이 계정이 배정되지 않아 이 PC 의 목록에서 뺐습니다. 관리자 화면에서 이 PC 에 배정하면 자동으로 들어옵니다.');
    return account.label;
  }, cloudInternals.LOCK_WAIT_MS);
}
