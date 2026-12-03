// `teamai autostart on|off|status` (choa, 2026-12-01). TeamAI Cloud reports go
// only while `teamai supervise` (or `teamai cloud run`) runs, and on Windows
// nothing kept it running once the terminal was closed. `on` registers a Task
// Scheduler task, "TeamAI Supervise-<SID>", that starts it when this user signs
// in: this user only, limited rights, no stored password (so it runs only while the
// user is signed in, in their session), no time limit, started on battery too,
// restarted when it fails, never a second copy. `teamai setup` runs it once the
// PC is linked. It runs `supervise --keep-relay`, which leaves a relay the user
// started alone (reporting meanwhile), so starting it at any moment cuts no session.
//
// The task runs the installed build by absolute paths, node.exe and
// <checkout>\dist\src\cli.js. That is what the npm and -UserBin shims
// (install.ps1) run in the end, without cmd.exe, which would parse the paths
// again and show a window, and without a PATH lookup at sign-in. conhost.exe
// --headless keeps the console out of sight. Nothing is downloaded at sign-in.
// A TEAMAI_HOME or XDG_CONFIG_HOME set in this window only would not reach a
// task, so the data folder they name is passed on (--teamai-home). The task
// name and the command are fixed strings around the user's SID and those paths,
// quoted for the command line, escaped for the XML, and refused when they hold
// % (the scheduler expands it) or ". Every schtasks run is a program and an
// argument list, never a shell line.
//
// macOS and Linux get nothing new: status says what exists (the LaunchAgent
// com.teamai.proxy the README describes), on and off print the README's steps.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join, win32 } from 'node:path';
import { ownsServerPid, recordedServerPid } from './runtime.js';
import { processCommandLine } from './process-identity.js';
import { recordedSupervisorPid, standingByPid } from './supervisor.js';
import { installRoot } from './update.js';

export const TASK_LABEL = 'TeamAI Supervise';
// One task per Windows user, named as OneDrive names its own: the SID keeps two users of one PC apart and is plain ASCII.
export const taskName = (sid: string): string => `${TASK_LABEL}-${sid}`;
const LABEL = 'com.teamai.proxy';
export const LAUNCHD_LABEL = LABEL;
const FIX = 'teamai autostart on';

export interface RunResult { code: number; out: string; err: string }
export type Runner = (file: string, args: string[]) => Promise<RunResult>;

// A program and its arguments: no shell, no window, cut after 60 s.
export const runProgram: Runner = (file, args) => new Promise((resolve, reject) => {
  const child = spawn(file, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let out = ''; let err = '';
  child.stdout.setEncoding('utf8').on('data', (chunk: string) => { out += chunk; });
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => { err += chunk; });
  const timer = setTimeout(() => { child.kill(); resolve({ code: 1, out, err }); }, 60_000);
  child.once('error', (error) => { clearTimeout(timer); reject(error); });
  child.once('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out, err }); });
});

export interface AutostartOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  run?: Runner;
  // The install the task starts: its checkout (default: the one this teamai was built in) and node.exe (default: this one).
  root?: string | null;
  execPath?: string;
  // What runs now (supervisor.ts, runtime.ts), for tests.
  supervisorPid?: () => Promise<number | null>;
  relayPid?: () => Promise<number | null>;
  standbyPid?: () => Promise<number | null>;
  commandLine?: (pid: number) => string | null;
  // macOS: the home the LaunchAgent is under and the user id launchctl names.
  home?: string;
  uid?: number;
  // How long `on` waits for the supervisor it started to name itself, and the pause between looks.
  waitMs?: number;
  sleep?: (ms: number) => Promise<void>;
  // `teamai setup` stopped (Ctrl-C): nothing is registered after it, nothing started.
  signal?: AbortSignal;
}
export interface AutostartResult { ok: boolean; lines: string[] }

const system32 = (env: NodeJS.ProcessEnv, name: string): string => win32.join(env.SystemRoot ?? env.SYSTEMROOT ?? 'C:\\Windows', 'System32', name);
// schtasks speaks the console's code page in the PC's language: its message is shown only when it is plain ASCII.
const detail = (result: RunResult): string => {
  const line = `${result.err}\n${result.out}`.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
  return /^[\x20-\x7e]{1,200}$/.test(line) ? `: ${line}` : '';
};

