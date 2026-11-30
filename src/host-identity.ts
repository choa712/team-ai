// The identification values a PC announces to TeamAI Cloud (bs-teamai-cloud
// docs/security-design.md 4.10 "식별값", plan D-356): the host name, the OS
// family and version, and the burned-in MAC addresses of its wired and
// wireless adapters. A Wi-Fi private address, a virtual adapter or a VPN
// interface is left out. Whatever cannot be read is sent empty, which the
// dashboard shows as not measured; a read never throws.
//
// Only an address the OS reports as the card's own is sent; the address an
// adapter runs on is never taken in its place. macOS: `networksetup
// -listallhardwareports` gives each hardware port's own address even while
// Wi-Fi uses a private one. Linux: adapters backed by a device in
// /sys/class/net, with `ip -j link`'s permaddr, or the running address when
// addr_assign_type says it is permanent. Windows: `Get-NetAdapter -Physical`
// and its PermanentAddress. OS commands run with execFile, an argument list and
// a time limit; never through a shell.
import { execFile } from 'node:child_process';
import { access, readdir, readFile } from 'node:fs/promises';
import { hostname, release } from 'node:os';
import { blankHostFields, burnedInMac, canonicalHostName, hostProblems, OS_VERSION, type AnnounceHost, type OsFamily } from './cloud-protocol.js';

export interface Adapter { mac: string; kind: 'wired' | 'wireless' }

// What the reader asks of the machine; tests give their own.
export interface HostProbe {
  platform: NodeJS.Platform;
  hostname(): string;
  release(): string;
  readText(path: string): Promise<string | null>;
  list(path: string): Promise<string[] | null>;
  exists(path: string): Promise<boolean>;
  // stdout, or null when the command is missing, fails or runs out of time.
  run(file: string, args: string[]): Promise<string | null>;
}

const RUN_TIMEOUT_MS = 10_000;

export function systemProbe(): HostProbe {
  return {
    platform: process.platform,
    hostname: () => hostname(),
    release: () => release(),
    readText: async (path) => { try { return await readFile(path, 'utf8'); } catch { return null; } },
    list: async (path) => { try { return await readdir(path); } catch { return null; } },
    exists: async (path) => { try { await access(path); return true; } catch { return false; } },
    run: (file, args) => new Promise((resolve) => {
      try {
        // LC_ALL=C keeps the labels the parsers look for in English.
        execFile(file, args, { timeout: RUN_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024, encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } }, (error, stdout) => resolve(error ? null : stdout));
      } catch { resolve(null); }
    }),
  };
}

// ---------------------------------------------------------------------------
// MAC addresses

// Organisationally unique prefixes of virtual adapters that are globally
// administered, so the bit check alone keeps them: VMware, VirtualBox,
// Hyper-V, Parallels, Xen, Virtual PC. A safety net under the per-OS filters.
const VIRTUAL_PREFIXES = new Set(['00:05:69', '00:0c:29', '00:1c:14', '00:50:56', '08:00:27', '00:15:5d', '00:1c:42', '00:16:3e', '00:03:ff']);

// `a4:83:e7:12:34:56`, `A4-83-E7-12-34-56` or `A483E7123456` as lower-case pairs; null otherwise.
export function normalizeMac(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  const hex = /^[0-9A-Fa-f]{2}(?:[:-][0-9A-Fa-f]{2}){5}$/.test(trimmed) ? trimmed.replace(/[:-]/g, '') : /^[0-9A-Fa-f]{12}$/.test(trimmed) ? trimmed : null;
  return hex ? hex.toLowerCase().match(/../g)!.join(':') : null;
}

// Burned-in, not a known virtual adapter, each once; wired and wireless taken
// in turn so that a PC with both sends both within the server's four.
export function chooseMacs(adapters: Adapter[], max = 4): string[] {
  const seen = new Set<string>();
  const usable = (kind: Adapter['kind']): string[] => {
    const macs: string[] = [];
    for (const adapter of adapters) {
      const mac = adapter.kind === kind ? normalizeMac(adapter.mac) : null;
      if (mac === null || !burnedInMac(mac) || VIRTUAL_PREFIXES.has(mac.slice(0, 8)) || seen.has(mac)) continue;
      seen.add(mac); macs.push(mac);
    }
    return macs;
  };
  const wired = usable('wired'); const wireless = usable('wireless');
  const chosen: string[] = [];
  for (let i = 0; chosen.length < max && (i < wired.length || i < wireless.length); i++) {
    if (i < wired.length && chosen.length < max) chosen.push(wired[i]!);
    if (i < wireless.length && chosen.length < max) chosen.push(wireless[i]!);
  }
  return chosen;
}

