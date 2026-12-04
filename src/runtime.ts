import { processCommandLine, startedBy } from './process-identity.js';
import { writeFile, readFile, rm, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { Server } from 'node:http';
import { AccountPool } from './account-pool.js';
import { createProxy, secureEqual } from './proxy.js';
import { createServer } from 'node:http';
import { providers } from './providers.js';
import { appendLog, defaultConfig, dropManagedAccount, duplicateOfKept, finishUpload, loadConfig, loadCredentials, loadState, paths, providerPort, pruneManagedLeftovers, putManagedAccount, readCredentialsText, removeAccountForCloud, saveCredentialsIfUnchanged, saveState, stillHandingOver } from './storage.js';
import { PROVIDER_IDS, type OAuthCredential, type PersistedState, type ProviderId, type RefreshSweep, type TeamAIConfig } from './types.js';
import { buildUsageReport, requestUrl, serveUsage } from './usage.js';
import { serveSignals, SignalLog } from './signals.js';
import { loadModelUsage, ModelUsageBook, saveModelUsage, serveModelUsage } from './model-usage.js';
import { packageVersion, SERVER_VERSION } from './version.js';
import { moveOrganizationKeyed, sameAsManagedNow } from './rekey.js';

// How long a stopping server waits for in-flight responses before cutting them.
const DRAIN_MS = 5_000;
// How long one save may take before the next is allowed to start, and how long
// a stopping server waits on saves. A save normally takes milliseconds; one
// stuck behind a saturated thread pool (see threadpool.ts) used to hold every
// later save, and the shutdown that awaits them, indefinitely (2026-10-22).
const SAVE_TIMEOUT_MS = 30_000;
const SHUTDOWN_SAVE_MS = 5_000;
// Retry spacing for a token endpoint that did not answer (see runServer).
const QUICK_RETRY_MIN_MS = 30_000;
const QUICK_RETRY_MAX_MS = 4 * 60_000;
// How many notices state.json keeps, and which relay lines count as one.
const NOTICE_LIMIT = 100;
// An organization refusing OAuth is kept with them: it needs the user (billing), not a retry.
const REFRESH_FAILURE = /auth refresh (unreachable|refused)| blocked: organization refuses OAuth/;

// Wait for work, but no longer than ms. The work keeps running past the
// deadline; whoever waits simply stops waiting. Failures are logged, not
// thrown, so one bad save cannot break the chain behind it.
function bounded(work: Promise<unknown>, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { console.log(`[TeamAI] save still pending after ${ms}ms; moving on`); resolve(); }, ms); timer.unref();
    work.catch((error) => console.log(`[TeamAI] save failed: ${(error as Error).message}`)).finally(() => { clearTimeout(timer); resolve(); });
  });
}

export function listenersHealthy(servers: Array<Pick<Server, 'listening'>>): boolean { return servers.length > 1 && servers.every((server) => server.listening); }

// Ports this provider should still answer on besides the configured one:
// whatever the user listed in proxy.legacyPorts, plus the built-in default,
// which is the port every session started before the config was edited was
// handed. Deduplicated, and never the live port itself.
export function legacyPorts(config: TeamAIConfig, id: ProviderId): number[] {
  const current = providerPort(config.proxy, id);
  const fallback = defaultConfig().proxy;
  const declared = config.proxy.legacyPorts?.[id] ?? [];
  const builtIn = providerPort(fallback, id);
  return [...new Set([...declared, builtIn])].filter((p) => Number.isInteger(p) && p > 0 && p !== current);
}

// Whether the relay has anything to serve: an account that has its credential,
// the same test AccountPool applies to build its pool. With none, runServer
// stops at once with "No accounts configured". The login file is read without
// a schema check, so anything but an object (a file holding null) has none.
export function hasServableAccount(accounts: TeamAIConfig['accounts'], credentials: Record<string, OAuthCredential> | null | undefined): boolean {
  if (!credentials || typeof credentials !== 'object') return false;
  return accounts.some((account) => PROVIDER_IDS.includes(account.provider) && Boolean(credentials[account.credentialId]));
}

