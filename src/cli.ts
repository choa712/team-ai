#!/usr/bin/env node
import './threadpool.js';
import { spawn, spawnSync } from 'node:child_process';
import { chmod, mkdir, open, readFile, rm, writeFile, lstat, symlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { connect } from 'node:net';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { importAuth, login } from './auth.js';
import { captureDashboard } from './capture.js';
import { bindCodexApp, codexAppStatus, unbindCodexApp } from './codex-app.js';
import { refreshErrorKind, resetTicketsNote } from './frame.js';
import { relayedCodexConfig } from './codex-config.js';
import { billingNotice, launchCommand } from './launch.js';
import { isRedactLevel } from './redact.js';
import { autostartOff, autostartOn, autostartStatus, setupAutostart } from './autostart.js';
import { buildUsageReport, formatUsageTable, type UsageReport } from './usage.js';
import { cloudStatus, linkCloud, loadCloud, markCloudRun, reportCloud, runCloudLoop, setupCloud, unlinkCloud } from './cloud.js';
import { uploadLogin } from './managed-logins.js';
import { checkInstall, formatDoctorLine, runDoctor, fixDoctor } from './doctor.js';
import { hasServableAccount, ownsServerPid, recordedServerPid, releaseServerFile, runServer, runningPid } from './runtime.js';
import { dataDir, loadConfig, loadCredentials, loadState, paths, providerPort, saveConfig, upsertAccount, withConfigLock } from './storage.js';
import { legacyKey } from './rekey.js';
import { recordedSupervisorPid, reportingPid, runSupervisor } from './supervisor.js';
import { runTui } from './tui.js';
import { resolveInvocation } from './invocation.js';
import { restartStale } from './restart.js';
import { installRoot, NOT_INSTALLED, runUpdate, updateNotice } from './update.js';
import { packageVersion } from './version.js';
import { PROVIDER_IDS, type ProviderId, type TeamAIConfig } from './types.js';

const invocation = resolveInvocation(process.argv[1], process.argv.slice(2));
const [command = 'help', ...args] = invocation;

function provider(value?: string): ProviderId { const id = PROVIDER_IDS.find((x) => x === value); if (!id) throw new Error(`Provider must be ${PROVIDER_IDS.join(', ')}`); return id; }
function flag(name: string): string | undefined { const index = args.indexOf(name); return index >= 0 ? args[index + 1] : undefined; }
function hasFlag(name: string): boolean { return args.includes(name); }
// Arguments that are not flags, skipping the value of a flag that takes one.
function positional(valueFlags: string[] = []): string[] { return args.filter((arg, i) => !arg.startsWith('--') && !valueFlags.includes(args[i - 1] ?? '')); }

async function main(): Promise<void> {
  switch (command) {
    case 'login': { const named = positional()[0]; const id = named ? provider(named) : await selectProvider('Login provider'); const result = await login(id); const account = await upsertAccount(id, result.label, result.credential, { personal: hasFlag('--private') }); console.log(`Added ${id} account: ${account.label}${account.ownership === 'personal' ? ' (personal)' : ''}`); break; }
    case 'import': { const id = provider(positional(['--from'])[0]); const results = await importAuth(id, flag('--from')); if (hasFlag('--dry-run')) { console.log(`Would import ${results.length} ${id} account(s); source and TeamAI state unchanged`); break; } for (const result of results) { const account = await upsertAccount(id, result.label, result.credential, { personal: hasFlag('--private') }); console.log(`Imported ${id} account: ${account.label}${account.ownership === 'personal' ? ' (personal)' : ''}`); } break; }
    case 'ownership': await ownership(); break;
    case 'cloud': await cloud(args[0]); break;
    case 'setup': await setup(); break;
    case 'autostart': await autostart(args[0]); break;
    case 'doctor': await doctor(); break;
    case 'update': await update(); break;
    case 'version': case '--version': console.log(await packageVersion()); break;
    case 'accounts': await accounts(args[0] ? provider(args[0]) : undefined); break;
    case 'enable': await toggle(true); break;
    case 'disable': await toggle(false); break;
    case 'priority': await priority(); break;
    case 'fable-only': await fableOnly(); break;
    case 'server': await runServer(); break;
    case 'supervise': {
      // --teamai-home: the data folder Windows' sign-in task or macOS' login item names, as TEAMAI_HOME would; the server it starts inherits it.
      const home = flag('--teamai-home'); if (hasFlag('--teamai-home') && (!home || home.startsWith('--'))) throw new Error('Usage: teamai supervise [--keep-relay] [--teamai-home DIR]');
      if (home) process.env.TEAMAI_HOME = home;
      await runSupervisor(fileURLToPath(import.meta.url), { keepRelay: hasFlag('--keep-relay') }); break;
    }
    case 'codex-app': await codexApp(args[0]); break;
    case 'start': await ensureServerForDashboard(); await runTui(); break;
    case 'status': await status(); break;
    case 'usage': await usage(); break;
    case 'stop': await stop(); break;
    case 'restart': await stop(true); await ensureServerForDashboard(); await runTui(); break;
    case 'session': await runClient(await selectProvider('Select session'), args.filter((x) => x !== '--')); break;
    case 'claude': await runClient('claude', args.filter((x) => x !== '--')); break;
    case 'codex': await runClient('codex', args.filter((x) => x !== '--')); break;
    case 'grok': await runClient('grok', args.filter((x) => x !== '--')); break;
    case 'run': await runClient(provider(args[0]), args.slice(args[0] ? 1 : 0).filter((x) => x !== '--')); break;
    case 'tui': await runTui(); break;
    case 'capture': {
      const level = flag('--redact') ?? 'partial'; if (!isRedactLevel(level)) throw new Error('--redact must be partial, full or none');
      const result = await captureDashboard({ level, outDir: flag('--out'), width: process.stdout.columns });
      console.log(result.text); console.log(result.png); break;
    }
    case 'help': case '--help': case '-h': help(); break;
    default: throw new Error(`Unknown command: ${command}`);
  }
}

async function selectProvider(promptLabel: string): Promise<ProviderId> {
  if (!process.stdin.isTTY) throw new Error(`Specify ${PROVIDER_IDS.join(', ')} explicitly in a non-interactive shell`);
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await prompt.question(`${promptLabel} — [1] Claude, [2] Codex, [3] Grok: `)).trim().toLowerCase();
    if (answer === '1' || answer === 'c' || answer === 'claude') return 'claude';
    if (answer === '2' || answer === 'x' || answer === 'codex') return 'codex';
    if (answer === '3' || answer === 'g' || answer === 'grok') return 'grok';
    throw new Error('Choose 1 for Claude, 2 for Codex or 3 for Grok');
  } finally { prompt.close(); }
}

