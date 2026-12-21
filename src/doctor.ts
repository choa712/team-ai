// `teamai doctor` (plan 13 T10, D-043): looks at the install, the relay, the
// logins and the TeamAI Cloud link, and says for each problem what is wrong
// and what to run, one Korean line each. The TeamAI Cloud results follow the
// plan's table (waiting, rejected, full, source limit, busy, refused,
// unlinked). Nothing printed is a token, a key, an account address in full or
// a MAC address: addresses are masked as captures mask them, identification
// values are counted, and only the device key's fingerprint is shown.
import { access, constants, readFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { autostartOn, autostartPresent, autostartTaskState, type AutostartResult, type TaskState } from './autostart.js';
import { announceAdvice, announceIdentity, deviceFingerprint, loadCloud, pollAnnounce, printable, RELEASED_FIX, REPORT_LOOP_FIX, type AnnounceRecord, type CloudStore, type HostReader, type ReportOutcome } from './cloud.js';
import { groupedFingerprint, type AnnounceOutcome } from './cloud-protocol.js';
import { refreshErrorKind } from './frame.js';
import { describeHost, readHostIdentity } from './host-identity.js';
import { maskLabel } from './redact.js';
import { recordedServerPid, runningPid } from './runtime.js';
import { loadState, paths } from './storage.js';
import { recordedSupervisorPid, reportingPid } from './supervisor.js';
import type { TeamAIConfig } from './types.js';
import { restartStale, runningBuilds, staleLines, type Running } from './restart.js';
import { installedVersion, installRoot, updateNotice } from './update.js';
import { packageVersion } from './version.js';

export type DoctorLevel = 'ok' | 'info' | 'wait' | 'problem';
export interface DoctorLine { level: DoctorLevel; area: string; text: string; fix?: string; fixLabel?: '고칠 명령' | '할 일'; fatal?: boolean }

const LABELS: Record<DoctorLevel, string> = { ok: '정상', info: '안내', wait: '대기', problem: '문제' };
export function formatDoctorLine(line: DoctorLine): string {
  return `[${LABELS[line.level]}] ${line.area}: ${line.text}${line.fix ? `. ${line.fixLabel ?? '고칠 명령'}: ${line.fix}` : ''}`;
}

const MINUTE_MS = 60_000;

// Whether `teamai` resolves on PATH, the way a shell would find it.
async function onPath(name: string): Promise<boolean> {
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  const names = process.platform === 'win32' ? ['.cmd', '.exe', '.ps1', ''].map((ext) => `${name}${ext}`) : [name];
  for (const dir of dirs) for (const candidate of names) {
    try { await access(join(dir, candidate), process.platform === 'win32' ? constants.F_OK : constants.X_OK); return true; } catch { /* next */ }
  }
  return false;
}

// config.json as it is on disk. loadConfig answers a missing file with the
// defaults and does not look at the shape, so doctor reads the file itself:
// 'missing' when it is not there, 'invalid' when it does not parse or lacks
// what the checks after it read.
export async function readConfigFile(): Promise<TeamAIConfig | 'missing' | 'invalid'> {
  let text: string;
  try { text = await readFile(paths().config, 'utf8'); } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'invalid'; }
  try {
    const value = JSON.parse(text) as Partial<TeamAIConfig> | null;
    if (!value || typeof value !== 'object' || !Array.isArray(value.accounts) || !value.proxy || typeof value.proxy !== 'object') return 'invalid';
    if (value.accounts.some((a) => !a || typeof a !== 'object' || typeof a.provider !== 'string' || typeof a.credentialId !== 'string' || typeof a.label !== 'string')) return 'invalid';
    return value as TeamAIConfig;
  } catch { return 'invalid'; }
}

