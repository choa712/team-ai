// `teamai cloud`: enroll this TeamAI install with a TeamAI Cloud server and
// report its accounts (plan section 13, T1/T3/T4/T7; bs-teamai-cloud
// docs/security-design.md 4.2-4.7 and 5.1-5.4). The collector reads the relay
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
import { readFile, rm } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { buildUsageReport, type UsageReport } from './usage.js';
import { atomicWrite, loadConfig, loadState, paths, saveConfig, withConfigLock } from './storage.js';
import { withFileLock } from './process-identity.js';
import { maskLabel } from './redact.js';
import { canonicalWindowName, windowNameFor } from './signals.js';
import {
  acceptableLabel, checkCommand, CLOUD_PROVIDERS, cloudAccountId, cloudOrigin, COLLECTOR_ID, enrollKey, enrollRequestText, enrollResponseText, eventProblem, fingerprintOf,
  groupedFingerprint, hmac, keyShapedStrings, looksLikeKey, newDeviceKey, parseRegistration, PLAN, requestSigningText, responseSignatureVerifies, responseSigningText,
  sameBytes, serverKeyFromSpki, sha256Hex, SHORT_CODE, signWithDeviceKey, TEXT, canonicalB64url, validDateTime,
  type CloudEvent, type CloudEventKind, type CloudProvider, type CommandReason,
} from './cloud-protocol.js';
import type { ProviderId, Signal, StoredAccount, TeamAIConfig } from './types.js';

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
  lastAccepted?: string;
  staleSeqs?: number;
  // When the server first answered that this device is unlinked (an unsigned 410).
  gone?: string;
  dropped?: number;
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
async function removeCloud(): Promise<void> { await rm(paths().cloud, { force: true }); }

function newStore(origin: string, registration: string): CloudStore {
  const key = newDeviceKey();
  return { version: 1, origin, publicKey: key.publicKey, privateKey: key.privateKey, pending: registration, reportSeq: 0, eventSeq: 0, eventCursor: 0, events: [], results: [], quarantine: [], quarantined: 0, cmdSeqs: {}, commands: [] };
}

// The collector's version for enrollment and reports: this package's.
async function packageVersion(): Promise<string> {
  for (const relative of ['../package.json', '../../package.json']) {
    try { const value = JSON.parse(await readFile(new URL(relative, import.meta.url), 'utf8')) as { name?: string; version?: string }; if (value.name === 'teamai-cli' && typeof value.version === 'string' && /^[0-9A-Za-z.+-]{1,32}$/.test(value.version)) return value.version; } catch { /* try the next */ }
  }
  return '0.0.0';
}

// The device name comes from the server and is only ever printed (4.1).
const printable = (text: string): string => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '?');
const deviceFingerprint = (store: CloudStore): string => fingerprintOf(Buffer.from(store.publicKey, 'base64url'));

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
    // The same string again reuses the key it was first sent with, so a lost answer can be fetched again.
    const store = existing?.pending === registration && existing.origin === origin ? existing : newStore(origin, registration);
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
    if (!proven) { await removeCloud(); throw new Error('The enrollment answer did not verify against the enrollment string, so the server key was not trusted and the enrollment data was deleted. Ask for a new code.'); }
    const linked: CloudStore = { ...store, collectorId: collectorId!, machineName: machineName!, serverPublicKey: String(answer!.serverPublicKey), serverFingerprint: serverKey!.fingerprint, linkedAt: iso(Date.now()) };
    delete linked.pending;
    await saveCloud(linked);
    return { machineName: printable(machineName!), collectorId: collectorId!, fingerprint: groupedFingerprint(deviceFingerprint(linked)), origin };
  }, LOCK_WAIT_MS);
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