async function accounts(filter?: ProviderId): Promise<void> {
  const config = await loadConfig(); const state = await loadState();
  const list = config.accounts.filter((x) => !filter || x.provider === filter);
  list.forEach((a, i) => { const s = state.accounts[a.credentialId]; const usage = s?.usage == null ? 'unknown' : `${Math.round(s.usage * 100)}%`; console.log(`${String(i + 1).padStart(2)}. ${a.provider.padEnd(7)} ${a.enabled ? 'on ' : 'off'} ${usage.padStart(7)} ${a.priority === null ? 'auto' : `#${a.priority}`} ${a.label}${a.fableOnly ? ' (fable only)' : ''}${a.ownership === 'personal' ? ' (personal)' : ''}${a.managed && !a.managed.uploading ? ' (server-managed)' : ''}${a.managed?.uploading ? ' (upload result unknown: not renewed here)' : ''}${legacyKey(a) ? ' (old key form: not handed to TeamAI Cloud until moved)' : a.rekeyedAt ? ` (key moved ${a.rekeyedAt.slice(0, 10)})` : ''}${resetTicketsNote(s?.resetCredits)}${a.managed ? managedNote(s) : errorNote(s)}`); });
}
// A server-managed account never needs a re-login here: its token comes from TeamAI Cloud (4.18.8).
function managedNote(saved: Parameters<typeof refreshErrorKind>[0]): string { return refreshErrorKind(saved) ? '  [waiting for TeamAI Cloud: token expired or refused]' : ''; }
function errorNote(saved: Parameters<typeof refreshErrorKind>[0]): string { const kind = refreshErrorKind(saved); return kind === 'unreachable' ? '  [retrying: token server unreachable]' : kind ? '  [error: re-login needed]' : ''; }
async function toggle(enabled: boolean): Promise<void> { const id = provider(args[0]); const name = args.slice(1).join(' '); const account = await withConfigLock(async () => { const config = await loadConfig(); const found = config.accounts.find((a) => a.provider === id && (a.id === name || a.label === name)); if (!found) throw new Error('Account not found'); found.enabled = enabled; await saveConfig(config); return found; }); console.log(`${enabled ? 'Enabled' : 'Disabled'} ${account.label}`); }
async function fableOnly(): Promise<void> { const id = provider(args[0]); if (id !== 'claude') throw new Error('fable-only applies to Claude accounts only'); const mode = args.at(-1); const name = args.slice(1, -1).join(' '); if (mode !== 'on' && mode !== 'off') throw new Error('Use on or off'); const account = await withConfigLock(async () => { const config = await loadConfig(); const found = config.accounts.find((a) => a.provider === id && (a.id === name || a.label === name)); if (!found) throw new Error('Account not found'); found.fableOnly = mode === 'on' || undefined; await saveConfig(config); return found; }); console.log(`Fable only ${mode}: ${account.label} (a running relay picks it up on R in the dashboard or teamai restart)`); }
// TeamAI Cloud reports the account as the user's own (personal) or the company's (plan 13, T7).
async function ownership(): Promise<void> { const id = provider(args[0]); const mode = args.at(-1); const name = args.slice(1, -1).join(' '); if (mode !== 'personal' && mode !== 'company') throw new Error('Use personal or company'); const account = await withConfigLock(async () => { const config = await loadConfig(); const found = config.accounts.find((a) => a.provider === id && (a.id === name || a.label === name)); if (!found) throw new Error('Account not found'); if (mode === 'personal' && found.managed?.uploading) throw new Error('이 계정은 지금 TeamAI Cloud 로 넘기는 중이거나 넘긴 결과를 기다립니다. teamai cloud status 를 확인한 뒤 다시 실행합니다.'); if (mode === 'personal') found.ownership = 'personal'; else delete found.ownership; await saveConfig(config); return found; }); console.log(`Ownership ${mode}: ${account.label}`); }

async function cloud(action?: string): Promise<void> {
  if (action === 'link') {
    const registration = args[1]; const url = flag('--url');
    if (!registration || registration.startsWith('--') || !url) throw new Error('Usage: teamai cloud link <enrollment string> --url <server>');
    const linked = await linkCloud(registration, url);
    console.log(`Linked to ${linked.origin} as ${linked.machineName}.\nDevice key fingerprint: ${linked.fingerprint}\nThe dashboard lists this device as newly enrolled with the same fingerprint; compare the two.\nSend a report now with "teamai cloud push"; "teamai cloud run" or "teamai supervise" keep reporting every minute.`);
    return;
  }
  if (action === 'push') {
    const sent = await reportCloud();
    console.log(`Report ${sent.outcome}${sent.status ? ` (HTTP ${sent.status})` : ''}: ${sent.accounts} account(s) from ${sent.live ? 'the running relay' : 'state.json'}, ${sent.events} event(s), ${sent.results} command result(s)${sent.executed ? `; carried out ${sent.executed} command(s)` : ''}.`);
    if (!['sent', 'stale-seq', 'events-set-aside', 'unlinked'].includes(sent.outcome)) process.exitCode = 1;
    return;
  }
  if (action === 'status') { console.log(await cloudStatus()); return; }
  if (action === 'unlink') { console.log(await unlinkCloud()); return; }
  // Hand a company account this PC is signed in to over to TeamAI Cloud, which renews it from now on
  // (security design 4.18.7). The one-time code from the dashboard is read from stdin, never argv.
  if (action === 'upload') {
    const name = args.slice(1).join(' ');
    if (!name || name.startsWith('--')) throw new Error('사용법: teamai cloud upload <계정>. 계정은 teamai accounts 가 보이는 이름이나 id 이고, 올리기 코드는 이어서 묻습니다.');
    const label = await uploadLogin(name);
    console.log(`Uploaded ${label}: TeamAI Cloud renews it now; this PC uses the access tokens the server hands out.`);
    return;
  }
  if (action === 'run') {
    const controller = new AbortController(); const stop = (): void => controller.abort();
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    // Named in cloud-run/<pid>.json while it runs, so setup and doctor know reports go on.
    const release = await markCloudRun();
    try { await runCloudLoop({ signal: controller.signal, log: (line) => console.log(`${new Date().toISOString()} ${line}`) }); } finally { await release(); }
    return;
  }
  throw new Error('Usage: teamai cloud link <enrollment string> --url <server> | push | status | unlink | run | upload <account>');
}

// `teamai setup --url <server> --server-key <fingerprint> --announce <value>`:
// the install line an administrator shares (plan 13 T10). Install check first,
// then the PC announces itself and asks for approval for up to 10 minutes.
async function setup(): Promise<void> {
  const url = flag('--url'); const serverKey = flag('--server-key'); const announce = flag('--announce');
  if (!url || !serverKey || !announce || [url, serverKey, announce].some((value) => value.startsWith('--'))) throw new Error('사용법: teamai setup --url <서버 주소> --server-key <서버 키 지문> --announce <알림용 값>. 관리자가 알린 설치 한 줄을 그대로 붙여 넣습니다.');
  const install = await checkInstall();
  for (const line of install) console.log(formatDoctorLine(line));
  if (install.some((line) => line.fatal)) { process.exitCode = 1; return; }
  const controller = new AbortController(); const stop = (): void => controller.abort();
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  try {
    // On Windows and macOS, once linked, the sign-in task or login item is registered and supervise started (autostart.ts); --no-autostart skips it.
    const result = await setupCloud({ url, serverKey, announce, log: (line) => console.log(line), signal: controller.signal, reporting: reportingPid, autostart: setupAutostart(process.platform, hasFlag('--no-autostart')) });
    if (!result.ok) process.exitCode = 1;
  } finally { process.off('SIGINT', stop); process.off('SIGTERM', stop); }
}

// `teamai autostart on [--no-start] | off | status` (autostart.ts): the Windows sign-in task or macOS login item that starts teamai supervise.
async function autostart(action = 'status'): Promise<void> {
  const result = action === 'on' ? await autostartOn({ start: !hasFlag('--no-start') }) : action === 'off' ? await autostartOff() : action === 'status' ? await autostartStatus() : null;
  if (!result) throw new Error('Usage: teamai autostart on [--no-start] | off | status');
  for (const line of result.lines) console.log(line);
  if (!result.ok) process.exitCode = 1;
}

// `teamai doctor` reads only. `teamai doctor --fix` then does what is safe without a person (doctor.ts fixDoctor) and looks again.
async function doctor(): Promise<void> {
  if (args.some((arg) => arg !== '--fix')) throw new Error('Usage: teamai doctor [--fix]');
  const lines = await runDoctor();
  for (const line of lines) console.log(formatDoctorLine(line));
  if (!hasFlag('--fix')) { if (lines.some((line) => line.level === 'problem')) process.exitCode = 1; return; }
  for (const line of await fixDoctor(lines)) console.log(line);
  console.log('다시 확인합니다:');
  const after = await runDoctor();
  for (const line of after) console.log(formatDoctorLine(line));
  if (after.some((line) => line.level === 'problem')) process.exitCode = 1;
}

// `teamai update [--check]` (update.ts), then what still runs the old build
// (restart.ts): a relay and a supervise keep the code they started with, so an
// update that stopped at the files left the new behaviour off for days. They
// are restarted only while the relay handles no request, and a supervise only
// when a login item or Windows' sign-in task starts it again; otherwise the
// line says what to run. A run that finds the install current looks again, so
// "teamai update" is also what to run once the requests have ended.
async function update(): Promise<void> {
  if (args.some((arg) => arg !== '--check' && arg !== '--dry-run')) throw new Error('Usage: teamai update [--check]');
  const root = await installRoot(); if (!root) throw new Error(NOT_INSTALLED);
  if (hasFlag('--check') || hasFlag('--dry-run')) {
    const lines = await updateNotice(root, { interactive: true, timeoutMs: 60_000 });
    for (const line of lines) console.log(formatDoctorLine(line));
    return;
  }
  const result = await runUpdate({ root });
  for (const line of await restartStale({ installed: result.version, changed: result.outcome !== 'current' })) console.log(line);
}

async function priority(): Promise<void> { const id = provider(args[0]); const rankRaw = args.at(-1); const name = args.slice(1, -1).join(' '); const account = await withConfigLock(async () => { const config = await loadConfig(); const found = config.accounts.find((a) => a.provider === id && (a.id === name || a.label === name)); if (!found) throw new Error('Account not found'); if (!rankRaw || (rankRaw !== 'auto' && (!Number.isInteger(Number(rankRaw)) || Number(rankRaw) < 1))) throw new Error('Priority must be a positive integer or auto'); found.priority = rankRaw === 'auto' ? null : Number(rankRaw); await saveConfig(config); return found; }); console.log(`Priority ${account.priority ?? 'auto'}: ${account.label}`); }

// Live from the server's control port when it answers, else the same report
// built from state.json — so the command works whether or not a relay runs.
async function usage(): Promise<void> {
  const level = flag('--redact') ?? 'partial'; if (!isRedactLevel(level)) throw new Error('--redact must be partial, full or none');
  const config = await loadConfig(); let report: UsageReport | null = null;
  if (await runningPid()) {
    try {
      const port = config.proxy.controlPort ?? config.proxy.claudePort + 100;
      const response = await fetch(`http://${config.proxy.host}:${port}/usage?redact=${level}`, { headers: { authorization: `Bearer ${config.proxy.clientToken}` }, signal: AbortSignal.timeout(3_000) });
      if (response.ok) report = await response.json() as UsageReport;
    } catch { /* an older server without /usage, or a busy one: fall back to state.json */ }
  }
  report ??= buildUsageReport(config, await loadState(), { source: 'state', level });
  console.log(args.includes('--json') ? JSON.stringify(report, null, 2) : formatUsageTable(report));
}

async function status(): Promise<void> {
  const recorded = await recordedServerPid(); const healthy = recorded ? await runningPid() : null; const supervisor = await recordedSupervisorPid();
  const managed = supervisor ? `, supervisor pid ${supervisor}` : '';
  console.log(healthy ? `TeamAI server running (pid ${healthy}${managed})` : recorded ? `TeamAI server unhealthy (pid ${recorded}${managed})` : `TeamAI server is stopped${managed}`);
  await accounts();
  // Token failures and recoveries, kept apart from request lines so they are still here hours later.
  const notices = (await loadState()).notices ?? [];
  if (notices.length) { console.log('\nRecent notices:'); for (const n of notices.slice(-10)) console.log(`  ${new Date(n.at).toLocaleString('en-GB')}  ${n.message}`); }
}
// A clean stop drains for up to 5s and saves for up to 2×5s (runtime.ts). The
// wait used to be 3s, so restart routinely found the old pid still alive,
// started nothing, and left a server that had already closed its ports. Past
// the budget the server is killed: its writes are atomic, so a kill can only
// drop a save, never tear a file.
const STOP_WAIT_MS = 20_000;
async function stop(quiet = false): Promise<void> {
  const pid = await recordedServerPid(); if (!pid) { if (!quiet) console.log('TeamAI server is not running'); return; }
  // server.json can outlive its server, and the OS can hand that pid to another
  // program: such a pid gets no signal, only its stale record removed.
  if (!await ownsServerPid(pid)) { await releaseServerFile(paths().server, pid); if (!quiet) console.log(`TeamAI server is not running (server.json named pid ${pid}, which is not a TeamAI server; record cleared)`); return; }
  // Wait on this pid, not on whatever server.json names: a supervisor may have
  // started a replacement meanwhile, and that one is not ours to kill.
  const alive = (): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
  process.kill(pid, 'SIGTERM');
  for (let waited = 0; waited < STOP_WAIT_MS && alive(); waited += 100) await new Promise((r) => setTimeout(r, 100));
  if (alive() && await recordedServerPid() === pid) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* exited on its own just now */ }
    for (let waited = 0; waited < 2_000 && alive(); waited += 50) await new Promise((r) => setTimeout(r, 50));
    // A killed server leaves its server.json; clear it so ensureServer starts a new one.
    await releaseServerFile(paths().server, pid);
    console.log(`TeamAI server ${pid} did not stop within ${STOP_WAIT_MS / 1000}s; killed`); return;
  }
  if (!quiet) console.log(await recordedSupervisorPid() ? `Stopped TeamAI server ${pid}; the active supervisor will replace it` : `Stopped TeamAI server ${pid}`);
}

async function codexApp(action = 'status'): Promise<void> {
  if (action === 'bind') { console.log(`Bound Codex App to TeamAI in ${await bindCodexApp()}`); return; }
  if (action === 'unbind') { console.log(`Restored Codex App routing in ${await unbindCodexApp()}`); return; }
  if (action === 'status') {
    const result = await codexAppStatus();
    console.log(`Codex App routing: ${result.bound ? 'TeamAI' : 'not bound'} (${result.configPath})`);
    return;
  }
  throw new Error('codex-app action must be bind, unbind or status');
}

// Start the relay on demand. This is what makes the launchers work whether or
// not a LaunchAgent (or any other supervisor) is managing the server: if
// nothing is listening, the client starts one itself.
async function ensureServer(): Promise<void> {
  if (await runningPid()) return;
  // Under a supervisor the server is its to start: one launched here would win
  // the port during the supervisor's backoff and leave its own child failing on
  // EADDRINUSE, unsupervised. Wait for the supervised server instead.
  if (await recordedSupervisorPid()) {
    for (let i = 0; i < 300; i++) { if (await runningPid()) return; await new Promise((r) => setTimeout(r, 100)); }
    throw new Error('The TeamAI supervisor did not bring the server up within 30 s; check its log or run "teamai status"');
  }
  // Capture the child's output instead of discarding it: when startup fails,
  // its stderr is the only thing that says why (a port already taken, a bad
  // credential file), and "did not start" on its own sends the user hunting.
  const log = join(dataDir(), 'server-start.log');
  await mkdir(dirname(log), { recursive: true, mode: 0o700 });
  const handle = await open(log, 'w', 0o600);
  const cli = fileURLToPath(import.meta.url);
  const child = spawn(process.execPath, [cli, 'server'], { detached: true, stdio: ['ignore', handle.fd, handle.fd], env: process.env });
  child.unref();
  await handle.close();
  for (let i = 0; i < 50; i++) { if (await runningPid()) return; await new Promise((r) => setTimeout(r, 100)); }
  let detail = '';
  try { detail = (await readFile(log, 'utf8')).trim(); } catch { /* nothing was written */ }
  throw new Error(detail ? `TeamAI server did not start: ${detail}` : `TeamAI server did not start (see ${log})`);
}

// The dashboard is where the first account is added (`a`), and it reads only
// the config and state files. With no logged-in account the relay exits at
// once, so waiting for it ends in "did not bring the server up" (under a
// supervisor) or "No accounts configured" and the dashboard never opens.
// Open it without the relay then: adding an account starts it (tui.ts restartDaemon).
// A login file that cannot be read is not "no account": start the relay as
// before, so its own error (it reads the same file) is what the user sees.
// A PC linked to TeamAI Cloud starts it with none: company accounts arrive
// through it (runtime.ts POST /managed), and the relay starts without one there.
async function ensureServerForDashboard(): Promise<void> {
  const credentials = await loadCredentials().catch(() => null);
  if (credentials === null || hasServableAccount((await loadConfig()).accounts, credentials) || await cloudLinked()) await ensureServer();
}
const cloudLinked = (): Promise<boolean> => loadCloud().then((store) => !!store?.collectorId, () => false);

// A relay started before this provider had any account does not listen for it
// (runtime.ts skips empty pools); say so instead of a bare connection refused.
async function assertListening(proxy: TeamAIConfig['proxy'], id: ProviderId): Promise<void> {
  const port = providerPort(proxy, id);
  const open = await new Promise<boolean>((resolve) => { const socket = connect(port, proxy.host); socket.setTimeout(2_000); socket.once('connect', () => { socket.destroy(); resolve(true); }); socket.once('timeout', () => { socket.destroy(); resolve(false); }); socket.once('error', () => resolve(false)); });
  if (!open) throw new Error(`The running relay is not serving ${id} on ${proxy.host}:${port} — it started before this account was added. Run "teamai restart".`);
}

async function runClient(id: ProviderId, clientArgs: string[]): Promise<void> {
  const config = await loadConfig(); if (!config.accounts.some((a) => a.provider === id && a.enabled)) throw new Error(`No enabled ${id} accounts`); await ensureServer(); await assertListening(config.proxy, id);
  if (id === 'claude') {
    const notice = billingNotice(clientArgs, Boolean(process.stdout.isTTY && process.stderr.isTTY)); if (notice) console.error(notice);
    const launch = launchCommand('claude', clientArgs); const result = spawnSync(launch.file, launch.args, { stdio: 'inherit', windowsVerbatimArguments: launch.windowsVerbatimArguments, env: { ...process.env, ANTHROPIC_BASE_URL: `http://${config.proxy.host}:${config.proxy.claudePort}`, ANTHROPIC_AUTH_TOKEN: config.proxy.clientToken } });
    if (result.error) throw result.error; process.exitCode = result.status ?? 1; return;
  }
  if (id === 'grok') { await runGrok(config.proxy, clientArgs); return; }
  const shadow = join(process.env.TEAMAI_HOME || join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'teamai'), 'codex-home'); await mkdir(shadow, { recursive: true, mode: 0o700 });
  const originalHome = process.env.CODEX_HOME || join(homedir(), '.codex'); let original = ''; try { original = await readFile(join(originalHome, 'config.toml'), 'utf8'); } catch { /* optional */ }
  await writeFile(join(shadow, 'config.toml'), relayedCodexConfig(original, config.proxy.host, config.proxy.codexPort), { mode: 0o600 }); await chmod(shadow, 0o700);
  for (const name of ['skills', 'plugins', 'rules']) { const source = join(originalHome, name); const target = join(shadow, name); try { await lstat(target); } catch { try { await lstat(source); await symlink(source, target, 'dir'); } catch { /* optional */ } } }
  const overrides = [
    '-c', 'model_provider="teamai"',
    '-c', `model_providers.teamai.name="TeamAI Codex Relay"`,
    '-c', `model_providers.teamai.base_url="http://${config.proxy.host}:${config.proxy.codexPort}/v1"`,
    '-c', 'model_providers.teamai.env_key="TEAMAI_PROXY_TOKEN"',
    '-c', 'model_providers.teamai.wire_api="responses"',
    // Request-level failover (401/429/5xx) is the relay's job, so the client
    // must not retry the initial request and double up on account rotation.
    // Stream retries are different: a mid-body SSE cut from chatgpt.com is a
    // known transient that direct Codex hides with its default of 5 retries.
    // With 0 the first cut ended the turn as a hard "stream disconnected
    // before completion" error and the in-flight answer was lost (2026-09-19).
    '-c', 'model_providers.teamai.request_max_retries=0',
    '-c', 'model_providers.teamai.stream_max_retries=5',
    // Codex declares a stream dead after stream_idle_timeout_ms without an SSE
    // event (default 300s). A high-effort turn routinely thinks for longer than
    // that before its first token, so the default cut live turns mid-reasoning
    // and the client silently reconnected — which reads as a hung session, not
    // an error (2026-09-20, gpt-5.6-luna --effort max: a 15-minute turn cut and
    // retried, a second one lost after 10 minutes of silence). The relay
    // forwards upstream chunks unbuffered and injects no keepalives, so this
    // silence is upstream's and only the client's patience can cover it.
    '-c', 'model_providers.teamai.stream_idle_timeout_ms=1800000',
  ];
  const launch = launchCommand('codex', [...overrides, ...clientArgs]); const result = spawnSync(launch.file, launch.args, { stdio: 'inherit', windowsVerbatimArguments: launch.windowsVerbatimArguments, env: { ...process.env, CODEX_HOME: shadow, TEAMAI_PROXY_TOKEN: config.proxy.clientToken } });
  if (result.error) throw result.error; process.exitCode = result.status ?? 1;
}

