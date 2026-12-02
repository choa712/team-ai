// What still runs the old build after `teamai update` (choa, 2026-12-02). A
// supervise started on 11-29 went on for days without the "ask for approval"
// branch that an update had put on disk on 12-01: the install was new, the
// process was not, and doctor said the relay was fine. So every relay names its
// build in /health and every supervisor in supervisor.json; one that names none
// is older than this file and counts as an old build. Doctor says so
// (staleLines), and update restarts what it safely can (restartStale):
//
//   - only when the relay is handling no request (the sum of `inflight` in GET
//     /usage is 0, and the relay answered at all);
//   - a supervisor only when something will start it again by itself: macOS'
//     login item com.teamai.proxy (launchctl kickstart -k, the README's way),
//     or Windows' sign-in task (autostart.ts: the old copy is ended, the task
//     is started again). One started by hand in a terminal is never signalled;
//   - a relay alone only under a supervisor, which starts the next one. A relay
//     a launcher started has nothing to bring it back, so it is only named.
//
// Nothing here reads credentials.json; the relay is asked through its control
// port with the client token, as `teamai usage` asks it.
import { autostartOn, autostartPresent, KEEP_RELAY, LAUNCHD_LABEL, runProgram, type AutostartResult, type Runner } from './autostart.js';
import { processAlive, processCommandLine } from './process-identity.js';
import { runningRelayBuild } from './runtime.js';
import { loadConfig } from './storage.js';
import { recordedSupervisorBuild } from './supervisor.js';
import type { UsageReport } from './usage.js';

export interface RunningBuild { pid: number; version: string | null }
export interface Running { supervisor: RunningBuild | null; relay: RunningBuild | null }

export async function runningBuilds(): Promise<Running> {
  return { supervisor: await recordedSupervisorBuild(), relay: await runningRelayBuild() };
}

export const isStale = (running: RunningBuild | null, installed: string): running is RunningBuild => running !== null && running.version !== installed;
const named = (running: RunningBuild): string => running.version ?? '빌드를 알 수 없는 옛 빌드';

