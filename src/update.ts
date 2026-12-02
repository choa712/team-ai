// `teamai update` (choa, 2026-12-01): moves the install's checkout forward to
// choa712/team-ai main and builds it the documented way, so a team member no
// longer runs `git pull` and then the install script by hand (a pull alone
// leaves the old build: dist/ is not in the repository). It fetches from no
// other remote, moves fast-forward only (never reset, force or rebase), and
// refuses while tracked files have uncommitted changes. What still runs the old
// build afterwards is restart.ts' to restart, and only while the relay handles
// no request: anything else would cut the sessions going through it. `teamai doctor`
// and `teamai update --check` say whether main has a newer commit
// (updateNotice), asking with `git ls-remote`, which changes nothing here.
//
// Every git and installer run is a program and an argument list, never a shell
// line, so a folder with spaces or a Korean user name reaches them unchanged.
import { spawn, type ChildProcess } from 'node:child_process';
import { accessSync, constants, existsSync, writeFileSync } from 'node:fs';
import { readFile, realpath, rm } from 'node:fs/promises';
import { basename, delimiter, dirname, join, posix, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DoctorLine } from './doctor.js';
import { findOnPath } from './launch.js';
import { startedBy, withFileLock } from './process-identity.js';
import { formatVersion, packageVersion, readBuildInfo, shortCommit, type BuildInfo } from './version.js';

export const REPO = 'choa712/team-ai';
const REPO_URL = 'https://github.com/choa712/team-ai.git';
const BRANCH = 'refs/heads/main';
const AREA = '업데이트';
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// A remote is ours when its configured URL names choa712/team-ai right under a
// host: https or ssh, any host or ssh alias (git@github-choa712:choa712/...).
// Plain http, git://, local paths and longer paths ending in the same two names are not.
const OURS = /^(?:(?:https|ssh|git\+ssh|ssh\+git):\/\/(?:[^@/\s]+@)?[^/@\s]+\/|(?:[^@/:\s]+@)?[^/:@\s]{2,}:)choa712\/team-ai(?:\.git)?\/?$/i;
export const isOurRemoteUrl = (url: string): boolean => OURS.test(url.trim());

// The checkout this teamai was built in. The install scripts build into
// <root>/dist/src, and Node runs this file from its real path (npm link's links
// and junctions resolved). A source run (tsx) or a build copied out of its checkout has none.
export async function installRoot(moduleUrl: string = import.meta.url): Promise<string | null> {
  const dir = dirname(fileURLToPath(moduleUrl));
  if (basename(dir) !== 'src' || basename(dirname(dir)) !== 'dist') return null;
  try {
    const root = await realpath(dirname(dirname(dir)));
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { name?: string } | null;
    return pkg?.name === 'teamai-cli' ? root : null;
  } catch { return null; }
}

export const NOT_INSTALLED = '이 teamai 는 설치 폴더의 빌드(dist/src)에서 실행되지 않아 갱신할 체크아웃을 찾지 못했습니다. git clone 으로 받은 폴더에서 scripts/install.sh --no-shell (Windows: scripts\\install.cmd) 로 설치한 teamai 로 실행합니다';

// A git hook or the caller's shell can point git at another repository than the install; none of these reach git here.
const LOCATION = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX'];
function cleanEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv { const copy = { ...env }; for (const name of LOCATION) delete copy[name]; return copy; }

function missingMessage(names: string[]): string {
  const install = [names.includes('git') ? 'Git' : '', names.some((name) => name !== 'git') ? 'Node.js 20 이상' : ''].filter(Boolean).join('과 ');
  return `${names.join(', ')} 명령을 찾지 못했습니다 (PATH 에 없습니다). ${install}을 설치한 뒤 새 터미널에서 다시 실행합니다. 설치하기 전에 열어 둔 터미널은 바뀐 PATH 를 모릅니다`;
}

// Ends a child and what it started: its process group when it has one (macOS,
// Linux: spawned detached), the whole tree with taskkill /T on Windows.
function killTree(child: ChildProcess, group: boolean, signal: NodeJS.Signals = 'SIGTERM'): void {
  try {
    if (group && child.pid) process.kill(-child.pid, signal);
    else if (process.platform === 'win32' && child.pid) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).once('error', () => child.kill());
    else child.kill(signal);
  } catch { /* already gone */ }
}

