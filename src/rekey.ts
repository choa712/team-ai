// Records stored before the account key carried the organization (Claude) or the user (Codex) are
// keyed by the account id alone. TeamAI Cloud derives a login's id from the current form only
// (`account:organization`, `account:user`; bs-teamai-cloud decided 2026-12-03 not to trust older
// forms), so such a record is reported under an id the server cannot match to a hand-over, and an
// offer for it is refused after the server has already renewed the token once (account_mismatch).
// This moves each such record to the current key once its identity is known, keeping the entry
// itself (credential id, tokens, settings, createdAt, order, personal mark): only `id` changes, so the
// cloud id it is reported under follows, and the usage history kept under the credential id stays.
//
// Identity comes from what TeamAI already reads, never from a renewal of its own: a Codex access
// token names its user (local, no request), and a Claude access token is asked for its profile. An
// access token that has lapsed is asked again after the relay's own renewal saved a new one, so this
// never spends a refresh token. Nothing is moved while the account is being handed over, and nothing
// is handed over while its key is still in the old form (managed-logins.ts).
//
// A Codex record an older import keyed by an OpenAI organization id (`org-…`, a codex-multi-auth
// workspace id) in place of the ChatGPT account is old as well, whatever keyChecked or rekeyedAt say: a
// pass before this one appended the user to it (`org-…:user-…`) and marked it checked. TeamAI Cloud
// derives the key from the token's ChatGPT account (bs-teamai-cloud src/server/logins/provider.ts
// codexAccountId), so it refused that record's hand-over (account_mismatch) and listed it as a second
// account. Its key and its credential's accountId (also the `chatgpt-account-id` header) move together
// to what the stored access token names, read locally. The relay writes credentials.json from memory
// without the config lock, so this module never writes such a record itself: the running relay moves it
// in the turn its saves take (moveOrganizationKeyed, POST /managed `rekey`), and with no relay answering,
// or an older one, the record waits.
// When the corrected key is a server-managed account's, this record is the very login the server
// already manages and handed this PC: the caller asks the running relay to remove it (cloud.ts, the
// relay's `remove-copy`, which checks that again under the config lock), never this file; one marked
// personal here stays, and is counted.
import { claudeIdentity, codexIdentity, codexUserId, isOrganizationId } from './auth.js';
import { cloudAccountId, type CloudProvider } from './cloud-protocol.js';
import { handingNow, loadConfig, loadCredentials, saveConfig, saveCredentials, withConfigLock } from './storage.js';
import type { OAuthCredential, StoredAccount, TeamAIConfig } from './types.js';

// A Claude record whose profile could not be read is asked again after this long.
export const CLAUDE_CHECK_EVERY_MS = 30 * 60_000;
// Profile requests in one pass, so a PC with many old records spreads them over a few reports.
export const PROFILE_CALLS_PER_PASS = 5;
const lastAsked = new Map<string, number>();
export const resetRekeyMemory = (): void => { lastAsked.clear(); };
// Where a Claude identity is read (tests replace it; a real profile request otherwise).
export const rekeyIdentity = { claude: claudeIdentity };

// A Codex record whose key's account part is an OpenAI organization id (`org-…`), bare or with a user.
export const organizationKeyed = (account: Pick<StoredAccount, 'provider' | 'id'>): boolean =>
  account.provider === 'codex' && isOrganizationId(account.id.split(':', 1)[0]!);

// Still keyed by the account id alone and not yet confirmed to be in its current form, or a Codex record
// keyed by an organization id (confirmed or not). Server-managed records are keyed by the server's ids and
// are never old.
export function legacyKey(account: StoredAccount): boolean {
  if (account.managed && !account.managed.uploading) return false;
  if (account.provider !== 'claude' && account.provider !== 'codex') return false;
  if (organizationKeyed(account)) return true;
  return !account.id.includes(':') && !account.keyChecked;
}

// `sameAsManaged`: records whose corrected key a server-managed account holds, for the caller to remove
// the guarded way; `personalKept`: such records left because they are marked personal here;
// `relayMoves`: organization-keyed records ready to move, for the caller to have the running relay move.
export type RekeyResult = { rekeyed: number; merged: number; checked: number; waiting: number; duplicates: number; dropped: string[]; sameAsManaged: string[]; personalKept: number; relayMoves: string[] };

