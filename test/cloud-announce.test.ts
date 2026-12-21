// A PC announcing itself to TeamAI Cloud and waiting for approval (bs-teamai-cloud
// docs/security-design.md 4.10, plan 13 T9 and T10), against the stand-in
// server in cloud-fake.ts. Every key, value, address and account is made up per
// test; the identification values are given, never read from this machine.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { announceIdentity, cloudStatus, linkCloud, loadCloud, markCloudRun, pollAnnounce, recordedCloudRunPid, recoverHealing, reportCloud, restoreReleased, runCloudLoop, setAsideReleased, setupCloud, unlinkCloud, type CloudStore, type SetupOptions } from '../src/cloud.js';
import { announceRequestText, announceResponseText, groupedFingerprint, nextAnnounceIn, retryAfterSeconds, type AnnounceHost, type AnnounceOutcome } from '../src/cloud-protocol.js';
import { checkInstall, formatDoctorLine, runDoctor } from '../src/doctor.js';
import { defaultConfig, paths } from '../src/storage.js';
import type { PersistedState, StoredAccount, TeamAIConfig } from '../src/types.js';
import { fakeCloud, fakeRelay, type AnnounceAnswer, type FakeCloud, type FakeRelay } from './cloud-fake.js';
import { rekeyIdentity } from '../src/rekey.js';
// A report moves old-form keys first (rekey.ts); no test asks the real Claude profile endpoint.
rekeyIdentity.claude = async () => null;

const HOST: AnnounceHost = { name: 'test-pc', osFamily: 'macos', osVersion: '15.2', macs: ['10:20:30:40:50:01', '20:30:40:50:60:02'] };
const readHost = (): Promise<AnnounceHost> => Promise.resolve(HOST);
// Doctor's question about the sign-in task or login item, for the checks that are not about it: not answered, so the
// machine the tests run on (a Mac with or without ~/Library/LaunchAgents/com.teamai.proxy.plist, a Windows PC with or
// without the task) changes no line. The question itself is tested below with its own answers.
const notAsked = async (): Promise<boolean | null> => null;
const VALUE = 'ABCD-EFGH-JKMN-PQRS';
const ACCOUNTS: StoredAccount[] = [
  { id: 'acct-1:org-1', provider: 'claude', label: 'alice@example.com', enabled: true, priority: null, credentialId: 'claude:alice', createdAt: '2026-11-01T00:00:00.000Z' },
  { id: 'ws-1:user-1', provider: 'codex', label: 'bob@example.com', enabled: true, priority: null, credentialId: 'codex:bob', createdAt: '2026-11-01T00:00:00.000Z' },
];
const STATE: PersistedState = { version: 1, accounts: { 'claude:alice': { usage: 0.5, resetsAt: null, cooldownUntil: null, lastUsed: null, error: 'refresh rejected (401)', errorKind: 'refused' } } } as unknown as PersistedState;

interface World { dir: string; cloud: FakeCloud; relay: FakeRelay; secrets: string[] }

async function world(options: { open?: boolean } = {}): Promise<World> {
  const dir = await mkdtemp(join(tmpdir(), 'teamai-announce-')); process.env.TEAMAI_HOME = dir;
  const token = `tai-${randomBytes(24).toString('base64url')}`;
  const relay = await fakeRelay(dir, token);
  const config: TeamAIConfig = { ...defaultConfig(), proxy: { ...defaultConfig().proxy, clientToken: token, controlPort: relay.port }, accounts: ACCOUNTS.map((a) => ({ ...a })) };
  await writeFile(join(dir, 'config.json'), JSON.stringify(config));
  const secrets = [token, `sk-ant-oat01-${randomBytes(30).toString('base64url')}`];
  await writeFile(join(dir, 'credentials.json'), JSON.stringify({ 'claude:alice': { accessToken: secrets[1], refreshToken: 'r', expiresAt: 0, accountId: 'acct-1' } }));
  await writeFile(join(dir, 'state.json'), JSON.stringify(STATE));
  const cloud = await fakeCloud();
  if (options.open !== false) cloud.announceValue = VALUE;
  return { dir, cloud, relay, secrets };
}
async function done(w: World): Promise<void> { await w.relay.close(); await w.cloud.close(); }

// Setup with a clock that moves only when it sleeps, so ten minutes of asking take no time.
function setupWith(w: World, extra: Partial<SetupOptions> & { onSleep?: (count: number) => void | Promise<void> } = {}): { run: () => ReturnType<typeof setupCloud>; lines: string[]; sleeps: number[] } {
  const lines: string[] = []; const sleeps: number[] = []; let clock = Date.now();
  const options: SetupOptions = {
    url: w.cloud.url, serverKey: w.cloud.key.fingerprint, announce: VALUE, log: (line) => lines.push(line), readHost, random: () => 0.5,
    now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms; await extra.onSleep?.(sleeps.length); },
    ...extra,
  };
  return { run: () => setupCloud(options), lines, sleeps };
}

test('the announce texts are the server\'s, line for line', () => {
  assert.equal(announceRequestText('https://teamai.example.test', 'PUBKEY', 1_700_000_000, 'ab'.repeat(32)), ['teamai-cloud-announce-v1', 'https://teamai.example.test', 'POST', '/api/v1/collectors/announce', 'PUBKEY', '1700000000', 'ab'.repeat(32)].join('\n'));
  assert.equal(announceResponseText('https://teamai.example.test', 'PUBKEY', 1_700_000_000, 'aa', 200, 'bb'), ['teamai-cloud-announce-response-v1', 'https://teamai.example.test', 'PUBKEY', '1700000000', 'aa', '200', 'bb'].join('\n'));
});

test('setup checks the three values before anything is made or sent', async () => {
  const w = await world();
  try {
    const bad: Array<Partial<SetupOptions>> = [
      { url: 'http://teamai.example.com' }, { url: 'https://teamai.example.com/path' },
      { serverKey: 'abc' }, { serverKey: `${w.cloud.key.fingerprint}0` }, { serverKey: 'g'.repeat(20) },
      { announce: VALUE.toLowerCase() }, { announce: VALUE.replaceAll('-', '') }, { announce: 'ABCD-EFGH-JKMN-PQRI' }, { announce: `${VALUE} ` }, { announce: `${VALUE}-ABCD` },
    ];
    for (const options of bad) {
      await assert.rejects(setupWith(w, options).run(), /--url|--server-key|--announce/, JSON.stringify(options));
    }
    assert.equal(w.cloud.announces.length, 0, 'nothing was sent');
    assert.equal(await loadCloud(), null, 'no key was made');
  } finally { await done(w); }
});

test('setup announces, waits, and takes the signed approval; reports go on with the same key', async () => {
  const w = await world();
  try {
    const setup = setupWith(w, { onSleep: (count) => { if (count === 2) w.cloud.approve(); } });
    const result = await setup.run();
    assert.deepEqual(result, { ok: true, outcome: 'approved' });
    const store = await loadCloud(); assert(store);
    const fingerprint = groupedFingerprint(createdFingerprint(store.publicKey));
    assert.ok(setup.lines.includes(`승인 대기 중입니다. 관리자에게 이 지문을 알려 주세요: ${fingerprint}`), setup.lines.join('\n'));
    assert.ok(setup.lines.some((l) => l.startsWith('승인됐습니다. 장비 이름 test-mbp (dev)')));
    assert.ok(setup.lines.some((l) => l.startsWith('첫 보고를 보냈습니다')), setup.lines.join('\n'));
    assert.equal(store.collectorId, w.cloud.collectorId); assert.equal(store.serverFingerprint, w.cloud.key.fingerprint);
    assert.equal(store.announce, undefined, 'the announce value is gone once approved');
    assert.equal((await readFile(paths().cloud, 'utf8')).includes(VALUE), false);
    assert.equal((await readFile(paths().cloud, 'utf8')).includes(HOST.macs[0]!), false, 'no identification value is kept on disk');
    // Three asks, one key; each body only the window's fields, the values as given.
    assert.equal(w.cloud.announces.length, 3);
    assert.equal(new Set(w.cloud.announces.map((a) => a.body.publicKey)).size, 1);
    for (const a of w.cloud.announces) {
      assert.deepEqual(Object.keys(a.body).sort(), ['announce', 'collectorVersion', 'host', 'publicKey', 'serverKey']);
      assert.deepEqual(a.body.host, HOST);
      assert.doesNotMatch(a.text, /accounts|usage|events|token|alice|sk-ant/);
    }
    // Asked once a minute plus up to 30% (random 0.5 here: 15%).
    assert.deepEqual(setup.sleeps, [69_000, 69_000]);
    // The first report went out signed by the announced key, and the next one does too.
    assert.equal(w.cloud.reports.length, 1);
    assert.equal((await reportCloud()).outcome, 'sent');
    for (const secret of w.secrets) assert.equal(w.cloud.reports.some((r) => r.text.includes(secret)), false);
  } finally { await done(w); }
});

// The device key's fingerprint as the dashboard computes it: SHA-256 of the raw key, 20 hex digits.
function createdFingerprint(publicKey: string): string { return createHash('sha256').update(Buffer.from(publicKey, 'base64url')).digest('hex').slice(0, 20); }

