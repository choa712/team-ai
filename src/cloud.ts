// `teamai cloud` and `teamai setup`: enroll this TeamAI install with a TeamAI
// Cloud server (by code, or by announcing the PC and waiting for approval) and
// report its accounts (plan section 13, T1/T3/T4/T7/T9/T10; bs-teamai-cloud
// docs/security-design.md 4.2-4.7, 4.10 and 5.1-5.4). The collector reads the relay
// only through its control port (GET /usage, GET /events, POST /sync) with
// the client token, and never opens credentials.json: a report has no place
// for a token, and the collector never holds one to put there. With no relay
// running, or an older one without /usage, it builds the same report from
// config.json and state.json, and what only the relay knows (token times,
// typed events) is left out, which the server reads as not measured.
//
// The device signs every report with its own Ed25519 key; the server signs
// every answer and every command with the key pinned at enrollment. Only a
// signed answer changes anything here: deleting acknowledged events and
// results, carrying out commands, setting events aside.
import { access, readdir, readFile, rename, rm } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildUsageReport, type UsageReport } from './usage.js';
import { atomicWrite, loadConfig, loadState, paths, saveConfig, withConfigLock } from './storage.js';
import { processAlive, processCommandLine, startedBy, withFileLock } from './process-identity.js';
import { EMAIL, maskLabel, redactor } from './redact.js';
import { canonicalWindowName, windowNameFor } from './signals.js';
import {
  acceptableLabel, acceptableMaskedLabel, checkCommand, CLOUD_PROVIDERS, cloudAccountId, cloudOrigin, COLLECTOR_ID, enrollKey, enrollRequestText, enrollResponseText, eventProblem, fingerprintOf,
  groupedFingerprint, hmac, keyShapedStrings, looksLikeKey, newDeviceKey, parseRegistration, PLAN, requestSigningText, responseSignatureVerifies, responseSigningText,
  sameBytes, serverKeyFromSpki, sha256Hex, SHORT_CODE, signWithDeviceKey, TEXT, canonicalB64url, validDate, validDateTime,
  ANNOUNCE_PATH, ANNOUNCE_VALUE, announceRequestText, blankHostFields, classifyAnnounce, HOST_FIELDS, nextAnnounceIn, retryAfterSeconds, SERVER_KEY_FINGERPRINT, verifyApproval,
  type AnnounceHost, type AnnounceOutcome, type Approval, type CloudEvent, type CloudEventKind, type CloudProvider, type CommandReason,
} from './cloud-protocol.js';
import { describeHost, readHostIdentity } from './host-identity.js';
import type { ProviderId, Signal, StoredAccount, TeamAIConfig } from './types.js';
// The collector's version for enrollment, announcements and reports: the package's and the build's commit (version.ts).
import { packageVersion } from './version.js';
import { cloudIdOf, dropManaged, pollLogins, relayRoutes } from './managed-logins.js';
import { forgetDroppedCredentials, rekeyLegacyAccounts } from './rekey.js';
import { MAX_ROWS_PER_REPORT, validWireRow, type UsageKey, type WireUsageRow } from './model-usage.js';

export interface CommandResult { id: string; result: 'done' | 'rejected' | 'failed'; reason: CommandReason | null }
// A command as `teamai cloud status` shows it: what came, to which account, and what the device did.
export interface CommandRecord extends CommandResult { at: string; kind: string; provider?: CloudProvider; account?: string }

// A disable or enable saved with its number, before the account is touched, and
// kept until it has a result. If the process stops, the next report goes on with
// it: it passed every check when it came, and a resend of it would now be stale.
// `written` records that config.json holds the change; the relay may not yet.
interface RunningCommand { id: string; kind: 'account.disable' | 'account.enable'; provider: CloudProvider; accountId: string; localId: string; account?: string; expiresAt: string; written?: boolean }

export type ReportOutcome ='sent' | 'stale-seq' | 'events-set-aside' | 'state-refused' | 'unverified' | 'gone' | 'refused' | 'busy' | 'failed' | 'unreachable' | 'unlinked';

export interface CloudStore {
  version: 1;
  // The server's public origin; every signed text names it.
  origin: string;
  // Ed25519. The private half (PKCS#8 DER, base64url) never leaves this file.
  publicKey: string;
  privateKey: string;
  // The enrollment string, kept until a verified answer so a retry sends the
  // same public key (plan 13, step 7). It holds the code's secret, so it is
  // deleted the moment the device is linked.
  pending?: string;
  collectorId?: string;
  machineName?: string;
  // The server's command key, pinned at enrollment (SPKI DER, base64url).
  serverPublicKey?: string;
  serverFingerprint?: string;
  linkedAt?: string;
  // When setup put this enrollment back after a set-aside; the report loop then starts it on a schedule of its own.
  restoredAt?: string;
  // Report and event numbers: max(last + 1, now in ms), so a number is never reused (plan 13 rules 2, 4).
  reportSeq: number;
  eventSeq: number;
  // The last relay event read (GET /events?after=).
  eventCursor: number;
  // Waiting to be sent, oldest first; deleted only when a signed answer acknowledges them.
  events: CloudEvent[];
  results: CommandResult[];
  // Events a signed 422 refused, or that the server's rules would refuse, kept here (4.6).
  quarantine: CloudEvent[];
  quarantined: number;
  // The last cmdSeq carried out per account, `provider:id` (5.3 step 5).
  cmdSeqs: Record<string, number>;
  // Disables and enables whose number is saved but whose result is not yet.
  running?: RunningCommand[];
  commands: CommandRecord[];
  last?: { at: string; outcome: ReportOutcome; status?: number };
  // When a signed answer last verified (it may still have refused the report),
  // and when the server last took a report (outcome 'sent'): doctor tells the two apart.
  lastAccepted?: string;
  lastSent?: string;
  staleSeqs?: number;
  // When the server first answered that this device is unlinked (an unsigned 410).
  gone?: string;
  // The last ask for the company accounts the server renews for this PC (logins/access), and how many
  // server-managed accounts it left here.
  // `removed`: accounts the server's `remove` took off this PC so far, when the last went, and how many
  // the last answer named that stay because they are marked personal here. `duplicates`: the same for
  // second records of one server account taken off (managed-logins.ts removeDuplicateLogins).
  logins?: { at: string; outcome: string; status?: number; held?: number; handOver?: { at: string; offered: number; handed: number; notHanded: number; last?: string }; removed?: { total: number; at?: string; personalKept: number }; duplicates?: { total: number; at?: string; personalKept: number } };
  // The last pass that moved accounts keyed in the old form to the current key (rekey.ts), and how
  // many old-form records were still waiting for their identity then. `removed`: Codex records keyed by
  // an organization id removed so far because their corrected key is a server-managed account's (the
  // same login, kept twice); `personalKept`: such records the last pass left because they are marked
  // personal here.
  rekey?: { at: string; moved: number; merged: number; waiting: number; duplicates?: number; removed?: number; personalKept?: number };
  dropped?: number;
  // Waiting for an administrator to approve this PC (`teamai setup`, 4.10).
  // Deleted, with the announce value, the moment a signed approval is taken.
  announce?: AnnounceWait;
  // Linked: when the identification values were last looked at and announced
  // again (once a day at most). A hash of what the server last took, never the values.
  identity?: { digest?: string; checkedAt?: string; last?: AnnounceRecord; retryAt?: string };
}

// One announcement as the device keeps it: never a value from the host or the answer, only the result.
export interface AnnounceRecord { at: string; outcome: AnnounceOutcome; status?: number; fields?: string[]; retryAfterSec?: number; clockSkewSec?: number }
interface AnnounceWait {
  // The team's announce value and the server key fingerprint, both from the install line.
  value: string;
  serverKey: string;
  firstAt: string;
  last?: AnnounceRecord;
  nextAt?: string;
  failures?: number;
}

const LOCK_WAIT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_EVENTS_PER_REPORT = 500;
const MAX_RESULTS_PER_REPORT = 50;
const MAX_ACCOUNTS_PER_PROVIDER = 50;
const MAX_BODY_BYTES = 250_000;
const OUTBOX_LIMIT = 10_000;
const QUARANTINE_KEPT = 100;
const COMMANDS_KEPT = 200;

const lockPath = (): string => `${paths().cloud}.lock`;
const iso = (ms: number): string => new Date(ms).toISOString();

export async function loadCloud(): Promise<CloudStore | null> {
  let text: string;
  try { text = await readFile(paths().cloud, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
  // A fixed message: JSON.parse quotes the text it fails on, and this file holds the private key.
  let value: CloudStore;
  try { value = JSON.parse(text) as CloudStore; } catch { throw new Error(`${paths().cloud} does not parse; run "teamai cloud unlink" and link again`); }
  if (value?.version !== 1 || typeof value.privateKey !== 'string' || typeof value.origin !== 'string') throw new Error(`${paths().cloud} is not a TeamAI Cloud enrollment file`);
  return value;
}
// Atomic, and 0600 like credentials.json: the file holds the device's private key.
async function saveCloud(store: CloudStore): Promise<void> { await atomicWrite(paths().cloud, store); }
// An enrollment removed on purpose (unlink, a signed cleanup) also ends a set-aside in progress: the enrollment set
// aside then stays where it is, and nothing puts it back over the person's or the server's decision.
// The journal goes first: a process killed in between leaves an enrollment in place and no set-aside to undo, never the
// reverse. A new key a set-aside left waiting goes too: it was never approved, and a later setup must not pick it up.
async function removeCloud(): Promise<void> {
  await rm(besideCloud('healing'), { force: true }); await rm(besideCloud('waiting'), { force: true }); await rm(paths().cloud, { force: true });
}

function newStore(origin: string, registration?: string): CloudStore {
  const key = newDeviceKey();
  return { version: 1, origin, publicKey: key.publicKey, privateKey: key.privateKey, ...(registration ? { pending: registration } : {}), reportSeq: 0, eventSeq: 0, eventCursor: 0, events: [], results: [], quarantine: [], quarantined: 0, cmdSeqs: {}, commands: [] };
}

// The device name comes from the server and is only ever printed (4.1).
export const printable = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?');
export const deviceFingerprint = (store: CloudStore): string => fingerprintOf(Buffer.from(store.publicKey, 'base64url'));

// A deadline that also ends when the loop is asked to stop, so a stopping
// supervisor does not wait out a slow server (AbortSignal.any is Node 20.3+).
const deadline = (ms: number, signal?: AbortSignal): AbortSignal => (signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms));

// Answers are read up to a bound: a real one is a few kilobytes.
async function readCapped(response: Response, max: number): Promise<Buffer> {
  const reader = response.body?.getReader(); if (!reader) return Buffer.alloc(0);
  const parts: Buffer[] = []; let size = 0;
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    size += value.length;
    if (size > max) { await reader.cancel().catch(() => {}); throw new Error('answer too large'); }
    parts.push(Buffer.from(value));
  }
  return Buffer.concat(parts);
}

async function post(url: string, headers: Record<string, string>, body: string, signal?: AbortSignal): Promise<{ status: number; bytes: Buffer; header: (name: string) => string | null }> {
  // No redirects: a signed body is for this server alone.
  const response = await fetch(url, { method: 'POST', headers, body, redirect: 'error', signal: deadline(REQUEST_TIMEOUT_MS, signal) });
  const bytes = await readCapped(response, 1024 * 1024);
  return { status: response.status, bytes, header: (name) => response.headers.get(name) };
}

function parseJson(bytes: Buffer): Record<string, unknown> | null {
  try { const value: unknown = JSON.parse(bytes.toString('utf8')); return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null; } catch { return null; }
}

// ---------------------------------------------------------------------------
// Enrollment (4.2)

export interface LinkResult { machineName: string; collectorId: string; fingerprint: string; origin: string }

export async function linkCloud(registration: string, url: string): Promise<LinkResult> {
  const origin = cloudOrigin(url);
  const code = parseRegistration(registration);
  if (!code) throw new Error('That is not an enrollment string. Copy the whole "teamai cloud link …" line the dashboard showed.');
  return withFileLock(lockPath(), async () => {
    const existing = await loadCloud();
    if (existing?.collectorId) throw new Error(`This device is already linked as ${printable(existing.machineName ?? existing.collectorId)}. Run "teamai cloud unlink" first.`);
    // A key waiting for approval (teamai setup) is the one the code enrolls, so the
    // server closes that waiting row instead of keeping a second one (4.10).
    if (existing?.announce && existing.origin !== origin) throw new Error(`This device is waiting for approval at ${existing.origin}. Run "teamai cloud unlink" first to use another server.`);
    // The same string again reuses the key it was first sent with, so a lost answer can be fetched again.
    const store = existing?.announce ? { ...existing, pending: registration } : existing?.pending === registration && existing.origin === origin ? existing : newStore(origin, registration);
    await saveCloud(store);
    const version = await packageVersion(); const timestamp = Math.floor(Date.now() / 1000);
    const text = enrollRequestText(origin, code.codeId, store.publicKey, timestamp, version);
    const key = enrollKey(code.codeId, code.secret);
    const body = JSON.stringify({ codeId: code.codeId, collectorVersion: version, publicKey: store.publicKey, timestamp, proof: signWithDeviceKey(store.privateKey, text), mac: hmac(key, text).toString('base64url') });
    let reply: Awaited<ReturnType<typeof post>>;
    try { reply = await post(`${origin}/api/v1/collectors`, { 'content-type': 'application/json' }, body); }
    catch { throw new Error(`Could not reach ${origin}. The device key and the enrollment string are kept: run the same command again to retry.`); }
    if (reply.status !== 200 && reply.status !== 201) {
      throw new Error(`The server refused the enrollment (HTTP ${reply.status}). The code may be wrong, used or expired (codes last 15 minutes), or this computer's clock may be off. The key is kept for a retry of the same string; ask for a new code otherwise.`);
    }
    const answer = parseJson(reply.bytes);
    const collectorId = typeof answer?.collectorId === 'string' && COLLECTOR_ID.test(answer.collectorId) ? answer.collectorId : null;
    const machineName = typeof answer?.machineName === 'string' && answer.machineName.length > 0 && answer.machineName.length <= 160 && TEXT.test(answer.machineName) ? answer.machineName : null;
    const serverKey = serverKeyFromSpki(answer?.serverPublicKey);
    const mac = canonicalB64url(answer?.mac, 32);
    // The answer counts only if the code's key vouches for it (bound to the
    // body sent and the name) and the server key is the one the enrollment
    // string names. Otherwise something between here and the server answered,
    // and nothing it sent is kept (plan 13 step 5).
    const proven = collectorId !== null && machineName !== null && serverKey !== null && mac !== null
      && sameBytes(hmac(key, enrollResponseText(origin, collectorId, machineName, String(answer!.serverPublicKey), sha256Hex(body))), mac)
      && serverKey.fingerprint === code.fingerprint;
    if (!proven) {
      // A key waiting for approval stays; only the code goes.
      if (store.announce) { const kept: CloudStore = { ...store }; delete kept.pending; await saveCloud(kept); } else await removeCloud();
      throw new Error('The enrollment answer did not verify against the enrollment string, so the server key was not trusted and the enrollment data was deleted. Ask for a new code.');
    }
    const linked: CloudStore = { ...store, collectorId: collectorId!, machineName: machineName!, serverPublicKey: String(answer!.serverPublicKey), serverFingerprint: serverKey!.fingerprint, linkedAt: iso(Date.now()) };
    delete linked.pending; delete linked.announce;
    await saveCloud(linked);
    return { machineName: printable(machineName!), collectorId: collectorId!, fingerprint: groupedFingerprint(deviceFingerprint(linked)), origin };
  }, LOCK_WAIT_MS);
}

