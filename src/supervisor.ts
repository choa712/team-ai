import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { atomicWrite, loadConfig, paths } from './storage.js';
import { ownsServerPid, probeServer, recordedServerPid, releaseServerFile, SUPERVISOR_EXIT_CODE } from './runtime.js';
import { processAlive, processCommandLine, startedBy, withFileLock } from './process-identity.js';
import { recordedCloudRunPid, runCloudLoop } from './cloud.js';
import { packageVersion, SERVER_VERSION } from './version.js';

const numberFromEnv = (name: string, fallback: number): number => {
  const parsed = Number(process.env[name]);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
};

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const unrefWait = (ms: number): Promise<void> => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref(); });

export class HealthFailureWindow {
  private failures = 0;
  constructor(private readonly limit: number, private readonly startupGraceMs: number, private readonly startedAt = Date.now()) {}
  observe(healthy: boolean, now = Date.now()): boolean {
    if (healthy) { this.failures = 0; return false; }
    if (now - this.startedAt < this.startupGraceMs) return false;
    this.failures++;
    return this.failures >= this.limit;
  }
}

function closed(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    child.once('close', () => resolve());
    child.once('error', () => resolve());
  });
}

// The server handles SIGTERM once; a repeat would interrupt its drain and final
// save. Whichever path signals first (a stop request or a health restart), the
// other must not signal again.
const signalled = new WeakSet<ChildProcess>();
function signalTerm(child: ChildProcess): void {
  if (signalled.has(child) || child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill('SIGTERM'); signalled.add(child); } catch { /* already stopped */ }
}

async function terminate(child: ChildProcess, graceMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  signalTerm(child);
  await Promise.race([closed(child), unrefWait(graceMs)]);
  if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await closed(child); }
}

const alive = processAlive;

// A server started earlier by a launcher holds the ports, so a supervised child
// would die on EADDRINUSE over and over while the unsupervised one could hang
// unnoticed. Take it over: ask it to stop (it drains and saves its tokens),
// wait, kill it if it will not go, and refuse to start if even that fails. A
// hung server is taken over as well: leaving it would keep the ports taken.
export async function takeOverServer(graceMs: number): Promise<number | null> {
  const pid = await recordedServerPid();
  if (!pid || pid === process.pid || !alive(pid)) return null;
  // Signal only a process that proves it is this relay (authenticated health
  // naming the same pid, or a server command line when it answers nothing); a
  // recycled pid belongs to someone else and only loses the stale record.
  if (!await ownsServerPid(pid)) { await releaseServerFile(paths().server, pid); return null; }
  try { process.kill(pid, 'SIGTERM'); } catch { return null; }
  const deadline = Date.now() + graceMs;
  while (alive(pid) && Date.now() < deadline) await wait(100);
  if (alive(pid)) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* gone just now */ }
    const killDeadline = Date.now() + 2_000;
    while (alive(pid) && Date.now() < killDeadline) await wait(50);
    if (!alive(pid)) await releaseServerFile(paths().server, pid);
  }
  if (alive(pid)) throw new Error(`An unsupervised TeamAI server (pid ${pid}) did not stop within ${Math.round(graceMs / 1000)} s; stop it and start the supervisor again`);
  return pid;
}