// macOS: blocks of "Hardware Port", "Device", "Ethernet Address". Bluetooth,
// bridges, the Thunderbolt networking ports and phone tethering are not network
// cards of this PC; a Thunderbolt Ethernet adapter is.
export function parseHardwarePorts(text: string): Adapter[] {
  const adapters: Adapter[] = [];
  for (const block of text.split(/\r?\n\s*\r?\n/)) {
    const port = /^Hardware Port:\s*(.+)$/m.exec(block)?.[1]?.trim();
    const mac = /^Ethernet Address:\s*(.+)$/m.exec(block)?.[1]?.trim();
    if (!port || !mac) continue;
    if (/bluetooth|bridge|^thunderbolt\s*\d*$|iphone|ipad|vpn|tunnel/i.test(port)) continue;
    adapters.push({ mac, kind: /wi-?fi|airport|wireless|wlan/i.test(port) ? 'wireless' : 'wired' });
  }
  return adapters;
}

// `ip -j link show`: the permanent address of each interface that runs on another one.
export function parsePermanentAddresses(json: string | null): Map<string, string> {
  const map = new Map<string, string>();
  if (!json) return map;
  try {
    const list: unknown = JSON.parse(json);
    if (!Array.isArray(list)) return map;
    for (const item of list) {
      const name = (item as { ifname?: unknown })?.ifname; const permanent = (item as { permaddr?: unknown })?.permaddr;
      if (typeof name === 'string' && typeof permanent === 'string') map.set(name, permanent);
    }
  } catch { /* an iproute2 without -j: no permanent addresses */ }
  return map;
}

// Linux: only interfaces backed by a device (no lo, bridge, docker, veth, tun,
// wireguard or bond) of Ethernet type; wireless when the kernel marks it so.
async function linuxAdapters(probe: HostProbe): Promise<Adapter[]> {
  const names = (await probe.list('/sys/class/net'))?.sort() ?? [];
  const permanent = parsePermanentAddresses(await probe.run('ip', ['-j', 'link', 'show']));
  const adapters: Adapter[] = [];
  for (const name of names) {
    if (!/^[A-Za-z0-9_.:@-]{1,32}$/.test(name)) continue;
    const base = `/sys/class/net/${name}`;
    if (!await probe.exists(`${base}/device`)) continue;
    if ((await probe.readText(`${base}/type`))?.trim() !== '1') continue;
    const wireless = await probe.exists(`${base}/wireless`) || await probe.exists(`${base}/phy80211`);
    // The address the interface runs on counts only when the kernel says it is
    // the card's own (addr_assign_type 0); one that was set or randomised can look
    // burned-in. Without that, only iproute2's permanent address may stand for the card.
    const own = (await probe.readText(`${base}/addr_assign_type`))?.trim() === '0';
    const mac = permanent.get(name) ?? (own ? (await probe.readText(`${base}/address`))?.trim() : undefined);
    if (mac) adapters.push({ mac, kind: wireless ? 'wireless' : 'wired' });
  }
  return adapters;
}

// Windows: the PowerShell command is fixed text; nothing from outside goes in it.
export const WINDOWS_ADAPTER_COMMAND = 'Get-NetAdapter -Physical | Select-Object PermanentAddress,MacAddress,NdisPhysicalMedium,NdisMedium,Virtual | ConvertTo-Json -Compress';

