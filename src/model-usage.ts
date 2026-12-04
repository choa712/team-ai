import { readFile } from 'node:fs/promises';
import { cloudAccountId, type CloudProvider } from './cloud-protocol.js';
import { atomicWrite, paths } from './storage.js';
import type { ProviderId, StoredAccount } from './types.js';

// Requests and tokens per account and model, one hour at a time, for TeamAI Cloud
// (plan 0.9.42, section 13 "모델별 사용 묶음", D-462/D-463). The relay counts what it
// relays; the collector carries the rows in its report and hands back the keys the
// server confirmed. Counts and token totals only: no prompt, no answer, no tool
// name, no path, no address ever enters a row.

export const HOUR_MS = 3_600_000;
// The server takes an hour from 72 hours back to now (5 minutes of clock skew).
export const KEEP_MS = 72 * HOUR_MS;
export const MAX_ROWS_PER_REPORT = 500;
// A bound on what the relay holds, far above a day of real use: a fleet of 50
// accounts on 10 models fills 500 rows an hour.
const MAX_ROWS_HELD = 20_000;
const MAX_REQUESTS = 2_147_483_647;
const MODEL = /^[A-Za-z0-9._:-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const METERED: readonly CloudProvider[] = ['claude', 'codex'];

export interface TokenUsage { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null }
interface Row { provider: CloudProvider; accountId: string; model: string; hour: number; requests: number; unmeasured: number; tokens: TokenUsage }
export interface UsageFile { version: 1; watermark: number | null; rows: Row[] }
// One row as the report carries it (plan 13 "모델별 사용 묶음").
export interface WireUsageRow {
  provider: CloudProvider; accountId: string; model: string; hour: string; closed: boolean;
  requests: number; unmeasuredRequests: number;
  inputTokens: number | null; outputTokens: number | null; cacheReadTokens: number | null; cacheWriteTokens: number | null;
}
export interface UsageKey { provider: string; accountId: string; model: string; hour: string }

export const hourOf = (ms: number): number => Math.floor(ms / HOUR_MS) * HOUR_MS;
const keyOf = (provider: string, accountId: string, model: string, hour: number | string): string =>
  `${provider}\n${accountId}\n${model}\n${typeof hour === 'number' ? new Date(hour).toISOString() : hour}`;
const tokenCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const tokenField = (value: unknown): boolean => value === null || tokenCount(value);
export const meteredProvider = (provider: string): provider is CloudProvider => (METERED as readonly string[]).includes(provider);

// The id the report uses for an account: the server's for a server-managed one,
// else the one derived from the local key (managed-logins.ts cloudIdOf).
export const usageAccountId = (account: Pick<StoredAccount, 'id' | 'provider' | 'managed'>): string =>
  account.managed?.cloudId ?? cloudAccountId(account.provider as CloudProvider, account.id);

// The same ranges the server holds a row to (plan 13 rule 7). A row outside them is dropped here, not sent.
export function validWireRow(row: unknown): row is WireUsageRow {
  if (!row || typeof row !== 'object') return false;
  const r = row as Record<string, unknown>;
  const allowed = new Set(['provider', 'accountId', 'model', 'hour', 'closed', 'requests', 'unmeasuredRequests', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']);
  if (Object.keys(r).some((k) => !allowed.has(k))) return false;
  const hour = typeof r.hour === 'string' ? Date.parse(r.hour) : NaN;
  return meteredProvider(String(r.provider)) && typeof r.accountId === 'string' && UUID.test(r.accountId)
    && typeof r.model === 'string' && MODEL.test(r.model)
    && Number.isFinite(hour) && hour % HOUR_MS === 0 && new Date(hour).toISOString() === r.hour
    && typeof r.closed === 'boolean'
    && Number.isInteger(r.requests) && (r.requests as number) >= 1 && (r.requests as number) <= MAX_REQUESTS
    && Number.isInteger(r.unmeasuredRequests) && (r.unmeasuredRequests as number) >= 0 && (r.unmeasuredRequests as number) <= (r.requests as number)
    && tokenField(r.inputTokens) && tokenField(r.outputTokens) && tokenField(r.cacheReadTokens) && tokenField(r.cacheWriteTokens);
}

const add = (sum: number | null, value: number | null): number | null =>
  value === null ? sum : Math.min(Number.MAX_SAFE_INTEGER, (sum ?? 0) + value);

export class ModelUsageBook {
  private rows = new Map<string, Row>();
  // The last hour a report marked closed (plan 13 rule 1). Kept on disk: a clock
  // moved back must never put a request into an hour already sent as final.
  private watermark: number | null;
  // The watermark known to be on disk: a closed row leaves only once the one that closed it is.
  private savedWatermark: number | null;

  constructor(file?: UsageFile | null, private readonly onChange: () => void = () => {}) {
    // A damaged file never stops the relay: a value that is not an hour a Date can hold is left out.
    const anHour = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) % HOUR_MS === 0 && Math.abs(value as number) <= 8.64e15;
    this.watermark = file && anHour(file.watermark) ? file.watermark : null;
    this.savedWatermark = this.watermark;
    for (const row of Array.isArray(file?.rows) ? file!.rows : []) {
      if (!row || typeof row !== 'object' || !meteredProvider(row.provider) || typeof row.accountId !== 'string' || !UUID.test(row.accountId) || typeof row.model !== 'string' || !MODEL.test(row.model)) continue;
      if (!anHour(row.hour)) continue;
      if (!Number.isInteger(row.requests) || row.requests < 1 || !Number.isInteger(row.unmeasured) || row.unmeasured < 0 || row.unmeasured > row.requests) continue;
      const t = row.tokens ?? {};
      if (![t.input, t.output, t.cacheRead, t.cacheWrite].every(tokenField)) continue;
      this.rows.set(keyOf(row.provider, row.accountId, row.model, row.hour), { ...row, tokens: { input: t.input, output: t.output, cacheRead: t.cacheRead, cacheWrite: t.cacheWrite } });
    }
  }

  get size(): number { return this.rows.size; }

  // One request that completed with a 2xx answer. `usage` null: the answer carried
  // no token counts, so it counts as unmeasured and adds no tokens (rule 3).
  record(entry: { provider: ProviderId; accountId: string; model: string | null; completedAt: number; usage: TokenUsage | null }): boolean {
    if (!meteredProvider(entry.provider) || !UUID.test(entry.accountId) || !entry.model || !MODEL.test(entry.model)) return false;
    // Counted in the hour it ended (rule 1); never in an hour a report already sent as final.
    let hour = hourOf(entry.completedAt);
    if (this.watermark !== null && hour <= this.watermark) hour = this.watermark + HOUR_MS;
    const key = keyOf(entry.provider, entry.accountId, entry.model, hour);
    let row = this.rows.get(key);
    if (!row) {
      // Full: rows past 72 hours make room first, also when no report has run to drop them.
      if (this.rows.size >= MAX_ROWS_HELD) for (const [old, held] of this.rows) if (held.hour < entry.completedAt - KEEP_MS) this.rows.delete(old);
      if (this.rows.size >= MAX_ROWS_HELD) return false;
      row = { provider: entry.provider, accountId: entry.accountId, model: entry.model, hour, requests: 0, unmeasured: 0, tokens: { input: null, output: null, cacheRead: null, cacheWrite: null } };
      this.rows.set(key, row);
    }
    if (row.requests >= MAX_REQUESTS) return false;
    row.requests++;
    const usage = entry.usage;
    if (!usage) row.unmeasured++;
    else {
      const clean = (v: number | null): number | null => (tokenCount(v) ? v : null);
      row.tokens = {
        input: add(row.tokens.input, clean(usage.input)), output: add(row.tokens.output, clean(usage.output)),
        cacheRead: add(row.tokens.cacheRead, clean(usage.cacheRead)), cacheWrite: add(row.tokens.cacheWrite, clean(usage.cacheWrite)),
      };
    }
    this.onChange();
    return true;
  }

  // What the next report carries, oldest first (rules 4, 5, 7). An hour that ended
  // before now is closed and moves the watermark; a row the clock has not reached
  // (moved back) is held, neither sent nor dropped; a row past 72 hours or out of
  // range is dropped here.
  // Whether the watermark a collect() used is on disk (saveModelUsage marks it after a write).
  watermarkSaved(watermark: number | null): boolean { return watermark === null || (this.savedWatermark !== null && this.savedWatermark >= watermark); }
  markSaved(watermark: number | null): void { if (watermark !== null && (this.savedWatermark === null || watermark > this.savedWatermark)) this.savedWatermark = watermark; }

  collect(now: number, limit = MAX_ROWS_PER_REPORT): { rows: WireUsageRow[]; changed: boolean; watermark: number | null } {
    let changed = false;
    const current = hourOf(now); const ended = current - HOUR_MS;
    if (this.watermark === null || ended > this.watermark) { this.watermark = ended; changed = true; }
    const sendable: WireUsageRow[] = [];
    for (const [key, row] of this.rows) {
      if (row.hour < now - KEEP_MS) { this.rows.delete(key); changed = true; continue; }
      if (row.hour > current) continue;
      const wire: WireUsageRow = {
        provider: row.provider, accountId: row.accountId, model: row.model, hour: new Date(row.hour).toISOString(),
        closed: row.hour <= this.watermark, requests: row.requests, unmeasuredRequests: row.unmeasured,
        inputTokens: row.tokens.input, outputTokens: row.tokens.output, cacheReadTokens: row.tokens.cacheRead, cacheWriteTokens: row.tokens.cacheWrite,
      };
      if (!validWireRow(wire)) { this.rows.delete(key); changed = true; continue; }
      sendable.push(wire);
    }
    sendable.sort((a, b) => a.hour.localeCompare(b.hour) || a.provider.localeCompare(b.provider) || a.accountId.localeCompare(b.accountId) || a.model.localeCompare(b.model));
    if (changed) this.onChange();
    return { rows: sendable.slice(0, Math.max(0, limit)), changed, watermark: this.watermark };
  }

  // The keys the server confirmed (`modelUsageAck`). Only closed rows go: an hour
  // still open keeps counting, and its later requests must not be lost (rule 5).
  ack(keys: readonly UsageKey[]): number {
    let deleted = 0;
    for (const key of keys) {
      // Strings only: anything else (an object with its own toString, a number) names no row.
      if (!key || typeof key !== 'object' || typeof key.provider !== 'string' || typeof key.accountId !== 'string' || typeof key.model !== 'string' || typeof key.hour !== 'string') continue;
      const id = keyOf(key.provider, key.accountId, key.model, key.hour);
      const row = this.rows.get(id);
      if (!row || this.watermark === null || row.hour > this.watermark) continue;
      this.rows.delete(id); deleted++;
    }
    if (deleted) this.onChange();
    return deleted;
  }

  export(): UsageFile {
    return { version: 1, watermark: this.watermark, rows: [...this.rows.values()].map((row) => ({ ...row, tokens: { ...row.tokens } })) };
  }
}

export async function loadModelUsage(path = paths().modelUsage): Promise<UsageFile | null> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as Partial<UsageFile>;
    return value && value.version === 1 && Array.isArray(value.rows) ? { version: 1, watermark: value.watermark ?? null, rows: value.rows } : null;
  } catch { return null; }
}