// Node, the package, config.json and the command on PATH. `fatal` marks what setup cannot go on without.
export async function checkInstall(): Promise<DoctorLine[]> {
  const lines: DoctorLine[] = [];
  const node = process.versions.node; const major = Number(node.split('.')[0]);
  if (!(major >= 20)) lines.push({ level: 'problem', area: '설치', text: `Node 20 이상이 필요합니다 (지금 v${node})`, fix: 'Node 20 이상을 설치한 뒤 scripts/install.sh --no-shell 을 다시 실행합니다 (Windows: scripts\\install.cmd)', fatal: true });
  // The parse error is not repeated: it can quote the file, which holds the relay's client token.
  const config = await readConfigFile();
  if (config === 'invalid') lines.push({ level: 'problem', area: '설치', text: `${paths().config} 을 읽지 못했거나 내용이 맞지 않습니다`, fix: '그 파일을 다른 이름으로 옮긴 뒤 teamai login 으로 다시 만듭니다', fatal: true });
  // No file yet is a PC nobody logged in on: setup can still announce it, so it is not fatal.
  else if (config === 'missing') lines.push({ level: 'problem', area: '설치', text: `${paths().config} 이 없습니다 (로그인한 계정이 없습니다)`, fix: 'teamai login' });
  const command = await onPath('teamai');
  if (!command) lines.push({ level: 'problem', area: '설치', text: 'teamai 명령이 PATH 에 없습니다', fix: '설치 폴더에서 scripts/install.sh --no-shell 을 다시 실행하고, 안내한 폴더를 PATH 에 넣습니다 (Windows: scripts\\install.cmd)' });
  if (!lines.length) lines.push({ level: 'ok', area: '설치', text: `TeamAI ${await packageVersion()}, Node v${node}, teamai 명령 있음` });
  return lines;
}

// installed: the build on disk. A relay or a supervise that outlived `teamai update` runs another one (restart.ts),
// and what the update brought does not run until it is restarted: each is a problem line of its own.
async function checkRelay(installed: string, builds: () => Promise<Running>): Promise<DoctorLine[]> {
  const recorded = await recordedServerPid();
  const running = await builds();
  const stale = staleLines(running, installed).map((line): DoctorLine => ({ level: 'problem', area: '중계', ...line }));
  if (!recorded) return [{ level: 'problem', area: '중계', text: '꺼져 있습니다', fix: 'teamai start (늘 켜 두려면 README 의 로그인 항목처럼 teamai supervise)' }, ...stale];
  const healthy = await runningPid();
  if (!healthy) return [{ level: 'problem', area: '중계', text: `중계(pid ${recorded})가 응답하지 않습니다`, fix: 'teamai restart' }, ...stale];
  if (stale.length) return stale;
  const supervisor = await recordedSupervisorPid();
  return [{ level: 'ok', area: '중계', text: `실행 중 (pid ${healthy}${supervisor ? `, supervise pid ${supervisor}` : ''}, 설치된 빌드와 같음)` }];
}

async function checkLogins(config: TeamAIConfig): Promise<DoctorLine[]> {
  if (!config.accounts.length) {
    // A PC linked to TeamAI Cloud gets its company accounts from the server (managed-logins.ts).
    const linked = await loadCloud().then((store) => !!store?.collectorId, () => false);
    if (linked) return [{ level: 'wait', area: '로그인', text: '계정이 아직 없습니다. 회사 계정은 teamai supervise 가 도는 동안 서버에서 자동으로 들어옵니다', fix: '개인 계정만 teamai login 으로 넣습니다', fixLabel: '할 일' }];
    return [{ level: 'problem', area: '로그인', text: '계정이 없습니다', fix: 'teamai login' }];
  }
  const state = await loadState();
  const lines: DoctorLine[] = [];
  config.accounts.forEach((account, index) => {
    const kind = refreshErrorKind(state.accounts[account.credentialId]);
    // Masked as captures and `teamai usage` mask it; the address itself is never printed.
    const who = `${account.provider} ${maskLabel(account.label, 'partial', index)}`;
    // A server-managed company account (4.18.8): TeamAI Cloud renews it, so no re-login is ever asked of
    // this PC. A token that ran out or was refused waits for the server's next one.
    if (account.managed?.uploading) {
      lines.push({ level: 'problem', area: '로그인', text: `${who} 은 올리기 결과를 확인하지 못해 이 PC 가 갱신을 멈춰 둔 계정입니다`, fix: '관리자 화면에서 올라갔는지 확인합니다. 올라갔으면 teamai supervise 가 도는 동안 바뀝니다. 아니면 teamai cloud upload 를 새 코드로 다시 하거나 teamai login 으로 다시 로그인합니다', fixLabel: '할 일' });
      return;
    }
    if (account.managed) {
      if (kind) lines.push({ level: 'problem', area: '로그인', text: `${who} 은 서버 관리 계정인데 쓸 토큰이 없습니다 (서버 응답 없음이나 만료)`, fix: 'teamai supervise 가 돌면 1분 안에 서버에서 다시 받습니다. 계속되면 관리자에게 알립니다', fixLabel: '할 일' });
      return;
    }
    if (kind === 'unreachable') lines.push({ level: 'info', area: '로그인', text: `${who} 은 토큰 서버에 닿지 못해 다시 시도하는 중입니다`, fix: '네트워크가 돌아오면 저절로 풀립니다', fixLabel: '할 일' });
    else if (kind) lines.push({ level: 'problem', area: '로그인', text: `${who} 은 다시 로그인해야 합니다`, fix: `teamai login ${account.provider}` });
  });
  const by = (provider: string): number => config.accounts.filter((a) => a.provider === provider).length;
  const off = config.accounts.filter((a) => !a.enabled).length;
  const counts = ['claude', 'codex', 'grok'].filter((p) => by(p)).map((p) => `${p} ${by(p)}`).join(', ');
  const managed = config.accounts.filter((a) => a.managed && !a.managed.uploading).length;
  if (!lines.some((l) => l.level === 'problem')) lines.unshift({ level: 'ok', area: '로그인', text: `계정 ${config.accounts.length}개 (${counts})${managed ? `, 서버 관리 ${managed}개` : ''}${off ? `, 꺼 둔 계정 ${off}개` : ''}` });
  return lines;
}

