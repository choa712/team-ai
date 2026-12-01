// `teamai update`, its doctor line and the build's version string. Every git
// here works on temporary repositories: no user or system git config (hooks,
// signing, url rewrites) and no location variable a hook running the tests may
// set reaches it. The "GitHub" these checkouts fetch from is a folder of bare
// repositories behind a stand-in ssh (core.sshCommand), so a remote URL is the
// real shape (git@github-fake:choa712/team-ai.git) and nothing goes over the
// network. The install script is a stand-in that writes the stamp.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { formatDoctorLine, runDoctor } from '../src/doctor.js';
import { INSTALL_GATE, installCommand, installRoot, isOurRemoteUrl, runUpdate, updateNotice, type InstallResult } from '../src/update.js';
import { formatVersion, readBuildInfo, SERVER_VERSION } from '../src/version.js';

const sandbox = await realpath(await mkdtemp(join(tmpdir(), 'teamai-update-')));
await writeFile(join(sandbox, 'gitconfig'), '');
Object.assign(process.env, { GIT_CONFIG_GLOBAL: join(sandbox, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid', TEAMAI_HOME: join(sandbox, 'teamai-home') });
for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX']) delete process.env[name];

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}
const short = (sha: string): string => sha.slice(0, 7);

let cases = 0;
async function fixture(owner = 'choa712') {
  const base = join(sandbox, `case-${++cases}`);
  const host = join(base, 'github');
  const bare = join(host, owner, 'team-ai.git');
  await mkdir(bare, { recursive: true }); git(bare, 'init', '-q', '--bare', '-b', 'main');
  const seed = join(base, 'seed'); await mkdir(seed); git(seed, 'init', '-q', '-b', 'main');
  await writeFile(join(seed, 'package.json'), JSON.stringify({ name: 'teamai-cli', version: '0.1.0' }));
  await writeFile(join(seed, '.gitignore'), 'dist/\n'); await writeFile(join(seed, 'a.txt'), 'one\n');
  git(seed, 'add', '.'); git(seed, 'commit', '-qm', 'one'); git(seed, 'push', '-q', bare, 'main');
  // A folder name with a space and Korean, as under a Windows profile.
  const root = join(base, '설치 폴더');
  git(base, 'clone', '-q', bare, root);
  // An ssh that serves the bare repositories under github/ to the git command it is given.
  const ssh = join(base, 'fake-ssh');
  await writeFile(ssh, ['#!/bin/sh', 'for last; do :; done', 'eval "set -- $last"', `cd '${host}' || exit 1`, 'exec git upload-pack "$2"', ''].join('\n')); await chmod(ssh, 0o755);
  git(root, 'config', 'core.sshCommand', ssh); git(root, 'config', 'ssh.variant', 'simple');
  git(root, 'remote', 'set-url', 'origin', `git@github-fake:${owner}/team-ai.git`);
  const publish = async (text: string): Promise<string> => { await writeFile(join(seed, 'a.txt'), `${text}\n`); git(seed, 'commit', '-qam', text); git(seed, 'push', '-q', bare, 'main'); return git(seed, 'rev-parse', 'HEAD'); };
  return { base, host, root, seed, publish, head: (): string => git(root, 'rev-parse', 'HEAD') };
}

// The install script's stand-in: what install.sh leaves behind (a build and its stamp), and a record that it ran.
function fakeInstall(calls: string[], result: Partial<InstallResult> = {}) {
  return async (root: string): Promise<InstallResult> => {
    calls.push(root);
    await mkdir(join(root, 'dist', 'src'), { recursive: true }); await writeFile(join(root, 'dist', 'src', 'cli.js'), '');
    await writeFile(join(root, 'dist', 'build-info.json'), JSON.stringify({ commit: git(root, 'rev-parse', 'HEAD'), dirty: false }));
    return { code: 0, step: null, ...result };
  };
}
async function update(root: string, calls: string[], extra: Partial<Parameters<typeof runUpdate>[0]> = {}): Promise<{ result: Awaited<ReturnType<typeof runUpdate>>; out: string[] }> {
  const out: string[] = [];
  const result = await runUpdate({ root, log: (line) => out.push(line), install: fakeInstall(calls), ...extra });
  return { result, out };
}
// Everything a refused or read-only run must leave as it was: the commit, every ref, FETCH_HEAD and the files.
const snapshot = async (root: string): Promise<string> => [git(root, 'rev-parse', 'HEAD'), git(root, 'for-each-ref'), existsSync(join(root, '.git', 'FETCH_HEAD')) ? await readFile(join(root, '.git', 'FETCH_HEAD'), 'utf8') : 'no FETCH_HEAD', git(root, 'status', '--porcelain')].join('\n');

test('up to date: says so, and runs the install only when the build is not of this commit', async () => {
  const f = await fixture(); const calls: string[] = []; const head = f.head();
  await writeFile(join(f.root, 'notes.txt'), 'untracked files do not block an update\n');
  const first = await update(f.root, calls);
  assert.equal(first.result.outcome, 'rebuilt'); assert.equal(calls.length, 1); assert.equal(f.head(), head);
  assert.ok(first.out.includes(`이미 최신입니다 (${short(head)})`), first.out.join('\n'));
  assert.match(first.out.join('\n'), /빌드가 이 커밋이 아닙니다 \(빌드 기록 없음\)/);
  const second = await update(f.root, calls);
  assert.equal(second.result.outcome, 'current'); assert.equal(calls.length, 1);
  assert.ok(second.out.includes(`빌드도 이 커밋입니다 (TeamAI 0.1.0+${short(head)})`), second.out.join('\n'));
});

test('behind: moves the branch forward only, then runs the install script', async () => {
  const f = await fixture(); const calls: string[] = []; const old = f.head();
  const next = await f.publish('two');
  const { result, out } = await update(f.root, calls);
  assert.deepEqual([result.outcome, result.from, result.to, result.version], ['updated', old, next, `0.1.0+${short(next)}`]);
  assert.equal(f.head(), next); assert.equal(git(f.root, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.deepEqual(calls, [f.root]);
  // Fetched into a ref of the run's own (not read back from FETCH_HEAD, which another fetch can rewrite), removed after.
  assert.equal(git(f.root, 'for-each-ref', 'refs/teamai-update'), '');
  assert.ok(out.includes(`main 브랜치를 ${short(old)} → ${short(next)} 로 앞으로 옮깁니다`), out.join('\n'));
  assert.ok(out.includes(`갱신했습니다: ${short(old)} → ${short(next)} (TeamAI 0.1.0+${short(next)})`), out.join('\n'));
  assert.equal(await readFile(join(f.root, 'a.txt'), 'utf8'), 'two\n');
});

test('a detached HEAD moves forward and stays detached', async () => {
  const f = await fixture(); const calls: string[] = [];
  git(f.root, 'checkout', '-q', '--detach');
  const next = await f.publish('two');
  assert.equal((await update(f.root, calls)).result.outcome, 'updated');
  assert.equal(f.head(), next);
  assert.notEqual(spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: f.root }).status, 0);
});

test('uncommitted changes to tracked files: refused with the files named, before anything is fetched', async () => {
  const f = await fixture(); const calls: string[] = [];
  await f.publish('two'); await writeFile(join(f.root, 'a.txt'), 'a local edit\n');
  const before = await snapshot(f.root);
  await assert.rejects(update(f.root, calls), (error: Error) => /커밋하지 않은 변경이 있어 갱신하지 않았습니다/.test(error.message) && / M a\.txt/.test(error.message));
  assert.equal(await snapshot(f.root), before); assert.equal(calls.length, 0);
  assert.equal(existsSync(join(f.root, '.git', 'FETCH_HEAD')), false);
});

test('an ignored local file that main starts tracking is not overwritten: the move stops, on a branch or detached', async () => {
  for (const detached of [false, true]) {
    const f = await fixture(); const calls: string[] = [];
    if (detached) git(f.root, 'checkout', '-q', '--detach');
    await mkdir(join(f.root, 'dist'), { recursive: true }); await writeFile(join(f.root, 'dist', 'notes.txt'), 'local only\n');
    await mkdir(join(f.seed, 'dist'), { recursive: true }); await writeFile(join(f.seed, 'dist', 'notes.txt'), 'from main\n');
    git(f.seed, 'add', '-f', 'dist/notes.txt'); git(f.seed, 'commit', '-qm', 'track dist/notes.txt'); git(f.seed, 'push', '-q', join(f.host, 'choa712', 'team-ai.git'), 'main');
    const head = f.head();
    await assert.rejects(update(f.root, calls), /로 옮기지 못했습니다 \(git (merge --ff-only|checkout --detach) 종료 코드 [1-9][0-9]*\)/);
    assert.equal(await readFile(join(f.root, 'dist', 'notes.txt'), 'utf8'), 'local only\n', detached ? 'detached' : 'branch');
    assert.equal(f.head(), head); assert.equal(calls.length, 0);
  }
});

test('a checkout that cannot move forward (its own commits): refused, nothing changed', async () => {
  const f = await fixture(); const calls: string[] = [];
  await writeFile(join(f.root, 'b.txt'), 'local\n'); git(f.root, 'add', 'b.txt'); git(f.root, 'commit', '-qm', 'local');
  const local = f.head(); await f.publish('two');
  await assert.rejects(update(f.root, calls), /갈라져 있어 앞으로만 옮길 수 없습니다\. 아무것도 바꾸지 않았습니다/);
  assert.equal(f.head(), local); assert.equal(calls.length, 0);
  assert.equal(git(f.root, 'status', '--porcelain'), '');
});

test('the remote must be choa712/team-ai: soulduse alone is refused with the command to add it, and never fetched', async () => {
  const f = await fixture('soulduse'); const calls: string[] = [];
  await f.publish('two'); const before = await snapshot(f.root);
  await assert.rejects(update(f.root, calls), (error: Error) => error.message.includes('이 체크아웃에 choa712/team-ai 원격이 없습니다 (있는 원격: origin)')
    && error.message.includes(`추가하는 명령: git -C "${f.root}" remote add choa712 https://github.com/choa712/team-ai.git`));
  assert.equal(await snapshot(f.root), before); assert.equal(calls.length, 0);
  assert.equal(existsSync(join(f.root, '.git', 'FETCH_HEAD')), false);
});

test('with soulduse as origin and choa712 under another name, only the choa712 remote is fetched', async () => {
  const f = await fixture('choa712'); const calls: string[] = [];
  const upstream = join(f.host, 'soulduse', 'team-ai.git'); await mkdir(upstream, { recursive: true });
  git(f.base, 'clone', '-q', '--bare', join(f.host, 'choa712', 'team-ai.git'), upstream);
  git(f.root, 'remote', 'rename', 'origin', 'fork');
  git(f.root, 'remote', 'add', 'origin', 'git@github-fake:soulduse/team-ai.git');
  const next = await f.publish('two');
  assert.equal((await update(f.root, calls)).result.outcome, 'updated');
  assert.equal(f.head(), next);
  assert.match(await readFile(join(f.root, '.git', 'FETCH_HEAD'), 'utf8'), /branch 'main' of github-fake:choa712\/team-ai\n$/);
  assert.equal(git(f.root, 'for-each-ref', 'refs/remotes/origin'), '');
});

test('a url rewrite that sends the choa712 URL to another repository is not taken as choa712/team-ai', async () => {
  const f = await fixture(); const calls: string[] = [];
  const other = join(f.host, 'soulduse', 'team-ai.git'); await mkdir(other, { recursive: true });
  git(f.base, 'clone', '-q', '--bare', join(f.host, 'choa712', 'team-ai.git'), other);
  git(f.root, 'config', 'url.git@github-fake:soulduse/.insteadOf', 'git@github-fake:choa712/');
  const before = await snapshot(f.root);
  await assert.rejects(update(f.root, calls), /이 체크아웃에 choa712\/team-ai 원격이 없습니다 \(있는 원격: origin\)/);
  assert.match(formatDoctorLine((await updateNotice(f.root))[0]!), /choa712\/team-ai 원격이 없습니다/);
  assert.equal(await snapshot(f.root), before); assert.equal(calls.length, 0);
});

test('one update of a checkout at a time: a second one while the first installs is refused and changes nothing', async () => {
  const f = await fixture(); const calls: string[] = []; const next = await f.publish('two');
  let installing = false; let finish!: () => void; const slow = new Promise<void>((resolve) => { finish = resolve; });
  const first = runUpdate({ root: f.root, log: () => {}, install: async (root) => { installing = true; await slow; return fakeInstall(calls)(root); } });
  for (let waited = 0; !installing && waited < 10_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(installing);
  const before = await snapshot(f.root);
  await assert.rejects(update(f.root, calls), /^Error: 다른 teamai update 가 이 설치를 갱신하는 중입니다\. 그것이 끝난 뒤 다시 실행합니다/);
  assert.equal(await snapshot(f.root), before);
  finish();
  assert.equal((await first).outcome, 'updated'); assert.equal(f.head(), next); assert.deepEqual(calls, [f.root]);
  // Released: the next one runs.
  assert.equal((await update(f.root, calls)).result.outcome, 'current');
});

test('a stop while the install script runs ends its whole tree, and the update holds its lock until then', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture(); const calls: string[] = [];
  // The real runner, with an install script that starts a build-like child and waits for it.
  await mkdir(join(f.root, 'scripts'));
  await writeFile(join(f.root, 'scripts', 'install.sh'), '#!/bin/sh\necho "==> Building"\nsleep 30 &\necho $! > ../build.pid.tmp && mv ../build.pid.tmp ../build.pid\nwait\n');
  const before = process.listenerCount('SIGTERM');
  const running = runUpdate({ root: f.root, log: () => {} });
  const pidFile = join(f.base, 'build.pid');
  for (let waited = 0; !existsSync(pidFile) && waited < 10_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  const pid = Number((await readFile(pidFile, 'utf8')).trim());
  // While it builds, a second update is refused: the lock is held.
  await assert.rejects(update(f.root, calls), /다른 teamai update 가 이 설치를 갱신하는 중입니다/);
  // What a SIGTERM sent to this process does: the build ends now, not when it would have finished.
  const stoppedAt = Date.now();
  process.emit('SIGTERM', 'SIGTERM');
  await assert.rejects(running, /설치 스크립트를 멈췄습니다 \(SIGTERM\)\. 빌드는 덜 끝났을 수 있습니다/);
  assert.ok(Date.now() - stoppedAt < 10_000, `the stop took ${Date.now() - stoppedAt} ms`);
  const alive = (): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  for (let waited = 0; waited < 3_000 && alive(); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(alive(), false, 'the build under the script was left running');
  assert.equal(process.listenerCount('SIGTERM'), before);
  // Ended, and the lock with it: the next update runs.
  assert.equal(existsSync(join(git(f.root, 'rev-parse', '--absolute-git-dir'), 'teamai-update.install.json')), false);
  assert.equal((await update(f.root, calls)).result.outcome, 'rebuilt');
});

test('a process under the install script that ignores a stop is ended too, with or without the pipes, stopped or finished', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture(); const calls: string[] = [];
  await mkdir(join(f.root, 'scripts'));
  const survivor = join(f.base, 'survivor.pid');
  const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const settle = async (pid: number): Promise<boolean> => { for (let waited = 0; waited < 3_000 && alive(pid); waited += 50) await new Promise((resolve) => setTimeout(resolve, 50)); return alive(pid); };
  // A child that ignores SIGTERM and lets go of the pipes, as a build step could.
  const script = (tail: string): string => `#!/bin/sh\nsh -c 'trap "" TERM; exec >/dev/null 2>&1; echo $$ > ../survivor.tmp; mv ../survivor.tmp ../survivor.pid; exec sleep 60' &\n${tail}\n`;
  // Stopped while it runs.
  await writeFile(join(f.root, 'scripts', 'install.sh'), script('sleep 30'));
  const running = runUpdate({ root: f.root, log: () => {} });
  for (let waited = 0; !existsSync(survivor) && waited < 10_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  const first = Number((await readFile(survivor, 'utf8')).trim()); await rm(survivor);
  process.emit('SIGTERM', 'SIGTERM');
  await assert.rejects(running, /설치 스크립트를 멈췄습니다 \(SIGTERM\)/);
  assert.equal(await settle(first), false, 'the process that ignored the stop was left running');
  // One that ignores the stop and keeps the pipes: the stop is forced, and the update returns.
  await writeFile(join(f.root, 'scripts', 'install.sh'), "#!/bin/sh\nsh -c 'trap \"\" TERM; echo $$ > ../survivor.tmp; mv ../survivor.tmp ../survivor.pid; exec sleep 60' &\nsleep 30\n");
  const holding = runUpdate({ root: f.root, log: () => {} });
  for (let waited = 0; !existsSync(survivor) && waited < 10_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  const pipeHolder = Number((await readFile(survivor, 'utf8')).trim()); await rm(survivor);
  const stoppedAt = Date.now();
  process.emit('SIGTERM', 'SIGTERM');
  await assert.rejects(holding, /설치 스크립트를 멈췄습니다 \(SIGTERM\)/);
  assert.ok(Date.now() - stoppedAt < 10_000, `the stop took ${Date.now() - stoppedAt} ms`);
  assert.equal(await settle(pipeHolder), false);
  // Finished normally, a straggler left behind: ended as well before the lock goes.
  await writeFile(join(f.root, 'scripts', 'install.sh'), script('while [ ! -f ../survivor.pid ]; do sleep 0.05; done'));
  assert.equal((await runUpdate({ root: f.root, log: () => {} })).outcome, 'rebuilt');
  const second = Number((await readFile(survivor, 'utf8')).trim());
  assert.equal(await settle(second), false, 'a straggler outlived the install');
  assert.equal(existsSync(join(git(f.root, 'rev-parse', '--absolute-git-dir'), 'teamai-update.install.json')), false);
  assert.equal(calls.length, 0);
});

test('an install script left running by an updater killed outright keeps the next update out until it ends', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture(); const calls: string[] = []; await f.publish('two');
  // What runInstall leaves when its process gets SIGKILL: the marker, and the script's group still building.
  const build = spawn('sleep', ['30'], { stdio: 'ignore', detached: true });
  try {
    await new Promise((resolve) => build.once('spawn', resolve));
    const marker = join(git(f.root, 'rev-parse', '--absolute-git-dir'), 'teamai-update.install.json');
    await writeFile(marker, JSON.stringify({ pid: build.pid, group: true, startedAt: new Date().toISOString() }));
    const before = await snapshot(f.root);
    await assert.rejects(update(f.root, calls), new RegExp(`^Error: 앞선 teamai update 의 설치 스크립트\\(pid ${build.pid}\\)가 아직 돌고 있습니다\\. 아무것도 바꾸지 않았습니다`));
    assert.equal(await snapshot(f.root), before); assert.equal(calls.length, 0);
    // Ended: the marker it left counts for nothing.
    process.kill(-build.pid!, 'SIGTERM'); await new Promise((resolve) => build.once('exit', resolve));
    assert.equal((await update(f.root, calls)).result.outcome, 'updated');
  } finally { try { process.kill(-build.pid!, 'SIGKILL'); } catch { /* ended */ } }
});

test('the install gate runs the script only on "go", and ends without running it when stdin closes first', { skip: process.platform === 'win32' }, async () => {
  const dir = join(sandbox, 'gate'); await mkdir(dir, { recursive: true });
  const gate = (input: string | null, script: string): Promise<number | null> => new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', INSTALL_GATE, '/bin/sh', '-c', script], { cwd: dir, stdio: ['pipe', 'ignore', 'ignore'] });
    child.once('exit', resolve);
    if (input === null) child.stdin.end(); else child.stdin.end(input);
  });
  assert.equal(await gate(null, 'echo ran > closed.txt'), 1); assert.equal(existsSync(join(dir, 'closed.txt')), false);
  assert.equal(await gate('stop\n', 'echo ran > other.txt'), 1); assert.equal(existsSync(join(dir, 'other.txt')), false);
  assert.equal(await gate('go\n', 'echo ran > go.txt; exit 3'), 3); assert.equal(await readFile(join(dir, 'go.txt'), 'utf8'), 'ran\n');
});

test('an install record that cannot be written: the script does not start', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture(); const calls: string[] = [];
  await mkdir(join(f.root, 'scripts'));
  await writeFile(join(f.root, 'scripts', 'install.sh'), '#!/bin/sh\necho ran > ../ran.txt\n');
  // A folder where the record goes: writing it fails.
  await mkdir(join(git(f.root, 'rev-parse', '--absolute-git-dir'), 'teamai-update.install.json'));
  await assert.rejects(runUpdate({ root: f.root, log: () => {} }), /설치 기록\(.*teamai-update\.install\.json\)을 쓰지 못해 설치 스크립트를 시작하지 않았습니다/);
  assert.equal(existsSync(join(f.base, 'ran.txt')), false);
  assert.equal(calls.length, 0);
});

test('the install script failing is reported with its step and how to run it again', async () => {
  const f = await fixture(); const calls: string[] = []; const next = await f.publish('two');
  const out: string[] = [];
  await assert.rejects(runUpdate({ root: f.root, log: (line) => out.push(line), install: fakeInstall(calls, { code: 2, step: 'Building' }) }), (error: Error) =>
    error.message.includes(`설치 스크립트가 "Building" 단계에서 실패했습니다 (종료 코드 2). 체크아웃은 이미 ${short(next)} 에 있고`) && error.message.includes('./scripts/install.sh --no-shell 를 다시 실행합니다'));
  assert.ok(out.includes('설치 스크립트를 실행합니다: ./scripts/install.sh --no-shell'));
});

test('git, node, npm or bash missing from PATH: named, before anything is fetched or moved', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture(); const calls: string[] = []; await f.publish('two');
  const gitPath = spawnSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  const onlyGit = join(f.base, 'only-git'); await mkdir(onlyGit);
  await writeFile(join(onlyGit, 'git'), `#!/bin/sh\nexec "${gitPath}" "$@"\n`); await chmod(join(onlyGit, 'git'), 0o755);
  const before = await snapshot(f.root);
  await assert.rejects(update(f.root, calls, { env: { ...process.env, PATH: onlyGit } }), /^Error: node, npm, bash 명령을 찾지 못했습니다 \(PATH 에 없습니다\)\. Node\.js 20 이상을 설치한 뒤 새 터미널에서/);
  const empty = join(f.base, 'empty'); await mkdir(empty);
  await assert.rejects(update(f.root, calls, { env: { ...process.env, PATH: empty } }), /git 명령을 찾지 못했습니다 \(PATH 에 없습니다\)\. Git을 설치한 뒤/);
  assert.equal(await snapshot(f.root), before); assert.equal(calls.length, 0);
});

