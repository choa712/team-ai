// A stand-in TeamAI Cloud server and relay control port for the collector's
// tests. The server side is written here from the security design
// (bs-teamai-cloud docs/security-design.md 4.2, 4.3, 5.2), not from
// src/cloud-protocol.ts, so a string the device signs wrong fails here. Every
// key is made per test; nothing is a real value.
import { createHash, createHmac, createPublicKey, generateKeyPairSync, randomBytes, randomInt, sign, verify, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { serveManaged } from '../src/runtime.js';

const sha256Hex = (bytes: Buffer | string): string => createHash('sha256').update(bytes).digest('hex');
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

async function body(req: IncomingMessage): Promise<Buffer> { const parts: Buffer[] = []; for await (const chunk of req) parts.push(Buffer.from(chunk)); return Buffer.concat(parts); }
async function listen(server: Server): Promise<number> { await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve)); const address = server.address(); if (!address || typeof address === 'string') throw new Error('no port'); return address.port; }

export interface ServerKeyPair { privateKey: KeyObject; spki: string; fingerprint: string }
export function serverKeyPair(): ServerKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const der = publicKey.export({ format: 'der', type: 'spki' });
  return { privateKey, spki: der.toString('base64url'), fingerprint: sha256Hex(der).slice(0, 20) };
}
export const es256 = (key: KeyObject, text: string): string => sign('sha256', Buffer.from(text, 'utf8'), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url');

export type Answer = { status: number; body: unknown; signature?: 'good' | 'none' | 'other-key' | 'wrong-status'; delayMs?: number; headers?: Record<string, string> };
export interface ReceivedReport { text: string; body: Record<string, unknown> & { seq: number; events: Array<{ seq: number; kind: string; provider?: string; accountId?: string; detail?: Record<string, unknown> }>; commandResults: Array<{ id: string; result: string; reason: string | null }> } }

// The announce window (4.10). A test answer replaces the server's own when it
// returns one: `signature` says how the 200 is signed, or forged.
export type AnnounceSignature = 'good' | 'none' | 'other-key' | 'wrong-status' | 'other-request' | 'other-server-key';
export type AnnounceAnswer = { status: number; body: unknown; headers?: Record<string, string>; signature?: AnnounceSignature };
export interface ReceivedAnnounce { text: string; body: Record<string, unknown> & { publicKey: string; host?: { name: string | null; osFamily: string | null; osVersion: string | null; macs: string[] } }; timestamp: number }
export type AnnounceState = 'pending' | 'approved' | 'rejected' | 'unlinked';

export interface FakeCloud {
  url: string; origin: string; registration: string; key: ServerKeyPair; collectorId: string; machineName: string;
  // The team's announce value while the window is open; null when closed.
  announceValue: string | null;
  announces: ReceivedAnnounce[];
  announceAnswers: Array<(request: ReceivedAnnounce) => AnnounceAnswer | undefined>;
  // What the server knows of each announced key (base64url).
  keys: Map<string, AnnounceState>;
  // Approves the only waiting key (or the one named): its next ask gets the signed approval, and its reports verify.
  approve(publicKey?: string): void;
  setState(state: AnnounceState, publicKey?: string): void;
  enrollRequests: Array<{ publicKey: string }>; reports: ReceivedReport[];
  // How the next enrollment is answered: normal, another server key, a wrong HMAC, or an error status.
  enrollMode: 'ok' | 'other-key' | 'bad-mac' | number;
  // Answers for the next reports, in order; when empty, the default acknowledges everything.
  answers: Array<(report: ReceivedReport) => Answer>;
  // Commands the default answer carries once.
  commands: unknown[];
  signCommand(command: { id: string; cmdSeq: number; kind: string; provider: string; accountId: string; expiresAt: string }, options?: { collectorId?: string; version?: 1 | 2; key?: KeyObject }): Record<string, unknown>;
  signUnlink(id: string, expiresAt: string): Record<string, unknown>;
  // "기기 반영": logins.sync, signed with the version 1 lines like the cleanup command.
  signSync(id: string, expiresAt: string, options?: { kind?: string }): Record<string, unknown>;
  // The login paths (server feature/261202-server-logins): every signed request that reached them, the
  // list logins/access answers with by default, and answers for the next requests, in order.
  loginRequests: ReceivedLogin[];
  loginList: Array<Record<string, unknown>>; loginDrop: string[];
  // The access answer's `offer` (choa 2026-12-03); undefined leaves the field out, as an older server.
  loginOffer?: unknown;
  // The access answer's `remove` (choa 2026-12-03, "PC 에서 빼기"); undefined leaves the field out.
  loginRemove?: unknown;
  loginAnswers: Array<(request: ReceivedLogin) => Answer | undefined>;
  close(): Promise<void>;
}
export interface ReceivedLogin { kind: 'upload' | 'access'; text: string; body: Record<string, unknown>; timestamp: number }

export async function fakeCloud(): Promise<FakeCloud> {
  const key = serverKeyPair();
  const code = Array.from({ length: 16 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  const codeId = code.slice(0, 4); const secret = code.slice(4);
  const enrollKey = createHash('sha256').update(`teamai-cloud-enroll-key-v1\n${codeId}\n${secret}`).digest();
  const collectorId = `col_${randomBytes(16).toString('hex')}`;
  let devicePublicKey: KeyObject | null = null;
  const fake = { enrollRequests: [], reports: [], enrollMode: 'ok', answers: [], commands: [], announceValue: null, announces: [], announceAnswers: [], keys: new Map(), loginRequests: [], loginList: [], loginDrop: [], loginAnswers: [] } as unknown as FakeCloud;
  let origin = '';
  const responseText = (seq: number, requestBody: Buffer, status: number, responseBody: string) => ['teamai-cloud-response-v1', origin, collectorId, String(seq), sha256Hex(requestBody), String(status), sha256Hex(responseBody)].join('\n');
  const deviceKeyOf = (publicKey: string): KeyObject => createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: publicKey }, format: 'jwk' });
  const json = (res: import('node:http').ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void => { res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value)); };

  // The window's checks in the design's order (4.10 "알리는 창구"), and the table of what each key's state answers.
  function announceWindow(req: IncomingMessage, raw: Buffer, res: import('node:http').ServerResponse): void {
    const refused = () => json(res, 401, { error: 'announce_refused' });
    if ((req.url ?? '').includes('?')) return json(res, 400, { error: 'bad_request' });
    const timestamp = String(req.headers['teamai-timestamp'] ?? '');
    const signature = /^ed25519=([A-Za-z0-9_-]{86})$/.exec(String(req.headers['teamai-signature'] ?? ''))?.[1];
    if (!/^(0|[1-9][0-9]{0,11})$/.test(timestamp) || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 || !signature) return refused();
    if (!String(req.headers['content-type']).startsWith('application/json')) return json(res, 415, { error: 'unsupported_media_type' });
    let parsed: ReceivedAnnounce['body'];
    try { parsed = JSON.parse(raw.toString('utf8')); } catch { return json(res, 400, { error: 'bad_request' }); }
    const allowed = ['publicKey', 'collectorVersion', 'serverKey', 'announce', 'host'];
    if (Object.keys(parsed).some((k) => !allowed.includes(k)) || typeof parsed.publicKey !== 'string' || typeof parsed.collectorVersion !== 'string' || typeof parsed.serverKey !== 'string') return json(res, 400, { error: 'bad_request' });
    const host = parsed.host;
    if (host !== undefined && Object.keys(host).some((k) => !['name', 'osFamily', 'osVersion', 'macs'].includes(k))) return json(res, 400, { error: 'bad_request' });
    // The shape rules of "식별값", written out here: one bad field refuses the whole announcement, by name only.
    const fields: string[] = [];
    const name = host?.name;
    if (name != null && !(/^[\p{Script=Hangul}\p{Script=Latin}\p{Script=Han}0-9][\p{Script=Hangul}\p{Script=Latin}\p{Script=Han}0-9 _().-]{0,63}$/u.test(name))) fields.push('host.name');
    if (host?.osFamily != null && !['macos', 'windows', 'linux'].includes(host.osFamily)) fields.push('host.osFamily');
    if (host?.osVersion != null && !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/.test(host.osVersion)) fields.push('host.osVersion');
    const macs = host?.macs ?? [];
    if (macs.length > 4 || !macs.every((m) => /^[0-9a-f][048c](:[0-9a-f]{2}){5}$/.test(m) && m !== '00:00:00:00:00:00') || new Set(macs).size !== macs.length) fields.push('host.macs');
    if (fields.length) return json(res, 400, { error: 'bad_request', fields });
    if (parsed.serverKey !== key.fingerprint) return refused();
    const keyBytes = Buffer.from(parsed.publicKey, 'base64url');
    if (keyBytes.length !== 32 || keyBytes.toString('base64url') !== parsed.publicKey) return refused();
    const text = ['teamai-cloud-announce-v1', origin, 'POST', '/api/v1/collectors/announce', parsed.publicKey, timestamp, sha256Hex(raw)].join('\n');
    if (!verify(null, Buffer.from(text), deviceKeyOf(parsed.publicKey), Buffer.from(signature, 'base64url'))) return refused();
    const request: ReceivedAnnounce = { text: raw.toString('utf8'), body: parsed, timestamp: Number(timestamp) };
    fake.announces.push(request);
    const override = fake.announceAnswers.shift()?.(request);
    const state = fake.keys.get(parsed.publicKey);
    let answer: AnnounceAnswer;
    if (override) answer = override;
    else if (state === 'approved') answer = { status: 200, body: { status: 'approved', collectorId, machineName: fake.machineName, serverPublicKey: key.spki }, signature: 'good' };
    else if (state === 'pending') answer = { status: 202, body: { status: 'pending' } };
    else if (state === 'rejected') answer = { status: 403, body: { error: 'announce_rejected' } };
    else if (state === 'unlinked') answer = { status: 410, body: { error: 'unlinked' } };
    else if (fake.announceValue !== null && parsed.announce === fake.announceValue) { fake.keys.set(parsed.publicKey, 'pending'); answer = { status: 202, body: { status: 'pending' } }; }
    else answer = { status: 401, body: { error: 'announce_refused' } };
    const answerText = JSON.stringify(answer.body);
    const headers: Record<string, string> = { 'content-type': 'application/json', ...(answer.headers ?? {}) };
    if (answer.status === 200 && answer.signature !== 'none') {
      const mode = answer.signature ?? 'good';
      const other = serverKeyPair();
      const signingKey = mode === 'other-key' || mode === 'other-server-key' ? other.privateKey : key.privateKey;
      const signed = ['teamai-cloud-announce-response-v1', origin, parsed.publicKey, mode === 'other-request' ? String(Number(timestamp) - 1) : timestamp, sha256Hex(raw), mode === 'wrong-status' ? '201' : '200', sha256Hex(answerText)].join('\n');
      headers['teamai-response-signature'] = `es256=${es256(signingKey, signed)}; kid=${mode === 'other-server-key' ? other.fingerprint : key.fingerprint}`;
      headers['cache-control'] = 'no-store';
      if (mode === 'other-server-key') {
        // An answer whose own server key matches its own signature: only the install line's fingerprint can tell.
        const forged = JSON.stringify({ ...(answer.body as object), serverPublicKey: other.spki });
        headers['teamai-response-signature'] = `es256=${es256(other.privateKey, signed.split('\n').slice(0, 6).concat(sha256Hex(forged)).join('\n'))}; kid=${other.fingerprint}`;
        res.writeHead(200, headers).end(forged);
        return;
      }
      if (mode === 'good' && state === 'approved') devicePublicKey = deviceKeyOf(parsed.publicKey);
    }
    res.writeHead(answer.status, headers).end(answerText);
  }

  const server = createServer(async (req, res) => {
    const raw = await body(req);
    if (req.method === 'POST' && (req.url ?? '').split('?')[0] === '/api/v1/collectors/announce') { announceWindow(req, raw, res); return; }
    if (req.method === 'POST' && req.url === '/api/v1/collectors') {
      const request = JSON.parse(raw.toString('utf8')) as { codeId: string; collectorVersion: string; publicKey: string; timestamp: number; proof: string; mac: string };
      fake.enrollRequests.push({ publicKey: request.publicKey });
      const text = ['teamai-cloud-enroll-v1', origin, request.codeId, request.publicKey, String(request.timestamp), request.collectorVersion].join('\n');
      const deviceKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: request.publicKey }, format: 'jwk' });
      const macOk = request.codeId === codeId && createHmac('sha256', enrollKey).update(text).digest('base64url') === request.mac;
      const proofOk = verify(null, Buffer.from(text), deviceKey, Buffer.from(request.proof, 'base64url'));
      if (typeof fake.enrollMode === 'number') { res.writeHead(fake.enrollMode).end('{}'); return; }
      if (!macOk || !proofOk || Math.abs(Date.now() / 1000 - request.timestamp) > 300) { res.writeHead(401).end(JSON.stringify({ error: 'enrollment_rejected' })); return; }
      devicePublicKey = deviceKey;
      // A key enrolled by code is a device's key: the announce window answers it with the signed approval (4.10).
      fake.keys.set(request.publicKey, 'approved');
      const served = fake.enrollMode === 'other-key' ? serverKeyPair().spki : key.spki;
      const responseMac = createHmac('sha256', fake.enrollMode === 'bad-mac' ? randomBytes(32) : enrollKey).update(['teamai-cloud-enroll-response-v1', origin, collectorId, fake.machineName, served, sha256Hex(raw)].join('\n')).digest('base64url');
      res.writeHead(201, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ collectorId, machineName: fake.machineName, serverPublicKey: served, mac: responseMac }));
      return;
    }
    const login = /^\/api\/v1\/collectors\/(col_[0-9a-f]{32})\/logins\/(upload|access)$/.exec(req.url ?? '');
    if (req.method === 'POST' && login) {
      // Signed like a report, the path line naming the login path; answered with the login-response
      // text, signed on 200, 403 and 409 only.
      const path = req.url!; const timestamp = String(req.headers['teamai-timestamp']);
      const signature = /^ed25519=([A-Za-z0-9_-]{86})$/.exec(String(req.headers['teamai-signature']))?.[1];
      const text = ['teamai-cloud-request-v1', origin, 'POST', path, login[1], timestamp, sha256Hex(raw)].join('\n');
      const signed = devicePublicKey !== null && signature !== undefined && req.headers['teamai-collector'] === login[1] && login[1] === collectorId && verify(null, Buffer.from(text), devicePublicKey, Buffer.from(signature, 'base64url'));
      if (!signed) { res.writeHead(401).end(JSON.stringify({ error: 'unauthorized' })); return; }
      const request: ReceivedLogin = { kind: login[2] as 'upload' | 'access', text: raw.toString('utf8'), body: JSON.parse(raw.toString('utf8')), timestamp: Number(timestamp) };
      fake.loginRequests.push(request);
      const answer = fake.loginAnswers.shift()?.(request)
        ?? (request.kind === 'access' ? { status: 200, body: { logins: fake.loginList, drop: fake.loginDrop, ...(fake.loginOffer !== undefined ? { offer: fake.loginOffer } : {}), ...(fake.loginRemove !== undefined ? { remove: fake.loginRemove } : {}) } } : { status: 403, body: { error: 'invalid_code' } });
      const answerText = JSON.stringify(answer.body);
      const headers: Record<string, string> = { 'content-type': 'application/json', ...(answer.headers ?? {}) };
      const mode = answer.signature ?? 'good';
      if (mode !== 'none' && [200, 403, 409].includes(answer.status)) {
        const signingKey = mode === 'other-key' ? serverKeyPair().privateKey : key.privateKey;
        const status = mode === 'wrong-status' ? answer.status + 1 : answer.status;
        headers['teamai-response-signature'] = `es256=${es256(signingKey, ['teamai-cloud-login-response-v1', origin, collectorId, path, timestamp, sha256Hex(raw), String(status), sha256Hex(answerText)].join('\n'))}; kid=${key.fingerprint}`;
      }
      res.writeHead(answer.status, headers).end(answerText);
      return;
    }
    const match = /^\/api\/v1\/collectors\/(col_[0-9a-f]{32})\/reports$/.exec(req.url ?? '');
    if (req.method === 'POST' && match) {
      const timestamp = String(req.headers['teamai-timestamp']);
      const signature = /^ed25519=([A-Za-z0-9_-]{86})$/.exec(String(req.headers['teamai-signature']))?.[1];
      const text = ['teamai-cloud-request-v1', origin, 'POST', `/api/v1/collectors/${match[1]}/reports`, match[1], timestamp, sha256Hex(raw)].join('\n');
      const signed = devicePublicKey !== null && signature !== undefined && req.headers['teamai-collector'] === match[1] && match[1] === collectorId && verify(null, Buffer.from(text), devicePublicKey, Buffer.from(signature, 'base64url'));
      if (!signed) { res.writeHead(401).end(JSON.stringify({ error: 'unauthorized' })); return; }
      const report: ReceivedReport = { text: raw.toString('utf8'), body: JSON.parse(raw.toString('utf8')) };
      fake.reports.push(report);
      const answer = fake.answers.shift()?.(report) ?? defaultAnswer(report);
      if (answer.delayMs) await new Promise((resolve) => setTimeout(resolve, answer.delayMs));
      if (res.destroyed) return;
      const answerText = JSON.stringify(answer.body);
      const headers: Record<string, string> = { 'content-type': 'application/json', ...(answer.headers ?? {}) };
      const mode = answer.signature ?? 'good';
      if (mode !== 'none') {
        const signingKey = mode === 'other-key' ? serverKeyPair().privateKey : key.privateKey;
        headers['teamai-response-signature'] = `es256=${es256(signingKey, responseText(report.body.seq, raw, mode === 'wrong-status' ? 200 + (answer.status === 200 ? 1 : 0) : answer.status, answerText))}; kid=${key.fingerprint}`;
      }
      res.writeHead(answer.status, headers).end(answerText);
      return;
    }
    res.writeHead(404).end('{}');
  });
  const defaultAnswer = (report: ReceivedReport): Answer => {
    const commands = fake.commands; fake.commands = [];
    // As the server does (B-356): the keys of the closed rows only, and only when the report carried the field.
    const usage = Array.isArray(report.body.modelUsage) ? report.body.modelUsage as Array<Record<string, unknown>> : null;
    const usageAck = usage ? { modelUsageAck: usage.filter((row) => row.closed === true).map(({ provider, accountId, model, hour }) => ({ provider, accountId, model, hour })) } : {};
    return { status: 200, body: { seqAccepted: true, eventsAckedTo: report.body.events.reduce((max, e) => Math.max(max, e.seq), 0), eventsRenumber: [], commandResultsAcked: report.body.commandResults.map((r) => r.id), commands, ...usageAck } };
  };
  const port = await listen(server);
  origin = `http://127.0.0.1:${port}`;
  Object.assign(fake, {
    url: origin, origin, registration: `${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8, 12)}-${code.slice(12)}.${key.fingerprint}`, key, collectorId, machineName: 'test-mbp (dev)',
    signCommand(command: { id: string; cmdSeq: number; kind: string; provider: string; accountId: string; expiresAt: string }, options: { collectorId?: string; version?: 1 | 2; key?: KeyObject } = {}) {
      const target = options.collectorId ?? collectorId;
      const text = options.version === 1
        ? ['teamai-cloud-command-v1', origin, target, command.id, String(command.cmdSeq), command.kind, command.accountId, command.expiresAt].join('\n')
        : ['teamai-cloud-command-v2', origin, target, command.id, String(command.cmdSeq), command.kind, command.provider, command.accountId, command.expiresAt].join('\n');
      return { ...command, kid: key.fingerprint, sig: es256(options.key ?? key.privateKey, text) };
    },
    signUnlink(id: string, expiresAt: string) {
      return { id, kind: 'collector.unlink', expiresAt, kid: key.fingerprint, sig: es256(key.privateKey, ['teamai-cloud-command-v1', origin, collectorId, id, '0', 'collector.unlink', '', expiresAt].join('\n')) };
    },
    signSync(id: string, expiresAt: string, options: { kind?: string } = {}) {
      return { id, kind: 'logins.sync', expiresAt, kid: key.fingerprint, sig: es256(key.privateKey, ['teamai-cloud-command-v1', origin, collectorId, id, '0', options.kind ?? 'logins.sync', '', expiresAt].join('\n')) };
    },
    approve(publicKey?: string) { fake.setState('approved', publicKey); },
    setState(state: AnnounceState, publicKey?: string) {
      const target = publicKey ?? [...fake.keys.keys()].at(-1);
      if (!target) throw new Error('no key has announced');
      fake.keys.set(target, state);
    },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  });
  return fake;
}

