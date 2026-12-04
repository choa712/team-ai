import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import { Readable } from 'node:stream';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AccountPool } from '../src/account-pool.js';
import { createProxy } from '../src/proxy.js';
import { cloudAccountId } from '../src/cloud-protocol.js';
import { HOUR_MS, loadModelUsage, meteredModel, ModelUsageBook, saveModelUsage, serveModelUsage, UsageMeter, usageAccountId, validWireRow, type TokenUsage } from '../src/model-usage.js';
import type { PersistedState, Provider, StoredAccount } from '../src/types.js';

const A = cloudAccountId('claude', 'acct-a:org-a');
const B = cloudAccountId('codex', 'acct-b:user-b');
const at = (iso: string): number => Date.parse(iso);
const usage = (input: number, output: number, cacheRead: number | null = null, cacheWrite: number | null = null): TokenUsage => ({ input, output, cacheRead, cacheWrite });

test('a request counts in the hour it ended: one started at 10:59 and done at 11:02 is in the 11:00 row', () => {
  const book = new ModelUsageBook();
  assert.equal(book.record({ provider: 'claude', accountId: A, model: 'claude-sonnet-4-5', completedAt: at('2026-12-04T11:02:00Z'), usage: usage(10, 2) }), true);
  const { rows } = book.collect(at('2026-12-04T11:30:00Z'));
  assert.deepEqual(rows.map((r) => [r.hour, r.requests, r.inputTokens, r.outputTokens]), [['2026-12-04T11:00:00.000Z', 1, 10, 2]]);
});

test('only an hour that ended before the report is closed; an ack deletes closed rows only', () => {
  const book = new ModelUsageBook();
  book.record({ provider: 'claude', accountId: A, model: 'claude-opus-4-1', completedAt: at('2026-12-04T10:20:00Z'), usage: usage(5, 1) });
  book.record({ provider: 'claude', accountId: A, model: 'claude-opus-4-1', completedAt: at('2026-12-04T11:10:00Z'), usage: usage(7, 1) });
  const { rows } = book.collect(at('2026-12-04T11:30:00Z'));
  assert.deepEqual(rows.map((r) => [r.hour, r.closed]), [['2026-12-04T10:00:00.000Z', true], ['2026-12-04T11:00:00.000Z', false]]);
  // The server names closed rows only; even if an open one came back, it stays and keeps counting.
  const deleted = book.ack(rows.map((r) => ({ provider: r.provider, accountId: r.accountId, model: r.model, hour: r.hour })));
  assert.equal(deleted, 1);
  book.record({ provider: 'claude', accountId: A, model: 'claude-opus-4-1', completedAt: at('2026-12-04T11:40:00Z'), usage: usage(3, 1) });
  const after = book.collect(at('2026-12-04T11:50:00Z')).rows;
  assert.deepEqual(after.map((r) => [r.hour, r.requests, r.inputTokens, r.closed]), [['2026-12-04T11:00:00.000Z', 2, 10, false]]);
});

test('a key the book does not hold, or a malformed one, deletes nothing', () => {
  const book = new ModelUsageBook();
  book.record({ provider: 'codex', accountId: B, model: 'gpt-5-codex', completedAt: at('2026-12-04T09:10:00Z'), usage: usage(1, 1) });
  book.collect(at('2026-12-04T11:00:00Z'));
  assert.equal(book.ack([{ provider: 'claude', accountId: B, model: 'gpt-5-codex', hour: '2026-12-04T09:00:00.000Z' }]), 0, 'provider is part of the key');
  assert.equal(book.ack([null as never, { provider: 'codex' } as never]), 0);
  assert.equal(book.size, 1);
});

test('a clock moved back never reopens an hour already sent as closed, and the row waits for the clock', () => {
  const book = new ModelUsageBook();
  book.record({ provider: 'claude', accountId: A, model: 'claude-sonnet-4-5', completedAt: at('2026-12-04T11:10:00Z'), usage: usage(1, 1) });
  book.collect(at('2026-12-04T12:10:00Z')); // 11:00 sent closed; watermark 11:00
  // The clock goes back to 10:30: the request lands in 12:00, after the watermark.
  book.record({ provider: 'claude', accountId: A, model: 'claude-sonnet-4-5', completedAt: at('2026-12-04T10:30:00Z'), usage: usage(4, 2) });
  const back = book.collect(at('2026-12-04T10:40:00Z')).rows;
  assert.deepEqual(back, [], 'both rows are ahead of the clock now: held, not sent');
  assert.equal(book.size, 2, 'held, not dropped');
  const caught = book.collect(at('2026-12-04T12:05:00Z')).rows;
  assert.deepEqual(caught.map((r) => [r.hour, r.requests, r.closed]), [['2026-12-04T11:00:00.000Z', 1, true], ['2026-12-04T12:00:00.000Z', 1, false]]);
});