async function readRelay(config: TeamAIConfig, cursor: number, signal?: AbortSignal): Promise<RelayView> {
  const health = await relayCall(config, '/health', { timeoutMs: 2_000, signal });
  const running = answered(health) && (health.status === 200 || health.status === 503) && health.json?.status !== undefined;
  const healthy = running && answered(health) && health.status === 200;
  let report: UsageReport | null = null; let signals: RelayView['signals'] = null;
  if (running) {
    const usage = await relayCall(config, '/usage?redact=partial', { signal });
    if (answered(usage) && usage.status === 200 && usage.json?.providers && typeof usage.json.providers === 'object') report = usage.json as unknown as UsageReport;
    const events = await relayCall(config, `/events?after=${cursor}`, { signal });
    if (answered(events) && events.status === 200 && Number.isSafeInteger(events.json?.next) && Array.isArray(events.json?.events)) signals = { next: events.json!.next as number, events: events.json!.events as Signal[] };
  }
  // An older relay (404) or none at all: the same report from the files, as `teamai usage` does.
  const live = report !== null;
  report ??= buildUsageReport(config, await loadState(), { source: 'state', level: 'partial' });
  return { running, healthy, report, live, signals };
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
function ingest(store: CloudStore, view: RelayView, now: number): void {
  if (!view.signals) return;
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
    const event: CloudEvent = { seq: nextEventSeq(store, now), at, kind: signal.kind, provider: signal.provider as CloudProvider, accountId: cloudAccountId(signal.provider as CloudProvider, signal.account), ...(detail ? { detail } : {}) };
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

interface BuiltReport { text: string; seq: number; carried: CloudEvent[]; accounts: number }

function buildReport(store: CloudStore, view: RelayView, config: TeamAIConfig, version: string, now: number, maxEvents = MAX_EVENTS_PER_REPORT): BuiltReport {
  // A number saved while the clock ran ahead would keep every report "too far
  // ahead" (400) until real time caught up; one more than a minute ahead of now
  // is taken as now. The server ignores a number it has seen (rule 2), so this
  // can cost a stale answer, never a wrong state.
  const seq = Math.max(Math.min(store.reportSeq, now + 60_000) + 1, now);
  const local = new Map(config.accounts.map((account) => [`${account.provider}\n${account.id}`, account]));
  const providers: Record<string, unknown> = {}; const tokens: Fields[] = []; let accounts = 0;
  for (const provider of CLOUD_PROVIDERS) {
    const group = field(view.report.providers, provider);
    // A provider the report does not have is left out, so the server keeps what it knows of it.
    if (!group || !Array.isArray(field(group, 'accounts'))) continue;
    const entries: Fields[] = [];
    for (const account of (field(group, 'accounts') as unknown[]).slice(0, MAX_ACCOUNTS_PER_PROVIDER)) {
      const key = field(account, 'id'); if (typeof key !== 'string') continue;
      const stored: StoredAccount | undefined = local.get(`${provider}\n${key}`);
      const id = cloudAccountId(provider, key);
      const label = field(account, 'label'); const plan = field(account, 'plan'); const errorKind = field(account, 'errorKind'); const inflight = field(account, 'inflight');
      // Picked one by one, never spread: nothing the relay adds can ride along.
      entries.push({
        id,
        ...(typeof label === 'string' && acceptableLabel(label) ? { label } : {}),
        enabled: field(account, 'enabled') === true,
        ownership: (stored?.ownership ?? field(account, 'ownership')) === 'personal' ? 'personal' : 'company',
        plan: typeof plan === 'string' && PLAN.test(plan) && !looksLikeKey(plan) ? plan : null,
        windows: reportWindows(field(account, 'windows')),
        error: cleanText(field(account, 'error'), 200),
        errorKind: typeof errorKind === 'string' && SHORT_CODE.test(errorKind) ? errorKind : null,
        cooldownUntil: isoOrNull(field(account, 'cooldownUntil')),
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
  const body = { schema: 2, seq, sentAt: iso(now), relay: { version, healthy: view.healthy }, usage: { source: view.live ? 'live' : 'state', providers }, tokens, events: carried, commandResults: store.results.slice(0, MAX_RESULTS_PER_REPORT) };
  // Every free string was checked above; this is the server's own check, run
  // on the whole body, so a slip here shows as a refusal to send rather than a 422.
  if (keyShapedStrings({ usage: body.usage, tokens, relay: body.relay }).length) throw new Error('a status field looked like a key; the report was not sent');
  const text = JSON.stringify(body);
  if (Buffer.byteLength(text) > MAX_BODY_BYTES && maxEvents > 1) return buildReport(store, view, config, version, now, Math.floor(maxEvents / 2));
  return { text, seq, carried, accounts };
}

// ---------------------------------------------------------------------------
// Commands (5.3)

const findAccount = (config: TeamAIConfig, provider: CloudProvider, cloudId: string): StoredAccount | undefined => config.accounts.find((a) => a.provider === provider && cloudAccountId(provider, a.id) === cloudId);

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

interface CommandsOutcome { executed: number; unlinkId: string | null }

async function runCommands(store: CloudStore, raw: unknown[], now: number, signal?: AbortSignal): Promise<CommandsOutcome> {
  const outcome: CommandsOutcome = { executed: 0, unlinkId: null };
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
    const config = await loadConfig();
    const account = findAccount(config, command.provider, command.accountId);
    const label = account ? maskLabel(account.label, 'partial', 0) : undefined;
    const base = { id: command.id, kind: command.kind, provider: command.provider, ...(label ? { account: label } : {}) };
    if (!account) { record({ ...base, result: 'rejected', reason: 'unknown_account' }); return; }
    if (checked.expired) { record({ ...base, result: 'rejected', reason: 'expired' }); return; }
    const seqKey = `${command.provider}:${command.accountId}`;
    if (command.cmdSeq <= (store.cmdSeqs[seqKey] ?? 0)) { record({ ...base, result: 'rejected', reason: 'stale' }); return; }
    // The number is on disk before anything is done or answered, so a late older command cannot undo this one (5.3 step 6).
    // The command is saved with it as under way, so a stop in between goes on at the next report instead of losing it.
    store.cmdSeqs[seqKey] = command.cmdSeq;
    // A newer command for the account ends an older one still under way for it.
    for (const older of (store.running ?? []).filter((e) => e.provider === command.provider && e.accountId === command.accountId)) settleRunning(store, older, 'rejected', 'stale');
    const entry: RunningCommand = { id: command.id, kind: command.kind, provider: command.provider, accountId: command.accountId, localId: account.id, ...(label ? { account: label } : {}), expiresAt: command.expiresAt };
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

export async function reportCloud(options: { signal?: AbortSignal } = {}): Promise<ReportSummary> {
  return withFileLock(lockPath(), async () => {
    const store = await loadCloud();
    if (!store?.collectorId || !store.serverPublicKey || !store.serverFingerprint) throw new Error('This device is not linked. Run "teamai cloud link <enrollment string> --url <server>" first.');
    const serverKey = serverKeyFromSpki(store.serverPublicKey); if (!serverKey) throw new Error(`${paths().cloud} holds no usable server key`);
    // Commands under way (the process stopped, or the relay did not take the change yet) go on first, so this report carries their results and the state after them.
    await advanceRunning(store, options.signal);
    const config = await loadConfig(); const now = Date.now();
    const view = await readRelay(config, store.eventCursor, options.signal);
    ingest(store, view, now);
    const built = buildReport(store, view, config, await packageVersion(), now);
    // A new number for every send, resends included (plan 13 rule 2), on disk before it goes out.
    store.reportSeq = built.seq; await saveCloud(store);
    const summary: ReportSummary = { outcome: 'sent', accounts: built.accounts, events: built.carried.length, results: Math.min(store.results.length, MAX_RESULTS_PER_REPORT), executed: 0, live: view.live, digest: digestOf(view) };
    const finish = async (outcome: ReportOutcome, status?: number): Promise<ReportSummary> => {
      store.last = { at: iso(Date.now()), outcome, ...(status !== undefined ? { status } : {}) };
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
    if (answer.seqAccepted === false) { store.staleSeqs = (store.staleSeqs ?? 0) + 1; return finish('stale-seq', 200); }
    const commands = await runCommands(store, Array.isArray(answer.commands) ? answer.commands : [], now, options.signal);
    summary.executed = commands.executed;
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
  if (!store) return 'TeamAI Cloud: not linked. Run "teamai cloud link <enrollment string> --url <server>".';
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
  if (store.staleSeqs) lines.push(`  warning        the server took ${store.staleSeqs} report(s) as old. If this keeps happening, the device key may be in use elsewhere.`);
  if (store.gone) lines.push(`  the server says this device is unlinked (since ${store.gone}). Run "teamai cloud unlink" to delete its key here.`);
  for (const e of store.running ?? []) lines.push(`  under way      ${printable(e.kind)} ${e.provider}${e.account ? ` ${e.account}` : ''} until ${e.expiresAt}${e.written ? ', waiting for the relay to take it' : ''}`);
  const recent = store.commands.slice(-10).reverse();
  lines.push(recent.length ? '  commands (latest first):' : '  commands       none received');
  for (const c of recent) lines.push(`    ${c.at}  ${printable(c.kind)}${c.provider ? ` ${c.provider}` : ''}${c.account ? ` ${c.account}` : ''} → ${c.result}${c.reason ? ` (${c.reason})` : ''}`);
  return lines.join('\n');
}

// Deletes the enrollment and the device key here. In phase 1 the server has
// no device-side unlink: the device stays on the dashboard until an
// administrator or operator unlinks it there (4.7).
export async function unlinkCloud(): Promise<string> {
  return withFileLock(lockPath(), async () => {
    const store = await loadCloud();
    if (!store) return 'TeamAI Cloud: not linked; nothing to delete.';
    await removeCloud();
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

// Every minute, and once more right after a state change. A failed or
// unverified answer stretches the interval (5.2), up to 15 minutes; the
// server's Retry-After is honoured; an unlinked device reports once a day.
export async function runCloudLoop(options: { signal?: AbortSignal; idleWhenUnlinked?: boolean; log?: (line: string) => void } = {}): Promise<void> {
  const log = options.log ?? ((line: string) => console.error(`[TeamAI] cloud: ${line}`));
  const stopped = (): boolean => options.signal?.aborted ?? false;
  const pause = async (ms: number): Promise<void> => { try { await sleep(ms, undefined, { signal: options.signal }); } catch { /* aborted */ } };
  let nextAt = 0; let failures = 0; let lastDigest: string | null = null; let lastSent = 0; let lastOutcome: string | null = null;
  while (!stopped()) {
    let store: CloudStore | null = null;
    try { store = await loadCloud(); } catch (error) { log((error as Error).message); }
    if (!store?.collectorId) { if (!options.idleWhenUnlinked) { log('this device is not linked; stopping'); return; } await pause(PERIOD_MS); continue; }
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
    await pause(Math.max(250, Math.min(TICK_MS, nextAt - Date.now())));
  }
}