// Grok in a home of its own, signed in with nothing but the relay's client
// token as an API key: every request then reaches the relay, which swaps in a
// pooled account. The user's ~/.grok settings, skills and plugins are reused;
// its sign-in is not, and an auth.json left in the shadow home is removed —
// a session token there would win over the key and bypass the relay.
async function runGrok(proxy: TeamAIConfig['proxy'], clientArgs: string[]): Promise<void> {
  const shadow = join(dataDir(), 'grok-home'); await mkdir(shadow, { recursive: true, mode: 0o700 }); await chmod(shadow, 0o700);
  await rm(join(shadow, 'auth.json'), { force: true });
  const originalHome = process.env.GROK_HOME || join(homedir(), '.grok');
  try { await writeFile(join(shadow, 'config.toml'), await readFile(join(originalHome, 'config.toml')), { mode: 0o600 }); } catch { /* optional */ }
  for (const name of ['skills', 'installed-plugins', 'hooks']) { const source = join(originalHome, name); const target = join(shadow, name); try { await lstat(target); } catch { try { await lstat(source); await symlink(source, target, 'dir'); } catch { /* optional */ } } }
  const base = `http://${proxy.host}:${providerPort(proxy, 'grok')}/v1`;
  const env: NodeJS.ProcessEnv = { ...process.env, GROK_HOME: shadow, XAI_API_KEY: proxy.clientToken, GROK_CLI_CHAT_PROXY_BASE_URL: base, GROK_XAI_API_BASE_URL: base };
  delete env.GROK_AUTH; delete env.GROK_AUTH_PATH;
  const launch = launchCommand('grok', clientArgs); const result = spawnSync(launch.file, launch.args, { stdio: 'inherit', windowsVerbatimArguments: launch.windowsVerbatimArguments, env });
  if (result.error) throw result.error; process.exitCode = result.status ?? 1;
}