export async function runServer(): Promise<void> {
  // A server-managed account forgotten while no relay ran left its access token behind (4.18.8).
  await pruneManagedLeftovers().catch(() => 0);
  const config = await loadConfig(); const credentials = await loadCredentials(); const state = await loadState();
  const pools = PROVIDER_IDS.map((id) => new AccountPool(providers[id], config.accounts, credentials, state, config.switchThreshold, config.maxConcurrentPerAccount, config.fableReserveThreshold ?? 0.8));
  // A PC linked to TeamAI Cloud starts with none: its company accounts arrive from the server through
  // this relay (POST /managed), so a member who signed in to nothing still gets them.
  if (pools.every((p) => p.accounts.length === 0) && !(await cloudLinked())) throw new Error('No accounts configured');
  // (a linked PC also opens its Claude and Codex listeners below with no account in them)
  let saveTimer: NodeJS.Timeout | null = null; let saving = Promise.resolve(); const events = [...(state.events || [])].slice(-200); const notices = [...(state.notices || [])].slice(-NOTICE_LIMIT);
  // Typed account events for TeamAI Cloud, saved with the state; recording one
  // schedules a save (persist is declared below and only called once requests flow).
  const signals = new SignalLog(state.signals, () => persist());
  for (const pool of pools) pool.signals = signals;
  // Requests and tokens per account and model for TeamAI Cloud, in a file of their own (model-usage.ts):
  // saved a few seconds after a change, and once more on the way out.
  let usageTimer: NodeJS.Timeout | null = null; let usageSaving: Promise<unknown> = Promise.resolve();
  const saveUsageNow = (): Promise<boolean> => {
    const run = usageSaving.then(() => saveModelUsage(usageBook).catch((error: Error) => { console.log(`[TeamAI] model usage unwritable: ${error.message}`); return false; }));
    usageSaving = run; return run;
  };
  const saveUsageSoon = (): void => { if (usageTimer) return; usageTimer = setTimeout(() => { usageTimer = null; void saveUsageNow(); }, 5_000); usageTimer.unref(); };
  const usageBook = new ModelUsageBook(await loadModelUsage(), () => saveUsageSoon());
  for (const pool of pools) pool.modelUsage = usageBook;
  // Every save first adopts any credential the TUI wrote since (a re-login),
  // then writes memory back — so a fresh token is picked up within a save
  // interval instead of being overwritten by the stale one it replaced.
  // The credentials write is conditional on the file still reading as it did at
  // the start: a save delayed past a re-login otherwise wrote the token that
  // re-login replaced back over it (2026-10-22). On a mismatch nothing is
  // written and the save runs again, adopting the new token first. A save that
  // outlived its timeout is also superseded by any later one (the generation),
  // so it can land neither file with what memory held minutes ago.
  // Every event also lands in the activity log on disk (events.log, rotated),
  // which outlives a busy afternoon: the 200-entry ring was four minutes deep
  // when a blip had to be traced.
  const pendingLog: string[] = [];
  let saveGeneration = 0;
  // A save takes its turn with the pool updates (/sync, POST /managed): none falls between a server
  // login landing in memory and its files, so none can adopt or write the token it replaces.
  const persistNow = (): Promise<boolean> => poolTurn(saveNow);
  const saveNow = async (): Promise<boolean> => {
    const generation = ++saveGeneration; const current = (): boolean => generation === saveGeneration;
    const snapshot = await readCredentialsText(); const updated = (snapshot ? JSON.parse(snapshot) : {}) as Record<string, OAuthCredential>;
    const adopted = pools.reduce((n, p) => n + p.adoptCredentials(updated), 0); if (adopted) record(`Adopted ${adopted} re-logged credential(s)`, true);
    const next: PersistedState = { version: 1, accounts: {}, events, notices, signals: signals.export() }; pools.forEach((p) => p.exportState(next)); for (const p of pools) for (const a of p.accounts) if (!a.draining) updated[a.credentialId] = a.managed && !a.managed.uploading ? { ...a.credential, refreshToken: null } : a.credential;
    const lines = pendingLog.splice(0);
    const [, written] = await Promise.all([saveState(next, async () => current()), saveCredentialsIfUnchanged(updated, snapshot, current), appendLog(paths().events, lines).catch((error: Error) => console.log(`[TeamAI] activity log unwritable: ${error.message}`))]);
    if (!written && current()) persist('Credentials changed on disk during a save; saving again', true);
    return written;
  };
  // A notice also goes to `notices`, which request lines never reach, so a
  // token failure can still be read back (`teamai status`) hours later.
  const record = (message: string, notice: boolean): void => {
    const entry = { at: Date.now(), message };
    events.push(entry); if (events.length > 200) events.splice(0, events.length - 200);
    pendingLog.push(`${new Date(entry.at).toISOString()} ${message}`);
    if (notice) { notices.push(entry); if (notices.length > NOTICE_LIMIT) notices.splice(0, notices.length - NOTICE_LIMIT); }
  };
  const persist = (event?: string, notice = false): void => { if (event) record(event, notice); if (saveTimer) return; saveTimer = setTimeout(() => { saveTimer = null; saving = saving.then(() => bounded(persistNow(), SAVE_TIMEOUT_MS)); }, 25); };
  // A token endpoint that did not answer is retried sooner than the sweep:
  // 30s, then doubling to 4 min, back to 30s once it answers. Only accounts
  // benched that way are retried; a refused token waits for the sweep. Armed
  // by a sweep that met one and by a request whose 401 refresh did.
  let quickDelay = QUICK_RETRY_MIN_MS; let quickTimer: NodeJS.Timeout | null = null; let quickDueAt = 0;
  const armQuickRetry = (): number => {
    if (quickTimer) return quickDueAt;
    quickDueAt = Date.now() + quickDelay;
    quickTimer = setTimeout(() => { quickTimer = null; void retryUnreachable(); }, quickDelay); quickTimer.unref();
    quickDelay = Math.min(quickDelay * 2, QUICK_RETRY_MAX_MS);
    return quickDueAt;
  };
  // An account's outcome becomes a notice only when it changes, so a long
  // outage leaves one "unreachable" line per account rather than one per retry
  // pushing the rest — a refusal that does need a re-login — out of the log.
  const lastOutcome = new Map<string, string>();
  const report = (results: RefreshSweep[]): void => {
    // A sweep that found another one running did nothing and says nothing,
    // least of all that the network is back.
    if (results.every((r) => r.skipped)) return;
    const unreachable = results.reduce((a, r) => a + r.unreachable, 0);
    if (!unreachable) quickDelay = QUICK_RETRY_MIN_MS;
    const dueAt = unreachable ? armQuickRetry() : 0;
    const retryIn = Math.max(1, Math.round((dueAt - Date.now()) / 1000));
    for (const outcome of results.flatMap((r) => r.outcomes)) {
      const changed = lastOutcome.get(outcome.label) !== outcome.kind; lastOutcome.set(outcome.label, outcome.kind);
      const suffix = outcome.kind === 'unreachable' ? ` — retrying in ${retryIn < 60 ? `${retryIn}s` : AccountPool.formatDuration(retryIn * 1000)}` : outcome.kind === 'refused' ? ' — re-login needed' : '';
      persist(`${outcome.label}: ${outcome.message.replace(/; retrying$/, '')}${suffix}`, changed);
    }
    const routine = results.reduce((a, r) => a + r.healed, 0) - results.reduce((a, r) => a + r.outcomes.filter((o) => o.kind === 'healed').length, 0);
    if (routine) persist(`Refreshed ${routine} lapsing token(s)`);
    persist();
  };
  const retryUnreachable = async (): Promise<void> => report(await Promise.all(pools.map((pool) => pool.refreshLapsed({ onlyUnreachable: true }))));
  // Request lines stay out of the notices, except a failed token refresh; one
  // the network swallowed also starts the quick retry.
  const relayEvent = (event?: string): void => {
    const refreshFailed = event !== undefined && REFRESH_FAILURE.test(event);
    if (refreshFailed && event.includes('unreachable')) armQuickRetry();
    persist(event, refreshFailed);
  };
  const servers: Server[] = [];
  // Company accounts arrive through POST /managed while the relay runs, so a linked PC listens for
  // Claude and Codex from the start, with or without an account yet.
  const linked = await cloudLinked();
  for (const pool of pools) {
    if (!pool.accounts.length && !(linked && (pool.provider.id === 'claude' || pool.provider.id === 'codex'))) continue;
    const port = providerPort(config.proxy, pool.provider.id);
    const server = createProxy(pool, config.proxy.clientToken, relayEvent, () => pool.totalCapacity()); servers.push(server);
    await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, config.proxy.host, () => { server.removeListener('error', reject); resolve(); }); });
    // Past startup, a socket-level error must never end the process: the relay
    // is the only route its clients have, and killing it over one bad socket
    // strands every open session with connection refused.
    server.on('error', (error) => console.log(`[TeamAI] ${pool.provider.label} proxy error: ${error.message}`));
    console.log(`[TeamAI] ${pool.provider.label} proxy: http://${config.proxy.host}:${port}`);

    // Also answer on ports this provider used before. A client is handed its
    // base URL through the environment when it starts (cli.ts), and a running
    // process cannot be told about a new one — so changing a port in config
    // strands every session already open, permanently, with connection refused.
    // Keeping the old port alive is what makes a port change survivable.
    // Failures here are not fatal: a port taken by something else just means
    // that one legacy address is unavailable, not that the proxy cannot serve.
    for (const legacy of legacyPorts(config, pool.provider.id)) {
      const alias = createProxy(pool, config.proxy.clientToken, relayEvent, () => pool.totalCapacity());
      try {
        await new Promise<void>((resolve, reject) => { alias.once('error', reject); alias.listen(legacy, config.proxy.host, () => { alias.removeListener('error', reject); resolve(); }); });
        servers.push(alias);
        console.log(`[TeamAI] ${pool.provider.label} proxy (legacy): http://${config.proxy.host}:${legacy}`);
      } catch (error) {
        // The port is taken (often by an older instance of this very proxy).
        // Close the half-built server rather than leaving it attached: an
        // abandoned one keeps an 'error' listener on a live handle, and the
        // next error it emits is unhandled — which takes down the process that
        // is still serving the main port, and looks to clients exactly like the
        // connection refused this feature exists to prevent.
        alias.close();
        alias.removeAllListeners();
        console.log(`[TeamAI] ${pool.provider.label} legacy port ${legacy} unavailable: ${(error as Error).message}`);
      }
    }
  }
  // Periodic warm-up. First every account whose figures are older than half a
  // tick is re-read from the usage endpoint, which spends no quota — so usage
  // run up outside this proxy shows without pressing R, and no reading is ever
  // much older than one tick. Accounts live traffic keeps fresh are skipped.
  // Then anything still unmeasured (the endpoint failed, or the provider has
  // none) is probed, which does spend quota and so is kept to that remainder.
  const warmupIntervalMs = config.warmupIntervalMs ?? 5 * 60_000;
  if (warmupIntervalMs > 0) {
    const runWarmup = async (): Promise<void> => {
      const swept = pools.reduce((total, pool) => total + pool.sweepExpired(), 0);
      const refreshed = (await Promise.all(pools.map((pool) => pool.refreshUsage(warmupIntervalMs / 2)))).reduce((a, b) => a + b.size, 0);
      const measured = (await Promise.all(pools.map((pool) => pool.warmup().catch(() => 0)))).reduce((a, b) => a + b, 0);
      if (measured) persist(`Warm-up measured ${measured} account(s)${swept ? ` after ${swept} window reset(s)` : ''}`);
      else if (swept) persist(`${swept} quota window(s) reset`);
      else if (refreshed) persist();
    };
    const warmupTimer = setInterval(() => void runWarmup(), warmupIntervalMs);
    warmupTimer.unref();
    setTimeout(() => void runWarmup(), 5_000).unref();
  }

  const refreshProfiles = async (): Promise<void> => { const count = (await Promise.all(pools.map((pool) => pool.refreshProfiles()))).reduce((a, b) => a + b, 0); if (count) persist(`Refreshed subscription status for ${count} account(s)`, true); };
  void refreshProfiles(); const profileTimer = setInterval(() => void refreshProfiles(), 6 * 60 * 60_000); profileTimer.unref();
  // Token keep-alive: refresh idle accounts' lapsing tokens so a chain that
  // never rotates does not get invalidated upstream. Runs once now and every
  // five minutes; the sweep itself is sequential to avoid a token-endpoint burst.
  // The sweep always schedules a save, even with nothing to report, so an idle
  // fleet still adopts a re-login (see persistNow) within five minutes.
  const refreshLapsed = async (): Promise<void> => report(await Promise.all(pools.map((pool) => pool.refreshLapsed())));
  setImmediate(() => void refreshLapsed()); const lapsedTimer = setInterval(() => void refreshLapsed(), 5 * 60_000); lapsedTimer.unref();
  // Local control channel: the TUI runs in a separate process, so a fleet-wide
  // quota re-measure (R) has to reach the pools living here. Bound to the proxy
  // host and gated by the same client token as the proxies.
  // The shutdown below, once it exists: POST /stop-if-idle runs it, with the exit code to end on. Null while the relay is still starting.
  let stopIdle: ((code: number) => void) | null = null;
  const control = createServer(async (req, res) => {
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, '') || '';
    if (!secureEqual(token, config.proxy.clientToken)) { res.writeHead(401).end('{}'); return; }
    if (req.url === '/health') {
      const healthy = listenersHealthy(servers);
      res.writeHead(healthy ? 200 : 503, { 'content-type': 'application/json' });
      // version: the build this process runs, so doctor and `teamai update` can tell a relay that outlived an update (restart.ts).
      res.end(JSON.stringify({ status: healthy ? 'ok' : 'degraded', pid: process.pid, version: await packageVersion() }));
      return;
    }
    // Read-only usage report for other sessions and scripts. Answered before
    // the /probe branch: it must not sync the fleet or spend a probe.
    const url = requestUrl(req);
    if (!url) { res.writeHead(400).end('{}'); return; }
    if (req.method === 'GET' && url.pathname === '/usage') {
      await serveUsage(url, res, async (level) => {
        const snapshot: PersistedState = { version: 1, accounts: {} }; pools.forEach((p) => p.exportState(snapshot));
        // Labels, enabled flags and the switch threshold can change under a
        // running server (the TUI edits config.json), so read them fresh.
        return buildUsageReport(await loadConfig(), snapshot, { source: 'live', level, live: pools.flatMap((p) => p.liveStatus()), tokens: pools.flatMap((p) => p.tokenTimes()) });
      });
      return;
    }
    // A server-managed company account's token (4.18.8): the collector hands each access token the
    // server gives this PC to the relay, which alone writes credentials.json, or tells it to forget one.
    if (req.method === 'POST' && url.pathname === '/managed') {
      const answer = await landManaged(pools, req).catch((error: Error) => ({ status: 500, body: { error: 'failed' }, note: `POST /managed failed: ${error.message}` }));
      if (answer.status === 200) { await persistNow().catch((error: Error) => console.log(`[TeamAI] save after POST /managed failed: ${error.message}`)); persist(answer.note, true); }
      res.writeHead(answer.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(answer.body));
      return;
    }
    // Typed account events for the TeamAI Cloud collector, after its cursor (signals.ts).
    if (req.method === 'GET' && url.pathname === '/events') { serveSignals(url, res, signals); return; }
    // Requests and tokens per account and model for the collector's report, and the keys it confirmed (model-usage.ts).
    if (url.pathname === '/model-usage' || url.pathname === '/model-usage/ack') {
      const answer = await serveModelUsage(req, url, usageBook, saveUsageNow).catch(() => ({ status: 500, body: { error: 'failed' } }));
      res.writeHead(answer.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(answer.body));
      return;
    }
    // Re-read the fleet from config.json without measuring anything: the cloud
    // collector flips `enabled` the way `teamai disable` does and asks the pools
    // to take it now, then checks the answer to see that they did. /probe would
    // do the same sync but also re-measure, which can spend quota.
    if (req.method === 'POST' && url.pathname === '/sync') {
      const result = await syncPools(pools);
      if (result.added || result.removed) persist(`Fleet updated: ${result.added} added, ${result.removed} removed`, true);
      // An account handed over to TeamAI Cloud (`teamai cloud upload`) stops renewing at this sync; a
      // renewal already under way lands first and is on disk before the answer, so the refresh token
      // the upload reads next is the last one this relay will ever hold (4.18.7, 4.18.8).
      // The upload reads that refresh token from disk after this answer, so a save that did not land
      // answers 503: the upload then stops before sending anything.
      if (await Promise.all(pools.map((p) => p.settleManagedRefreshes())).then((held) => held.some(Boolean))) {
        let saved = false;
        for (let attempt = 0; attempt < 3 && !saved; attempt++) saved = await persistNow().catch((error: Error) => { console.log(`[TeamAI] save after POST /sync failed: ${error.message}`); return false; });
        if (!saved) { res.writeHead(503, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify({ error: 'save_failed' })); return; }
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(result));
      return;
    }
    // Stop, but only when no request is being relayed (`teamai update` restarting a relay on an old build,
    // restart.ts). The count is every response the proxies have not closed yet, body upload, retry waits and
    // a slow client's read included, not the per-account figure /usage shows. The look and the stop are one
    // synchronous step: nothing can be admitted between them, and a request that arrives after the answer
    // gets a retryable 503 instead of being cut. Token refreshes count too: none may be under way, and none
    // starts afterwards. The stop itself is the SIGTERM one, unchanged: it drains and saves. ?supervisor=exit ends on SUPERVISOR_EXIT_CODE, which tells the
    // supervisor that started this relay to end too rather than start the next one (supervisor.ts).
    if (req.method === 'POST' && url.pathname === '/stop-if-idle') {
      const stop = stopIdle; const code = url.searchParams.get('supervisor') === 'exit' ? SUPERVISOR_EXIT_CODE : 0;
      // The caller names the relay it looked at; a relay that replaced it meanwhile is not the one it meant.
      if (url.searchParams.get('pid') !== String(process.pid)) { res.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ stopped: false, pid: process.pid })); return; }
      const answer = stopIfIdle(pools, stop ? () => stop(code) : null);
      res.writeHead(answer.status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(answer.body));
      answer.then?.();
      return;
    }
    if (!req.url?.startsWith('/probe')) { res.writeHead(404).end('{}'); return; }
    // Pick up accounts added or removed by the TUI (a separate process) before
    // measuring, so `R` reflects the current fleet without a server restart.
    const { added, removed } = await syncPools(pools); const changes = { added, removed };
    if (changes.added || changes.removed) {
      persist(`Fleet updated: ${changes.added} added, ${changes.removed} removed`, true);
    }
    // Subscription status is re-read alongside: it otherwise moves only every
    // six hours, so a bill paid a minute ago kept showing past_due after R.
    // This is also what fills a just-added account's plan.
    const [results, profiles] = await Promise.all([
      Promise.all(pools.filter((p) => p.accounts.length).map((p) => p.probeAll())),
      Promise.all(pools.map((p) => p.refreshProfiles().catch(() => 0))).then((counts) => counts.reduce((a, b) => a + b, 0)),
    ]);
    const total = results.reduce((acc, r) => ({ targets: acc.targets + r.targets, measured: acc.measured + r.measured }), { targets: 0, measured: 0 });
    const ready = total.measured > 0 || pools.some((p) => p.hasProbe());
    if (total.targets) persist(`Quota re-measure: ${total.measured}/${total.targets} account(s)${profiles ? `, subscription status refreshed for ${profiles}` : ''}`);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ...total, profiles, ready, ...changes }));
  });
  await new Promise<void>((resolve, reject) => { control.once('error', reject); control.listen(config.proxy.controlPort ?? config.proxy.claudePort + 100, config.proxy.host, () => { control.removeListener('error', reject); resolve(); }); });
  servers.push(control);

  const serverPath = paths().server; await mkdir(dirname(serverPath), { recursive: true }); await writeFile(serverPath, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), { mode: 0o600 });
  // close() stops listening at once but resolves only when every in-flight
  // response has ended. One long streaming turn held that open for minutes
  // while every other session got connection refused, because the supervisor
  // will not start a replacement until this process exits. Give drains a
  // moment, then cut what is left: the cut client retries, the rest reconnect
  // to the new process seconds later.
  const shutdown = async (code = 0): Promise<void> => {
    clearInterval(profileTimer); clearInterval(lapsedTimer); if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    const drained = Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
    await Promise.race([drained, new Promise<void>((resolve) => setTimeout(resolve, DRAIN_MS).unref())]);
    servers.forEach((server) => server.closeAllConnections());
    // The last save carries tokens refreshed in memory, which upstream will not
    // honour twice — so a re-login landing mid-save gets a few more tries here
    // rather than the deferred retry a running server would make.
    await drained; await bounded(saving, SHUTDOWN_SAVE_MS);
    const finalSave = async (): Promise<void> => { for (let attempt = 0; attempt < 3 && !await persistNow(); attempt++); };
    if (usageTimer) { clearTimeout(usageTimer); usageTimer = null; }
    await bounded(Promise.all([finalSave(), saveUsageNow()]), SHUTDOWN_SAVE_MS); await releaseServerFile(serverPath); process.exit(code);
  };
  // Run once, whoever asks first: a signal, or /stop-if-idle followed by the supervisor's own SIGTERM.
  let stopped: Promise<void> | null = null;
  const stopOnce = (code = 0): void => { stopped ??= shutdown(code); };
  stopIdle = stopOnce;
  process.on('SIGINT', () => stopOnce()); process.on('SIGTERM', () => stopOnce());
}