interface Run { code: number; out: string; err: string }
// quiet: output captured. shown: git talks to the terminal as when run by hand.
// batch (doctor): no prompt can appear, neither a terminal one (macOS and
// Linux: a session of its own has no terminal for ssh to ask on) nor a window
// (git's and ssh's askpass programs answer empty, ssh is told never to use one,
// Git Credential Manager is told not to ask), and an answer slower than
// timeoutMs is cut.
type Mode = 'quiet' | 'shown' | 'batch';
const BATCH_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: 'echo', SSH_ASKPASS: 'echo', SSH_ASKPASS_REQUIRE: 'never' };
function git(root: string, args: string[], env: NodeJS.ProcessEnv, mode: Mode = 'quiet', timeoutMs = 0): Promise<Run> {
  const detached = mode === 'batch' && process.platform !== 'win32';
  const childEnv = mode === 'batch' ? { ...env, ...BATCH_ENV } : env;
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd: root, env: childEnv, stdio: mode === 'shown' ? 'inherit' : ['ignore', 'pipe', 'pipe'], windowsHide: true, detached });
    let out = ''; let err = '';
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { out += chunk; });
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { err += chunk; });
    // Past the limit the whole tree goes, an ssh still waiting under git with it
    // (forced 2 s later, for one that ignores the request), and the answer is
    // "failed" at once: a child left holding the pipes would otherwise keep this waiting.
    const timer = timeoutMs ? setTimeout(() => {
      killTree(child, detached);
      setTimeout(() => killTree(child, detached, 'SIGKILL'), 2_000).unref();
      child.stdout?.destroy(); child.stderr?.destroy();
      resolve({ code: 1, out, err });
    }, timeoutMs) : undefined;
    child.once('error', (error) => { clearTimeout(timer); reject((error as NodeJS.ErrnoException).code === 'ENOENT' ? new Error(missingMessage(['git'])) : error); });
    child.once('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, out, err }); });
  });
}
const firstLine = (text: string): string => text.split('\n').map((line) => line.trim()).find(Boolean)?.slice(0, 200) ?? '';
async function revParse(root: string, rev: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const result = await git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], env);
  const sha = result.out.trim();
  return result.code === 0 && SHA.test(sha) ? sha : null;
}
const isAncestor = async (root: string, ancestor: string, of: string, env: NodeJS.ProcessEnv): Promise<boolean> => (await git(root, ['merge-base', '--is-ancestor', ancestor, of], env)).code === 0;

// Why root is not a checkout update can work in, or null. Its own top: not a folder inside some other repository.
async function notCheckout(root: string, env: NodeJS.ProcessEnv): Promise<string | null> {
  const top = await git(root, ['rev-parse', '--show-toplevel'], env);
  const why = `설치 폴더 ${root} 를 git 체크아웃으로 쓸 수 없습니다`;
  if (top.code !== 0) return `${why} (${firstLine(top.err) || 'git 체크아웃이 아닙니다'})`;
  const same = async (): Promise<boolean> => { const a = await realpath(top.out.trim()); const b = await realpath(root); return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b; };
  try { return await same() ? null : `${why} (다른 저장소 안에 있는 폴더입니다)`; } catch { return `${why} (폴더를 읽지 못했습니다)`; }
}

// The remote to fetch from: one whose single URL is choa712/team-ai, origin when it is one of them.
async function ourRemote(root: string, env: NodeJS.ProcessEnv): Promise<{ remote: string | null; names: string[] }> {
  // A name starting with "-" would read as an option to fetch; it is never used.
  const names = (await git(root, ['remote'], env)).out.split('\n').map((name) => name.trim()).filter((name) => name && !name.startsWith('-'));
  const ours: string[] = [];
  for (const name of names) {
    // Fetch uses the first URL; a remote with several is not taken as ours.
    const urls = (await git(root, ['config', '--get-all', `remote.${name}.url`], env)).out.split('\n').map((url) => url.trim()).filter(Boolean);
    if (urls.length !== 1 || !isOurRemoteUrl(urls[0]!)) continue;
    // And where fetch really goes: a url.<base>.insteadOf rewrite can send a choa712 URL elsewhere.
    const effective = await git(root, ['remote', 'get-url', name], env);
    if (effective.code === 0 && isOurRemoteUrl(effective.out.trim())) ours.push(name);
  }
  return { remote: ours.includes('origin') ? 'origin' : ours[0] ?? null, names };
}
function addRemoteCommand(root: string, names: string[]): string {
  const name = ['origin', 'choa712', 'teamai-choa712'].find((candidate) => !names.includes(candidate)) ?? 'teamai-choa712';
  return `git -C "${root}" remote add ${name} ${REPO_URL}`;
}
const noRemoteText = (names: string[]): string => `이 체크아웃에 ${REPO} 원격이 없습니다 (있는 원격: ${names.length ? names.join(', ') : '없음'})`;