test('the watermark survives a restart, so a reopened hour is still not counted into', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamai-usage-'));
  const path = join(dir, 'model-usage.json');
  const book = new ModelUsageBook();
  book.record({ provider: 'codex', accountId: B, model: 'gpt-5-codex', completedAt: at('2026-12-04T09:15:00Z'), usage: { input: 20, output: 3, cacheRead: 80, cacheWrite: null } });
  book.record({ provider: 'codex', accountId: B, model: 'gpt-5-codex', completedAt: at('2026-12-04T09:25:00Z'), usage: null });
  book.collect(at('2026-12-04T10:05:00Z'));
  assert.equal(await saveModelUsage(book, path), true);
  const again = new ModelUsageBook(await loadModelUsage(path));
  assert.deepEqual(again.export(), book.export());
  again.record({ provider: 'codex', accountId: B, model: 'gpt-5-codex', completedAt: at('2026-12-04T09:50:00Z'), usage: usage(1, 1) });
  const rows = again.collect(at('2026-12-04T10:10:00Z')).rows;
  assert.deepEqual(rows.map((r) => [r.hour, r.requests, r.unmeasuredRequests]), [['2026-12-04T09:00:00.000Z', 2, 1], ['2026-12-04T10:00:00.000Z', 1, 0]]);
});

test('a damaged file never stops the relay: rows that are not real hours are left out', () => {
  const good = { provider: 'claude' as const, accountId: A, model: 'claude-x', hour: at('2026-12-04T09:00:00Z'), requests: 1, unmeasured: 0, tokens: { input: 1, output: 1, cacheRead: null, cacheWrite: null } };
  const book = new ModelUsageBook({ version: 1, watermark: 8_640_000_003_600_000, rows: [good, { ...good, model: 'claude-y', hour: 8_640_000_003_600_000 }, null as never, { ...good, model: 'claude-z', tokens: { input: -1, output: 1, cacheRead: null, cacheWrite: null } }] });
  assert.equal(book.size, 1);
  assert.equal(book.export().watermark, null);
});

test('a full book makes room from rows past 72 hours, even when no report has run', () => {
  const book = new ModelUsageBook();
  const old = at('2026-12-01T00:10:00Z');
  for (let i = 0; i < 20_000; i++) book.record({ provider: 'claude', accountId: A, model: `m${i}`, completedAt: old, usage: null });
  assert.equal(book.record({ provider: 'claude', accountId: A, model: 'fresh', completedAt: old + 60_000, usage: null }), false, 'full, and nothing old enough yet');
  assert.equal(book.record({ provider: 'claude', accountId: A, model: 'fresh', completedAt: old + 73 * HOUR_MS, usage: null }), true);
  assert.equal(book.size, 1);
});

test('rows older than 72 hours go without an ack, and are never sent', () => {
  const book = new ModelUsageBook();
  book.record({ provider: 'claude', accountId: A, model: 'claude-sonnet-4-5', completedAt: at('2026-12-01T08:10:00Z'), usage: usage(1, 1) });
  const { rows, changed } = book.collect(at('2026-12-01T08:00:00Z') + 73 * HOUR_MS);
  assert.deepEqual(rows, []); assert.equal(changed, true); assert.equal(book.size, 0);
});