const WAITING: readonly AnnounceOutcome[] = ['pending', 'pending-full', 'source-limit', 'busy', 'rate-limited', 'unavailable'];

function announceLine(record: AnnounceRecord, fingerprint: string, looping: boolean): DoctorLine {
  const advice = announceAdvice(record, fingerprint);
  const level: DoctorLevel = record.outcome === 'approved' ? 'ok' : WAITING.includes(record.outcome) ? 'wait' : 'problem';
  const action = WAITING.includes(record.outcome) && !looping ? `${advice.action} (저절로 다시 묻는 것은 teamai supervise 나 teamai cloud run 이 도는 동안입니다)` : advice.action;
  return { level, area: 'TeamAI Cloud', text: advice.cause, fix: action, fixLabel: '할 일' };
}

// Every way a report can end other than taken ('sent'); the type makes a new outcome fail to compile until it has a line.
// `persist` is what to do when the result has lasted ten minutes past the last report the server took.
// doctor's line for a linked Windows PC whose sign-in task is missing or switched off; fixDoctor finds it by this.
const NO_AUTOSTART = '로그인할 때 TeamAI 가 저절로 뜨지 않습니다';
// Both ways doctor says the server released this PC (the announce answered 410, or a report did); fixDoctor finds them by this.
const RELEASED = /장비 등록이 해제됐습니다|장비를 해제됐다고 답했습니다/;
type ReportResult = { level: DoctorLevel; text: string; fix: string; fixLabel?: DoctorLine['fixLabel']; persist?: string };
const REPORT_RESULTS: Record<Exclude<ReportOutcome, 'sent' | 'unlinked'>, ReportResult> = {
  'state-refused': { level: 'problem', text: '서버가 마지막 보고를 받지 않았습니다 (보고 안에 키처럼 보이는 값이 있다고 답했습니다)', fix: 'teamai usage --json 의 오류 칸에 키처럼 긴 값이 있는지 본 뒤 teamai cloud push 로 다시 보냅니다. 계속되면 이 줄을 관리자에게 전합니다' },
  'stale-seq': { level: 'problem', text: '서버가 마지막 보고를 이미 받은 번호로 보았습니다 (같은 장비 키를 다른 PC 에서 쓰거나 이 PC 의 시계가 뒤로 갔을 수 있습니다)', fix: 'TeamAI 폴더를 다른 PC 에 복사했는지 확인하고, 시계를 자동으로 맞춘 뒤 teamai cloud push' },
  refused: { level: 'problem', text: '서버가 마지막 보고를 거부했습니다 (서명이나 이 PC 의 시계)', fix: '시계를 자동으로 맞추게 한 뒤 teamai cloud push 로 다시 보냅니다' },
  unverified: { level: 'problem', text: '마지막 보고의 응답 서명을 이 PC 가 믿는 서버 키로 확인하지 못했습니다', fix: '관리자에게 서버 키 지문을 확인합니다' },
  gone: { level: 'problem', text: '서버가 이 장비를 해제됐다고 답했습니다', fix: RELEASED_FIX },
  failed: { level: 'problem', text: '마지막 보고가 실패했습니다', fix: 'teamai cloud push 로 다시 보내 결과를 봅니다' },
  unreachable: { level: 'problem', text: '마지막 보고가 서버에 닿지 못했습니다', fix: '네트워크와 서버 주소를 확인한 뒤 teamai cloud push 로 다시 보냅니다' },
  busy: { level: 'wait', text: '서버가 바빠 마지막 보고를 받지 않았습니다', fix: 'PC 가 서버가 정한 시간 뒤에 다시 보냅니다', fixLabel: '할 일', persist: '서버가 계속 바쁩니다. 관리자에게 서버 상태를 알립니다' },
  'events-set-aside': { level: 'info', text: '서버가 사건 몇 개를 받지 않아 이 PC 에 따로 두었습니다', fix: '다음 보고가 나머지를 보냅니다. 할 일이 없습니다', fixLabel: '할 일', persist: 'teamai cloud push 로 다시 보내 결과를 봅니다' },
};