// Staged or unstaged changes to tracked files, as `git status --short` prints them. Untracked files do not count.
async function trackedChanges(root: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const status = await git(root, ['--no-optional-locks', 'status', '--porcelain=v1', '--untracked-files=no'], env);
  if (status.code !== 0) throw new Error(`git status 가 실패했습니다: ${firstLine(status.err)}`);
  return status.out.split('\n').map((line) => line.trimEnd()).filter(Boolean);
}

const buildFile = (root: string): string => join(root, 'dist', 'build-info.json');
const builtAt = (root: string, build: BuildInfo | null, commit: string): boolean => build?.commit === commit && !build.dirty && existsSync(join(root, 'dist', 'src', 'cli.js'));
const buildText = (build: BuildInfo | null): string => (build ? `${shortCommit(build.commit)}${build.dirty ? ', 바뀐 파일이 있던 빌드' : ''}` : '기록 없음');
// The build on disk now, as `teamai --version` of a new process would print it. A process that outlived an
// update (the updater itself, a supervise) still names its own through packageVersion(); with no install
// folder (a source run) that is all there is.
export async function installedVersion(root: string | null): Promise<string> { return root ? rootVersion(root) : packageVersion(); }
async function rootVersion(root: string): Promise<string> {
  let version = '0.0.0';
  try { const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version?: unknown }; if (typeof pkg.version === 'string') version = pkg.version; } catch { /* unreadable: the placeholder */ }
  return formatVersion(version, await readBuildInfo(buildFile(root)));
}

// The commit main points at on the remote, or null when it could not be asked.
async function remoteMain(root: string, remote: string, env: NodeJS.ProcessEnv, mode: Mode, timeoutMs: number): Promise<string | null> {
  const listed = await git(root, ['ls-remote', remote, BRANCH], env, mode, timeoutMs);
  if (listed.code !== 0) return null;
  const sha = listed.out.split('\n').find((line) => line.endsWith(`\t${BRANCH}`))?.split('\t')[0] ?? '';
  return SHA.test(sha) ? sha : null;
}

export interface NoticeOptions { interactive?: boolean; timeoutMs?: number; env?: NodeJS.ProcessEnv }