// ---------------------------------------------------------------------------
// A PC announcing itself and waiting for approval (4.10, plan 13 T9 and T10)
//
// The PC signs each announcement with its device key; the server signs only
// the approval, with the command key whose fingerprint the install line
// carries. Nothing an unsigned answer says is stored or deleted: it only moves
// the time of the next ask. The one exception is a 400, which may blank the
// identification values it names for that one request.

export type HostReader = () => Promise<AnnounceHost>;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const hostDigest = (host: AnnounceHost): string => sha256Hex(JSON.stringify(host));

interface AnnounceExchange { outcome: AnnounceOutcome; status?: number; fields?: string[]; retryAfterSec: number | null; clockSkewSec?: number; approval?: Approval; sent: AnnounceHost; rawFields?: unknown }

async function announceOnce(store: CloudStore, host: AnnounceHost, value: string | undefined, serverKey: string, signal?: AbortSignal): Promise<AnnounceExchange> {
  // Only the fields the window lists: no account, usage, event or token has a place here.
  const body = JSON.stringify({ publicKey: store.publicKey, collectorVersion: await packageVersion(), serverKey, ...(value ? { announce: value } : {}), host });
  const timestamp = Math.floor(Date.now() / 1000);
  const signature = signWithDeviceKey(store.privateKey, announceRequestText(store.origin, store.publicKey, timestamp, sha256Hex(body)));
  let reply: Awaited<ReturnType<typeof post>>;
  try { reply = await post(`${store.origin}${ANNOUNCE_PATH}`, { 'content-type': 'application/json', 'teamai-timestamp': String(timestamp), 'teamai-signature': `ed25519=${signature}` }, body, signal); }
  catch { return { outcome: 'unreachable', retryAfterSec: null, sent: host }; }
  const answer = parseJson(reply.bytes);
  // The server's clock, for doctor's reading of a 401 (the header is unsigned, so it only advises).
  const date = Date.parse(reply.header('date') ?? '');
  let outcome = classifyAnnounce(reply.status, answer);
  let approval: Approval | null = null;
  if (outcome === 'approved') {
    approval = verifyApproval({ origin: store.origin, publicKey: store.publicKey, timestamp, requestBody: body, status: reply.status, responseBytes: reply.bytes, header: reply.header('teamai-response-signature'), expectedFingerprint: serverKey });
    if (!approval) outcome = 'unverified';
  }
  // Field names only, and only the ones the server may name: anything else in an unsigned answer is not repeated.
  const fields = outcome === 'bad-request' && Array.isArray(answer?.fields) ? answer.fields.filter((f): f is string => (HOST_FIELDS as readonly unknown[]).includes(f)) : undefined;
  return {
    outcome, status: reply.status, retryAfterSec: retryAfterSeconds(reply.header('retry-after')), sent: host, rawFields: answer?.fields,
    ...(fields?.length ? { fields } : {}), ...(Number.isFinite(date) ? { clockSkewSec: Math.round((Date.now() - date) / 1000) } : {}), ...(approval ? { approval } : {}),
  };
}

// One announcement, and at most one more with the fields a 400 named blanked
// (PC name, OS, MAC addresses only). The values the PC holds are not changed:
// the next ask sends them again. A second 400 waits for the next ask.
async function announce(store: CloudStore, host: AnnounceHost, value: string | undefined, serverKey: string, signal?: AbortSignal): Promise<AnnounceExchange> {
  const first = await announceOnce(store, host, value, serverKey, signal);
  if (first.outcome !== 'bad-request') return first;
  const blanked = blankHostFields(host, first.rawFields);
  if (!blanked) return first;
  const second = await announceOnce(store, blanked, value, serverKey, signal);
  if (second.outcome !== 'bad-request') return second;
  const fields = [...new Set([...(first.fields ?? []), ...(second.fields ?? [])])];
  return { ...second, ...(fields.length ? { fields } : {}) };
}

function recordOf(exchange: AnnounceExchange, outcome: AnnounceOutcome, at: number): AnnounceRecord {
  return {
    at: iso(at), outcome,
    ...(exchange.status !== undefined ? { status: exchange.status } : {}), ...(exchange.fields?.length ? { fields: exchange.fields } : {}),
    ...(exchange.retryAfterSec !== null ? { retryAfterSec: exchange.retryAfterSec } : {}), ...(exchange.clockSkewSec !== undefined ? { clockSkewSec: exchange.clockSkewSec } : {}),
  };
}

export interface AnnouncePoll { record: AnnounceRecord; fingerprint: string; linked?: { machineName: string; collectorId: string }; nextAt?: string }

// Asks once whether this PC was approved: what the loop does every 10 minutes
// (hourly after 7 days, daily after a 403 or 410), and setup every minute.
// Null when no announcement is waiting. `expect` names the key, the server and
// the server key fingerprint the caller waits with: when another setup replaced them meanwhile the answer is
// not the caller's, so nothing is asked and null comes back.
export async function pollAnnounce(options: { signal?: AbortSignal; readHost?: HostReader; random?: () => number; expect?: { publicKey: string; origin: string; serverKey: string }; onlyWhenDue?: boolean } = {}): Promise<AnnouncePoll | null> {
  const peek = await loadCloud();
  if (!peek?.announce || peek.collectorId) return null;
  // Read before the lock: the OS commands can take seconds.
  const host = await (options.readHost ?? readHostIdentity)();
  return withFileLock(lockPath(), async () => {
    const store = await loadCloud();
    if (!store?.announce || store.collectorId) return null;
    if (options.expect && (store.publicKey !== options.expect.publicKey || store.origin !== options.expect.origin || store.announce.serverKey !== options.expect.serverKey)) return null;
    const wait = store.announce;
    // The background loops ask only when the saved time has come. Two of them (supervise and cloud run) can both
    // see it due; the second one in finds the first one's answer here and keeps the wait the server asked for.
    if (options.onlyWhenDue && wait.last && wait.nextAt && Date.now() < Date.parse(wait.nextAt)) return { record: wait.last, fingerprint: groupedFingerprint(deviceFingerprint(store)), nextAt: wait.nextAt };
    const exchange = await announce(store, host, wait.value, wait.serverKey, options.signal);
    const now = Date.now(); const fingerprint = groupedFingerprint(deviceFingerprint(store));
    const record = recordOf(exchange, exchange.outcome, now);
    if (exchange.approval) {
      // The three checks passed: keep the device id and the server key, delete the announce value, start reporting (4.3).
      const linked: CloudStore = { ...store, collectorId: exchange.approval.collectorId, machineName: exchange.approval.machineName, serverPublicKey: exchange.approval.serverPublicKey, serverFingerprint: exchange.approval.serverFingerprint, linkedAt: iso(now), identity: { digest: hostDigest(exchange.sent), checkedAt: iso(now), last: record } };
      delete linked.announce; delete linked.pending;
      await saveCloud(linked);
      return { record, fingerprint, linked: { machineName: printable(exchange.approval.machineName), collectorId: exchange.approval.collectorId } };
    }
    const next = nextAnnounceIn({ outcome: exchange.outcome, foreground: false, sinceMs: Date.parse(wait.firstAt), now, failures: wait.failures ?? 0, retryAfterSec: exchange.retryAfterSec, random: options.random ?? Math.random });
    store.announce = { ...wait, last: record, nextAt: iso(now + next.delayMs), failures: next.failures };
    await saveCloud(store);
    return { record, fingerprint, nextAt: store.announce.nextAt };
  }, LOCK_WAIT_MS);
}

// A linked device tells the server its identification values again when they
// changed, once a day at most, and whenever setup or doctor runs (force). The
// answer is the same signed approval; only one for this device and key counts.
// 'not-due' and 'unchanged' send nothing; null when the device is not linked.
// A send the server did not get to answer (unreachable, busy, an answer that
// does not verify, a 5xx, a full source) is tried again in an hour, not a day:
// `retryAt` holds that.
const IDENTITY_RETRY_SOON: readonly AnnounceOutcome[] = ['unreachable', 'unavailable', 'unverified', 'busy', 'rate-limited', 'failed', 'source-limit'];
function identityDue(store: CloudStore): boolean {
  const checked = Date.parse(store.identity?.checkedAt ?? ''); const retryAt = Date.parse(store.identity?.retryAt ?? '');
  return Number.isFinite(retryAt) ? Date.now() >= retryAt : !(Date.now() - checked < DAY_MS);
}
export async function announceIdentity(options: { force?: boolean; signal?: AbortSignal; readHost?: HostReader } = {}): Promise<AnnounceRecord | 'not-due' | 'unchanged' | null> {
  const peek = await loadCloud();
  if (!peek?.collectorId || !peek.serverFingerprint) return null;
  if (!options.force && !identityDue(peek)) return 'not-due';
  const host = await (options.readHost ?? readHostIdentity)();
  return withFileLock(lockPath(), async () => {
    const store = await loadCloud();
    if (!store?.collectorId || !store.serverFingerprint) return null;
    // Two background loops (supervise and cloud run) can both pass the check above. The second one in finds what the first saved and
    // sends nothing, so host values it read earlier cannot overwrite the newer ones. A link made meanwhile is another device: next round.
    if (!options.force && (!identityDue(store) || store.collectorId !== peek.collectorId || store.publicKey !== peek.publicKey)) return 'not-due';
    const now = Date.now();
    // A send whose answer was lost may have reached the server: while a retry is owed the values go again even when they read the same as the last approved ones.
    if (!options.force && !store.identity?.retryAt && store.identity?.digest === hostDigest(host)) { store.identity = { ...store.identity, checkedAt: iso(now) }; await saveCloud(store); return 'unchanged'; }
    const exchange = await announce(store, host, undefined, store.serverFingerprint, options.signal);
    const outcome: AnnounceOutcome = exchange.approval && exchange.approval.collectorId !== store.collectorId ? 'unverified' : exchange.outcome;
    const record = recordOf(exchange, outcome, now);
    const digest = outcome === 'approved' ? hostDigest(exchange.sent) : store.identity?.digest;
    const soon = IDENTITY_RETRY_SOON.includes(outcome) ? iso(now + Math.max(60 * MINUTE_MS, (exchange.retryAfterSec ?? 0) * 1000)) : undefined;
    store.identity = { ...(digest ? { digest } : {}), checkedAt: iso(now), last: record, ...(soon ? { retryAt: soon } : {}) };
    await saveCloud(store);
    return record;
  }, LOCK_WAIT_MS);
}

// What to do when the server released this PC. setupCloud sets the old link aside itself when the line is the same, so no unlink comes first.
export const RELEASED_FIX = '관리자에게 확인합니다. 다시 써야 하면 관리자가 알린 teamai setup 한 줄을 다시 실행합니다. 이 PC 에 남은 예전 등록은 setup 이 옆에 옮겨 두고 다시 알립니다';