export async function saveModelUsage(book: ModelUsageBook, path = paths().modelUsage): Promise<boolean> {
  const file = book.export();
  const written = await atomicWrite(path, file);
  if (written) book.markSaved(file.watermark);
  return written;
}

// The relay's control channel (runtime.ts), behind its client token: GET
// /model-usage gives the rows the next report carries, POST /model-usage/ack
// takes back the keys the server confirmed in a signed answer.
// `save` writes the book: a closed row leaves only once the watermark that closed it
// is on disk, so a relay that dies before its next save cannot count into that hour again.
export async function serveModelUsage(req: import('node:http').IncomingMessage, url: URL, book: ModelUsageBook, save: () => Promise<boolean>, now = Date.now()): Promise<{ status: number; body: unknown }> {
  if (req.method === 'GET' && url.pathname === '/model-usage') {
    const out = book.collect(now);
    // Every answer waits for the watermark its rows used to be on disk: a failed save is
    // tried again on the next ask, and an ask that came in while a save ran waits for it.
    if (!book.watermarkSaved(out.watermark) && (!await save().catch(() => false) || !book.watermarkSaved(out.watermark))) return { status: 503, body: { error: 'save_failed' } };
    return { status: 200, body: { rows: out.rows } };
  }
  if (req.method === 'POST' && url.pathname === '/model-usage/ack') {
    // A body cut off, malformed or of the wrong shape is a 400; nothing here may throw past the answer.
    try {
      const parts: Buffer[] = []; let size = 0;
      for await (const chunk of req) { size += (chunk as Buffer).length; if (size > 512 * 1024) return { status: 413, body: { error: 'too_large' } }; parts.push(Buffer.from(chunk as Buffer)); }
      const value: unknown = JSON.parse(Buffer.concat(parts).toString('utf8'));
      const rows = value && typeof value === 'object' ? (value as { rows?: unknown }).rows : undefined;
      if (!Array.isArray(rows)) return { status: 400, body: { error: 'bad_request' } };
      return { status: 200, body: { deleted: book.ack(rows as UsageKey[]) } };
    } catch { return { status: 400, body: { error: 'bad_request' } }; }
  }
  return { status: 404, body: {} };
}

