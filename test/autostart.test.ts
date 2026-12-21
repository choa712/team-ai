// `teamai autostart` (autostart.ts): Windows' sign-in task, against a stand-in
// Task Scheduler, and macOS' login item, against a stand-in launchctl and a
// temporary home. No schtasks, whoami or launchctl runs here: every program is
// the injected runner, which records what it was given and reads the task file
// while it still exists. Paths have spaces, Korean and & in them, as under a
// Windows profile.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, posix } from 'node:path';
import test from 'node:test';
import { autostartOff, autostartOn, autostartPresent, autostartRun, autostartStatus, autostartTaskState, taskRunsProcess, quoteArgument, setupAutostart, stableNode, stableNodeDir, TASK_LABEL, taskName, type AutostartOptions, type RunResult, type Runner } from '../src/autostart.js';

const SID = 'S-1-5-21-1111111111-2222222222-3333333333-1001';
const TASK = `TeamAI Supervise-${SID}`;
const ROOT = 'C:\\Users\\홍 길동\\team ai & co';
const NODE = 'C:\\Program Files\\nodejs\\node.exe';
const SCHTASKS = 'C:\\Windows\\System32\\schtasks.exe';
const OK: RunResult = { code: 0, out: 'SUCCESS', err: '' };

interface Call { file: string; args: string[]; bytes?: Buffer; path?: string }
// A Task Scheduler of one machine: tasks by name, as schtasks answers for them.
// `user` is the SID whoami answers with; `down` makes every query fail as a scheduler that cannot be asked does.
function scheduler(fail: { whoami?: number; create?: RunResult; run?: number; remove?: RunResult; down?: boolean } = {}) {
  const calls: Call[] = []; const tasks = new Map<string, string>(); const who = { user: SID };
  const run: Runner = async (file, args) => {
    const call: Call = { file, args: [...args] }; calls.push(call);
    if (file === 'C:\\Windows\\System32\\whoami.exe') return { code: fail.whoami ?? 0, out: fail.whoami ? '' : `"desktop-1\\홍 길동","${who.user}"\r\n`, err: '' };
    assert.equal(file, SCHTASKS);
    if (args[0] === '/Query' && args.includes('/FO')) return fail.down ? { code: 1, out: '', err: 'ERROR: The Task Scheduler service is not available.' } : { code: 0, out: [...tasks.keys()].map((n) => `"\\${n}","N/A","Ready"`).join('\r\n'), err: '' };
    const name = args[args.indexOf('/TN') + 1]!;
    if (args[0] === '/Create') {
      call.path = args[args.indexOf('/XML') + 1]!; call.bytes = await readFile(call.path);
      if (fail.create) return fail.create;
      assert.ok(args.includes('/F') || !tasks.has(name), 'a task that exists is replaced only with /F');
      tasks.set(name, decode(call.bytes)); return OK;
    }
    // /XML answers with the definition, as schtasks prints it.
    if (args[0] === '/Query') return tasks.has(name) && !fail.down ? { code: 0, out: tasks.get(name)!, err: '' } : { code: 1, out: '', err: 'ERROR: The system cannot find the file specified.' };
    if (args[0] === '/Run') return { code: fail.run ?? (tasks.has(name) ? 0 : 1), out: '', err: '' };
    if (args[0] === '/Delete') { if (fail.remove) return fail.remove; tasks.delete(name); return OK; }
    throw new Error(`unexpected schtasks ${args.join(' ')}`);
  };
  return { run, calls, tasks, who };
}
function decode(bytes: Buffer): string {
  assert.deepEqual([...bytes.subarray(0, 2)], [0xff, 0xfe], 'UTF-16 little endian with a byte order mark');
  return bytes.subarray(2).toString('utf16le');
}
const windows = (s: ReturnType<typeof scheduler>, extra: Partial<AutostartOptions> = {}): AutostartOptions => ({
  platform: 'win32', env: { SystemRoot: 'C:\\Windows' }, run: s.run, root: ROOT, execPath: NODE,
  supervisorPid: async () => null, relayPid: async () => null, standbyPid: async () => null, commandLine: () => null, sleep: async () => undefined, ...extra,
});

const EXPECTED_XML = [
  '<?xml version="1.0" encoding="UTF-16"?>',
  '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
  '  <RegistrationInfo>',
  '    <Description>Starts TeamAI (teamai supervise: the relay and TeamAI Cloud reports) when this user signs in. Remove it with: teamai autostart off</Description>',
  '  </RegistrationInfo>',
  '  <Triggers>',
  '    <LogonTrigger>',
  '      <Enabled>true</Enabled>',
  `      <UserId>${SID}</UserId>`,
  '    </LogonTrigger>',
  '  </Triggers>',
  '  <Principals>',
  '    <Principal id="Author">',
  `      <UserId>${SID}</UserId>`,
  '      <LogonType>InteractiveToken</LogonType>',
  '      <RunLevel>LeastPrivilege</RunLevel>',
  '    </Principal>',
  '  </Principals>',
  '  <Settings>',
  '    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>',
  '    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>',
  '    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>',
  '    <AllowHardTerminate>true</AllowHardTerminate>',
  '    <StartWhenAvailable>false</StartWhenAvailable>',
  '    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>',
  '    <IdleSettings>',
  '      <StopOnIdleEnd>false</StopOnIdleEnd>',
  '      <RestartOnIdle>false</RestartOnIdle>',
  '    </IdleSettings>',
  '    <AllowStartOnDemand>true</AllowStartOnDemand>',
  '    <Enabled>true</Enabled>',
  '    <Hidden>false</Hidden>',
  '    <RunOnlyIfIdle>false</RunOnlyIfIdle>',
  '    <WakeToRun>false</WakeToRun>',
  '    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>',
  '    <Priority>5</Priority>',
  '    <RestartOnFailure>',
  '      <Interval>PT1M</Interval>',
  '      <Count>3</Count>',
  '    </RestartOnFailure>',
  '  </Settings>',
  '  <Actions Context="Author">',
  '    <Exec>',
  '      <Command>C:\\Windows\\System32\\conhost.exe</Command>',
  '      <Arguments>--headless "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\홍 길동\\team ai &amp; co\\dist\\src\\cli.js" supervise --keep-relay</Arguments>',
  '    </Exec>',
  '  </Actions>',
  '</Task>',
  '',
].join('\r\n');

test('on: one per-user task at sign-in, limited rights, no password, no time limit, the install by absolute paths', async () => {
  const s = scheduler();
  const result = await autostartOn({ ...windows(s), start: false });
  assert.deepEqual(result, { ok: true, lines: [`로그인할 때 TeamAI 가 저절로 뜨도록 작업 스케줄러에 "${TASK_LABEL}" 를 등록했습니다. 다음 로그인 때 뜹니다.`] });
  assert.deepEqual(s.calls.map((c) => [c.file, ...c.args]), [
    ['C:\\Windows\\System32\\whoami.exe', '/user', '/fo', 'csv', '/nh'],
    [SCHTASKS, '/Create', '/TN', 'TeamAI Supervise-S-1-5-21-1111111111-2222222222-3333333333-1001', '/XML', s.calls[1]!.path!, '/F'],
  ]);
  assert.equal(decode(s.calls[1]!.bytes!), EXPECTED_XML);
  // The task file lived in a folder of its own for the one call.
  assert.equal(existsSync(dirname(s.calls[1]!.path!)), false);
});

