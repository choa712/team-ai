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
// macOS (choa, 2026-12-21): a Mac that ran `teamai setup` reported only while
// a terminal kept `teamai supervise` open. `on` now writes the LaunchAgent
// com.teamai.proxy (the label the README, the shell's taistart/taistop and
// restart.ts already use) running the same `supervise --keep-relay` as the
// Windows task, by absolute paths, and loads it (launchctl bootstrap, which
// starts it: RunAtLoad), so `teamai setup` does it on a Mac too. A login item
// already loaded is never touched: replacing it would stop its supervise and
// the relay under it. `off` deletes the plist and, as on Windows, leaves what
// runs now. Linux gets nothing new.
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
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

// For doctor --fix: whether this user's task is there and on, switched off (the person's choice), or missing; on
// macOS the same for the login item (its plist, and whether launchctl disable switched it off); null on other
// systems, or when it cannot be told.
export async function autostartTaskState(options: AutostartOptions = {}): Promise<TaskState | null> {
  const platform = options.platform ?? process.platform;
  if (platform === 'darwin') return agentState(options, options.run ?? runProgram);
  if (platform !== 'win32') return null;
  const env = options.env ?? process.env; const run = options.run ?? runProgram;
  try { return await taskState(run, env, taskName(await userSid(run, env))); } catch { return null; }
}

// For doctor: whether this user's task, or on macOS the login item's plist, will start TeamAI at sign-in (false when
// it is missing or switched off); null on other systems, or when it cannot be told.
export async function autostartPresent(options: AutostartOptions = {}): Promise<boolean | null> {
  const platform = options.platform ?? process.platform;
  if (platform === 'darwin') { const state = await agentState(options, options.run ?? runProgram); return state === null ? null : state === 'on'; }
  if (platform !== 'win32') return null;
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
// How one OS starts what it registered: the call (null once setup was stopped), its name for a failure line, and
// what the copy it starts is called ("작업의" on Windows, "로그인 항목의" on macOS).
interface Starter { start: () => Promise<RunResult> | null; command: string; owner: string }
const taskStarter = (options: AutostartOptions, run: Runner, schtasks: string, name: string): Starter =>
  ({ start: () => changing(options, run, schtasks, ['/Run', '/TN', name]), command: 'schtasks /Run', owner: '작업의' });
async function startNow(registered: string, options: AutostartOptions, starter: Starter): Promise<AutostartResult> {
  const done = (ok: boolean, line: string): AutostartResult => ({ ok, lines: [`${registered}. ${line}`] });
  const supervisor = options.supervisorPid ?? recordedSupervisorPid;
  const running = await supervisor();
  const relay = running ? null : await (options.relayPid ?? runningRelay)();
  const kept = relay ? ` 이미 도는 중계(pid ${relay})는 끊지 않고 그대로 둡니다. 그것이 멈추면 supervise 가 이어서 맡습니다.` : '';
  const starting = starter.start();
  if (!starting) return done(true, `${STOPPED} 지금 띄우지는 않았습니다. 다음 로그인 때 뜹니다.`);
  const started = await starting;
  // Registered but not started: `on` fails (exit 1); setup, which only prints the line, does not.
  if (started.code !== 0) return done(false, `지금 띄우지는 못했습니다 (${starter.command} 종료 코드 ${started.code}${detail(started)}). 다음 로그인 때 뜹니다.`);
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
    if (seen) return done(true, seen.waiting ? `다른 teamai supervise(pid ${running})가 돌고 있어, ${starter.owner} supervise(pid ${seen.pid})가 기다리다가 그것이 끝나면 이어서 맡습니다.` : `지금 띄웠습니다 (teamai supervise pid ${seen.pid}).${kept}`);
    if (waited >= waitMs || Date.now() >= deadline || options.signal?.aborted) {
      return done(false, running ? `다른 teamai supervise(pid ${running})가 돌고 있는데, 그것이 끝나면 이어 맡을 ${starter.owner} supervise 가 ${seconds}초 안에 보이지 않았습니다. teamai autostart status 와 teamai doctor 로 확인합니다.` : `지금 띄우라고 했지만 ${seconds}초 안에 teamai supervise 가 뜬 것을 확인하지 못했습니다. teamai doctor 로 확인합니다.`);
    }
    await pause(500);
  }
}