test('an approval that does not verify against the install line\'s key is not taken, and nothing changes', async () => {
  for (const signature of ['none', 'other-key', 'wrong-status', 'other-request', 'other-server-key'] as const) {
    const w = await world();
    try {
      await setupWith(w, { waitMs: 0 }).run();
      const before = await loadCloud(); assert(before?.announce);
      const approved = { status: 'approved', collectorId: w.cloud.collectorId, machineName: 'forged', serverPublicKey: w.cloud.key.spki };
      w.cloud.announceAnswers.push(() => ({ status: 200, body: approved, signature }));
      const polled = await pollAnnounce({ readHost });
      assert.equal(polled?.record.outcome, 'unverified', signature);
      const after = await loadCloud(); assert(after);
      assert.equal(after.collectorId, undefined, `${signature}: no device id`);
      assert.equal(after.serverPublicKey, undefined, `${signature}: no server key`);
      assert.equal(after.publicKey, before.publicKey, `${signature}: the key stays`);
      assert.equal(after.announce?.value, VALUE, `${signature}: still waiting`);
      await assert.rejects(reportCloud(), /waiting for an administrator/, 'no report before a signed approval');
    } finally { await done(w); }
  }
  // A 200 that is not an approval, signed or not, is the same.
  const w = await world();
  try {
    await setupWith(w, { waitMs: 0 }).run();
    w.cloud.announceAnswers.push(() => ({ status: 200, body: { status: 'pending' }, signature: 'good' }));
    assert.equal((await pollAnnounce({ readHost }))?.record.outcome, 'unverified');
    assert.equal((await loadCloud())?.collectorId, undefined);
  } finally { await done(w); }
});

test('403 and 410 delete nothing and slow the asking to once a day', async () => {
  for (const [state, outcome] of [['rejected', 'rejected'], ['unlinked', 'gone']] as const) {
    const w = await world();
    try {
      await setupWith(w, { waitMs: 0 }).run();
      const before = await loadCloud();
      w.cloud.setState(state);
      const asked = Date.now();
      const polled = await pollAnnounce({ readHost, random: () => 0 });
      assert.equal(polled?.record.outcome, outcome);
      const after = await loadCloud(); assert(after?.announce);
      assert.equal(after.publicKey, before!.publicKey, `${outcome}: the key is kept`);
      const next = Date.parse(after.announce.nextAt!) - asked;
      assert.ok(next >= 24 * 3_600_000 - 1_000 && next <= 24 * 3_600_000 + 5_000, `${outcome}: ${next}`);
      // Setup says what happened and stops; the key is still there.
      const setup = setupWith(w);
      assert.deepEqual(await setup.run(), { ok: false, outcome });
      assert.match(setup.lines.at(-1)!, outcome === 'rejected' ? /관리자가 이 PC 를 거절했습니다\. 할 일: .*teamai cloud unlink/ : /장비 등록이 해제됐습니다/);
      assert.equal((await loadCloud())?.publicKey, before!.publicKey);
    } finally { await done(w); }
  }
});

test('a 400 blanks only the identification values it names, for that one request; the next ask sends them again', async () => {
  const w = await world();
  try {
    await setupWith(w, { waitMs: 0 }).run();
    const start = w.cloud.announces.length;
    w.cloud.announceAnswers.push(() => ({ status: 400, body: { error: 'bad_request', fields: ['host.name', 'host.macs'] } }));
    assert.equal((await pollAnnounce({ readHost }))?.record.outcome, 'pending');
    const [refused, retried] = w.cloud.announces.slice(start);
    assert.deepEqual(refused!.body.host, HOST);
    assert.deepEqual(retried!.body.host, { ...HOST, name: null, macs: [] }, 'blanked, the rest as it was');
    assert.equal(retried!.body.publicKey, refused!.body.publicKey);
    await pollAnnounce({ readHost });
    assert.deepEqual(w.cloud.announces.at(-1)!.body.host, HOST, 'the original values next time');

    // Anything outside the four, no list, or a list that blanks nothing new: not followed.
    for (const body of [{ error: 'bad_request', fields: ['publicKey'] }, { error: 'bad_request', fields: ['host.name', 'serverKey'] }, { error: 'bad_request' }, { error: 'bad_request', fields: [] }, { error: 'bad_request', fields: 'host.name' }]) {
      const before = w.cloud.announces.length;
      w.cloud.announceAnswers.push(() => ({ status: 400, body }));
      const polled = await pollAnnounce({ readHost });
      assert.equal(polled?.record.outcome, 'bad-request', JSON.stringify(body));
      assert.equal(w.cloud.announces.length - before, 1, `${JSON.stringify(body)}: no second request`);
    }
    // Two 400s in a row: two requests, then the next ask; the names are kept for doctor.
    const before = w.cloud.announces.length;
    w.cloud.announceAnswers.push(() => ({ status: 400, body: { error: 'bad_request', fields: ['host.osVersion'] } }), () => ({ status: 400, body: { error: 'bad_request', fields: ['host.osVersion'] } }));
    const twice = await pollAnnounce({ readHost });
    assert.equal(w.cloud.announces.length - before, 2);
    assert.deepEqual(twice?.record.fields, ['host.osVersion']);
    assert.equal((await loadCloud())?.announce?.value, VALUE, 'nothing deleted');

    // OS is one of the three values (plan 13): the server names its two fields apart, and either blanks both.
    for (const named of ['host.osVersion', 'host.osFamily']) {
      const start = w.cloud.announces.length;
      w.cloud.announceAnswers.push(() => ({ status: 400, body: { error: 'bad_request', fields: [named] } }));
      await pollAnnounce({ readHost });
      assert.deepEqual(w.cloud.announces[start + 1]!.body.host, { ...HOST, osFamily: null, osVersion: null }, named);
    }
  } finally { await done(w); }
});

test('Retry-After is followed up to an hour; every wait gets 0-30% more', async () => {
  for (const [header, expected] of [['120', 120], ['3600', 3600], [' 60 ', 60], ['3601', null], ['999999', null], ['0', null], ['-5', null], ['1.5', null], ['abc', null], ['', null], [null, null], ['Wed, 21 Oct 2026 07:28:00 GMT', null]] as const) {
    assert.equal(retryAfterSeconds(header), expected, String(header));
  }
  const now = Date.now(); const day = 86_400_000;
  const next = (outcome: AnnounceOutcome, extra: Partial<Parameters<typeof nextAnnounceIn>[0]> = {}) => nextAnnounceIn({ outcome, foreground: false, sinceMs: now, now, failures: 0, retryAfterSec: null, random: () => 0, ...extra }).delayMs;
  assert.equal(next('pending'), 600_000);
  assert.ok(next('pending', { random: () => 0.999_999 }) <= 780_000 && next('pending', { random: () => 0.999_999 }) > 779_000);
  assert.equal(next('pending', { foreground: true }), 60_000);
  assert.equal(next('pending', { sinceMs: now - 8 * day }), 3_600_000, 'hourly after 7 days');
  assert.equal(next('rejected'), day); assert.equal(next('gone'), day);
  assert.equal(next('source-limit', { retryAfterSec: 3600 }), 3_600_000);
  assert.equal(next('pending-full', { retryAfterSec: 3600, random: () => 0.5 }), 4_140_000, 'the hour, plus its share of the random wait');
  assert.equal(next('busy', { retryAfterSec: 30 }), 600_000, 'a shorter Retry-After does not hurry the usual interval');
  assert.equal(next('busy', { retryAfterSec: null }), 600_000);
  // A missing or unverifiable answer doubles the wait up to the hour.
  assert.deepEqual([1, 2, 3, 4].map((f) => nextAnnounceIn({ outcome: 'unverified', foreground: false, sinceMs: now, now, failures: f - 1, retryAfterSec: null, random: () => 0 })), [{ delayMs: 1_200_000, failures: 1 }, { delayMs: 2_400_000, failures: 2 }, { delayMs: 3_600_000, failures: 3 }, { delayMs: 3_600_000, failures: 4 }]);

  // Against the server: the stored time of the next ask.
  for (const [headers, low, high] of [[{ 'retry-after': '3600' }, 3600, 4680], [{ 'retry-after': '999999' }, 600, 780], [{}, 600, 780]] as const) {
    const w = await world();
    try {
      await setupWith(w, { waitMs: 0 }).run();
      w.cloud.announceAnswers.push(() => ({ status: 429, body: { error: 'source_limit' }, headers: { ...headers } }));
      const asked = Date.now();
      const polled = await pollAnnounce({ readHost });
      assert.equal(polled?.record.outcome, 'source-limit');
      const wait = (Date.parse((await loadCloud())!.announce!.nextAt!) - asked) / 1000;
      assert.ok(wait >= low - 1 && wait <= high + 5, `${JSON.stringify(headers)}: ${wait}s`);
    } finally { await done(w); }
  }
});

test('setup stops waiting in the foreground when the server asks for longer than its ten minutes', async () => {
  const w = await world();
  try {
    w.cloud.announceAnswers.push(() => ({ status: 503, body: { error: 'pending_full' }, headers: { 'retry-after': '3600' } }));
    const setup = setupWith(w);
    assert.deepEqual(await setup.run(), { ok: false, outcome: 'waiting' });
    assert.equal(w.cloud.announces.length, 1);
    assert.deepEqual(setup.sleeps, []);
    assert.ok(setup.lines.some((l) => l.startsWith('승인 대기 줄이 전체 상한에 닿았습니다. 서버는 60분 뒤에 다시 물으라고 했습니다.')), setup.lines.join('\n'));
    assert.match(setup.lines.at(-1)!, /여기서 기다리기를 멈춥니다/);
    // Pending for the whole ten minutes: about ten asks, then the loop takes over.
    const pending = setupWith(w);
    assert.deepEqual(await pending.run(), { ok: true, outcome: 'waiting' });
    assert.ok(pending.sleeps.length >= 7 && pending.sleeps.length <= 9, String(pending.sleeps.length));
    assert.match(pending.lines.at(-1)!, /10분 안에 승인되지 않았습니다/);
  } finally { await done(w); }
});

