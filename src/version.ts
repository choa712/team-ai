// The version this build names itself by: `teamai --version`, doctor's install
// line, and the collector version TeamAI Cloud is sent on enrollment, on every
// announcement and in every report. dist/ is built on each install and never
// committed, so the package version alone cannot tell two installs apart: the
// commit `npm run build` ran on is added, read from dist/build-info.json, which
// scripts/stamp-build.mjs writes. 0.1.0+7b2d0f6, with .dirty when tracked files
// differed from that commit. TeamAI Cloud takes ^[0-9A-Za-z.+-]{1,32}$ in all
// three places (routes/collectors.ts, routes/announce.ts, report/schema.ts); a
// string that would not fit drops the commit rather than be refused.
import { readFile } from 'node:fs/promises';

export interface BuildInfo { commit: string; dirty: boolean }

export const SERVER_VERSION = /^[0-9A-Za-z.+-]{1,32}$/;
const COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const shortCommit = (commit: string): string => commit.slice(0, 7);

export function formatVersion(version: string, build: BuildInfo | null): string {
  if (!build) return version;
  // Semver build metadata takes one "+"; a version that has one already gets the commit as another dot-part.
  const full = `${version}${version.includes('+') ? '.' : '+'}${shortCommit(build.commit)}${build.dirty ? '.dirty' : ''}`;
  return SERVER_VERSION.test(full) ? full : version;
}

// Not written yet, unreadable or not the stamp's shape: no commit.
export async function readBuildInfo(file: string | URL): Promise<BuildInfo | null> {
  try {
    const value = JSON.parse(await readFile(file, 'utf8')) as Partial<BuildInfo> | null;
    return value && typeof value.commit === 'string' && COMMIT.test(value.commit) ? { commit: value.commit, dirty: value.dirty === true } : null;
  } catch { return null; }
}

async function readPackageVersion(): Promise<string> {
  for (const relative of ['../package.json', '../../package.json']) {
    try { const value = JSON.parse(await readFile(new URL(relative, import.meta.url), 'utf8')) as { name?: string; version?: string }; if (value.name === 'teamai-cli' && typeof value.version === 'string' && SERVER_VERSION.test(value.version)) return value.version; } catch { /* try the next */ }
  }
  return '0.0.0';
}

// Read as the process starts (this module loads with the CLI), not on first
// use: a supervise that outlives `teamai update` and links or reports only
// later still names the code it runs, not the build now on disk.
const current: Promise<string> = (async () => formatVersion(await readPackageVersion(), await readBuildInfo(new URL('../build-info.json', import.meta.url))))();
export function packageVersion(): Promise<string> { return current; }