// launchd's view on macOS: the plist and whether it is loaded (null: not asked or not answered). Read only.
// `file`: the plist can be loaded (a link to a file that is gone cannot); `entry`: something is in its place, such a link too.
const agentPath = (options: AutostartOptions): string => join(options.home ?? homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const NOT_FOUND = 113;
async function launchAgent(options: AutostartOptions, run: Runner): Promise<{ plist: string; file: boolean; entry: boolean; loaded: boolean | null }> {
  const plist = agentPath(options);
  const uid = options.uid ?? process.getuid?.();
  let loaded: boolean | null = null;
  // 0 is loaded and 113 ("Could not find service") is not; any other answer (112 for a domain it cannot reach, a
  // permission or IPC error) says nothing either way, so it stays unknown and a plist that is there is left alone.
  if (uid !== undefined) { try { const code = (await run('/bin/launchctl', ['print', `gui/${uid}/${LABEL}`])).code; loaded = code === 0 ? true : code === NOT_FOUND ? false : null; } catch { /* not answered */ } }
  const entry = await lstat(plist).then(() => true, () => false);
  return { plist, file: existsSync(plist), entry, loaded };
}
// Whether launchd has the label switched off (`launchctl disable`): its plist then loads nothing at sign-in. The
// person's choice, as a task switched off in Task Scheduler is: reported, never switched back on here. `print-disabled`
// lists overrides as "label" => disabled|enabled (true|false on older macOS); a label it does not list is not
// switched off. Null when launchctl cannot be asked.
const DISABLED_LINE = new RegExp(`^\\s*"${LABEL.replace(/\./g, '\\.')}"\\s*=>\\s*(\\w+)\\s*$`, 'm');
async function agentDisabled(options: AutostartOptions, run: Runner): Promise<boolean | null> {
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) return null;
  try {
    const listed = await run('/bin/launchctl', ['print-disabled', `gui/${uid}`]);
    if (listed.code !== 0) return null;
    const value = DISABLED_LINE.exec(listed.out)?.[1];
    return value === 'disabled' || value === 'true';
  } catch { return null; }
}
const ENABLE = (uid: number | string): string => `launchctl enable gui/${uid}/${LABEL}`;
// For doctor: 'on' (a plist that loads, not switched off), 'off' (switched off), 'absent' (no loadable plist: none,
// one that cannot be read, or one cut short or not naming the label, which launchd would not start), null (cannot tell).
// `--fix` then runs on, which replaces a broken plist (keeping it aside first) and names one it cannot read.
async function agentState(options: AutostartOptions, run: Runner): Promise<TaskState | null> {
  const text = await readFile(agentPath(options), 'utf8').catch(() => null);
  if (text === null || !text.includes(`<string>${LABEL}</string>`) || !/<\/plist>\s*$/.test(text)) return 'absent';
  const disabled = await agentDisabled(options, run);
  return disabled === null ? null : disabled ? 'off' : 'on';
}
const OTHER_OS = '이 OS 에서는 teamai 가 로그인 항목을 만들지 않습니다. 로그인할 때 teamai supervise 를 띄우려면 데스크톱 환경의 자동 시작에 직접 넣습니다';

