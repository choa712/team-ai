import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AutostartResult, RunResult } from '../src/autostart.js';
import { fixDoctor, formatDoctorLine, runDoctor, type DoctorLine, type FixOptions } from '../src/doctor.js';
import { createServer } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { isStale, restartStale, staleLines, stopRelayIfIdle, type RestartOptions, type Running } from '../src/restart.js';
import { stopIfIdle } from '../src/runtime.js';
import { defaultConfig } from '../src/storage.js';
import { paths } from '../src/storage.js';
import { claimSupervisorRecord, recordedSupervisorBuild } from '../src/supervisor.js';
import { packageVersion } from '../src/version.js';

const NEW = '0.1.0+bbbbbbb'; const OLD = '0.1.0+aaaaaaa';
const ok = (out = ''): RunResult => ({ code: 0, out, err: '' });

// A PC as the restart sees it: what runs, what launchctl answers, what the relay was asked. `after` is what runs once the relay has stopped.
// The relay agrees it is idle and stops by itself; asked to take its supervisor along, that one ends too. Nothing is ever signalled.
function pc(before: Running, after: Running = before) {
  const calls: string[] = []; const dead = new Set<number>(); let restarted = false; const asked: boolean[] = [];
  const options: RestartOptions = {
    installed: NEW, changed: true, uid: 501, waitMs: 1_000,
    builds: () => Promise.resolve(restarted ? after : before),
    relayPid: () => Promise.resolve(before.relay?.pid ?? null),
    stopIfIdle: (pid, withSupervisor) => { assert.equal(pid, before.relay?.pid); asked.push(withSupervisor); if (before.relay) dead.add(before.relay.pid); if (withSupervisor && before.supervisor) dead.add(before.supervisor.pid); restarted = true; return Promise.resolve({ kind: 'stopped' }); },
    sleep: () => Promise.resolve(),
    alive: (pid) => !dead.has(pid),
    run: (file, args) => {
      calls.push([file, ...args].join(' '));
      if (args[0] === 'print') return Promise.resolve(ok(`gui/501/com.teamai.proxy = {\n\tstate = running\n\tpid = ${before.supervisor?.pid ?? 0}\n}\n`));
      return Promise.resolve(ok());
    },
  };
  return { options, calls, asked };
}

test('a build is stale when it names another one or none', () => {
  assert.equal(isStale(null, NEW), false);
  assert.equal(isStale({ pid: 1, version: NEW }, NEW), false);
  assert.equal(isStale({ pid: 1, version: OLD }, NEW), true);
  assert.equal(isStale({ pid: 1, version: null }, NEW), true, 'a process from before builds were named is an old build');
});

test('doctor lines: one problem for each of supervise and relay on another build, with what to run', () => {
  assert.deepEqual(staleLines({ supervisor: { pid: 10, version: NEW }, relay: { pid: 11, version: NEW } }, NEW), []);
  const both = staleLines({ supervisor: { pid: 10, version: null }, relay: { pid: 11, version: OLD } }, NEW);
  assert.equal(both.length, 2);
  assert.match(both[0]!.text, /teamai supervise\(pid 10\)가 설치된 빌드\(0\.1\.0\+bbbbbbb\)가 아닌 빌드를 알 수 없는 옛 빌드로 돕니다/);
  assert.match(both[1]!.text, /중계\(pid 11\)가 설치된 빌드\(0\.1\.0\+bbbbbbb\)가 아닌 0\.1\.0\+aaaaaaa로 돕니다/);
  assert.ok(both.every((line) => !line.fix.startsWith('teamai update')), 'a supervise too old to name its build is not one update restarts');
  assert.equal(staleLines({ supervisor: { pid: 10, version: null }, relay: { pid: 11, version: null } }, NEW, 'darwin', 501)[0]!.fix,
    '열린 세션이 없을 때 이번 한 번만 직접 다시 시작합니다 (로그인 항목이면 launchctl kickstart -k gui/501/com.teamai.proxy, 아니면 teamai supervise 를 띄운 터미널에서 멈춘(Ctrl-C) 뒤 다시 실행). 로그인 항목과 로그인 작업은 그 뒤로 teamai update 가 다시 시작합니다');
  assert.match(staleLines({ supervisor: { pid: 10, version: null }, relay: null }, NEW, 'win32')[0]!.fix, /로그아웃했다가 다시 로그인/);
  assert.doesNotMatch(staleLines({ supervisor: { pid: 10, version: null }, relay: null }, NEW, 'linux')[0]!.fix, /teamai restart/, 'teamai restart leaves a supervise started by hand running');
  const named = staleLines({ supervisor: { pid: 10, version: OLD }, relay: { pid: 11, version: OLD } }, NEW);
  assert.ok(named.every((line) => line.fix.startsWith('teamai update')), 'builds that name themselves are restarted by update');
  const alone = staleLines({ supervisor: null, relay: { pid: 11, version: OLD } }, NEW);
  assert.equal(alone[0]!.fix, 'teamai restart (열린 세션이 없을 때)');
});