// NdisPhysicalMedium 14 is 802.3 and 9 (or 1) Wi-Fi; an adapter that leaves it
// unspecified (0) counts as wired when its medium is 802.3 (NdisMedium 0).
// Bluetooth (10), mobile broadband (8) and the rest are left out.
export function parseWindowsAdapters(json: string | null): Adapter[] {
  if (!json || !json.trim()) return [];
  let value: unknown;
  try { value = JSON.parse(json); } catch { return []; }
  const adapters: Adapter[] = [];
  for (const item of Array.isArray(value) ? value : [value]) {
    if (!item || typeof item !== 'object') continue;
    const adapter = item as { PermanentAddress?: unknown; MacAddress?: unknown; NdisPhysicalMedium?: unknown; NdisMedium?: unknown; Virtual?: unknown };
    if (adapter.Virtual === true) continue;
    const medium = adapter.NdisPhysicalMedium;
    const kind = medium === 14 || (medium === 0 && adapter.NdisMedium === 0) ? 'wired' : medium === 9 || medium === 1 ? 'wireless' : null;
    // The permanent address only. The one the adapter runs on may have been set
    // by hand and still look burned-in, so an adapter without it is left out.
    const mac = normalizeMac(adapter.PermanentAddress);
    if (kind && mac) adapters.push({ mac, kind });
  }
  return adapters;
}

async function adaptersOf(probe: HostProbe): Promise<Adapter[]> {
  switch (probe.platform) {
    case 'darwin': { const text = await probe.run('networksetup', ['-listallhardwareports']); return text ? parseHardwarePorts(text) : []; }
    case 'linux': return linuxAdapters(probe);
    case 'win32': return parseWindowsAdapters(await probe.run('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_ADAPTER_COMMAND]));
    default: return [];
  }
}

// ---------------------------------------------------------------------------
// OS

export function osFamilyOf(platform: NodeJS.Platform): OsFamily | null {
  return platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : platform === 'linux' ? 'linux' : null;
}

// macOS: ProductVersion from SystemVersion.plist (15.2); the kernel release would be Darwin's.
export function plistProductVersion(text: string | null): string | null {
  const version = text ? /<key>ProductVersion<\/key>\s*<string>([^<]*)<\/string>/.exec(text)?.[1]?.trim() : undefined;
  return version && OS_VERSION.test(version) ? version : null;
}

// Linux: the distribution and its version from os-release (ubuntu-22.04), else null.
export function osReleaseVersion(text: string | null): string | null {
  if (!text) return null;
  const field = (name: string): string | undefined => new RegExp(`^${name}=(.*)$`, 'm').exec(text)?.[1]?.trim().replace(/^(["'])(.*)\1$/, '$2');
  const id = field('ID'); const version = field('VERSION_ID');
  const joined = id && version ? `${id}-${version}` : undefined;
  return joined && OS_VERSION.test(joined) ? joined : null;
}

async function osVersionOf(probe: HostProbe): Promise<string | null> {
  const kernel = (): string | null => { const value = probe.release(); return OS_VERSION.test(value) ? value : null; };
  switch (probe.platform) {
    case 'darwin': return plistProductVersion(await probe.readText('/System/Library/CoreServices/SystemVersion.plist'));
    // 10.0.26100: Windows 11 reports 10.0 with a build of 22000 or more.
    case 'win32': return kernel();
    case 'linux': return osReleaseVersion(await probe.readText('/etc/os-release') ?? await probe.readText('/usr/lib/os-release')) ?? kernel();
    default: return null;
  }
}

// ---------------------------------------------------------------------------

export async function readHostIdentity(probe: HostProbe = systemProbe()): Promise<AnnounceHost> {
  let name: string | null = null;
  try { name = canonicalHostName(probe.hostname()); } catch { /* not readable */ }
  let osVersion: string | null = null;
  try { osVersion = await osVersionOf(probe); } catch { /* not readable */ }
  let macs: string[] = [];
  try { macs = chooseMacs(await adaptersOf(probe)); } catch { /* not readable */ }
  const host: AnnounceHost = { name, osFamily: osFamilyOf(probe.platform), osVersion, macs };
  // The server's own shape rules once more, before anything is sent: a value it would refuse goes empty here (B-024).
  return blankHostFields(host, hostProblems(host)) ?? host;
}

// What setup and doctor may print about the values: never the name or an address.
export function describeHost(host: AnnounceHost): string {
  return `PC 이름 ${host.name ? '있음' : '읽지 못함'}, OS ${host.osFamily ?? '모름'} ${host.osVersion ?? '판 모름'}, MAC 주소 ${host.macs.length}개`;
}