// The LaunchAgent `on` writes on macOS: this node and this checkout's cli.js by absolute paths (a LaunchAgent gets
// no shell PATH, and supervise and its relay start nothing by name that launchd's own PATH lacks), `supervise
// --keep-relay` as on Windows, the data folder this window chose (--teamai-home), started at load and kept alive
// (launchd starts it again when it ends, which is how `teamai update` moves it to a new build, restart.ts). Its
// output goes to supervisor.log and supervisor.err.log in the data folder. The values are XML-escaped; a path
// with a control character, which a plist cannot hold, is refused.
export interface AgentTarget { node: string; cli: string; home?: string; logDir: string }
export const agentArguments = (target: AgentTarget): string[] => [target.node, target.cli, 'supervise', '--keep-relay', ...(target.home ? ['--teamai-home', target.home] : [])];
function plistPath(value: string): string {
  if (!value || [...value].some((c) => c.charCodeAt(0) < 0x20 || c.charCodeAt(0) === 0x7f)) throw new Error(`경로에 제어 문자가 있어 로그인 항목에 넣지 않았습니다 (${JSON.stringify(value)}). 그런 글자가 없는 폴더에 설치한 뒤 다시 실행합니다`);
  return `<string>${xml(value)}</string>`;
}
export function agentPlist(target: AgentTarget): string {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...agentArguments(target).map((value) => `    ${plistPath(value)}`),
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  ${plistPath(posix.join(target.logDir, 'supervisor.log'))}`,
    '  <key>StandardErrorPath</key>',
    `  ${plistPath(posix.join(target.logDir, 'supervisor.err.log'))}`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

// The node the login item runs. process.execPath is the binary itself, which under Homebrew is a versioned path
// (/opt/homebrew/Cellar/node/<version>/bin/node) that `brew upgrade` removes, leaving a login item that no longer
// starts. A `node` on this window's PATH that resolves to the same binary (/opt/homebrew/bin/node) stays put across
// upgrades, so the first such one is written instead; with none, the binary itself. Only a package manager's fixed
// bin folder counts: a PATH entry made for one shell or one run (fnm's multishell links, node_modules/.bin) also
// resolves to the binary but goes away, and the item would then start nothing at every sign-in.
export const stableNodeDir = (dir: string): boolean =>
  /^\/(?:opt\/homebrew|usr\/local|opt\/local)\/bin$/.test(dir) || /^\/(?:opt\/homebrew|usr\/local)\/opt\/[^/]+\/bin$/.test(dir);
export function stableNode(execPath: string, env: NodeJS.ProcessEnv, stable: (dir: string) => boolean = stableNodeDir): string {
  let real: string;
  try { real = realpathSync(execPath); } catch { return execPath; }
  for (const dir of (env.PATH ?? '').split(':')) {
    if (!dir.startsWith('/') || !stable(dir.replace(/\/+$/, ''))) continue;
    const candidate = posix.join(dir, 'node');
    try { if (realpathSync(candidate) === real) return candidate; } catch { /* not there */ }
  }
  return execPath;
}

async function macTarget(options: AutostartOptions, env: NodeJS.ProcessEnv): Promise<AgentTarget> {
  const root = options.root === undefined ? await installRoot() : options.root;
  if (!root) throw new Error('이 teamai 는 설치 폴더의 빌드(dist/src)에서 실행되지 않아 로그인 항목에 넣을 경로가 없습니다. scripts/install.sh 로 설치한 teamai 로 실행합니다');
  // The data folder as storage.ts dataDir() finds it: named in the plist only when this window chose it. A relative
  // one is refused: dataDir() reads it against whatever folder each command runs in, so pinning the one this window
  // resolves would quietly part the login item's data from the next command's.
  const chosen = env.TEAMAI_HOME ? ['TEAMAI_HOME', env.TEAMAI_HOME] : env.XDG_CONFIG_HOME ? ['XDG_CONFIG_HOME', env.XDG_CONFIG_HOME] : null;
  if (chosen && !chosen[1]!.startsWith('/')) throw new Error(`${chosen[0]} 가 상대 경로(${chosen[1]})라 로그인 항목에 넣지 않았습니다. 명령을 실행하는 폴더마다 데이터 폴더가 달라지기 때문입니다. 절대 경로로 정한 뒤 다시 실행합니다`);
  const home = env.TEAMAI_HOME ? posix.resolve(env.TEAMAI_HOME) : env.XDG_CONFIG_HOME ? posix.resolve(env.XDG_CONFIG_HOME, 'teamai') : undefined;
  const target: AgentTarget = { node: stableNode(options.execPath ?? process.execPath, env), cli: posix.join(root, 'dist', 'src', 'cli.js'), logDir: home ?? posix.join(options.home ?? homedir(), '.config', 'teamai'), ...(home ? { home } : {}) };
  // Refused before anything is written.
  agentPlist(target);
  return target;
}

// `on` on macOS. A loaded login item keeps running as it is, whatever it runs: it may be supervising the relay
// sessions go through now. Its plist is left too, unless it is gone (after `off`, say): then the plist is written
// back for the next sign-in, which stops nothing (launchd does not reread a loaded item's file). When launchd
// cannot be asked, a plist that is there is left as it is: it may belong to a loaded item. Otherwise the plist
// is written (one that was there and differs is kept beside the logs first) and loaded, which starts it;
// --no-start writes it only, for the next sign-in. Starting cuts nothing, as on Windows: supervise --keep-relay
// stands by behind a supervise started by hand and never stops a relay it did not start.
//
// The plist goes in whole or not at all: written to a hidden file beside it, then renamed over it. A stop
// (Ctrl-C in setup) is looked at right before the rename with nothing awaited in between, so nothing lands
// after it; one during the rename itself is not undone, and the item is not loaded. A plist that is a link
// (a dotfiles manager's) or cannot be read is not replaced. Root is refused: the file would be root's, in the
// user's folder, and the user's own `on` could no longer replace it.
async function macOn(options: AutostartOptions & { start?: boolean }, run: Runner): Promise<AutostartResult> {
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) throw new Error('이 사용자의 uid 를 읽지 못해 로그인 항목을 불러오지 못합니다');
  if (uid === 0) throw new Error('root(sudo)로 실행해 로그인 항목을 만들지 않았습니다. 그 사용자의 터미널에서 sudo 없이 실행합니다');
  const agent = await launchAgent({ ...options, uid }, run);
  const linked = await lstat(agent.plist).then((s) => s.isSymbolicLink(), () => false);
  const there = agent.file || linked;
  if (agent.loaded && there) {
    // Running now, but switched off since (launchctl disable): it will not start at the next sign-in. Left running and as it is; the line says so.
    if (await agentDisabled({ ...options, uid }, run) === true) return { ok: false, lines: [`launchd 로그인 항목 ${LABEL} 는 불러와져 지금 돌지만 launchctl disable 로 꺼 두어 다음 로그인 때는 뜨지 않습니다. 다시 쓰려면 ${ENABLE(uid)} 를 실행합니다. 지금 도는 것은 그대로 둡니다.`] };
    return { ok: true, lines: [`launchd 로그인 항목 ${LABEL} 가 이미 불러와져 있습니다. 바꿀 것이 없습니다 (지금 도는 것을 끊지 않으려고 그대로 둡니다).`] };
  }
  if (agent.loaded === null && there) return { ok: false, lines: [`launchd 에 로그인 항목 ${LABEL} 를 불러왔는지 묻지 못해, 있던 plist(${agent.plist})를 바꾸지 않았습니다. 잠시 뒤 teamai autostart on 을 다시 실행합니다.`] };
  // Switched off with launchctl disable: a plist written now would load nothing at sign-in. That is the person's choice; it
  // is named, not undone. When that cannot be asked, a plist that is there is left as it is, as when print cannot be asked.
  const disabled = await agentDisabled({ ...options, uid }, run);
  if (disabled === null && there) return { ok: false, lines: [`launchd 에 로그인 항목 ${LABEL} 를 꺼 두었는지 묻지 못해, 있던 plist(${agent.plist})를 바꾸지 않았습니다. 잠시 뒤 teamai autostart on 을 다시 실행합니다.`] };
  if (disabled === true) return { ok: false, lines: [`launchd 에서 꺼 둔(launchctl disable) 로그인 항목 ${LABEL} 라 등록하지 않았습니다. 다시 쓰려면 ${ENABLE(uid)} 를 실행한 뒤 teamai autostart on 을 다시 실행합니다.`] };
  const target = await macTarget(options, options.env ?? process.env);
  const text = agentPlist(target);
  let before: string | null = null;
  if (there) {
    try { before = await readFile(agent.plist, 'utf8'); } catch { return { ok: false, lines: [`있던 plist(${agent.plist})를 읽지 못해 바꾸지 않았습니다. 그 파일을 확인한 뒤 teamai autostart on 을 다시 실행합니다.`] }; }
    if (linked && before !== text) return { ok: false, lines: [`plist(${agent.plist})가 다른 파일을 가리키는 링크라 바꾸지 않았습니다. 그 파일을 직접 고치거나 링크를 지운 뒤 teamai autostart on 을 다시 실행합니다.`] };
  }
  if (options.signal?.aborted) throw new Error(`${STOPPED} 등록하지 않았습니다`);
  await mkdir(target.logDir, { recursive: true, mode: 0o700 });
  let aside = '';
  if (before !== text) {
    await mkdir(dirname(agent.plist), { recursive: true });
    const temp = join(dirname(agent.plist), `.${LABEL}.plist.${process.pid}.tmp`);
    try {
      await writeFile(temp, text, { mode: 0o644 });
      if (before !== null) {
        const file = join(target.logDir, `${LABEL}.plist.replaced-${new Date().toISOString().replace(/[:.]/g, '-')}`);
        await writeFile(file, before, { mode: 0o600 });
        aside = `있던 plist 는 내용이 달라 ${file} 에 옮겨 두고 새로 썼습니다.`;
      }
      if (options.signal?.aborted) throw new Error(`${STOPPED} 등록하지 않았습니다`);
      await rename(temp, agent.plist);
    } finally { await rm(temp, { force: true }); }
  }
  // Loaded already, with its plist gone: the file is back for the next sign-in; what runs is not touched.
  if (agent.loaded) return { ok: true, lines: [`launchd 로그인 항목 ${LABEL} 는 불러와져 있지만 plist 가 없어, 다음 로그인 때도 뜨도록 plist 를 다시 썼습니다. 지금 도는 것은 그대로 둡니다.`] };
  const registered = `로그인할 때 TeamAI 가 저절로 뜨도록 launchd 로그인 항목 ${LABEL} 를 등록했습니다`;
  const result = options.start === false ? { ok: true, lines: [`${registered}. 다음 로그인 때 뜹니다.`] }
    : await startNow(registered, options, { start: () => (options.signal?.aborted ? null : run('/bin/launchctl', ['bootstrap', `gui/${uid}`, agent.plist])), command: 'launchctl bootstrap', owner: '로그인 항목의' });
  return aside ? { ok: result.ok, lines: [...result.lines, aside] } : result;
}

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
    const disabled = agent.file ? await agentDisabled(options, run) : false;
    const plist = agent.file ? '있음' : agent.entry ? '없음(링크가 가리키는 파일이 없음)' : '없음';
    const fix = !agent.file ? ` 로그인할 때 TeamAI 가 저절로 뜨지 않습니다. 고칠 명령: ${FIX}`
      : disabled ? ` launchctl disable 로 꺼 둔 항목이라 로그인할 때 뜨지 않습니다. 다시 쓰려면 ${ENABLE('$(id -u)')} 를 실행합니다.` : '';
    return { ok: true, lines: [`launchd 로그인 항목 ${LABEL}: plist ${plist} (${agent.plist}), ${loaded}.${fix}`, runningLine(supervisor)] };
  }
  return { ok: true, lines: [`${OTHER_OS}.`, runningLine(supervisor)] };
}

export async function autostartOn(options: AutostartOptions & { start?: boolean } = {}): Promise<AutostartResult> {
  const platform = options.platform ?? process.platform; const run = options.run ?? runProgram;
  if (platform === 'darwin') return macOn(options, run);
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
      return startNow(kept, options, taskStarter(options, run, schtasks, name));
    }
    throw new Error(`작업 스케줄러에 "${TASK_LABEL}" 를 등록하지 못했습니다 (schtasks 종료 코드 ${created.code}${detail(created)})`);
  }
  const registered = `로그인할 때 TeamAI 가 저절로 뜨도록 작업 스케줄러에 "${TASK_LABEL}" 를 등록했습니다`;
  if (options.start === false) return { ok: true, lines: [`${registered}. 다음 로그인 때 뜹니다.`] };
  return startNow(registered, options, taskStarter(options, run, schtasks, name));
}

// Starts this user's existing task now, without registering it again (restart.ts after an update): the task as it
// is, whatever the user changed in it, and nothing a policy that forbids registering could refuse.
export async function autostartRun(options: AutostartOptions = {}): Promise<AutostartResult> {
  if ((options.platform ?? process.platform) !== 'win32') return { ok: false, lines: ['teamai autostart 의 로그인 작업은 Windows 에만 있습니다.'] };
  const env = options.env ?? process.env; const run = options.run ?? runProgram;
  return startNow(`작업 스케줄러의 "${TASK_LABEL}" 를 다시 띄웁니다`, options, taskStarter(options, run, system32(env, 'schtasks.exe'), taskName(await userSid(run, env))));
}

export async function autostartOff(options: AutostartOptions = {}): Promise<AutostartResult> {
  const platform = options.platform ?? process.platform; const run = options.run ?? runProgram;
  if (platform === 'darwin') {
    const agent = await launchAgent(options, run);
    if (!agent.entry && !agent.loaded) return { ok: true, lines: [`launchd 로그인 항목 ${LABEL} 가 없습니다. 지울 것이 없습니다.`] };
    // As on Windows, only what starts at sign-in goes: a loaded item keeps running until sign-out (bootout would stop
    // its supervise and the relay sessions go through), and the line says how to stop it now. A link goes as a link,
    // also one to a file that is gone; what it points to is not touched.
    if (agent.entry) await rm(agent.plist, { force: true });
    const lines = [agent.entry ? `launchd 로그인 항목 ${LABEL} 를 지웠습니다 (${agent.plist}). 다음 로그인부터 TeamAI 가 저절로 뜨지 않습니다.` : `launchd 로그인 항목 ${LABEL} 의 plist 는 이미 없습니다.`];
    if (agent.loaded) lines.push(`지금 도는 것은 로그아웃할 때까지 그대로 둡니다. 지금 멈추려면 launchctl bootout gui/$(id -u)/${LABEL} 를 실행합니다. 그 중계로 열린 세션은 끊깁니다.`);
    return { ok: true, lines };
  }
  if (platform !== 'win32') return { ok: true, lines: ['teamai 가 만든 로그인 항목이 없습니다. 지울 것이 없습니다.'] };
  const env = options.env ?? process.env; const name = taskName(await userSid(run, env));
  // A scheduler that cannot be asked throws here rather than reading as "nothing to delete".
  if (await taskState(run, env, name) === 'absent') return { ok: true, lines: [`작업 스케줄러에 "${TASK_LABEL}" 가 없습니다. 지울 것이 없습니다.`] };
  const removed = await run(system32(env, 'schtasks.exe'), ['/Delete', '/TN', name, '/F']);
  if (removed.code !== 0) throw new Error(`작업 스케줄러에서 "${TASK_LABEL}" 를 지우지 못했습니다 (schtasks 종료 코드 ${removed.code}${detail(removed)})`);
  return { ok: true, lines: [`작업 스케줄러에서 "${TASK_LABEL}" 를 지웠습니다. 다음 로그인부터 TeamAI 가 저절로 뜨지 않습니다.`] };
}

// What `teamai setup` runs on Windows and macOS once the PC is linked (--no-autostart
// skips it): one line, and a failure never fails setup; it names the command to run.
export function setupAutostart(platform: NodeJS.Platform, skip: boolean, options: AutostartOptions = {}): ((signal?: AbortSignal) => Promise<string>) | undefined {
  if ((platform !== 'win32' && platform !== 'darwin') || skip) return undefined;
  return async (signal) => {
    try { return (await autostartOn({ ...options, platform, start: true, ...(signal ? { signal } : {}) })).lines.join(' '); }
    catch (error) { return `로그인할 때 TeamAI 가 저절로 뜨게 하지 못했습니다 (${(error as Error).message}). 고칠 명령: ${FIX}`; }
  };
}