test('nothing running, or everything on the installed build: nothing is asked', async () => {
  const none = pc({ supervisor: null, relay: null });
  assert.deepEqual(await restartStale({ ...none.options, platform: 'darwin' }), ['중계는 꺼져 있습니다. 다음에 켜면 새 빌드로 돕니다']);
  assert.deepEqual(await restartStale({ ...none.options, platform: 'darwin', changed: false }), []);
  const same = pc({ supervisor: { pid: 10, version: NEW }, relay: { pid: 11, version: NEW } });
  assert.deepEqual(await restartStale({ ...same.options, platform: 'darwin', changed: false }), []);
  assert.deepEqual(same.calls, []); assert.deepEqual(same.asked, []);
});

test('macOS: the idle relay stops and takes the supervise of the login item with it; launchd starts the new build', async () => {
  const mac = pc({ supervisor: { pid: 10, version: OLD }, relay: { pid: 11, version: OLD } }, { supervisor: { pid: 20, version: NEW }, relay: { pid: 21, version: NEW } });
  const lines = await restartStale({ ...mac.options, platform: 'darwin' });
  assert.deepEqual(mac.asked, [true], 'one question to the relay, asking it to take its supervisor along');
  assert.deepEqual(mac.calls, ['/bin/launchctl print gui/501/com.teamai.proxy', '/bin/launchctl kickstart gui/501/com.teamai.proxy'], 'no -k: launchd kills nothing');
  assert.deepEqual(lines, ['teamai supervise 와 중계를 새 빌드로 다시 시작했습니다 (supervise pid 10 → 20, 중계 pid 21, TeamAI 0.1.0+bbbbbbb)']);
});

test('a busy relay, one that does not say, or one too old to ask: nothing is restarted and the line says what to run', async () => {
  const mac = pc({ supervisor: { pid: 10, version: OLD }, relay: { pid: 11, version: OLD } });
  assert.deepEqual(await restartStale({ ...mac.options, platform: 'darwin', stopIfIdle: () => Promise.resolve({ kind: 'busy', inflight: 3 }) }), ['teamai supervise 와 중계가 옛 빌드로 돌지만, 처리 중인 요청이 3개라 다시 시작하지 않았습니다. 끝난 뒤 teamai update 를 다시 실행하세요']);
  assert.match((await restartStale({ ...mac.options, platform: 'darwin', stopIfIdle: () => Promise.resolve({ kind: 'refreshing' }) }))[0]!, /계정 토큰을 갱신하는 중이라 다시 시작하지 않았습니다/);
  const unknown = await restartStale({ ...mac.options, platform: 'darwin', stopIfIdle: () => Promise.resolve({ kind: 'unknown' }) });
  assert.match(unknown[0]!, /처리 중인 요청이 없는지 답하지 않아 다시 시작하지 않았습니다/);
  const old = await restartStale({ ...mac.options, platform: 'darwin', stopIfIdle: () => Promise.resolve({ kind: 'unsupported' }) });
  assert.match(old[0]!, /오래된 빌드라 다시 시작하지 않았습니다\. 열린 세션이 없을 때 이번 한 번만 직접 다시 시작합니다: launchctl kickstart -k gui\/501\/com\.teamai\.proxy$/);
  assert.ok(!mac.calls.some((call) => call.includes('kickstart')));
});