async function checkCloud(options: DoctorOptions): Promise<DoctorLine[]> {
  let store: CloudStore | null;
  try { store = await loadCloud(); } catch (error) { return [{ level: 'problem', area: 'TeamAI Cloud', text: (error as Error).message.replace(/; run .*$/, ''), fix: 'teamai cloud unlink 뒤에 teamai setup 을 다시 실행합니다' }]; }
  if (!store) return [{ level: 'info', area: 'TeamAI Cloud', text: '연결되어 있지 않습니다', fix: '관리자가 알린 teamai setup 한 줄을 실행합니다. TeamAI Cloud 를 쓰지 않으면 할 일이 없습니다', fixLabel: '할 일' }];
  const fingerprint = groupedFingerprint(deviceFingerprint(store));
  // Reports go on only while supervise or `teamai cloud run` runs; the relay `teamai start` runs sends none.
  const looping = (await (options.reportingPid ?? reportingPid)()) !== null;
  const readHost: HostReader = options.readHost ?? (() => readHostIdentity());
  const host = await readHost();
  const lines: DoctorLine[] = [];
  if (!store.collectorId && store.announce) {
    // Asking now is what doctor is for: the answer is the plan's result table.
    const polled = await pollAnnounce({ signal: options.signal, readHost: () => Promise.resolve(host), random: options.random });
    if (!polled) {
      // Nothing waits any more: another process (supervise's loop, setup) may have saved the approval meanwhile. Read again before saying unlinked.
      store = await loadCloud();
      if (!store?.collectorId) return [{ level: 'info', area: 'TeamAI Cloud', text: '연결되어 있지 않습니다', fix: '관리자가 알린 teamai setup 한 줄을 실행합니다', fixLabel: '할 일' }];
    } else if (polled.linked) lines.push({ level: 'ok', area: 'TeamAI Cloud', text: `방금 승인을 확인했습니다. 장비 이름 ${polled.linked.machineName}, 서버 ${store.origin}, 장비 키 지문 ${fingerprint}`, fix: 'teamai cloud push 로 첫 보고를 보냅니다 (teamai supervise 나 teamai cloud run 이 돌면 저절로 보냅니다)', fixLabel: '할 일' });
    else lines.push(announceLine(polled.record, fingerprint, looping));
    if (polled) {
      lines.push({ level: 'info', area: 'TeamAI Cloud', text: `서버 ${store.origin}, 장비 키 지문 ${fingerprint}, 알린 식별값: ${describeHost(host)}` });
      return lines;
    }
  }
  if (!store.collectorId) return [{ level: 'problem', area: 'TeamAI Cloud', text: `${store.origin} 와의 등록이 끝나지 않았습니다`, fix: '같은 teamai cloud link 줄을 다시 실행하거나, teamai cloud unlink 뒤에 teamai setup 을 실행합니다' }];

  const name = printable(store.machineName ?? store.collectorId);
  // Linked: the identification values go again now (4.10), and the answer says whether the server still knows this device.
  const again = await announceIdentity({ force: true, signal: options.signal, readHost: () => Promise.resolve(host) });
  if (again && typeof again === 'object' && again.outcome !== 'approved') {
    // A server older than the announce window cannot take them; the reports are what matters there.
    if (again.outcome === 'not-found') lines.push({ level: 'info', area: 'TeamAI Cloud', text: '이 서버에는 식별값을 알리는 창구가 없어 알리지 못했습니다', fix: '보고는 그대로 갑니다. 할 일이 없습니다', fixLabel: '할 일' });
    else lines.push(announceLine(again, fingerprint, looping));
  }
  // The last try and the last report the server took are told apart: a report refused every minute is fresh but not working.
  const last = store.last;
  const sentAt = store.lastSent ?? (last?.outcome === 'sent' ? last.at : undefined);
  const minutesSince = (at: string): number => Math.floor((Date.now() - Date.parse(at)) / MINUTE_MS);
  const goneTold = last?.outcome === 'gone' && again !== null && typeof again === 'object' && again.outcome === 'gone';
  if (!last) lines.push({ level: 'problem', area: 'TeamAI Cloud', text: '아직 보고를 보낸 적이 없습니다', fix: 'teamai cloud push' });
  else if (!goneTold) {
    const tried = minutesSince(last.at);
    const sentAgo = sentAt ? minutesSince(sentAt) : null;
    const stale = sentAgo === null || sentAgo >= 10;
    const taken = sentAgo === null ? '서버가 받아들인 보고가 아직 없습니다' : `서버가 받아들인 마지막 보고가 ${sentAgo}분 전입니다`;
    // A try ten minutes old means nothing is reporting: no loop runs, or it is stuck.
    const loopFix = looping ? '보고를 보내는 프로세스(teamai supervise 나 teamai cloud run)가 도는데 보고가 멈췄습니다. teamai cloud push 로 원인을 봅니다' : REPORT_LOOP_FIX;
    const result = last.outcome === 'sent' || last.outcome === 'unlinked' ? undefined : REPORT_RESULTS[last.outcome];
    if (result?.level === 'problem') lines.push({ level: 'problem', area: 'TeamAI Cloud', text: stale ? `${result.text}. ${taken}` : result.text, fix: result.fix, ...(result.fixLabel ? { fixLabel: result.fixLabel } : {}) });
    // With nothing reporting, the line below says so with the age; this one would repeat it.
    else if (stale && looping) lines.push({ level: 'problem', area: 'TeamAI Cloud', text: `${taken} (마지막 시도 ${tried}분 전, ${last.outcome})`, fix: tried >= 10 ? loopFix : result?.persist ?? 'teamai cloud push 로 다시 보내 결과를 봅니다' });
    else if (result) lines.push({ level: result.level, area: 'TeamAI Cloud', text: result.text, fix: result.fix, ...(result.fixLabel ? { fixLabel: result.fixLabel } : {}) });
  }
  // Linked, and the one report setup sent may be the last: nothing goes on reporting.
  if (!looping && !goneTold) lines.push({ level: 'problem', area: 'TeamAI Cloud', text: `연결됐지만 보고를 보내는 프로세스가 돌고 있지 않습니다 (${sentAt ? `서버가 받아들인 마지막 보고 ${minutesSince(sentAt)}분 전` : '서버가 받아들인 보고 없음'})`, fix: REPORT_LOOP_FIX });
  // Windows and macOS: without the sign-in task or login item nothing reports once the terminal is closed (autostart.ts). Only asked, never changed.
  if (!goneTold && await (options.autostart ?? autostartPresent)() === false) lines.push({ level: 'problem', area: 'TeamAI Cloud', text: NO_AUTOSTART, fix: 'teamai autostart on' });
  if (!lines.some((l) => l.level === 'problem' || l.level === 'wait')) lines.unshift({ level: 'ok', area: 'TeamAI Cloud', text: `연결됨. 장비 이름 ${name}, 서버 ${store.origin}, 장비 키 지문 ${fingerprint}${sentAt ? `, 서버가 받아들인 마지막 보고 ${sentAt}` : ''}` });
  lines.push({ level: 'info', area: 'TeamAI Cloud', text: `알린 식별값: ${describeHost(host)}` });
  return lines;
}