test('one key per server: setup again keeps it, another server needs unlink first', async () => {
  const w = await world(); const other = await fakeCloud(); other.announceValue = VALUE;
  try {
    await setupWith(w, { waitMs: 0 }).run();
    const first = await loadCloud();
    const again = setupWith(w, { waitMs: 0 }); await again.run();
    assert.ok(again.lines.includes('장비 키: 이 서버에 쓰던 키를 그대로 씁니다.'));
    assert.equal((await loadCloud())!.publicKey, first!.publicKey);
    assert.equal((await loadCloud())!.announce!.firstAt, first!.announce!.firstAt);
    assert.equal(new Set(w.cloud.announces.map((a) => a.body.publicKey)).size, 1, 'the waiting row does not grow');
    await assert.rejects(setupWith(w, { url: other.url, serverKey: other.key.fingerprint, waitMs: 0 }).run(), /teamai cloud unlink/);
    assert.equal(other.announces.length, 0);
    assert.match(await cloudStatus(), /waiting for an administrator.*\n {2}device key {5}[0-9a-f ]{24}/);
    assert.match(await unlinkCloud(), /Dropped this PC's announcement/);
    await setupWith(w, { waitMs: 0 }).run();
    assert.notEqual((await loadCloud())!.publicKey, first!.publicKey, 'a new key only after unlink');
  } finally { await done(w); await other.close(); }
});

test('a code enrollment while waiting uses the waiting key', async () => {
  const w = await world();
  try {
    await setupWith(w, { waitMs: 0 }).run();
    const waiting = await loadCloud();
    await linkCloud(w.cloud.registration, w.cloud.url);
    assert.equal(w.cloud.enrollRequests[0]!.publicKey, waiting!.publicKey);
    const linked = await loadCloud();
    assert.equal(linked!.collectorId, w.cloud.collectorId); assert.equal(linked!.announce, undefined); assert.equal(linked!.pending, undefined);
  } finally { await done(w); }
});

test('a linked PC: setup says so and announces its values again; a changed install line changes nothing', async () => {
  const w = await world();
  try {
    await linkCloud(w.cloud.registration, w.cloud.url);
    const setup = setupWith(w);
    assert.deepEqual(await setup.run(), { ok: true, outcome: 'already-linked' });
    assert.match(setup.lines[0]!, /^이미 연결돼 있습니다\. 장비 이름 test-mbp \(dev\)/);
    assert.equal(w.cloud.announces.length, 1);
    assert.equal('announce' in w.cloud.announces[0]!.body, false, 'a known key sends no announce value');
    assert.equal((await loadCloud())!.identity?.last?.outcome, 'approved');
    // Not again within the day unless asked; asked again after a change, once the day has passed.
    assert.equal(await announceIdentity({ readHost }), 'not-due');
    const mismatch = setupWith(w, { serverKey: '0'.repeat(20) });
    assert.deepEqual(await mismatch.run(), { ok: false, outcome: 'server-key-mismatch' });
    assert.equal(w.cloud.announces.length, 1);
    // A signed approval naming another device is not this one's.
    const store = (await loadCloud())!; store.identity!.checkedAt = new Date(Date.now() - 2 * 86_400_000).toISOString();
    await writeFile(paths().cloud, JSON.stringify(store));
    w.cloud.announceAnswers.push(() => ({ status: 200, body: { status: 'approved', collectorId: `col_${'0'.repeat(32)}`, machineName: 'x', serverPublicKey: w.cloud.key.spki }, signature: 'good' }));
    const changed = await announceIdentity({ readHost: () => Promise.resolve({ ...HOST, name: 'renamed-pc' }) });
    assert.equal(typeof changed === 'object' && changed?.outcome, 'unverified');
    assert.equal((await loadCloud())!.collectorId, w.cloud.collectorId);
    // A send that got no usable answer is tried again in an hour, not held for the day.
    const renamed = (): Promise<typeof HOST> => Promise.resolve({ ...HOST, name: 'renamed-pc' });
    const held = (await loadCloud())!; const retryIn = Date.parse(held.identity!.retryAt!) - Date.now();
    assert.ok(retryIn > 55 * 60_000 && retryIn <= 60 * 60_000, String(retryIn));
    assert.equal(await announceIdentity({ readHost: renamed }), 'not-due');
    held.identity!.retryAt = new Date(Date.now() - 1000).toISOString(); await writeFile(paths().cloud, JSON.stringify(held));
    const sent = await announceIdentity({ readHost: renamed });
    assert.equal(typeof sent === 'object' && sent?.outcome, 'approved');
    assert.equal((await loadCloud())!.identity?.retryAt, undefined);
    assert.equal(await announceIdentity({ readHost: renamed }), 'not-due');
    // A lost answer may have changed the server: with a retry owed, values that read as the approved ones go again.
    const owed = (await loadCloud())!; const approvedHost = (): Promise<typeof HOST> => Promise.resolve({ ...HOST, name: 'renamed-pc' });
    owed.identity!.checkedAt = new Date(Date.now() - 2 * 86_400_000).toISOString(); await writeFile(paths().cloud, JSON.stringify(owed));
    assert.equal(await announceIdentity({ readHost: approvedHost }), 'unchanged');
    const before = w.cloud.announces.length;
    owed.identity!.retryAt = new Date(Date.now() - 1000).toISOString(); await writeFile(paths().cloud, JSON.stringify(owed));
    const again = await announceIdentity({ readHost: approvedHost });
    assert.equal(typeof again === 'object' && again?.outcome, 'approved');
    assert.equal(w.cloud.announces.length, before + 1);
    assert.equal((await loadCloud())!.identity?.retryAt, undefined);
    // A 5xx is a passing failure: the changed values go again in an hour, not after a day.
    const late = (await loadCloud())!; late.identity!.checkedAt = new Date(Date.now() - 2 * 86_400_000).toISOString(); await writeFile(paths().cloud, JSON.stringify(late));
    w.cloud.announceAnswers.push(() => ({ status: 502, body: { error: 'bad_gateway' } }));
    const failed = await announceIdentity({ readHost: () => Promise.resolve({ ...HOST, name: 'third-name' }) });
    assert.equal(typeof failed === 'object' && failed?.outcome, 'failed');
    const failedIn = Date.parse((await loadCloud())!.identity!.retryAt!) - Date.now();
    assert.ok(failedIn > 55 * 60_000 && failedIn <= 60 * 60_000, String(failedIn));
    // Two background loops both find it due: one sends, the other finds the first one's answer under the lock and sends nothing.
    const both = (await loadCloud())!; both.identity!.retryAt = new Date(Date.now() - 1000).toISOString(); await writeFile(paths().cloud, JSON.stringify(both));
    const sentBefore = w.cloud.announces.length;
    const pair = await Promise.all([announceIdentity({ readHost: () => Promise.resolve({ ...HOST, name: 'loop-one' }) }), announceIdentity({ readHost: () => Promise.resolve({ ...HOST, name: 'loop-two' }) })]);
    assert.equal(w.cloud.announces.length, sentBefore + 1, 'one request for the two loops');
    assert.equal(pair.filter((r) => r === 'not-due').length, 1);
    // Setup on a linked PC: a server that no longer takes the device fails the run and keeps the key; a passing failure does not.
    w.cloud.announceAnswers.push(() => ({ status: 410, body: { error: 'gone' } }));
    const released = setupWith(w);
    assert.deepEqual(await released.run(), { ok: false, outcome: 'gone' });
    assert.ok(released.lines.some((l) => l.includes('장비 등록이 해제됐습니다')) && released.lines.some((l) => l.startsWith('할 일: ')), released.lines.join('\n'));
    assert.equal((await loadCloud())!.collectorId, w.cloud.collectorId);
    w.cloud.announceAnswers.push(() => ({ status: 502, body: { error: 'bad_gateway' } }));
    assert.deepEqual(await setupWith(w).run(), { ok: true, outcome: 'already-linked' });
    // A cloud check that throws is one doctor line; the lines before it stay.
    const out = (await runDoctor({ readHost: () => Promise.reject(new Error('no host')), random: () => 0, autostart: notAsked })).map(formatDoctorLine);
    assert.ok(out.some((l) => l.startsWith('[문제] TeamAI Cloud: 상태를 확인하지 못했습니다')) && out.some((l) => l.includes('중계:')) && out.some((l) => l.includes('로그인:')), out.join('\n'));
  } finally { await done(w); }
});

test('the loop asks while waiting and starts reporting once approved', async () => {
  const w = await world();
  try {
    await setupWith(w, { waitMs: 0 }).run();
    const store = (await loadCloud())!; store.announce!.nextAt = new Date(Date.now() - 1000).toISOString();
    await writeFile(paths().cloud, JSON.stringify(store));
    w.cloud.approve();
    const controller = new AbortController(); const lines: string[] = [];
    const loop = runCloudLoop({ signal: controller.signal, log: (line) => lines.push(line), readHost });
    const deadline = Date.now() + 8_000;
    while (w.cloud.reports.length < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort(); await loop;
    assert.equal(w.cloud.reports.length, 1, lines.join('\n'));
    assert.deepEqual(lines.slice(0, 2), ['announce approved (HTTP 200)', 'approved as test-mbp (dev); reporting starts']);
  } finally { await done(w); }
});

test('setup takes an approval another process saved first as its own', async () => {
  const w = await world();
  try {
    // While setup sleeps, supervise's loop (or doctor) asks, gets the approval and saves it.
    const setup = setupWith(w, { onSleep: async (count) => { if (count === 1) { w.cloud.approve(); assert.ok((await pollAnnounce({ readHost }))?.linked); } } });
    assert.deepEqual(await setup.run(), { ok: true, outcome: 'approved' });
    assert.ok(setup.lines.some((l) => l.startsWith('승인됐습니다. 장비 이름 test-mbp (dev)')), setup.lines.join('\n'));
    assert.equal((await loadCloud())!.collectorId, w.cloud.collectorId);
    // The key it waited with is gone meanwhile: that is still lost, not approved.
    const lost = setupWith(w, { onSleep: async (count) => { if (count === 1) await unlinkCloud(); } });
    await unlinkCloud();
    assert.deepEqual(await lost.run(), { ok: false, outcome: 'lost' });
  } finally { await done(w); }
});

test('two background loops: the second one in keeps the wait the first one saved, and doctor sees an approval saved meanwhile', async () => {
  const w = await world();
  try {
    await setupWith(w, { waitMs: 0 }).run();
    // The first loop asked and saved a long wait; the second, entering late, does not ask again.
    w.cloud.announceAnswers.push(() => ({ status: 503, body: { error: 'pending_full' }, headers: { 'retry-after': '3600' } }));
    const first = await pollAnnounce({ readHost, random: () => 0 });
    const asked = w.cloud.announces.length;
    const second = await pollAnnounce({ readHost, onlyWhenDue: true, random: () => 0 });
    assert.equal(w.cloud.announces.length, asked, 'no second request');
    assert.equal(second?.nextAt, first?.nextAt);
    assert.ok(Date.parse(second!.nextAt!) - Date.now() > 50 * 60_000);
    // Setup and doctor ask now whatever the saved time says.
    await pollAnnounce({ readHost, random: () => 0 });
    assert.equal(w.cloud.announces.length, asked + 1);
    // Doctor read "waiting", then another process saved the approval while it read the host values.
    w.cloud.approve();
    const out = (await runDoctor({ readHost: async () => { assert.ok((await pollAnnounce({ readHost }))?.linked); return HOST; }, random: () => 0, autostart: notAsked })).map(formatDoctorLine).filter((l) => l.includes('TeamAI Cloud'));
    assert.ok(!out.some((l) => l.includes('연결되어 있지 않습니다')), out.join('\n'));
    assert.ok(out.length > 0);
  } finally { await done(w); }
});

test('setup does not take another setup\'s approval as its own', async () => {
  const w = await world(); const other = await fakeCloud(); other.announceValue = VALUE;
  try {
    // While setup for server A sleeps, another window unlinks and announces to server B, which approves.
    const first = setupWith(w, { onSleep: async (count) => {
      if (count !== 1) return;
      await unlinkCloud();
      await setupWith(w, { url: other.url, serverKey: other.key.fingerprint, waitMs: 0 }).run();
      other.approve();
    } });
    assert.deepEqual(await first.run(), { ok: false, outcome: 'lost' });
    assert.ok(!first.lines.some((l) => l.startsWith('승인됐습니다')), first.lines.join('\n'));
    // B's waiting announcement is untouched: setup A asked nothing with it.
    const store = (await loadCloud())!;
    assert.equal(store.origin, new URL(other.url).origin); assert.equal(store.collectorId, undefined);
  } finally { await done(w); await other.close(); }
});

test('setup does not take an approval checked under another install line\'s server key', async () => {
  const w = await world();
  try {
    // While setup waits with the right fingerprint, another window runs setup for the same server with a different one.
    const wrong = 'f'.repeat(20);
    const first = setupWith(w, { onSleep: async (count) => {
      if (count !== 1) return;
      await setupWith(w, { serverKey: wrong, waitMs: 0 }).run();
      w.cloud.approve();
    } });
    assert.deepEqual(await first.run(), { ok: false, outcome: 'lost' });
    assert.ok(!first.lines.some((l) => l.startsWith('승인됐습니다')), first.lines.join('\n'));
    assert.equal((await loadCloud())!.collectorId, undefined);
  } finally { await done(w); }
});

test('doctor: a missing or malformed config.json is said by the install check, and the rest still prints', async () => {
  const w = await world();
  try {
    const install = async (): Promise<string[]> => (await checkInstall()).filter((l) => l.text.includes('config.json')).map((l) => `${l.fatal ? 'fatal ' : ''}${formatDoctorLine(l)}`);
    assert.deepEqual(await install(), []);
    for (const bad of ['{}', '{"accounts":[],"proxy":null}', '{"accounts":[1],"proxy":{}}', '{"accounts":[{"provider":"claude","credentialId":"c"}],"proxy":{}}', 'not json', 'null']) {
      await writeFile(join(w.dir, 'config.json'), bad);
      const lines = await install();
      assert.equal(lines.length, 1, bad); assert.match(lines[0]!, /^fatal \[문제\] 설치: .*config\.json 을 읽지 못했거나 내용이 맞지 않습니다\. 고칠 명령: /);
      const all = (await runDoctor({ readHost, random: () => 0, autostart: notAsked })).map(formatDoctorLine);
      assert.ok(all.some((l) => l.includes('TeamAI Cloud')), 'the checks after it still print');
      assert.ok(!all.some((l) => l.includes('로그인:')), 'the login check is skipped');
    }
    // A state file the login check cannot read becomes one line; the lines around it stay.
    await writeFile(join(w.dir, 'config.json'), JSON.stringify({ ...defaultConfig(), accounts: ACCOUNTS }));
    await writeFile(join(w.dir, 'state.json'), '{"version":1}');
    const broken = (await runDoctor({ readHost, random: () => 0, autostart: notAsked })).map(formatDoctorLine);
    assert.ok(broken.some((l) => l.startsWith('[문제] 로그인: 계정 상태를 읽지 못했습니다')), broken.join('\n'));
    assert.ok(broken.some((l) => l.includes('중계:')) && broken.some((l) => l.includes('TeamAI Cloud')));
    await rm(join(w.dir, 'config.json'));
    assert.deepEqual((await install()).map((l) => l.replace(/설치: .*config/, '설치: config')), ['[문제] 설치: config.json 이 없습니다 (로그인한 계정이 없습니다). 고칠 명령: teamai login']);
  } finally { await done(w); }
});

test('doctor: a report the server keeps refusing is a problem with its cause, even when the last try was just now', async () => {
  const w = await world();
  try {
    await linkCloud(w.cloud.registration, w.cloud.url);
    // A report loop runs (supervise or cloud run): these are the server's answers, not a missing loop.
    const doctor = async (): Promise<string[]> => (await runDoctor({ readHost, random: () => 0, autostart: notAsked, reportingPid: async () => process.pid })).map(formatDoctorLine).filter((l) => l.includes('TeamAI Cloud'));
    const ageLastSent = async (minutes: number): Promise<void> => { const store = (await loadCloud())! as unknown as Record<string, unknown>; store.lastSent = new Date(Date.now() - minutes * 60_000).toISOString(); await writeFile(paths().cloud, JSON.stringify(store)); };
    assert.equal((await reportCloud()).outcome, 'sent');
    let out = await doctor();
    assert.ok(out[0]!.startsWith('[정상] TeamAI Cloud: 연결됨'), out.join('\n'));
    const refusals: Array<[(report: { body: { seq: number } }) => unknown, string, RegExp]> = [
      [() => ({ status: 422, body: { error: 'secret_shaped', events: [] } }), 'state-refused', /^\[문제\] TeamAI Cloud: 서버가 마지막 보고를 받지 않았습니다.*고칠 명령: /],
      [() => ({ status: 200, body: { seqAccepted: false, eventsAckedTo: 0, eventsRenumber: [], commandResultsAcked: [], commands: [] } }), 'stale-seq', /^\[문제\] TeamAI Cloud: 서버가 마지막 보고를 이미 받은 번호로 보았습니다.*고칠 명령: /],
    ];
    for (const [reply, outcome, expected] of refusals) {
      w.cloud.answers.push(reply as never);
      assert.equal((await reportCloud()).outcome, outcome);
      out = await doctor();
      assert.ok(out.some((l) => expected.test(l)), `${outcome}\n${out.join('\n')}`);
      assert.equal(out.some((l) => l.startsWith('[정상] TeamAI Cloud: 연결됨')), false, `${outcome}: not shown as fine`);
    }
    // Busy right after a report was taken is waiting; busy for half an hour is a problem.
    assert.equal((await reportCloud()).outcome, 'sent');
    w.cloud.answers.push(() => ({ status: 503, body: { error: 'busy' }, signature: 'none', headers: { 'retry-after': '30' } }));
    assert.equal((await reportCloud()).outcome, 'busy');
    out = await doctor();
    assert.ok(out.some((l) => l.startsWith('[대기] TeamAI Cloud: 서버가 바빠 마지막 보고를 받지 않았습니다')), out.join('\n'));
    assert.equal(out.some((l) => l.startsWith('[문제]')), false, out.join('\n'));
    await ageLastSent(30);
    out = await doctor();
    assert.ok(out.some((l) => /^\[문제\] TeamAI Cloud: 서버가 받아들인 마지막 보고가 30분 전입니다 \(마지막 시도 0분 전, busy\)/.test(l)), out.join('\n'));
  } finally { await done(w); }
});

function answer(status: number, body: unknown, headers: Record<string, string> = {}): () => AnnounceAnswer { return () => ({ status, body, headers }); }

test('doctor: each result of the plan\'s table, one Korean line with what to do, and nothing private printed', async () => {
  const w = await world();
  try {
    const doctor = async (looping = false): Promise<string[]> => (await runDoctor({ readHost, random: () => 0, autostart: notAsked, ...(looping ? { reportingPid: async () => process.pid } : {}) })).map(formatDoctorLine);
    let out = await doctor();
    assert.ok(out.includes('[안내] TeamAI Cloud: 연결되어 있지 않습니다. 할 일: 관리자가 알린 teamai setup 한 줄을 실행합니다. TeamAI Cloud 를 쓰지 않으면 할 일이 없습니다'), out.join('\n'));
    assert.ok(out.includes('[문제] 중계: 꺼져 있습니다. 고칠 명령: teamai start (늘 켜 두려면 README 의 로그인 항목처럼 teamai supervise)'));
    assert.ok(out.some((l) => /^\[문제\] 로그인: claude al••e@ex•••••\.com 은 다시 로그인해야 합니다\. 고칠 명령: teamai login claude$/.test(l)), out.join('\n'));

    await setupWith(w, { waitMs: 0 }).run();
    const fingerprint = groupedFingerprint(createdFingerprint((await loadCloud())!.publicKey));
    const table: Array<[() => AnnounceAnswer, RegExp]> = [
      [answer(202, { status: 'pending' }), new RegExp(`^\\[대기\\] TeamAI Cloud: 관리자의 승인을 기다립니다\\. 할 일: 관리자에게 이 PC 의 장비 키 지문\\(${fingerprint}\\)을 알리고`)],
      [answer(403, { error: 'announce_rejected' }), /^\[문제\] TeamAI Cloud: 관리자가 이 PC 를 거절했습니다\. 할 일: 관리자에게 확인합니다/],
      [answer(503, { error: 'pending_full' }, { 'retry-after': '3600' }), /^\[대기\] TeamAI Cloud: 승인 대기 줄이 전체 상한에 닿았습니다/],
      [answer(429, { error: 'source_limit' }, { 'retry-after': '3600' }), /^\[대기\] TeamAI Cloud: 같은 출구 주소에서 기다리는 PC 가/],
      [answer(503, { error: 'busy' }, { 'retry-after': '30' }), /^\[대기\] TeamAI Cloud: 서버가 알림을 한꺼번에 많이 받고 있습니다/],
      [answer(401, { error: 'announce_refused' }), /^\[문제\] TeamAI Cloud: 서버가 거부했습니다\. 설치 한 줄의 값이 맞지 않거나 알리기가 닫혔습니다 \(시계는 맞습니다\)\. 할 일: 관리자에게 설치 한 줄을 다시 받아/],
      [answer(401, { error: 'announce_refused' }, { date: new Date(Date.now() - 20 * 60_000).toUTCString() }), /^\[문제\] TeamAI Cloud: 이 PC 의 시계가 서버보다 20분 빠릅니다\. 할 일: 시계를/],
      [answer(410, { error: 'unlinked' }), /^\[문제\] TeamAI Cloud: 이 PC 의 장비 등록이 해제됐습니다\. 할 일: /],
    ];
    for (const [reply, expected] of table) {
      w.cloud.announceAnswers.push(reply);
      out = await doctor();
      assert.ok(out.some((l) => expected.test(l)), `${expected}\n${out.join('\n')}`);
      const text = out.join('\n');
      for (const secret of [...w.secrets, ...HOST.macs, HOST.name!, 'alice@example.com', 'bob@example.com', (await loadCloud())!.privateKey]) assert.equal(text.includes(secret), false, 'no token, key, address or identification value');
      assert.ok(text.includes('MAC 주소 2개'), 'the values are counted');
    }
    // Approved while doctor asks.
    w.cloud.approve();
    out = await doctor();
    assert.ok(out.some((l) => l.startsWith('[정상] TeamAI Cloud: 방금 승인을 확인했습니다. 장비 이름 test-mbp (dev)')), out.join('\n'));
    await reportCloud();
    out = await doctor(true);
    assert.ok(out.some((l) => l.startsWith(`[정상] TeamAI Cloud: 연결됨. 장비 이름 test-mbp (dev), 서버 ${w.cloud.origin}, 장비 키 지문 ${fingerprint}`)), out.join('\n'));
    // A linked device the server now calls unlinked.
    w.cloud.setState('unlinked', (await loadCloud())!.publicKey);
    out = await doctor();
    assert.ok(out.some((l) => /^\[문제\] TeamAI Cloud: 이 PC 의 장비 등록이 해제됐습니다/.test(l)), out.join('\n'));
    assert.equal((await loadCloud())!.collectorId, w.cloud.collectorId, 'an unsigned 410 deletes nothing');
  } finally { await done(w); }
});

test('setup reports at once once linked, and says whether anything goes on reporting', async () => {
  const w = await world();
  try {
    // Approved now, nothing reporting after it: the first report goes, and the line says what to run.
    const nothing = setupWith(w, { onSleep: (count) => { if (count === 1) w.cloud.approve(); }, reporting: async () => null });
    assert.deepEqual(await nothing.run(), { ok: true, outcome: 'approved' });
    assert.equal(w.cloud.reports.length, 1);
    assert.ok(nothing.lines.includes('첫 보고를 보냈습니다 (계정 2개).'), nothing.lines.join('\n'));
    assert.equal(nothing.lines.at(-1), '지금은 보고를 보내는 프로세스가 돌고 있지 않아 다음 보고가 가지 않습니다. 보고는 teamai supervise 나 teamai cloud run 이 도는 동안 1분마다 갑니다. 고칠 명령: teamai cloud run (늘 켜 두려면 README 의 로그인 항목처럼 teamai supervise)');
    // Already linked: setup reports again too, and names the process that goes on.
    const running = setupWith(w, { reporting: async () => 4242 });
    assert.deepEqual(await running.run(), { ok: true, outcome: 'already-linked' });
    assert.equal(w.cloud.reports.length, 2);
    assert.ok(running.lines.includes('보고를 보냈습니다 (계정 2개).'), running.lines.join('\n'));
    assert.equal(running.lines.at(-1), '보고를 보내는 프로세스(pid 4242)가 돌고 있어 앞으로 1분마다 보고합니다.');
    // A report the server does not take does not fail setup; it says what to do.
    w.cloud.answers.push(() => ({ status: 503, body: { error: 'busy' }, signature: 'none', headers: { 'retry-after': '30' } }));
    const busy = setupWith(w, { reporting: async () => null });
    assert.deepEqual(await busy.run(), { ok: true, outcome: 'already-linked' });
    assert.ok(busy.lines.includes('보고를 보내지 못했습니다 (busy, HTTP 503). teamai cloud push 로 다시 보냅니다.'), busy.lines.join('\n'));
    // Nothing was started: no supervisor or cloud-run record appeared.
    assert.equal(await recordedCloudRunPid(), null);
    await assert.rejects(readFile(paths().supervisor, 'utf8'));
  } finally { await done(w); }
});

test('doctor: linked with nothing reporting is a problem, with the command that reports', async () => {
  const w = await world();
  try {
    await linkCloud(w.cloud.registration, w.cloud.url);
    assert.equal((await reportCloud()).outcome, 'sent');
    const cloudLines = async (reporting?: () => Promise<number | null>): Promise<string[]> => (await runDoctor({ readHost, random: () => 0, autostart: notAsked, ...(reporting ? { reportingPid: reporting } : {}) })).map(formatDoctorLine).filter((l) => l.includes('TeamAI Cloud'));
    let out = await cloudLines();
    assert.ok(out.includes('[문제] TeamAI Cloud: 연결됐지만 보고를 보내는 프로세스가 돌고 있지 않습니다 (서버가 받아들인 마지막 보고 0분 전). 고칠 명령: teamai cloud run (늘 켜 두려면 README 의 로그인 항목처럼 teamai supervise)'), out.join('\n'));
    assert.equal(out.some((l) => l.startsWith('[정상] TeamAI Cloud: 연결됨')), false);
    // Half an hour later it is still one line about the missing process, not a second one about the age.
    const store = (await loadCloud())! as unknown as Record<string, unknown>; store.lastSent = new Date(Date.now() - 30 * 60_000).toISOString(); (store.last as Record<string, unknown>).at = store.lastSent; await writeFile(paths().cloud, JSON.stringify(store));
    out = (await cloudLines()).filter((l) => l.startsWith('[문제]'));
    assert.deepEqual(out, ['[문제] TeamAI Cloud: 연결됐지만 보고를 보내는 프로세스가 돌고 있지 않습니다 (서버가 받아들인 마지막 보고 30분 전). 고칠 명령: teamai cloud run (늘 켜 두려면 README 의 로그인 항목처럼 teamai supervise)']);
    // `teamai cloud run` counts as reporting, through its record.
    const release = await markCloudRun();
    assert.equal(await recordedCloudRunPid(), process.pid);
    out = (await cloudLines()).filter((l) => l.startsWith('[문제]'));
    assert.ok(out.length === 1 && out[0]!.startsWith('[문제] TeamAI Cloud: 서버가 받아들인 마지막 보고가 30분 전입니다'), out.join('\n'));
    assert.match(out[0]!, /보고를 보내는 프로세스\(teamai supervise 나 teamai cloud run\)가 도는데 보고가 멈췄습니다/);
    await release();
    assert.equal(await recordedCloudRunPid(), null);
  } finally { await done(w); }
});

test('setup on Windows: once linked, the sign-in task line comes after the report and before whether anything goes on reporting', async () => {
  const w = await world();
  try {
    const order: string[] = [];
    const first = setupWith(w, { onSleep: (count) => { if (count === 1) w.cloud.approve(); }, autostart: async () => { order.push(`autostart after ${w.cloud.reports.length} report(s)`); return 'AUTOSTART LINE'; }, reporting: async () => { order.push('reporting'); return 4242; } });
    assert.deepEqual(await first.run(), { ok: true, outcome: 'approved' });
    assert.deepEqual(order, ['autostart after 1 report(s)', 'reporting']);
    assert.deepEqual(first.lines.slice(-2), ['AUTOSTART LINE', '보고를 보내는 프로세스(pid 4242)가 돌고 있어 앞으로 1분마다 보고합니다.']);
    // Already linked: the same.
    const again = setupWith(w, { autostart: async () => 'AUTOSTART LINE', reporting: async () => 4242 });
    assert.deepEqual(await again.run(), { ok: true, outcome: 'already-linked' });
    assert.deepEqual(again.lines.slice(-2), ['AUTOSTART LINE', '보고를 보내는 프로세스(pid 4242)가 돌고 있어 앞으로 1분마다 보고합니다.']);
    // Stopped (Ctrl-C) right after the report: nothing is registered.
    let asked = 0; const controller = new AbortController(); const stoppedLines: string[] = [];
    const stopped = setupWith(w, { signal: controller.signal, log: (line) => { stoppedLines.push(line); if (line.startsWith('보고를 보냈습니다')) controller.abort(); }, autostart: async () => { asked++; return 'AUTOSTART LINE'; }, reporting: async () => null });
    assert.equal((await stopped.run()).outcome, 'already-linked');
    assert.ok(stoppedLines.includes('보고를 보냈습니다 (계정 2개).'), stoppedLines.join('\n'));
    assert.equal(asked, 0);
    // A setup that ends without the link (another install line's server key) registers nothing.
    const mismatch = setupWith(w, { serverKey: 'f'.repeat(20), autostart: async () => { asked++; return 'AUTOSTART LINE'; } });
    assert.equal((await mismatch.run()).outcome, 'server-key-mismatch');
    assert.equal(asked, 0);
  } finally { await done(w); }
});

test('doctor on Windows: a linked PC without the sign-in task is a problem with the command; with it, the other lines stay as they were', async () => {
  const w = await world();
  try {
    let asked = 0;
    const lines = async (autostart: () => Promise<boolean | null>, reporting?: () => Promise<number | null>): Promise<string[]> => (await runDoctor({ readHost, random: () => 0, autostart: () => { asked++; return autostart(); }, ...(reporting ? { reportingPid: reporting } : {}) })).map(formatDoctorLine).filter((l) => l.includes('TeamAI Cloud'));
    // Not linked: nothing to start at sign-in, and nothing asked.
    assert.equal((await lines(async () => false)).some((l) => l.includes('저절로')), false);
    assert.equal(asked, 0);
    await linkCloud(w.cloud.registration, w.cloud.url);
    assert.equal((await reportCloud()).outcome, 'sent');
    const reporting = async (): Promise<number> => process.pid;
    assert.deepEqual((await lines(async () => false, reporting)).filter((l) => l.startsWith('[문제]')), ['[문제] TeamAI Cloud: 로그인할 때 TeamAI 가 저절로 뜨지 않습니다. 고칠 명령: teamai autostart on']);
    // The task there (or not Windows, null): no line, and the summary is fine.
    for (const present of [true, null]) {
      const out = await lines(async () => present, reporting);
      assert.equal(out.some((l) => l.startsWith('[문제]')), false, out.join('\n'));
      assert.ok(out.some((l) => l.startsWith('[정상] TeamAI Cloud: 연결됨')), out.join('\n'));
    }
    // The task there but nothing reporting now: the existing line, alone.
    assert.deepEqual((await lines(async () => true)).filter((l) => l.startsWith('[문제]')), ['[문제] TeamAI Cloud: 연결됐지만 보고를 보내는 프로세스가 돌고 있지 않습니다 (서버가 받아들인 마지막 보고 0분 전). 고칠 명령: teamai cloud run (늘 켜 두려면 README 의 로그인 항목처럼 teamai supervise)']);
  } finally { await done(w); }
});

test('a cloud-run record counts only for a live process that started before it was written, one record per run', { skip: process.platform === 'win32' }, async () => {
  const w = await world();
  const child = spawn('sleep', ['30'], { stdio: 'ignore' });
  try {
    await new Promise((resolve) => child.once('spawn', resolve));
    const file = join(paths().cloudRuns, `${child.pid}.json`);
    const record = async (startedAt: string): Promise<number | null> => { await mkdir(paths().cloudRuns, { recursive: true }); await writeFile(file, JSON.stringify({ pid: child.pid, startedAt })); return recordedCloudRunPid(); };
    assert.equal(await record(new Date(Date.now() + 60_000).toISOString()), child.pid);
    // The pid of a process that started after the record: the OS reused a dead one's pid.
    assert.equal(await record(new Date(Date.now() - 3_600_000).toISOString()), null);
    // Two runs: the second one ending leaves the first one's record, which still counts.
    await record(new Date(Date.now() + 60_000).toISOString());
    const release = await markCloudRun();
    await release();
    assert.equal(await recordedCloudRunPid(), child.pid);
    child.kill(); await new Promise((resolve) => child.once('exit', resolve));
    assert.equal(await recordedCloudRunPid(), null);
  } finally { child.kill(); await done(w); }
});

test('setup sets aside a link the server released only when the announce and a report both answer 410, then announces again in the same run', async () => {
  const w = await world();
  try {
    assert.deepEqual(await setupWith(w, { onSleep: (count) => { if (count === 1) w.cloud.approve(); } }).run(), { ok: true, outcome: 'approved' });
    const before = (await loadCloud())!;
    // One 410 on the announce, but the report goes through: nothing is cleared (one unsigned answer proves nothing).
    w.cloud.announceAnswers.push(() => ({ status: 410, body: { error: 'gone' } }));
    const single = setupWith(w);
    assert.deepEqual(await single.run(), { ok: false, outcome: 'gone' });
    assert.equal((await loadCloud())!.publicKey, before.publicKey);
    assert.ok(!single.lines.some((l) => l.includes('예전 등록을 지우고')), single.lines.join('\n'));
    // Another server key in the line: nothing is asked or cleared.
    const otherKey = setupWith(w, { serverKey: 'f'.repeat(20) });
    assert.deepEqual(await otherKey.run(), { ok: false, outcome: 'server-key-mismatch' });
    assert.equal((await loadCloud())!.collectorId, before.collectorId);
    // A server that cannot answer: the link stays as it is.
    w.cloud.announceAnswers.push(() => ({ status: 502, body: { error: 'bad_gateway' } }));
    assert.deepEqual(await setupWith(w).run(), { ok: true, outcome: 'already-linked' });
    assert.equal((await loadCloud())!.publicKey, before.publicKey);
    // Released on the dashboard: the announce and a report both answer 410. The old enrollment is moved aside whole, not deleted, and the same line announced with a new key.
    w.cloud.announceAnswers.push(() => ({ status: 410, body: { error: 'gone' } }));
    w.cloud.answers.push(() => ({ status: 410, body: { error: 'gone' } }));
    const healed = setupWith(w, { onSleep: (count) => { if (count === 1) w.cloud.approve(); } });
    assert.deepEqual(await healed.run(), { ok: true, outcome: 'approved' });
    assert.ok(healed.lines.some((l) => /^서버에서 이 PC 의 장비 등록이 해제돼 있어, 예전 등록을 지우지 않고 teamai-cloud\.released-[0-9TZ-]+\.json 로 옮겨 둔 뒤 같은 설치 한 줄로 다시 알립니다\.$/.test(l)), healed.lines.join('\n'));
    assert.ok(healed.lines.some((l) => l.startsWith('승인됐습니다.')), healed.lines.join('\n'));
    const after = (await loadCloud())!;
    assert.notEqual(after.publicKey, before.publicKey, 'a new device key');
    assert.equal(after.announce, undefined);
    const kept = (await readdir(dirname(paths().cloud))).filter((f) => f.startsWith('teamai-cloud.released-'));
    assert.equal(kept.length, 1);
    const old = JSON.parse(await readFile(join(dirname(paths().cloud), kept[0]!), 'utf8')) as CloudStore;
    assert.equal(old.publicKey, before.publicKey, 'the old device key is kept beside it');
    assert.equal(old.collectorId, before.collectorId);
    assert.equal((await readdir(dirname(paths().cloud))).includes('teamai-cloud.healing.json'), false, 'approved: the transaction is over');
    assert.equal((await readFile(paths().cloud, 'utf8')).includes(VALUE), false);
    for (const secret of w.secrets) assert.equal(healed.lines.join('\n').includes(secret), false);
  } finally { await done(w); }
});

test('setAsideReleased moves only the enrollment that was asked about, and only with the report\'s 410 recorded', async () => {
  const w = await world();
  try {
    assert.deepEqual(await setupWith(w, { onSleep: (count) => { if (count === 1) w.cloud.approve(); } }).run(), { ok: true, outcome: 'approved' });
    const asked = (await loadCloud())!;
    const write = (store: CloudStore): Promise<void> => writeFile(paths().cloud, JSON.stringify(store), { mode: 0o600 });
    const aside = (): Promise<string[]> => readdir(dirname(paths().cloud)).then((files) => files.filter((f) => f.startsWith('teamai-cloud.released-')));
    // No 410 recorded (a report went through since): left as it is.
    assert.equal(await setAsideReleased(asked), null);
    assert.deepEqual(await aside(), []);
    // Another run replaced it meanwhile (another key): left as it is, even with a 410 recorded.
    await write({ ...asked, publicKey: 'b'.repeat(43), gone: new Date().toISOString() });
    assert.equal(await setAsideReleased(asked), null);
    assert.equal((await loadCloud())!.publicKey, 'b'.repeat(43));
    assert.deepEqual(await aside(), []);
    // The very enrollment, with the 410 recorded: moved whole, nothing deleted.
    await write({ ...asked, gone: new Date().toISOString() });
    const moved = await setAsideReleased(asked);
    assert.ok(moved);
    assert.equal(moved.waitingKey, undefined);
    assert.equal(await loadCloud(), null);
    assert.equal((JSON.parse(await readFile(moved.aside, 'utf8')) as CloudStore).privateKey, asked.privateKey);
    assert.deepEqual(await aside(), [moved.aside.slice(dirname(paths().cloud).length + 1)]);
  } finally { await done(w); }
});

test('setup puts the old enrollment back unless the new key is approved in that run, and the next run goes on with that key', async () => {
  const w = await world();
  try {
    assert.deepEqual(await setupWith(w, { onSleep: (count) => { if (count === 1) w.cloud.approve(); } }).run(), { ok: true, outcome: 'approved' });
    const before = (await loadCloud())!;
    const folder = dirname(paths().cloud);
    // Two 410s, then no approval in the ten minutes (as when something in between answers 410): the old enrollment comes back.
    w.cloud.announceAnswers.push(() => ({ status: 410, body: { error: 'gone' } }));
    w.cloud.answers.push(() => ({ status: 410, body: { error: 'gone' } }));
    const unanswered = setupWith(w);
    assert.deepEqual(await unanswered.run(), { ok: false, outcome: 'waiting' });
    assert.ok(unanswered.lines.includes('10분 안에 승인되지 않았습니다.'), unanswered.lines.join('\n'));
    assert.equal(unanswered.lines.at(-1), '이번 실행에서 승인을 받지 못해 예전 등록을 제자리로 되돌렸습니다. 새 키는 옆에 두었다가, 관리자가 승인한 뒤 같은 설치 한 줄을 다시 실행하면 그 키로 이어서 연결합니다.');
    assert.ok(!unanswered.lines.some((l) => l.includes('10분마다 다시 묻습니다')), 'no promise the background loop keeps asking with a key it does not hold');
    const restored = (await loadCloud())!;
    assert.equal(restored.publicKey, before.publicKey);
    assert.equal(restored.collectorId, before.collectorId);
    assert.deepEqual((await readdir(folder)).filter((f) => f.startsWith('teamai-cloud.released-')), []);
    const waiting = JSON.parse(await readFile(join(folder, 'teamai-cloud.waiting.json'), 'utf8')) as CloudStore;
    assert.notEqual(waiting.publicKey, before.publicKey);
    assert.equal(waiting.collectorId, undefined);
    // The administrator approves that key; the same line again sets the old enrollment aside and links with it, no third key.
    w.cloud.approve(waiting.publicKey);
    w.cloud.announceAnswers.push(() => ({ status: 410, body: { error: 'gone' } }));
    w.cloud.answers.push(() => ({ status: 410, body: { error: 'gone' } }));
    const linked = setupWith(w);
    assert.deepEqual(await linked.run(), { ok: true, outcome: 'approved' });
    assert.ok(linked.lines.includes('장비 키: 이 서버에 쓰던 키를 그대로 씁니다.'), linked.lines.join('\n'));
    const after = (await loadCloud())!;
    assert.equal(after.publicKey, waiting.publicKey);
    assert.ok(after.collectorId);
    const files = await readdir(folder);
    assert.equal(files.includes('teamai-cloud.waiting.json'), false);
    assert.equal(files.filter((f) => f.startsWith('teamai-cloud.released-')).length, 1, 'the old enrollment stays beside it');
    // Linked meanwhile (a loop took the approval): nothing is put back.
    assert.equal(await restoreReleased(), 'left');
    assert.equal((await loadCloud())!.publicKey, waiting.publicKey);
  } finally { await done(w); }
});

test('setup puts the old enrollment back on every path but its own approval, and never over a state that is not its own', async () => {
  const w = await world();
  try {
    assert.deepEqual(await setupWith(w, { onSleep: (count) => { if (count === 1) w.cloud.approve(); } }).run(), { ok: true, outcome: 'approved' });
    const before = (await loadCloud())!;
    const folder = dirname(paths().cloud);
    const released = async (): Promise<string[]> => (await readdir(folder)).filter((f) => f.startsWith('teamai-cloud.released-'));
    const twice410 = (): void => {
      w.cloud.announceAnswers.push(() => ({ status: 410, body: { error: 'gone' } }));
      w.cloud.answers.push(() => ({ status: 410, body: { error: 'gone' } }));
    };
    // An unreadable waiting file is checked before anything moves: a new key is made and the old enrollment still comes back.
    await writeFile(join(folder, 'teamai-cloud.waiting.json'), '{ not json');
    twice410();
    const unreadable = setupWith(w);
    assert.deepEqual(await unreadable.run(), { ok: false, outcome: 'waiting' });
    assert.equal((await loadCloud())!.publicKey, before.publicKey);
    assert.deepEqual(await released(), []);
    const firstNew = (JSON.parse(await readFile(join(folder, 'teamai-cloud.waiting.json'), 'utf8')) as CloudStore).publicKey;
    assert.notEqual(firstNew, before.publicKey);
    // The second run throws (here: the PC's values cannot be read): put back all the same, and the error is not hidden.
    let reads = 0;
    twice410();
    await assert.rejects(setupWith(w, { readHost: () => { reads++; if (reads === 2) return Promise.reject(new Error('식별값을 읽지 못했습니다')); return readHost(); } }).run(), /식별값을 읽지 못했습니다/);
    assert.equal((await loadCloud())!.publicKey, before.publicKey);
    assert.equal((JSON.parse(await readFile(join(folder, 'teamai-cloud.waiting.json'), 'utf8')) as CloudStore).publicKey, firstNew, 'the waiting key is kept');
    assert.deepEqual(await released(), []);
    // Unlinked from another window after the set-aside but before the second run saved a key: no key is made at all.
    let looks = 0;
    twice410();
    const early = setupWith(w, { readHost: async () => { looks++; if (looks === 2) await unlinkCloud(); return readHost(); } });
    assert.deepEqual(await early.run(), { ok: false, outcome: 'lost' });
    assert.ok(early.lines.some((l) => l.startsWith('이 PC 의 등록이 그사이 바뀌었습니다')), early.lines.join('\n'));
    assert.equal(await loadCloud(), null, 'nothing saved over the unlink');
    assert.equal((await released()).length, 1, 'the old enrollment stays aside');
    await rm(join(folder, (await released())[0]!));
    await writeFile(paths().cloud, JSON.stringify(before), { mode: 0o600 });
    // Unlinked from another window while it waits: that is left as the person made it, nothing comes back.
    twice410();
    const unlinked = setupWith(w, { onSleep: async (count) => { if (count === 1) await unlinkCloud(); } });
    const result = await unlinked.run();
    assert.equal(result.ok, false);
    assert.ok(!unlinked.lines.some((l) => l.startsWith('이번 실행에서 승인을 받지 못해')), unlinked.lines.join('\n'));
    assert.equal(await loadCloud(), null);
    assert.equal((await released()).length, 1, 'the old enrollment stays beside it, not back in place');
  } finally { await done(w); }
});

test('a setup killed while it waits leaves a journal; setup and the report loop put the old enrollment back from it', async () => {
  const w = await world();
  try {
    assert.deepEqual(await setupWith(w, { onSleep: (count) => { if (count === 1) w.cloud.approve(); } }).run(), { ok: true, outcome: 'approved' });
    const before = (await loadCloud())!;
    const folder = dirname(paths().cloud);
    // The state at the moment the run would be killed: the new key in place, the old enrollment aside, the journal naming both.
    let killed: { store: string; asideName: string; aside: string; journal: { pid: number; startedAt: string; aside: string; key?: string } } | null = null;
    w.cloud.announceAnswers.push(() => ({ status: 410, body: { error: 'gone' } }));
    w.cloud.answers.push(() => ({ status: 410, body: { error: 'gone' } }));
    await setupWith(w, { onSleep: async (count) => {
      if (count !== 1) return;
      const asideName = (await readdir(folder)).find((f) => f.startsWith('teamai-cloud.released-'))!;
      const journal = JSON.parse(await readFile(join(folder, 'teamai-cloud.healing.json'), 'utf8')) as { pid: number; startedAt: string; aside: string; key?: string };
      killed = { store: await readFile(paths().cloud, 'utf8'), asideName, aside: await readFile(join(folder, asideName), 'utf8'), journal };
    } }).run();
    assert.ok(killed);
    const state = killed as { store: string; asideName: string; aside: string; journal: { pid: number; startedAt: string; aside: string; key?: string } };
    assert.equal(state.journal.pid, process.pid);
    assert.equal(state.journal.aside, join(folder, state.asideName));
    const newKey = (JSON.parse(state.store) as CloudStore).publicKey;
    assert.equal(state.journal.key, newKey, 'the journal names the key the run announced');
    const deadPid = await new Promise<number>((resolve) => { const child = spawn(process.execPath, ['-e', '']); child.on('exit', () => resolve(child.pid!)); });
    const leaveKilled = async (pid: number): Promise<void> => {
      await rm(join(folder, 'teamai-cloud.waiting.json'), { force: true });
      await writeFile(join(folder, state.asideName), state.aside, { mode: 0o600 });
      await writeFile(paths().cloud, state.store, { mode: 0o600 });
      await writeFile(join(folder, 'teamai-cloud.healing.json'), JSON.stringify({ ...state.journal, pid }));
    };
    const putBack = async (): Promise<void> => {
      assert.equal((await loadCloud())!.publicKey, before.publicKey);
      assert.equal((JSON.parse(await readFile(join(folder, 'teamai-cloud.waiting.json'), 'utf8')) as CloudStore).publicKey, newKey);
      const files = await readdir(folder);
      assert.equal(files.includes('teamai-cloud.healing.json'), false);
      assert.equal(files.includes(state.asideName), false);
    };
    // A setup that still runs (here, this very process) is left alone.
    await leaveKilled(process.pid);
    assert.equal(await recoverHealing(), false);
    assert.equal((await loadCloud())!.publicKey, newKey);
    // Its owner gone: put back.
    await leaveKilled(deadPid);
    assert.equal(await recoverHealing(), true);
    await putBack();
    assert.equal(await recoverHealing(), false, 'nothing left to do');
    // The next setup puts it back before it looks, then finds the old link as it was.
    await leaveKilled(deadPid);
    const next = setupWith(w);
    assert.deepEqual(await next.run(), { ok: true, outcome: 'already-linked' });
    await putBack();
    // After a restart only the report loop runs: it puts it back and reports with the old enrollment.
    await leaveKilled(deadPid);
    const stop = new AbortController(); const said: string[] = [];
    await runCloudLoop({ signal: stop.signal, log: (line) => { said.push(line); if (line.startsWith('a setup that stopped half way')) stop.abort(); } });
    assert.ok(said.some((l) => l.startsWith('a setup that stopped half way')), said.join('\n'));
    await putBack();
    // Killed after the journal named the new key but before that key was saved: nothing of the run is in place, so it comes back.
    await leaveKilled(deadPid);
    await rm(paths().cloud);
    assert.equal(await recoverHealing(), true);
    assert.equal((await loadCloud())!.publicKey, before.publicKey);
    assert.equal((await readdir(folder)).includes('teamai-cloud.healing.json'), false);
    // Killed half way through a put-back (the new key already beside, the old one not yet back): finished.
    await leaveKilled(deadPid);
    await writeFile(join(folder, 'teamai-cloud.waiting.json'), state.store, { mode: 0o600 });
    await rm(paths().cloud);
    assert.equal(await recoverHealing(), true);
    await putBack();
    // Unlinked by the person after such a kill: the journal ends with it and the old enrollment stays aside, not resurrected.
    await leaveKilled(deadPid);
    await unlinkCloud();
    assert.equal(await recoverHealing(), false);
    assert.equal(await loadCloud(), null);
    assert.equal((await readdir(folder)).includes(state.asideName), true);
    assert.equal((await readdir(folder)).includes('teamai-cloud.healing.json'), false);
    // Killed before the new key was saved and unlinked then, with nothing in place to delete: the journal still ends.
    await leaveKilled(deadPid);
    await rm(paths().cloud);
    await writeFile(join(folder, 'teamai-cloud.waiting.json'), state.store, { mode: 0o600 });
    assert.equal(await unlinkCloud(), `TeamAI Cloud: not linked; nothing to delete. The enrollment a stopped teamai setup had set aside stays in ${state.asideName} and is not put back.`);
    assert.equal((await readdir(folder)).includes('teamai-cloud.waiting.json'), false, 'the unapproved key goes with the unlink');
    assert.equal(await recoverHealing(), false);
    assert.equal(await loadCloud(), null);
    assert.equal((await readdir(folder)).includes(state.asideName), true);
    // A journal naming any other file is not followed: nothing is moved into place from it.
    await leaveKilled(deadPid);
    await writeFile(join(folder, 'credentials-copy.json'), '{}');
    await writeFile(join(folder, 'teamai-cloud.healing.json'), JSON.stringify({ ...state.journal, pid: deadPid, aside: join(folder, 'credentials-copy.json') }));
    assert.equal(await recoverHealing(), false);
    assert.equal((await loadCloud())!.publicKey, newKey);
    await rm(join(folder, 'teamai-cloud.healing.json'));
    // Approved before it was killed: the replacement stands and only the journal goes.
    await leaveKilled(deadPid);
    await writeFile(paths().cloud, JSON.stringify({ ...(JSON.parse(state.store) as CloudStore), collectorId: 'c-new' }), { mode: 0o600 });
    assert.equal(await recoverHealing(), false);
    assert.equal((await loadCloud())!.collectorId, 'c-new');
    assert.equal((await readdir(folder)).includes('teamai-cloud.healing.json'), false);
  } finally { await done(w); }
});

test('the report loop waits instead of stopping while a setup that runs has the enrollment set aside', async () => {
  const w = await world();
  try {
    const folder = dirname(paths().cloud);
    await writeFile(join(folder, 'teamai-cloud.released-2026-12-03T00-00-00-000Z.json'), '{}');
    await writeFile(join(folder, 'teamai-cloud.healing.json'), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString(), aside: join(folder, 'teamai-cloud.released-2026-12-03T00-00-00-000Z.json') }));
    const stop = new AbortController(); const said: string[] = [];
    const looping = runCloudLoop({ signal: stop.signal, log: (line) => said.push(line) });
    await new Promise((resolve) => setTimeout(resolve, 100));
    stop.abort();
    await looping;
    assert.deepEqual(said, [], 'no "not linked; stopping"');
    // Without that journal, `teamai cloud run` stops as before.
    await rm(join(folder, 'teamai-cloud.healing.json'));
    const alone: string[] = [];
    await runCloudLoop({ log: (line) => alone.push(line) });
    assert.deepEqual(alone, ['this device is not linked; stopping']);
  } finally { await done(w); }
});