// Doctor's lines about updating, and what `teamai update --check` prints. Read
// only: ls-remote asks the remote without storing anything, and status takes no
// lock. Offline or any other failure to ask is one neutral line.
export async function updateNotice(root: string, options: NoticeOptions = {}): Promise<DoctorLine[]> {
  const env = cleanEnv(options.env ?? process.env);
  const info = (text: string, fix?: string, fixLabel?: DoctorLine['fixLabel']): DoctorLine[] => [{ level: 'info', area: AREA, text, ...(fix ? { fix } : {}), ...(fixLabel ? { fixLabel } : {}) }];
  try {
    const why = await notCheckout(root, env);
    if (why) return info(why, `${REPO_URL} 를 git clone 으로 받아 그 폴더에서 다시 설치합니다`, '할 일');
    const { remote, names } = await ourRemote(root, env);
    if (!remote) return info(`${noRemoteText(names)}. 새 커밋을 확인하지 못했습니다`, addRemoteCommand(root, names));
    const head = await revParse(root, 'HEAD', env);
    const latest = await remoteMain(root, remote, env, options.interactive ? 'quiet' : 'batch', options.timeoutMs ?? 5_000);
    if (!head || !latest) return info(`${REPO} main 에 새 커밋이 있는지 확인하지 못했습니다 (${latest ? '이 체크아웃의 HEAD 를 읽지 못했습니다' : `원격 ${remote} 에 닿지 못했습니다`})`);
    const build = await readBuildInfo(buildFile(root));
    // A commit not here yet is newer as far as this checkout knows; whether it moves forward is update's to find out.
    const contained = head === latest || await isAncestor(root, latest, head, env);
    let line: DoctorLine;
    if (!contained) line = { level: 'info', area: AREA, text: `새 판이 있습니다 (지금 ${shortCommit(build?.commit ?? head)}, 새 판 ${shortCommit(latest)})`, fix: 'teamai update' };
    else if (!builtAt(root, build, head)) line = { level: 'info', area: AREA, text: `빌드가 받아 둔 커밋(${shortCommit(head)})과 다릅니다 (빌드 ${buildText(build)})`, fix: 'teamai update' };
    else return [{ level: 'ok', area: AREA, text: head === latest ? `${REPO} main 과 같은 커밋입니다 (${shortCommit(head)})` : `${REPO} main(${shortCommit(latest)})보다 앞선 커밋입니다 (${shortCommit(head)})` }];
    const changes = await trackedChanges(root, env);
    return changes.length ? [line, ...info(`커밋하지 않은 변경이 있어 teamai update 가 거절합니다 (${changes.map((change) => change.slice(3)).join(', ')})`, '그 변경을 커밋하거나 다른 곳에 옮깁니다', '할 일')] : [line];
  } catch (error) {
    return info(`새 커밋이 있는지 확인하지 못했습니다 (${firstLine((error as Error).message)})`);
  }
}