test('unmeasured requests are counted apart; tokens stay null until one request measured them', () => {
  const book = new ModelUsageBook();
  book.record({ provider: 'claude', accountId: A, model: 'claude-haiku-4-5', completedAt: at('2026-12-04T10:01:00Z'), usage: null });
  book.record({ provider: 'claude', accountId: A, model: 'claude-haiku-4-5', completedAt: at('2026-12-04T10:02:00Z'), usage: null });
  book.record({ provider: 'claude', accountId: A, model: 'claude-sonnet-4-5', completedAt: at('2026-12-04T10:03:00Z'), usage: null });
  book.record({ provider: 'claude', accountId: A, model: 'claude-sonnet-4-5', completedAt: at('2026-12-04T10:04:00Z'), usage: usage(100, 9, 50, 4) });
  const rows = book.collect(at('2026-12-04T10:30:00Z')).rows;
  const haiku = rows.find((r) => r.model === 'claude-haiku-4-5')!; const sonnet = rows.find((r) => r.model === 'claude-sonnet-4-5')!;
  assert.deepEqual([haiku.requests, haiku.unmeasuredRequests, haiku.inputTokens, haiku.outputTokens, haiku.cacheReadTokens, haiku.cacheWriteTokens], [2, 2, null, null, null, null]);
  assert.deepEqual([sonnet.requests, sonnet.unmeasuredRequests, sonnet.inputTokens, sonnet.outputTokens, sonnet.cacheReadTokens, sonnet.cacheWriteTokens], [2, 1, 100, 9, 50, 4]);
  assert.ok(rows.every(validWireRow));
});

test('a report carries at most 500 rows, oldest first', () => {
  const book = new ModelUsageBook();
  const base = at('2026-12-04T00:00:00Z');
  for (let i = 0; i < 600; i++) book.record({ provider: 'claude', accountId: A, model: `m-${String(i % 100).padStart(3, '0')}`, completedAt: base + Math.floor(i / 100) * HOUR_MS + 60_000, usage: usage(1, 1) });
  const rows = book.collect(base + 6 * HOUR_MS + 60_000).rows;
  assert.equal(rows.length, 500);
  assert.equal(rows[0]!.hour, '2026-12-04T00:00:00.000Z');
  assert.equal(rows.at(-1)!.hour, '2026-12-04T04:00:00.000Z', 'the newest hour waits for a later report');
  assert.equal(book.size, 600);
});

test('a request with no usable model name, or a provider the cloud does not take, is not counted', () => {
  const book = new ModelUsageBook();
  assert.equal(book.record({ provider: 'claude', accountId: A, model: null, completedAt: Date.now(), usage: null }), false);
  assert.equal(book.record({ provider: 'claude', accountId: A, model: 'has space', completedAt: Date.now(), usage: null }), false);
  assert.equal(book.record({ provider: 'grok', accountId: A, model: 'grok-4', completedAt: Date.now(), usage: null }), false);
  assert.equal(book.record({ provider: 'claude', accountId: 'not-a-uuid', model: 'claude-x', completedAt: Date.now(), usage: null }), false);
  assert.equal(book.size, 0);
});

test('the wire check holds the server ranges: unknown fields, bad hours and counts fail', () => {
  const good = { provider: 'claude', accountId: A, model: 'claude-x', hour: '2026-12-04T10:00:00.000Z', closed: true, requests: 2, unmeasuredRequests: 1, inputTokens: 1, outputTokens: null, cacheReadTokens: 0, cacheWriteTokens: null };
  assert.equal(validWireRow(good), true);
  for (const bad of [{ ...good, prompt: 'x' }, { ...good, hour: '2026-12-04T10:30:00.000Z' }, { ...good, requests: 0 }, { ...good, unmeasuredRequests: 3 }, { ...good, inputTokens: -1 }, { ...good, inputTokens: 1.5 }, { ...good, provider: 'grok' }, { ...good, model: 'x'.repeat(65) }])
    assert.equal(validWireRow(bad), false, JSON.stringify(bad).slice(0, 80));
});