test('a path is one argument whatever its characters; % (expanded by the scheduler) and " are refused before anything runs', async () => {
  assert.equal(quoteArgument('C:\\Users\\홍 길동\\team ai'), '"C:\\Users\\홍 길동\\team ai"');
  // Trailing backslashes are doubled so the closing quote stays a quote.
  assert.equal(quoteArgument('C:\\a b\\'), '"C:\\a b\\\\"');
  for (const root of ['C:\\Users\\a%USERNAME%b\\team-ai', 'C:\\Users\\x"y\\team-ai']) {
    const s = scheduler();
    await assert.rejects(autostartOn(windows(s, { root })), /경로에 % 나 " 가 있어 로그인 작업에 넣지 않았습니다/);
    assert.deepEqual(s.calls, []);
  }
  const s = scheduler();
  await assert.rejects(autostartOn(windows(s, { root: null })), /설치 폴더의 빌드\(dist\\src\)에서 실행되지 않아/);
  assert.deepEqual(s.calls, []);
});

test('on twice leaves one task, with the paths of the install that ran it last', async () => {
  const s = scheduler();
  await autostartOn({ ...windows(s), start: false });
  await autostartOn({ ...windows(s, { root: 'D:\\새 폴더\\team-ai', execPath: 'D:\\node\\node.exe' }), start: false });
  assert.equal(s.tasks.size, 1);
  assert.equal(s.calls.filter((c) => c.args[0] === '/Create' && c.args.includes('/F')).length, 2);
  assert.match(s.tasks.get(TASK)!, /<Arguments>--headless "D:\\node\\node\.exe" "D:\\새 폴더\\team-ai\\dist\\src\\cli\.js" supervise --keep-relay<\/Arguments>/);
});

test('two Windows users of one PC get a task each, named by their SID', async () => {
  const s = scheduler();
  await autostartOn({ ...windows(s), start: false });
  const other = 'S-1-5-21-1111111111-2222222222-3333333333-1002';
  s.who.user = other;
  await autostartOn({ ...windows(s), start: false });
  assert.deepEqual([...s.tasks.keys()].sort(), [TASK, taskName(other)]);
  assert.match(s.tasks.get(taskName(other))!, new RegExp(`<UserId>${other}</UserId>`));
  // The second user's off leaves the first one's task.
  await autostartOff(windows(s));
  assert.deepEqual([...s.tasks.keys()], [TASK]);
});

test('a data folder chosen in this window (TEAMAI_HOME, XDG_CONFIG_HOME) goes with the task; the default one is left to the task', async () => {
  const args = async (env: NodeJS.ProcessEnv): Promise<string> => {
    const s = scheduler(); await autostartOn({ ...windows(s, { env: { SystemRoot: 'C:\\Windows', ...env } }), start: false });
    return /<Arguments>(.*)<\/Arguments>/.exec(s.tasks.get(TASK)!)![1]!;
  };
  const base = '--headless "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\홍 길동\\team ai &amp; co\\dist\\src\\cli.js" supervise --keep-relay';
  assert.equal(await args({}), base);
  assert.equal(await args({ TEAMAI_HOME: 'D:\\팀 데이터\\teamai' }), `${base} --teamai-home "D:\\팀 데이터\\teamai"`);
  assert.equal(await args({ XDG_CONFIG_HOME: 'E:\\cfg' }), `${base} --teamai-home "E:\\cfg\\teamai"`);
  assert.equal(await args({ TEAMAI_HOME: 'D:\\t', XDG_CONFIG_HOME: 'E:\\cfg' }), `${base} --teamai-home "D:\\t"`, 'TEAMAI_HOME wins, as in storage.ts');
  const s = scheduler();
  await assert.rejects(autostartOn(windows(s, { env: { SystemRoot: 'C:\\Windows', TEAMAI_HOME: 'D:\\100%\\teamai' } })), /경로에 % 나 "/);
  assert.deepEqual(s.calls, []);
});

test('on starts supervise now unless one runs; a running relay is left alone, since the task runs supervise --keep-relay', async () => {
  const runs = (s: ReturnType<typeof scheduler>): number => s.calls.filter((c) => c.args[0] === '/Run').length;
  const registered = `로그인할 때 TeamAI 가 저절로 뜨도록 작업 스케줄러에 "${TASK_LABEL}" 를 등록했습니다`;
  // Nothing runs: the task is started and the supervisor it started is named.
  let s = scheduler(); let looks = 0;
  let result = await autostartOn(windows(s, { supervisorPid: async () => (++looks >= 3 ? 4242 : null) }));
  assert.deepEqual(result.lines, [`${registered}. 지금 띄웠습니다 (teamai supervise pid 4242).`]);
  assert.deepEqual(s.calls.at(-1)!.args, ['/Run', '/TN', TASK]);
  // A supervisor started by hand runs, which ends with its terminal: the task is started all the same, and its copy is seen standing by.
  s = scheduler(); looks = 0;
  result = await autostartOn(windows(s, { supervisorPid: async () => 777, commandLine: () => '"C:\\nodejs\\node.exe" "C:\\team-ai\\dist\\src\\cli.js" supervise', standbyPid: async () => (++looks >= 2 ? 9001 : null) }));
  assert.deepEqual(result, { ok: true, lines: [`${registered}. 다른 teamai supervise(pid 777)가 돌고 있어, 작업의 supervise(pid 9001)가 기다리다가 그것이 끝나면 이어서 맡습니다.`] });
  assert.equal(runs(s), 1);
  // That supervisor ends right after the start and the task's copy takes the record at once: started, not a failure.
  s = scheduler(); looks = 0;
  result = await autostartOn(windows(s, { supervisorPid: async () => (++looks >= 2 ? 9002 : 777), commandLine: () => 'node cli.js supervise' }));
  assert.deepEqual(result, { ok: true, lines: [`${registered}. 지금 띄웠습니다 (teamai supervise pid 9002).`] });
  // Its copy never shows: `on` fails, so the gap is not hidden.
  s = scheduler();
  result = await autostartOn(windows(s, { supervisorPid: async () => 777, waitMs: 1_000 }));
  assert.deepEqual(result, { ok: false, lines: [`${registered}. 다른 teamai supervise(pid 777)가 돌고 있는데, 그것이 끝나면 이어 맡을 작업의 supervise 가 1초 안에 보이지 않았습니다. teamai autostart status 와 teamai doctor 로 확인합니다.`] });
  // The supervisor running is a `supervise --keep-relay`, the task's own copy most likely: started all the same (the scheduler ignores a second), nothing to wait for.
  s = scheduler();
  result = await autostartOn(windows(s, { supervisorPid: async () => 778, commandLine: () => '"C:\\nodejs\\node.exe" "C:\\Users\\홍 길동\\team-ai\\dist\\src\\cli.js" supervise --keep-relay' }));
  assert.deepEqual(result, { ok: true, lines: [`${registered}. teamai supervise(pid 778)가 이미 돌고 있습니다.`] });
  assert.equal(runs(s), 1);
  // A relay runs without one: started all the same, and the line says that relay is left running.
  s = scheduler(); looks = 0;
  result = await autostartOn(windows(s, { relayPid: async () => 555, supervisorPid: async () => (++looks >= 2 ? 4243 : null) }));
  assert.deepEqual(result.lines, [`${registered}. 지금 띄웠습니다 (teamai supervise pid 4243). 이미 도는 중계(pid 555)는 끊지 않고 그대로 둡니다. 그것이 멈추면 supervise 가 이어서 맡습니다.`]);
  assert.equal(runs(s), 1);
  // --no-start: registered only.
  s = scheduler();
  await autostartOn({ ...windows(s), start: false });
  assert.equal(runs(s), 0);
  // The start fails, or nothing names itself in time: still registered, and said so.
  s = scheduler({ run: 1 });
  // Registered but not started: `on` fails, so the command exits 1.
  assert.deepEqual(await autostartOn(windows(s)), { ok: false, lines: [`${registered}. 지금 띄우지는 못했습니다 (schtasks /Run 종료 코드 1). 다음 로그인 때 뜹니다.`] });
  s = scheduler();
  result = await autostartOn(windows(s, { waitMs: 1_000 }));
  assert.deepEqual(result, { ok: false, lines: [`${registered}. 지금 띄우라고 했지만 1초 안에 teamai supervise 가 뜬 것을 확인하지 못했습니다. teamai doctor 로 확인합니다.`] });
  assert.equal(s.tasks.size, 1);
});

test('failures: nothing is registered without the user\'s SID; a refused registration says so and leaves no task file', async () => {
  let s = scheduler({ whoami: 1 });
  await assert.rejects(autostartOn(windows(s)), /이 사용자의 SID 를 읽지 못했습니다 \(whoami \/user 종료 코드 1\)/);
  assert.equal(s.calls.some((c) => c.file === SCHTASKS), false);
  s = scheduler({ create: { code: 1, out: '', err: 'ERROR: Access is denied.\r\n' } });
  await assert.rejects(autostartOn(windows(s)), /작업 스케줄러에 "TeamAI Supervise" 를 등록하지 못했습니다 \(schtasks 종료 코드 1: ERROR: Access is denied\.\)/);
  assert.equal(existsSync(dirname(s.calls[1]!.path!)), false);
  assert.equal(s.calls.some((c) => c.args[0] === '/Run'), false);
  // A message in the console's code page and the PC's language is left out rather than shown garbled.
  s = scheduler({ create: { code: 1, out: '', err: '오류: 액세스가 거부되었습니다.' } });
  await assert.rejects(autostartOn(windows(s)), (error: Error) => error.message.endsWith('(schtasks 종료 코드 1)'));
});

test('on: a switched-on task an elevated window registered, which a normal window cannot replace, is used as it is', async () => {
  const made = scheduler(); await autostartOn({ ...windows(made), start: false });
  const elevated = (): ReturnType<typeof scheduler> => {
    const s = scheduler({ create: { code: 1, out: '', err: 'ERROR: Access is denied.' } });
    for (const [name, xml] of made.tasks) s.tasks.set(name, xml);
    return s;
  };
  const kept = `작업 스케줄러에 "${TASK_LABEL}" 가 이미 있습니다 (다른 권한으로 만든 작업이라 다시 쓰지 못해 그대로 씁니다)`;
  // Nothing runs: the task is started as it is and the supervisor it started is named.
  let s = elevated(); let looks = 0;
  assert.deepEqual(await autostartOn(windows(s, { supervisorPid: async () => (++looks >= 3 ? 4242 : null) })), { ok: true, lines: [`${kept}. 지금 띄웠습니다 (teamai supervise pid 4242).`] });
  assert.deepEqual(s.calls.at(-1)!.args, ['/Run', '/TN', TASK]);
  assert.equal(s.tasks.get(TASK), made.tasks.get(TASK), 'the task is not changed');
  // The task's own copy already runs: said so.
  s = elevated();
  assert.deepEqual(await autostartOn(windows(s, { supervisorPid: async () => 778, commandLine: () => '"C:\\nodejs\\node.exe" "C:\\team-ai\\dist\\src\\cli.js" supervise --keep-relay' })), { ok: true, lines: [`${kept}. teamai supervise(pid 778)가 이미 돌고 있습니다.`] });
  // --no-start (setup): kept, not started.
  s = elevated();
  assert.deepEqual(await autostartOn({ ...windows(s), start: false }), { ok: true, lines: [`${kept}. 다음 로그인 때 뜹니다.`] });
  assert.equal(s.calls.some((c) => c.args[0] === '/Run'), false);
  // Anything but the task `on` would write is neither used nor started: switched off, plain `supervise` (it would
  // take over a running relay and cut its sessions), another node.exe or data folder, elevated, or a second action.
  const xml = made.tasks.get(TASK)!;
  const others: Array<[string, string]> = [
    ['switched off', xml.replaceAll('<Enabled>true</Enabled>', '<Enabled>false</Enabled>')],
    ['plain supervise', xml.replace(' supervise --keep-relay', ' supervise')],
    ['another node.exe', xml.replace('C:\\Program Files\\nodejs\\node.exe', 'D:\\node\\node.exe')],
    ['another data folder', xml.replace(' --keep-relay', ' --keep-relay --teamai-home &quot;D:\\other&quot;')],
    ['elevated', xml.replace('<RunLevel>LeastPrivilege</RunLevel>', '<RunLevel>HighestAvailable</RunLevel>')],
    ['a second action', xml.replace('</Exec>', '</Exec>\n    <Exec><Command>C:\\Windows\\System32\\cmd.exe</Command></Exec>')],
    ['supervise --keep-relay in one quoted argument', xml.replace(' supervise --keep-relay', ' &quot;supervise --keep-relay&quot;')],
    ['no sign-in trigger', xml.replace(/<LogonTrigger>[\s\S]*?<\/LogonTrigger>/, '')],
    ['another user\'s sign-in', xml.replace(/(<LogonTrigger>[\s\S]*?<UserId>)[^<]*(<\/UserId>)/, '$1S-1-5-21-9-9-9-1002$2')],
    ['a time limit', xml.replace('<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>', '<ExecutionTimeLimit>PT1M</ExecutionTimeLimit>')],
    ['the time limit left to the 72-hour default', xml.replace(/\s*<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/, '')],
    ['stops on battery', xml.replace('<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>', '<StopIfGoingOnBatteries>true</StopIfGoingOnBatteries>')],
    ['no restart on failure', xml.replace(/<RestartOnFailure>[\s\S]*?<\/RestartOnFailure>/, '')],
    ['a stored password', xml.replace('<LogonType>InteractiveToken</LogonType>', '<LogonType>Password</LogonType>')],
    ['a time limit on the trigger', xml.replace(/(<LogonTrigger>)/, '$1<ExecutionTimeLimit>PT1M</ExecutionTimeLimit>')],
    ['a delay on the trigger', xml.replace(/(<LogonTrigger>)/, '$1<Delay>PT1H</Delay>')],
    ['a second trigger', xml.replace('</Triggers>', '<BootTrigger><Enabled>true</Enabled></BootTrigger></Triggers>')],
    ['an empty second sign-in trigger (any user)', xml.replace('</Triggers>', '<LogonTrigger/></Triggers>')],
    ['a setting on does not write', xml.replace('</Settings>', '<DeleteExpiredTaskAfter>PT0S</DeleteExpiredTaskAfter></Settings>')],
    ['a working folder', xml.replace('</Arguments>', '</Arguments><WorkingDirectory>D:\\</WorkingDirectory>')],
    ['--KEEP-RELAY in capitals (the CLI reads only --keep-relay)', xml.replace('--keep-relay', '--KEEP-RELAY')],
    ['two spaces inside the checkout path', xml.replace('team ai &amp; co', 'team  ai &amp; co')],
  ];
  // Printed without a setting that equals the scheduler's default (AllowHardTerminate, Enabled, ...): still the same task.
  s = elevated(); s.tasks.set(TASK, xml.replace(/\s*<AllowHardTerminate>true<\/AllowHardTerminate>/, '').replace(/\s*<Hidden>false<\/Hidden>/, ''));
  assert.notEqual(s.tasks.get(TASK), xml);
  assert.deepEqual(await autostartOn({ ...windows(s), start: false }), { ok: true, lines: [`${kept}. 다음 로그인 때 뜹니다.`] });
  for (const [what, other] of others) {
    assert.notEqual(other, xml, what);
    s = elevated(); s.tasks.set(TASK, other);
    await assert.rejects(autostartOn(windows(s)), /를 등록하지 못했습니다 \(schtasks 종료 코드 1: ERROR: Access is denied\.\)/, what);
    assert.equal(s.calls.some((c) => c.args[0] === '/Run'), false, what);
  }
});

test('off: deletes the task; absent, it succeeds and deletes nothing', async () => {
  const s = scheduler();
  assert.deepEqual(await autostartOff(windows(s)), { ok: true, lines: [`작업 스케줄러에 "${TASK_LABEL}" 가 없습니다. 지울 것이 없습니다.`] });
  assert.equal(s.calls.some((c) => c.args[0] === '/Delete'), false);
  await autostartOn({ ...windows(s), start: false });
  assert.deepEqual(await autostartOff(windows(s)), { ok: true, lines: [`작업 스케줄러에서 "${TASK_LABEL}" 를 지웠습니다. 다음 로그인부터 TeamAI 가 저절로 뜨지 않습니다.`] });
  assert.deepEqual(s.calls.at(-1)!.args, ['/Delete', '/TN', TASK, '/F']);
  assert.equal(s.tasks.size, 0);
  const refused = scheduler({ remove: { code: 1, out: '', err: 'ERROR: Access is denied.' } });
  await autostartOn({ ...windows(refused), start: false });
  await assert.rejects(autostartOff(windows(refused)), /지우지 못했습니다 \(schtasks 종료 코드 1: ERROR: Access is denied\.\)/);
  // A scheduler that cannot be asked is not "nothing to delete".
  const down = scheduler({ down: true });
  await assert.rejects(autostartOff(windows(down)), /작업 스케줄러에 "TeamAI Supervise" 가 있는지 묻지 못했습니다 \(schtasks 종료 코드 1: ERROR: The Task Scheduler service is not available\.\)/);
  assert.equal(down.calls.some((c) => c.args[0] === '/Delete'), false);
});

test('status and doctor\'s question: whether the task exists, asked with schtasks /Query', async () => {
  const s = scheduler();
  assert.deepEqual(await autostartStatus(windows(s)), { ok: true, lines: [`작업 스케줄러에 "${TASK}" 가 없습니다. 로그인할 때 TeamAI 가 저절로 뜨지 않습니다. 고칠 명령: teamai autostart on`, 'teamai supervise 는 지금 돌고 있지 않습니다.'] });
  assert.equal(await autostartPresent(windows(s)), false);
  await autostartOn({ ...windows(s), start: false });
  assert.deepEqual(await autostartStatus(windows(s, { supervisorPid: async () => 4242 })), { ok: true, lines: [`작업 스케줄러에 "${TASK}" 가 있습니다. 로그인할 때 teamai supervise 를 띄웁니다.`, 'teamai supervise 가 돌고 있습니다 (pid 4242).'] });
  assert.equal(await autostartPresent(windows(s)), true);
  assert.deepEqual(s.calls.filter((c) => c.args[0] === '/Query').at(-1)!.args, ['/Query', '/TN', TASK, '/XML']);
  // Switched off in Task Scheduler (the task, or its sign-in trigger): it is there but starts nothing, and doctor says so.
  // schtasks may print the XML as UTF-16, which reads back with a NUL after every ASCII character.
  for (const off of [s.tasks.get(TASK)!.replace('<Enabled>true</Enabled>\r\n    <Hidden>', '<Enabled>false</Enabled>\r\n    <Hidden>'), s.tasks.get(TASK)!.replace('<Enabled>true</Enabled>\r\n      <UserId>', '<Enabled>false</Enabled>\r\n      <UserId>')]) {
    assert.notEqual(off, s.tasks.get(TASK));
    for (const printed of [off, [...off].map((c) => `${c}\0`).join('')]) {
      const shown = scheduler(); shown.tasks.set(TASK, printed);
      assert.equal(await autostartPresent(windows(shown)), false);
      assert.equal((await autostartStatus(windows(shown))).lines[0], `작업 스케줄러에 "${TASK}" 가 있지만 꺼져 있습니다. 로그인할 때 TeamAI 가 저절로 뜨지 않습니다. 고칠 명령: teamai autostart on`);
    }
  }
  // Off Windows, with no schtasks to ask, or with a scheduler that cannot be asked, doctor has nothing to say.
  assert.equal(await autostartPresent({ ...windows(s), platform: 'linux' }), null);
  assert.equal(await autostartPresent({ ...windows(s), run: () => Promise.reject(new Error('spawn ENOENT')) }), null);
  const down = scheduler({ down: true });
  assert.equal(await autostartPresent(windows(down)), null);
  await assert.rejects(autostartStatus(windows(down)), /있는지 묻지 못했습니다/);
});

test('setup\'s hook: Windows and macOS, --no-autostart skips it, and a failure is one line with the command to run', async () => {
  assert.equal(setupAutostart('linux', false), undefined);
  assert.equal(setupAutostart('win32', true), undefined);
  const s = scheduler();
  const hook = setupAutostart('win32', false, windows(s, { supervisorPid: async () => 4242, commandLine: () => 'node cli.js supervise --keep-relay' }))!;
  assert.equal(await hook(), `로그인할 때 TeamAI 가 저절로 뜨도록 작업 스케줄러에 "${TASK_LABEL}" 를 등록했습니다. teamai supervise(pid 4242)가 이미 돌고 있습니다.`);
  // setup was stopped (Ctrl-C): nothing is registered or started.
  const stopped = scheduler(); const controller = new AbortController(); controller.abort();
  assert.equal(await setupAutostart('win32', false, windows(stopped))!(controller.signal), '로그인할 때 TeamAI 가 저절로 뜨게 하지 못했습니다 (멈추라고 해서 등록하지 않았습니다). 고칠 명령: teamai autostart on');
  assert.equal(stopped.calls.some((c) => c.args[0] === '/Create' || c.args[0] === '/Run'), false);
  // Stopped at any await before the registration (here while whoami answers): /Create is not called.
  const early = scheduler(); const earlyStop = new AbortController();
  const asking: Runner = async (file, args) => { if (file.endsWith('whoami.exe')) earlyStop.abort(); return early.run(file, args); };
  assert.match(await setupAutostart('win32', false, windows(early, { run: asking }))!(earlyStop.signal), /멈추라고 해서 등록하지 않았습니다/);
  assert.equal(early.calls.some((c) => c.args[0] === '/Create'), false);
  // Stopped while it looked at what runs, after registering: the task is not started.
  const late = scheduler(); const lateStop = new AbortController();
  const line = await setupAutostart('win32', false, windows(late, { relayPid: async () => { lateStop.abort(); return null; } }))!(lateStop.signal);
  assert.equal(line, `로그인할 때 TeamAI 가 저절로 뜨도록 작업 스케줄러에 "${TASK_LABEL}" 를 등록했습니다. 멈추라고 해서 지금 띄우지는 않았습니다. 다음 로그인 때 뜹니다.`);
  assert.equal(late.calls.some((c) => c.args[0] === '/Run'), false);
  // A start that failed is still one line for setup, which goes on.
  assert.match(await setupAutostart('win32', false, windows(scheduler({ run: 1 })))!(), /지금 띄우지는 못했습니다 \(schtasks \/Run 종료 코드 1\)/);
  const failing = setupAutostart('win32', false, windows(scheduler({ create: { code: 1, out: '', err: 'ERROR: Access is denied.' } })))!;
  assert.equal(await failing(), '로그인할 때 TeamAI 가 저절로 뜨게 하지 못했습니다 (작업 스케줄러에 "TeamAI Supervise" 를 등록하지 못했습니다 (schtasks 종료 코드 1: ERROR: Access is denied.)). 고칠 명령: teamai autostart on');
});

// A launchd of one user, as launchctl answers for com.teamai.proxy: print asks, bootstrap loads (and starts) it.
// Nothing else may be asked: on never unloads, off never boots out.
const MAC_ROOT = '/Users/홍 길동/team ai & co';
const MAC_NODE = '/opt/homebrew/Cellar/node/24.1.0/bin/node';
// `unanswered`: print fails to run, as a launchctl that cannot be asked (loaded or not is then unknown).
// `state.disabled`: switched off with launchctl disable, as print-disabled lists it.
// `printCode`: print runs but answers with this error code (112: a domain it cannot reach), also unknown.
// `disabledCode`: print-disabled answers with this error code, so whether the item is switched off is unknown.
function launchd(fail: { bootstrap?: RunResult; unanswered?: boolean; printCode?: number; disabledCode?: number } = {}) {
  const calls: string[][] = []; const state = { loaded: false, disabled: false };
  const run: Runner = async (file, args) => {
    calls.push([file, ...args]);
    assert.equal(file, '/bin/launchctl');
    if (args[0] === 'print') {
      assert.deepEqual(args, ['print', 'gui/501/com.teamai.proxy']);
      if (fail.unanswered) throw new Error('spawn /bin/launchctl EAGAIN');
      if (fail.printCode !== undefined) return { code: fail.printCode, out: '', err: 'Bad request.\n' };
      return { code: state.loaded ? 0 : 113, out: '', err: '' };
    }
    if (args[0] === 'print-disabled') {
      assert.deepEqual(args, ['print-disabled', 'gui/501']);
      if (fail.disabledCode !== undefined) return { code: fail.disabledCode, out: '', err: 'Could not print disabled services.\n' };
      return { code: 0, out: `\tdisabled services = {\n\t\t"com.docker.helper" => enabled\n\t\t"com.teamai.proxy" => ${state.disabled ? 'disabled' : 'enabled'}\n\t}\n`, err: '' };
    }
    if (args[0] === 'bootstrap') { if (fail.bootstrap) return fail.bootstrap; state.loaded = true; return { code: 0, out: '', err: '' }; }
    throw new Error(`unexpected launchctl ${args.join(' ')}`);
  };
  return { run, calls, state };
}
async function macHome() {
  const home = await mkdtemp(join(tmpdir(), 'teamai-autostart-home-'));
  return { home, plist: join(home, 'Library', 'LaunchAgents', 'com.teamai.proxy.plist'), logs: posix.join(home, '.config', 'teamai') };
}
const mac = (home: string, l: ReturnType<typeof launchd>, extra: Partial<AutostartOptions> = {}): AutostartOptions => ({
  platform: 'darwin', env: {}, run: l.run, home, uid: 501, root: MAC_ROOT, execPath: MAC_NODE,
  supervisorPid: async () => null, relayPid: async () => null, standbyPid: async () => null, commandLine: () => null, sleep: async () => undefined, ...extra,
});
const expectedPlist = (logs: string, home?: string): string => [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
  '<plist version="1.0">',
  '<dict>',
  '  <key>Label</key>',
  '  <string>com.teamai.proxy</string>',
  '  <key>ProgramArguments</key>',
  '  <array>',
  `    <string>${MAC_NODE}</string>`,
  '    <string>/Users/홍 길동/team ai &amp; co/dist/src/cli.js</string>',
  '    <string>supervise</string>',
  '    <string>--keep-relay</string>',
  ...(home ? ['    <string>--teamai-home</string>', `    <string>${home}</string>`] : []),
  '  </array>',
  '  <key>RunAtLoad</key>',
  '  <true/>',
  '  <key>KeepAlive</key>',
  '  <true/>',
  '  <key>StandardOutPath</key>',
  `  <string>${logs}/supervisor.log</string>`,
  '  <key>StandardErrorPath</key>',
  `  <string>${logs}/supervisor.err.log</string>`,
  '</dict>',
  '</plist>',
  '',
].join('\n');
const REGISTERED_MAC = '로그인할 때 TeamAI 가 저절로 뜨도록 launchd 로그인 항목 com.teamai.proxy 를 등록했습니다';

test('macOS on: writes the login item for this install, supervise --keep-relay by absolute paths, and loads it, which starts it', async () => {
  const { home, plist, logs } = await macHome(); const l = launchd(); let looks = 0;
  // The supervise the login item starts names itself once launchd has started it.
  const result = await autostartOn(mac(home, l, { supervisorPid: async () => (++looks >= 2 ? 777 : null) }));
  assert.deepEqual(result, { ok: true, lines: [`${REGISTERED_MAC}. 지금 띄웠습니다 (teamai supervise pid 777).`] });
  assert.equal(await readFile(plist, 'utf8'), expectedPlist(logs));
  assert.equal((await stat(plist)).mode & 0o022, 0, 'launchd refuses a plist the group or others can write');
  assert.ok(existsSync(logs), 'the folder the logs go to exists before launchd opens them');
  assert.deepEqual(l.calls.filter((c) => c[1] === 'bootstrap'), [['/bin/launchctl', 'bootstrap', 'gui/501', plist]]);
  // Loaded now: a second on (setup run again) changes nothing and starts nothing.
  l.calls.length = 0;
  assert.deepEqual(await autostartOn(mac(home, l)), { ok: true, lines: ['launchd 로그인 항목 com.teamai.proxy 가 이미 불러와져 있습니다. 바꿀 것이 없습니다 (지금 도는 것을 끊지 않으려고 그대로 둡니다).'] });
  assert.deepEqual(l.calls, [['/bin/launchctl', 'print', 'gui/501/com.teamai.proxy'], ['/bin/launchctl', 'print-disabled', 'gui/501']]);
  // Switched off since, while it runs: left running and as it is, and the line says it will not start at the next sign-in.
  l.state.disabled = true; l.calls.length = 0;
  assert.deepEqual(await autostartOn(mac(home, l)), { ok: false, lines: ['launchd 로그인 항목 com.teamai.proxy 는 불러와져 지금 돌지만 launchctl disable 로 꺼 두어 다음 로그인 때는 뜨지 않습니다. 다시 쓰려면 launchctl enable gui/501/com.teamai.proxy 를 실행합니다. 지금 도는 것은 그대로 둡니다.'] });
  assert.equal(await readFile(plist, 'utf8'), expectedPlist(logs));
  assert.ok(l.calls.every((c) => c[1] === 'print' || c[1] === 'print-disabled'), JSON.stringify(l.calls));
});

test('macOS on: --no-start writes it for the next sign-in only; a data folder chosen in this window goes with it', async () => {
  const { home, plist } = await macHome(); const l = launchd();
  const data = posix.join(home, 'teamai data');
  assert.deepEqual(await autostartOn({ ...mac(home, l, { env: { TEAMAI_HOME: data } }), start: false }), { ok: true, lines: [`${REGISTERED_MAC}. 다음 로그인 때 뜹니다.`] });
  assert.equal(await readFile(plist, 'utf8'), expectedPlist(data, data), 'TEAMAI_HOME is named and the logs go there');
  assert.equal(l.calls.some((c) => c[1] === 'bootstrap'), false);
  const xdg = await macHome(); const x = launchd();
  await autostartOn({ ...mac(xdg.home, x, { env: { XDG_CONFIG_HOME: posix.join(xdg.home, 'xdg') } }), start: false });
  assert.equal(await readFile(xdg.plist, 'utf8'), expectedPlist(posix.join(xdg.home, 'xdg', 'teamai'), posix.join(xdg.home, 'xdg', 'teamai')));
  // A relative data folder moves with the folder each command runs in: refused, nothing written.
  for (const env of [{ TEAMAI_HOME: './state' }, { XDG_CONFIG_HOME: 'config' }, { TEAMAI_HOME: 'state', XDG_CONFIG_HOME: '/abs/xdg' }]) {
    const rel = await macHome();
    await assert.rejects(autostartOn({ ...mac(rel.home, launchd(), { env }), start: false }), /가 상대 경로\(.+\)라 로그인 항목에 넣지 않았습니다/, JSON.stringify(env));
    assert.equal(existsSync(rel.plist), false);
  }
});

test('macOS on: a loaded login item is never replaced; an unloaded one that differs is kept beside the logs, then replaced', async () => {
  // Loaded (a login item set up by hand from the README, running plain supervise): left exactly as it is.
  const loaded = await macHome(); const l = launchd(); l.state.loaded = true;
  await mkdir(dirname(loaded.plist), { recursive: true }); await writeFile(loaded.plist, '<plist>by hand</plist>');
  assert.equal((await autostartOn(mac(loaded.home, l))).ok, true);
  assert.equal(await readFile(loaded.plist, 'utf8'), '<plist>by hand</plist>');
  assert.equal(l.calls.some((c) => c[1] === 'bootstrap'), false);
  // Not loaded and different: the old text is kept in the data folder, the new one written and loaded.
  const old = await macHome(); const o = launchd();
  await mkdir(dirname(old.plist), { recursive: true }); await writeFile(old.plist, '<plist>old path</plist>');
  const result = await autostartOn({ ...mac(old.home, o), start: false });
  assert.equal(result.ok, true);
  assert.equal(result.lines[0], `${REGISTERED_MAC}. 다음 로그인 때 뜹니다.`);
  const aside = /있던 plist 는 내용이 달라 (.+) 에 옮겨 두고 새로 썼습니다\./.exec(result.lines[1] ?? '')?.[1];
  assert.ok(aside && aside.startsWith(join(old.logs, 'com.teamai.proxy.plist.replaced-')), result.lines.join('\n'));
  assert.equal(await readFile(aside, 'utf8'), '<plist>old path</plist>');
  assert.equal(await readFile(old.plist, 'utf8'), expectedPlist(old.logs));
  // The same text again: nothing is moved aside.
  assert.deepEqual(await autostartOn({ ...mac(old.home, o), start: false }), { ok: true, lines: [`${REGISTERED_MAC}. 다음 로그인 때 뜹니다.`] });
});

test('macOS on: starting cuts nothing; a failed load or a stop is one line, a refused path writes nothing', async () => {
  // A supervise started by hand in a terminal runs: the login item's copy stands by behind it.
  const behind = await macHome(); const b = launchd();
  const waiting = await autostartOn(mac(behind.home, b, { supervisorPid: async () => 4242, commandLine: () => 'node cli.js supervise', standbyPid: async () => 999 }));
  assert.deepEqual(waiting, { ok: true, lines: [`${REGISTERED_MAC}. 다른 teamai supervise(pid 4242)가 돌고 있어, 로그인 항목의 supervise(pid 999)가 기다리다가 그것이 끝나면 이어서 맡습니다.`] });
  // A relay started by tai runs, with no supervisor: it is named and left alone.
  const relay = await macHome(); let looks = 0;
  const kept = await autostartOn(mac(relay.home, launchd(), { relayPid: async () => 5150, supervisorPid: async () => (++looks >= 2 ? 778 : null) }));
  assert.equal(kept.lines[0], `${REGISTERED_MAC}. 지금 띄웠습니다 (teamai supervise pid 778). 이미 도는 중계(pid 5150)는 끊지 않고 그대로 둡니다. 그것이 멈추면 supervise 가 이어서 맡습니다.`);
  // launchctl refuses the load: on fails, the plist stays for the next sign-in.
  const refused = await macHome(); const r = launchd({ bootstrap: { code: 5, out: '', err: 'Bootstrap failed: 5: Input/output error\n' } });
  assert.deepEqual(await autostartOn(mac(refused.home, r)), { ok: false, lines: [`${REGISTERED_MAC}. 지금 띄우지는 못했습니다 (launchctl bootstrap 종료 코드 5: Bootstrap failed: 5: Input/output error). 다음 로그인 때 뜹니다.`] });
  assert.ok(existsSync(refused.plist));
  // setup stopped (Ctrl-C) before anything was written: nothing is written or loaded.
  const stopped = await macHome(); const s = launchd(); const controller = new AbortController(); controller.abort();
  assert.equal(await setupAutostart('darwin', false, mac(stopped.home, s))!(controller.signal), '로그인할 때 TeamAI 가 저절로 뜨게 하지 못했습니다 (멈추라고 해서 등록하지 않았습니다). 고칠 명령: teamai autostart on');
  assert.equal(existsSync(stopped.plist), false);
  assert.equal(s.calls.some((c) => c[1] === 'bootstrap'), false);
  // Stopped after writing, while it looked at what runs: written, not loaded.
  const late = await macHome(); const t = launchd(); const lateStop = new AbortController();
  assert.equal(await setupAutostart('darwin', false, mac(late.home, t, { relayPid: async () => { lateStop.abort(); return null; } }))!(lateStop.signal), `${REGISTERED_MAC}. 멈추라고 해서 지금 띄우지는 않았습니다. 다음 로그인 때 뜹니다.`);
  assert.ok(existsSync(late.plist));
  assert.equal(t.calls.some((c) => c[1] === 'bootstrap'), false);
  // A path a plist cannot hold, or no install to point at: refused before anything is written.
  const bad = await macHome();
  await assert.rejects(autostartOn(mac(bad.home, launchd(), { root: '/Users/a\nb' })), /제어 문자가 있어 로그인 항목에 넣지 않았습니다/);
  await assert.rejects(autostartOn(mac(bad.home, launchd(), { root: null })), /scripts\/install\.sh 로 설치한 teamai 로 실행합니다/);
  assert.equal(existsSync(bad.plist), false);
  assert.equal(setupAutostart('darwin', true), undefined, '--no-autostart');
});

test('macOS off, status and doctor\'s question: the plist is what starts at sign-in; what runs now is left running', async () => {
  const { home, plist } = await macHome(); const l = launchd();
  const statusLine = async (): Promise<string> => (await autostartStatus(mac(home, l))).lines[0]!;
  assert.equal(await statusLine(), `launchd 로그인 항목 com.teamai.proxy: plist 없음 (${plist}), 불러오지 않음. 로그인할 때 TeamAI 가 저절로 뜨지 않습니다. 고칠 명령: teamai autostart on`);
  assert.equal(await autostartPresent(mac(home, l)), false);
  assert.equal(await autostartTaskState(mac(home, l)), 'absent');
  assert.deepEqual(await autostartOff(mac(home, l)), { ok: true, lines: ['launchd 로그인 항목 com.teamai.proxy 가 없습니다. 지울 것이 없습니다.'] });
  await autostartOn(mac(home, l, { supervisorPid: async () => 777 }));
  assert.equal(await statusLine(), `launchd 로그인 항목 com.teamai.proxy: plist 있음 (${plist}), 불러옴.`);
  assert.equal(await autostartPresent(mac(home, l)), true);
  assert.equal(await autostartTaskState(mac(home, l)), 'on');
  l.calls.length = 0;
  assert.deepEqual(await autostartOff(mac(home, l)), { ok: true, lines: [
    `launchd 로그인 항목 com.teamai.proxy 를 지웠습니다 (${plist}). 다음 로그인부터 TeamAI 가 저절로 뜨지 않습니다.`,
    '지금 도는 것은 로그아웃할 때까지 그대로 둡니다. 지금 멈추려면 launchctl bootout gui/$(id -u)/com.teamai.proxy 를 실행합니다. 그 중계로 열린 세션은 끊깁니다.',
  ] });
  assert.equal(existsSync(plist), false);
  assert.ok(l.calls.every((c) => c[1] === 'print'), 'off never boots out what runs');
  assert.equal(await autostartPresent(mac(home, l)), false);
});

test('macOS: an item switched off with launchctl disable is reported, never switched back on; on writes nothing for it', async () => {
  const { home, plist, logs } = await macHome(); const l = launchd();
  await autostartOn({ ...mac(home, l), start: false });
  l.state.disabled = true; l.calls.length = 0;
  // Doctor: the plist is there but loads nothing at sign-in.
  assert.equal(await autostartPresent(mac(home, l)), false);
  assert.equal(await autostartTaskState(mac(home, l)), 'off');
  assert.equal((await autostartStatus(mac(home, l))).lines[0], `launchd 로그인 항목 com.teamai.proxy: plist 있음 (${plist}), 불러오지 않음. launchctl disable 로 꺼 둔 항목이라 로그인할 때 뜨지 않습니다. 다시 쓰려면 launchctl enable gui/$(id -u)/com.teamai.proxy 를 실행합니다.`);
  // on (and setup through it): named, nothing written or loaded, nothing switched on.
  await writeFile(plist, '<plist>kept</plist>');
  assert.deepEqual(await autostartOn(mac(home, l)), { ok: false, lines: ['launchd 에서 꺼 둔(launchctl disable) 로그인 항목 com.teamai.proxy 라 등록하지 않았습니다. 다시 쓰려면 launchctl enable gui/501/com.teamai.proxy 를 실행한 뒤 teamai autostart on 을 다시 실행합니다.'] });
  assert.equal(await readFile(plist, 'utf8'), '<plist>kept</plist>');
  assert.ok(l.calls.every((c) => c[1] === 'print' || c[1] === 'print-disabled'), JSON.stringify(l.calls));
  // Switched on again by the person: on (here with the plist it wrote) goes ahead, and doctor's answer is on.
  l.state.disabled = false; await writeFile(plist, expectedPlist(logs));
  assert.equal(await autostartTaskState(mac(home, l)), 'on');
  assert.equal(await autostartPresent(mac(home, l)), true);
});

test('macOS: whether the item is switched off cannot be asked: a plist that is there is left; doctor counts a broken or unreadable plist as missing', async () => {
  const there = await macHome(); const t = launchd({ disabledCode: 5 });
  await mkdir(dirname(there.plist), { recursive: true }); await writeFile(there.plist, '<plist>maybe switched off</plist>');
  const kept = await autostartOn(mac(there.home, t));
  assert.equal(kept.ok, false);
  assert.match(kept.lines[0]!, /꺼 두었는지 묻지 못해, 있던 plist\(.+\)를 바꾸지 않았습니다/);
  assert.equal(await readFile(there.plist, 'utf8'), '<plist>maybe switched off</plist>');
  assert.equal(t.calls.some((c) => c[1] === 'bootstrap'), false);
  // With no plist there is nothing to keep: it is written and loaded.
  const none = await macHome(); const n = launchd({ disabledCode: 5 }); let looks = 0;
  assert.equal((await autostartOn(mac(none.home, n, { supervisorPid: async () => (++looks >= 2 ? 777 : null) }))).ok, true);
  assert.equal(await readFile(none.plist, 'utf8'), expectedPlist(none.logs));
  // Doctor: a plist cut short, one not naming the label, or one that cannot be read starts nothing at sign-in.
  const broken = await macHome(); const b = launchd();
  await mkdir(dirname(broken.plist), { recursive: true });
  for (const text of [expectedPlist(broken.logs).slice(0, 200), '<plist version="1.0"><dict></dict></plist>\n']) {
    await writeFile(broken.plist, text);
    assert.equal(await autostartTaskState(mac(broken.home, b)), 'absent', text.slice(0, 40));
    assert.equal(await autostartPresent(mac(broken.home, b)), false);
  }
  await writeFile(broken.plist, expectedPlist(broken.logs)); await chmod(broken.plist, 0o000);
  const unreadable = await autostartTaskState(mac(broken.home, b));
  await chmod(broken.plist, 0o644);
  assert.equal(unreadable, 'absent');
  assert.equal(await autostartTaskState(mac(broken.home, b)), 'on');
  // --fix's on replaces the broken one, keeping it aside first.
  await writeFile(broken.plist, '<plist version="1.0"><dict>');
  const fixed = await autostartOn({ ...mac(broken.home, b), start: false });
  assert.equal(fixed.ok, true);
  assert.match(fixed.lines[1] ?? '', /있던 plist 는 내용이 달라 .+ 에 옮겨 두고 새로 썼습니다/);
  assert.equal(await readFile(broken.plist, 'utf8'), expectedPlist(broken.logs));
});

test('macOS off: a plist that is a link goes as a link, also one to a file that is gone; what it points to stays', async () => {
  const dangling = await macHome(); const d = launchd();
  await mkdir(dirname(dangling.plist), { recursive: true }); await symlink(join(dangling.home, 'gone.plist'), dangling.plist);
  assert.equal((await autostartStatus(mac(dangling.home, d))).lines[0], `launchd 로그인 항목 com.teamai.proxy: plist 없음(링크가 가리키는 파일이 없음) (${dangling.plist}), 불러오지 않음. 로그인할 때 TeamAI 가 저절로 뜨지 않습니다. 고칠 명령: teamai autostart on`);
  assert.deepEqual((await autostartOff(mac(dangling.home, d))).lines, [`launchd 로그인 항목 com.teamai.proxy 를 지웠습니다 (${dangling.plist}). 다음 로그인부터 TeamAI 가 저절로 뜨지 않습니다.`]);
  await assert.rejects(lstat(dangling.plist), /ENOENT/);
  const linked = await macHome(); const k = launchd(); const target = join(linked.home, 'dotfiles', 'teamai.plist');
  await mkdir(dirname(target), { recursive: true }); await mkdir(dirname(linked.plist), { recursive: true });
  await writeFile(target, '<plist>mine</plist>'); await symlink(target, linked.plist);
  assert.equal((await autostartOff(mac(linked.home, k))).ok, true);
  await assert.rejects(lstat(linked.plist), /ENOENT/);
  assert.equal(await readFile(target, 'utf8'), '<plist>mine</plist>');
});

test('Linux: status says nothing is made; on and off make and delete nothing', async () => {
  const linux: AutostartOptions = { platform: 'linux', run: () => Promise.reject(new Error('nothing runs on Linux')), supervisorPid: async () => null };
  assert.equal((await autostartStatus(linux)).lines[0], '이 OS 에서는 teamai 가 로그인 항목을 만들지 않습니다. 로그인할 때 teamai supervise 를 띄우려면 데스크톱 환경의 자동 시작에 직접 넣습니다.');
  assert.equal((await autostartOn(linux)).ok, false);
  assert.deepEqual(await autostartOff(linux), { ok: true, lines: ['teamai 가 만든 로그인 항목이 없습니다. 지울 것이 없습니다.'] });
  assert.equal(await autostartPresent(linux), null);
  assert.equal(await autostartTaskState(linux), null);
  assert.equal(setupAutostart('linux', false), undefined);
});

test('macOS: the login item runs a package manager\'s node link that is this binary, never a link made for one shell', async () => {
  // Homebrew's layout: a versioned binary under Cellar, and the bin/node link on PATH that follows upgrades.
  // `shell` stands for fnm's per-shell multishell folder or node_modules/.bin: it resolves to the same binary and goes away.
  const { home, plist, logs } = await macHome();
  const cellar = join(home, 'Cellar', 'node', '24.1.0', 'bin'); const bin = join(home, 'bin'); const other = join(home, 'other'); const shell = join(home, 'fnm_multishells', '123_456', 'bin');
  for (const dir of [cellar, bin, other, shell]) await mkdir(dir, { recursive: true });
  const binary = join(cellar, 'node'); await writeFile(binary, ''); await symlink(binary, join(bin, 'node')); await symlink(binary, join(shell, 'node')); await writeFile(join(other, 'node'), '');
  const fixed = (dir: string): boolean => dir === bin;
  assert.equal(stableNode(binary, { PATH: `relative/dir:${shell}:${other}:${bin}` }, fixed), join(bin, 'node'), 'the first fixed folder whose node is this binary; a shell\'s link and another node are not it');
  assert.equal(stableNode(binary, { PATH: shell }, fixed), binary, 'only a shell\'s link: the binary itself');
  assert.equal(stableNode(binary, { PATH: other }, fixed), binary, 'no PATH entry is this binary: the binary itself');
  assert.equal(stableNode(binary, {}, fixed), binary);
  assert.equal(stableNode(join(home, 'gone', 'node'), { PATH: bin }, fixed), join(home, 'gone', 'node'), 'unreadable: as given');
  // The folders that count by default: package managers' fixed bin folders and Homebrew's opt links, nothing under a home.
  for (const dir of ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin', '/opt/homebrew/opt/node@22/bin', '/usr/local/opt/node/bin']) assert.equal(stableNodeDir(dir), true, dir);
  for (const dir of ['/Users/a/.local/state/fnm_multishells/123_456/bin', '/Users/a/project/node_modules/.bin', '/Users/a/.nvm/versions/node/v22.1.0/bin', '/opt/homebrew/Cellar/node/24.1.0/bin', '/usr/bin', bin]) assert.equal(stableNodeDir(dir), false, dir);
  // Through on, with the default folders: a link under a home is not taken, so the plist names the binary itself.
  await autostartOn({ ...mac(home, launchd(), { execPath: binary, env: { PATH: `${shell}:${bin}` } }), start: false });
  assert.equal(await readFile(plist, 'utf8'), expectedPlist(logs).replace(`<string>${MAC_NODE}</string>`, `<string>${binary}</string>`));
});

test('macOS on: a loaded item whose plist is gone gets the plist back for the next sign-in, and what runs is left running', async () => {
  // After off: the plist is deleted and the item keeps running until sign-out.
  const { home, plist, logs } = await macHome(); const l = launchd(); l.state.loaded = true;
  const result = await autostartOn(mac(home, l));
  assert.deepEqual(result, { ok: true, lines: ['launchd 로그인 항목 com.teamai.proxy 는 불러와져 있지만 plist 가 없어, 다음 로그인 때도 뜨도록 plist 를 다시 썼습니다. 지금 도는 것은 그대로 둡니다.'] });
  assert.equal(await readFile(plist, 'utf8'), expectedPlist(logs));
  assert.equal(l.calls.some((c) => c[1] === 'bootstrap'), false, 'nothing is loaded again');
});

test('macOS on: launchd that cannot be asked leaves a plist that is there; with none, it writes and loads one', async () => {
  const there = await macHome(); const l = launchd({ unanswered: true });
  await mkdir(dirname(there.plist), { recursive: true }); await writeFile(there.plist, '<plist>maybe loaded</plist>');
  const kept = await autostartOn(mac(there.home, l));
  assert.equal(kept.ok, false);
  assert.match(kept.lines[0]!, /불러왔는지 묻지 못해, 있던 plist\(.+\)를 바꾸지 않았습니다/);
  assert.equal(await readFile(there.plist, 'utf8'), '<plist>maybe loaded</plist>');
  assert.equal(l.calls.some((c) => c[1] === 'bootstrap'), false);
  // print runs but answers with an error (not 113, "Could not find service"): just as unknown, the plist stays.
  for (const code of [112, 5]) {
    const err = await macHome(); const e = launchd({ printCode: code });
    await mkdir(dirname(err.plist), { recursive: true }); await writeFile(err.plist, '<plist>maybe loaded</plist>');
    assert.equal((await autostartOn(mac(err.home, e))).ok, false, `print exit ${code}`);
    assert.equal(await readFile(err.plist, 'utf8'), '<plist>maybe loaded</plist>');
    assert.equal(e.calls.some((c) => c[1] === 'bootstrap'), false);
  }
  const none = await macHome(); const n = launchd({ unanswered: true }); let looks = 0;
  assert.equal((await autostartOn(mac(none.home, n, { supervisorPid: async () => (++looks >= 2 ? 777 : null) }))).ok, true);
  assert.equal(await readFile(none.plist, 'utf8'), expectedPlist(none.logs));
  assert.equal(n.calls.filter((c) => c[1] === 'bootstrap').length, 1);
});

test('macOS on: a stop that comes while the plist is written leaves no plist and no temporary file; root, a link and an unreadable plist are refused', async () => {
  // The stop is seen at the second look, the one right before the rename.
  const mid = await macHome(); const m = launchd(); let reads = 0;
  const stopping = { get aborted() { return ++reads >= 2; } } as unknown as AbortSignal;
  assert.equal(await setupAutostart('darwin', false, mac(mid.home, m))!(stopping), '로그인할 때 TeamAI 가 저절로 뜨게 하지 못했습니다 (멈추라고 해서 등록하지 않았습니다). 고칠 명령: teamai autostart on');
  assert.equal(reads, 2);
  assert.equal(existsSync(mid.plist), false);
  assert.deepEqual(await readdir(dirname(mid.plist)), [], 'the temporary file is gone too');
  assert.equal(m.calls.some((c) => c[1] === 'bootstrap'), false);
  // Root: refused before launchctl is asked or anything is written.
  const root = await macHome(); const r = launchd();
  await assert.rejects(autostartOn(mac(root.home, r, { uid: 0 })), /root\(sudo\)로 실행해 로그인 항목을 만들지 않았습니다/);
  assert.deepEqual(r.calls, []);
  assert.equal(existsSync(root.plist), false);
  // A plist that is a link (a dotfiles manager's): another text is not written through it or over it; the same text is used as it is.
  const link = await macHome(); const k = launchd();
  const kept = join(link.home, 'dotfiles', 'teamai.plist');
  await mkdir(dirname(kept), { recursive: true }); await mkdir(dirname(link.plist), { recursive: true });
  await writeFile(kept, '<plist>mine</plist>'); await symlink(kept, link.plist);
  const refused = await autostartOn(mac(link.home, k));
  assert.equal(refused.ok, false);
  assert.match(refused.lines[0]!, /다른 파일을 가리키는 링크라 바꾸지 않았습니다/);
  assert.equal(await readFile(kept, 'utf8'), '<plist>mine</plist>');
  assert.equal((await lstat(link.plist)).isSymbolicLink(), true);
  await writeFile(kept, expectedPlist(link.logs)); let looks = 0;
  assert.equal((await autostartOn(mac(link.home, k, { supervisorPid: async () => (++looks >= 2 ? 777 : null) }))).ok, true);
  assert.equal((await lstat(link.plist)).isSymbolicLink(), true, 'the link stays a link');
  // A plist that cannot be read is not replaced, since it could not be kept aside first.
  const locked = await macHome(); const u = launchd();
  await mkdir(dirname(locked.plist), { recursive: true }); await writeFile(locked.plist, '<plist>locked</plist>'); await chmod(locked.plist, 0o000);
  const unread = await autostartOn(mac(locked.home, u));
  await chmod(locked.plist, 0o644);
  assert.equal(unread.ok, false);
  assert.match(unread.lines[0]!, /있던 plist\(.+\)를 읽지 못해 바꾸지 않았습니다/);
  assert.equal(await readFile(locked.plist, 'utf8'), '<plist>locked</plist>');
  assert.equal(u.calls.some((c) => c[1] === 'bootstrap'), false);
});

test('run: the existing task is started as it is, never registered again', async () => {
  const s = scheduler(); let looks = 0;
  await autostartOn({ ...windows(s), start: false }); s.calls.length = 0;
  const result = await autostartRun(windows(s, { supervisorPid: async () => (++looks >= 2 ? 4243 : null), relayPid: async () => null }));
  assert.deepEqual(result, { ok: true, lines: [`작업 스케줄러의 "${TASK_LABEL}" 를 다시 띄웁니다. 지금 띄웠습니다 (teamai supervise pid 4243).`] });
  assert.ok(s.calls.some((c) => c.args[0] === '/Run'));
  assert.ok(!s.calls.some((c) => c.args[0] === '/Create'), 'a task the user changed, or a policy against registering, is left alone');
  assert.equal((await autostartRun({ platform: 'darwin' })).ok, false);
});

test('the task runs a process only when it is its own copy: same command, same data folder, task on', async () => {
  const s = scheduler(); await autostartOn({ ...windows(s), start: false });
  const own = '"C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\홍 길동\\team ai & co\\dist\\src\\cli.js" supervise --keep-relay';
  assert.equal(await taskRunsProcess(own, windows(s)), true);
  assert.equal(await taskRunsProcess(own.replace(/"/g, ''), windows(s)), true, 'quotes aside');
  assert.equal(await taskRunsProcess('"C:\\nodejs\\node.exe" "D:\\other\\dist\\src\\cli.js" supervise --keep-relay', windows(s)), false, 'another install started by hand');
  assert.equal(await taskRunsProcess(own.replace(' --keep-relay', ''), windows(s)), false);
  assert.equal(await taskRunsProcess(own, { ...windows(s), env: { ...windows(s).env, TEAMAI_HOME: 'D:\\data' } }), false, 'this window uses another data folder than the task');
  assert.equal(await taskRunsProcess(null, windows(s)), false);
  assert.equal(await taskRunsProcess(own, windows(scheduler())), false, 'no task');
  const moved = scheduler(); await autostartOn({ ...windows(moved), start: false });
  const realRun = windows(moved).run!;
  const changedProgram: Runner = async (file, args) => {
    const result = await realRun(file, args);
    return args[0] === '/Query' && args.includes('/XML') ? { ...result, out: result.out.replace(/<Command>[^<]*<\/Command>/, '<Command>C:\\gone\\conhost.exe</Command>') } : result;
  };
  assert.equal(await taskRunsProcess(own, { ...windows(moved), run: changedProgram }), false, 'a task whose program was changed may not bring it back');
  assert.equal(await taskRunsProcess(own, { ...windows(s), platform: 'darwin' }), false);
});