// What each result means and what to do, one Korean line each (plan 13,
// D-043, D-354). The first seven are the plan's table for `teamai doctor`.
export function announceAdvice(record: Pick<AnnounceRecord, 'outcome' | 'status' | 'fields' | 'clockSkewSec' | 'retryAfterSec'>, fingerprint: string): { cause: string; action: string } {
  const wait = record.retryAfterSec ? ` 서버는 ${Math.ceil(record.retryAfterSec / 60)}분 뒤에 다시 물으라고 했습니다.` : '';
  switch (record.outcome) {
    case 'approved': return { cause: '승인된 장비입니다', action: '할 일이 없습니다' };
    case 'pending': return { cause: '관리자의 승인을 기다립니다', action: `관리자에게 이 PC 의 장비 키 지문(${fingerprint})을 알리고 기다립니다. PC 가 저절로 다시 묻습니다` };
    case 'rejected': return { cause: '관리자가 이 PC 를 거절했습니다', action: '관리자에게 확인합니다. 다시 알려야 하면 teamai cloud unlink 뒤에 teamai setup 을 다시 실행해 새 키로 알립니다' };
    case 'pending-full': return { cause: `승인 대기 줄이 전체 상한에 닿았습니다.${wait}`, action: '기다리면 PC 가 다시 묻습니다. 급하면 관리자에게 알립니다' };
    case 'source-limit': return { cause: `같은 출구 주소에서 기다리는 PC 가 상한에 닿았거나, 그 주소에서 오늘 새로 알린 PC 가 하루 상한에 닿았습니다.${wait}`, action: '관리자가 앞의 줄을 승인하거나 거절하면 들어갑니다. 기다리는 줄이 없는데도 막히면 다음 날(UTC) PC 가 다시 묻거나, 급하면 관리자에게 등록 코드를 받습니다' };
    case 'busy': return { cause: `서버가 알림을 한꺼번에 많이 받고 있습니다.${wait}`, action: '기다리면 PC 가 다시 묻습니다' };
    case 'refused': {
      const skew = record.clockSkewSec;
      if (skew !== undefined && Math.abs(skew) > 300) return { cause: `이 PC 의 시계가 서버보다 ${Math.round(Math.abs(skew) / 60)}분 ${skew > 0 ? '빠릅니다' : '느립니다'}`, action: '시계를 인터넷 시간에 자동으로 맞추게 한 뒤 teamai setup 을 다시 실행합니다' };
      return { cause: `서버가 거부했습니다. 설치 한 줄의 값이 맞지 않거나 알리기가 닫혔습니다${skew === undefined ? ' (서버 시각을 받지 못해 시계는 보지 못했습니다)' : ' (시계는 맞습니다)'}`, action: '관리자에게 설치 한 줄을 다시 받아 teamai setup 을 실행합니다' };
    }
    case 'gone': return { cause: '이 PC 의 장비 등록이 해제됐습니다', action: RELEASED_FIX };
    case 'rate-limited': return { cause: `요청이 잦아 서버가 잠시 받지 않습니다.${wait}`, action: '기다리면 PC 가 다시 묻습니다' };
    case 'unavailable': return { cause: '서버가 지금 승인 응답을 만들지 못했습니다', action: '기다리면 PC 가 다시 묻습니다. 계속되면 관리자에게 알립니다' };
    case 'bad-request': {
      // The three values the plan names; the server's two OS fields read as one.
      const names: Record<string, string> = { 'host.name': 'PC 이름', 'host.osFamily': 'OS', 'host.osVersion': 'OS', 'host.macs': 'MAC 주소' };
      const listed = [...new Set((record.fields ?? []).map((f) => names[f] ?? f))].join(', ');
      return { cause: `서버가 알림의 모양을 받지 않았습니다${listed ? ` (${listed})` : ''}. 그 칸을 비워 한 번 더 보냈는데도 받지 않았습니다`, action: 'PC 가 다음 주기에 원래 값으로 다시 묻습니다. 계속되면 이 줄을 관리자에게 전합니다' };
    }
    case 'unverified': return { cause: '서버의 응답을 설치 한 줄의 서버 키로 확인하지 못해 아무것도 저장하지 않았습니다', action: '관리자에게 서버 키 지문이 맞는지 확인합니다. PC 는 간격을 늘려 다시 묻습니다' };
    case 'not-found': return { cause: '이 서버에는 PC 가 스스로 알리는 창구가 없습니다', action: '서버 주소가 맞는지 관리자에게 확인합니다' };
    case 'unreachable': return { cause: '서버에 닿지 못했습니다', action: '네트워크와 서버 주소를 확인합니다. PC 는 다시 묻습니다' };
    default: return { cause: `서버가 HTTP ${record.status ?? '?'} 로 답했습니다`, action: '잠시 뒤 teamai doctor 를 다시 실행합니다' };
  }
}

export interface SetupOptions {
  url: string; serverKey: string; announce: string;
  log: (line: string) => void;
  signal?: AbortSignal;
  readHost?: HostReader;
  // How long setup asks in the foreground (10 minutes), and its clock, sleep and randomness for tests.
  waitMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  random?: () => number;
  // The process that goes on reporting (supervisor.ts reportingPid), asked once the PC is linked.
  reporting?: () => Promise<number | null>;
  // Windows: registers the sign-in task and starts supervise (autostart.ts setupAutostart), once linked; the line it returns is printed.
  // Not run once setup was stopped; the signal goes with it.
  autostart?: (signal?: AbortSignal) => Promise<string>;
  // Set on the second run after setup set aside a link the server had released, so it never does that twice in one
  // call; that run writes the key it announces into the set-aside's journal before it saves it (noteHealingKey).
  healed?: boolean;
}
export type SetupOutcome = AnnounceOutcome | 'already-linked' | 'linked-elsewhere' | 'server-key-mismatch' | 'waiting' | 'stopped' | 'lost';

const SETUP_STOPS: readonly AnnounceOutcome[] = ['rejected', 'gone', 'refused', 'not-found'];

// `teamai setup --url --server-key --announce` (T10): checks the three values,
// makes the device key unless this server already has one here, announces,
// and asks every minute for up to 10 minutes. The answer is taken only when
// its signature verifies under the key with the install line's fingerprint.
export async function setupCloud(options: SetupOptions): Promise<{ ok: boolean; outcome: SetupOutcome }> {
  const { log } = options;
  const now = options.now ?? Date.now; const random = options.random ?? Math.random;
  const pause = options.sleep ?? (async (ms: number, signal?: AbortSignal): Promise<void> => { await sleep(ms, undefined, { signal }); });
  let origin: string;
  try { origin = cloudOrigin(options.url); } catch (error) { throw new Error(`--url 이 맞지 않습니다. https 주소만 받고 http 는 이 컴퓨터(127.0.0.1, ::1, localhost)를 가리킬 때만 받습니다 (${(error as Error).message})`); }
  const serverKey = options.serverKey.toLowerCase();
  if (!SERVER_KEY_FINGERPRINT.test(serverKey)) throw new Error('--server-key 는 16진수 20자리여야 합니다. 관리자가 알린 설치 한 줄을 그대로 붙여 넣습니다.');
  if (!ANNOUNCE_VALUE.test(options.announce)) throw new Error('--announce 는 ABCD-EFGH-JKMN-PQRS 처럼 영문 대문자와 숫자 16글자를 넷씩 붙임표로 이은 값이어야 합니다. 설치 한 줄을 그대로 붙여 넣습니다.');
  // A set-aside a setup that was killed left half done is put back first (recoverHealing); this run's own is left alone.
  await recoverHealing();
  const host = await (options.readHost ?? readHostIdentity)();
  const readHost: HostReader = () => Promise.resolve(host);
  // Once linked, a report right away, as `teamai cloud push` sends it, so the
  // dashboard sees the PC report at once; a failed one does not fail setup.
  // Then whether anything goes on reporting: only supervise and `teamai cloud
  // run` do, not the relay `teamai start` runs. Nothing is started here except
  // through options.autostart (Windows' sign-in task), before that is asked.
  const startReporting = async (first: boolean): Promise<void> => {
    const what = first ? '첫 보고' : '보고';
    try {
      const sent = await reportCloud({ signal: options.signal });
      log(sent.outcome === 'sent' ? `${what}를 보냈습니다 (계정 ${sent.accounts}개).` : `${what}를 보내지 못했습니다 (${sent.outcome}${sent.status ? `, HTTP ${sent.status}` : ''}). teamai cloud push 로 다시 보냅니다.`);
    } catch (error) { log(`${what}를 보내지 못했습니다 (${(error as Error).message}). teamai cloud push 로 다시 보냅니다.`); }
    if (options.autostart && !options.signal?.aborted) log(await options.autostart(options.signal));
    const pid = options.reporting ? await options.reporting() : undefined;
    if (pid === undefined) log('앞으로의 보고는 teamai supervise 나 teamai cloud run 이 1분마다 보냅니다.');
    else if (pid) log(`보고를 보내는 프로세스(pid ${pid})가 돌고 있어 앞으로 1분마다 보고합니다.`);
    else log(`지금은 보고를 보내는 프로세스가 돌고 있지 않아 다음 보고가 가지 않습니다. 보고는 teamai supervise 나 teamai cloud run 이 도는 동안 1분마다 갑니다. 고칠 명령: ${REPORT_LOOP_FIX}`);
  };

  // One key per server origin: the same origin keeps the key it had, so the
  // server's waiting row does not grow. A new key only after `teamai cloud unlink`.
  const prepared = await withFileLock(lockPath(), async () => {
    // The healed run goes on only while the set-aside is still this process's: an unlink (or anything that ended its
    // journal) since then means the person or the server decided, and no new key is made or saved over that.
    if (options.healed && (await readHealing())?.pid !== process.pid) return null;
    const existing = await loadCloud();
    if (existing?.collectorId) return { linked: true as const, store: existing, reused: true };
    if (existing && existing.origin !== origin) throw new Error(`이 PC 는 이미 다른 서버(${existing.origin})에 알렸거나 등록하는 중입니다. 이 서버로 바꾸려면 teamai cloud unlink 로 그 키를 지운 뒤 다시 실행합니다.`);
    const store = existing ?? newStore(origin);
    store.announce = { ...store.announce, value: options.announce, serverKey, firstAt: store.announce?.firstAt ?? iso(now()) };
    // The journal names the key before the key is saved: a run killed in between leaves a journal whose key is not
    // on disk yet, which recovery reads as nothing written (putBack).
    if (options.healed) await noteHealingKey(store.publicKey);
    await saveCloud(store);
    return { linked: false as const, store, reused: existing !== null };
  }, LOCK_WAIT_MS);
  if (!prepared) {
    log('이 PC 의 등록이 그사이 바뀌었습니다 (다른 창에서 teamai cloud unlink 를 실행했을 수 있습니다). 새 키를 만들지 않았습니다. 다시 쓰려면 teamai setup 을 다시 실행합니다.');
    return { ok: false, outcome: 'lost' };
  }

  if (prepared.linked) {
    const store = prepared.store;
    const name = printable(store.machineName ?? store.collectorId ?? '');
    if (store.origin !== origin) { log(`이 PC 는 이미 ${store.origin} 에 ${name} 이름으로 연결돼 있습니다. 다른 서버로 옮기려면 teamai cloud unlink 뒤에 다시 실행합니다.`); return { ok: false, outcome: 'linked-elsewhere' }; }
    if (store.serverFingerprint !== serverKey) { log(`설치 한 줄의 서버 키 지문(${groupedFingerprint(serverKey)})이 이 PC 가 믿는 서버 키(${groupedFingerprint(store.serverFingerprint ?? '')})와 다릅니다. 아무것도 바꾸지 않았습니다. 관리자에게 설치 한 줄을 확인합니다.`); return { ok: false, outcome: 'server-key-mismatch' }; }
    log(`이미 연결돼 있습니다. 장비 이름 ${name}, 서버 ${store.origin}.`);
    log(`장비 키 지문: ${groupedFingerprint(deviceFingerprint(store))}`);
    const again = await announceIdentity({ force: true, signal: options.signal, readHost });
    if (again && typeof again === 'object' && again.outcome !== 'approved') {
      // The administrator released this device on the dashboard and the person runs the install line again: one
      // unsigned 410 proves nothing, so a report is sent too, and only when that also answers 410 is the old
      // enrollment set aside (setAsideReleased: moved whole, never deleted) and the same line announced again with
      // a new key, in this run. The origin and the server key already matched above; an unreachable server or any
      // other answer sets nothing aside.
      if (again.outcome === 'gone' && !options.healed) {
        let confirmed = false;
        try { confirmed = (await reportCloud({ signal: options.signal })).outcome === 'gone'; } catch { /* not confirmed */ }
        const set = confirmed && !options.signal?.aborted ? await setAsideReleased(store) : null;
        if (set) {
          log(`서버에서 이 PC 의 장비 등록이 해제돼 있어, 예전 등록을 지우지 않고 ${basename(set.aside)} 로 옮겨 둔 뒤 같은 설치 한 줄로 다시 알립니다.`);
          // The new key replaces the old enrollment only on an approval the pinned server key signed. Anything else
          // (waiting, refused, stopped, an error) puts the old enrollment back, so 410s from something in between
          // cannot leave this PC without its link once they stop; the new key waits beside it and the next run of
          // this line goes on with it. Nothing is put back once the state is no longer this run's (restoreReleased).
          // Only an approval ends this well: without one, setup fails whether the put-back happened, was not this
          // run's to do (an unlink meanwhile), or failed (then the journal stays and the next setup or loop does it).
          let result: { ok: boolean; outcome: SetupOutcome } | undefined; let back: PutBack | null = null;
          try { result = await setupCloud({ ...options, healed: true }); } finally {
            if (result?.outcome === 'approved') await endHealing();
            else {
              back = await restoreReleased();
              if (back === 'restored') log('이번 실행에서 승인을 받지 못해 예전 등록을 제자리로 되돌렸습니다. 새 키는 옆에 두었다가, 관리자가 승인한 뒤 같은 설치 한 줄을 다시 실행하면 그 키로 이어서 연결합니다.');
              if (back === 'failed') log('승인을 받지 못했고 예전 등록도 지금 제자리로 되돌리지 못했습니다. 다음에 teamai setup 이나 보고 루프(teamai supervise, teamai cloud run)가 돌 때 되돌립니다.');
            }
          }
          return back === null ? result : { ok: false, outcome: result.outcome };
        }
      }
      const advice = announceAdvice(again, groupedFingerprint(deviceFingerprint(store)));
      log(`식별값을 다시 알리지 못했습니다. ${advice.cause}.`);
      // The server said it does not take this device (released, rejected, refused): setup fails so an install script does not read it as done.
      // Nothing is deleted on these unsigned answers. Any other result (no answer, 5xx, an answer that does not verify) leaves the link as it
      // is and the background loop sends the values again, so setup still ends well.
      if (again.outcome === 'gone' || again.outcome === 'rejected' || again.outcome === 'refused') { log(`할 일: ${advice.action}.`); return { ok: false, outcome: again.outcome }; }
    } else if (again && typeof again === 'object') log(`식별값을 다시 알렸습니다 (${describeHost(host)}).`);
    await startReporting(false);
    return { ok: true, outcome: 'already-linked' };
  }

  const fingerprint = groupedFingerprint(deviceFingerprint(prepared.store));
  log(`서버: ${origin} (서버 키 지문 ${groupedFingerprint(serverKey)})`);
  log(prepared.reused ? '장비 키: 이 서버에 쓰던 키를 그대로 씁니다.' : '장비 키: 새로 만들었습니다.');
  log(`알릴 식별값: ${describeHost(host)}`);
  const started = now(); const until = started + (options.waitMs ?? 10 * MINUTE_MS);
  let failures = 0; let toldFingerprint = false;
  const approved = async (machineName: string, savedHere: boolean): Promise<{ ok: true; outcome: 'approved' }> => {
    log(savedHere ? `승인됐습니다. 장비 이름 ${machineName}. 서버 키를 확인하고 연결 정보를 저장했습니다.` : `승인됐습니다. 장비 이름 ${machineName}. 함께 도는 teamai supervise 나 teamai doctor 가 먼저 확인하고 저장했습니다.`);
    await startReporting(true);
    return { ok: true, outcome: 'approved' };
  };
  for (;;) {
    let polled: AnnouncePoll | null;
    try { polled = await pollAnnounce({ signal: options.signal, readHost, random, expect: { publicKey: prepared.store.publicKey, origin, serverKey } }); } catch (error) { if (options.signal?.aborted) { log('중단했습니다. teamai setup 을 다시 실행하면 같은 키로 이어서 묻습니다.'); return { ok: false, outcome: 'stopped' }; } throw error; }
    if (!polled) {
      // Nothing is waiting any more. Another process that asks too (supervise's
      // loop, doctor) may have taken the signed approval first: linked with the
      // key setup waited with, under the server key of its install line, is this PC approved. Any other state is lost.
      const current = await loadCloud();
      if (current?.collectorId && current.publicKey === prepared.store.publicKey && current.origin === origin && current.serverFingerprint === serverKey) return approved(printable(current.machineName ?? current.collectorId), false);
      log('기다리던 알림이 이 PC 에서 사라졌거나 다른 알림으로 바뀌었습니다 (다른 창에서 teamai cloud unlink 나 teamai setup 을 실행했을 수 있습니다). teamai setup 을 다시 실행합니다.');
      return { ok: false, outcome: 'lost' };
    }
    if (polled.linked) return approved(polled.linked.machineName, true);
    const record = polled.record;
    if (record.outcome === 'pending') {
      log(toldFingerprint ? `아직 승인 대기 중입니다 (${Math.floor((now() - started) / MINUTE_MS)}분 지남).` : `승인 대기 중입니다. 관리자에게 이 지문을 알려 주세요: ${fingerprint}`);
      toldFingerprint = true;
    } else {
      const advice = announceAdvice(record, fingerprint);
      log(`${advice.cause}. 할 일: ${advice.action}.`);
    }
    if (SETUP_STOPS.includes(record.outcome)) return { ok: false, outcome: record.outcome };
    const step = nextAnnounceIn({ outcome: record.outcome, foreground: true, sinceMs: started, now: now(), failures, retryAfterSec: record.retryAfterSec ?? null, random });
    failures = step.failures;
    if (now() + step.delayMs > until) {
      // After a set-aside (healed) the outer run puts the old enrollment back and says what comes next.
      if (options.healed) log(record.outcome === 'pending' ? '10분 안에 승인되지 않았습니다.' : '여기서 기다리기를 멈춥니다.');
      else log(record.outcome === 'pending'
        ? '10분 안에 승인되지 않았습니다. 이 PC 는 teamai supervise 나 teamai cloud run 이 도는 동안 10분마다 다시 묻습니다. 승인된 뒤 teamai setup 을 다시 실행해도 됩니다.'
        : '여기서 기다리기를 멈춥니다. 이 PC 는 teamai supervise 나 teamai cloud run 이 도는 동안 다시 묻습니다. teamai doctor 로 지금 상태를 다시 볼 수 있습니다.');
      return { ok: record.outcome === 'pending', outcome: 'waiting' };
    }
    try { await pause(step.delayMs, options.signal); } catch { log('중단했습니다. teamai setup 을 다시 실행하면 같은 키로 이어서 묻습니다.'); return { ok: false, outcome: 'stopped' }; }
    if (options.signal?.aborted) { log('중단했습니다. teamai setup 을 다시 실행하면 같은 키로 이어서 묻습니다.'); return { ok: false, outcome: 'stopped' }; }
  }
}

