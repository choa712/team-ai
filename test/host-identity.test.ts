// The identification values a PC announces (4.10 "식별값", D-356), read from
// made-up command output and files for each OS. Every address and name here is
// invented; no test reads this machine's own values.
import assert from 'node:assert/strict';
import test from 'node:test';
import { canonicalHostName, hostProblems } from '../src/cloud-protocol.js';
import { chooseMacs, normalizeMac, osReleaseVersion, parseHardwarePorts, parsePermanentAddresses, parseWindowsAdapters, plistProductVersion, readHostIdentity, WINDOWS_ADAPTER_COMMAND, type HostProbe } from '../src/host-identity.js';

// Burned-in looking (first byte 0x10, 0x20 ...), locally administered (0x12, 0x5a, 0xa2 ...), and virtual-adapter prefixes.
const WIRED = '10:20:30:40:50:01';
const WIFI = '20:30:40:50:60:02';
const WIFI_PRIVATE = '5a:30:40:50:60:99';
const DOCK = '10:20:30:40:50:03';
// A global-looking address someone set by hand: only the permanent address may stand for the card.
const SET_BY_HAND = '10:66:66:66:66:01';

function probe(platform: NodeJS.Platform, files: Record<string, string>, commands: Record<string, string | null>, host = 'test-pc', kernel = '1.0'): HostProbe & { runs: Array<[string, string[]]> } {
  const runs: Array<[string, string[]]> = [];
  return {
    platform, runs,
    hostname: () => host,
    release: () => kernel,
    readText: async (path) => files[path] ?? null,
    list: async (path) => { const prefix = `${path}/`; const names = new Set(Object.keys(files).filter((f) => f.startsWith(prefix)).map((f) => f.slice(prefix.length).split('/')[0]!)); return names.size ? [...names] : null; },
    exists: async (path) => Object.keys(files).some((f) => f === path || f.startsWith(`${path}/`)),
    run: async (file, args) => { runs.push([file, args]); return commands[file] ?? null; },
  };
}

const HARDWARE_PORTS = `
Hardware Port: Ethernet
Device: en0
Ethernet Address: ${WIRED.toUpperCase()}

Hardware Port: Ethernet Adapter (en4)
Device: en4
Ethernet Address: a2:11:22:33:44:55

Hardware Port: Thunderbolt Bridge
Device: bridge0
Ethernet Address: 10:99:99:99:99:01

Hardware Port: Wi-Fi
Device: en1
Ethernet Address: ${WIFI}

Hardware Port: Thunderbolt 1
Device: en2
Ethernet Address: 10:99:99:99:99:02

Hardware Port: Bluetooth PAN
Device: en5
Ethernet Address: 10:99:99:99:99:03

Hardware Port: iPhone USB
Device: en6
Ethernet Address: 10:99:99:99:99:04

Hardware Port: Thunderbolt Ethernet Slot 0
Device: en7
Ethernet Address: ${DOCK}

VLAN Configurations
===================
`;

test('macOS: each hardware port\'s own address, Wi-Fi\'s even while it runs on a private one; no bridge, Bluetooth or tethering', async () => {
  const adapters = parseHardwarePorts(HARDWARE_PORTS);
  assert.deepEqual(adapters.map((a) => a.kind), ['wired', 'wired', 'wireless', 'wired']);
  const plist = '<dict>\n\t<key>ProductName</key>\n\t<string>macOS</string>\n\t<key>ProductVersion</key>\n\t<string>15.2</string>\n</dict>';
  const mac = probe('darwin', { '/System/Library/CoreServices/SystemVersion.plist': plist }, { networksetup: HARDWARE_PORTS }, 'Test-MacBook.local', '24.2.0');
  const host = await readHostIdentity(mac);
  // Wired and wireless in turn; the en4 address is locally administered and drops out.
  assert.deepEqual(host, { name: 'Test-MacBook.local', osFamily: 'macos', osVersion: '15.2', macs: [WIRED, WIFI, DOCK] });
  assert.deepEqual(mac.runs, [['networksetup', ['-listallhardwareports']]], 'one command, an argument list');
  assert.deepEqual(hostProblems(host), [], 'what is read already passes the server\'s rules');
  assert.equal(plistProductVersion('<key>ProductVersion</key><string>15 beta</string>'), null);
});

