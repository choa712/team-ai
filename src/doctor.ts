// `teamai doctor` (plan 13 T10, D-043): looks at the install, the relay, the
// logins and the TeamAI Cloud link, and says for each problem what is wrong
// and what to run, one Korean line each. The TeamAI Cloud results follow the
// plan's table (waiting, rejected, full, source limit, busy, refused,
// unlinked). Nothing printed is a token, a key, an account address in full or
// a MAC address: addresses are masked as reports mask them, identification
// values are counted, and only the device key's fingerprint is shown.
import { access, constants } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { announceAdvice, announceIdentity, deviceFingerprint, loadCloud, packageVersion, pollAnnounce, printable, type AnnounceRecord, type CloudStore, type HostReader } from './cloud.js';
import { groupedFingerprint, type AnnounceOutcome } from './cloud-protocol.js';
import { refreshErrorKind } from './frame.js';
import { describeHost, readHostIdentity } from './host-identity.js';
import { maskLabel } from './redact.js';
import { recordedServerPid, runningPid } from './runtime.js';
import { loadConfig, loadState, paths } from './storage.js';
import { recordedSupervisorPid } from './supervisor.js';
import type { TeamAIConfig } from './types.js';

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

// Node, the package, config.json and the command on PATH. `fatal` marks what setup cannot go on without.
export async function checkInstall(): Promise<DoctorLine[]> {
  const lines: DoctorLine[] = [];
  const node = process.versions.node; const major = Number(node.split('.')[0]);
  if (!(major >= 20)) lines.push({ level: 'problem', area: '설치', text: `Node 20 이상이 필요합니다 (지금 v${node})`, fix: 'Node 20 이상을 설치한 뒤 scripts/install.sh --no-shell 을 다시 실행합니다 (Windows: scripts\\install.cmd)', fatal: true });
  // The parse error is not repeated: it can quote the file, which holds the relay's client token.
  try { await loadConfig(); } catch { lines.push({ level: 'problem', area: '설치', text: `${paths().config} 을 읽지 못했습니다`, fix: '그 파일을 다른 이름으로 옮긴 뒤 teamai login 으로 다시 만듭니다', fatal: true }); }
  const command = await onPath('teamai');
  if (!command) lines.push({ level: 'problem', area: '설치', text: 'teamai 명령이 PATH 에 없습니다', fix: '설치 폴더에서 scripts/install.sh --no-shell 을 다시 실행하고, 안내한 폴더를 PATH 에 넣습니다 (Windows: scripts\\install.cmd)' });
  if (!lines.length) lines.push({ level: 'ok', area: '설치', text: `TeamAI ${await packageVersion()}, Node v${node}, teamai 명령 있음` });
  return lines;
}

async function checkRelay(): Promise<DoctorLine> {
  const recorded = await recordedServerPid();
  if (!recorded) return { level: 'problem', area: '중계', text: '꺼져 있습니다', fix: 'teamai start (늘 켜 두려면 README 의 로그인 항목처럼 teamai supervise)' };
  const healthy = await runningPid();
  if (!healthy) return { level: 'problem', area: '중계', text: `중계(pid ${recorded})가 응답하지 않습니다`, fix: 'teamai restart' };
  const supervisor = await recordedSupervisorPid();
  return { level: 'ok', area: '중계', text: `실행 중 (pid ${healthy}${supervisor ? `, supervise pid ${supervisor}` : ''})` };
}

async function checkLogins(config: TeamAIConfig): Promise<DoctorLine[]> {
  if (!config.accounts.length) return [{ level: 'problem', area: '로그인', text: '계정이 없습니다', fix: 'teamai login' }];
  const state = await loadState();
  const lines: DoctorLine[] = [];
  config.accounts.forEach((account, index) => {
    const kind = refreshErrorKind(state.accounts[account.credentialId]);
    // Masked as reports and captures mask it; the address itself is never printed.
    const who = `${account.provider} ${maskLabel(account.label, 'partial', index)}`;
    if (kind === 'unreachable') lines.push({ level: 'info', area: '로그인', text: `${who} 은 토큰 서버에 닿지 못해 다시 시도하는 중입니다`, fix: '네트워크가 돌아오면 저절로 풀립니다', fixLabel: '할 일' });
    else if (kind) lines.push({ level: 'problem', area: '로그인', text: `${who} 은 다시 로그인해야 합니다`, fix: `teamai login ${account.provider}` });
  });
  const by = (provider: string): number => config.accounts.filter((a) => a.provider === provider).length;
  const off = config.accounts.filter((a) => !a.enabled).length;
  const counts = ['claude', 'codex', 'grok'].filter((p) => by(p)).map((p) => `${p} ${by(p)}`).join(', ');
  if (!lines.some((l) => l.level === 'problem')) lines.unshift({ level: 'ok', area: '로그인', text: `계정 ${config.accounts.length}개 (${counts})${off ? `, 꺼 둔 계정 ${off}개` : ''}` });
  return lines;
}

const WAITING: readonly AnnounceOutcome[] = ['pending', 'pending-full', 'source-limit', 'busy', 'rate-limited', 'unavailable'];

function announceLine(record: AnnounceRecord, fingerprint: string, looping: boolean): DoctorLine {
  const advice = announceAdvice(record, fingerprint);
  const level: DoctorLevel = record.outcome === 'approved' ? 'ok' : WAITING.includes(record.outcome) ? 'wait' : 'problem';
  const action = WAITING.includes(record.outcome) && !looping ? `${advice.action} (저절로 다시 묻는 것은 teamai supervise 나 teamai cloud run 이 도는 동안입니다)` : advice.action;
  return { level, area: 'TeamAI Cloud', text: advice.cause, fix: action, fixLabel: '할 일' };
}