// ---------------------------------------------------------------------------
// Reading the relay

interface RelayView {
  // Whether a relay answered /health on the control port, and whether it said ok.
  running: boolean;
  healthy: boolean;
  report: UsageReport;
  live: boolean;
  // Typed events after the cursor; null when the relay cannot give them (not running, or older than /events).
  signals: { next: number; events: Signal[] } | null;
  // Requests and tokens per account and model (model-usage.ts); empty when the relay is not running or older than /model-usage.
  modelUsage: WireUsageRow[];
}

const controlBase = (config: TeamAIConfig): string => `http://${config.proxy.host}:${config.proxy.controlPort ?? config.proxy.claudePort + 100}`;

// An answer, or why there was none: `down` when nothing listens on the port
// (the relay is not running), not when it did not answer in time.
type RelayAnswer = { status: number; json: Record<string, unknown> | null } | { down: boolean };
const answered = (answer: RelayAnswer): answer is { status: number; json: Record<string, unknown> | null } => 'status' in answer;
function refusedConnection(error: unknown): boolean {
  const cause = (error as { cause?: { code?: unknown; errors?: Array<{ code?: unknown }> } } | null)?.cause;
  const codes = cause?.errors?.length ? cause.errors.map((e) => e?.code) : [cause?.code];
  return codes.length > 0 && codes.every((code) => code === 'ECONNREFUSED');
}