// The exit code of a relay that stopped because `teamai update` asked it to and wants its supervisor gone
// with it (EX_TEMPFAIL: nothing failed, come back later). A supervisor that sees it ends instead of starting
// the next relay, so whatever starts supervisors (launchd, Windows' sign-in task) starts the new build.
export const SUPERVISOR_EXIT_CODE = 75;

// POST /stop-if-idle, as one synchronous step: the count of requests admitted and not finished, and when it
// is 0, the mark that makes the proxies refuse what arrives next. `then` starts the stop once the answer is written.
// A relay still starting (no stop to run yet) answers 503 and changes nothing.
export function stopIfIdle(pools: Array<Pick<AccountPool, 'openResponses' | 'stopping' | 'refreshesUnderWay'>>, stop: (() => void) | null): { status: number; body: Record<string, unknown>; then?: () => void } {
  if (!stop) return { status: 503, body: { stopped: false, starting: true } };
  // Every response not yet closed: a request still uploading, waiting on a retry, streaming, or answered but not yet read by a slow client.
  const inflight = pools.reduce((sum, pool) => sum + pool.openResponses, 0);
  // A token refresh under way is work too: upstream may already have rotated the token, and the answer has
  // to land and be saved. The relay does not stop around it; the caller asks again later. Once the pools are
  // marked, nothing starts another refresh (no request is admitted, the sweep takes no further account).
  const refreshing = pools.reduce((sum, pool) => sum + pool.refreshesUnderWay, 0);
  if (inflight > 0 || refreshing > 0) return { status: 200, body: { stopped: false, inflight, refreshing, pid: process.pid } };
  for (const pool of pools) pool.stopping = true;
  return { status: 200, body: { stopped: true, inflight: 0, pid: process.pid }, then: stop };
}

