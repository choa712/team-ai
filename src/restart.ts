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
//     arrives afterwards as retryable. It agrees only with no token refresh
//     under way and starts none afterwards. Its stop is the one SIGTERM starts,
//     so it drains and saves, on Windows too, where a signal would end it at once;
//   - nothing is signalled from here. A supervisor on an old build is not
//     stopped by this process: the relay is asked to end with an exit code
//     that tells the supervisor that started it to end too (supervisor.ts),
//     so no next relay can start, and take a request, in between;
//   - never on a guess: a relay that is recorded but does not answer may be
//     in the middle of a long turn, and a relay or a supervisor older than
//     this handshake cannot be asked. Those are left running and the line
//     says how to restart them once by hand;
//   - a supervisor only when something will start it again by itself: macOS'
//     login item com.teamai.proxy, or Windows' sign-in task (autostart.ts).
//     One started by hand in a terminal is left as it is;
//   - a relay alone only under a supervisor, which starts the next one. A relay
//     a launcher started has nothing to bring it back, so it is only named.
//
// Nothing here reads credentials.json; the relay is asked through its control
// port with the client token, as `teamai usage` asks it.
import { autostartRun, taskRunsProcess, LAUNCHD_LABEL, runProgram, type AutostartResult, type Runner } from './autostart.js';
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
export type IdleStop = { kind: 'stopped' } | { kind: 'busy'; inflight: number } | { kind: 'refreshing' } | { kind: 'unsupported' } | { kind: 'unknown' };
// withSupervisor: the relay ends with the exit code that makes the supervisor that started it end too.
// pid: the relay that was looked at. Another one answering by now (it was replaced meanwhile) changes nothing and reads as unknown.
export async function stopRelayIfIdle(pid: number, withSupervisor = false, timeoutMs = 3_000): Promise<IdleStop> {
  try {
    const config = await loadConfig();
    const port = config.proxy.controlPort ?? config.proxy.claudePort + 100;
    const response = await fetch(`http://${config.proxy.host}:${port}/stop-if-idle?pid=${pid}${withSupervisor ? '&supervisor=exit' : ''}`, { method: 'POST', headers: { authorization: `Bearer ${config.proxy.clientToken}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (response.status === 404) return { kind: 'unsupported' };
    if (response.status !== 200) return { kind: 'unknown' };
    const value = await response.json() as { stopped?: unknown; inflight?: unknown; refreshing?: unknown } | null;
    if (value?.stopped === true) return { kind: 'stopped' };
    if (value?.stopped !== false) return { kind: 'unknown' };
    if (typeof value.inflight === 'number' && value.inflight > 0) return { kind: 'busy', inflight: value.inflight };
    return typeof value.refreshing === 'number' && value.refreshing > 0 ? { kind: 'refreshing' } : { kind: 'unknown' };
  } catch { return { kind: 'unknown' }; }
}

const UPDATE_FIX = 'teamai update (처리 중인 요청이 없으면 다시 시작합니다)';
// What to run once by hand when `teamai update` cannot restart it: a supervise or a relay from before builds
// were named (version null) cannot be asked whether it is idle, so update leaves it and so must doctor's fix.
function byHandOnce(platform: NodeJS.Platform, uid: number | undefined): string {
  // A supervise started by hand is not restarted by `teamai restart` (that restarts the relay under it): it is stopped where it runs and run again.
  const byHand = '아니면 teamai supervise 를 띄운 터미널에서 멈춘(Ctrl-C) 뒤 다시 실행';
  const item = platform === 'darwin' ? `로그인 항목이면 launchctl kickstart -k gui/${uid ?? '$(id -u)'}/${LAUNCHD_LABEL}, ${byHand}`
    : platform === 'win32' ? `로그인 작업이면 teamai stop 을 실행한 뒤 로그아웃했다가 다시 로그인, ${byHand}` : `${byHand.replace(/^아니면 /, '')}`;
  // Only a login item or the sign-in task is restarted by later updates; a supervise run by hand never is.
  return `열린 세션이 없을 때 이번 한 번만 직접 다시 시작합니다 (${item}). 로그인 항목과 로그인 작업은 그 뒤로 teamai update 가 다시 시작합니다`;
}
// Doctor's lines: a problem for each of the two that runs another build than the one installed.
export function staleLines(running: Running, installed: string, platform: NodeJS.Platform = process.platform, uid: number | undefined = process.getuid?.()): Array<{ text: string; fix: string }> {
  const lines: Array<{ text: string; fix: string }> = [];
  const { supervisor, relay } = running;
  // Either one too old to name its build is too old for the idle handshake: update would only name it.
  const tooOld = (isStale(supervisor, installed) && supervisor.version === null) || (isStale(relay, installed) && relay.version === null);
  const fix = tooOld ? byHandOnce(platform, uid) : UPDATE_FIX;
  if (isStale(supervisor, installed)) lines.push({ text: `teamai supervise(pid ${supervisor.pid})가 설치된 빌드(${installed})가 아닌 ${named(supervisor)}로 돕니다. 새 빌드의 TeamAI Cloud 동작(승인 확인, 보고)이 돌지 않습니다`, fix });
  if (isStale(relay, installed)) lines.push({ text: `중계(pid ${relay.pid})가 설치된 빌드(${installed})가 아닌 ${named(relay)}로 돕니다`, fix: supervisor ? fix : 'teamai restart (열린 세션이 없을 때)' });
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
  stopIfIdle?: (pid: number, withSupervisor: boolean) => Promise<IdleStop>;
  commandLine?: (pid: number) => string | null;
  taskRuns?: (commandLine: string | null) => Promise<boolean>;
  startTask?: () => Promise<AutostartResult>;
  alive?: (pid: number) => boolean;
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

type Manager = 'launchd' | 'task' | null;

// What will start this supervisor again: launchd when the login item's process is this one, Windows' sign-in
// task when this process is the task's own copy for this data folder. Anything else was started by hand.
async function managerOf(pid: number, options: RestartOptions, platform: NodeJS.Platform, run: Runner): Promise<Manager> {
  if (platform === 'darwin') {
    const uid = options.uid ?? process.getuid?.();
    if (uid === undefined) return null;
    try {
      const printed = await run('/bin/launchctl', ['print', `gui/${uid}/${LAUNCHD_LABEL}`]);
      return printed.code === 0 && Number(/^\s*pid = (\d+)\s*$/m.exec(printed.out)?.[1]) === pid ? 'launchd' : null;
    } catch { return null; }
  }
  // Windows: the task's own copy, for this data folder (autostart.ts taskRunsProcess); not merely any `supervise --keep-relay`.
  if (platform === 'win32') return await (options.taskRuns ?? taskRunsProcess)((options.commandLine ?? processCommandLine)(pid)) ? 'task' : null;
  return null;
}

const AGAIN = 'teamai update';

export async function restartStale(options: RestartOptions): Promise<string[]> {
  const { installed } = options;
  const platform = options.platform ?? process.platform; const run = options.run ?? runProgram;
  const builds = options.builds ?? runningBuilds; const alive = options.alive ?? processAlive;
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
  const byHand = manager === 'launchd' ? `launchctl kickstart -k ${target}` : manager === 'task' ? 'teamai stop 을 실행한 뒤 로그아웃했다가 다시 로그인합니다' : 'teamai restart';
  const once = `열린 세션이 없을 때 이번 한 번만 직접 다시 시작합니다: ${byHand}`;

  // A supervisor ends only through its relay's exit code, so there has to be a relay to ask, and the
  // supervisor has to be a build that reads that code (one that recorded its build knows it).
  if (supervisorStale && !relay) return [`teamai supervise(pid ${supervisor.pid})는 ${named(supervisor)}로 돌지만 그 아래 중계가 떠 있지 않아 다시 시작하지 않았습니다. teamai doctor 로 확인합니다`];
  if (supervisorStale && supervisor.version === null) return [`${what}가 옛 빌드로 돕니다. 이 teamai supervise 는 스스로 다시 시작하는 기능보다 오래된 빌드라 건드리지 않았습니다. ${once}`];
  if (!relay) return [];

  const asked = await (options.stopIfIdle ?? stopRelayIfIdle)(relay.pid, supervisorStale);
  if (asked.kind === 'busy') return [`${what}가 옛 빌드로 돌지만, 처리 중인 요청이 ${asked.inflight}개라 다시 시작하지 않았습니다. 끝난 뒤 ${AGAIN} 를 다시 실행하세요`];
  if (asked.kind === 'refreshing') return [`${what}가 옛 빌드로 돌지만, 중계가 계정 토큰을 갱신하는 중이라 다시 시작하지 않았습니다. 잠시 뒤 ${AGAIN} 를 다시 실행합니다`];
  if (asked.kind === 'unknown') return [`${what}가 옛 빌드로 돌지만, 중계가 처리 중인 요청이 없는지 답하지 않아 다시 시작하지 않았습니다. 잠시 뒤 ${AGAIN} 를 다시 실행합니다`];
  if (asked.kind === 'unsupported') return [`${what}가 옛 빌드로 돕니다. 이 중계는 처리 중인 요청이 없는지 답하는 기능보다 오래된 빌드라 다시 시작하지 않았습니다. ${once}`];
  // The relay has agreed it is idle (no request, no token refresh) and is stopping on its own: draining, saving.

  if (supervisorStale) {
    // The supervisor ends by itself once its relay has exited with the code that says so. It is not signalled:
    // a supervisor that did not start this relay (it stood by a relay a launcher started) goes on, and says so below.
    const gone = async (pid: number, ms: number): Promise<boolean> => { for (let waited = 0; waited < ms && alive(pid); waited += 250) await sleep(250); return !alive(pid); };
    if (!await gone(supervisor.pid, 45_000)) return [`중계는 멈췄지만 teamai supervise(pid ${supervisor.pid})가 끝나지 않았습니다 (그 중계를 띄운 supervise 가 아닐 수 있습니다). teamai doctor 로 확인한 뒤 ${AGAIN} 를 다시 실행합니다`];
    if (manager === 'launchd') {
      // launchd starts the login item again by itself (KeepAlive); this only starts it when it is not running by now. No -k: nothing is killed.
      try { await run('/bin/launchctl', ['kickstart', target]); } catch { /* the look below says whether it is up */ }
    } else {
      await sleep(1_000);
      let started: AutostartResult;
      try { started = await (options.startTask ?? (() => autostartRun()))(); } catch (error) { return [`옛 teamai supervise 는 끝났지만 로그인 작업을 다시 띄우지 못했습니다 (${(error as Error).message}). 고칠 명령: teamai autostart on`]; }
      if (!started.ok) return [...started.lines, '고칠 명령: teamai autostart on'];
    }
  }
  // A current supervisor needs nothing more: it starts the next relay once this one has exited.

  // Done when a supervisor other than the old one (or the same one, when only the relay was old) and its relay both name the installed build.
  for (let waited = 0; ; waited += 500) {
    const now = await builds();
    const supervisorNew = now.supervisor !== null && now.supervisor.version === installed && (!supervisorStale || now.supervisor.pid !== supervisor.pid);
    if (supervisorNew && now.relay?.version === installed && now.relay.pid !== relay.pid) {
      return [supervisorStale ? `teamai supervise 와 중계를 새 빌드로 다시 시작했습니다 (supervise pid ${supervisor.pid} → ${now.supervisor!.pid}, 중계 pid ${now.relay.pid}, TeamAI ${installed})` : `중계를 새 빌드로 다시 시작했습니다 (pid ${relay.pid} → ${now.relay.pid}, TeamAI ${installed})`];
    }
    if (waited >= waitMs) return [`다시 시작하라고 했지만 ${Math.round(waitMs / 1000)}초 안에 새 빌드(${installed})로 도는 ${supervisorNew ? '중계' : 'teamai supervise'}를 확인하지 못했습니다. teamai doctor 로 확인합니다`];
    await sleep(500);
  }
}