test('Linux: device-backed Ethernet and Wi-Fi only, the permanent address when the interface runs on a random one', async () => {
  const files: Record<string, string> = {
    '/sys/class/net/lo/type': '772\n', '/sys/class/net/lo/address': '00:00:00:00:00:00\n',
    '/sys/class/net/docker0/type': '1\n', '/sys/class/net/docker0/address': '02:42:ac:11:00:01\n',
    '/sys/class/net/veth1a2b/type': '1\n', '/sys/class/net/veth1a2b/address': '10:88:88:88:88:01\n',
    '/sys/class/net/tun0/type': '65534\n',
    // addr_assign_type 0: the kernel says the address is the card's own.
    '/sys/class/net/enp3s0/device/vendor': '0x8086\n', '/sys/class/net/enp3s0/type': '1\n', '/sys/class/net/enp3s0/address': `${WIRED}\n`, '/sys/class/net/enp3s0/addr_assign_type': '0\n',
    '/sys/class/net/wlp2s0/device/vendor': '0x8086\n', '/sys/class/net/wlp2s0/phy80211/name': 'phy0\n', '/sys/class/net/wlp2s0/type': '1\n', '/sys/class/net/wlp2s0/address': `${WIFI_PRIVATE}\n`, '/sys/class/net/wlp2s0/addr_assign_type': '1\n',
    // 3: set by hand, and iproute2 gives no permanent address for it (an older kernel).
    '/sys/class/net/enp4s0/device/vendor': '0x8086\n', '/sys/class/net/enp4s0/type': '1\n', '/sys/class/net/enp4s0/address': `${SET_BY_HAND}\n`, '/sys/class/net/enp4s0/addr_assign_type': '3\n',
    // No addr_assign_type to read: not known to be the card's own.
    '/sys/class/net/enp5s0/device/vendor': '0x8086\n', '/sys/class/net/enp5s0/type': '1\n', '/sys/class/net/enp5s0/address': '10:66:66:66:66:02\n',
    '/sys/class/net/wwan0/device/vendor': '0x1199\n', '/sys/class/net/wwan0/type': '65534\n', '/sys/class/net/wwan0/address': '10:77:77:77:77:01\n',
    '/sys/class/net/enx0050/device/vendor': '0x0bda\n', '/sys/class/net/enx0050/type': '1\n', '/sys/class/net/enx0050/address': '00:50:56:00:00:01\n',
    '/etc/os-release': 'NAME="Ubuntu"\nVERSION_ID="22.04"\nID=ubuntu\n',
  };
  const ipJson = JSON.stringify([{ ifname: 'lo', address: '00:00:00:00:00:00' }, { ifname: 'enp3s0', address: WIRED }, { ifname: 'wlp2s0', address: WIFI_PRIVATE, permaddr: WIFI }]);
  const linux = probe('linux', files, { ip: ipJson }, 'build-box', '6.5.0-35-generic');
  const host = await readHostIdentity(linux);
  // docker0, veth, lo and tun have no device; wwan is not Ethernet; the 00:50:56 adapter is VMware's;
  // enp4s0 and enp5s0 run on addresses not known to be their own, and have no permanent one.
  assert.deepEqual(host, { name: 'build-box', osFamily: 'linux', osVersion: 'ubuntu-22.04', macs: [WIRED, WIFI] });
  assert.deepEqual(linux.runs, [['ip', ['-j', 'link', 'show']]]);

  // Without iproute2's JSON the random Wi-Fi address is all there is, and it is not sent.
  const noIp = await readHostIdentity(probe('linux', files, { ip: null }));
  assert.deepEqual(noIp.macs, [WIRED]);
  // Without os-release, the kernel release when it fits the server's shape; a WSL kernel's is too long.
  const bare = Object.fromEntries(Object.entries(files).filter(([path]) => path !== '/etc/os-release'));
  assert.equal((await readHostIdentity(probe('linux', bare, {}, 'x', '6.5.0-35-generic'))).osVersion, '6.5.0-35-generic');
  assert.equal((await readHostIdentity(probe('linux', bare, {}, 'x', '5.15.153.1-microsoft-standard-WSL2'))).osVersion, null);
  assert.equal(osReleaseVersion('ID=arch\n'), null, 'a rolling release without VERSION_ID');
  assert.deepEqual(parsePermanentAddresses('not json'), new Map());
});

