import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { AutostartResult, RunResult } from '../src/autostart.js';
import { formatDoctorLine, runDoctor } from '../src/doctor.js';
import { isStale, restartStale, staleLines, type RestartOptions, type Running } from '../src/restart.js';
import { paths } from '../src/storage.js';
import { claimSupervisorRecord, recordedSupervisorBuild } from '../src/supervisor.js';
import { packageVersion } from '../src/version.js';

const NEW = '0.1.0+bbbbbbb'; const OLD = '0.1.0+aaaaaaa';
const ok = (out = ''): RunResult => ({ code: 0, out, err: '' });

// A PC as the restart sees it: what runs, what launchctl answers, what was signalled. `after` is what runs once something was restarted.
function pc(before: Running, after: Running = before) {
  const calls: string[] = []; const killed: Array<[number, string]> = []; const dead = new Set<number>(); let restarted = false;
  const options: RestartOptions = {
    installed: NEW, changed: true, uid: 501, waitMs: 1_000,
    builds: () => Promise.resolve(restarted ? after : before),
    inflight: () => Promise.resolve(0),
    sleep: () => Promise.resolve(),
    alive: (pid) => !dead.has(pid),
    kill: (pid, signal) => { killed.push([pid, signal ?? 'default']); dead.add(pid); restarted = true; },
    run: (file, args) => {
      calls.push([file, ...args].join(' '));
      if (args[0] === 'print') return Promise.resolve(ok(`gui/501/com.teamai.proxy = {\n\tstate = running\n\tpid = ${before.supervisor?.pid ?? 0}\n}\n`));
      if (args[0] === 'kickstart') restarted = true;
      return Promise.resolve(ok());
    },
  };
  return { options, calls, killed };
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
  assert.ok(both.every((line) => line.fix.startsWith('teamai update')));
  const alone = staleLines({ supervisor: null, relay: { pid: 11, version: OLD } }, NEW);
  assert.equal(alone[0]!.fix, 'teamai restart (열린 세션이 없을 때)');
});

test('nothing running, or everything on the installed build: nothing is signalled', async () => {
  const none = pc({ supervisor: null, relay: null });
  assert.deepEqual(await restartStale({ ...none.options, platform: 'darwin' }), ['중계는 꺼져 있습니다. 다음에 켜면 새 빌드로 돕니다']);
  assert.deepEqual(await restartStale({ ...none.options, platform: 'darwin', changed: false }), []);
  const same = pc({ supervisor: { pid: 10, version: NEW }, relay: { pid: 11, version: NEW } });
  assert.deepEqual(await restartStale({ ...same.options, platform: 'darwin', changed: false }), []);
  assert.deepEqual(same.calls, []); assert.deepEqual(same.killed, []);
});

test('macOS: the login item is kickstarted when the relay handles no request', async () => {
  const mac = pc({ supervisor: { pid: 10, version: null }, relay: { pid: 11, version: null } }, { supervisor: { pid: 20, version: NEW }, relay: { pid: 21, version: NEW } });
  const lines = await restartStale({ ...mac.options, platform: 'darwin' });
  assert.deepEqual(mac.calls, ['/bin/launchctl print gui/501/com.teamai.proxy', '/bin/launchctl kickstart -k gui/501/com.teamai.proxy']);
  assert.deepEqual(mac.killed, [], 'launchd ends its own job; nothing is signalled from here');
  assert.deepEqual(lines, ['teamai supervise 와 중계를 새 빌드로 다시 시작했습니다 (supervise pid 10 → 20, 중계 pid 21, TeamAI 0.1.0+bbbbbbb)']);
});

test('requests in flight, or a relay that does not say: nothing is restarted and the line says what to run', async () => {
  const mac = pc({ supervisor: { pid: 10, version: OLD }, relay: { pid: 11, version: OLD } });
  assert.deepEqual(await restartStale({ ...mac.options, platform: 'darwin', inflight: () => Promise.resolve(3) }), ['teamai supervise 와 중계가 옛 빌드로 돌지만, 처리 중인 요청이 3개라 다시 시작하지 않았습니다. 끝난 뒤 teamai update 를 다시 실행하세요']);
  const unknown = await restartStale({ ...mac.options, platform: 'darwin', inflight: () => Promise.resolve(null) });
  assert.match(unknown[0]!, /처리 중인 요청 수를 답하지 않아 다시 시작하지 않았습니다/);
  assert.ok(!mac.calls.some((call) => call.includes('kickstart'))); assert.deepEqual(mac.killed, []);
});