test('a hostile or broken ack body is answered, never thrown: the relay stays up', async () => {
  const book = new ModelUsageBook();
  book.record({ provider: 'claude', accountId: A, model: 'claude-x', completedAt: at('2026-12-04T09:10:00Z'), usage: null });
  book.collect(at('2026-12-04T11:00:00Z'));
  const post = (chunks: Array<string | Error>) => {
    const req = Readable.from((async function* () { for (const c of chunks) { if (c instanceof Error) throw c; yield Buffer.from(c); } })()) as unknown as IncomingMessage;
    Object.assign(req, { method: 'POST' });
    return serveModelUsage(req, new URL('http://localhost/model-usage/ack'), book, async () => true);
  };
  const hostile = JSON.stringify({ rows: [{ provider: { toString: 0 }, accountId: A, model: 'claude-x', hour: '2026-12-04T09:00:00.000Z' }, 7, null, 'x'] });
  assert.deepEqual(await post([hostile]), { status: 200, body: { deleted: 0 } });
  assert.deepEqual(await post(['{"rows":']), { status: 400, body: { error: 'bad_request' } });
  assert.deepEqual(await post(['{"rows":[]}'.slice(0, 5), new Error('socket hang up')]), { status: 400, body: { error: 'bad_request' } });
  assert.deepEqual(await post(['[1,2]']), { status: 400, body: { error: 'bad_request' } });
  assert.equal(book.size, 1);
  assert.deepEqual(await post([JSON.stringify({ rows: [{ provider: 'claude', accountId: A, model: 'claude-x', hour: '2026-12-04T09:00:00.000Z' }] })]), { status: 200, body: { deleted: 1 } });
});

test('a closed row leaves the relay only after the watermark that closed it is on disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'teamai-usage-'));
  const path = join(dir, 'model-usage.json');
  const book = new ModelUsageBook();
  book.record({ provider: 'claude', accountId: A, model: 'claude-x', completedAt: at('2026-12-04T10:10:00Z'), usage: null });
  const get = (save: () => Promise<boolean>) => serveModelUsage(Object.assign(Readable.from([]), { method: 'GET' }) as unknown as IncomingMessage, new URL('http://localhost/model-usage'), book, save, at('2026-12-04T11:05:00Z'));
  let tries = 0;
  assert.deepEqual(await get(async () => { tries++; return false; }), { status: 503, body: { error: 'save_failed' } }, 'not saved: no closed row goes out');
  // The next ask finds the watermark unchanged in memory but still not on disk: it saves again rather than answering.
  assert.deepEqual(await get(async () => { tries++; return false; }), { status: 503, body: { error: 'save_failed' } });
  assert.equal(tries, 2);
  // A save that claims success without writing this watermark does not count either.
  assert.deepEqual(await get(async () => true), { status: 503, body: { error: 'save_failed' } });
  const answer = await get(() => saveModelUsage(book, path)) as { status: number; body: { rows: Array<{ closed: boolean }> } };
  assert.equal(answer.status, 200); assert.equal(answer.body.rows[0]!.closed, true);
  // What a relay restarted right now would hold: the hour is closed, so a request on a clock moved back goes after it.
  const restarted = new ModelUsageBook(await loadModelUsage(path));
  restarted.record({ provider: 'claude', accountId: A, model: 'claude-x', completedAt: at('2026-12-04T10:20:00Z'), usage: null });
  assert.deepEqual(restarted.collect(at('2026-12-04T11:06:00Z')).rows.map((r) => [r.hour, r.requests, r.closed]), [['2026-12-04T10:00:00.000Z', 1, true], ['2026-12-04T11:00:00.000Z', 1, false]], 'the closed 10:00 hour did not grow; the late request is in the open 11:00 row');
});

test('the model is read from Claude messages and Codex responses only', () => {
  const body = Buffer.from(JSON.stringify({ model: 'claude-sonnet-4-5', messages: [] }));
  assert.equal(meteredModel('claude', '/v1/messages?beta=true', body), 'claude-sonnet-4-5');
  assert.equal(meteredModel('claude', '/v1/messages/count_tokens?beta=true', body), null);
  assert.equal(meteredModel('codex', '/codex/responses', Buffer.from('{"model":"gpt-5-codex","input":[]}')), 'gpt-5-codex');
  assert.equal(meteredModel('codex', '/models', Buffer.from('{"model":"gpt-5-codex"}')), null);
  assert.equal(meteredModel('claude', '/v1/messages', Buffer.from('not json')), null);
});

test('Claude: the stream\'s message_start and message_delta give input, cache and the final output, split anywhere', () => {
  const meter = new UsageMeter('claude', 'text/event-stream; charset=utf-8');
  const stream = 'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":12,"cache_creation_input_tokens":3,"cache_read_input_tokens":400,"output_tokens":1}}}\n\n'
    + 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"hi"}}\n\n'
    + 'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":57}}\n\n';
  const bytes = Buffer.from(stream);
  for (let i = 0; i < bytes.length; i += 7) meter.feed(bytes.subarray(i, i + 7));
  assert.deepEqual(meter.finish(), { input: 12, output: 57, cacheRead: 400, cacheWrite: 3 });
  const plain = new UsageMeter('claude', 'application/json');
  plain.feed(Buffer.from('{"usage":{"input_tokens":5,"output_tokens":2}}'));
  assert.deepEqual(plain.finish(), { input: 5, output: 2, cacheRead: null, cacheWrite: null });
});