export const commandId = (): string => `cmd_${randomBytes(16).toString('hex')}`;
export const inSeconds = (seconds: number): string => new Date(Date.now() + seconds * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');

// The relay's control port as the collector sees it. `usage` null answers 404,
// like a relay older than GET /usage; `events` null answers 404 too. /sync
// re-reads config.json the way the relay does and answers with its accounts.
// sync 'stale' answers with every account still on, as a relay that did not take the change;
// 'reset' drops the connection, as a relay that is there but does not answer.
// `onSync` runs when /sync arrives, before it answers: what is on disk while a command is being carried out.
// `managed` set answers POST /managed with that status instead of the relay's own handler.
// modelUsage: what GET /model-usage answers (null: a relay older than it, 404); acks: the bodies POST /model-usage/ack got.
export interface FakeRelay { port: number; token: string; usage: unknown; events: { next: number; events: unknown[] } | null; sync: 'ok' | 'stale' | 'reset' | 'old' | 404; managed?: number; modelUsage: unknown[] | null; acks: unknown[]; calls: string[]; onSync?: () => Promise<void>; close(): Promise<void> }
export async function fakeRelay(home: string, token: string): Promise<FakeRelay> {
  const relay = { token, usage: null, events: null, sync: 'ok', modelUsage: null, acks: [], calls: [] } as unknown as FakeRelay;
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const json = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    // POST /managed is the relay's own handler, writing this test's TEAMAI_HOME (runtime.ts serveManaged).
    if (url.pathname === '/managed' && req.method === 'POST' && req.headers.authorization === `Bearer ${token}`) {
      relay.calls.push(`${req.method} ${req.url}`);
      if (relay.managed !== undefined) { await body(req); return json(relay.managed, {}); }
      const answer = await serveManaged(req).catch(() => ({ status: 500, body: { error: 'failed' } }));
      return json(answer.status, answer.body);
    }
    const raw = await body(req);
    relay.calls.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end('{}'); return; }
    if (url.pathname === '/model-usage' && req.method === 'GET') return relay.modelUsage === null ? json(404, {}) : json(200, { rows: relay.modelUsage });
    if (url.pathname === '/model-usage/ack' && req.method === 'POST') { const value = JSON.parse(String(raw)) as { rows: unknown[] }; relay.acks.push(value); return json(200, { deleted: value.rows.length }); }
    if (url.pathname === '/health') return json(200, { status: 'ok', pid: process.pid });
    if (url.pathname === '/usage') return relay.usage === null ? json(404, {}) : json(200, relay.usage);
    if (url.pathname === '/events') { if (!relay.events) return json(404, {}); const after = Number(url.searchParams.get('after')); return json(200, { next: relay.events.next, events: relay.events.events.filter((e) => (e as { id: number }).id > after) }); }
    if (url.pathname === '/sync' && req.method === 'POST') {
      await relay.onSync?.();
      if (relay.sync === 404) return json(404, {});
      if (relay.sync === 'reset') { req.socket.destroy(); return; }
      const config = JSON.parse(await readFile(join(home, 'config.json'), 'utf8')) as { accounts: Array<{ provider: string; id: string; enabled: boolean; managed?: { uploading?: boolean } }> };
      // 'old' answers as a relay older than server-managed logins: no `managed` on any account.
      return json(200, { added: 0, removed: 0, accounts: config.accounts.map((a) => ({ provider: a.provider, id: a.id, enabled: relay.sync === 'stale' ? true : a.enabled, ...(a.managed && relay.sync !== 'old' ? { managed: a.managed.uploading ? 'uploading' : 'server' } : {}) })) });
    }
    if (url.pathname === '/probe') return json(200, { targets: 0, measured: 0 });
    json(404, {});
  });
  relay.port = await listen(server);
  relay.close = () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  return relay;
}