test('Windows: Get-NetAdapter -Physical, the permanent address first; Bluetooth, virtual and VMware adapters left out', async () => {
  const adapters = [
    { PermanentAddress: WIRED.replaceAll(':', '').toUpperCase(), MacAddress: WIRED.replaceAll(':', '-').toUpperCase(), NdisPhysicalMedium: 14, NdisMedium: 0, Virtual: false },
    // Random hardware addresses on: the adapter runs on a locally administered one.
    { PermanentAddress: WIFI.replaceAll(':', '').toUpperCase(), MacAddress: WIFI_PRIVATE.replaceAll(':', '-').toUpperCase(), NdisPhysicalMedium: 9, NdisMedium: 0, Virtual: false },
    { PermanentAddress: '107777777701', MacAddress: '10-77-77-77-77-01', NdisPhysicalMedium: 10, NdisMedium: 0, Virtual: false },
    { PermanentAddress: '107777777702', MacAddress: '10-77-77-77-77-02', NdisPhysicalMedium: 14, NdisMedium: 0, Virtual: true },
    { PermanentAddress: '00155D000001', MacAddress: '00-15-5D-00-00-01', NdisPhysicalMedium: 14, NdisMedium: 0, Virtual: false },
    // A USB adapter that leaves the physical medium unspecified but runs 802.3.
    { PermanentAddress: DOCK.replaceAll(':', '').toUpperCase(), MacAddress: DOCK.replaceAll(':', '-').toUpperCase(), NdisPhysicalMedium: 0, NdisMedium: 0, Virtual: false },
    // No permanent address to read: the address it runs on may be one set by hand, so the adapter is left out.
    { PermanentAddress: '', MacAddress: SET_BY_HAND.replaceAll(':', '-').toUpperCase(), NdisPhysicalMedium: 14, NdisMedium: 0, Virtual: false },
    { MacAddress: '10-66-66-66-66-02', NdisPhysicalMedium: 9, NdisMedium: 0, Virtual: false },
  ];
  const windows = probe('win32', {}, { 'powershell.exe': JSON.stringify(adapters) }, 'DESKTOP-TEST01', '10.0.26100');
  const host = await readHostIdentity(windows);
  assert.deepEqual(host, { name: 'DESKTOP-TEST01', osFamily: 'windows', osVersion: '10.0.26100', macs: [WIRED, WIFI, DOCK] });
  assert.deepEqual(windows.runs, [['powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_ADAPTER_COMMAND]]], 'fixed text, no outside value in it');
  // One adapter comes back as an object, not an array.
  assert.deepEqual(parseWindowsAdapters(JSON.stringify(adapters[0])).map((a) => a.mac), [WIRED]);
  assert.deepEqual(parseWindowsAdapters(JSON.stringify(adapters.slice(-2))), [], 'no permanent address, nothing sent');
  // PowerShell blocked or missing: nothing is guessed from other sources.
  assert.deepEqual((await readHostIdentity(probe('win32', {}, { 'powershell.exe': null }, 'DESKTOP-TEST01', '10.0.26100'))).macs, []);
});

test('addresses: burned-in only, each once, wired and wireless in turn up to four', () => {
  assert.equal(normalizeMac('10-20-30-40-50-01'), WIRED);
  assert.equal(normalizeMac('102030405001'), WIRED);
  assert.equal(normalizeMac('10:20:30:40:50'), null);
  const wired = ['10:00:00:00:00:01', '10:00:00:00:00:02', '10:00:00:00:00:03'].map((mac) => ({ mac, kind: 'wired' as const }));
  const wireless = ['20:00:00:00:00:01', '20:00:00:00:00:02', '20:00:00:00:00:03'].map((mac) => ({ mac, kind: 'wireless' as const }));
  assert.deepEqual(chooseMacs([...wired, ...wireless]), ['10:00:00:00:00:01', '20:00:00:00:00:01', '10:00:00:00:00:02', '20:00:00:00:00:02']);
  const refused = ['00:00:00:00:00:00', '11:00:00:00:00:01', '12:00:00:00:00:01', 'ff:ff:ff:ff:ff:ff', '08:00:27:00:00:01', '00:0c:29:00:00:01'];
  assert.deepEqual(chooseMacs([...refused.map((mac) => ({ mac, kind: 'wired' as const })), { mac: WIRED, kind: 'wired' }, { mac: WIRED, kind: 'wireless' }]), [WIRED], 'multicast, local, zero, broadcast, VirtualBox, VMware out; a repeat once');
});

test('the PC name follows the server\'s rules or is sent empty', async () => {
  assert.equal(canonicalHostName('teamai-mbp'), 'teamai-mbp');
  assert.equal(canonicalHostName('Ｔｅａｍ　PC'), 'Team PC', 'full-width folded, the ideographic space made one space');
  assert.equal(canonicalHostName('  테스트 노트북  '), '테스트 노트북');
  for (const bad of ['-pc', 'pc$1', 'a'.repeat(65), `pc${String.fromCodePoint(0x202e)}x`, `pc${String.fromCodePoint(0xfeff)}`, '', '   ']) assert.equal(canonicalHostName(bad), null, JSON.stringify(bad));
  assert.equal((await readHostIdentity(probe('darwin', {}, {}, 'bad$name'))).name, null);
  // Nothing readable at all: every value empty, still a valid announcement.
  const empty = await readHostIdentity(probe('freebsd', {}, {}));
  assert.deepEqual(empty, { name: 'test-pc', osFamily: null, osVersion: null, macs: [] });
  assert.deepEqual(hostProblems({ name: null, osFamily: null, osVersion: null, macs: [] }), []);
});
