// The TeamAI Cloud protocol, device side: the strings each signature and
// HMAC covers, the keys, and the checks the server would make, so the device
// never queues what the server would refuse. The texts are the server's,
// byte for byte (bs-teamai-cloud docs/security-design.md 4.2, 4.3, 5.2; plan
// section 13). Each joins its lines with "\n" and starts with a fixed first
// line, so a signature made for one use never verifies as another. Pure
// functions only: no files, no network.
import { createHash, createHmac, createPrivateKey, createPublicKey, generateKeyPairSync, sign, timingSafeEqual, verify, type KeyObject } from 'node:crypto';
import { canonicalWindowName, WINDOW_NAME } from './signals.js';

export type CloudProvider = 'claude' | 'codex';
export const CLOUD_PROVIDERS: readonly CloudProvider[] = ['claude', 'codex'];

// ---------------------------------------------------------------------------
// Enrollment string and base URL

// The dashboard shows `teamai cloud link <string>`, so the string reaches a
// shell; this is the shape the plan fixes (13, D-210).
const REGISTRATION_SHAPE = /^[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/;
// Crockford base32 without I, L, O and U: a 4-character code number, then a 12-character secret.
const CODE = /^[0-9A-HJKMNP-TV-Z]{16}$/;

export interface Registration { codeId: string; secret: string; fingerprint: string }

// `ABCD-EFGH-JKMN-PQRS.0123456789abcdef0123`: the code, then the server key's fingerprint.
export function parseRegistration(text: string): Registration | null {
  if (!REGISTRATION_SHAPE.test(text)) return null;
  const parts = text.split('.');
  if (parts.length !== 2) return null;
  const code = parts[0]!.replaceAll('-', '').toUpperCase(); const fingerprint = parts[1]!.toLowerCase();
  if (!CODE.test(code) || !/^[0-9a-f]{20}$/.test(fingerprint)) return null;
  return { codeId: code.slice(0, 4), secret: code.slice(4), fingerprint };
}

const LOOPBACK = new Set(['127.0.0.1', '[::1]', 'localhost']);

// The server's public origin, which every signed text names. https only: the
// reports carry the fleet's state and the answers carry commands. Plain http
// is let through for a loopback server alone, which is what lets a server on
// this computer be tried before any network is set up.
export function cloudOrigin(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('--url must be an absolute URL such as https://teamai.example.com'); }
  if (url.username || url.password) throw new Error('--url must not carry a user name or password');
  if (url.pathname !== '/' || url.search || url.hash) throw new Error('--url must be the server origin only, without a path, query or fragment');
  if (url.protocol === 'https:') return url.origin;
  if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return url.origin;
  throw new Error(url.protocol === 'http:' ? '--url must use https (plain http is allowed only for 127.0.0.1, ::1 or localhost)' : '--url must use https');
}

// ---------------------------------------------------------------------------
// Signed texts

export function sha256Hex(bytes: string | Buffer): string { return createHash('sha256').update(bytes).digest('hex'); }

export function enrollKey(codeId: string, secret: string): Buffer { return createHash('sha256').update(`teamai-cloud-enroll-key-v1\n${codeId}\n${secret}`, 'utf8').digest(); }
export function enrollRequestText(origin: string, codeId: string, publicKey: string, timestamp: number, collectorVersion: string): string { return ['teamai-cloud-enroll-v1', origin, codeId, publicKey, String(timestamp), collectorVersion].join('\n'); }
export function enrollResponseText(origin: string, collectorId: string, machineName: string, serverPublicKey: string, requestBodySha256: string): string { return ['teamai-cloud-enroll-response-v1', origin, collectorId, machineName, serverPublicKey, requestBodySha256].join('\n'); }
export function requestSigningText(origin: string, collectorId: string, timestamp: number, bodySha256: string): string { return ['teamai-cloud-request-v1', origin, 'POST', `/api/v1/collectors/${collectorId}/reports`, collectorId, String(timestamp), bodySha256].join('\n'); }
export function responseSigningText(origin: string, collectorId: string, seq: number, requestBodySha256: string, status: number, responseBodySha256: string): string { return ['teamai-cloud-response-v1', origin, collectorId, String(seq), requestBodySha256, String(status), responseBodySha256].join('\n'); }
// Format version 2: the provider on its own line, so a signature names one account (D-334).
export function commandSigningTextV2(origin: string, collectorId: string, id: string, cmdSeq: number, kind: string, provider: string, accountId: string, expiresAt: string): string { return ['teamai-cloud-command-v2', origin, collectorId, id, String(cmdSeq), kind, provider, accountId, expiresAt].join('\n'); }
// The cleanup command has no account, number or provider: the version 1 lines with "" and "0" (5.2).
export function unlinkCommandSigningText(origin: string, collectorId: string, id: string, expiresAt: string): string { return ['teamai-cloud-command-v1', origin, collectorId, id, '0', 'collector.unlink', '', expiresAt].join('\n'); }