test('update --check and doctor: one line on what is newer, and nothing changes', async () => {
  const f = await fixture(); const calls: string[] = [];
  await update(f.root, calls); const built = f.head();
  const lines = async (): Promise<string[]> => (await updateNotice(f.root)).map(formatDoctorLine);
  assert.deepEqual(await lines(), [`[정상] 업데이트: choa712/team-ai main 과 같은 커밋입니다 (${short(built)})`]);
  const next = await f.publish('two'); let before = await snapshot(f.root);
  assert.deepEqual(await lines(), [`[안내] 업데이트: 새 판이 있습니다 (지금 ${short(built)}, 새 판 ${short(next)}). 고칠 명령: teamai update`]);
  assert.equal(await snapshot(f.root), before);
  // A tracked change is said too: update would refuse it.
  await writeFile(join(f.root, 'a.txt'), 'edit\n');
  assert.equal((await lines())[1], '[안내] 업데이트: 커밋하지 않은 변경이 있어 teamai update 가 거절합니다 (a.txt). 할 일: 그 변경을 커밋하거나 다른 곳에 옮깁니다');
  git(f.root, 'checkout', '--', 'a.txt');
  // A pull without the install script: the checkout is current, the build is not.
  git(f.root, 'pull', '-q', '--ff-only'); before = await snapshot(f.root);
  assert.deepEqual(await lines(), [`[안내] 업데이트: 빌드가 받아 둔 커밋(${short(next)})과 다릅니다 (빌드 ${short(built)}). 고칠 명령: teamai update`]);
  assert.equal(await snapshot(f.root), before);
  // Offline: one neutral line, never a problem.
  git(f.root, 'config', 'core.sshCommand', 'false');
  assert.deepEqual(await lines(), ['[안내] 업데이트: choa712/team-ai main 에 새 커밋이 있는지 확인하지 못했습니다 (원격 origin 에 닿지 못했습니다)']);
  // Doctor carries the same line; it stays read-only and does not make doctor fail.
  const doctor = (await runDoctor({ installRoot: f.root, readHost: () => Promise.reject(new Error('no host')) })).filter((line) => line.area === '업데이트');
  assert.deepEqual(doctor.map((line) => line.level), ['info']);
  assert.equal(await snapshot(f.root), before);
});