// ---------------------------------------------------------------------------
// Reading the model and the token counts off one relayed request.

// The model a request names, for the two requests that run a model: Claude's
// /v1/messages (not count_tokens) and Codex's responses. Anything else is not counted.
export function meteredModel(provider: ProviderId, path: string, body: Buffer): string | null {
  if (provider === 'claude') { if (!new URL(path, 'http://localhost').pathname.endsWith('/messages')) return null; }
  else if (provider === 'codex') { if (path !== '/codex/responses') return null; }
  else return null;
  if (!body.length) return null;
  try {
    const model = (JSON.parse(body.toString('utf8')) as { model?: unknown }).model;
    return typeof model === 'string' && MODEL.test(model) ? model : null;
  } catch { return null; }
}

// One line (or one JSON answer) longer than this is not read for usage; the stream itself is untouched.
const MAX_TEXT = 8 * 1024 * 1024;

type Json = Record<string, unknown>;
const obj = (value: unknown): Json | null => (value && typeof value === 'object' && !Array.isArray(value) ? value as Json : null);
const num = (value: unknown): number | null => (tokenCount(value) ? value : null);

// Watches a relayed answer go by and keeps the last token counts it carried. It
// never changes, holds back or fails the stream: a parse error only means no usage.
export class UsageMeter {
  private readonly decoder = new TextDecoder();
  private readonly sse: boolean;
  private line = ''; private skipping = false;
  private whole: string[] = []; private wholeSize = 0; private overflow = false;
  private claude: { input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null; seen: boolean } = { input: null, output: null, cacheRead: null, cacheWrite: null, seen: false };
  private codex: TokenUsage | null = null;