type CodexIds = { accountId: string; userId?: string };
// What a record moves to: its new key (null when the old form is already the current one), and for an
// organization-keyed Codex record the ids its credential takes with it.
type Target = { key: string | null; ids?: CodexIds };

// The key an organization-keyed Codex record should have, and the ids its credential takes: what the
// stored access token names, read the way TeamAI Cloud reads it (no request, never a renewal).
// Undefined, so the record waits, when the token names no ChatGPT account (or another organization id),
// when the key already names another user than the token, or when the stored login is not this
// record's (its accountId is neither the key's organization id nor, after a save cut short, the account).
function organizationTarget(account: StoredAccount, credential: OAuthCredential): Target | undefined {
  const split = account.id.indexOf(':');
  const part = split < 0 ? account.id : account.id.slice(0, split); const keyUser = split < 0 ? undefined : account.id.slice(split + 1);
  const ids = codexIdentity(credential.accessToken);
  if (!ids || isOrganizationId(ids.accountId)) return undefined;
  if (credential.accountId !== part && credential.accountId !== ids.accountId) return undefined;
  if (keyUser !== undefined && keyUser !== ids.userId) return undefined;
  return { key: ids.userId ? `${ids.accountId}:${ids.userId}` : ids.accountId, ids };
}

// The key this record should have: a new key, null when the old form is already the current one (a
// Claude login without an organization, a Codex token without a user), or undefined when not known yet.
async function targetKey(account: StoredAccount, credential: OAuthCredential, now: number, budget: { calls: number }): Promise<Target | undefined> {
  if (organizationKeyed(account)) return organizationTarget(account, credential);
  if (credential.accountId !== account.id) return undefined;
  if (account.provider === 'codex') {
    const user = credential.userId ?? codexUserId(credential.accessToken);
    return { key: user ? `${account.id}:${user}` : null };
  }
  if (credential.organizationId) return { key: `${account.id}:${credential.organizationId}` };
  if (now - (lastAsked.get(account.credentialId) ?? 0) < CLAUDE_CHECK_EVERY_MS || budget.calls >= PROFILE_CALLS_PER_PASS) return undefined;
  budget.calls++; lastAsked.set(account.credentialId, now);
  const identity = await rekeyIdentity.claude(credential.accessToken);
  // Unreadable (a lapsed token, upstream down) or another person's account: left as it is.
  if (!identity || identity.accountId !== account.id) return undefined;
  return { key: identity.organizationId ? `${account.id}:${identity.organizationId}` : null };
}

const serverManaged = (account: StoredAccount): boolean => !!account.managed && !account.managed.uploading;
// The id a record is reported under (managed-logins.ts cloudIdOf, not imported: that module imports this one).
const reportedId = (account: StoredAccount): string => account.managed?.cloudId ?? cloudAccountId(account.provider as CloudProvider, account.id);
// The server-managed account that holds a corrected Codex key: by that key, or keyed by the server's id
// alone (`cloud:<id>`, managed-logins.ts placeLogin) and reported under the id the key gives.
const managedHolder = (accounts: StoredAccount[], account: StoredAccount, key: string): StoredAccount | undefined =>
  accounts.find((a) => a !== account && a.provider === account.provider && serverManaged(a) && (a.id === key || reportedId(a) === cloudAccountId('codex', key)));

// Whether a record is, right now, an organization-keyed Codex record whose corrected key a server-managed
// account holds: the same login kept twice. The relay asks this again under the config lock, with the
// files as they are then, before it removes the record (`remove-copy`, runtime.ts): a server copy gone, a
// record moved, signed in to again or being handed over in between, and nothing is removed.
export function sameAsManagedNow(config: TeamAIConfig, credentials: Record<string, OAuthCredential>, account: StoredAccount): boolean {
  if (!organizationKeyed(account) || !legacyKey(account) || handingNow(account)) return false;
  const credential = credentials[account.credentialId];
  const target = credential ? organizationTarget(account, credential) : undefined;
  return !!target?.key && !!managedHolder(config.accounts, account, target.key);
}