function help(): void { console.log(`TeamAI — multi-account relay for Claude Code, Codex CLI and Grok CLI

Usage:
  tai                                  Open the TeamAI dashboard
  taic [CLAUDE_ARGS...]                Start a relayed Claude Code session
  tax [CODEX_ARGS...]                  Start a relayed Codex session
  tag [GROK_ARGS...]                   Start a relayed Grok session
  teamai claude [CLAUDE_ARGS...]       Start a relayed Claude Code session
  teamai codex [CODEX_ARGS...]         Start a relayed Codex session
  teamai grok [GROK_ARGS...]           Start a relayed Grok session
  teamai session [CLIENT_ARGS...]      Choose Claude, Codex or Grok
  teamai login [claude|codex|grok] [--private]
  teamai import <claude|codex|grok> [--from PATH] [--dry-run] [--private]
  teamai accounts [claude|codex|grok]
  teamai start|restart|status|stop|supervise
  teamai supervise --keep-relay [--teamai-home DIR]
                                       Wait out another supervisor instead of
                                       refusing, and leave a relay it did not
                                       start running (reporting meanwhile)
                                       instead of taking it over; supervise
                                       once that one stops.
                                       --teamai-home: the data folder, as
                                       TEAMAI_HOME
  teamai codex-app bind|unbind|status
  teamai usage [--json] [--redact partial|full|none]
                                       Quota per account and window, live from
                                       the server (or state.json if it is down)
  teamai enable|disable <provider> <account>
  teamai priority <provider> <account> <rank|auto>
  teamai fable-only claude <account> on|off
  teamai ownership <provider> <account> personal|company
                                       What TeamAI Cloud is told about the account
  teamai setup --url <server> --server-key <fingerprint> --announce <value> [--no-autostart]
                                       Announce this PC to TeamAI Cloud and wait
                                       for an administrator's approval; once
                                       linked, on Windows and macOS it also runs
                                       "teamai autostart on"
  teamai autostart on [--no-start]|off|status
                                       Start "teamai supervise" (the relay and
                                       TeamAI Cloud reports) when you sign in, as
                                       "supervise --keep-relay": Windows' Task
                                       Scheduler task, macOS' launchd login item
                                       com.teamai.proxy; on starts it now too.
                                       Linux: status only
  teamai doctor [--fix]                Check install, updates, relay, logins and
                                       TeamAI Cloud; one line per problem (Korean).
                                       --fix restarts an old-build relay that
                                       relays nothing, turns on the sign-in task
                                       (Windows) or login item (macOS), then
                                       checks again
  teamai update [--check]              Move this install to choa712/team-ai main
                                       (fast-forward only) and rebuild it with the
                                       install script; --check only says whether a
                                       newer one exists. A relay and a supervise
                                       still on the old build are restarted when
                                       no request is in flight (a supervise only
                                       under a login item or the sign-in task);
                                       otherwise it says what to run
  teamai --version                     This build: package version + commit
  teamai cloud link <enrollment string> --url <server>
  teamai cloud push|status|unlink|run  Report this device's accounts to TeamAI
  teamai cloud upload <account>        Hand a company account over to TeamAI Cloud (asks for the dashboard's one-time code)
                                       Cloud (no token is ever sent)
  teamai capture [--redact partial|full|none] [--out DIR]
                                       Save the dashboard as .txt and .png,
                                       account addresses masked (no TTY needed)

Run "teamai start", then press 1 for Claude Code, 2 for Codex or 3 for Grok.`); }

main().catch((error) => { console.error(`teamai: ${(error as Error).message}`); process.exitCode = 1; });