// POST /sync: take config.json and credentials.json into the pools without
// measuring anything, and answer with what each pool now holds, so the caller
// can see an account it switched off is off where routing looks.
// One update at a time, each reading the files in its own turn: a /probe that
// read config.json before a /sync applied a block would otherwise apply its older
// read afterwards and turn the account back on.
let poolUpdate: Promise<unknown> = Promise.resolve();
// `managed` says the relay took an account as server-managed or as being handed over: a relay older
// than server-managed logins leaves it out, and `teamai cloud upload` refuses to go on without it.
type PoolSync = { added: number; removed: number; accounts: Array<{ provider: ProviderId; id: string; enabled: boolean; managed?: 'uploading' | 'server' }> };
export function syncPools(pools: AccountPool[]): Promise<PoolSync> { return poolTurn(() => applyFiles(pools)); }
function poolTurn<T>(fn: () => Promise<T>): Promise<T> {
  const turn = poolUpdate.then(fn);
  poolUpdate = turn.catch(() => undefined);
  return turn;
}
// POST /managed in one turn: memory, files, then the pools take the files, with no other update between.
function landManaged(pools: AccountPool[], req: import('node:http').IncomingMessage): Promise<{ status: number; body: unknown; note: string }> {
  return poolTurn(async () => {
    // If the files cannot be written, memory goes back as it was: a refused landing changes nothing.
    const undo: Array<() => void> = [];
    let answer: Awaited<ReturnType<typeof serveManaged>>;
    try {
      answer = await serveManaged(req, async (credentialId, change) => { for (const pool of pools) { const back = await pool.takeManagedSettled(credentialId, change); if (back) undo.push(back); } }, (credentialId) => pools.some((pool) => pool.isRefreshing(credentialId)),
        async (credentialId) => { for (const pool of pools) { const back = await pool.holdForRemovalSettled(credentialId); if (back) undo.push(back); } });
    }
    catch (error) { for (const back of undo) back(); throw error; }
    if (answer.status !== 200) { for (const back of undo) back(); return answer; }
    await applyFiles(pools);
    return answer;
  });
}