export function hmac(key: Buffer, text: string): Buffer { return createHmac('sha256', key).update(text, 'utf8').digest(); }
export function sameBytes(a: Buffer, b: Buffer): boolean { return a.length === b.length && timingSafeEqual(a, b); }

// base64url that decodes to exactly `length` bytes and re-encodes to itself:
// other spellings of the same bytes are refused, as the server refuses them.
export function canonicalB64url(text: unknown, length: number): Buffer | null {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]+$/.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  return bytes.length === length && bytes.toString('base64url') === text ? bytes : null;
}

// ---------------------------------------------------------------------------
// Keys

// The first 20 hex digits of SHA-256 over the key bytes: the server key's
// SPKI DER (in the enrollment string), the device key's raw 32 bytes (shown
// on the dashboard and by `teamai cloud status`).
export function fingerprintOf(bytes: Buffer): string { return sha256Hex(bytes).slice(0, 20); }
export function groupedFingerprint(fingerprint: string): string { return fingerprint.match(/.{1,4}/g)?.join(' ') ?? fingerprint; }

// A new Ed25519 device key. The private half is PKCS#8 DER (base64url) and
// stays in teamai-cloud.json; the public half is the raw 32 bytes the server takes.
export function newDeviceKey(): { publicKey: string; privateKey: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return { publicKey: String(publicKey.export({ format: 'jwk' }).x), privateKey: privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url') };
}

export function signWithDeviceKey(privateKey: string, text: string): string {
  const key = createPrivateKey({ key: Buffer.from(privateKey, 'base64url'), format: 'der', type: 'pkcs8' });
  return sign(null, Buffer.from(text, 'utf8'), key).toString('base64url');
}

// The server's command key as the enrollment answer gives it: EC P-256, SPKI
// DER in base64url. Anything else is refused.
export function serverKeyFromSpki(spki: unknown): { key: KeyObject; fingerprint: string } | null {
  if (typeof spki !== 'string' || !/^[A-Za-z0-9_-]{40,400}$/.test(spki)) return null;
  const der = Buffer.from(spki, 'base64url');
  if (der.toString('base64url') !== spki) return null;
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') return null;
    return { key, fingerprint: fingerprintOf(der) };
  } catch { return null; }
}

// ES256 as the server signs: r and s as two 32-byte numbers (IEEE P1363).
export function es256Verifies(key: KeyObject, text: string, signature: unknown): boolean {
  const bytes = canonicalB64url(signature, 64);
  if (!bytes) return false;
  try { return verify('sha256', Buffer.from(text, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }, bytes); } catch { return false; }
}

// `TeamAI-Response-Signature: es256=<signature>; kid=<server key fingerprint>` (5.2).
export function responseSignatureVerifies(key: KeyObject, fingerprint: string, header: string | null, text: string): boolean {
  const match = /^es256=([A-Za-z0-9_-]+); kid=([0-9a-f]{20})$/.exec(header ?? '');
  return match !== null && match[2] === fingerprint && es256Verifies(key, text, match[1]);
}

// ---------------------------------------------------------------------------
// Account ids

// The server keys an account by provider and a UUID (plan 13, D-334). TeamAI's
// own key is `accountId:organizationId` for Claude and `accountId:userId` for
// Codex, and members of one Codex Business/Team workspace share the accountId,
// so the raw accountId would merge people. The id sent is derived from the
// whole key instead: the same account on two machines gets the same id, and
// nothing about the account can be read back from it. Version nibble 8 and the
// RFC 4122 variant make it a well-formed UUID.
export function cloudAccountId(provider: CloudProvider, accountKey: string): string {
  const bytes = createHash('sha256').update(`teamai-cloud-account-v1\n${provider}\n${accountKey}`, 'utf8').digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// ---------------------------------------------------------------------------
// What the server would refuse (its report schema and 4.6 shape check)

export const UUID = /^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}$/;
export const COMMAND_ID = /^cmd_[0-9a-f]{32}$/;
export const COLLECTOR_ID = /^col_[0-9a-f]{32}$/;
export const PLAN = /^[A-Za-z0-9_.-]{1,64}$/;
export const SHORT_CODE = /^[a-z0-9_.]{1,40}$/;
// Free text: no control, format or line-separator characters.
export const TEXT = /^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]*$/u;
// UTC, whole or millisecond seconds, years 2000-2099 (the server's B-007).
const DATE_TIME = /^20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z$/;
export function validDateTime(text: unknown): text is string {
  if (typeof text !== 'string' || !DATE_TIME.test(text)) return false;
  const ms = Date.parse(text);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 19) === text.slice(0, 19);
}