// The requests the relay is handling now, or null when it did not say (an older relay without /usage, a busy one).
export async function inflightNow(timeoutMs = 3_000): Promise<number | null> {
  try {
    const config = await loadConfig();
    const port = config.proxy.controlPort ?? config.proxy.claudePort + 100;
    const response = await fetch(`http://${config.proxy.host}:${port}/usage?redact=full`, { headers: { authorization: `Bearer ${config.proxy.clientToken}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return null;
    const report = await response.json() as Partial<UsageReport> | null;
    if (report?.source !== 'live' || !report.providers || typeof report.providers !== 'object') return null;
    let sum = 0;
    for (const provider of Object.values(report.providers)) for (const account of provider?.accounts ?? []) sum += typeof account.inflight === 'number' && account.inflight > 0 ? account.inflight : 0;
    return sum;
  } catch { return null; }
}

// Doctor's lines: a problem for each of the two that runs another build than the one installed.
export function staleLines(running: Running, installed: string): Array<{ text: string; fix: string }> {
  const lines: Array<{ text: string; fix: string }> = [];
  const { supervisor, relay } = running;
  if (isStale(supervisor, installed)) lines.push({ text: `teamai supervise(pid ${supervisor.pid})가 설치된 빌드(${installed})가 아닌 ${named(supervisor)}로 돕니다. 새 빌드의 TeamAI Cloud 동작(승인 확인, 보고)이 돌지 않습니다`, fix: 'teamai update (처리 중인 요청이 없으면 다시 시작합니다)' });
  if (isStale(relay, installed)) lines.push({ text: `중계(pid ${relay.pid})가 설치된 빌드(${installed})가 아닌 ${named(relay)}로 돕니다`, fix: supervisor ? 'teamai update (처리 중인 요청이 없으면 다시 시작합니다)' : 'teamai restart (열린 세션이 없을 때)' });
  return lines;
}

export interface RestartOptions {
  // The build now on disk (update.ts rootVersion): the process that ran the update is itself the old one.
  installed: string;
  // Whether this run moved or rebuilt the install; a run that found it current says nothing when nothing is stale.
  changed?: boolean;
  platform?: NodeJS.Platform;
  run?: Runner;
  uid?: number;
  builds?: () => Promise<Running>;
  inflight?: () => Promise<number | null>;
  commandLine?: (pid: number) => string | null;
  taskPresent?: () => Promise<boolean | null>;
  startTask?: () => Promise<AutostartResult>;
  kill?: (pid: number, signal?: NodeJS.Signals) => void;
  alive?: (pid: number) => boolean;
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

type Manager = 'launchd' | 'task' | null;

// What will start this supervisor again: launchd when the login item's process is this one, Windows' sign-in
// task when this is its `supervise --keep-relay` and the task is there and on. Anything else was started by hand.
async function managerOf(pid: number, options: RestartOptions, platform: NodeJS.Platform, run: Runner): Promise<Manager> {
  if (platform === 'darwin') {
    const uid = options.uid ?? process.getuid?.();
    if (uid === undefined) return null;
    try {
      const printed = await run('/bin/launchctl', ['print', `gui/${uid}/${LAUNCHD_LABEL}`]);
      return printed.code === 0 && Number(/^\s*pid = (\d+)\s*$/m.exec(printed.out)?.[1]) === pid ? 'launchd' : null;
    } catch { return null; }
  }
  if (platform === 'win32') {
    if (!KEEP_RELAY.test((options.commandLine ?? processCommandLine)(pid) ?? '')) return null;
    return await (options.taskPresent ?? autostartPresent)() === true ? 'task' : null;
  }
  return null;
}

const AGAIN = 'teamai update';

export async function restartStale(options: RestartOptions): Promise<string[]> {
  const { installed } = options;
  const platform = options.platform ?? process.platform; const run = options.run ?? runProgram;
  const builds = options.builds ?? runningBuilds; const alive = options.alive ?? processAlive;
  const kill = options.kill ?? ((pid: number, signal?: NodeJS.Signals) => { process.kill(pid, signal); });
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const waitMs = options.waitMs ?? 30_000;
  const before = await builds(); const { supervisor, relay } = before;
  if (!supervisor && !relay) return options.changed ? ['중계는 꺼져 있습니다. 다음에 켜면 새 빌드로 돕니다'] : [];
  const supervisorStale = isStale(supervisor, installed); const relayStale = isStale(relay, installed);
  if (!supervisorStale && !relayStale) return options.changed ? [`실행 중인 ${supervisor ? 'teamai supervise 와 ' : ''}중계도 이 빌드(${installed})입니다`] : [];

  // A relay nothing supervises: nothing would start the next one, and the sessions open on it would find no relay.
  if (!supervisor && relay) return [`실행 중인 중계(pid ${relay.pid})는 ${named(relay)}로 돕니다. teamai supervise 가 맡은 중계가 아니라 다시 시작하지 않았습니다. 열린 세션이 없을 때 teamai restart 를 실행합니다`];
  if (!supervisor) return [];

  const manager = supervisorStale ? await managerOf(supervisor.pid, options, platform, run) : null;
  if (supervisorStale && !manager) {
    return [`teamai supervise(pid ${supervisor.pid})는 ${named(supervisor)}로 돕니다. 로그인 항목이나 로그인 작업이 띄운 것이 아니라(직접 띄운 것이라) 건드리지 않았습니다. 띄운 터미널에서 멈춘 뒤 teamai supervise 를 다시 실행합니다 (열린 세션이 없을 때)`];
  }

  if (relay) {
    const busy = await (options.inflight ?? inflightNow)();
    const what = supervisorStale ? 'teamai supervise 와 중계' : '중계';
    if (busy === null) return [`${what}가 옛 빌드로 돌지만, 중계가 처리 중인 요청 수를 답하지 않아 다시 시작하지 않았습니다. 잠시 뒤 ${AGAIN} 를 다시 실행합니다`];
    if (busy > 0) return [`${what}가 옛 빌드로 돌지만, 처리 중인 요청이 ${busy}개라 다시 시작하지 않았습니다. 끝난 뒤 ${AGAIN} 를 다시 실행하세요`];
  }

  const gone = async (pid: number, ms: number): Promise<boolean> => { for (let waited = 0; waited < ms && alive(pid); waited += 100) await sleep(100); return !alive(pid); };
  // The relay is asked to stop the way `teamai stop` asks (it drains and saves); the supervisor that is running starts the next one.
  const stopRelay = async (): Promise<void> => { if (!relay || !alive(relay.pid)) return; try { kill(relay.pid, 'SIGTERM'); } catch { return; } await gone(relay.pid, 20_000); };

  if (!supervisorStale) await stopRelay();
  else if (manager === 'launchd') {
    const uid = options.uid ?? process.getuid?.();
    const target = `gui/${uid}/${LAUNCHD_LABEL}`;
    const kicked = await run('/bin/launchctl', ['kickstart', '-k', target]);
    if (kicked.code !== 0) return [`teamai supervise(pid ${supervisor.pid})를 다시 시작하지 못했습니다 (launchctl kickstart 종료 코드 ${kicked.code}). 직접 실행합니다: launchctl kickstart -k ${target}`];
  } else {
    // Windows: ending a process is immediate, so the old supervisor goes first (it would start a relay again), then its relay, then the task starts its copy.
    try { kill(supervisor.pid); } catch { /* gone just now */ }
    if (!await gone(supervisor.pid, 5_000)) return [`teamai supervise(pid ${supervisor.pid})가 끝나지 않아 다시 시작하지 못했습니다. teamai doctor 로 확인합니다`];
    await stopRelay();
    await sleep(1_000);
    let started: AutostartResult;
    try { started = await (options.startTask ?? (() => autostartOn({ start: true })))(); } catch (error) { return [`옛 teamai supervise 는 끝냈지만 로그인 작업을 다시 띄우지 못했습니다 (${(error as Error).message}). 고칠 명령: teamai autostart on`]; }
    if (!started.ok) return [...started.lines, '고칠 명령: teamai autostart on'];
  }

  // Done when a supervisor other than the old one (or the same one, when only the relay was old) and its relay both name the installed build.
  for (let waited = 0; ; waited += 500) {
    const now = await builds();
    const supervisorNew = now.supervisor !== null && now.supervisor.version === installed && (!supervisorStale || now.supervisor.pid !== supervisor.pid);
    if (supervisorNew && now.relay?.version === installed && now.relay.pid !== relay?.pid) {
      return [supervisorStale ? `teamai supervise 와 중계를 새 빌드로 다시 시작했습니다 (supervise pid ${supervisor.pid} → ${now.supervisor!.pid}, 중계 pid ${now.relay.pid}, TeamAI ${installed})` : `중계를 새 빌드로 다시 시작했습니다 (pid ${relay?.pid ?? '없음'} → ${now.relay.pid}, TeamAI ${installed})`];
    }
    if (waited >= waitMs) return [`다시 시작하라고 했지만 ${Math.round(waitMs / 1000)}초 안에 새 빌드(${installed})로 도는 ${supervisorNew ? '중계' : 'teamai supervise'}를 확인하지 못했습니다. teamai doctor 로 확인합니다`];
    await sleep(500);
  }
}