// The move of one organization-keyed Codex record: its key and its credential's ids together, nothing
// else. Made by the running relay (runtime.ts, POST /managed `rekey`) in the turn its own saves take, so
// no save of its falls between the read and the write here, and under the config lock, so no other
// process does: the files are read as they are then, and only the ids are rewritten. Moved only while the
// record is still organization-keyed and not being handed over, its stored token still names the account
// (the same check as the pass), and no other record holds the corrected key.
export async function moveOrganizationKeyed(credentialId: string, now = Date.now()): Promise<'moved' | 'changed' | 'busy' | 'missing'> {
  return withConfigLock(async () => {
    const config = await loadConfig(); const account = config.accounts.find((a) => a.credentialId === credentialId);
    if (!account) return 'missing';
    if (handingNow(account)) return 'busy';
    const credentials = await loadCredentials(); const credential = credentials[credentialId];
    const target = credential && organizationKeyed(account) && legacyKey(account) ? organizationTarget(account, credential) : undefined;
    const key = target?.key;
    if (!key || !target.ids || managedHolder(config.accounts, account, key) || config.accounts.some((a) => a !== account && a.provider === account.provider && a.id === key)) return 'changed';
    const at = new Date(now).toISOString();
    // The login first: cut short after it, the record is still organization-keyed and the next pass
    // finishes the move (organizationTarget takes a credential already naming the account).
    credentials[credentialId] = withIds(credential!, target.ids);
    await saveCredentials(credentials);
    account.id = key; account.keyChecked = at; account.rekeyedAt = at;
    await saveConfig(config);
    return 'moved';
  });
}
// The login entry with the corrected ids; tokens, expiry and everything else as they are on disk now.
const withIds = (credential: OAuthCredential, ids: CodexIds): OAuthCredential => ({ ...credential, accountId: ids.accountId, ...(ids.userId ? { userId: ids.userId } : {}) });

const expiryOf = (credential: OAuthCredential | undefined): number => credential?.expiresAt ?? -Infinity;

