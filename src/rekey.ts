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
import { claudeIdentity, codexUserId } from './auth.js';
import { handingNow, loadConfig, loadCredentials, saveConfig, saveCredentials, withConfigLock } from './storage.js';
import type { OAuthCredential, StoredAccount } from './types.js';

// A Claude record whose profile could not be read is asked again after this long.
export const CLAUDE_CHECK_EVERY_MS = 30 * 60_000;
// Profile requests in one pass, so a PC with many old records spreads them over a few reports.
export const PROFILE_CALLS_PER_PASS = 5;
const lastAsked = new Map<string, number>();
export const resetRekeyMemory = (): void => { lastAsked.clear(); };
// Where a Claude identity is read (tests replace it; a real profile request otherwise).
export const rekeyIdentity = { claude: claudeIdentity };

// Still keyed by the account id alone and not yet confirmed to be in its current form. Server-managed
// records are keyed by the server's ids and are never old.
export function legacyKey(account: StoredAccount): boolean {
  if (account.managed && !account.managed.uploading) return false;
  if (account.provider !== 'claude' && account.provider !== 'codex') return false;
  return !account.id.includes(':') && !account.keyChecked;
}

export type RekeyResult = { rekeyed: number; merged: number; checked: number; waiting: number; duplicates: number; dropped: string[] };

// The key this record should have: a new key, null when the old form is already the current one (a
// Claude login without an organization, a Codex token without a user), or undefined when not known yet.
async function targetKey(account: StoredAccount, credential: OAuthCredential, now: number, budget: { calls: number }): Promise<string | null | undefined> {
  if (credential.accountId !== account.id) return undefined;
  if (account.provider === 'codex') {
    const user = credential.userId ?? codexUserId(credential.accessToken);
    return user ? `${account.id}:${user}` : null;
  }
  if (credential.organizationId) return `${account.id}:${credential.organizationId}`;
  if (now - (lastAsked.get(account.credentialId) ?? 0) < CLAUDE_CHECK_EVERY_MS || budget.calls >= PROFILE_CALLS_PER_PASS) return undefined;
  budget.calls++; lastAsked.set(account.credentialId, now);
  const identity = await rekeyIdentity.claude(credential.accessToken);
  // Unreadable (a lapsed token, upstream down) or another person's account: left as it is.
  if (!identity || identity.accountId !== account.id) return undefined;
  return identity.organizationId ? `${account.id}:${identity.organizationId}` : null;
}

const expiryOf = (credential: OAuthCredential | undefined): number => credential?.expiresAt ?? -Infinity;

// One pass. The identities are read outside the lock (a profile request may take seconds); the moves
// are made under it, each only while the record is still the one read (same credential id and key,
// not server-managed, not being handed over). A record whose new key another record already holds is
// one login stored twice. Only with `mergeDuplicates` (no relay running, so no renewal of either copy
// can be under way) does the copy with the later token stay and the other go, with no token logged;
// otherwise both stay as they are and are counted, since a renewal finishing on a copy just removed
// would lose the token that replaced the spent one.
export async function rekeyLegacyAccounts(options: { now?: number; log?: (line: string) => void; mergeDuplicates?: boolean } = {}): Promise<RekeyResult> {
  const now = options.now ?? Date.now(); const log = options.log ?? (() => undefined);
  const result: RekeyResult = { rekeyed: 0, merged: 0, checked: 0, waiting: 0, duplicates: 0, dropped: [] };
  const old = (await loadConfig()).accounts.filter((a) => legacyKey(a) && !handingNow(a));
  if (old.length === 0) return result;
  const credentials = await loadCredentials(); const budget = { calls: 0 };
  const plans: Array<{ credentialId: string; from: string; to: string | null }> = [];
  for (const account of old) {
    const credential = credentials[account.credentialId];
    const to = credential ? await targetKey(account, credential, now, budget) : undefined;
    if (to === undefined) { result.waiting++; continue; }
    plans.push({ credentialId: account.credentialId, from: account.id, to });
  }
  if (plans.length === 0) return result;
  await withConfigLock(async () => {
    const config = await loadConfig(); const held = await loadCredentials(); const at = new Date(now).toISOString();
    let configChanged = false; let credentialsChanged = false;
    for (const plan of plans) {
      const account = config.accounts.find((a) => a.credentialId === plan.credentialId);
      if (!account || account.id !== plan.from || !legacyKey(account) || handingNow(account)) { result.waiting++; continue; }
      if (plan.to === null) { account.keyChecked = at; configChanged = true; result.checked++; continue; }
      const other = config.accounts.find((a) => a !== account && a.provider === account.provider && a.id === plan.to);
      if (!other) { account.id = plan.to; account.keyChecked = at; account.rekeyedAt = at; configChanged = true; result.rekeyed++; continue; }
      // The other copy is the server's or is being handed over: neither is touched here.
      if (other.managed || handingNow(other)) { result.waiting++; continue; }
      if (!options.mergeDuplicates) { result.duplicates++; continue; }
      const keepOther = expiryOf(held[other.credentialId]) >= expiryOf(held[account.credentialId]);
      const [keep, drop] = keepOther ? [other, account] : [account, other];
      config.accounts = config.accounts.filter((a) => a !== drop);
      delete held[drop.credentialId]; credentialsChanged = true;
      if (keep === account) { account.id = plan.to; account.rekeyedAt = at; }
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
