// What still runs the old build after `teamai update` (choa, 2026-12-02). A
// supervise started on 11-29 went on for days without the "ask for approval"
// branch that an update had put on disk on 12-01: the install was new, the
// process was not, and doctor said the relay was fine. So every relay names its
// build in /health and every supervisor in supervisor.json; one that names none
// is older than this file and counts as an old build. Doctor says so
// (staleLines), and update restarts what it safely can (restartStale):
//
//   - only when the relay is relaying no request. The relay itself decides
//     that (POST /stop-if-idle, runtime.ts): it counts every request it has
//     admitted and not finished, stops in the same step, and refuses what
//     arrives afterwards as retryable. Its stop is the one SIGTERM starts, so
//     it drains and saves its tokens on Windows too, where a signal would end
//     it at once. A relay older than that endpoint cannot be asked and is not
//     restarted: the line says how to do it once by hand;
//   - never on a guess: a relay that is recorded but does not answer may be
//     in the middle of a long turn, so nothing is restarted around it;
//   - a supervisor only when something will start it again by itself: macOS'
//     login item com.teamai.proxy, or Windows' sign-in task (autostart.ts).
//     One started by hand in a terminal is never signalled;
//   - a relay alone only under a supervisor, which starts the next one. A relay
//     a launcher started has nothing to bring it back, so it is only named.
//
// Nothing here reads credentials.json; the relay is asked through its control
// port with the client token, as `teamai usage` asks it.
import { autostartOn, autostartPresent, KEEP_RELAY, LAUNCHD_LABEL, runProgram, type AutostartResult, type Runner } from './autostart.js';
import { processAlive, processCommandLine } from './process-identity.js';
import { recordedServerPid, runningRelayBuild } from './runtime.js';
import { loadConfig } from './storage.js';
import { recordedSupervisorBuild } from './supervisor.js';

export interface RunningBuild { pid: number; version: string | null }
export interface Running { supervisor: RunningBuild | null; relay: RunningBuild | null }

export async function runningBuilds(): Promise<Running> {
  return { supervisor: await recordedSupervisorBuild(), relay: await runningRelayBuild() };
}

export const isStale = (running: RunningBuild | null, installed: string): running is RunningBuild => running !== null && running.version !== installed;
const named = (running: RunningBuild): string => running.version ?? '빌드를 알 수 없는 옛 빌드';