test('the report loop reports for a new enrollment at once, not on the released one\'s day-long wait', async () => {
  const w = await world();
  try {
    assert.deepEqual(await setupWith(w, { onSleep: (count) => { if (count === 1) w.cloud.approve(); } }).run(), { ok: true, outcome: 'approved' });
    // Answered 410 for two hours already: the loop's next report is a day away after this one.
    const linked = JSON.parse(await readFile(paths().cloud, 'utf8')) as CloudStore;
    await writeFile(paths().cloud, JSON.stringify({ ...linked, gone: new Date(Date.now() - 2 * 60 * 60_000).toISOString() }), { mode: 0o600 });
    w.cloud.answers.push(() => ({ status: 410, body: { error: 'gone' } }));
    const stop = new AbortController(); const said: string[] = [];
    let saw410: () => void = () => undefined; const gone = new Promise<void>((resolve) => { saw410 = resolve; });
    const looping = runCloudLoop({ signal: stop.signal, idleWhenUnlinked: true, log: (line) => { said.push(line); if (line === 'report gone (HTTP 410)') saw410(); } });
    try {
      await gone;
      // The same line again while the loop waits: the announce and a report answer 410, a new key is approved.
      w.cloud.announceAnswers.push(() => ({ status: 410, body: { error: 'gone' } }));
      w.cloud.answers.push(() => ({ status: 410, body: { error: 'gone' } }));
      assert.deepEqual(await setupWith(w, { onSleep: (count) => { if (count === 1) w.cloud.approve(); } }).run(), { ok: true, outcome: 'approved' });
      const healedKey = (await loadCloud())!.publicKey;
      assert.notEqual(healedKey, linked.publicKey);
      const sent = w.cloud.reports.length;
      // The loop wakes within its ten-second tick and reports for the new key, not a day later.
      const until = Date.now() + 15_000;
      while (w.cloud.reports.length === sent && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 100));
      assert.ok(w.cloud.reports.length > sent, said.join('\n'));
      assert.ok(said.includes('the enrollment changed; reporting for it now'), said.join('\n'));
    } finally { stop.abort(); await looping; }
  } finally { await done(w); }
});

