// Typed account events for TeamAI Cloud (plan section 13 event table, T3).
// The relay already writes a sentence per event to the activity log; a
// sentence cannot be counted or judged, so the five account events the cloud
// judges are also kept here as kind + fixed detail, nothing else: no message,
// no response body, no token. The collector (cloud.ts) reads them over the
// control port with a cursor (GET /events?after=N); they persist in state.json
// so a relay restart does not drop the ones it has not read yet.
//
// A request 401, a connection failure and a 5xx are not events: the relay
// retries those on its own and no person has anything to do (plan section 13).
import type { ServerResponse } from 'node:http';
import type { ProviderId, Signal, SignalKind, SignalState } from './types.js';

// Bounded: the collector reads every minute, so a thousand is hours of slack.
const LIMIT = 1_000;
// A window name the cloud accepts (plan D-342): length, unit, optional model code.
export const WINDOW_NAME = /^[1-9][0-9]{0,3}[mhd](_[a-z0-9]{1,16})?$/;
// Codes the cloud takes for a subscription state (security-design B-014: 24 characters).
const CODE = /^[a-z0-9_.]{1,24}$/;

// The one name for a window of this many minutes: the largest unit that
// divides it (5h, never 300m; 7d, never 168h), weeks written as days.
export function windowNameFor(minutes: number | null | undefined): string | null {
  if (!minutes || !Number.isInteger(minutes) || minutes <= 0) return null;
  const name = minutes % 1440 === 0 ? `${minutes / 1440}d` : minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`;
  return WINDOW_NAME.test(name) ? name : null;
}

// Whether a name is one the cloud accepts as it stands: the right shape, and
// the canonical unit (the server refuses 24h for 1d, D-342).
export function canonicalWindowName(name: string): boolean {
  const match = /^([0-9]+)([mhd])/.exec(name);
  if (!WINDOW_NAME.test(name) || !match) return false;
  const length = Number(match[1]);
  return !((match[2] === 'm' && length % 60 === 0) || (match[2] === 'h' && length % 24 === 0));
}

// The window a quota 429 names, as the cloud writes it, and the key the account
// keeps it under (Codex keeps primary/secondary and their span). Null when the
// response names no window: an event without one would be refused.
export function rejectedWindow(provider: ProviderId, headers: Headers, modelOnly: boolean): { name: string; key: string } | null {
  if (provider === 'claude') {
    const rejected = (name: string) => headers.get(`anthropic-ratelimit-unified-${name}-status`) === 'rejected';
    const model = [...headers].map(([key, value]) => value === 'rejected' ? /^anthropic-ratelimit-unified-(7d_[a-z0-9]+)-status$/i.exec(key)?.[1]?.toLowerCase() : undefined).find((name) => name !== undefined);
    const name = modelOnly ? model : rejected('5h') ? '5h' : rejected('7d') ? '7d' : model;
    return name && canonicalWindowName(name) ? { name, key: name } : null;
  }
  if (provider === 'codex') {
    for (const key of ['primary', 'secondary']) {
      const used = Number(headers.get(`x-codex-${key}-used-percent`));
      if (!Number.isFinite(used) || used < 100) continue;
      const name = windowNameFor(Number(headers.get(`x-codex-${key}-window-minutes`)));
      if (name) return { name, key };
    }
  }
  return null;
}

type Account = { id: string; credentialId: string };

export class SignalLog {
  private readonly state: SignalState;
  constructor(saved: SignalState | undefined, private readonly changed: () => void = () => {}, private readonly limit = LIMIT) {
    const next = Number.isSafeInteger(saved?.next) && (saved?.next ?? 0) > 0 ? saved!.next : 1;
    this.state = { next, items: Array.isArray(saved?.items) ? saved!.items.slice(-limit) : [], marks: { ...(saved?.marks ?? {}) } };
  }

  private add(kind: SignalKind, provider: ProviderId, account: Account, detail?: Signal['detail']): void {
    this.state.items.push({ id: this.state.next++, at: Date.now(), kind, provider, account: account.id, ...(detail ? { detail } : {}) });
    if (this.state.items.length > this.limit) this.state.items.splice(0, this.state.items.length - this.limit);
    this.changed();
  }

  // The token endpoint turned the refresh token down. Once per refusal: the
  // five-minute sweep retries a refused account and would repeat it all day.
  // Only 400 and 401 are refusals the cloud names; a refusal without a status
  // (no refresh token at all) is not an event.
  refused(provider: ProviderId, account: Account, status: number | undefined): void {
    if (status !== 400 && status !== 401) return;
    const key = `${account.credentialId}:refresh`;
    if (this.state.marks[key] === 'refused') return;
    this.state.marks[key] = 'refused';
    this.add('refresh.refused', provider, account, { status });
  }

  // A refresh went through for an account whose last event was a refusal.
  recovered(provider: ProviderId, account: Account): void {
    const key = `${account.credentialId}:refresh`;
    if (this.state.marks[key] !== 'refused') return;
    delete this.state.marks[key];
    this.add('refresh.recovered', provider, account);
  }

  // Upstream answered 403 for the account itself. Each one is an event: the
  // relay rests the account 30 minutes between them, and the cloud judges by
  // how often they come.
  forbidden(provider: ProviderId, account: Account): void { this.add('request.forbidden', provider, account, { status: 403 }); }

  // A window turned the request down. Once per window period: requests already
  // in flight when it filled each get the same 429. A reset within five
  // minutes of the last one is the same period (upstream's reset jitters by
  // seconds); without a reset, ten minutes stand for one.
  quota(provider: ProviderId, account: Account, window: string, resetsAt: number | null | undefined): void {
    const key = `${account.credentialId}:quota:${window}`; const last = this.state.marks[key] ?? ''; const now = Date.now();
    const same = resetsAt ? /^\d+$/.test(last) && Math.abs(Number(last) - resetsAt) <= 5 * 60_000 : last.startsWith('t') && now - Number(last.slice(1)) < 10 * 60_000;
    if (same) return;
    this.state.marks[key] = resetsAt ? String(resetsAt) : `t${now}`;
    this.add('quota.rejected', provider, account, { window, status: 429 });
  }

  // The profile's subscription status, when it differs from the last one sent.
  subscription(provider: ProviderId, account: Account, status: string | null | undefined): void {
    const code = status?.toLowerCase();
    if (!code || !CODE.test(code)) return;
    const key = `${account.credentialId}:subscription`;
    if (this.state.marks[key] === code) return;
    this.state.marks[key] = code;
    this.add('subscription.changed', provider, account, { code });
  }

  // Events after the cursor, oldest first. `next` is the last id handed out,
  // so a reader that finds it below its cursor knows the log was reset.
  after(cursor: number, max = 500): { next: number; events: Signal[] } {
    return { next: this.state.next - 1, events: this.state.items.filter((item) => item.id > cursor).slice(0, max) };
  }

  export(): SignalState { return { next: this.state.next, items: [...this.state.items], marks: { ...this.state.marks } }; }
}

// GET /events on the control port: the caller has checked the client token.
export function serveSignals(url: URL, res: ServerResponse, log: SignalLog): void {
  const cursor = Number(url.searchParams.get('after') ?? '0');
  if (!Number.isSafeInteger(cursor) || cursor < 0) { res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'after must be a whole number' })); return; }
  const { next, events } = log.after(cursor);
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ next, events: events.map((event) => ({ ...event, at: new Date(event.at).toISOString() })) }));
}