// installRoot: the checkout to look at for a newer commit; by default the one this teamai was built in (none for a source run).
// reportingPid: what sends reports (supervisor.ts), for tests.
// autostart: whether Windows' sign-in task or macOS' login item exists, null elsewhere or when it cannot be asked (autostart.ts), for tests.
// installedVersion, runningBuilds: the build on disk and what the running relay and supervise name (restart.ts), for tests.
export interface DoctorOptions { signal?: AbortSignal; readHost?: HostReader; random?: () => number; installRoot?: string | null; reportingPid?: () => Promise<number | null>; autostart?: () => Promise<boolean | null>; installedVersion?: string; runningBuilds?: () => Promise<Running> }

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorLine[]> {
  const lines = await checkInstall();
  // Whether choa712/team-ai main has a newer commit: one short git ls-remote; offline is one neutral line.
  const root = options.installRoot === undefined ? await installRoot() : options.installRoot;
  if (root) lines.push(...await updateNotice(root));
  // A missing or malformed file is reported by checkInstall; the login check needs a real one.
  const config = await readConfigFile();
  lines.push(...await checkRelay(options.installedVersion ?? await installedVersion(root), options.runningBuilds ?? runningBuilds));
  // One check failing must not take the lines already gathered with it. The error is not quoted: it can carry file contents.
  if (typeof config === 'object') {
    try { lines.push(...await checkLogins(config)); } catch { lines.push({ level: 'problem', area: '로그인', text: `계정 상태를 읽지 못했습니다 (${paths().config} 이나 ${paths().state} 의 내용이 맞지 않습니다)`, fix: 'teamai status 로 계정이 보이는지 확인하고, 보이지 않으면 teamai login 으로 다시 등록합니다', fixLabel: '할 일' }); }
  }
  // A lock another teamai command holds too long, or a save that fails, is one line too.
  try { lines.push(...await checkCloud(options)); } catch { lines.push({ level: 'problem', area: 'TeamAI Cloud', text: '상태를 확인하지 못했습니다 (다른 teamai 명령이 연결 정보를 쓰는 중이거나, 이 PC 의 식별값을 읽지 못했습니다)', fix: '잠시 뒤 teamai doctor 를 다시 실행합니다. 그래도 같으면 teamai cloud status 의 내용을 관리자에게 알립니다', fixLabel: '할 일' }); }
  return lines;
}