// What install.cmd and install.sh run, without a shell in between. Windows
// starts install.ps1 the way install.cmd does (any execution policy); an
// install that went to %LOCALAPPDATA%\TeamAI\bin (-UserBin) goes there again.
export interface InstallCommand { file: string; args: string[]; display: string }
export function installCommand(root: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): InstallCommand {
  if (platform === 'win32') {
    const userBin = env.TEAMAI_BIN_DIR || (env.LOCALAPPDATA ? win32.join(env.LOCALAPPDATA, 'TeamAI', 'bin') : '');
    const flags = userBin && existsSync(join(userBin, 'teamai.cmd')) ? ['-UserBin'] : [];
    const system = env.SystemRoot ?? env.SYSTEMROOT;
    const powershell = system ? win32.join(system, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : 'powershell.exe';
    return { file: powershell, args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', win32.join(root, 'scripts', 'install.ps1'), ...flags], display: ['scripts\\install.cmd', ...flags].join(' ') };
  }
  return { file: 'bash', args: [posix.join(root, 'scripts', 'install.sh'), '--no-shell'], display: './scripts/install.sh --no-shell' };
}

// The programs the install needs besides git, looked up the way a shell would.
function missingTools(env: NodeJS.ProcessEnv): string[] {
  const found = (name: string): boolean => process.platform === 'win32' ? findOnPath(name, env) !== null
    : (env.PATH ?? '').split(delimiter).filter(Boolean).some((dir) => { try { accessSync(join(dir, name), constants.X_OK); return true; } catch { return false; } });
  return ['node', 'npm', ...(process.platform === 'win32' ? [] : ['bash'])].filter((name) => !found(name));
}

export interface InstallResult { code: number; step: string | null }

// The rule: no second update may start while anything a first one launched can
// still change node_modules or dist, however the first one ended. So the
// install script starts behind a gate, a small Node program (static text, the
// command as an argument list) that waits for one line on stdin. It runs the
// script only on "go", stays until the script has ended and exits with its
// code; on anything else, or when stdin closes first (the updater gone), it
// ends before anything runs. The updater writes the gate's pid to a marker the
// next update checks (leftoverInstall) and only then says "go": the script
// never runs without that record, and the record names a process that lives
// as long as the script does.
export const INSTALL_GATE = [
  "let input = '', started = false;",
  "process.stdin.on('data', (chunk) => { input += chunk; if (!started && input.includes('\\n')) { started = true; go(input.split('\\n')[0].trim() === 'go'); } });",
  "process.stdin.on('end', () => { if (!started) process.exit(1); });",
  'function go(ok) {',
  '  if (!ok) process.exit(1);',
  "  const child = require('child_process').spawn(process.argv[1], process.argv.slice(2), { stdio: ['ignore', 'inherit', 'inherit'] });",
  "  child.on('error', (error) => { console.error('install script did not start: ' + error.message); process.exit(127); });",
  "  child.on('exit', (code) => process.exit(code === null ? 1 : code));",
  '}',
].join('\n');

// Runs the install script behind the gate, its output passed through as bytes
// (Windows: in the console's code page); only its "==> step" lines are read, to
// say where it stopped. The gate and the script under it run in a process group
// of their own (macOS, Linux), so a stop reaches npm and tsc too. Until all of
// it has ended, a stop request (Ctrl-C, SIGTERM, a closed terminal) goes to the
// whole tree and this process waits, holding the update lock.
async function runInstall(root: string, env: NodeJS.ProcessEnv, marker: string): Promise<InstallResult> {
  const command = installCommand(root, process.platform, env);
  const group = process.platform !== 'win32';
  let child!: ChildProcess;
  const ended = new Promise<InstallResult>((resolve, reject) => {
    child = spawn(process.execPath, ['-e', INSTALL_GATE, command.file, ...command.args], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], detached: group });
    let stopped: NodeJS.Signals | null = null;
    // A stop is passed on, then forced 3 s later on its own timer: a process that ignores it and keeps the pipes would otherwise hold this wait open.
    const stop = (signal: NodeJS.Signals): void => {
      if (!stopped) setTimeout(() => killTree(child, group, 'SIGKILL'), 3_000).unref();
      stopped ??= signal; killTree(child, group, signal);
    };
    const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const signal of signals) process.on(signal, stop);
    const settled = (): void => { for (const signal of signals) process.off(signal, stop); };
    let step: string | null = null;
    const watch = (to: NodeJS.WriteStream): ((chunk: Buffer) => void) => {
      let tail = '';
      return (chunk) => {
        to.write(chunk);
        const lines = (tail + chunk.toString('latin1')).split('\n'); tail = lines.pop() ?? '';
        for (const line of lines) { const match = /^==> (.+?)\s*$/.exec(line); if (match) step = match[1]!; }
      };
    };
    child.stdout?.on('data', watch(process.stdout));
    child.stderr?.on('data', watch(process.stderr));
    child.once('error', (error) => { settled(); reject(error); });
    child.once('close', (code) => {
      settled();
      if (stopped) reject(new Error(`설치 스크립트를 멈췄습니다 (${stopped}). 빌드는 덜 끝났을 수 있습니다. 설치 폴더(${root})에서 ${command.display} 를 다시 실행합니다`));
      else resolve({ code: code ?? 1, step });
    });
  });
  if (child.pid === undefined) return ended;
  // On disk before the script may start, or it does not start: the gate sees stdin close without "go".
  try { writeFileSync(marker, JSON.stringify({ pid: child.pid, group, startedAt: new Date().toISOString() }), { mode: 0o600 }); }
  catch (error) {
    child.stdin?.end(); await ended.catch(() => undefined);
    throw new Error(`설치 기록(${marker})을 쓰지 못해 설치 스크립트를 시작하지 않았습니다. 체크아웃은 이미 옮겨졌을 수 있습니다: ${firstLine((error as Error).message)}`);
  }
  child.stdin?.end('go\n');
  try { return await ended; } finally { if (await endGroup(child.pid, group)) await rm(marker, { force: true }); }
}