// A supervisor runs as `node <...>/dist/src/cli.js supervise` (a LaunchAgent) or
// `node <bin>/teamai supervise` (by hand through the npm link).
export function isSupervisorCommandLine(line: string | null): boolean {
  return line !== null && /(?:^|[\s"'\\/])(?:dist[\\/]src[\\/]cli\.js|teamai(?:\.js)?)["']?\s+supervise(?:\s|$)/.test(line);
}

// supervisor.json as stored: its text, and the pid and timestamp when it parses.
async function readRecord(): Promise<{ raw: string; pid: number | null; startedAt: unknown; version: string | null } | null> {
  let raw: string;
  try { raw = await readFile(paths().supervisor, 'utf8'); } catch { return null; }
  try {
    const value = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown; version?: unknown };
    return { raw, pid: Number.isInteger(value.pid) ? value.pid as number : null, startedAt: value.startedAt, version: typeof value.version === 'string' && SERVER_VERSION.test(value.version) ? value.version : null };
  } catch { return { raw, pid: null, startedAt: undefined, version: null }; }
}

// The running supervisor, or null. A live pid is not enough: after a crash the
// OS can hand it to another program, and then `supervise` would refuse to start
// and every launcher would wait for a supervisor that is not there. The pid has
// to be this process, or a process that started before it wrote the record
// (however it was launched); a record without a timestamp falls back to a
// supervisor's command line.
export async function recordedSupervisorPid(): Promise<number | null> {
  const record = await readRecord();
  if (!record?.pid || !alive(record.pid)) return null;
  if (record.pid === process.pid) return record.pid;
  const started = startedBy(record.pid, record.startedAt);
  return (started ?? isSupervisorCommandLine(processCommandLine(record.pid))) ? record.pid : null;
}

// The running supervisor and the build it wrote into its record as it started (restart.ts). A supervisor from
// before builds were recorded has none (null): it is older than any build that can ask.
export async function recordedSupervisorBuild(): Promise<{ pid: number; version: string | null } | null> {
  const pid = await recordedSupervisorPid();
  if (!pid) return null;
  const record = await readRecord();
  return { pid, version: record?.pid === pid ? record.version : null };
}

// The process that sends TeamAI Cloud reports, or null: a supervisor, or
// `teamai cloud run`. The relay that `teamai start` runs reports nothing.
export async function reportingPid(): Promise<number | null> { return await recordedSupervisorPid() ?? await recordedCloudRunPid(); }

// What claimSupervisorRecord throws when a running supervisor holds the record: the holder comes with it, so no second look can disagree.
export class SupervisorRunningError extends Error {
  constructor(readonly pid: number) { super(`TeamAI supervisor already running (pid ${pid})`); }
}

// Take supervisor.json for this supervisor, or throw when another one holds it.
// The record is created exclusively ('wx'), so two supervisors starting at once
// cannot both see it absent and both run. A stale record (dead or foreign pid)
// is replaced only under a lock (supervisor.json.lock) and only while it still reads as it
// did when judged. One that does not parse yet is being written and is given a
// moment before it counts as stale.
export async function claimSupervisorRecord(pid: number = process.pid): Promise<void> {
  const path = paths().supervisor;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // version: the build this supervisor runs for as long as it lives, whatever `teamai update` puts on disk meanwhile.
  const body = JSON.stringify({ pid, startedAt: new Date().toISOString(), version: await packageVersion() });
  const exclusive = async (): Promise<boolean> => {
    try { await writeFile(path, body, { flag: 'wx', mode: 0o600 }); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; return false; }
  };
  const deadline = Date.now() + 2_000;
  for (;;) {
    if (await exclusive()) return;
    const record = await readRecord();
    if (!record) continue;
    if (record.pid === null && Date.now() < deadline) { await wait(50); continue; }
    const holder = await recordedSupervisorPid();
    if (holder) throw new SupervisorRunningError(holder);
    if (Date.now() > deadline + 15_000) throw new Error(`Could not take ${path}; another supervisor may be starting`);
    const reclaimed = await withFileLock(`${path}.lock`, async () => {
      const again = await readRecord();
      if (!again || again.raw !== record.raw || await recordedSupervisorPid()) return false;
      await rm(path, { force: true });
      return exclusive();
    }, 5_000);
    if (reclaimed) return;
  }
}

// A relay running that this supervisor did not start (alive, and proving it is
// a TeamAI relay as takeOverServer requires), or null.
async function otherRelay(): Promise<number | null> {
  const pid = await recordedServerPid();
  return pid && pid !== process.pid && alive(pid) && await ownsServerPid(pid) ? pid : null;
}

async function removeOwnRecord(path: string = paths().supervisor): Promise<void> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as { pid?: number };
    if (value.pid === process.pid) await rm(path, { force: true });
  } catch { /* no record */ }
}