test('a supervise from before the handshake is not asked: its relay would be started again under it', async () => {
  const mac = pc({ supervisor: { pid: 10, version: null }, relay: { pid: 11, version: null } });
  const lines = await restartStale({ ...mac.options, platform: 'darwin' });
  assert.deepEqual(lines, ['teamai supervise 와 중계가 옛 빌드로 돕니다. 이 teamai supervise 는 스스로 다시 시작하는 기능보다 오래된 빌드라 건드리지 않았습니다. 열린 세션이 없을 때 이번 한 번만 직접 다시 시작합니다: launchctl kickstart -k gui/501/com.teamai.proxy']);
  assert.deepEqual(mac.asked, [], 'the relay is not stopped either'); assert.ok(!mac.calls.some((call) => call.includes('kickstart')));
});

test('a relay that is recorded but does not answer, or no relay under an old supervise: nothing is restarted', async () => {
  const silent = pc({ supervisor: { pid: 10, version: OLD }, relay: null });
  const lines = await restartStale({ ...silent.options, platform: 'darwin', relayPid: () => Promise.resolve(11) });
  assert.deepEqual(lines, ['중계(pid 11)가 응답하지 않아 옛 빌드인지, 처리 중인 요청이 있는지 확인하지 못했습니다. 아무것도 다시 시작하지 않았습니다. teamai doctor 로 확인합니다']);
  assert.deepEqual(silent.calls, []); assert.deepEqual(silent.asked, []);
  const bare = pc({ supervisor: { pid: 10, version: OLD }, relay: null });
  assert.match((await restartStale({ ...bare.options, platform: 'darwin' }))[0]!, /그 아래 중계가 떠 있지 않아 다시 시작하지 않았습니다/);
  assert.deepEqual(bare.asked, []);
});

test('a supervise started by hand is left as it is', async () => {
  // launchd's job is another process (or there is none): this supervisor has nothing to start it again.
  const hand = pc({ supervisor: { pid: 10, version: OLD }, relay: { pid: 11, version: OLD } });
  const lines = await restartStale({ ...hand.options, platform: 'darwin', run: (file, args) => { hand.calls.push([file, ...args].join(' ')); return Promise.resolve(args[0] === 'print' ? ok('\tpid = 999\n') : ok()); } });
  assert.match(lines[0]!, /teamai supervise\(pid 10\)는 0\.1\.0\+aaaaaaa로 돕니다\. 로그인 항목이나 로그인 작업이 띄운 것이 아니라\(직접 띄운 것이라\) 건드리지 않았습니다/);
  assert.ok(!hand.calls.some((call) => call.includes('kickstart'))); assert.deepEqual(hand.asked, []);
  const linux = pc({ supervisor: { pid: 10, version: OLD }, relay: { pid: 11, version: OLD } });
  assert.match((await restartStale({ ...linux.options, platform: 'linux' }))[0]!, /건드리지 않았습니다/);
  const windows = pc({ supervisor: { pid: 10, version: OLD }, relay: { pid: 11, version: OLD } });
  assert.match((await restartStale({ ...windows.options, platform: 'win32', commandLine: () => 'node C:\\t\\dist\\src\\cli.js supervise --keep-relay', taskRuns: () => Promise.resolve(false) }))[0]!, /건드리지 않았습니다/);
  assert.deepEqual(windows.asked, []);
});

test('a relay nothing supervises is only named', async () => {
  const lone = pc({ supervisor: null, relay: { pid: 11, version: OLD } });
  const lines = await restartStale({ ...lone.options, platform: 'darwin' });
  assert.match(lines[0]!, /중계\(pid 11\)는 0\.1\.0\+aaaaaaa로 돕니다\. teamai supervise 가 맡은 중계가 아니라 다시 시작하지 않았습니다.*teamai restart/);
  assert.deepEqual(lone.asked, []); assert.deepEqual(lone.calls, []);
});

test('only the relay is old under a current supervise: the relay stops alone and the supervise starts the next', async () => {
  const mac = pc({ supervisor: { pid: 10, version: NEW }, relay: { pid: 11, version: OLD } }, { supervisor: { pid: 10, version: NEW }, relay: { pid: 21, version: NEW } });
  const lines = await restartStale({ ...mac.options, platform: 'darwin' });
  assert.deepEqual(mac.asked, [false], 'the supervisor stays'); assert.deepEqual(mac.calls, []);
  assert.deepEqual(lines, ['중계를 새 빌드로 다시 시작했습니다 (pid 11 → 21, TeamAI 0.1.0+bbbbbbb)']);
});