// Once the gate has closed, whatever is left of its process group (macOS,
// Linux) is asked to end, then made to: a process under it that ignored a stop
// and closed its output outlives the gate unseen. True when nothing of it is
// left; otherwise the record stays and the next update waits for it. On
// Windows a stop already ends the whole tree by force (taskkill /T /F).
async function endGroup(pid: number, group: boolean): Promise<boolean> {
  if (!group) return true;
  const left = (): boolean => { try { process.kill(-pid, 0); return true; } catch { return false; } };
  for (const [signal, waitMs] of [['SIGTERM', 3_000], ['SIGKILL', 2_000]] as const) {
    if (!left()) return true;
    try { process.kill(-pid, signal); } catch { return true; }
    for (let waited = 0; waited < waitMs && left(); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !left();
}

// The install script a previous update left running, or null: its updater was
// killed outright, so nothing stopped the script, and its build goes on. On
// macOS and Linux the script's process group counts (npm and tsc outlive the
// shell); a pid the OS has since given to a newer process does not.
async function leftoverInstall(marker: string): Promise<number | null> {
  let value: { pid?: unknown; group?: unknown; startedAt?: unknown };
  try { value = JSON.parse(await readFile(marker, 'utf8')) as typeof value; } catch { return null; }
  const pid = typeof value.pid === 'number' && Number.isInteger(value.pid) && value.pid > 0 ? value.pid : null;
  if (!pid) return null;
  const running = (target: number): boolean => { try { process.kill(target, 0); return true; } catch { return false; } };
  if (!(value.group === true ? running(-pid) : running(pid))) return null;
  return startedBy(pid, value.startedAt) === false ? null : pid;
}

export type UpdateOutcome = 'current' | 'rebuilt' | 'updated';
export interface UpdateResult { outcome: UpdateOutcome; from: string; to: string; version: string }
export interface UpdateOptions { root: string; log?: (line: string) => void; env?: NodeJS.ProcessEnv; install?: (root: string, env: NodeJS.ProcessEnv) => Promise<InstallResult> }

export async function runUpdate(options: UpdateOptions): Promise<UpdateResult> {
  const { root } = options; const env = cleanEnv(options.env ?? process.env);
  const why = await notCheckout(root, env);
  if (why) throw new Error(`${why}. ${REPO_URL} 를 git clone 으로 받아 그 폴더에서 설치해야 teamai update 를 쓸 수 있습니다`);
  // One update of a checkout at a time, from its checks to the end of the
  // install: a second one's npm ci would take node_modules from under the
  // first one's build. The lock sits in the git directory, out of the tree.
  const gitDir = (await git(root, ['rev-parse', '--absolute-git-dir'], env)).out.trim();
  if (!gitDir) throw new Error(`설치 폴더 ${root} 의 git 디렉터리를 찾지 못했습니다`);
  let entered = false;
  const marker = join(gitDir, 'teamai-update.install.json');
  try { return await withFileLock(join(gitDir, 'teamai-update.lock'), () => { entered = true; return updateLocked(root, env, options, marker); }, 1_000); }
  catch (error) { if (!entered) throw new Error(`다른 teamai update 가 이 설치를 갱신하는 중입니다. 그것이 끝난 뒤 다시 실행합니다 (${firstLine((error as Error).message)})`); throw error; }
}

async function updateLocked(root: string, env: NodeJS.ProcessEnv, options: UpdateOptions, marker: string): Promise<UpdateResult> {
  const log = options.log ?? ((line: string) => console.log(line));
  const leftover = await leftoverInstall(marker);
  if (leftover) throw new Error(`앞선 teamai update 의 설치 스크립트(pid ${leftover})가 아직 돌고 있습니다. 아무것도 바꾸지 않았습니다. 그것이 끝난 뒤 다시 실행합니다`);
  const { remote, names } = await ourRemote(root, env);
  if (!remote) throw new Error(`${noRemoteText(names)}. 다른 원격에서는 받지 않으므로 아무것도 바꾸지 않았습니다. 추가하는 명령: ${addRemoteCommand(root, names)}`);
  // Everything that can refuse does so before anything is fetched or moved.
  const changes = await trackedChanges(root, env);
  if (changes.length) throw new Error(`설치 폴더에 커밋하지 않은 변경이 있어 갱신하지 않았습니다:\n${changes.map((line) => `  ${line}`).join('\n')}\n이 변경을 커밋하거나 다른 곳에 옮긴 뒤 다시 실행합니다`);
  const tools = missingTools(env);
  if (tools.length) throw new Error(missingMessage(tools));
  const head = await revParse(root, 'HEAD', env);
  if (!head) throw new Error(`설치 폴더 ${root} 의 HEAD 를 읽지 못했습니다`);

  log(`${REPO} main 을 받습니다 (원격 ${remote})`);
  // Into a ref of this run's own, never read back through FETCH_HEAD: another
  // fetch (`git fetch upstream` in another terminal) can rewrite that file
  // between the two steps, and its commit would pass as choa712/team-ai's.
  const ref = `refs/teamai-update/${process.pid}-${Date.now()}`;
  let latest: string | null = null; let fetched: Run;
  try {
    fetched = await git(root, ['fetch', '--no-tags', '--quiet', remote, `${BRANCH}:${ref}`], env, 'shown');
    if (fetched.code === 0) latest = await revParse(root, ref, env);
  } finally { await git(root, ['update-ref', '-d', ref], env).catch(() => undefined); }
  if (!latest) throw new Error(`${REPO} main 을 받지 못했습니다 (git fetch 종료 코드 ${fetched.code}). 위의 git 메시지를 봅니다. 아무것도 바꾸지 않았습니다`);

  let outcome: UpdateOutcome;
  if (head === latest || await isAncestor(root, latest, head, env)) {
    log(head === latest ? `이미 최신입니다 (${shortCommit(head)})` : `이 체크아웃(${shortCommit(head)})은 ${REPO} main(${shortCommit(latest)})보다 앞서 있어 옮기지 않습니다`);
    const build = await readBuildInfo(buildFile(root));
    if (builtAt(root, build, head)) { const version = await rootVersion(root); log(`빌드도 이 커밋입니다 (TeamAI ${version})`); return { outcome: 'current', from: head, to: head, version }; }
    log(`빌드가 이 커밋이 아닙니다 (빌드 ${buildText(build)}). 설치 스크립트로 다시 빌드합니다`);
    outcome = 'rebuilt';
  } else if (await isAncestor(root, head, latest, env)) {
    const branch = (await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD'], env)).out.trim();
    log(`${branch ? `${branch} 브랜치` : '분리된 HEAD'}를 ${shortCommit(head)} → ${shortCommit(latest)} 로 앞으로 옮깁니다`);
    // Untracked files git never overwrites; ignored ones it would by default, when main starts tracking their path.
    const args = branch ? ['merge', '--ff-only', '--no-overwrite-ignore', '--quiet', latest] : ['-c', 'advice.detachedHead=false', 'checkout', '--no-overwrite-ignore', '--quiet', '--detach', latest];
    const moved = await git(root, args, env, 'shown');
    if (moved.code !== 0 || await revParse(root, 'HEAD', env) !== latest) throw new Error(`${shortCommit(latest)} 로 옮기지 못했습니다 (git ${branch ? 'merge --ff-only' : 'checkout --detach'} 종료 코드 ${moved.code}). 위의 git 메시지를 봅니다. 빌드는 그대로입니다`);
    outcome = 'updated';
  } else {
    throw new Error(`이 체크아웃(${shortCommit(head)})과 ${REPO} main(${shortCommit(latest)})이 갈라져 있어 앞으로만 옮길 수 없습니다. 아무것도 바꾸지 않았습니다. 이 체크아웃에만 있는 커밋: git -C "${root}" log --oneline ${latest}..${head}`);
  }

  const command = installCommand(root, process.platform, env);
  log(`설치 스크립트를 실행합니다: ${command.display}`);
  const installed = options.install ? await options.install(root, env) : await runInstall(root, env, marker);
  if (installed.code !== 0) {
    const where = installed.step ? ` "${installed.step}" 단계에서` : '';
    const moved = outcome === 'updated' ? `체크아웃은 이미 ${shortCommit(latest)} 에 있고, ` : '';
    throw new Error(`설치 스크립트가${where} 실패했습니다 (종료 코드 ${installed.code}). ${moved}빌드는 덜 끝났을 수 있습니다: 스크립트는 node_modules 를 지우고 다시 받은 뒤(npm ci) dist 를 그 자리에서 다시 씁니다. 위 메시지의 원인을 고친 뒤 설치 폴더(${root})에서 ${command.display} 를 다시 실행합니다`);
  }
  const target = outcome === 'updated' ? latest : head;
  const version = await rootVersion(root);
  log(outcome === 'updated' ? `갱신했습니다: ${shortCommit(head)} → ${shortCommit(target)} (TeamAI ${version})` : `다시 빌드했습니다 (TeamAI ${version})`);
  return { outcome, from: head, to: target, version };
}