  constructor(private readonly provider: CloudProvider, contentType: string | null) {
    this.sse = /text\/event-stream/i.test(contentType ?? '');
  }

  feed(chunk: Uint8Array): void {
    try {
      const text = this.decoder.decode(chunk, { stream: true });
      if (!this.sse) {
        if (this.overflow) return;
        this.wholeSize += text.length; if (this.wholeSize > MAX_TEXT) { this.overflow = true; this.whole = []; return; }
        this.whole.push(text); return;
      }
      let rest = text;
      for (;;) {
        const at = rest.indexOf('\n');
        if (at < 0) {
          if (!this.skipping) { this.line += rest; if (this.line.length > MAX_TEXT) { this.line = ''; this.skipping = true; } }
          return;
        }
        const part = rest.slice(0, at); rest = rest.slice(at + 1);
        if (this.skipping) { this.skipping = false; this.line = ''; continue; }
        this.event(this.line + part); this.line = '';
      }
    } catch { /* usage is best effort */ }
  }

  finish(): TokenUsage | null {
    try {
      if (this.sse) { if (this.line && !this.skipping) this.event(this.line); }
      else if (!this.overflow && this.whole.length) {
        const parsed = obj(JSON.parse(this.whole.join('') + this.decoder.decode()));
        if (parsed) this.answer(parsed);
      }
    } catch { /* no usage */ }
    if (this.provider === 'codex') return this.codex;
    const c = this.claude;
    return c.seen && [c.input, c.output, c.cacheRead, c.cacheWrite].some((v) => v !== null) ? { input: c.input, output: c.output, cacheRead: c.cacheRead, cacheWrite: c.cacheWrite } : null;
  }

  private event(line: string): void {
    const trimmed = line.replace(/\r$/, '');
    if (!trimmed.startsWith('data:') || !trimmed.includes('usage')) return;
    let parsed: Json | null;
    try { parsed = obj(JSON.parse(trimmed.slice(5).trim())); } catch { return; }
    if (parsed) this.answer(parsed);
  }

  // Claude: message_start carries the input and cache counts, message_delta the
  // running output count (and, on newer API versions, the input counts again).
  // A plain JSON answer has them all under `usage`. Codex: the final response
  // (`response.completed`, or a plain answer) carries `usage`, whose input count
  // includes the cached input: it is taken out so no token is counted twice (rule 3).
  private answer(json: Json): void {
    if (this.provider === 'claude') {
      const usage = obj(obj(json.message)?.usage) ?? obj(json.usage);
      if (!usage) return;
      const c = this.claude; c.seen = true;
      c.input = num(usage.input_tokens) ?? c.input; c.output = num(usage.output_tokens) ?? c.output;
      c.cacheRead = num(usage.cache_read_input_tokens) ?? c.cacheRead; c.cacheWrite = num(usage.cache_creation_input_tokens) ?? c.cacheWrite;
      return;
    }
    const usage = obj(obj(json.response)?.usage) ?? obj(json.usage);
    if (!usage) return;
    const input = num(usage.input_tokens); const cached = num(obj(usage.input_tokens_details)?.cached_tokens);
    const output = num(usage.output_tokens);
    if (input === null && output === null && cached === null) return;
    this.codex = {
      input: input === null ? null : cached === null ? input : Math.max(0, input - cached),
      output, cacheRead: cached, cacheWrite: null,
    };
  }
}

// A meter for a request worth counting, or null: a provider the cloud does not
// take, a request that names no model, or one that is not a model run.
export function startMeter(provider: ProviderId, path: string, body: Buffer, contentType: string | null): { model: string; meter: UsageMeter } | null {
  if (!meteredProvider(provider)) return null;
  const model = meteredModel(provider, path, body);
  return model ? { model, meter: new UsageMeter(provider, contentType) } : null;
}