test('Windows: the sign-in task copy ends with its idle relay and the task is started again', async () => {
  const win = pc({ supervisor: { pid: 10, version: OLD }, relay: { pid: 11, version: OLD } }, { supervisor: { pid: 20, version: NEW }, relay: { pid: 21, version: NEW } });
  let started = 0;
  const startTask = (): Promise<AutostartResult> => { started++; return Promise.resolve({ ok: true, lines: ['등록했습니다. 지금 띄웠습니다 (teamai supervise pid 20).'] }); };
  const lines = await restartStale({ ...win.options, platform: 'win32', commandLine: () => 'C:\\node.exe "C:\\t\\dist\\src\\cli.js" supervise --keep-relay', taskRuns: () => Promise.resolve(true), startTask });
  assert.deepEqual(win.asked, [true]); assert.equal(started, 1);
  assert.deepEqual(lines, ['teamai supervise 와 중계를 새 빌드로 다시 시작했습니다 (supervise pid 10 → 20, 중계 pid 21, TeamAI 0.1.0+bbbbbbb)']);
  // The task is missing, switched off, or runs another install or data folder: this supervise would not come back, so it is left.
  const off = pc({ supervisor: { pid: 10, version: OLD }, relay: { pid: 11, version: OLD } });
  assert.match((await restartStale({ ...off.options, platform: 'win32', commandLine: () => 'node cli.js supervise --keep-relay', taskRuns: () => Promise.resolve(false) }))[0]!, /건드리지 않았습니다/);
  assert.deepEqual(off.asked, []);
});

test('a supervise that stays after its relay stopped (it did not start that relay) is reported, not signalled', async () => {
  const stays = pc({ supervisor: { pid: 10, version: OLD }, relay: { pid: 11, version: OLD } });
  const lines = await restartStale({ ...stays.options, platform: 'darwin', stopIfIdle: () => Promise.resolve({ kind: 'stopped' }) });
  assert.match(lines[0]!, /중계는 멈췄지만 teamai supervise\(pid 10\)가 끝나지 않았습니다/);
  assert.ok(!stays.calls.some((call) => call.includes('kickstart')));
});

test('a restart that does not show the new build in time says so', async () => {
  const mac = pc({ supervisor: { pid: 10, version: OLD }, relay: { pid: 11, version: OLD } }, { supervisor: null, relay: null });
  const lines = await restartStale({ ...mac.options, platform: 'darwin' });
  assert.deepEqual(lines, ['다시 시작하라고 했지만 1초 안에 새 빌드(0.1.0+bbbbbbb)로 도는 teamai supervise를 확인하지 못했습니다. teamai doctor 로 확인합니다']);
});

test('a supervisor writes its build into supervisor.json; a record without one reads as no build', async () => {
  const previous = process.env.TEAMAI_HOME;
  process.env.TEAMAI_HOME = await mkdtemp(join(tmpdir(), 'teamai-restart-'));
  try {
    await claimSupervisorRecord();
    const record = JSON.parse(await readFile(paths().supervisor, 'utf8')) as { version?: string };
    assert.equal(record.version, await packageVersion());
    assert.deepEqual(await recordedSupervisorBuild(), { pid: process.pid, version: await packageVersion() });
  } finally { if (previous === undefined) delete process.env.TEAMAI_HOME; else process.env.TEAMAI_HOME = previous; }
});