test('doctor: a remote that never answers is cut at the timeout, the ssh under git with it', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture();
  git(f.root, 'remote', 'set-url', 'origin', 'ssh://git@example.invalid/choa712/team-ai.git');
  // An ssh that records its pid and then hangs, as one waiting on a passphrase or a dead route would.
  const pidFile = join(f.base, 'ssh.pid'); const ssh = join(f.base, 'hanging-ssh');
  await writeFile(ssh, `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`); await chmod(ssh, 0o755);
  const started = Date.now();
  const lines = (await updateNotice(f.root, { timeoutMs: 1_000, env: { ...process.env, GIT_SSH_COMMAND: ssh } })).map(formatDoctorLine);
  assert.ok(Date.now() - started < 10_000);
  assert.deepEqual(lines, ['[안내] 업데이트: choa712/team-ai main 에 새 커밋이 있는지 확인하지 못했습니다 (원격 origin 에 닿지 못했습니다)']);
  const pid = Number((await readFile(pidFile, 'utf8')).trim());
  for (let waited = 0; waited < 3_000 && (() => { try { process.kill(pid, 0); return true; } catch { return false; } })(); waited += 50) await new Promise((r) => setTimeout(r, 50));
  assert.throws(() => process.kill(pid, 0), 'the hanging ssh was left running');
  // A process that left git's group (a session of its own) still holding the output: the answer comes at the limit anyway.
  await writeFile(ssh, '#!/bin/sh\nperl -MPOSIX -e "setsid(); sleep 15" &\nexec sleep 60\n');
  const again = Date.now();
  assert.equal((await updateNotice(f.root, { timeoutMs: 1_000, env: { ...process.env, GIT_SSH_COMMAND: ssh } })).length, 1);
  assert.ok(Date.now() - again < 8_000, `${Date.now() - again} ms`);
  // An ssh that ignores SIGTERM: forced shortly after, so repeated doctor runs leave nothing behind.
  await writeFile(ssh, `#!/bin/sh\ntrap "" TERM\necho $$ > "${pidFile}"\nexec sleep 60\n`);
  await updateNotice(f.root, { timeoutMs: 1_000, env: { ...process.env, GIT_SSH_COMMAND: ssh } });
  const stubborn = Number((await readFile(pidFile, 'utf8')).trim());
  for (let waited = 0; waited < 5_000 && (() => { try { process.kill(stubborn, 0); return true; } catch { return false; } })(); waited += 50) await new Promise((r) => setTimeout(r, 50));
  assert.throws(() => process.kill(stubborn, 0), 'an ssh that ignored SIGTERM was left running');
});