test('Codex: the cached input comes out of the input count, so no token is counted twice', () => {
  const meter = new UsageMeter('codex', 'text/event-stream');
  meter.feed(Buffer.from('data: {"type":"response.created","response":{}}\n\n'));
  meter.feed(Buffer.from('data: {"type":"response.completed","response":{"usage":{"input_tokens":100,"input_tokens_details":{"cached_tokens":80},"output_tokens":7}}}\n\n'));
  assert.deepEqual(meter.finish(), { input: 20, output: 7, cacheRead: 80, cacheWrite: null });
  const none = new UsageMeter('codex', 'text/event-stream');
  none.feed(Buffer.from('data: {"type":"response.completed","response":{}}\n\n'));
  assert.equal(none.finish(), null, 'no usage: the request is unmeasured');
});

test('the relay counts a whole 2xx answer under the account\'s cloud id, and not one cut mid-stream', async () => {
  let hold: (() => void) | null = null;
  const upstream = createServer(async (req, res) => {
    req.resume(); await new Promise<void>((resolve) => req.once('end', resolve));
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const start = 'data: {"type":"message_start","message":{"usage":{"input_tokens":9,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":1}}}\n\n';
    if (req.headers['x-test-cut']) { res.write(start); await new Promise<void>((resolve) => { hold = resolve; }); res.end(); return; }
    res.end(`${start}data: {"type":"message_delta","usage":{"output_tokens":4}}\n\n`);
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve)); const address = upstream.address(); assert(address && typeof address !== 'string');
  const provider: Provider = {
    id: 'claude', label: 'Claude', upstreamBase: `http://127.0.0.1:${address.port}`,
    normalizePath: (path) => path, rewriteBody: (body) => body, readQuota: () => null, refresh: async (c) => c,
    buildHeaders: (incoming, account) => { const h = new Headers(incoming); h.set('authorization', `Bearer ${account.credential.accessToken}`); return h; },
    classifyFailure: () => ({ kind: 'fatal', retryAfterMs: 0 }),
  };
  const stored: StoredAccount = { id: 'acct-a:org-a', provider: 'claude', label: 'a', enabled: true, priority: 1, credentialId: 'a', createdAt: '' };
  const state: PersistedState = { version: 1, accounts: {} };
  const pool = new AccountPool(provider, [stored], { a: { accessToken: 's', refreshToken: null, expiresAt: null, accountId: 'acct-a' } }, state);
  const book = new ModelUsageBook(); pool.modelUsage = book;
  const proxy = createProxy(pool, 'local-secret', () => {}); await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve)); const pa = proxy.address(); assert(pa && typeof pa !== 'string');
  try {
    const call = (path: string) => fetch(`http://127.0.0.1:${pa.port}${path}`, { method: 'POST', headers: { authorization: 'Bearer local-secret', 'content-type': 'application/json' }, body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [] }) }).then((r) => r.text());
    await call('/v1/messages?beta=true'); await call('/v1/messages/count_tokens');
    // A client that goes away mid-stream: the answer never went out whole, so it is not counted.
    const abort = new AbortController();
    const cut = await fetch(`http://127.0.0.1:${pa.port}/v1/messages`, { method: 'POST', signal: abort.signal, headers: { authorization: 'Bearer local-secret', 'content-type': 'application/json', 'x-test-cut': '1' }, body: JSON.stringify({ model: 'claude-sonnet-4-5', messages: [] }) });
    const reader = cut.body!.getReader(); await reader.read(); abort.abort();
    await new Promise((resolve) => setTimeout(resolve, 50)); (hold as (() => void) | null)?.();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const rows = book.collect(Date.now()).rows;
    assert.equal(usageAccountId(stored), A);
    assert.deepEqual(rows.map((r) => [r.provider, r.accountId, r.model, r.requests, r.inputTokens, r.outputTokens]), [['claude', A, 'claude-sonnet-4-5', 1, 9, 4]]);
  } finally { proxy.close(); upstream.close(); }
});