test('doctor reports a supervise and a relay on another build as problems', async () => {
  const previous = process.env.TEAMAI_HOME;
  process.env.TEAMAI_HOME = await mkdtemp(join(tmpdir(), 'teamai-restart-doctor-'));
  try {
    const lines = (await runDoctor({ installRoot: null, installedVersion: NEW, runningBuilds: () => Promise.resolve({ supervisor: { pid: 10, version: OLD }, relay: { pid: 11, version: OLD } }) })).map(formatDoctorLine);
    assert.ok(lines.includes('[문제] 중계: teamai supervise(pid 10)가 설치된 빌드(0.1.0+bbbbbbb)가 아닌 0.1.0+aaaaaaa로 돕니다. 새 빌드의 TeamAI Cloud 동작(승인 확인, 보고)이 돌지 않습니다. 고칠 명령: teamai update (처리 중인 요청이 없으면 다시 시작합니다)'), lines.join('\n'));
    assert.ok(lines.includes('[문제] 중계: 중계(pid 11)가 설치된 빌드(0.1.0+bbbbbbb)가 아닌 0.1.0+aaaaaaa로 돕니다. 고칠 명령: teamai update (처리 중인 요청이 없으면 다시 시작합니다)'), lines.join('\n'));
    // A supervise from before builds were named: update leaves it, so doctor names the one-time restart by hand.
    const unnamed = (await runDoctor({ installRoot: null, installedVersion: NEW, runningBuilds: () => Promise.resolve({ supervisor: { pid: 10, version: null }, relay: { pid: 11, version: OLD } }) })).map(formatDoctorLine);
    const line = unnamed.find((text) => text.startsWith('[문제] 중계: teamai supervise(pid 10)가 설치된 빌드(0.1.0+bbbbbbb)가 아닌 빌드를 알 수 없는 옛 빌드로 돕니다'));
    assert.match(line ?? '', /고칠 명령: 열린 세션이 없을 때 이번 한 번만 직접 다시 시작합니다 \(.+\)\. 로그인 항목과 로그인 작업은 그 뒤로 teamai update 가 다시 시작합니다$/, unnamed.join('\n'));
    const same = (await runDoctor({ installRoot: null, installedVersion: NEW, runningBuilds: () => Promise.resolve({ supervisor: null, relay: null }) })).map(formatDoctorLine);
    assert.ok(!same.some((line) => line.includes('옛 빌드') || line.includes('아닌')), same.join('\n'));
  } finally { if (previous === undefined) delete process.env.TEAMAI_HOME; else process.env.TEAMAI_HOME = previous; }
});

test('the relay stops only when it relays nothing, and marks itself in the same step', () => {
  let stops = 0; const stop = (): void => { stops++; };
  const busy = [{ openResponses: 0, stopping: false, refreshesUnderWay: 0 }, { openResponses: 2, stopping: false, refreshesUnderWay: 0 }];
  const refused = stopIfIdle(busy, stop);
  assert.deepEqual([refused.status, refused.body.stopped, refused.body.inflight, refused.then], [200, false, 2, undefined]);
  assert.ok(busy.every((pool) => !pool.stopping), 'a busy relay goes on admitting requests');
  const idle = [{ openResponses: 0, stopping: false, refreshesUnderWay: 0 }, { openResponses: 0, stopping: false, refreshesUnderWay: 0 }];
  const renewing = [{ openResponses: 0, stopping: false, refreshesUnderWay: 1 }];
  const waits = stopIfIdle(renewing, stop);
  assert.deepEqual([waits.body.stopped, waits.body.refreshing, waits.then, renewing[0]!.stopping], [false, 1, undefined, false], 'a token refresh under way is not idle');
  const agreed = stopIfIdle(idle, stop);
  assert.deepEqual([agreed.status, agreed.body.stopped], [200, true]);
  assert.ok(idle.every((pool) => pool.stopping), 'what arrives after the answer is refused, not started');
  assert.equal(stops, 0, 'the stop starts after the answer is written'); agreed.then?.(); assert.equal(stops, 1);
  const starting = stopIfIdle(idle.map(() => ({ openResponses: 0, stopping: false, refreshesUnderWay: 0 })), null);
  assert.deepEqual([starting.status, starting.body.stopped], [503, false]);
});