// One argument as the C runtime reads it back (conhost splits its command line
// that way and quotes what it passes on). A Windows path holds no ", and its
// trailing backslashes are doubled so the closing quote stays a quote.
export function quoteArgument(value: string): string {
  if (!value || /["%\0\r\n]/.test(value)) throw new Error(`경로에 % 나 " 가 있어 로그인 작업에 넣지 않았습니다 (${value}). 그런 글자가 없는 폴더에 설치한 뒤 다시 실행합니다`);
  return `"${value.replace(/(\\+)$/, '$1$1')}"`;
}

const xml = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export interface TaskTarget { sid: string; conhost: string; node: string; cli: string; home?: string }
// --keep-relay: a relay the user started (tai, a launcher) is never taken over, so no open session is cut (supervisor.ts).
export const taskArguments = (target: TaskTarget): string => ['--headless', quoteArgument(target.node), quoteArgument(target.cli), 'supervise', '--keep-relay', ...(target.home ? ['--teamai-home', quoteArgument(target.home)] : [])].join(' ');

// The task as Task Scheduler's XML. Settings left out take the scheduler's
// defaults, so the ones that matter are written: no 72-hour limit (PT0S), runs
// on battery, IgnoreNew keeps a second copy from starting, priority 5 is normal
// (the default 7 is below normal and would slow the relay).
export function taskXml(target: TaskTarget): string {
  return [
    '<?xml version="1.0" encoding="UTF-16"?>',
    '<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">',
    '  <RegistrationInfo>',
    '    <Description>Starts TeamAI (teamai supervise: the relay and TeamAI Cloud reports) when this user signs in. Remove it with: teamai autostart off</Description>',
    '  </RegistrationInfo>',
    '  <Triggers>',
    '    <LogonTrigger>',
    '      <Enabled>true</Enabled>',
    `      <UserId>${xml(target.sid)}</UserId>`,
    '    </LogonTrigger>',
    '  </Triggers>',
    '  <Principals>',
    '    <Principal id="Author">',
    `      <UserId>${xml(target.sid)}</UserId>`,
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
    `      <Command>${xml(target.conhost)}</Command>`,
    `      <Arguments>${xml(taskArguments(target))}</Arguments>`,
    '    </Exec>',
    '  </Actions>',
    '</Task>',
    '',
  ].join('\r\n');
}

// schtasks /XML takes a file, and only as UTF-16 with a byte order mark. It lives in a folder of its own for the one call.
async function withTaskFile<T>(text: string, fn: (file: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'teamai-autostart-'));
  try {
    const file = join(dir, 'task.xml');
    await writeFile(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, 'utf16le')]), { mode: 0o600 });
    return await fn(file);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

// The signed-in user's SID, which both the trigger and the principal name: a
// name can change and an Entra ID account's is awkward to spell, the SID is not.
async function userSid(run: Runner, env: NodeJS.ProcessEnv): Promise<string> {
  const result = await run(system32(env, 'whoami.exe'), ['/user', '/fo', 'csv', '/nh']);
  const sid = /"(S-1-\d+(?:-\d+)+)"\s*$/m.exec(result.out)?.[1];
  if (result.code !== 0 || !sid) throw new Error(`이 사용자의 SID 를 읽지 못했습니다 (whoami /user 종료 코드 ${result.code})`);
  return sid;
}

async function windowsTarget(options: AutostartOptions, env: NodeJS.ProcessEnv, run: Runner): Promise<TaskTarget> {
  const root = options.root === undefined ? await installRoot() : options.root;
  if (!root) throw new Error('이 teamai 는 설치 폴더의 빌드(dist\\src)에서 실행되지 않아 로그인 작업에 넣을 경로가 없습니다. scripts\\install.cmd 로 설치한 teamai 로 실행합니다');
  const node = options.execPath ?? process.execPath; const cli = win32.join(root, 'dist', 'src', 'cli.js');
  // The data folder as storage.ts dataDir() finds it, passed on only when this window chose it.
  const home = env.TEAMAI_HOME ? win32.resolve(env.TEAMAI_HOME) : env.XDG_CONFIG_HOME ? win32.resolve(env.XDG_CONFIG_HOME, 'teamai') : undefined;
  // Refused before anything is asked or registered.
  quoteArgument(node); quoteArgument(cli); if (home) quoteArgument(home);
  return { sid: await userSid(run, env), conhost: system32(env, 'conhost.exe'), node, cli, ...(home ? { home } : {}) };
}

// This user's task: there and on, there but switched off (the task or its
// sign-in trigger, in Task Scheduler), or not there. /Query /TN answers 1 both
// for a task that is not there and for a scheduler that cannot be asked; the
// full list, which only fails in the second case, tells them apart. Anything
// else throws. The XML is read only for its ASCII markup, whatever code page or
// UTF-16 it comes in (NULs dropped); the paths in it are never read back.
export type TaskState = 'on' | 'off' | 'absent';
async function taskState(run: Runner, env: NodeJS.ProcessEnv, name: string): Promise<TaskState> {
  const schtasks = system32(env, 'schtasks.exe');
  const queried = await run(schtasks, ['/Query', '/TN', name, '/XML']);
  if (queried.code === 0) return /<Enabled>\s*false\s*<\/Enabled>/i.test(queried.out.replace(/\0/g, '')) ? 'off' : 'on';
  const listed = await run(schtasks, ['/Query', '/FO', 'CSV', '/NH']);
  if (listed.code === 0 && !listed.out.includes(name)) return 'absent';
  throw new Error(`작업 스케줄러에 "${TASK_LABEL}" 가 있는지 묻지 못했습니다 (schtasks 종료 코드 ${listed.code}${detail(listed)})`);
}

// For doctor --fix: whether this user's task is there and on, switched off (the person's choice), or missing; null off
// Windows, or when it cannot be told.
export async function autostartTaskState(options: AutostartOptions = {}): Promise<TaskState | null> {
  if ((options.platform ?? process.platform) !== 'win32') return null;
  const env = options.env ?? process.env; const run = options.run ?? runProgram;
  try { return await taskState(run, env, taskName(await userSid(run, env))); } catch { return null; }
}

// For doctor: whether this user's task will start TeamAI at sign-in (false when it is missing or switched off); null off Windows, or when it cannot be told.
export async function autostartPresent(options: AutostartOptions = {}): Promise<boolean | null> {
  if ((options.platform ?? process.platform) !== 'win32') return null;
  const env = options.env ?? process.env; const run = options.run ?? runProgram;
  try { return await taskState(run, env, taskName(await userSid(run, env))) === 'on'; } catch { return null; }
}

// A value from the task's XML or from a command line, compared with quotes, entities, spacing and case aside.
const plain = (value: string): string => value.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/"/g, '').replace(/\s+/g, ' ').trim().toLowerCase();

// What Task Scheduler takes for a setting a definition leaves out (schtasks may print a stored task with or without them).
const SCHEDULER_DEFAULTS: Record<string, string> = {
  multipleinstancespolicy: 'ignorenew', disallowstartifonbatteries: 'true', stopifgoingonbatteries: 'true', allowhardterminate: 'true',
  startwhenavailable: 'false', runonlyifnetworkavailable: 'false', stoponidleend: 'true', restartonidle: 'false', duration: 'pt10m',
  waittimeout: 'pt1h', allowstartondemand: 'true', enabled: 'true', hidden: 'false', runonlyifidle: 'false', waketorun: 'false',
  executiontimelimit: 'pt72h', priority: '7', disallowstartonremoteappsession: 'false', useunifiedschedulingengine: 'false',
};
// Every value in one block of a task's XML (Triggers, Principals, Settings, Actions), in order, as compared:
// entities read and the ends trimmed; any case and spacing except in the action (`exact`), where both are the
// program's own (--KEEP-RELAY is not --keep-relay to the CLI, and spaces inside quotes are part of a path).
function blockValues(xml: string, block: string, exact = false): Array<[string, string]> {
  const inner = new RegExp(`<${block}(?:\\s[^>]*)?>([\\s\\S]*?)</${block}>`, 'i').exec(xml)?.[1] ?? '';
  return [...inner.matchAll(/<(\w+)(?:\s[^>]*)?>([^<]*)<\/\1>/g)].map(([, name, value]) => {
    const read = value!.replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').trim();
    return [name!.toLowerCase(), exact ? read : read.replace(/\s+/g, ' ').toLowerCase()];
  });
}
const listed = (values: Array<[string, string]>): string => values.map(([name, value]) => `${name}=${value}`).sort().join('\n');
// Every element in one block, empty and self-closing ones too, so a second trigger with nothing in it still counts.
function blockElements(xml: string, block: string): string {
  const inner = new RegExp(`<${block}(?:\\s[^>]*)?>([\\s\\S]*?)</${block}>`, 'i').exec(xml)?.[1] ?? '';
  return [...inner.matchAll(/<(\w+)(?:\s[^>]*)?\/?>/g)].map(([, name]) => name!.toLowerCase()).sort().join(',');
}

// Whether this user's task, as schtasks prints it, is the one `on` would write, as a whole: the same trigger (this
// user's sign-in, no delay, limit or repetition, no other trigger), the same principal (this user, no stored
// password, limited rights), every setting the same (one left out read as the scheduler's default: no time limit,
// runs on battery, one copy, restart on failure), and one action running this conhost.exe with these arguments
// (this node.exe, this checkout, `supervise --keep-relay`, this data folder) exactly as written, quotes, case and
// spacing kept, since `on` writes them the same way every time. A task that differs anywhere is not used: plain `supervise` would take over a relay and
// cut its sessions, a time limit would stop it.
function sameTask(text: string, target: TaskTarget): boolean {
  const written = taskXml(target);
  for (const block of ['Triggers', 'Principals', 'Actions']) {
    if (blockElements(text, block) !== blockElements(written, block)) return false;
    if (listed(blockValues(text, block, block === 'Actions')) !== listed(blockValues(written, block, block === 'Actions'))) return false;
  }
  const have = new Map(blockValues(text, 'Settings')); const want = new Map(blockValues(written, 'Settings'));
  if (blockValues(text, 'Settings').length !== have.size) return false;
  for (const name of new Set([...have.keys(), ...want.keys()])) {
    const now = have.get(name) ?? SCHEDULER_DEFAULTS[name];
    if (now === undefined || now !== (want.get(name) ?? SCHEDULER_DEFAULTS[name])) return false;
  }
  return true;
}

// For restart.ts: whether the process with this command line is this user's task's own copy, for this data folder.
// The task's arguments (after conhost's --headless) must be what the process runs, quotes and case aside, and
// the data folder the task names (--teamai-home, or none) must be the one this window uses: a supervise started
// by hand with --keep-relay, from another install or for another folder, is not the task's and would not come
// back when the task is started. False when the task is missing, switched off, or cannot be read.
export async function taskRunsProcess(commandLine: string | null, options: AutostartOptions = {}): Promise<boolean> {
  if ((options.platform ?? process.platform) !== 'win32' || !commandLine) return false;
  const env = options.env ?? process.env; const run = options.run ?? runProgram;
  try {
    const queried = await run(system32(env, 'schtasks.exe'), ['/Query', '/TN', taskName(await userSid(run, env)), '/XML']);
    const text = queried.out.replace(/\0/g, '');
    if (queried.code !== 0 || /<Enabled>\s*false\s*<\/Enabled>/i.test(text)) return false;
    const written = /<Arguments>([\s\S]*?)<\/Arguments>/i.exec(text)?.[1];
    if (!written) return false;
    // The program the task runs must be the conhost.exe autostartOn writes: a task whose program was changed
    // (or points nowhere) may not bring the supervise back, so this one is not stopped for it.
    const command = /<Command>([\s\S]*?)<\/Command>/i.exec(text)?.[1];
    if (!command || plain(command) !== plain(system32(env, 'conhost.exe'))) return false;
    const task = plain(written).replace(/^--headless /, '');
    if (!KEEP_RELAY.test(task) || !plain(commandLine).endsWith(task)) return false;
    const here = env.TEAMAI_HOME ? win32.resolve(env.TEAMAI_HOME) : env.XDG_CONFIG_HOME ? win32.resolve(env.XDG_CONFIG_HOME, 'teamai') : null;
    const named = / --teamai-home (.+)$/.exec(task)?.[1] ?? null;
    return here === null ? named === null : named === here.toLowerCase();
  } catch { return false; }
}

// The rule for a stopped setup (Ctrl-C): every schtasks call that changes
// something (/Create, /Run) goes through here, which looks at the signal right
// before the call with nothing awaited in between, so no call starts after a
// stop. A stop while /Create itself runs is not undone: undoing it would mean
// restoring a task it replaced; that task starts nothing now, and `teamai
// autostart off` removes it.
const STOPPED = '멈추라고 해서';
function changing(options: AutostartOptions, run: Runner, schtasks: string, args: string[]): Promise<RunResult> | null {
  return options.signal?.aborted ? null : run(schtasks, args);
}

// A relay running now (started by tai or a launcher), only to say it is left alone.
async function runningRelay(): Promise<number | null> { const pid = await recordedServerPid(); return pid && await ownsServerPid(pid) ? pid : null; }

const runningLine = (pid: number | null): string => (pid ? `teamai supervise 가 돌고 있습니다 (pid ${pid}).` : 'teamai supervise 는 지금 돌고 있지 않습니다.');

// Starts the task now, always: a supervisor already running may be one started
// by hand that ends with its terminal, and the task's own copy must be there to
// take over. Starting cuts nothing: the task runs `supervise --keep-relay`
// (supervisor.ts), which stands by while another supervisor runs and never
// stops a relay it did not start; the scheduler starts no second copy of the task.
// What shows the task's copy is up: it holds the supervisor record, or, behind a
// supervisor started otherwise, it stands by and names itself (standingByPid).
export const KEEP_RELAY = /(?:^|\s)supervise\s+--keep-relay(?:\s|$)/;
async function startNow(registered: string, options: AutostartOptions, run: Runner, schtasks: string, name: string): Promise<AutostartResult> {
  const done = (ok: boolean, line: string): AutostartResult => ({ ok, lines: [`${registered}. ${line}`] });
  const supervisor = options.supervisorPid ?? recordedSupervisorPid;
  const running = await supervisor();
  const relay = running ? null : await (options.relayPid ?? runningRelay)();
  const kept = relay ? ` 이미 도는 중계(pid ${relay})는 끊지 않고 그대로 둡니다. 그것이 멈추면 supervise 가 이어서 맡습니다.` : '';
  const starting = changing(options, run, schtasks, ['/Run', '/TN', name]);
  if (!starting) return done(true, `${STOPPED} 지금 띄우지는 않았습니다. 다음 로그인 때 뜹니다.`);
  const started = await starting;
  // Registered but not started: `on` fails (exit 1); setup, which only prints the line, does not.
  if (started.code !== 0) return done(false, `지금 띄우지는 못했습니다 (schtasks /Run 종료 코드 ${started.code}${detail(started)}). 다음 로그인 때 뜹니다.`);
  // Already a `supervise --keep-relay`: the task's own copy (the scheduler ignored the start), or one that waits out others as the task's would.
  if (running && KEEP_RELAY.test((options.commandLine ?? processCommandLine)(running) ?? '')) return done(true, `teamai supervise(pid ${running})가 이미 돌고 있습니다.`);
  // Behind another supervisor the task's copy stands by and names itself, or has already taken the record if that one just ended.
  const standby = options.standbyPid ?? standingByPid;
  const look = async (): Promise<{ pid: number; waiting: boolean } | null> => {
    const waiting = running ? await standby() : null;
    if (waiting) return { pid: waiting, waiting: true };
    const now = await supervisor();
    return now && now !== running ? { pid: now, waiting: false } : null;
  };
  const waitMs = options.waitMs ?? 15_000; const pause = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // Both the pauses and the clock count: on Windows a look can itself take a second (supervisor.ts reads the start time through PowerShell).
  const deadline = Date.now() + waitMs; const seconds = Math.round(waitMs / 1000);
  for (let waited = 0; ; waited += 500) {
    const seen = await look();
    if (seen) return done(true, seen.waiting ? `다른 teamai supervise(pid ${running})가 돌고 있어, 작업의 supervise(pid ${seen.pid})가 기다리다가 그것이 끝나면 이어서 맡습니다.` : `지금 띄웠습니다 (teamai supervise pid ${seen.pid}).${kept}`);
    if (waited >= waitMs || Date.now() >= deadline || options.signal?.aborted) {
      return done(false, running ? `다른 teamai supervise(pid ${running})가 돌고 있는데, 그것이 끝나면 이어 맡을 작업의 supervise 가 ${seconds}초 안에 보이지 않았습니다. teamai autostart status 와 teamai doctor 로 확인합니다.` : `지금 띄우라고 했지만 ${seconds}초 안에 teamai supervise 가 뜬 것을 확인하지 못했습니다. teamai doctor 로 확인합니다.`);
    }
    await pause(500);
  }
}

// launchd's view on macOS: the README's plist and whether it is loaded (null: not asked or not answered). Read only.
async function launchAgent(options: AutostartOptions, run: Runner): Promise<{ plist: string; file: boolean; loaded: boolean | null }> {
  const plist = join(options.home ?? homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
  const uid = options.uid ?? process.getuid?.();
  let loaded: boolean | null = null;
  if (uid !== undefined) { try { loaded = (await run('/bin/launchctl', ['print', `gui/${uid}/${LABEL}`])).code === 0; } catch { /* not answered */ } }
  return { plist, file: existsSync(plist), loaded };
}
const README_STEP = (plist: string): string => `README 의 "Running the relay as a login item" 대로 "${plist}" 를 만든 뒤 launchctl bootstrap gui/$(id -u) "${plist}" 를 실행합니다`;
const OTHER_OS = '이 OS 에서는 teamai 가 로그인 항목을 만들지 않습니다. 로그인할 때 teamai supervise 를 띄우려면 데스크톱 환경의 자동 시작에 직접 넣습니다';

export async function autostartStatus(options: AutostartOptions = {}): Promise<AutostartResult> {
  const platform = options.platform ?? process.platform; const run = options.run ?? runProgram;
  const supervisor = await (options.supervisorPid ?? recordedSupervisorPid)();
  if (platform === 'win32') {
    const env = options.env ?? process.env; const name = taskName(await userSid(run, env));
    const state = await taskState(run, env, name);
    const line = state === 'on' ? `작업 스케줄러에 "${name}" 가 있습니다. 로그인할 때 teamai supervise 를 띄웁니다.`
      : `작업 스케줄러에 "${name}" 가 ${state === 'off' ? '있지만 꺼져 있습니다' : '없습니다'}. 로그인할 때 TeamAI 가 저절로 뜨지 않습니다. 고칠 명령: ${FIX}`;
    return { ok: true, lines: [line, runningLine(supervisor)] };
  }
  if (platform === 'darwin') {
    const agent = await launchAgent(options, run);
    const loaded = agent.loaded === null ? '불러왔는지 알 수 없음' : agent.loaded ? '불러옴' : '불러오지 않음';
    return { ok: true, lines: [`launchd 로그인 항목 ${LABEL}: plist ${agent.file ? '있음' : '없음'} (${agent.plist}), ${loaded}.`, runningLine(supervisor)] };
  }
  return { ok: true, lines: [`${OTHER_OS}.`, runningLine(supervisor)] };
}

export async function autostartOn(options: AutostartOptions & { start?: boolean } = {}): Promise<AutostartResult> {
  const platform = options.platform ?? process.platform; const run = options.run ?? runProgram;
  if (platform === 'darwin') {
    const agent = await launchAgent(options, run);
    if (agent.loaded) return { ok: true, lines: [`launchd 로그인 항목 ${LABEL} 가 이미 불러와져 있습니다. 바꿀 것이 없습니다.`] };
    return { ok: false, lines: [`teamai autostart 는 Windows 에서만 로그인 작업을 만듭니다. macOS 에서는 ${agent.file ? `plist 가 있으니 launchctl bootstrap gui/$(id -u) "${agent.plist}" 를 실행합니다` : README_STEP(agent.plist)}.`] };
  }
  if (platform !== 'win32') return { ok: false, lines: [`${OTHER_OS}.`] };
  const env = options.env ?? process.env; const schtasks = system32(env, 'schtasks.exe');
  const target = await windowsTarget(options, env, run); const name = taskName(target.sid);
  // /F replaces this user's task: running `on` again leaves one task, with this install's paths.
  const created = await withTaskFile(taskXml(target), (file) => changing(options, run, schtasks, ['/Create', '/TN', name, '/XML', file, '/F']) ?? Promise.reject(new Error(`${STOPPED} 등록하지 않았습니다`)));
  if (created.code !== 0) {
    // A task an elevated window registered for this user cannot be replaced from a normal window. When it is
    // switched on and runs exactly what this one would (sameTask), it already starts this supervise at sign-in:
    // use it as it is instead of failing. Any other task is not started.
    const existing = await run(schtasks, ['/Query', '/TN', name, '/XML']).catch(() => null);
    if (existing?.code === 0 && sameTask(existing.out.replace(/\0/g, ''), target)) {
      // Started the same way as a task just registered (startNow), so a supervise started by hand still gets the task's copy behind it.
      const kept = `작업 스케줄러에 "${TASK_LABEL}" 가 이미 있습니다 (다른 권한으로 만든 작업이라 다시 쓰지 못해 그대로 씁니다)`;
      if (options.start === false) return { ok: true, lines: [`${kept}. 다음 로그인 때 뜹니다.`] };
      return startNow(kept, options, run, schtasks, name);
    }
    throw new Error(`작업 스케줄러에 "${TASK_LABEL}" 를 등록하지 못했습니다 (schtasks 종료 코드 ${created.code}${detail(created)})`);
  }
  const registered = `로그인할 때 TeamAI 가 저절로 뜨도록 작업 스케줄러에 "${TASK_LABEL}" 를 등록했습니다`;
  if (options.start === false) return { ok: true, lines: [`${registered}. 다음 로그인 때 뜹니다.`] };
  return startNow(registered, options, run, schtasks, name);
}

// Starts this user's existing task now, without registering it again (restart.ts after an update): the task as it
// is, whatever the user changed in it, and nothing a policy that forbids registering could refuse.
export async function autostartRun(options: AutostartOptions = {}): Promise<AutostartResult> {
  if ((options.platform ?? process.platform) !== 'win32') return { ok: false, lines: ['teamai autostart 의 로그인 작업은 Windows 에만 있습니다.'] };
  const env = options.env ?? process.env; const run = options.run ?? runProgram;
  return startNow(`작업 스케줄러의 "${TASK_LABEL}" 를 다시 띄웁니다`, options, run, system32(env, 'schtasks.exe'), taskName(await userSid(run, env)));
}

export async function autostartOff(options: AutostartOptions = {}): Promise<AutostartResult> {
  const platform = options.platform ?? process.platform; const run = options.run ?? runProgram;
  if (platform === 'darwin') {
    const agent = await launchAgent(options, run);
    if (!agent.file && !agent.loaded) return { ok: true, lines: [`launchd 로그인 항목 ${LABEL} 가 없습니다. 지울 것이 없습니다.`] };
    return { ok: false, lines: [`teamai autostart 는 Windows 에서만 로그인 작업을 지웁니다. macOS 에서는 launchctl bootout gui/$(id -u)/${LABEL} 뒤에 "${agent.plist}" 를 지웁니다.`] };
  }
  if (platform !== 'win32') return { ok: true, lines: ['teamai 가 만든 로그인 항목이 없습니다. 지울 것이 없습니다.'] };
  const env = options.env ?? process.env; const name = taskName(await userSid(run, env));
  // A scheduler that cannot be asked throws here rather than reading as "nothing to delete".
  if (await taskState(run, env, name) === 'absent') return { ok: true, lines: [`작업 스케줄러에 "${TASK_LABEL}" 가 없습니다. 지울 것이 없습니다.`] };
  const removed = await run(system32(env, 'schtasks.exe'), ['/Delete', '/TN', name, '/F']);
  if (removed.code !== 0) throw new Error(`작업 스케줄러에서 "${TASK_LABEL}" 를 지우지 못했습니다 (schtasks 종료 코드 ${removed.code}${detail(removed)})`);
  return { ok: true, lines: [`작업 스케줄러에서 "${TASK_LABEL}" 를 지웠습니다. 다음 로그인부터 TeamAI 가 저절로 뜨지 않습니다.`] };
}

// What `teamai setup` runs on Windows once the PC is linked (--no-autostart
// skips it): one line, and a failure never fails setup; it names the command to run.
export function setupAutostart(platform: NodeJS.Platform, skip: boolean, options: AutostartOptions = {}): ((signal?: AbortSignal) => Promise<string>) | undefined {
  if (platform !== 'win32' || skip) return undefined;
  return async (signal) => {
    try { return (await autostartOn({ ...options, platform, start: true, ...(signal ? { signal } : {}) })).lines.join(' '); }
    catch (error) { return `로그인할 때 TeamAI 가 저절로 뜨게 하지 못했습니다 (${(error as Error).message}). 고칠 명령: ${FIX}`; }
  };
}