// `teamai doctor --fix`: does what doctor's lines say and is safe to do without a person, then doctor looks again.
// - A relay or supervise on another build: restartStale, as after `teamai update`. It restarts only what the sign-in
//   task or login item brings back and only once the relay says it relays no request and renews no token; a relay
//   nothing supervises is left running and named, since sessions open on it would find no relay before the next prompt.
// - Windows, a linked PC (doctor printed that line) whose sign-in task is missing: `teamai autostart on`; a task an
//   elevated window made is used as it is only when it runs exactly what `on` would write. A task the person
//   switched off stays off: that is their choice, and the line says how to switch it on. macOS, a linked Mac with
//   no login item plist: `teamai autostart on` too (a loaded item is never touched, autostart.ts).
// - A link the server released: doctor has no announce value (it is deleted once approved), so it says to run the
//   administrator's setup line again; setup then sets the old link aside and announces in the same run.
// Nothing else is changed. Plain `teamai doctor` stays read-only.
export interface FixOptions {
  installed?: string;
  restart?: (installed: string) => Promise<string[]>;
  platform?: NodeJS.Platform;
  autostartState?: () => Promise<TaskState | null>;
  autostartOn?: () => Promise<AutostartResult>;
}
export async function fixDoctor(found: DoctorLine[], options: FixOptions = {}): Promise<string[]> {
  const out: string[] = [];
  const installed = options.installed ?? await installedVersion(await installRoot());
  for (const line of await (options.restart ?? ((v: string) => restartStale({ installed: v, changed: false })))(installed)) out.push(`[중계] ${line}`);
  const platform = options.platform ?? process.platform;
  const state = (platform === 'win32' || platform === 'darwin') && found.some((line) => line.area === 'TeamAI Cloud' && line.text === NO_AUTOSTART) ? await (options.autostartState ?? autostartTaskState)() : null;
  if (state === 'off') out.push(platform === 'darwin'
    ? '[그대로] 로그인 작업: launchctl disable 로 꺼 둔 로그인 항목은 켜지 않았습니다. 다시 쓰려면 launchctl enable gui/$(id -u)/com.teamai.proxy 뒤에 teamai autostart on 을 실행합니다'
    : '[그대로] 로그인 작업: 작업 스케줄러에서 꺼 둔 작업은 켜지 않았습니다. 다시 쓰려면 teamai autostart on 을 실행합니다');
  if (state === 'absent') {
    try {
      const result = await (options.autostartOn ?? (() => autostartOn({ start: true })))();
      for (const line of result.lines) out.push(`${result.ok ? '[고침]' : '[그대로]'} 로그인 작업: ${line}`);
    }
    catch (error) { out.push(`[그대로] 로그인 작업: ${(error as Error).message}. 관리자에게 이 줄을 전합니다`); }
  }
  if (found.some((line) => line.area === 'TeamAI Cloud' && RELEASED.test(line.text))) {
    out.push('[할 일] TeamAI Cloud: 서버에서 이 PC 의 등록이 해제돼 있습니다. 관리자가 알린 teamai setup 한 줄을 다시 실행하면 이 PC 의 예전 등록을 옆에 옮겨 두고 같은 줄로 다시 알립니다');
  }
  if (!out.length) out.push('[안내] 저절로 고칠 것이 없습니다');
  return out;
}