test('asking a relay to stop if idle: stopped, busy, too old to ask, or no usable answer', async () => {
  const previous = process.env.TEAMAI_HOME;
  process.env.TEAMAI_HOME = await mkdtemp(join(tmpdir(), 'teamai-restart-ask-'));
  let answer: { status: number; body: string } = { status: 404, body: '{}' }; let seen = '';
  const server = createServer((req, res) => { seen = `${req.method} ${req.url} ${req.headers.authorization}`; res.writeHead(answer.status, { 'content-type': 'application/json' }).end(answer.body); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address(); assert(address && typeof address !== 'string');
  try {
    const config = defaultConfig(); config.proxy.controlPort = address.port;
    await writeFile(join(process.env.TEAMAI_HOME, 'config.json'), JSON.stringify(config));
    assert.deepEqual(await stopRelayIfIdle(7), { kind: 'unsupported' }, 'a relay from before the endpoint answers 404');
    assert.equal(seen, `POST /stop-if-idle?pid=7 Bearer ${config.proxy.clientToken}`);
    await stopRelayIfIdle(7, true); assert.equal(seen, `POST /stop-if-idle?pid=7&supervisor=exit Bearer ${config.proxy.clientToken}`);
    answer = { status: 409, body: JSON.stringify({ stopped: false, pid: 8 }) }; assert.deepEqual(await stopRelayIfIdle(7), { kind: 'unknown' }, 'another relay answers by now: nothing was stopped');
    answer = { status: 200, body: JSON.stringify({ stopped: true, inflight: 0 }) }; assert.deepEqual(await stopRelayIfIdle(7), { kind: 'stopped' });
    answer = { status: 200, body: JSON.stringify({ stopped: false, inflight: 4 }) }; assert.deepEqual(await stopRelayIfIdle(7), { kind: 'busy', inflight: 4 });
    answer = { status: 200, body: JSON.stringify({ stopped: false, inflight: 0, refreshing: 1 }) }; assert.deepEqual(await stopRelayIfIdle(7), { kind: 'refreshing' });
    answer = { status: 503, body: JSON.stringify({ stopped: false, starting: true }) }; assert.deepEqual(await stopRelayIfIdle(7), { kind: 'unknown' });
    answer = { status: 200, body: 'not json' }; assert.deepEqual(await stopRelayIfIdle(7), { kind: 'unknown' });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (previous === undefined) delete process.env.TEAMAI_HOME; else process.env.TEAMAI_HOME = previous;
  }
});

test('doctor --fix: a relay on another build goes through restartStale; the sign-in task is put back; a released link points to the setup line', async () => {
  const restarted: string[] = [];
  const fix = (lines: string[], extra: Partial<FixOptions> = {}): Promise<string[]> => fixDoctor([], {
    installed: NEW, platform: 'darwin', restart: async (v) => { restarted.push(v); return lines; }, ...extra,
  });
  // restartStale decides (in-flight 0 only, only what the sign-in task or login item brings back); its lines are passed on.
  assert.deepEqual(await fix(['teamai supervise 와 중계가 옛 빌드로 돌지만, 처리 중인 요청이 2개라 다시 시작하지 않았습니다. 끝난 뒤 teamai update 를 다시 실행하세요']), ['[중계] teamai supervise 와 중계가 옛 빌드로 돌지만, 처리 중인 요청이 2개라 다시 시작하지 않았습니다. 끝난 뒤 teamai update 를 다시 실행하세요']);
  assert.deepEqual(restarted, [NEW]);
  assert.deepEqual(await fix([]), ['[안내] 저절로 고칠 것이 없습니다']);
  // The real restartStale: a relay nothing supervises is left running (its sessions would find no relay), and no stop is asked of it.
  const stops: number[] = [];
  const standalone = await fixDoctor([], { installed: NEW, platform: 'darwin', restart: (v) => restartStale({ installed: v, changed: false, builds: async () => ({ supervisor: null, relay: { pid: 4321, version: OLD } }), stopIfIdle: async (pid) => { stops.push(pid); return { kind: 'stopped' }; } }) });
  assert.equal(standalone.length, 1);
  assert.match(standalone[0]!, /^\[중계\] 실행 중인 중계\(pid 4321\)는 .*teamai supervise 가 맡은 중계가 아니라 다시 시작하지 않았습니다/);
  assert.deepEqual(stops, []);
  // Windows, a linked PC doctor found without the task: put back and started; a refusal is passed on, not thrown.
  const noTask: DoctorLine[] = [{ level: 'problem', area: 'TeamAI Cloud', text: '로그인할 때 TeamAI 가 저절로 뜨지 않습니다', fix: 'teamai autostart on' }];
  let ons = 0;
  const on = async (): Promise<AutostartResult> => { ons++; return { ok: true, lines: ['로그인할 때 TeamAI 가 저절로 뜨도록 등록했습니다'] }; };
  const win = (found: DoctorLine[], extra: Partial<FixOptions>): Promise<string[]> => fixDoctor(found, { installed: NEW, platform: 'win32', restart: async () => [], ...extra });
  assert.deepEqual(await win(noTask, { autostartState: async () => 'absent', autostartOn: on }), ['[고침] 로그인 작업: 로그인할 때 TeamAI 가 저절로 뜨도록 등록했습니다']);
  // Switched off by the person: left off, and the line says how to switch it on.
  assert.deepEqual(await win(noTask, { autostartState: async () => 'off', autostartOn: on }), ['[그대로] 로그인 작업: 작업 스케줄러에서 꺼 둔 작업은 켜지 않았습니다. 다시 쓰려면 teamai autostart on 을 실행합니다']);
  assert.deepEqual(await win(noTask, { autostartState: async () => null, autostartOn: on }), ['[안내] 저절로 고칠 것이 없습니다'], 'not when it cannot be told');
  // Doctor did not ask for it (a PC not linked to TeamAI Cloud): nothing is registered.
  let asked = 0;
  assert.deepEqual(await win([], { autostartState: async () => { asked++; return 'absent'; }, autostartOn: on }), ['[안내] 저절로 고칠 것이 없습니다']);
  assert.equal(asked, 0);
  assert.equal(ons, 1);
  // macOS, a linked Mac doctor found without the login item: written and loaded the same way; Linux has none to make.
  const other = (platform: NodeJS.Platform): Promise<string[]> => fixDoctor(noTask, { installed: NEW, platform, restart: async () => [], autostartState: async () => 'absent', autostartOn: on });
  assert.deepEqual(await other('darwin'), ['[고침] 로그인 작업: 로그인할 때 TeamAI 가 저절로 뜨도록 등록했습니다']);
  // Switched off with launchctl disable: left off, and the line says the macOS way to switch it on.
  assert.deepEqual(await fixDoctor(noTask, { installed: NEW, platform: 'darwin', restart: async () => [], autostartState: async () => 'off', autostartOn: on }), ['[그대로] 로그인 작업: launchctl disable 로 꺼 둔 로그인 항목은 켜지 않았습니다. 다시 쓰려면 launchctl enable gui/$(id -u)/com.teamai.proxy 뒤에 teamai autostart on 을 실행합니다']);
  assert.deepEqual(await other('linux'), ['[안내] 저절로 고칠 것이 없습니다']);
  assert.equal(ons, 2);
  assert.deepEqual(await win(noTask, { autostartState: async () => 'absent', autostartOn: async () => ({ ok: false, lines: ['등록했습니다. 지금 띄우지는 못했습니다'] }) }), ['[그대로] 로그인 작업: 등록했습니다. 지금 띄우지는 못했습니다']);
  assert.deepEqual(await win(noTask, { autostartState: async () => 'absent', autostartOn: async () => { throw new Error('작업 스케줄러에 "TeamAI Supervise" 를 등록하지 못했습니다'); } }), ['[그대로] 로그인 작업: 작업 스케줄러에 "TeamAI Supervise" 를 등록하지 못했습니다. 관리자에게 이 줄을 전합니다']);
  // A link the server released: doctor cannot announce again (the value is gone once approved), so it names the setup line.
  const todo = '[할 일] TeamAI Cloud: 서버에서 이 PC 의 등록이 해제돼 있습니다. 관리자가 알린 teamai setup 한 줄을 다시 실행하면 이 PC 의 예전 등록을 옆에 옮겨 두고 같은 줄로 다시 알립니다';
  // Both lines doctor prints for it: the announce answered 410, or the last report did.
  for (const text of ['이 PC 의 장비 등록이 해제됐습니다', '서버가 이 장비를 해제됐다고 답했습니다']) {
    assert.deepEqual(await fixDoctor([{ level: 'problem', area: 'TeamAI Cloud', text }], { installed: NEW, restart: async () => [], platform: 'darwin' }), [todo]);
  }
  // Another Cloud problem is not taken for it.
  assert.deepEqual(await fixDoctor([{ level: 'problem', area: 'TeamAI Cloud', text: '마지막 보고가 실패했습니다' }], { installed: NEW, restart: async () => [], platform: 'darwin' }), ['[안내] 저절로 고칠 것이 없습니다']);
});