test('doctor asks with every prompt shut: no terminal, and git and ssh askpass windows answer empty', { skip: process.platform === 'win32' }, async () => {
  const f = await fixture();
  git(f.root, 'remote', 'set-url', 'origin', 'ssh://git@example.invalid/choa712/team-ai.git');
  const seen = join(f.base, 'ssh-env'); const ssh = join(f.base, 'env-ssh');
  await writeFile(ssh, `#!/bin/sh\nprintf '%s|%s|%s|%s|' "$GIT_TERMINAL_PROMPT" "$GIT_ASKPASS" "$SSH_ASKPASS" "$SSH_ASKPASS_REQUIRE" > "${seen}"\n( : < /dev/tty ) 2>/dev/null && echo tty >> "${seen}" || echo no-tty >> "${seen}"\nexit 255\n`); await chmod(ssh, 0o755);
  await updateNotice(f.root, { env: { ...process.env, GIT_SSH_COMMAND: ssh, DISPLAY: ':0', SSH_ASKPASS: '/usr/bin/some-askpass', GIT_ASKPASS: '/usr/bin/some-askpass' } });
  assert.equal((await readFile(seen, 'utf8')).trim(), '0|echo|echo|never|no-tty');
});

test('doctor and update need a checkout of choa712/team-ai', async () => {
  const f = await fixture('soulduse');
  assert.deepEqual((await updateNotice(f.root)).map(formatDoctorLine), [`[안내] 업데이트: 이 체크아웃에 choa712/team-ai 원격이 없습니다 (있는 원격: origin). 새 커밋을 확인하지 못했습니다. 고칠 명령: git -C "${f.root}" remote add choa712 https://github.com/choa712/team-ai.git`]);
  const plain = join(f.base, 'plain'); await mkdir(plain);
  assert.match(formatDoctorLine((await updateNotice(plain))[0]!), /^\[안내\] 업데이트: 설치 폴더 .* 를 git 체크아웃으로 쓸 수 없습니다 \(/);
  await assert.rejects(update(plain, []), /git 체크아웃으로 쓸 수 없습니다.*git clone 으로 받아/);
  // A folder inside another checkout is not a checkout of its own.
  const inner = join(f.root, 'inner'); await mkdir(inner);
  await assert.rejects(update(inner, []), /다른 저장소 안에 있는 폴더입니다/);
});

test('the install root is the checkout a dist/src build runs from; a source run has none', async () => {
  const f = await fixture();
  const file = join(f.root, 'dist', 'src', 'cli.js'); await mkdir(join(f.root, 'dist', 'src'), { recursive: true }); await writeFile(file, '');
  assert.equal(await installRoot(pathToFileURL(file).href), f.root);
  assert.equal(await installRoot(new URL('../src/update.ts', import.meta.url).href), null);
  await writeFile(join(f.root, 'package.json'), JSON.stringify({ name: 'something-else' }));
  assert.equal(await installRoot(pathToFileURL(file).href), null);
});

test('which remote URLs are choa712/team-ai', () => {
  for (const url of ['https://github.com/choa712/team-ai.git', 'https://github.com/choa712/team-ai', 'https://github.com/Choa712/Team-AI.git/', 'git@github.com:choa712/team-ai.git', 'git@github-choa712:choa712/team-ai.git', 'ssh://git@github.com/choa712/team-ai.git', 'ssh://git@github.com:22/choa712/team-ai', 'https://user@github.com/choa712/team-ai.git']) assert.equal(isOurRemoteUrl(url), true, url);
  for (const url of ['https://github.com/soulduse/team-ai.git', 'https://github.com/xchoa712/team-ai.git', 'https://github.com/choa712/team-ai-other.git', 'https://evil.example/x/choa712/team-ai.git', 'http://github.com/choa712/team-ai.git', 'git://github.com/choa712/team-ai.git', '/srv/git/choa712/team-ai.git', 'file:///srv/choa712/team-ai.git', 'C:choa712/team-ai', '../choa712/team-ai.git']) assert.equal(isOurRemoteUrl(url), false, url);
});

test('the install command: an argument list, the folder as one argument whatever its characters', async () => {
  const root = 'C:\\Users\\홍 길동\\team ai';
  const windows = installCommand(root, 'win32', { SystemRoot: 'C:\\Windows' });
  assert.deepEqual(windows, { file: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', 'C:\\Users\\홍 길동\\team ai\\scripts\\install.ps1'], display: 'scripts\\install.cmd' });
  // An install that went to its own folder (-UserBin) goes there again.
  const userBin = join(sandbox, 'user-bin'); await mkdir(userBin, { recursive: true }); await writeFile(join(userBin, 'teamai.cmd'), '');
  assert.deepEqual(installCommand(root, 'win32', { SystemRoot: 'C:\\Windows', TEAMAI_BIN_DIR: userBin }).args.slice(-1), ['-UserBin']);
  assert.deepEqual(installCommand('/Users/홍 길동/team ai', 'darwin', {}), { file: 'bash', args: ['/Users/홍 길동/team ai/scripts/install.sh', '--no-shell'], display: './scripts/install.sh --no-shell' });
});

test('the version names the build: package version and commit, in the shape TeamAI Cloud takes', async () => {
  const commit = `7b2d0f6${'0'.repeat(33)}`;
  // routes/collectors.ts, routes/announce.ts and report/schema.ts all take this pattern.
  assert.equal(SERVER_VERSION.source, '^[0-9A-Za-z.+-]{1,32}$');
  for (const [version, dirty, expected] of [['0.1.0', false, '0.1.0+7b2d0f6'], ['0.1.0', true, '0.1.0+7b2d0f6.dirty'], ['1.0.0+meta', false, '1.0.0+meta.7b2d0f6'], ['1.2.3-beta.10000000000000000', false, '1.2.3-beta.10000000000000000']] as const) {
    const formatted = formatVersion(version, { commit, dirty });
    assert.equal(formatted, expected); assert.match(formatted, SERVER_VERSION);
  }
  assert.equal(formatVersion('0.1.0', null), '0.1.0');
  const file = join(sandbox, 'build-info.json');
  await writeFile(file, JSON.stringify({ commit, dirty: false })); assert.deepEqual(await readBuildInfo(file), { commit, dirty: false });
  await writeFile(file, JSON.stringify({ commit: 'not-a-commit' })); assert.equal(await readBuildInfo(file), null);
  assert.equal(await readBuildInfo(join(sandbox, 'missing.json')), null);
  // A source run has no stamp: the package version alone. `update` there has no install to move.
  const repo = fileURLToPath(new URL('..', import.meta.url)); const cli = join(repo, 'src', 'cli.ts');
  const run = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', cli, ...args], { cwd: repo, encoding: 'utf8' });
  const version = run('--version');
  assert.equal(version.status, 0, version.stderr); assert.equal(version.stdout.trim(), JSON.parse(await readFile(join(repo, 'package.json'), 'utf8')).version);
  const refused = run('update');
  assert.equal(refused.status, 1); assert.match(refused.stderr, /teamai: 이 teamai 는 설치 폴더의 빌드\(dist\/src\)에서 실행되지 않아/);
});