test('a supervise started by hand is never signalled', async () => {
  // launchd's job is another process (or there is none): this supervisor has nothing to start it again.
  const hand = pc({ supervisor: { pid: 10, version: OLD }, relay: { pid: 11, version: OLD } });
  const lines = await restartStale({ ...hand.options, platform: 'darwin', run: (file, args) => { hand.calls.push([file, ...args].join(' ')); return Promise.resolve(args[0] === 'print' ? ok('\tpid = 999\n') : ok()); } });
  assert.match(lines[0]!, /teamai supervise\(pid 10\)는 0\.1\.0\+aaaaaaa로 돕니다\. 로그인 항목이나 로그인 작업이 띄운 것이 아니라\(직접 띄운 것이라\) 건드리지 않았습니다/);
  assert.ok(!hand.calls.some((call) => call.includes('kickstart'))); assert.deepEqual(hand.killed, []);
  const linux = pc({ supervisor: { pid: 10, version: OLD }, relay: null });
  assert.match((await restartStale({ ...linux.options, platform: 'linux' }))[0]!, /건드리지 않았습니다/);
  const windows = pc({ supervisor: { pid: 10, version: OLD }, relay: null });
  assert.match((await restartStale({ ...windows.options, platform: 'win32', commandLine: () => 'node C:\\t\\dist\\src\\cli.js supervise', taskPresent: () => Promise.resolve(true) }))[0]!, /건드리지 않았습니다/);
  assert.deepEqual(windows.killed, []);
});

test('a relay nothing supervises is only named', async () => {
  const lone = pc({ supervisor: null, relay: { pid: 11, version: OLD } });
  const lines = await restartStale({ ...lone.options, platform: 'darwin' });
  assert.match(lines[0]!, /중계\(pid 11\)는 0\.1\.0\+aaaaaaa로 돕니다\. teamai supervise 가 맡은 중계가 아니라 다시 시작하지 않았습니다.*teamai restart/);
  assert.deepEqual(lone.killed, []); assert.deepEqual(lone.calls, []);
});

test('only the relay is old under a current supervise: the relay is asked to stop and the supervise starts the next', async () => {
  const mac = pc({ supervisor: { pid: 10, version: NEW }, relay: { pid: 11, version: OLD } }, { supervisor: { pid: 10, version: NEW }, relay: { pid: 21, version: NEW } });
  const lines = await restartStale({ ...mac.options, platform: 'darwin' });
  assert.deepEqual(mac.killed, [[11, 'SIGTERM']]); assert.deepEqual(mac.calls, []);
  assert.deepEqual(lines, ['중계를 새 빌드로 다시 시작했습니다 (pid 11 → 21, TeamAI 0.1.0+bbbbbbb)']);
});

test('Windows: the sign-in task copy is ended with its relay and the task started again', async () => {
  const win = pc({ supervisor: { pid: 10, version: OLD }, relay: { pid: 11, version: OLD } }, { supervisor: { pid: 20, version: NEW }, relay: { pid: 21, version: NEW } });
  let started = 0;
  const startTask = (): Promise<AutostartResult> => { started++; return Promise.resolve({ ok: true, lines: ['등록했습니다. 지금 띄웠습니다 (teamai supervise pid 20).'] }); };
  const lines = await restartStale({ ...win.options, platform: 'win32', commandLine: () => 'C:\\node.exe "C:\\t\\dist\\src\\cli.js" supervise --keep-relay', taskPresent: () => Promise.resolve(true), startTask });
  assert.deepEqual(win.killed, [[10, 'default'], [11, 'SIGTERM']], 'the supervisor first, so it cannot start a relay again');
  assert.equal(started, 1);
  assert.deepEqual(lines, ['teamai supervise 와 중계를 새 빌드로 다시 시작했습니다 (supervise pid 10 → 20, 중계 pid 21, TeamAI 0.1.0+bbbbbbb)']);
  // The task switched off or missing: this supervise would not come back, so it is left.
  const off = pc({ supervisor: { pid: 10, version: OLD }, relay: null });
  assert.match((await restartStale({ ...off.options, platform: 'win32', commandLine: () => 'node cli.js supervise --keep-relay', taskPresent: () => Promise.resolve(false) }))[0]!, /건드리지 않았습니다/);
  assert.deepEqual(off.killed, []);
});

test('a restart that does not show the new build in time says so', async () => {
  const mac = pc({ supervisor: { pid: 10, version: OLD }, relay: null }, { supervisor: { pid: 10, version: OLD }, relay: null });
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
    const lines = (await runDoctor({ installRoot: null, installedVersion: NEW, runningBuilds: () => Promise.resolve({ supervisor: { pid: 10, version: null }, relay: { pid: 11, version: OLD } }) })).map(formatDoctorLine);
    assert.ok(lines.includes('[문제] 중계: teamai supervise(pid 10)가 설치된 빌드(0.1.0+bbbbbbb)가 아닌 빌드를 알 수 없는 옛 빌드로 돕니다. 새 빌드의 TeamAI Cloud 동작(승인 확인, 보고)이 돌지 않습니다. 고칠 명령: teamai update (처리 중인 요청이 없으면 다시 시작합니다)'), lines.join('\n'));
    assert.ok(lines.includes('[문제] 중계: 중계(pid 11)가 설치된 빌드(0.1.0+bbbbbbb)가 아닌 0.1.0+aaaaaaa로 돕니다. 고칠 명령: teamai update (처리 중인 요청이 없으면 다시 시작합니다)'), lines.join('\n'));
    const same = (await runDoctor({ installRoot: null, installedVersion: NEW, runningBuilds: () => Promise.resolve({ supervisor: null, relay: null }) })).map(formatDoctorLine);
    assert.ok(!same.some((line) => line.includes('옛 빌드') || line.includes('아닌')), same.join('\n'));
  } finally { if (previous === undefined) delete process.env.TEAMAI_HOME; else process.env.TEAMAI_HOME = previous; }
});