// A label the server takes: TeamAI's default partial mask (redact.ts
// maskLabel). With an @ (full-width and small included) each side must be
// masked; without one anything without control characters passes.
const BULLET = '•';
const AT = `@${String.fromCodePoint(0xff20, 0xfe6b)}`;
const PLAIN = `[^${AT}${BULLET}]`;
const MASKED_PART = `(?:${BULLET}{1,3}|${PLAIN}{2}${BULLET}+${PLAIN})`;
const MASKED_DOMAIN = `(?:${PLAIN}{0,2}${BULLET}+\\.[^${AT}${BULLET}.]+|${MASKED_PART})`;
const MASKED = new RegExp(`^(?:[^${AT}]*|${MASKED_PART}[${AT}]${MASKED_DOMAIN})$`, 'u');
export function acceptableLabel(label: string): boolean { return label.length <= 128 && TEXT.test(label) && MASKED.test(label) && !looksLikeKey(label); }

// Key-shaped strings (4.6): sk- keys, three-part JWTs, runs of more than 40 hex
// characters, and runs of more than 40 base64 characters that mix upper case,
// lower case and digits the way random bytes do. One of these anywhere in a
// report makes the server refuse it whole.
const KEY_PREFIX = /\bsk-[A-Za-z0-9_-]{8,}/;
const JWT = /eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/;
const HEX_RUN = /[0-9A-Fa-f]{41,}/;
const BASE64_RUN = /[A-Za-z0-9+/_=-]{41,}/g;
export function looksLikeKey(value: string): boolean {
  if (KEY_PREFIX.test(value) || JWT.test(value) || HEX_RUN.test(value)) return true;
  for (const run of value.match(BASE64_RUN) ?? []) if (/[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run)) return true;
  return false;
}

// Every string anywhere in a value, so a whole body can be checked at once.
export function keyShapedStrings(value: unknown): string[] {
  if (typeof value === 'string') return looksLikeKey(value) ? [value] : [];
  if (Array.isArray(value)) return value.flatMap(keyShapedStrings);
  if (value && typeof value === 'object') return Object.entries(value).flatMap(([key, item]) => [...(looksLikeKey(key) ? [key] : []), ...keyShapedStrings(item)]);
  return [];
}

export type CloudEventKind = 'refresh.refused' | 'refresh.recovered' | 'request.forbidden' | 'quota.rejected' | 'subscription.changed' | 'event.quarantined';
export interface CloudEvent { seq: number; at: string; kind: CloudEventKind; provider?: CloudProvider; accountId?: string; detail?: Record<string, number | string> }

const exactKeys = (value: object, keys: string[]): boolean => { const own = Object.keys(value).sort(); const want = [...keys].sort(); return own.length === want.length && own.every((key, i) => key === want[i]); };

// Why the server would refuse this event in a version 2 report, or null when
// it would take it (its schema: event kinds and their fixed detail, D-342
// window names, the 4.6 shape check). An event it would refuse makes the
// whole report a 400, so such an event is never queued: it is set aside.
export function eventProblem(event: CloudEvent): string | null {
  if (!Number.isSafeInteger(event.seq) || event.seq < 1) return 'seq';
  if (!validDateTime(event.at)) return 'at';
  const accountless = event.kind === 'event.quarantined';
  if (accountless ? event.provider !== undefined || event.accountId !== undefined : !CLOUD_PROVIDERS.includes(event.provider as CloudProvider) || typeof event.accountId !== 'string' || !UUID.test(event.accountId)) return 'account';
  const detail = event.detail ?? {};
  if (typeof detail !== 'object' || Array.isArray(detail)) return 'detail';
  const ok = (() => {
    switch (event.kind) {
      case 'refresh.refused': return exactKeys(detail, ['status']) && (detail.status === 400 || detail.status === 401);
      case 'refresh.recovered': return Object.keys(detail).length === 0;
      case 'request.forbidden': return exactKeys(detail, ['status']) && detail.status === 403;
      case 'quota.rejected': return exactKeys(detail, ['status', 'window']) && detail.status === 429 && typeof detail.window === 'string' && WINDOW_NAME.test(detail.window) && canonicalWindowName(detail.window);
      case 'subscription.changed': return exactKeys(detail, ['code']) && typeof detail.code === 'string' && /^[a-z0-9_.]{1,24}$/.test(detail.code);
      case 'event.quarantined': return exactKeys(detail, ['count']) && Number.isInteger(detail.count) && (detail.count as number) >= 1 && (detail.count as number) <= 100_000;
      default: return false;
    }
  })();
  if (!ok) return 'detail';
  if (keyShapedStrings(event).length) return 'secret_shaped';
  return null;
}

