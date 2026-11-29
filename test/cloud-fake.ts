// A stand-in TeamAI Cloud server and relay control port for the collector's
// tests. The server side is written here from the security design
// (bs-teamai-cloud docs/security-design.md 4.2, 4.3, 5.2), not from
// src/cloud-protocol.ts, so a string the device signs wrong fails here. Every
// key is made per test; nothing is a real value.
import { createHash, createHmac, createPublicKey, generateKeyPairSync, randomBytes, randomInt, sign, verify, type KeyObject } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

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

export interface FakeCloud {
  url: string; origin: string; registration: string; key: ServerKeyPair; collectorId: string; machineName: string;
  enrollRequests: Array<{ publicKey: string }>; reports: ReceivedReport[];
  // How the next enrollment is answered: normal, another server key, a wrong HMAC, or an error status.
  enrollMode: 'ok' | 'other-key' | 'bad-mac' | number;
  // Answers for the next reports, in order; when empty, the default acknowledges everything.
  answers: Array<(report: ReceivedReport) => Answer>;
  // Commands the default answer carries once.
  commands: unknown[];
  signCommand(command: { id: string; cmdSeq: number; kind: string; provider: string; accountId: string; expiresAt: string }, options?: { collectorId?: string; version?: 1 | 2; key?: KeyObject }): Record<string, unknown>;
  signUnlink(id: string, expiresAt: string): Record<string, unknown>;
  close(): Promise<void>;
}

export async function fakeCloud(): Promise<FakeCloud> {
  const key = serverKeyPair();
  const code = Array.from({ length: 16 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  const codeId = code.slice(0, 4); const secret = code.slice(4);
  const enrollKey = createHash('sha256').update(`teamai-cloud-enroll-key-v1\n${codeId}\n${secret}`).digest();
  const collectorId = `col_${randomBytes(16).toString('hex')}`;
  let devicePublicKey: KeyObject | null = null;
  const fake = { enrollRequests: [], reports: [], enrollMode: 'ok', answers: [], commands: [] } as unknown as FakeCloud;
  let origin = '';
  const responseText = (seq: number, requestBody: Buffer, status: number, responseBody: string) => ['teamai-cloud-response-v1', origin, collectorId, String(seq), sha256Hex(requestBody), String(status), sha256Hex(responseBody)].join('\n');
  const server = createServer(async (req, res) => {
    const raw = await body(req);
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
      const served = fake.enrollMode === 'other-key' ? serverKeyPair().spki : key.spki;
      const responseMac = createHmac('sha256', fake.enrollMode === 'bad-mac' ? randomBytes(32) : enrollKey).update(['teamai-cloud-enroll-response-v1', origin, collectorId, fake.machineName, served, sha256Hex(raw)].join('\n')).digest('base64url');
      res.writeHead(201, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ collectorId, machineName: fake.machineName, serverPublicKey: served, mac: responseMac }));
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
    return { status: 200, body: { seqAccepted: true, eventsAckedTo: report.body.events.reduce((max, e) => Math.max(max, e.seq), 0), eventsRenumber: [], commandResultsAcked: report.body.commandResults.map((r) => r.id), commands } };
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
export interface FakeRelay { port: number; token: string; usage: unknown; events: { next: number; events: unknown[] } | null; sync: 'ok' | 'stale' | 'reset' | 404; calls: string[]; onSync?: () => Promise<void>; close(): Promise<void> }
export async function fakeRelay(home: string, token: string): Promise<FakeRelay> {
  const relay = { token, usage: null, events: null, sync: 'ok', calls: [] } as unknown as FakeRelay;
  const server = createServer(async (req, res) => {
    await body(req);
    relay.calls.push(`${req.method} ${req.url}`);
    if (req.headers.authorization !== `Bearer ${token}`) { res.writeHead(401).end('{}'); return; }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const json = (status: number, value: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/health') return json(200, { status: 'ok', pid: process.pid });
    if (url.pathname === '/usage') return relay.usage === null ? json(404, {}) : json(200, relay.usage);
    if (url.pathname === '/events') { if (!relay.events) return json(404, {}); const after = Number(url.searchParams.get('after')); return json(200, { next: relay.events.next, events: relay.events.events.filter((e) => (e as { id: number }).id > after) }); }
    if (url.pathname === '/sync' && req.method === 'POST') {
      await relay.onSync?.();
      if (relay.sync === 404) return json(404, {});
      if (relay.sync === 'reset') { req.socket.destroy(); return; }
      const config = JSON.parse(await readFile(join(home, 'config.json'), 'utf8')) as { accounts: Array<{ provider: string; id: string; enabled: boolean }> };
      return json(200, { added: 0, removed: 0, accounts: config.accounts.map((a) => ({ provider: a.provider, id: a.id, enabled: relay.sync === 'stale' ? true : a.enabled })) });
    }
    if (url.pathname === '/probe') return json(200, { targets: 0, measured: 0 });
    json(404, {});
  });
  relay.port = await listen(server);
  relay.close = () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  return relay;
}