// A keepRelay supervisor standing by names itself here (supervisor-standby.json),
// so `teamai autostart on` can see that the task's copy is there to take over.
// It counts as supervisor.json does: alive, and the process that wrote it.
const standbyPath = (): string => join(dirname(paths().supervisor), 'supervisor-standby.json');
export async function standingByPid(): Promise<number | null> {
  let value: { pid?: unknown; startedAt?: unknown };
  try { value = JSON.parse(await readFile(standbyPath(), 'utf8')) as typeof value; } catch { return null; }
  const pid = typeof value.pid === 'number' && Number.isInteger(value.pid) && value.pid > 0 ? value.pid : null;
  if (!pid || !alive(pid)) return null;
  if (pid === process.pid) return pid;
  return (startedBy(pid, value.startedAt) ?? isSupervisorCommandLine(processCommandLine(pid))) ? pid : null;
}

// keepRelay (`supervise --keep-relay`, what Windows' sign-in task runs,
// autostart.ts) never fights what it did not start. Another supervisor (one
// started by hand, say) is waited out, not refused: this one stands by, and
// takes over once that one ends. A relay this supervisor did not start is never
// stopped, not at start and not later, so starting it can cut no session
// whatever raced it (a launcher starting a relay meanwhile). While such a relay
// runs it only reports (the cloud loop reads that relay) and looks again every
// interval; once that relay is gone it starts and supervises its own.
export async function runSupervisor(cliPath: string, options: { signal?: AbortSignal; keepRelay?: boolean } = {}): Promise<void> {
  const intervalMs = numberFromEnv('TEAMAI_SUPERVISOR_INTERVAL_MS', 10_000);
  const startupGraceMs = numberFromEnv('TEAMAI_SUPERVISOR_STARTUP_GRACE_MS', 10_000);
  const maxFailures = numberFromEnv('TEAMAI_SUPERVISOR_MAX_FAILURES', 3);
  // Longer than the server's own 5 s drain, so its final save of rotated tokens
  // runs before a SIGKILL can cut it.
  const stopGraceMs = numberFromEnv('TEAMAI_SUPERVISOR_STOP_GRACE_MS', 12_000);
  const initialBackoffMs = numberFromEnv('TEAMAI_SUPERVISOR_BACKOFF_MS', 1_000);
  const maxBackoffMs = numberFromEnv('TEAMAI_SUPERVISOR_MAX_BACKOFF_MS', 30_000);
  let stopping = options.signal?.aborted ?? false; let child: ChildProcess | null = null; let backoffMs = initialBackoffMs;
  // The rule for this supervisor's own waits (standing by, leaving a relay alone): the timer is a
  // normal one, since nothing else may hold the process open while it waits (a referenced handle;
  // an unref'd one let the process exit at once), and a stop ends the wait at once, also one that
  // came during the await before it (then the wait does not begin).
  let pauseTimer: NodeJS.Timeout | null = null; let pauseEnd: (() => void) | null = null;
  const pause = (ms: number): Promise<void> => (stopping ? Promise.resolve() : new Promise((resolve) => { pauseEnd = resolve; pauseTimer = setTimeout(() => { pauseTimer = null; pauseEnd = null; resolve(); }, ms); }));
  const endPause = (): void => { if (pauseTimer) clearTimeout(pauseTimer); pauseTimer = null; pauseEnd?.(); pauseEnd = null; };
  let leftAlone: number | null = null; let claimed = false;
  // TeamAI Cloud reporting rides on the supervisor, which is what launchd keeps
  // alive. It idles while the device is not linked, so linking later needs no
  // restart, and asks for approval while a PC announced with `teamai setup`
  // waits; its failures are its own and never touch the relay. It starts once
  // this supervisor holds the record: one standing by leaves reports to the other.
  const cloud = new AbortController(); let cloudLoop: Promise<unknown> = Promise.resolve();
  const stop = (): void => { stopping = true; endPause(); cloud.abort(); if (child) signalTerm(child); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  options.signal?.addEventListener('abort', stop, { once: true });
  try {
    for (let waitingFor: number | null = null; !claimed;) {
      try { await claimSupervisorRecord(); claimed = true; } catch (error) {
        if (!options.keepRelay || stopping || !(error instanceof SupervisorRunningError)) throw error;
        if (error.pid !== waitingFor) console.error(`[TeamAI] supervisor: supervisor pid=${error.pid} is running; standing by to take over once it stops`);
        if (waitingFor === null) await atomicWrite(standbyPath(), { pid: process.pid, startedAt: new Date().toISOString() });
        waitingFor = error.pid;
        await pause(intervalMs);
        if (stopping) return;
      }
    }
    // A stop that came while the record was taken ends here, before any relay is signalled.
    if (stopping) return;
    if (!options.keepRelay) {
      const taken = await takeOverServer(stopGraceMs);
      if (taken) console.error(`[TeamAI] supervisor took over from unsupervised server pid=${taken}`);
    }
    cloudLoop = runCloudLoop({ signal: cloud.signal, idleWhenUnlinked: true }).catch((error: Error) => console.error(`[TeamAI] cloud: stopped: ${error.message}`));
    while (!stopping) {
      // Looked at before every start, so a relay that won the port during a backoff is left alone too.
      const other = options.keepRelay ? await otherRelay() : null;
      if (other) {
        if (other !== leftAlone) console.error(`[TeamAI] supervisor: leaving relay pid=${other} running (not started by this supervisor); reporting meanwhile, supervising once it stops`);
        leftAlone = other; child = null;
        await pause(intervalMs);
        continue;
      }
      leftAlone = null;
      child = spawn(process.execPath, [cliPath, 'server'], { stdio: 'inherit', env: process.env });
      const ended = closed(child); const health = new HealthFailureWindow(maxFailures, startupGraceMs);
      let restartForHealth = false;
      while (!stopping && child.exitCode === null && child.signalCode === null) {
        const event = await Promise.race([ended.then(() => 'exit' as const), wait(intervalMs).then(() => 'tick' as const)]);
        if (event === 'exit') break;
        let healthy = false;
        try { healthy = child.pid ? await probeServer(await loadConfig(), child.pid) : false; } catch { /* invalid config is unhealthy */ }
        if (health.observe(healthy)) { restartForHealth = true; break; }
        if (healthy) backoffMs = initialBackoffMs;
      }
      if (stopping) { await terminate(child, stopGraceMs); break; }
      if (restartForHealth) {
        console.error(`[TeamAI] supervisor restarting unhealthy server pid=${child.pid ?? 'unknown'}`);
        await terminate(child, stopGraceMs);
      } else await ended;
      // The relay was asked to stop while idle by `teamai update` and to take its supervisor with it
      // (runtime.ts /stop-if-idle?supervisor=exit): this supervisor runs a build older than the one on disk.
      // It ends here, before any next relay, and what started it (launchd, the sign-in task) starts the new build.
      if (!stopping && child.exitCode === SUPERVISOR_EXIT_CODE) { console.error('[TeamAI] supervisor: the relay stopped for an update and asked this supervisor to end; ending so the new build is started'); break; }
      if (!stopping) { await wait(backoffMs); backoffMs = Math.min(backoffMs * 2, maxBackoffMs); }
    }
  } finally {
    cloud.abort(); await cloudLoop;
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    options.signal?.removeEventListener('abort', stop);
    await removeOwnRecord(standbyPath());
    if (claimed) await removeOwnRecord();
  }
}