async function relayCall(config: TeamAIConfig, path: string, init: { method?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RelayAnswer> {
  try {
    const response = await fetch(`${controlBase(config)}${path}`, { method: init.method ?? 'GET', headers: { authorization: `Bearer ${config.proxy.clientToken}` }, signal: deadline(init.timeoutMs ?? 5_000, init.signal) });
    return { status: response.status, json: parseJson(await readCapped(response, 8 * 1024 * 1024)) };
  } catch (error) { return { down: refusedConnection(error) }; }
}

// A JSON POST to the control port, for the server-managed logins the relay alone writes (4.18.8).
async function relayPost(config: TeamAIConfig, path: string, body: unknown, signal?: AbortSignal): Promise<RelayAnswer> {
  try {
    const response = await fetch(`${controlBase(config)}${path}`, { method: 'POST', headers: { authorization: `Bearer ${config.proxy.clientToken}`, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: deadline(10_000, signal) });
    return { status: response.status, json: parseJson(await readCapped(response, 1024 * 1024)) };
  } catch (error) { return { down: refusedConnection(error) }; }
}

async function readRelay(config: TeamAIConfig, cursor: number, signal?: AbortSignal): Promise<RelayView> {
  const health = await relayCall(config, '/health', { timeoutMs: 2_000, signal });
  const running = answered(health) && (health.status === 200 || health.status === 503) && health.json?.status !== undefined;
  const healthy = running && answered(health) && health.status === 200;
  let report: UsageReport | null = null; let signals: RelayView['signals'] = null; let modelUsage: WireUsageRow[] = [];
  if (running) {
    // A row out of range is left out here as well; the relay drops it on its side.
    const usageRows = await relayCall(config, '/model-usage', { signal });
    if (answered(usageRows) && usageRows.status === 200 && Array.isArray(usageRows.json?.rows)) modelUsage = (usageRows.json!.rows as unknown[]).filter(validWireRow).slice(0, MAX_ROWS_PER_REPORT);
    // Unmasked: the cloud dashboard is for administrators only and names each company account by its address.
    // A personal account is masked here, in buildReport, before anything of it enters the report.
    const usage = await relayCall(config, '/usage?redact=none', { signal });
    if (answered(usage) && usage.status === 200 && usage.json?.providers && typeof usage.json.providers === 'object') report = usage.json as unknown as UsageReport;
    const events = await relayCall(config, `/events?after=${cursor}`, { signal });
    if (answered(events) && events.status === 200 && Number.isSafeInteger(events.json?.next) && Array.isArray(events.json?.events)) signals = { next: events.json!.next as number, events: events.json!.events as Signal[] };
  }
  // An older relay (404) or none at all: the same report from the files, as `teamai usage` does.
  const live = report !== null;
  report ??= buildUsageReport(config, await loadState(), { source: 'state', level: 'none' });
  return { running, healthy, report, live, signals, modelUsage };
}

// ---------------------------------------------------------------------------
// Events

function nextEventSeq(store: CloudStore, now: number): number { store.eventSeq = Math.max(store.eventSeq + 1, now); return store.eventSeq; }

// Set events aside on the device and say so in the next report (4.6, D-345).
function quarantine(store: CloudStore, events: CloudEvent[], now: number): void {
  if (!events.length) return;
  store.quarantine = [...store.quarantine, ...events].slice(-QUARANTINE_KEPT);
  store.quarantined += events.length;
  store.events.push({ seq: nextEventSeq(store, now), at: iso(now), kind: 'event.quarantined', detail: { count: events.length } });
}

const SIGNAL_KINDS = new Set<CloudEventKind>(['refresh.refused', 'refresh.recovered', 'request.forbidden', 'quota.rejected', 'subscription.changed']);

// Take the relay's new typed events into the outbox, numbered here (plan 13
// rule 4). An event the server would refuse is set aside instead of queued.
function ingest(store: CloudStore, view: RelayView, now: number, config?: TeamAIConfig): void {
  if (!view.signals) return;
  // A server-managed account goes under the id the server gave it (managed-logins.ts cloudIdOf).
  const idFor = (provider: CloudProvider, key: string): string => { const stored = config?.accounts.find((a) => a.provider === provider && a.id === key); return stored ? cloudIdOf(stored) : cloudAccountId(provider, key); };
  // A log that restarted from 1 (state.json removed) is read from its start.
  let cursor = view.signals.next < store.eventCursor ? 0 : store.eventCursor;
  const refused: CloudEvent[] = [];
  for (const signal of view.signals.events) {
    if (!Number.isSafeInteger(signal?.id) || signal.id <= cursor) continue;
    cursor = signal.id;
    // The cloud takes Claude and Codex accounts only.
    if (!CLOUD_PROVIDERS.includes(signal.provider as CloudProvider) || typeof signal.account !== 'string' || !SIGNAL_KINDS.has(signal.kind)) continue;
    // A time that does not parse is set aside below (eventProblem), never thrown on: that would stop every cycle.
    const at = typeof signal.at === 'string' ? signal.at : Number.isFinite(new Date(Number(signal.at)).getTime()) ? iso(Number(signal.at)) : 'invalid';
    const detail = signal.detail && typeof signal.detail === 'object' && Object.keys(signal.detail).length ? { ...signal.detail } : undefined;
    const event: CloudEvent = { seq: nextEventSeq(store, now), at, kind: signal.kind, provider: signal.provider as CloudProvider, accountId: idFor(signal.provider as CloudProvider, signal.account), ...(detail ? { detail } : {}) };
    if (eventProblem(event)) refused.push(event); else store.events.push(event);
  }
  store.eventCursor = cursor;
  quarantine(store, refused, now);
  if (store.events.length > OUTBOX_LIMIT) { const extra = store.events.length - OUTBOX_LIMIT; store.events.splice(0, extra); store.dropped = (store.dropped ?? 0) + extra; }
}

// ---------------------------------------------------------------------------
// The report (plan 13 "장비 보고", schema 2)

type Fields = Record<string, unknown>;
const field = (value: unknown, name: string): unknown => (value && typeof value === 'object' ? (value as Fields)[name] : undefined);
const cleanText = (value: unknown, max: number): string | null => (typeof value === 'string' && TEXT.test(value) && !looksLikeKey(value) ? value.slice(0, max) : null);
const isoOrNull = (value: unknown): string | null => (typeof value === 'string' && Number.isFinite(Date.parse(value)) && validDateTime(new Date(Date.parse(value)).toISOString()) ? new Date(Date.parse(value)).toISOString() : null);

// Window names as the cloud writes them (D-342): Claude's already are; Codex's
// primary/secondary are named by their span. A window without a span is left
// out, and names two windows would share are left out together.
function reportWindows(raw: unknown): Record<string, { usage: number | null; resetsAt: string | null }> {
  const named: Array<[string, { usage: number | null; resetsAt: string | null }]> = [];
  for (const [name, window] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    const cloudName = canonicalWindowName(name) ? name : windowNameFor(field(window, 'minutes') as number);
    if (!cloudName) continue;
    const usage = field(window, 'usage');
    named.push([cloudName, { usage: typeof usage === 'number' && Number.isFinite(usage) ? Math.min(1, Math.max(0, usage)) : null, resetsAt: isoOrNull(field(window, 'resetsAt')) }]);
  }
  const counts = new Map<string, number>(); for (const [name] of named) counts.set(name, (counts.get(name) ?? 0) + 1);
  return Object.fromEntries(named.filter(([name]) => counts.get(name) === 1).slice(0, 8));
}

// Claude's limit-reset tickets, picked one by one: null when the relay says it
// has none, undefined (left out) when what it gave is not in the agreed shape.
const ticketCount = (value: unknown): boolean => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 1000;
function reportTickets(raw: unknown): Fields | null | undefined {
  if (raw === null) return null;
  const general = field(raw, 'general'); const fable = field(raw, 'fable'); const stale = field(raw, 'stale');
  if (!ticketCount(general) || !ticketCount(fable) || typeof stale !== 'boolean') return undefined;
  return { general, fable, nextExpiry: isoOrNull(field(raw, 'nextExpiry')), readAt: isoOrNull(field(raw, 'readAt')), stale };
}

interface BuiltReport { text: string; seq: number; carried: CloudEvent[]; accounts: number; usage: WireUsageRow[] }

function buildReport(store: CloudStore, view: RelayView, config: TeamAIConfig, version: string, now: number, maxEvents = MAX_EVENTS_PER_REPORT, maxUsage = MAX_ROWS_PER_REPORT): BuiltReport {
  // A number saved while the clock ran ahead would keep every report "too far
  // ahead" (400) until real time caught up; one more than a minute ahead of now
  // is taken as now. The server ignores a number it has seen (rule 2), so this
  // can cost a stale answer, never a wrong state.
  const seq = Math.max(Math.min(store.reportSeq, now + 60_000) + 1, now);
  const local = new Map(config.accounts.map((account) => [`${account.provider}\n${account.id}`, account]));
  // The relay answers unmasked; an account declared personal stays masked (choa,
  // 2026-12-01), as the partial level masks it: its label, and every address in its free texts.
  const partial = redactor(config.accounts, 'partial');
  // A company account's texts keep company addresses only. Anything else shaped like an address is
  // masked, whatever its case, and so is every personal label (config.json's and the relay's): an
  // error may name another account, and a personal address must not leave by that way.
  const reported = CLOUD_PROVIDERS.flatMap((provider) => { const list = field(field(view.report.providers, provider), 'accounts'); return Array.isArray(list) ? list.map((account) => ({ provider, account: account as unknown })) : []; });
  const owned = [
    ...config.accounts.map((account) => ({ label: account.label, personal: account.ownership === 'personal' })),
    ...reported.map(({ provider, account }) => ({ label: field(account, 'label'), personal: (local.get(`${provider}\n${String(field(account, 'id'))}`)?.ownership ?? field(account, 'ownership')) === 'personal' })),
  ].filter((entry): entry is { label: string; personal: boolean } => typeof entry.label === 'string' && entry.label.length > 0);
  const addressesOf = (label: string): string[] => (label.match(EMAIL) ?? []).map((address) => address.toLowerCase());
  const personalLabels = [...new Set(owned.filter((entry) => entry.personal).map((entry) => entry.label))].sort((x, y) => y.length - x.length);
  const personalAddresses = new Set(personalLabels.flatMap(addressesOf));
  const companyAddresses = new Set(owned.filter((entry) => !entry.personal).flatMap((entry) => addressesOf(entry.label)).filter((address) => !personalAddresses.has(address)));
  const hideLabels = (text: string): string => personalLabels.reduce((out, label) => out.split(label).join(maskLabel(label, 'partial', 0)), text);
  const hidePersonal = (text: string): string => hideLabels(text)
    .replace(EMAIL, (match) => (companyAddresses.has(match.toLowerCase()) ? match : maskLabel(match, 'partial', 0)));
  const providers: Record<string, unknown> = {}; const tokens: Fields[] = []; let accounts = 0;
  for (const provider of CLOUD_PROVIDERS) {
    const group = field(view.report.providers, provider);
    // A provider the report does not have is left out, so the server keeps what it knows of it.
    if (!group || !Array.isArray(field(group, 'accounts'))) continue;
    const entries: Fields[] = [];
    for (const account of (field(group, 'accounts') as unknown[]).slice(0, MAX_ACCOUNTS_PER_PROVIDER)) {
      const key = field(account, 'id'); if (typeof key !== 'string') continue;
      const stored: StoredAccount | undefined = local.get(`${provider}\n${key}`);
      const id = stored ? cloudIdOf(stored) : cloudAccountId(provider, key);
      const label = field(account, 'label'); const plan = field(account, 'plan'); const errorKind = field(account, 'errorKind'); const inflight = field(account, 'inflight');
      const priority = field(account, 'priority'); const renewalGuess = field(account, 'renewalGuess'); const tickets = reportTickets(field(account, 'resetTickets')); const measuredAt = field(account, 'measuredAt'); const cooldownReason = field(account, 'cooldownReason'); const measureError = field(account, 'measureError');
      // GET /usage does not carry the fable-only flag: config.json's, as ownership is.
      const fableOnly = stored ? stored.fableOnly === true : field(account, 'fableOnly');
      const personal = (stored?.ownership ?? field(account, 'ownership')) === 'personal';
      const masked = (text: unknown): unknown => (typeof text !== 'string' ? text : personal ? partial(hideLabels(text)) : hidePersonal(text));
      const shown = typeof label !== 'string' ? null : personal ? maskLabel(label, 'partial', 0) : label;
      // Picked one by one, never spread: nothing the relay adds can ride along.
      // An optional field the relay did not give is left out; a rank over 9999 too (0 is a pin), and a
      // renewal guess that is null or not a real date in 2000-2099.
      entries.push({
        id,
        ...(shown !== null && (personal ? acceptableMaskedLabel(shown) : acceptableLabel(shown)) ? { label: shown } : {}),
        enabled: field(account, 'enabled') === true,
        ...(priority === null || (Number.isInteger(priority) && (priority as number) >= 0 && (priority as number) <= 9999) ? { priority } : {}),
        ...(typeof fableOnly === 'boolean' ? { fableOnly } : {}),
        ...(validDate(renewalGuess) ? { renewalGuess } : {}),
        ownership: personal ? 'personal' : 'company',
        plan: typeof plan === 'string' && PLAN.test(plan) && !looksLikeKey(plan) ? plan : null,
        windows: reportWindows(field(account, 'windows')),
        ...(measuredAt !== undefined ? { measuredAt: isoOrNull(measuredAt) } : {}),
        ...(tickets !== undefined ? { resetTickets: tickets } : {}),
        error: cleanText(masked(field(account, 'error')), 200),
        errorKind: typeof errorKind === 'string' && SHORT_CODE.test(errorKind) ? errorKind : null,
        ...(measureError !== undefined ? { measureError: cleanText(masked(measureError), 200) } : {}),
        cooldownUntil: isoOrNull(field(account, 'cooldownUntil')),
        ...(cooldownReason !== undefined ? { cooldownReason: cleanText(masked(cooldownReason), 200) } : {}),
        ...(Number.isInteger(inflight) && (inflight as number) >= 0 && (inflight as number) <= 100_000 ? { inflight } : {}),
        available: field(account, 'available') === true,
      });
      // Times only, never a token. The expiry comes from a live relay alone; left out otherwise, so the server keeps the last one it had.
      const expires = field(account, 'tokenExpiresAt');
      tokens.push({ provider, id, ...(expires !== undefined ? { expiresAt: isoOrNull(expires) } : {}), loggedInAt: isoOrNull(field(account, 'loggedInAt')) ?? isoOrNull(stored?.loggedInAt), refreshExpiresAt: null });
    }
    providers[provider] = { summary: { accounts: entries.length, enabled: entries.filter((e) => e.enabled).length, available: entries.filter((e) => e.available).length }, accounts: entries };
    accounts += entries.length;
  }
  const carried = store.events.slice(0, maxEvents);
  // Requests and tokens per account and model (plan 13 "모델별 사용 묶음"): counts only, oldest first.
  // Left out when there are none, so a server older than the field never sees it. A model name the
  // key check would refuse stays on the relay rather than costing the whole report.
  const usageRows = view.modelUsage.filter((row) => !keyShapedStrings({ model: row.model }).length).slice(0, maxUsage);
  const body = { schema: 2, seq, sentAt: iso(now), relay: { version, healthy: view.healthy }, usage: { source: view.live ? 'live' : 'state', providers }, tokens, events: carried, commandResults: store.results.slice(0, MAX_RESULTS_PER_REPORT), ...(usageRows.length ? { modelUsage: usageRows } : {}) };
  // Every free string was checked above; this is the server's own check, run
  // on the whole body, so a slip here shows as a refusal to send rather than a 422.
  if (keyShapedStrings({ usage: body.usage, tokens, relay: body.relay }).length) throw new Error('a status field looked like a key; the report was not sent');
  const text = JSON.stringify(body);
  // Too big: the usage rows wait first (they keep until confirmed), then the events.
  if (Buffer.byteLength(text) > MAX_BODY_BYTES && usageRows.length > 1) return buildReport(store, view, config, version, now, maxEvents, Math.floor(usageRows.length / 2));
  if (Buffer.byteLength(text) > MAX_BODY_BYTES && maxEvents > 1) return buildReport(store, view, config, version, now, Math.floor(maxEvents / 2), maxUsage);
  return { text, seq, carried, accounts, usage: usageRows };
}

// The keys a signed answer confirmed (`modelUsageAck`), handed back to the relay,
// which deletes those rows. Only keys of closed rows this report carried go: the
// server names closed rows only, and an open hour still counts (plan 13 rule 4).
// A relay that does not take them keeps the rows, and the server confirms them again.
async function settleModelUsage(config: TeamAIConfig, sent: WireUsageRow[], ack: unknown, signal?: AbortSignal): Promise<number> {
  if (!Array.isArray(ack) || !sent.length) return 0;
  const closed = new Map(sent.filter((row) => row.closed).map((row) => [`${row.provider}\n${row.accountId}\n${row.model}\n${row.hour}`, row]));
  const keys: UsageKey[] = [];
  for (const entry of ack) {
    const key = entry && typeof entry === 'object' ? entry as Record<string, unknown> : null;
    const row = key ? closed.get(`${String(key.provider)}\n${String(key.accountId)}\n${String(key.model)}\n${String(key.hour)}`) : undefined;
    if (row) keys.push({ provider: row.provider, accountId: row.accountId, model: row.model, hour: row.hour });
  }
  if (!keys.length) return 0;
  try {
    const answer = await relayPost(config, '/model-usage/ack', { rows: keys }, signal);
    return answered(answer) && answer.status === 200 && Number.isInteger(answer.json?.deleted) ? answer.json!.deleted as number : 0;
  } catch { return 0; }
}

// ---------------------------------------------------------------------------
// Commands (5.3)

const findAccount = (config: TeamAIConfig, provider: CloudProvider, cloudId: string): StoredAccount | undefined => config.accounts.find((a) => a.provider === provider && cloudIdOf(a) === cloudId);

// Make the running relay take the change now. POST /sync re-reads config.json
// and answers with what the pools hold, which is checked. A relay older than
// /sync gets /probe, its re-measure (`R`), which syncs first. No relay: the
// next start reads config.json, so the change already holds.
async function relayTakes(config: TeamAIConfig, provider: ProviderId, id: string, enabled: boolean, signal?: AbortSignal): Promise<boolean> {
  const sync = await relayCall(config, '/sync', { method: 'POST', signal });
  // Nothing listening: the relay starts from config.json. A relay that did not
  // answer may still route on the old flag, so that is not taken as done.
  if (!answered(sync)) return sync.down;
  if (sync.status === 200) {
    const pools = field(sync.json, 'accounts'); if (!Array.isArray(pools)) return false;
    const held = pools.find((a) => field(a, 'provider') === provider && field(a, 'id') === id);
    // An account the pools do not hold (no credential) serves nothing: off already, and it cannot be turned on.
    return held ? field(held, 'enabled') === enabled : !enabled;
  }
  // /probe answers once its re-measure is done, up to about 90 seconds (the TUI waits as long); it syncs first.
  if (sync.status === 404) { const probe = await relayCall(config, '/probe', { timeoutMs: 95_000, signal }); return answered(probe) ? probe.status === 200 : probe.down; }
  return false;
}

// Flip `enabled` exactly as `teamai disable/enable` does, under the config lock,
// so a login or a dashboard change made meanwhile is neither lost nor undoes it.
// The expiry is checked once the lock is held, since waiting for it takes time.
// An account already at that value needs no write: a command written just before
// the process stopped is then finished, even after it expires.
async function writeEnabled(provider: ProviderId, id: string, enabled: boolean, expiresAt: string): Promise<'written' | 'expired' | 'gone'> {
  return withConfigLock(async () => {
    const config = await loadConfig();
    const account = config.accounts.find((a) => a.provider === provider && a.id === id);
    if (!account) return 'gone';
    if (account.enabled === enabled) return 'written';
    if (!(Date.parse(expiresAt) > Date.now())) return 'expired';
    account.enabled = enabled; await saveConfig(config); return 'written';
  });
}

function recordCommand(store: CloudStore, entry: Omit<CommandRecord, 'at'>, at: number): void {
  store.commands = [...store.commands, { ...entry, at: iso(at) }].slice(-COMMANDS_KEPT);
  store.results.push({ id: entry.id, result: entry.result, reason: entry.reason });
}

function settleRunning(store: CloudStore, entry: RunningCommand, result: CommandResult['result'], reason: CommandReason | null): void {
  store.running = (store.running ?? []).filter((e) => e.id !== entry.id);
  recordCommand(store, { id: entry.id, kind: entry.kind, provider: entry.provider, ...(entry.account ? { account: entry.account } : {}), result, reason }, Date.now());
}

// One step for a disable or enable under way. The config write happens only
// before the command expires. Once written, the relay is asked again at every
// report until it takes the change: only an expired command is answered failed,
// so a relay that missed one /sync does not leave a block undone for good.
async function advance(store: CloudStore, entry: RunningCommand, signal?: AbortSignal): Promise<void> {
  const expired = (): boolean => !(Date.parse(entry.expiresAt) > Date.now());
  const enabled = entry.kind === 'account.enable';
  if (!entry.written) {
    let step: 'written' | 'expired' | 'gone' | 'busy';
    try { step = await writeEnabled(entry.provider, entry.localId, enabled, entry.expiresAt); } catch { step = 'busy'; }
    if (step === 'expired') settleRunning(store, entry, 'rejected', 'expired');
    else if (step === 'gone') settleRunning(store, entry, 'failed', 'local_error');
    else if (step === 'busy') { if (expired()) settleRunning(store, entry, 'failed', 'local_error'); }
    else entry.written = true;
    await saveCloud(store);
    if (!entry.written) return;
  }
  let taken = false;
  try { taken = await relayTakes(await loadConfig(), entry.provider, entry.localId, enabled, signal); } catch { taken = false; }
  if (taken) settleRunning(store, entry, 'done', null);
  else if (expired()) settleRunning(store, entry, 'failed', 'local_error');
  await saveCloud(store);
}

async function advanceRunning(store: CloudStore, signal?: AbortSignal): Promise<void> {
  for (const entry of [...(store.running ?? [])]) await advance(store, entry, signal);
}

interface CommandsOutcome { executed: number; unlinkId: string | null; syncIds: string[] }

async function runCommands(store: CloudStore, raw: unknown[], now: number, signal?: AbortSignal): Promise<CommandsOutcome> {
  const outcome: CommandsOutcome = { executed: 0, unlinkId: null, syncIds: [] };
  const context = { origin: store.origin, collectorId: store.collectorId!, serverKey: serverKeyFromSpki(store.serverPublicKey)!.key, serverFingerprint: store.serverFingerprint! };
  const record = (entry: Omit<CommandRecord, 'at'>): void => recordCommand(store, entry, now);
  const handle = async (item: unknown): Promise<void> => {
    const id = field(item, 'id');
    // Sent again while still under way: its result goes out once it has one.
    if (typeof id === 'string' && store.running?.some((e) => e.id === id)) return;
    // A command sent again before its result was acknowledged gets the same answer; nothing runs twice (5.3 step 5).
    const seen = typeof id === 'string' ? store.commands.find((c) => c.id === id) : undefined;
    if (seen) {
      if (!store.results.some((r) => r.id === seen.id)) store.results.push({ id: seen.id, result: seen.result, reason: seen.reason });
      // A cleanup that was carried out but whose key deletion did not finish (the process stopped) finishes now.
      if (seen.kind === 'collector.unlink' && seen.result === 'done') outcome.unlinkId = seen.id;
      return;
    }
    // Checked against the clock now, not when the report started: the answer may come late, and an earlier command may have waited on the relay.
    const checked = checkCommand(item, { ...context, now: Date.now() });
    const kind = String(field(item, 'kind') ?? '').slice(0, 40);
    // A command without a usable id cannot be answered: the report would be refused whole.
    const named = field(item, 'provider');
    if ('reason' in checked) { if (checked.id) record({ id: checked.id, kind, ...(CLOUD_PROVIDERS.includes(named as CloudProvider) ? { provider: named as CloudProvider } : {}), result: 'rejected', reason: checked.reason }); return; }
    const command = checked.command;
    if (command.kind === 'collector.unlink') {
      if (checked.expired) { record({ id: command.id, kind: command.kind, result: 'rejected', reason: 'expired' }); return; }
      record({ id: command.id, kind: command.kind, result: 'done', reason: null }); outcome.unlinkId = command.id; return;
    }
    // "기기 반영": logins/access is asked right after the commands, whatever its five minutes say. The
    // result is recorded once that ask has its answer (reportCloud); several in one answer make one ask.
    if (command.kind === 'logins.sync') {
      if (checked.expired) { record({ id: command.id, kind: command.kind, result: 'rejected', reason: 'expired' }); return; }
      if (!outcome.syncIds.includes(command.id)) outcome.syncIds.push(command.id);
      return;
    }
    const config = await loadConfig();
    const account = findAccount(config, command.provider, command.accountId);
    const label = account ? maskLabel(account.label, 'partial', 0) : undefined;
    const base = { id: command.id, kind: command.kind, provider: command.provider, ...(label ? { account: label } : {}) };
    if (!account && command.kind !== 'login.drop') { record({ ...base, result: 'rejected', reason: 'unknown_account' }); return; }
    if (checked.expired) { record({ ...base, result: 'rejected', reason: 'expired' }); return; }
    const seqKey = `${command.provider}:${command.accountId}`;
    if (command.cmdSeq <= (store.cmdSeqs[seqKey] ?? 0)) { record({ ...base, result: 'rejected', reason: 'stale' }); return; }
    // A drop for an account config.json no longer names (never held, or an earlier try took it off) is
    // done once no running relay still routes to it; until then it is tried again at the next send. Its
    // number is kept like any other, so an older command for the account cannot run after it.
    if (!account) {
      if (await relayRoutes(config, command.provider, command.accountId, signal)) return;
      // A drop ends any older command for the account still under way, as a newer command does.
      for (const older of (store.running ?? []).filter((e) => e.provider === command.provider && e.accountId === command.accountId)) settleRunning(store, older, 'rejected', 'stale');
      store.cmdSeqs[seqKey] = command.cmdSeq; await saveCloud(store);
      record({ ...base, result: 'done', reason: null });
      outcome.executed++;
      return;
    }
    // login.drop (4.18.6): forget a server-managed account's token here and now. The relay alone writes
    // credentials.json, so it does the forgetting; with no relay running, or one that does not confirm,
    // the account is taken off config.json, and its token goes at the relay's next start. Dropping is
    // done before the number is saved: a stop in between replays this command, and dropping twice is
    // the same as once (nothing a newer command did can be undone by it).
    if (command.kind === 'login.drop') {
      let done = false;
      try { done = account.managed ? await dropManaged(config, account, signal) : true; } catch { done = false; }
      // Not done (config.json could not be written): nothing is recorded, so the command's next send
      // tries again rather than meeting a stored failure; it ends as expired if it never succeeds.
      if (!done) return;
      // A drop ends any older command for the account still under way, as a newer command does.
      for (const older of (store.running ?? []).filter((e) => e.provider === command.provider && e.accountId === command.accountId)) settleRunning(store, older, 'rejected', 'stale');
      store.cmdSeqs[seqKey] = command.cmdSeq; await saveCloud(store);
      record({ ...base, result: 'done', reason: null });
      outcome.executed++;
      return;
    }
    // The number is on disk before anything is done or answered, so a late older command cannot undo this one (5.3 step 6).
    // The command is saved with it as under way, so a stop in between goes on at the next report instead of losing it.
    store.cmdSeqs[seqKey] = command.cmdSeq;
    // A newer command for the account ends an older one still under way for it.
    for (const older of (store.running ?? []).filter((e) => e.provider === command.provider && e.accountId === command.accountId)) settleRunning(store, older, 'rejected', 'stale');
    const entry: RunningCommand = { id: command.id, kind: command.kind as RunningCommand['kind'], provider: command.provider, accountId: command.accountId, localId: account.id, ...(label ? { account: label } : {}), expiresAt: command.expiresAt };
    store.running = [...(store.running ?? []), entry];
    await saveCloud(store);
    await advance(store, entry, signal);
    outcome.executed++;
  };
  // Each result is on disk before the next command runs: one applied and then lost would be answered stale when it comes again.
  for (const item of raw) { await handle(item); await saveCloud(store); }
  return outcome;
}

// ---------------------------------------------------------------------------
// One report

export interface ReportSummary { outcome: ReportOutcome; status?: number; retryAfterMs?: number; goneSince?: string; accounts: number; events: number; results: number; executed: number; live: boolean; digest: string }

// What changes the report in a way worth sending at once (the loop's "right
// after a state change"): which accounts there are, on or off, usable, in
// error, and new events. Usage figures move all the time and wait for the minute.
function digestOf(view: RelayView): string {
  const rows = Object.entries(view.report.providers ?? {}).flatMap(([provider, group]) => ((field(group, 'accounts') as unknown[]) ?? []).map((a) => [provider, field(a, 'id'), field(a, 'enabled'), field(a, 'available'), field(a, 'errorKind'), field(a, 'ownership')].join('|')));
  return `${rows.join(';')}#${view.signals?.next ?? '-'}`;
}

export async function relayDigest(signal?: AbortSignal): Promise<string> {
  const config = await loadConfig(); const store = await loadCloud();
  return digestOf(await readRelay(config, store?.eventCursor ?? 0, signal));
}

async function sendReport(store: CloudStore, built: BuiltReport, now: number, signal?: AbortSignal): Promise<Awaited<ReturnType<typeof post>> | null> {
  const timestamp = Math.floor(now / 1000);
  const signature = signWithDeviceKey(store.privateKey, requestSigningText(store.origin, store.collectorId!, timestamp, sha256Hex(built.text)));
  try {
    return await post(`${store.origin}/api/v1/collectors/${store.collectorId}/reports`, { 'content-type': 'application/json', 'teamai-collector': store.collectorId!, 'teamai-timestamp': String(timestamp), 'teamai-signature': `ed25519=${signature}` }, built.text, signal);
  } catch { return null; }
}

// Honoured up to the loop's longest back-off (15 minutes): the header comes
// with an unsigned answer, and a day-long one would hold back every block.
function retryAfter(header: string | null): number | undefined {
  const seconds = Number(header); return Number.isFinite(seconds) && seconds > 0 ? Math.min(seconds * 1000, 15 * 60_000) : undefined;
}

// After a signed answer (D-014, D-344): delete the events this report carried
// up to eventsAckedTo, and give the ones at the positions in eventsRenumber
// new numbers at the end of the line. An event the report did not carry stays,
// whatever its number: the server never saw it.
function settleEvents(store: CloudStore, carried: CloudEvent[], ackedTo: number, renumber: number[], now: number): void {
  const again = new Set(renumber.map((position) => carried[position]).filter((e): e is CloudEvent => e !== undefined));
  const done = new Set(carried.filter((e) => e.seq <= ackedTo && !again.has(e)));
  store.events = store.events.filter((e) => !done.has(e) && !again.has(e));
  for (const event of again) store.events.push({ ...event, seq: nextEventSeq(store, now) });
}

// Codex records keyed by an organization id (rekey.ts) change through the running relay only: it writes
// credentials.json from memory, so a write from here could fall between its reads and its saves. Each
// ready record moves (`rekey`: key and credential ids together); each whose corrected key a
// server-managed account holds is the same login kept twice and goes the way the access answer's
// `remove` takes one off (#27, `remove-copy`), after the relay checks under the config lock that the
// server's copy is still there. The relay refuses while it renews or hands the record over, and keeps one
// marked personal. With no relay answering (none running, or one still starting), or one older than these
// actions, nothing changes and the records wait.
async function relayOrganizationMoves(config: TeamAIConfig, moves: string[], copies: string[], signal?: AbortSignal): Promise<{ moved: number; removed: number; personalKept: number; waiting: number }> {
  const count = { moved: 0, removed: 0, personalKept: 0, waiting: 0 };
  for (const credentialId of moves) {
    const answer = await relayPost(config, '/managed', { action: 'rekey', credentialId }, signal);
    if (answered(answer) && answer.status === 200 && answer.json?.moved === true) count.moved++; else count.waiting++;
  }
  for (const credentialId of copies) {
    const answer = await relayPost(config, '/managed', { action: 'remove-copy', credentialId }, signal);
    if (answered(answer) && answer.status === 200) { if (answer.json?.removed === true) count.removed++; }
    else if (answered(answer) && answer.status === 409 && answer.json?.error === 'personal') count.personalKept++;
    else count.waiting++;
  }
  return count;
}

export async function reportCloud(options: { signal?: AbortSignal } = {}): Promise<ReportSummary> {
  return withFileLock(lockPath(), async () => {
    const store = await loadCloud();
    // Nothing is reported before a signed approval (4.10): no accounts, no events.
    if (!store?.collectorId && store?.announce) throw new Error('This device is waiting for an administrator\'s approval; reporting starts once it is approved ("teamai cloud status" shows the device key fingerprint to give them).');
    if (!store?.collectorId || !store.serverPublicKey || !store.serverFingerprint) throw new Error('This device is not linked. Run the "teamai setup" line your administrator shared, or "teamai cloud link <enrollment string> --url <server>".');
    const serverKey = serverKeyFromSpki(store.serverPublicKey); if (!serverKey) throw new Error(`${paths().cloud} holds no usable server key`);
    // Commands under way (the process stopped, or the relay did not take the change yet) go on first, so this report carries their results and the state after them.
    await advanceRunning(store, options.signal);
    // Accounts keyed in the old form move to the current key before the report is built, and the
    // relay takes the move (POST /sync), so this report already names ids TeamAI Cloud can match.
    // A failure here never fails the report; the next one tries again.
    try {
      // Duplicates are merged only while no relay runs: none can then be renewing the copy that goes.
      const probe = await relayCall(await loadConfig(), '/health', { timeoutMs: 2_000, signal: options.signal });
      const moved = await rekeyLegacyAccounts({ mergeDuplicates: !answered(probe) && probe.down });
      const relayed = await relayOrganizationMoves(await loadConfig(), moved.relayMoves, moved.sameAsManaged, options.signal);
      if (moved.rekeyed || moved.merged) {
        await relayCall(await loadConfig(), '/sync', { method: 'POST', signal: options.signal });
        await forgetDroppedCredentials(moved.dropped);
      }
      const personalKept = moved.personalKept + relayed.personalKept;
      if (moved.rekeyed || moved.merged || moved.waiting || moved.duplicates || relayed.moved || relayed.removed || relayed.waiting || personalKept || store.rekey) {
        const removed = relayed.removed + (store.rekey?.removed ?? 0);
        store.rekey = { at: iso(Date.now()), moved: moved.rekeyed + relayed.moved + (store.rekey?.moved ?? 0), merged: moved.merged + (store.rekey?.merged ?? 0), waiting: moved.waiting + relayed.waiting, duplicates: moved.duplicates, ...(removed ? { removed } : {}), ...(personalKept ? { personalKept } : {}) };
      }
    } catch { /* tried again with the next report */ }
    const config = await loadConfig(); const now = Date.now();
    const view = await readRelay(config, store.eventCursor, options.signal);
    ingest(store, view, now, config);
    const built = buildReport(store, view, config, await packageVersion(), now);
    // A new number for every send, resends included (plan 13 rule 2), on disk before it goes out.
    store.reportSeq = built.seq; await saveCloud(store);
    const summary: ReportSummary = { outcome: 'sent', accounts: built.accounts, events: built.carried.length, results: Math.min(store.results.length, MAX_RESULTS_PER_REPORT), executed: 0, live: view.live, digest: digestOf(view) };
    const finish = async (outcome: ReportOutcome, status?: number): Promise<ReportSummary> => {
      store.last = { at: iso(Date.now()), outcome, ...(status !== undefined ? { status } : {}) };
      if (outcome === 'sent') store.lastSent = store.last.at;
      if (outcome !== 'gone') delete store.gone;
      await saveCloud(store); return { ...summary, outcome, ...(status !== undefined ? { status } : {}) };
    };
    const reply = await sendReport(store, built, now, options.signal);
    if (!reply) return finish('unreachable');
    // An unsigned 410: the server says the device is unlinked. Nothing is deleted on its word alone (4.7).
    if (reply.status === 410) { store.gone ??= iso(now); summary.goneSince = store.gone; return finish('gone', 410); }
    if (reply.status !== 200 && reply.status !== 422) {
      summary.retryAfterMs = retryAfter(reply.header('retry-after'));
      return finish(reply.status === 401 ? 'refused' : reply.status === 429 || reply.status === 503 ? 'busy' : 'failed', reply.status);
    }
    const signedText = responseSigningText(store.origin, store.collectorId, built.seq, sha256Hex(built.text), reply.status, sha256Hex(reply.bytes));
    const answer = parseJson(reply.bytes);
    // Nothing is deleted, set aside or carried out on an answer this key did not sign for this very request (5.2).
    if (!responseSignatureVerifies(serverKey.key, store.serverFingerprint, reply.header('teamai-response-signature'), signedText) || !answer) return finish('unverified', reply.status);
    store.lastAccepted = iso(now);
    if (reply.status === 422) {
      // The server found a key shape. Events it names are set aside here and counted in the next report; a hit elsewhere drops this report only (4.6).
      const named = new Set((Array.isArray(answer.events) ? answer.events : []).filter((seq): seq is number => Number.isSafeInteger(seq)));
      const hit = built.carried.filter((e) => named.has(e.seq));
      store.events = store.events.filter((e) => !hit.includes(e));
      quarantine(store, hit, now);
      return finish(hit.length ? 'events-set-aside' : 'state-refused', 422);
    }
    const ackedTo = Number.isSafeInteger(answer.eventsAckedTo) ? answer.eventsAckedTo as number : 0;
    const renumber = Array.isArray(answer.eventsRenumber) ? answer.eventsRenumber.filter((p): p is number => Number.isInteger(p) && p >= 0) : [];
    const acked = new Set(Array.isArray(answer.commandResultsAcked) ? answer.commandResultsAcked.filter((id): id is string => typeof id === 'string') : []);
    store.results = store.results.filter((r) => !acked.has(r.id));
    settleEvents(store, built.carried, ackedTo, renumber, now);
    await settleModelUsage(config, built.usage, answer.modelUsageAck, options.signal);
    if (answer.seqAccepted === false) { store.staleSeqs = (store.staleSeqs ?? 0) + 1; return finish('stale-seq', 200); }
    const commands = await runCommands(store, Array.isArray(answer.commands) ? answer.commands : [], now, options.signal);
    summary.executed = commands.executed;
    // The company accounts the server renews for this PC (4.18.8): asked for every 5 minutes, and
    // sooner for a token about to expire or refused upstream. A failure here never fails the report.
    // A "기기 반영" (logins.sync) asks now. It is done when a list this key signed came back and every
    // entry of it was applied; otherwise failed, and the administrator can press it again.
    if (!commands.unlinkId) {
      let polled: Awaited<ReturnType<typeof pollLogins>> = null;
      try { polled = await pollLogins(store, view, { force: commands.syncIds.length > 0, signal: options.signal }); } catch { /* asked again with the next report */ }
      for (const id of commands.syncIds) recordCommand(store, { id, kind: 'logins.sync', ...(polled?.outcome === 'received' && polled.failed === 0 ? { result: 'done', reason: null } : { result: 'failed', reason: 'local_error' }) }, Date.now());
      summary.executed += commands.syncIds.length;
      if (commands.syncIds.length) await saveCloud(store);
    }
    if (commands.unlinkId) {
      // The result goes out in one more signed report, then the key is deleted whatever comes back, and reporting stops (4.7).
      try {
        await saveCloud(store);
        const final = buildReport(store, view, config, await packageVersion(), Date.now());
        store.reportSeq = final.seq; await saveCloud(store);
        await sendReport(store, final, Date.now(), options.signal);
      } finally { await removeCloud(); }
      return { ...summary, outcome: 'unlinked', status: 200 };
    }
    return finish('sent', 200);
  }, LOCK_WAIT_MS);
}

// ---------------------------------------------------------------------------
// Status and unlink

export async function cloudStatus(): Promise<string> {
  const store = await loadCloud();
  if (!store) return 'TeamAI Cloud: not linked. Run the "teamai setup" line your administrator shared, or "teamai cloud link <enrollment string> --url <server>".';
  if (!store.collectorId && store.announce) {
    const wait = store.announce; const last = wait.last;
    return [`TeamAI Cloud: waiting for an administrator to approve this PC at ${store.origin}`,
      `  device key     ${groupedFingerprint(deviceFingerprint(store))}  (give this to the administrator; the waiting list shows the same)`,
      `  server key     ${groupedFingerprint(wait.serverKey)}  (from the setup line; only an approval this key signs is taken)`,
      `  announced      first ${wait.firstAt}${last ? `, last ${last.at}  ${last.outcome}${last.status ? ` (HTTP ${last.status})` : ''}` : ''}`,
      `  next ask       ${wait.nextAt ?? 'now'} (while "teamai supervise" or "teamai cloud run" runs; "teamai doctor" asks at once)`].join('\n');
  }
  if (!store.collectorId) return `TeamAI Cloud: enrollment with ${store.origin} not finished. Run the same "teamai cloud link" line again to retry, or "teamai cloud unlink" to drop it.\n  device key     ${groupedFingerprint(deviceFingerprint(store))}`;
  const lines = [`TeamAI Cloud: linked as ${printable(store.machineName ?? '')} (${store.collectorId})`,
    `  server         ${store.origin}`,
    `  device key     ${groupedFingerprint(deviceFingerprint(store))}  (the dashboard shows the same)`,
    `  server key     ${groupedFingerprint(store.serverFingerprint ?? '')}`,
    `  linked at      ${store.linkedAt ?? 'unknown'}`,
    `  last report    ${store.last ? `${store.last.at}  ${store.last.outcome}${store.last.status ? ` (HTTP ${store.last.status})` : ''}` : 'none yet'}`,
    `  last accepted  ${store.lastAccepted ?? 'none yet'}`,
    `  waiting        ${store.events.length} event(s), ${store.results.length} command result(s)`,
    `  set aside      ${store.quarantined} event(s)${store.quarantined ? ' (the server would refuse them; kept here, counted in the reports)' : ''}`];
  if (store.dropped) lines.push(`  dropped        ${store.dropped} event(s) over the outbox limit`);
  if (store.logins) lines.push(`  company logins ${store.logins.held ?? 0} held from the server, last asked ${store.logins.at}  ${store.logins.outcome}${store.logins.status && store.logins.status !== 200 ? ` (HTTP ${store.logins.status})` : ''}`);
  // The last offer this PC held an account for (choa 2026-12-03): how many went over by itself.
  if (store.rekey && (store.rekey.moved || store.rekey.merged || store.rekey.waiting || store.rekey.duplicates || store.rekey.removed)) { const r = store.rekey; lines.push(`  old-form keys  ${r.moved} moved to the current key${r.merged ? `, ${r.merged} duplicate(s) merged` : ''}${r.removed ? `, ${r.removed} removed as a copy of a server-managed account` : ''}${r.duplicates ? `, ${r.duplicates} stored twice (left while the relay runs)` : ''}, ${r.waiting} waiting for identity (checked ${r.at})`); }
  if (store.rekey?.personalKept) lines.push(`  old-form keys  ${store.rekey.personalKept} kept because marked personal here: the same login as a server-managed account (remove it with teamai accounts if it is not needed)`);
  if (store.logins?.handOver) { const h = store.logins.handOver; lines.push(`  handed over    ${h.handed} of ${h.offered} offered at ${h.at}${h.notHanded ? `, last not handed: ${h.last ?? 'local'}` : ''}`); }
  if (store.logins?.removed) { const r = store.logins.removed; lines.push(`  removed by TeamAI Cloud: ${r.total}${r.at ? ` (last ${r.at})` : ''}${r.personalKept ? `, kept as personal: ${r.personalKept}` : ''}`); }
  if (store.logins?.duplicates) { const d = store.logins.duplicates; lines.push(`  duplicate company logins removed: ${d.total}${d.at ? ` (last ${d.at})` : ''}${d.personalKept ? `, kept as personal: ${d.personalKept}` : ''}`); }
  if (store.identity?.last) lines.push(`  identity       announced ${store.identity.last.at}  ${store.identity.last.outcome}${store.identity.last.status ? ` (HTTP ${store.identity.last.status})` : ''}`);
  if (store.staleSeqs) lines.push(`  warning        the server took ${store.staleSeqs} report(s) as old. If this keeps happening, the device key may be in use elsewhere.`);
  if (store.gone) lines.push(`  the server says this device is unlinked (since ${store.gone}). Run "teamai cloud unlink" to delete its key here.`);
  for (const e of store.running ?? []) lines.push(`  under way      ${printable(e.kind)} ${e.provider}${e.account ? ` ${e.account}` : ''} until ${e.expiresAt}${e.written ? ', waiting for the relay to take it' : ''}`);
  const recent = store.commands.slice(-10).reverse();
  lines.push(recent.length ? '  commands (latest first):' : '  commands       none received');
  for (const c of recent) lines.push(`    ${c.at}  ${printable(c.kind)}${c.provider ? ` ${c.provider}` : ''}${c.account ? ` ${c.account}` : ''} → ${c.result}${c.reason ? ` (${c.reason})` : ''}`);
  return lines.join('\n');
}

// Files beside teamai-cloud.json: an enrollment setup set aside, and a new key waiting for approval.
const besideCloud = (suffix: string): string => `${paths().cloud.replace(/\.json$/i, '')}.${suffix}.json`;

// setupCloud's recovery once the announce and a report both answered 410. Those answers are unsigned (4.7), so
// nothing is deleted on them: the enrollment file is moved aside whole (device key, queued events and results, its
// 0600 mode) beside itself, and it comes back unless the new key is approved in that run (restoreReleased), or, when
// that run is killed, as soon as setup or the report loop runs again (recoverHealing, from the journal written
// before anything moves). Under the lock, and only while the file still holds the very enrollment that was asked
// about with the report's 410 recorded: an enrollment another run made meanwhile, or one a later report found taken
// again, is left alone. A key an earlier run left waiting for this server (read and checked before anything moves)
// comes back in its place, so an approval of it is not lost. Returns where the enrollment went and the waiting key
// that took its place, or null when nothing moved.
export async function setAsideReleased(asked: CloudStore): Promise<{ aside: string; waitingKey?: string } | null> {
  try {
    return await withFileLock(lockPath(), async () => {
      const store = await loadCloud();
      const same = store?.collectorId !== undefined && store.collectorId === asked.collectorId && store.publicKey === asked.publicKey && store.origin === asked.origin && store.serverFingerprint === asked.serverFingerprint;
      if (!same || !store?.gone || await readHealing()) return null;
      let waiting: CloudStore | null = null;
      try { waiting = JSON.parse(await readFile(besideCloud('waiting'), 'utf8')) as CloudStore; } catch { /* none, or unreadable: a new key instead */ }
      // Checked as loadCloud reads a store (and more), so the file put in place is one setup can read.
      const reuse = waiting !== null && waiting.version === 1 && typeof waiting.publicKey === 'string' && typeof waiting.privateKey === 'string' && !waiting.collectorId && waiting.origin === asked.origin && waiting.announce?.serverKey === asked.serverFingerprint;
      const aside = besideCloud(`released-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      const journal: Healing = { pid: process.pid, startedAt: new Date().toISOString(), aside };
      await atomicWrite(besideCloud('healing'), reuse ? { ...journal, key: waiting!.publicKey } : journal);
      try { await rename(paths().cloud, aside); } catch (error) { await rm(besideCloud('healing'), { force: true }); throw error; }
      if (reuse) {
        try { await rename(besideCloud('waiting'), paths().cloud); return { aside, waitingKey: waiting!.publicKey }; } catch { await atomicWrite(besideCloud('healing'), journal); }
      }
      return { aside };
    }, LOCK_WAIT_MS);
  } catch { return null; }
}

// The set-aside as a transaction on disk (teamai-cloud.healing.json): which setup moved the enrollment where, and
// the key it announces in its place. Approval or a put-back removes it; a run killed in between leaves it.
interface Healing { pid: number; startedAt: string; aside: string; key?: string }
async function readHealing(): Promise<Healing | null> {
  try {
    const value = JSON.parse(await readFile(besideCloud('healing'), 'utf8')) as Partial<Healing>;
    // The file it names must be a set-aside beside teamai-cloud.json, as setAsideReleased names it: nothing else is ever moved into place.
    const aside = typeof value.aside === 'string' && dirname(value.aside) === dirname(paths().cloud) && /^teamai-cloud\.released-[0-9TZ-]+\.json$/.test(basename(value.aside)) ? value.aside : null;
    return typeof value.pid === 'number' && Number.isSafeInteger(value.pid) && typeof value.startedAt === 'string' && aside ? { pid: value.pid, startedAt: value.startedAt, aside, ...(typeof value.key === 'string' ? { key: value.key } : {}) } : null;
  } catch { return null; }
}
// The healed run's key, written under the lock it saves the store with and before it, so a later recovery knows that key as the run's own.
async function noteHealingKey(key: string): Promise<void> {
  const journal = await readHealing();
  if (journal?.pid !== process.pid) throw new Error('the set-aside this run made has ended');
  await atomicWrite(besideCloud('healing'), { ...journal, key });
}
// The new key was approved with a signature: the replacement stands, and the old enrollment stays beside it as a record.
async function endHealing(): Promise<void> {
  try { await withFileLock(lockPath(), () => rm(besideCloud('healing'), { force: true }), LOCK_WAIT_MS); } catch { /* recoverHealing finds it linked and only removes it */ }
}

// Under the lock, from the journal alone, so it can pick up wherever a run stopped: the enrollment comes back from
// the journal's file while the state is still the set-aside's own. That is nothing in place (killed before the new
// key was saved, or half way through an earlier put-back: an unlink or a cleanup ends the journal, so it never
// reads as this), or the key the journal names, not linked (moved beside as the waiting key). Linked (approved, or
// already put back), another key, or the file gone: the journal only goes. A failed move keeps the journal, so the
// next pass goes on from there. `owner`: only that process's journal (the run's own put-back).
async function putBack(owner?: number): Promise<boolean> {
  const journal = await readHealing();
  if (!journal || (owner !== undefined && journal.pid !== owner)) return false;
  // A file in place that does not read as an enrollment, while the set-aside is open, is moved beside (never
  // deleted) so the enrollment can come back.
  let current: CloudStore | null = null; let unreadable = false;
  try { current = await loadCloud(); } catch { unreadable = true; }
  const own = unreadable || current === null || (!current.collectorId && journal.key !== undefined && current.publicKey === journal.key);
  let restored = false;
  if (own && await access(journal.aside).then(() => true, () => false)) {
    if (unreadable) await rename(paths().cloud, besideCloud(`unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`));
    else if (current) await rename(paths().cloud, besideCloud('waiting'));
    await rename(journal.aside, paths().cloud);
    restored = true;
    try { const back = await loadCloud(); if (back) await saveCloud({ ...back, restoredAt: new Date().toISOString() }); } catch { /* back in place; only the loop's fresh start is missed */ }
  }
  await rm(besideCloud('healing'), { force: true });
  return restored;
}
// The put-back for this run's own set-aside (setupCloud, when its new key was not approved): done, not this run's to
// do any more (no journal of its own, or a state that is not the set-aside's), or failed (the journal stays).
export type PutBack = 'restored' | 'left' | 'failed';
export async function restoreReleased(): Promise<PutBack> {
  try { return await withFileLock(lockPath(), () => putBack(process.pid), LOCK_WAIT_MS) ? 'restored' : 'left'; } catch { return 'failed'; }
}

// Finishes the put-back for a setup that set the enrollment aside and was killed (or the PC restarted) before its
// new key was approved. Runs when setup starts and on every turn of the report loop; without a journal it is one
// file check. A journal of a setup that still runs is left alone. True when the old enrollment came back.
export async function recoverHealing(): Promise<boolean> {
  if (!await access(besideCloud('healing')).then(() => true, () => false)) return false;
  try {
    return await withFileLock(lockPath(), async () => {
      const journal = await readHealing();
      if (!journal) return false;
      const running = journal.pid === process.pid || (processAlive(journal.pid) && (startedBy(journal.pid, journal.startedAt) ?? /\ssetup(?:\s|$)/.test(processCommandLine(journal.pid) ?? '')));
      return running ? false : putBack();
    }, LOCK_WAIT_MS);
  } catch { return false; }
}

// Deletes the enrollment and the device key here. In phase 1 the server has
// no device-side unlink: the device stays on the dashboard until an
// administrator or operator unlinks it there (4.7).
export async function unlinkCloud(): Promise<string> {
  return withFileLock(lockPath(), async () => {
    const store = await loadCloud();
    // A set-aside left by a killed setup ends here too, with or without an enrollment in place: what the person
    // unlinks is not brought back by a later recovery (the enrollment set aside stays in its file).
    const healing = await readHealing();
    if (!store) {
      await rm(besideCloud('healing'), { force: true }); await rm(besideCloud('waiting'), { force: true });
      return healing ? `TeamAI Cloud: not linked; nothing to delete. The enrollment a stopped teamai setup had set aside stays in ${basename(healing.aside)} and is not put back.` : 'TeamAI Cloud: not linked; nothing to delete.';
    }
    await removeCloud();
    if (!store.collectorId && store.announce) return 'Dropped this PC\'s announcement and its key. The waiting row on the server is not used again; run the "teamai setup" line to announce with a new key.';
    if (!store.collectorId) return 'Dropped the unfinished enrollment and its key.';
    return `Deleted the enrollment and the device key of ${printable(store.machineName ?? store.collectorId)}. Reporting has stopped. The dashboard keeps the device until it is unlinked there${store.gone ? ' (the server already reported it unlinked)' : ''}.`;
  }, LOCK_WAIT_MS);
}

// ---------------------------------------------------------------------------
// The loop: `teamai cloud run`, and `teamai supervise` when linked

const TICK_MS = 10_000;
const PERIOD_MS = 60_000;
const SOON_MS = 2_000;
const MAX_BACKOFF_MS = 15 * 60_000;
const GONE_MS = 24 * 60 * 60_000;
// One unsigned 410 proves nothing; only an hour of them slows reporting to once a day (4.7).
const GONE_AFTER_MS = 60 * 60_000;

// When the next report goes, after one that ended this way. A command just
// carried out, or events just set aside, go out in seconds; a refusal or an
// answer that does not verify doubles the wait (from a minute to 15); the
// daily pace is only for an hour of 410s.
export function nextReportIn(summary: ReportSummary | null, failures: number, sentAt: number): { delayMs: number; failures: number } {
  const outcome = summary?.outcome ?? 'failed';
  const ok = outcome === 'sent' || outcome === 'stale-seq' || outcome === 'events-set-aside' || outcome === 'state-refused';
  if (ok) return { delayMs: summary!.executed > 0 || outcome === 'events-set-aside' ? SOON_MS : PERIOD_MS, failures: 0 };
  const count = failures + 1;
  if (outcome === 'gone' && summary?.goneSince !== undefined && sentAt - Date.parse(summary.goneSince) >= GONE_AFTER_MS) return { delayMs: GONE_MS, failures: count };
  return { delayMs: Math.max(Math.min(PERIOD_MS * 2 ** (count - 1), MAX_BACKOFF_MS), summary?.retryAfterMs ?? 0), failures: count };
}

// What starts the reporting when nothing does: `teamai cloud run` leaves a relay
// that already runs alone (supervise would take it over and cut its sessions).
export const REPORT_LOOP_FIX = 'teamai cloud run (늘 켜 두려면 README 의 로그인 항목처럼 teamai supervise)';

// Each `teamai cloud run` names itself in cloud-run/<pid>.json while it
// reports, as supervise does in supervisor.json, so setup and doctor can tell a
// PC whose reports go on from one that reported once; one record per process,
// so a second run ending does not hide the first. A live pid is not enough:
// after a crash the OS can hand it to another program, so a record counts only
// for a process that started before it was written (or, when that cannot be
// read, one whose command line is `cloud run`). Stale records are left; only
// their own process removes them, and they count for nothing.
export async function recordedCloudRunPid(): Promise<number | null> {
  let names: string[];
  try { names = await readdir(paths().cloudRuns); } catch { return null; }
  for (const name of names.filter((n) => /^[1-9][0-9]{0,9}\.json$/.test(n)).sort()) {
    try {
      const value = JSON.parse(await readFile(join(paths().cloudRuns, name), 'utf8')) as { pid?: unknown; startedAt?: unknown };
      const pid = Number(name.slice(0, -5));
      if (value.pid !== pid || !processAlive(pid)) continue;
      if (pid === process.pid || (startedBy(pid, value.startedAt) ?? /\scloud\s+run(?:\s|$)/.test(processCommandLine(pid) ?? ''))) return pid;
    } catch { /* being written, or not a record */ }
  }
  return null;
}
export async function markCloudRun(): Promise<() => Promise<void>> {
  const file = join(paths().cloudRuns, `${process.pid}.json`);
  await atomicWrite(file, { pid: process.pid, startedAt: new Date().toISOString() });
  return async () => { await rm(file, { force: true }); };
}

// Every minute, and once more right after a state change. A failed or
// unverified answer stretches the interval (5.2), up to 15 minutes; the
// server's Retry-After is honoured; an unlinked device reports once a day.
export async function runCloudLoop(options: { signal?: AbortSignal; idleWhenUnlinked?: boolean; log?: (line: string) => void; readHost?: HostReader } = {}): Promise<void> {
  const log = options.log ?? ((line: string) => console.error(`[TeamAI] cloud: ${line}`));
  const stopped = (): boolean => options.signal?.aborted ?? false;
  const pause = async (ms: number): Promise<void> => { try { await sleep(ms, undefined, { signal: options.signal }); } catch { /* aborted */ } };
  let nextAt = 0; let failures = 0; let lastDigest: string | null = null; let lastSent = 0; let lastOutcome: string | null = null; let lastIdentity: string | null = null;
  // The identification values are looked at once a day (announceIdentity keeps the day); the loop checks that every 10 minutes, the first a minute in.
  let identityAt = Date.now() + PERIOD_MS;
  while (!stopped()) {
    // A setup killed while it waited for its new key (or a reboot then) left the old enrollment set aside: put it back.
    if (await recoverHealing()) log('a setup that stopped half way had set this device\'s enrollment aside; it is back and reporting goes on');
    let store: CloudStore | null = null;
    try { store = await loadCloud(); } catch (error) { log((error as Error).message); }
    // Waiting for approval (teamai setup): ask when the stored time comes; nothing is reported until then.
    if (store && !store.collectorId && store.announce) {
      const due = Date.parse(store.announce.nextAt ?? '');
      if (due > Date.now()) { await pause(Math.max(250, Math.min(TICK_MS, due - Date.now()))); continue; }
      let polled: AnnouncePoll | null = null;
      try { polled = await pollAnnounce({ signal: options.signal, readHost: options.readHost, onlyWhenDue: true }); } catch (error) { if (!stopped()) log(`announce not sent: ${(error as Error).message}`); await pause(PERIOD_MS); continue; }
      const outcome = polled?.linked ? 'approved' : polled?.record.outcome;
      if (outcome && outcome !== lastOutcome) log(`announce ${outcome}${polled?.record.status ? ` (HTTP ${polled.record.status})` : ''}`);
      lastOutcome = outcome ?? lastOutcome;
      if (polled?.linked) { log(`approved as ${polled.linked.machineName}; reporting starts`); nextAt = 0; failures = 0; }
      continue;
    }
    if (!store?.collectorId) {
      // Looked at again under the lock, with the set-aside journal: a setup that set the enrollment aside, or a
      // put-back half way, reads as nothing linked for a moment between two files. Only nothing linked, nothing
      // waiting and no set-aside under the same lock is unlinked; anything else is looked at again in a tick.
      const unlinked = await withFileLock(lockPath(), async () => { const now = await loadCloud(); return !now?.collectorId && !now?.announce && !await readHealing(); }, LOCK_WAIT_MS).catch(() => false);
      if (!unlinked) { await pause(TICK_MS); continue; }
      if (!options.idleWhenUnlinked) { log('this device is not linked; stopping'); return; }
      await pause(PERIOD_MS); continue;
    }
    // Another enrollment than the one this loop reported for (a setup's new key approved, or an enrollment put back):
    // its own schedule from now, not the old one's day-long wait after 410s or its failure count.
    const identity = `${store.collectorId}\n${store.publicKey}\n${store.restoredAt ?? ''}`;
    if (identity !== lastIdentity) {
      if (lastIdentity !== null) { log('the enrollment changed; reporting for it now'); nextAt = 0; failures = 0; lastDigest = null; }
      lastIdentity = identity;
    }
    const now = Date.now();
    let due = now >= nextAt;
    if (!due && failures === 0 && now - lastSent >= TICK_MS) { try { due = (await relayDigest(options.signal)) !== lastDigest; } catch { /* the relay read failed: wait for the minute */ } }
    if (due) {
      let summary: ReportSummary | null = null;
      try { summary = await reportCloud({ signal: options.signal }); } catch (error) { log(`report not sent: ${(error as Error).message}`); }
      lastSent = Date.now();
      const outcome = summary?.outcome ?? 'failed';
      if (summary) lastDigest = summary.digest;
      if (outcome !== lastOutcome) log(`report ${outcome}${summary?.status ? ` (HTTP ${summary.status})` : ''}`);
      lastOutcome = outcome;
      if (outcome === 'unlinked') { log('the server unlinked this device; its key was deleted'); if (!options.idleWhenUnlinked) return; nextAt = 0; continue; }
      const next = nextReportIn(summary, failures, lastSent);
      failures = next.failures; nextAt = lastSent + next.delayMs;
    }
    if (Date.now() >= identityAt && !stopped()) {
      identityAt = Date.now() + 10 * PERIOD_MS;
      try {
        const sent = await announceIdentity({ signal: options.signal, readHost: options.readHost });
        if (sent && typeof sent === 'object' && sent.outcome !== 'approved') log(`identity announce ${sent.outcome}${sent.status ? ` (HTTP ${sent.status})` : ''}`);
      } catch { /* tried again in 10 minutes; reporting does not depend on it */ }
    }
    await pause(Math.max(250, Math.min(TICK_MS, nextAt - Date.now())));
  }
}

// What managed-logins.ts shares with the report (4.18): the signed POST, the store and its lock, the
// relay's control port. Not part of the command line's surface.
export const cloudInternals = { post, parseJson, lockPath, LOCK_WAIT_MS, saveCloud, relayCall, relayPost, answered, readRelay };
export type { RelayView };