const REPORT_PROBLEMS: Record<string, { text: string; fix: string }> = {
  refused: { text: '서버가 마지막 보고를 거부했습니다 (서명이나 이 PC 의 시계)', fix: '시계를 자동으로 맞추게 한 뒤 teamai cloud push 로 다시 보냅니다' },
  unverified: { text: '마지막 보고의 응답 서명을 이 PC 가 믿는 서버 키로 확인하지 못했습니다', fix: '관리자에게 서버 키 지문을 확인합니다' },
  gone: { text: '서버가 이 장비를 해제됐다고 답했습니다', fix: '관리자에게 확인합니다. 다시 써야 하면 teamai cloud unlink 뒤에 teamai setup 을 다시 실행합니다' },
  failed: { text: '마지막 보고가 실패했습니다', fix: 'teamai cloud push 로 다시 보내 결과를 봅니다' },
  unreachable: { text: '마지막 보고가 서버에 닿지 못했습니다', fix: '네트워크와 서버 주소를 확인한 뒤 teamai cloud push 로 다시 보냅니다' },
};

async function checkCloud(options: DoctorOptions): Promise<DoctorLine[]> {
  let store: CloudStore | null;
  try { store = await loadCloud(); } catch (error) { return [{ level: 'problem', area: 'TeamAI Cloud', text: (error as Error).message.replace(/; run .*$/, ''), fix: 'teamai cloud unlink 뒤에 teamai setup 을 다시 실행합니다' }]; }
  if (!store) return [{ level: 'info', area: 'TeamAI Cloud', text: '연결되어 있지 않습니다', fix: '관리자가 알린 teamai setup 한 줄을 실행합니다. TeamAI Cloud 를 쓰지 않으면 할 일이 없습니다', fixLabel: '할 일' }];
  const fingerprint = groupedFingerprint(deviceFingerprint(store));
  const looping = (await recordedSupervisorPid()) !== null;
  const readHost: HostReader = options.readHost ?? (() => readHostIdentity());
  const host = await readHost();
  const lines: DoctorLine[] = [];
  if (!store.collectorId && store.announce) {
    // Asking now is what doctor is for: the answer is the plan's result table.
    const polled = await pollAnnounce({ signal: options.signal, readHost: () => Promise.resolve(host), random: options.random });
    if (!polled) return [{ level: 'info', area: 'TeamAI Cloud', text: '연결되어 있지 않습니다', fix: '관리자가 알린 teamai setup 한 줄을 실행합니다', fixLabel: '할 일' }];
    if (polled.linked) lines.push({ level: 'ok', area: 'TeamAI Cloud', text: `방금 승인을 확인했습니다. 장비 이름 ${polled.linked.machineName}, 서버 ${store.origin}, 장비 키 지문 ${fingerprint}`, fix: 'teamai cloud push 로 첫 보고를 보냅니다 (teamai supervise 나 teamai cloud run 이 돌면 저절로 보냅니다)', fixLabel: '할 일' });
    else lines.push(announceLine(polled.record, fingerprint, looping));
    lines.push({ level: 'info', area: 'TeamAI Cloud', text: `서버 ${store.origin}, 장비 키 지문 ${fingerprint}, 알린 식별값: ${describeHost(host)}` });
    return lines;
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
  const last = store.last;
  const problem = last ? REPORT_PROBLEMS[last.outcome] : undefined;
  if (!last) lines.push({ level: 'problem', area: 'TeamAI Cloud', text: '아직 보고를 보낸 적이 없습니다', fix: 'teamai cloud push' });
  else if (problem && !(last.outcome === 'gone' && again && typeof again === 'object' && again.outcome === 'gone')) lines.push({ level: 'problem', area: 'TeamAI Cloud', ...problem });
  else {
    const minutes = Math.floor((Date.now() - Date.parse(last.at)) / MINUTE_MS);
    if (minutes >= 10) lines.push({ level: 'problem', area: 'TeamAI Cloud', text: `마지막 보고가 ${minutes}분 전입니다`, fix: looping ? 'teamai supervise 가 도는데 보고가 멈췄습니다. teamai cloud push 로 원인을 봅니다' : 'teamai cloud run (늘 켜 두려면 README 의 로그인 항목처럼 teamai supervise)' });
  }
  if (!lines.some((l) => l.level === 'problem' || l.level === 'wait')) lines.unshift({ level: 'ok', area: 'TeamAI Cloud', text: `연결됨. 장비 이름 ${name}, 서버 ${store.origin}, 장비 키 지문 ${fingerprint}${last ? `, 마지막 보고 ${last.at}` : ''}` });
  lines.push({ level: 'info', area: 'TeamAI Cloud', text: `알린 식별값: ${describeHost(host)}` });
  return lines;
}

export interface DoctorOptions { signal?: AbortSignal; readHost?: HostReader; random?: () => number }

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorLine[]> {
  const lines = await checkInstall();
  let config: TeamAIConfig | null = null;
  try { config = await loadConfig(); } catch { /* reported by checkInstall */ }
  lines.push(await checkRelay());
  if (config) lines.push(...await checkLogins(config));
  lines.push(...await checkCloud(options));
  return lines;
}