test('a waiting key that does not read as an enrollment is not put in place, and an unreadable file in place does not stop the put-back', async () => {
  const w = await world();
  try {
    assert.deepEqual(await setupWith(w, { onSleep: (count) => { if (count === 1) w.cloud.approve(); } }).run(), { ok: true, outcome: 'approved' });
    const linked = JSON.parse(await readFile(paths().cloud, 'utf8')) as CloudStore;
    const folder = dirname(paths().cloud);
    // A waiting file with the right key, server and line but no version: a new key instead.
    const versionless: Partial<CloudStore> = { ...linked, publicKey: 'w'.repeat(43), announce: { value: VALUE, serverKey: linked.serverFingerprint!, firstAt: new Date().toISOString() } };
    delete versionless.version; delete versionless.collectorId;
    await writeFile(join(folder, 'teamai-cloud.waiting.json'), JSON.stringify(versionless), { mode: 0o600 });
    await writeFile(paths().cloud, JSON.stringify({ ...linked, gone: new Date().toISOString() }), { mode: 0o600 });
    const moved = await setAsideReleased(linked);
    assert.ok(moved);
    assert.equal(moved.waitingKey, undefined);
    assert.equal(await loadCloud(), null);
    // Something unreadable lands in place meanwhile: the put-back moves it beside and brings the enrollment back.
    await writeFile(paths().cloud, '{ not json', { mode: 0o600 });
    assert.equal(await restoreReleased(), 'restored');
    assert.equal((await loadCloud())!.publicKey, linked.publicKey);
    assert.ok((await loadCloud())!.restoredAt, 'marked, so a running report loop starts it on its own schedule');
    const files = await readdir(folder);
    assert.equal(files.filter((f) => f.startsWith('teamai-cloud.unreadable-')).length, 1);
    assert.equal(files.includes('teamai-cloud.healing.json'), false);
  } finally { await done(w); }
});