// One pass. The identities are read outside the lock (a profile request may take seconds); the moves
// are made under it, each only while the record is still the one read (same credential id and key,
// not server-managed, not being handed over). A record whose new key another record already holds is
// one login stored twice. Only with `mergeDuplicates` (no relay running, so no renewal of either copy
// can be under way) does the copy with the later token stay and the other go, with no token logged;
// otherwise both stay as they are and are counted, since a renewal finishing on a copy just removed
// would lose the token that replaced the spent one.
// An organization-keyed Codex record is never moved here: its credential changes with its key, and the
// relay writes credentials.json from memory without this lock. It is handed back (`relayMoves`) for the
// running relay to move in its own turn (moveOrganizationKeyed).
export async function rekeyLegacyAccounts(options: { now?: number; log?: (line: string) => void; mergeDuplicates?: boolean } = {}): Promise<RekeyResult> {
  const now = options.now ?? Date.now(); const log = options.log ?? (() => undefined);
  const result: RekeyResult = { rekeyed: 0, merged: 0, checked: 0, waiting: 0, duplicates: 0, dropped: [], sameAsManaged: [], personalKept: 0, relayMoves: [] };
  const old = (await loadConfig()).accounts.filter((a) => legacyKey(a) && !handingNow(a));
  if (old.length === 0) return result;
  const credentials = await loadCredentials(); const budget = { calls: 0 };
  const plans: Array<{ credentialId: string; from: string; to: string | null; ids?: CodexIds }> = [];
  for (const account of old) {
    const credential = credentials[account.credentialId];
    const target = credential ? await targetKey(account, credential, now, budget) : undefined;
    if (target === undefined) { result.waiting++; continue; }
    plans.push({ credentialId: account.credentialId, from: account.id, to: target.key, ...(target.ids ? { ids: target.ids } : {}) });
  }
  if (plans.length === 0) return result;
  await withConfigLock(async () => {
    const config = await loadConfig(); const held = await loadCredentials(); const at = new Date(now).toISOString();
    let configChanged = false; let credentialsChanged = false;
    for (const plan of plans) {
      const account = config.accounts.find((a) => a.credentialId === plan.credentialId);
      if (!account || account.id !== plan.from || !legacyKey(account) || handingNow(account)) { result.waiting++; continue; }
      // Read again from the login as stored now: a renewal saved meanwhile names the same account.
      if (plan.ids) { const again = held[account.credentialId] ? organizationTarget(account, held[account.credentialId]!) : undefined; if (!again || again.key !== plan.to) { result.waiting++; continue; } }
      if (plan.to === null) { account.keyChecked = at; configChanged = true; result.checked++; continue; }
      const to = plan.to;
      // For a corrected Codex key, a server-managed copy may also be keyed by the server's id alone.
      const other = (plan.ids ? managedHolder(config.accounts, account, to) : undefined) ?? config.accounts.find((a) => a !== account && a.provider === account.provider && a.id === to);
      if (!other) {
        if (plan.ids) { result.relayMoves.push(account.credentialId); continue; }
        account.id = to; account.keyChecked = at; account.rekeyedAt = at; configChanged = true; result.rekeyed++; continue;
      }
      // The corrected key is a login the server already manages and handed this PC: this record is the
      // same login kept beside it. Not touched here; the caller asks the running relay to remove it
      // (`remove-copy`), which checks sameAsManagedNow again under the lock. One marked personal stays.
      if (plan.ids && serverManaged(other)) {
        if (account.ownership === 'personal') result.personalKept++; else result.sameAsManaged.push(account.credentialId);
        continue;
      }
      // The other copy is the server's or is being handed over: neither is touched here.
      if (other.managed || handingNow(other)) { result.waiting++; continue; }
      if (!options.mergeDuplicates) { result.duplicates++; continue; }
      const keepOther = expiryOf(held[other.credentialId]) >= expiryOf(held[account.credentialId]);
      const [keep, drop] = keepOther ? [other, account] : [account, other];
      config.accounts = config.accounts.filter((a) => a !== drop);
      delete held[drop.credentialId]; credentialsChanged = true;
      if (keep === account) { account.id = to; account.rekeyedAt = at; if (plan.ids) held[account.credentialId] = withIds(held[account.credentialId]!, plan.ids); }
      // A personal mark on either copy stays: the copy left is the same login, and is never handed over.
      if (drop.ownership === 'personal') keep.ownership = 'personal';
      keep.keyChecked = at; configChanged = true; result.merged++; result.dropped.push(drop.credentialId);
      log(`TeamAI: ${account.provider} 계정이 옛 형식과 새 형식으로 두 번 저장돼 있어 토큰이 더 새 쪽 하나만 남겼습니다.`);
    }
    if (credentialsChanged) await saveCredentials(held);
    if (configChanged) await saveConfig(config);
  });
  if (result.rekeyed) log(`TeamAI: 옛 형식으로 저장된 계정 ${result.rekeyed}개를 새 형식 키로 옮겼습니다.`);
  if (result.duplicates) log(`TeamAI: 옛 형식과 새 형식으로 두 번 저장된 계정 ${result.duplicates}개는 중계가 도는 동안 그대로 둡니다. 중계가 꺼져 있을 때 정리하거나 teamai accounts 에서 옛 기록을 지웁니다.`);
  if (result.personalKept) log(`TeamAI: 서버가 관리하는 계정과 같은 로그인인 옛 형식 Codex 기록 ${result.personalKept}개는 개인 표시가 있어 그대로 둡니다.`);
  return result;
}

// A dropped copy's login entry, once the running relay has let go of it (after its /sync): a save it
// made in between may have written it back. Removed only while no record names it.
export async function forgetDroppedCredentials(credentialIds: string[]): Promise<void> {
  if (credentialIds.length === 0) return;
  await withConfigLock(async () => {
    const config = await loadConfig(); const credentials = await loadCredentials(); let changed = false;
    for (const id of credentialIds) if (credentials[id] && !config.accounts.some((a) => a.credentialId === id)) { delete credentials[id]; changed = true; }
    if (changed) await saveCredentials(credentials);
  });
}