// What the relay answered to "stop if you are relaying nothing": stopping now, busy with n requests,
// unsupported (a relay from before the endpoint answers 404), or unknown (no usable answer).
export type IdleStop = { kind: 'stopped' } | { kind: 'busy'; inflight: number } | { kind: 'unsupported' } | { kind: 'unknown' };
export async function stopRelayIfIdle(timeoutMs = 3_000): Promise<IdleStop> {
  try {
    const config = await loadConfig();
    const port = config.proxy.controlPort ?? config.proxy.claudePort + 100;
    const response = await fetch(`http://${config.proxy.host}:${port}/stop-if-idle`, { method: 'POST', headers: { authorization: `Bearer ${config.proxy.clientToken}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (response.status === 404) return { kind: 'unsupported' };
    if (response.status !== 200) return { kind: 'unknown' };
    const value = await response.json() as { stopped?: unknown; inflight?: unknown } | null;
    if (value?.stopped === true) return { kind: 'stopped' };
    return value?.stopped === false && typeof value.inflight === 'number' && value.inflight > 0 ? { kind: 'busy', inflight: value.inflight } : { kind: 'unknown' };
  } catch { return { kind: 'unknown' }; }
}

const UPDATE_FIX = 'teamai update (처리 중인 요청이 없으면 다시 시작합니다)';
// Doctor's lines: a problem for each of the two that runs another build than the one installed.
export function staleLines(running: Running, installed: string): Array<{ text: string; fix: string }> {
  const lines: Array<{ text: string; fix: string }> = [];
  const { supervisor, relay } = running;
  if (isStale(supervisor, installed)) lines.push({ text: `teamai supervise(pid ${supervisor.pid})가 설치된 빌드(${installed})가 아닌 ${named(supervisor)}로 돕니다. 새 빌드의 TeamAI Cloud 동작(승인 확인, 보고)이 돌지 않습니다`, fix: UPDATE_FIX });
  if (isStale(relay, installed)) lines.push({ text: `중계(pid ${relay.pid})가 설치된 빌드(${installed})가 아닌 ${named(relay)}로 돕니다`, fix: supervisor ? UPDATE_FIX : 'teamai restart (열린 세션이 없을 때)' });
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
  // The relay server.json names and that is alive, answering or not (runtime.ts recordedServerPid).
  relayPid?: () => Promise<number | null>;
  stopIfIdle?: () => Promise<IdleStop>;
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
  const waitMs = options.waitMs ?? 45_000;
  const before = await builds(); const { supervisor, relay } = before;
  const recorded = relay ? relay.pid : await (options.relayPid ?? recordedServerPid)();
  if (!supervisor && !recorded) return options.changed ? ['중계는 꺼져 있습니다. 다음에 켜면 새 빌드로 돕니다'] : [];
  const supervisorStale = isStale(supervisor, installed); const relayStale = isStale(relay, installed);
  // A relay that is there but did not answer: its build and its requests are both unknown, so nothing around it is restarted.
  if (recorded && !relay) return supervisorStale || options.changed ? [`중계(pid ${recorded})가 응답하지 않아 옛 빌드인지, 처리 중인 요청이 있는지 확인하지 못했습니다. 아무것도 다시 시작하지 않았습니다. teamai doctor 로 확인합니다`] : [];
  if (!supervisorStale && !relayStale) return options.changed ? [`실행 중인 ${supervisor ? 'teamai supervise 와 ' : ''}중계도 이 빌드(${installed})입니다`] : [];

  // A relay nothing supervises: nothing would start the next one, and the sessions open on it would find no relay.
  if (!supervisor && relay) return [`실행 중인 중계(pid ${relay.pid})는 ${named(relay)}로 돕니다. teamai supervise 가 맡은 중계가 아니라 다시 시작하지 않았습니다. 열린 세션이 없을 때 teamai restart 를 실행합니다`];
  if (!supervisor) return [];

  const manager = supervisorStale ? await managerOf(supervisor.pid, options, platform, run) : null;
  if (supervisorStale && !manager) {
    return [`teamai supervise(pid ${supervisor.pid})는 ${named(supervisor)}로 돕니다. 로그인 항목이나 로그인 작업이 띄운 것이 아니라(직접 띄운 것이라) 건드리지 않았습니다. 띄운 터미널에서 멈춘 뒤 teamai supervise 를 다시 실행합니다 (열린 세션이 없을 때)`];
  }
  const uid = options.uid ?? process.getuid?.(); const target = `gui/${uid}/${LAUNCHD_LABEL}`;
  const what = supervisorStale ? 'teamai supervise 와 중계' : '중계';

  if (relay) {
    const asked = await (options.stopIfIdle ?? stopRelayIfIdle)();
    if (asked.kind === 'busy') return [`${what}가 옛 빌드로 돌지만, 처리 중인 요청이 ${asked.inflight}개라 다시 시작하지 않았습니다. 끝난 뒤 ${AGAIN} 를 다시 실행하세요`];
    if (asked.kind === 'unknown') return [`${what}가 옛 빌드로 돌지만, 중계가 처리 중인 요청이 없는지 답하지 않아 다시 시작하지 않았습니다. 잠시 뒤 ${AGAIN} 를 다시 실행합니다`];
    if (asked.kind === 'unsupported') {
      const byHand = manager === 'launchd' ? `launchctl kickstart -k ${target}` : manager === 'task' ? 'teamai stop 을 실행한 뒤 로그아웃했다가 다시 로그인합니다' : 'teamai restart';
      return [`${what}가 옛 빌드로 돕니다. 이 중계는 처리 중인 요청이 없는지 답하는 기능보다 오래된 빌드라 다시 시작하지 않았습니다. 열린 세션이 없을 때 이번 한 번만 직접 다시 시작합니다: ${byHand}`];
    }
  }
  // From here the relay, if there was one, has agreed it is idle and is stopping on its own: draining, then saving.

  const gone = async (pid: number, ms: number): Promise<boolean> => { for (let waited = 0; waited < ms && alive(pid); waited += 100) await sleep(100); return !alive(pid); };
  if (supervisorStale && manager === 'launchd') {
    // Asked to stop as launchd would ask: it waits for its relay's save, then exits. launchd starts the login item
    // again by itself (KeepAlive); the kickstart without -k only starts it when it is not running by then.
    try { kill(supervisor.pid, 'SIGTERM'); } catch { /* gone just now */ }
    if (!await gone(supervisor.pid, 30_000)) return [`teamai supervise(pid ${supervisor.pid})가 30초 안에 끝나지 않아 다시 시작하지 못했습니다. teamai doctor 로 확인합니다`];
    try { await run('/bin/launchctl', ['kickstart', target]); } catch { /* the look below says whether it is up */ }
  } else if (supervisorStale) {
    // Windows: the old supervisor is ended before it can start a relay again (ending is immediate there, and it
    // holds nothing to save); its relay finishes its own stop; then the task starts its copy.
    try { kill(supervisor.pid); } catch { /* gone just now */ }
    if (!await gone(supervisor.pid, 5_000)) return [`teamai supervise(pid ${supervisor.pid})가 끝나지 않아 다시 시작하지 못했습니다. teamai doctor 로 확인합니다`];
    if (relay && !await gone(relay.pid, 30_000)) return [`중계(pid ${relay.pid})가 30초 안에 끝나지 않아 로그인 작업을 다시 띄우지 않았습니다. teamai doctor 로 확인합니다`];
    await sleep(1_000);
    let started: AutostartResult;
    try { started = await (options.startTask ?? (() => autostartOn({ start: true })))(); } catch (error) { return [`옛 teamai supervise 는 끝냈지만 로그인 작업을 다시 띄우지 못했습니다 (${(error as Error).message}). 고칠 명령: teamai autostart on`]; }
    if (!started.ok) return [...started.lines, '고칠 명령: teamai autostart on'];
  }
  // A current supervisor needs nothing more: it starts the next relay once this one has exited.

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