async function applyFiles(pools: AccountPool[]): Promise<PoolSync> {
  const [latestConfig, latestCredentials] = await Promise.all([loadConfig(), loadCredentials()]);
  const changes = pools.map((p) => p.sync(latestConfig.accounts, latestCredentials)).reduce((a, b) => ({ added: a.added + b.added, removed: a.removed + b.removed }), { added: 0, removed: 0 });
  return { ...changes, accounts: pools.flatMap((p) => p.accounts.map((a) => ({ provider: p.provider.id, id: a.id, enabled: a.enabled, ...(a.managed ? { managed: a.managed.uploading ? 'uploading' as const : 'server' as const } : {}) }))) };
}

// Remove server.json only while it still names this process. A restart lets the
// replacement bind and write its own server.json while this one is still
// draining; deleting unconditionally erased the live server's record, so every
// launcher took the relay for stopped and died on EADDRINUSE (2026-10-15).
// `teamai stop` passes the pid it killed: a killed server never gets here.
export async function releaseServerFile(serverPath: string, pid = process.pid): Promise<void> {
  try { const value = JSON.parse(await readFile(serverPath, 'utf8')) as { pid?: number }; if (value.pid !== pid) return; } catch { return; }
  await rm(serverPath, { force: true });
}
export async function recordedServerPid(): Promise<number | null> {
  try {
    const value = JSON.parse(await readFile(paths().server, 'utf8')) as { pid?: number };
    if (!value.pid) return null;
    process.kill(value.pid, 0);
    return value.pid;
  } catch { return null; }
}

