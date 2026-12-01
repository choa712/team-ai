// Run by `npm run build`, once with --clear before tsc and once after it:
// writes dist/build-info.json, the commit the build was made from and whether
// tracked files differed from it, so the build names itself (src/version.ts:
// 0.1.0+7b2d0f6). Clearing first means a build that failed in tsc carries no
// commit, rather than the one before it. Best effort: without git, or when this
// folder is not the top of a checkout (a copy inside another repository), the
// file is removed and the version is the package's alone.
import { execFileSync } from 'node:child_process';
import { realpathSync, rmSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = fileURLToPath(new URL('../dist/build-info.json', import.meta.url));
rmSync(out, { force: true });
if (!process.argv.includes('--clear')) {
  // A git hook running the build sets these; they must not point git at another repository.
  const env = { ...process.env };
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE', 'GIT_PREFIX']) delete env[name];
  const git = (...args) => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000, windowsHide: true }).trim();
  const same = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
  try {
    if (!same(realpathSync(git('rev-parse', '--show-toplevel')), realpathSync(root))) throw new Error('not the top of a checkout');
    const commit = git('rev-parse', '--verify', 'HEAD^{commit}');
    const dirty = git('--no-optional-locks', 'status', '--porcelain', '--untracked-files=no') !== '';
    writeFileSync(out, `${JSON.stringify({ commit, dirty })}\n`);
    console.log(`build-info: ${commit.slice(0, 7)}${dirty ? ' (tracked files changed)' : ''}`);
  } catch {
    console.log('build-info: no commit recorded (not the top of a git checkout, or git is missing)');
  }
}