// ---------------------------------------------------------------------------
// Commands (5.3)

export type CommandReason = 'bad_signature' | 'unknown_kind' | 'unknown_account' | 'expired' | 'stale' | 'invalid' | 'local_error';
const ACCOUNT_FIELDS = ['accountId', 'cmdSeq', 'expiresAt', 'id', 'kid', 'kind', 'provider', 'sig'];
const UNLINK_FIELDS = ['expiresAt', 'id', 'kid', 'kind', 'sig'];
// RFC 3339 in UTC with whole seconds, the form commands carry.
const EXPIRES = /^20[0-9]{2}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$/;

export type ParsedCommand =
  | { kind: 'account.disable' | 'account.enable'; id: string; cmdSeq: number; provider: CloudProvider; accountId: string; expiresAt: string }
  | { kind: 'collector.unlink'; id: string; expiresAt: string };

export interface CommandContext { origin: string; collectorId: string; serverKey: KeyObject; serverFingerprint: string; now: number }

// The device's checks before it carries out a command, in the order of 5.3:
// the kind is on the list, the fields are exactly the ones that kind has and
// in their form, and the signature (which binds this collector, the kind, the
// provider and account, the number and the expiry) verifies under the pinned
// key with the version 2 text only. A version 2 collector never retries the
// version 1 text: that signature does not bind the provider (5.3 step 5). The
// caller, which holds the state, then checks the account, the expiry worked
// out here, and that the number is newer, in that order (as the simulator).
export function checkCommand(raw: unknown, context: CommandContext): { command: ParsedCommand; expired: boolean } | { id: string | null; reason: CommandReason } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { id: null, reason: 'invalid' };
  const value = raw as Record<string, unknown>;
  const id = typeof value.id === 'string' && COMMAND_ID.test(value.id) ? value.id : null;
  if (!id) return { id: null, reason: 'invalid' };
  if (value.kind === 'collector.unlink') {
    if (!exactKeys(value, UNLINK_FIELDS) || typeof value.expiresAt !== 'string' || !EXPIRES.test(value.expiresAt)) return { id, reason: 'invalid' };
    if (value.kid !== context.serverFingerprint || !es256Verifies(context.serverKey, unlinkCommandSigningText(context.origin, context.collectorId, id, value.expiresAt), value.sig)) return { id, reason: 'bad_signature' };
    return { command: { kind: 'collector.unlink', id, expiresAt: value.expiresAt }, expired: !(Date.parse(value.expiresAt) > context.now) };
  }
  if (value.kind !== 'account.disable' && value.kind !== 'account.enable') return { id, reason: 'unknown_kind' };
  const { cmdSeq, provider, accountId, expiresAt } = value;
  if (!exactKeys(value, ACCOUNT_FIELDS) || !Number.isSafeInteger(cmdSeq) || (cmdSeq as number) < 1 || !CLOUD_PROVIDERS.includes(provider as CloudProvider) || typeof accountId !== 'string' || !UUID.test(accountId) || typeof expiresAt !== 'string' || !EXPIRES.test(expiresAt)) return { id, reason: 'invalid' };
  const text = commandSigningTextV2(context.origin, context.collectorId, id, cmdSeq as number, value.kind, provider as string, accountId, expiresAt);
  if (value.kid !== context.serverFingerprint || !es256Verifies(context.serverKey, text, value.sig)) return { id, reason: 'bad_signature' };
  return { command: { kind: value.kind, id, cmdSeq: cmdSeq as number, provider: provider as CloudProvider, accountId: accountId.toLowerCase(), expiresAt }, expired: !(Date.parse(expiresAt) > context.now) };
}