export async function probeServer(config: TeamAIConfig, expectedPid?: number, timeoutMs = 1_000): Promise<boolean> {
  try {
    const port = config.proxy.controlPort ?? config.proxy.claudePort + 100;
    const response = await fetch(`http://${config.proxy.host}:${port}/health`, {
      headers: { authorization: `Bearer ${config.proxy.clientToken}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return false;
    const value = await response.json() as { status?: unknown; pid?: unknown };
    return value.status === 'ok' && Number.isInteger(value.pid) && (expectedPid === undefined || value.pid === expectedPid);
  } catch { return false; }
}

export async function runningPid(): Promise<number | null> {
  const pid = await recordedServerPid();
  if (!pid) return null;
  try { return await probeServer(await loadConfig(), pid) ? pid : null; } catch { return null; }
}

// The pid an authenticated /health answer names, healthy or degraded (503); null when nothing answers.
async function healthPid(config: TeamAIConfig, timeoutMs = 1_000): Promise<number | null> {
  try {
    const port = config.proxy.controlPort ?? config.proxy.claudePort + 100;
    const response = await fetch(`http://${config.proxy.host}:${port}/health`, { headers: { authorization: `Bearer ${config.proxy.clientToken}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (response.status !== 200 && response.status !== 503) return null;
    const value = await response.json() as { pid?: unknown };
    return Number.isInteger(value.pid) ? value.pid as number : null;
  } catch { return null; }
}

// The relay that answers authenticated /health, healthy or degraded, and the build it names. A relay from before
// builds were named answers without one (null): it is older than any build that can ask.
export async function runningRelayBuild(timeoutMs = 1_000): Promise<{ pid: number; version: string | null } | null> {
  try {
    const config = await loadConfig();
    const port = config.proxy.controlPort ?? config.proxy.claudePort + 100;
    const response = await fetch(`http://${config.proxy.host}:${port}/health`, { headers: { authorization: `Bearer ${config.proxy.clientToken}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (response.status !== 200 && response.status !== 503) return null;
    const value = await response.json() as { pid?: unknown; version?: unknown };
    if (!Number.isInteger(value.pid)) return null;
    return { pid: value.pid as number, version: typeof value.version === 'string' && SERVER_VERSION.test(value.version) ? value.version : null };
  } catch { return null; }
}

// Every relay server is `node <...>/dist/src/cli.js server` (a launcher, the
// TUI, the supervisor, a LaunchAgent) or `node <bin>/teamai server` (by hand
// through the npm link).
export function isServerCommandLine(line: string | null): boolean {
  return line !== null && /(?:^|[\s"'\\/])(?:dist[\\/]src[\\/]cli\.js|teamai(?:\.js)?)["']?\s+server(?:\s|$)/.test(line);
}

// Whether a pid recorded in server.json is this relay, before anything signals
// it. A server that answers names itself through authenticated /health. A hung
// one answers nothing: then it is ours if it started before it wrote server.json
// (however it was launched: `teamai server`, a launcher, a LaunchAgent), and for
// a record without a timestamp, if its command line is the relay server's. A pid
// the OS handed to another program after the server died is none of these.
export async function ownsServerPid(pid: number, config?: TeamAIConfig): Promise<boolean> {
  try { if (await healthPid(config ?? await loadConfig()) === pid) return true; } catch { /* unreadable config: judge by the record */ }
  let recordedAt: unknown;
  try { const value = JSON.parse(await readFile(paths().server, 'utf8')) as { pid?: unknown; startedAt?: unknown }; if (value.pid === pid) recordedAt = value.startedAt; } catch { /* no record */ }
  const started = startedBy(pid, recordedAt);
  return started ?? isServerCommandLine(processCommandLine(pid));
}

// POST /managed: { action: 'put', provider, accountKey, label, version, serverId, cloudId, expiresAt,
// credential }, { action: 'drop', credentialId }, or { action: 'handed', credentialId, version,
// serverId, cloudId } from `teamai cloud upload` once the server took the login, or { action: 'remove',
// credentialId } for an account the access answer's `remove` names, or { action: 'remove-copy',
// credentialId } for an old Codex record of an account the server manages, or { action: 'rekey',
// credentialId } for an organization-keyed Codex record to move (both rekey.ts), or { action:
// 'remove-duplicate', credentialId, keep, serverId } for a second server-managed record of one server
// account (managed-logins.ts). The values are checked
// here, not trusted: the body comes from the collector or the upload, which got them from a signed
// server answer, but a shape is cheap to check. `land` updates the pools' memory before the files;
// `renewing` says whether a pool is renewing an account's token now; `leave` stops the pools renewing an
// account about to be removed and waits out a renewal under way.
type Landing = (credentialId: string, change: { accessToken?: string; expiresAt?: number | null; managed: NonNullable<import('./types.js').StoredAccount['managed']> }) => Promise<void>;
export async function serveManaged(req: import('node:http').IncomingMessage, land: Landing = async () => undefined, renewing: (credentialId: string) => boolean = () => false, leave: (credentialId: string) => Promise<void> = async () => undefined): Promise<{ status: number; body: unknown; note: string }> {
  const parts: Buffer[] = []; let size = 0;
  for await (const chunk of req) { size += (chunk as Buffer).length; if (size > 64 * 1024) return { status: 413, body: { error: 'too_large' }, note: '' }; parts.push(Buffer.from(chunk as Buffer)); }
  let value: Record<string, unknown>;
  try { value = JSON.parse(Buffer.concat(parts).toString('utf8')) as Record<string, unknown>; } catch { return { status: 400, body: { error: 'bad_request' }, note: '' }; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { status: 400, body: { error: 'bad_request' }, note: '' };
  const text = (v: unknown, max: number): v is string => typeof v === 'string' && v.length > 0 && v.length <= max;
  const uuid = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v);
  const bad = { status: 400, body: { error: 'bad_request' }, note: '' };
  if (value.action === 'handed') {
    if (!text(value.credentialId, 300) || !Number.isSafeInteger(value.version) || (value.version as number) < 1 || !uuid(value.serverId) || !uuid(value.cloudId)) return bad;
    // `sent` names the refresh token that went: an account deleted and added again, or signed in to
    // again, since then is a new login, which this hand-over must not take or spend.
    if (value.sent !== undefined && (typeof value.sent !== 'string' || !/^[0-9a-f]{64}$/.test(value.sent))) return bad;
    if (typeof value.sent === 'string' && !(await stillHandingOver(value.credentialId, value.sent))) return { status: 409, body: { error: 'changed' }, note: '' };
    const managed = { version: value.version as number, serverId: value.serverId, cloudId: value.cloudId };
    await land(value.credentialId, { managed });
    await finishUpload(value.credentialId, managed, typeof value.sent === 'string' ? value.sent : undefined);
    return { status: 200, body: { handed: true }, note: 'An account was handed over to TeamAI Cloud' };
  }
  if (value.action === 'drop') {
    if (!text(value.credentialId, 300)) return bad;
    const dropped = await dropManagedAccount(value.credentialId);
    return { status: 200, body: { dropped }, note: dropped ? 'A server-managed account was dropped (TeamAI Cloud)' : '' };
  }
  if (value.action === 'remove') {
    if (!text(value.credentialId, 300)) return bad;
    // A renewal under way would land a token for an account no longer here: asked again next cycle.
    if (renewing(value.credentialId)) return { status: 409, body: { error: 'busy' }, note: '' };
    const done = await removeAccountForCloud(value.credentialId);
    if (done === 'personal' || done === 'busy') return { status: 409, body: { error: done }, note: '' };
    return { status: 200, body: { removed: done === 'removed' }, note: done === 'removed' ? 'An account was removed from this PC (TeamAI Cloud)' : '' };
  }
  // rekey.ts: a Codex record keyed by an organization id whose corrected key a server-managed account
  // holds, the same login kept twice. Removed the way `remove` removes one, and only while that is still
  // so, asked again under the config lock (sameAsManagedNow): a relay older than this action answers
  // 400 and the record waits.
  if (value.action === 'remove-copy') {
    if (!text(value.credentialId, 300)) return bad;
    // No renewal of it starts from here and one under way is waited out, before the files go: one landing
    // after the removal would be thrown away. A refusal below lets it renew again (landManaged undoes).
    await leave(value.credentialId);
    const done = await removeAccountForCloud(value.credentialId, sameAsManagedNow);
    if (done === 'personal' || done === 'busy' || done === 'changed') return { status: 409, body: { error: done }, note: '' };
    return { status: 200, body: { removed: done === 'removed' }, note: done === 'removed' ? 'An old Codex record of an account TeamAI Cloud manages was removed from this PC' : '' };
  }
  // managed-logins.ts: one server account held under two or more server-managed records (the server
  // merged two of its account rows into one). A copy goes the way `remove-copy` takes one off: no renewal
  // of it starts and one under way is waited out, then, under the config lock with the files as they are
  // then, it is removed only while it and the record kept beside it (`keep`) are still server-managed
  // records of the same server account (duplicateOfKept). A relay older than this action answers 400 and
  // the copy waits.
  if (value.action === 'remove-duplicate') {
    if (!text(value.credentialId, 300) || !text(value.keep, 300) || value.keep === value.credentialId || !uuid(value.serverId)) return bad;
    await leave(value.credentialId);
    const done = await removeAccountForCloud(value.credentialId, duplicateOfKept(value.keep, value.serverId));
    if (done === 'personal' || done === 'busy' || done === 'changed') return { status: 409, body: { error: done }, note: '' };
    return { status: 200, body: { removed: done === 'removed' }, note: done === 'removed' ? 'A second record of one TeamAI Cloud account was removed from this PC' : '' };
  }
  // rekey.ts: a Codex record keyed by an organization id moves to the ChatGPT account its token names,
  // key and credential ids together. Made here because this relay writes credentials.json from memory:
  // landManaged runs it in the turn its saves take, and the pools take it from the files right after
  // (AccountPool.takeCorrectedAccount). A renewal under way lands first; asked again next cycle. A relay
  // older than this action answers 400 and the record waits.
  if (value.action === 'rekey') {
    if (!text(value.credentialId, 300)) return bad;
    if (renewing(value.credentialId)) return { status: 409, body: { error: 'busy' }, note: '' };
    const done = await moveOrganizationKeyed(value.credentialId);
    if (done !== 'moved') return { status: 409, body: { error: done }, note: '' };
    return { status: 200, body: { moved: true }, note: 'A Codex account stored under an organization id moved to its ChatGPT account (TeamAI Cloud)' };
  }
  const credential = value.credential && typeof value.credential === 'object' && !Array.isArray(value.credential) ? value.credential as Record<string, unknown> : undefined;
  if (value.action !== 'put' || !(PROVIDER_IDS as readonly unknown[]).includes(value.provider) || !text(value.accountKey, 300) || typeof value.label !== 'string' || value.label.length > 300
    || !Number.isSafeInteger(value.version) || (value.version as number) < 1 || !uuid(value.serverId) || !uuid(value.cloudId) || !text(value.expiresAt, 40)
    || !credential || !text(credential.accessToken, 16_384) || typeof credential.accountId !== 'string' || credential.accountId.length > 200
    || !Number.isSafeInteger(credential.expiresAt)) return bad;
  // An account first met as a server login has no provider id this PC could read (accountId ''): the
  // one it holds, if it held the account already, stays.
  const stored: OAuthCredential = { accessToken: credential.accessToken as string, refreshToken: null, expiresAt: credential.expiresAt as number, accountId: credential.accountId,
    ...(text(credential.organizationId, 200) ? { organizationId: credential.organizationId } : {}), ...(text(credential.userId, 200) ? { userId: credential.userId } : {}) };
  const managed = { version: value.version as number, serverId: value.serverId, cloudId: value.cloudId, expiresAt: value.expiresAt };
  const held = (await loadConfig()).accounts.find((a) => a.provider === value.provider && a.id === value.accountKey);
  if (held) await land(held.credentialId, { accessToken: stored.accessToken, expiresAt: stored.expiresAt, managed });
  const account = await putManagedAccount(value.provider as ProviderId, value.accountKey, value.label, stored, managed);
  return { status: 200, body: { credentialId: account.credentialId }, note: 'A server-managed account got a new token (TeamAI Cloud)' };
}

// Whether this PC is linked to TeamAI Cloud (teamai-cloud.json names a collector). Read here, not
// through cloud.ts, which the relay does not load.
async function cloudLinked(): Promise<boolean> {
  try { return typeof (JSON.parse(await readFile(paths().cloud, 'utf8')) as { collectorId?: unknown }).collectorId === 'string'; } catch { return false; }
}
