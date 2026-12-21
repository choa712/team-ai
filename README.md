# TeamAI

**English** · [한국어](README.ko.md) · [日本語](README.ja.md) · [中文](README.zh-CN.md) · [Español](README.es.md)

TeamAI is a local multi-account relay for **Claude Code**, the official **Codex CLI** and the official **Grok CLI**. It keeps a separate account pool for each provider and retries a request with another account when the selected subscription is unavailable or out of quota.

![TeamAI dashboard](docs/dashboard.png)

<sub>The dashboard above is a real capture, taken with <code>teamai capture --redact full</code>: real quota and activity, no account addresses.</sub>

> TeamAI is an independent open-source project. It is not affiliated with Anthropic, OpenAI, xAI, or the unrelated service at teamai.com.

## This fork (choa712/team-ai)

This is a fork of [soulduse/team-ai](https://github.com/soulduse/team-ai). It tracks upstream and adds the changes below; sync with `git fetch upstream` (the `upstream` remote points at soulduse/team-ai). Everything not listed here, including the account pool and proxy robustness, is upstream.

- **Codex App binding.** `teamai codex-app bind|unbind|status` writes a managed `[model_providers.teamai]` block into `~/.codex/config.toml`, so the Codex CLI and app route through the relay. `unbind` restores the previous provider from saved state.
- **Import from codex-multi-auth.** `teamai import codex` also reads the codex-multi-auth config shape (an `accounts` array with per-account `workspaces` and `currentWorkspaceIndex`), so existing codex-multi-auth accounts migrate without a fresh login.
- **launchd supervisor.** `teamai supervise` starts the server and restarts it on health failure, backed by a `/health` endpoint and a control-port `probeServer`. It keeps the relay running independently of any terminal.
- **Health-aware status and stop.** `status` and `stop` separate a recorded pid from a health-probed one and report the supervisor, so a dead-but-recorded server reads as `unhealthy` rather than `running`.
- **Launcher rename `tac` to `taic`.** The relayed Claude launcher is `taic`, which avoids clashing with the coreutils `tac`.
- **Dependency pin.** `js-yaml` is pinned through `overrides`.
- **A request that may have run upstream is never re-sent.** A connection that dropped after the body went out (`ECONNRESET`, a closed socket, a header timeout) is answered `502` with the cause and `x-teamai-502-reason: may_have_run`; it is neither retried nor sent to another account, since upstream may already have run it. A connection that was never made still fails over. Upstream re-sends such a request; this fork does not.
- **A connection failure is retried, not reported as spent quota.** When the relay itself cannot reach upstream (`fetch failed`: a route or DNS blip), the failure is treated as transient when the connection was never made (`ECONNREFUSED`, `ENOTFOUND`, a connect timeout): the relay retries after the two-second bench, a request that arrives while every account is benched waits for the bench instead of hearing `429 quota_exhausted`, and a bench too long to wait out is answered `503` with a `Retry-After`. The cause (`ECONNREFUSED`, `ENOTFOUND`, ...) is written to the activity log.
- **Launchers work on Windows.** npm's Windows shims start every command as `node <file>`, so with all launchers pointing at `cli.js`, `tax`, `taic`, `tai` and `tag` ran as plain `teamai`. Each launcher now has an entry file of its own (`src/bin/`). Upstream has the same defect for `tac`.
- **One-command install on Windows and a safer one on macOS.** `scripts\install.cmd` (see Install), a user bin fallback when `npm link` is refused, a `~/.zshrc` created when a new Mac has none, and a warning when the relay port is already taken.
- **No TeamClaude Cloud.** The fork used to share Claude accounts through TeamClaude Cloud; that service has ended and the feature is gone. Accounts are logged in on each machine.
- **TeamAI Cloud reporting (phase 1).** `teamai cloud link|push|status|unlink|run` enrolls the install with a TeamAI Cloud server and reports its accounts' state and typed events, signed with a device key; no token ever leaves the machine. `teamai setup` lets a team PC announce itself and wait for an administrator's approval instead of entering a code, and `teamai doctor` says in one Korean line per problem what is wrong and what to run. See [TeamAI Cloud](#teamai-cloud-teamai-cloud).
- **`teamai update`.** Moves the install's checkout forward to `choa712/team-ai` `main` (fast-forward only, from no other remote) and rebuilds it with the install script; `teamai doctor` says when a newer commit exists, and the version names the build's commit (`0.1.0+7b2d0f6`), which TeamAI Cloud receives. See [Updating](#updating).
- **Start at sign-in on Windows and macOS.** `teamai autostart on|off|status` registers a per-user Task Scheduler task on Windows, or writes and loads the LaunchAgent `com.teamai.proxy` on macOS, that starts `teamai supervise` when you sign in, so the relay and TeamAI Cloud reports keep going after the terminal is closed; `teamai setup` runs it once the PC is linked. See [Starting at sign-in on Windows](#starting-at-sign-in-on-windows-teamai-autostart) and [Starting at sign-in on macOS](#starting-at-sign-in-on-macos-teamai-autostart).
- **Activity log on disk.** Every relay event is appended to `~/.config/teamai/events.log` (rotated at 8 MB, one previous file kept as `.1`), in addition to the 200-entry ring the dashboard shows — which is only minutes deep under a busy fleet.

## Requirements

- Node.js 20+
- macOS, Linux, or Windows
- `claude` and/or `codex` installed separately
- Your own Claude Pro/Max/Ultra, ChatGPT Codex or SuperGrok subscription accounts

## Install

macOS and Linux:

```bash
git clone https://github.com/choa712/team-ai.git
cd team-ai
./scripts/install.sh --with-shell
```

Windows (`cmd.exe` or PowerShell, under any execution policy):

```powershell
git clone https://github.com/choa712/team-ai.git
cd team-ai
scripts\install.cmd
```

Both install dependencies, build, link the `teamai`/`tai`/`taic`/`tax`/`tag`
commands and check that they resolve. They are idempotent; to upgrade an
install, run `teamai update` (see [Updating](#updating)). `install.sh` adds the shell block with `--with-shell`, skips
it with `--no-shell` and asks otherwise; `--dry-run` shows the plan. When npm
cannot link into its global prefix, the commands go to `~/.local/bin` (macOS,
Linux) or `%LOCALAPPDATA%\TeamAI\bin` (Windows) and that directory is put on
PATH. On Windows the installer also removes the TeamAI `.ps1` shims when the
execution policy would refuse them, so PowerShell runs the `.cmd` instead, and
`scripts\install.cmd -Uninstall` removes the commands again. Both warn when the
Claude or Codex port is held by another program, such as a TeamClaude relay
still running.

Both also check for TeamClaude. `install.sh --remove-teamclaude`
(`scripts\install.cmd -RemoveTeamClaude` on Windows) stops it, removes the
`ANTHROPIC_BASE_URL` it wrote into `~/.claude/settings.json` and its `/teamclaude`
skill, and uninstalls the `teamclaude-cloud` package. That settings line matters:
it overrides the address `taic` passes, so TeamAI sessions would otherwise reach
TeamClaude, or a dead port once it stops. TeamClaude's account file
(`~/.config/teamclaude.json`) is kept. It does not stop a running TeamClaude while
any Claude Code or Codex process runs, because that cuts off the sessions that go through it;
`node scripts/remove-teamclaude.mjs --force` goes ahead when none of them does. A Codex block TeamClaude left in `~/.codex/config.toml` is reported, not
edited: run `teamclaude codex off`, then the removal again.

Both also stop Claude Code's background service (`claude daemon stop --any
--keep-workers`; background sessions keep running). That service sits behind the
sessions list (`claude agents`, or the left arrow in a session) and keeps the
variables of the shell that started it. One started by a plain `claude` has no
relay address, and a session made through `taic` then stops with `No LLM
gateway` when it is opened from the list. Open the list through TeamAI
(`taic agents`, or the left arrow inside a `taic` session) so the service starts
with the relay address; if the message appears later, run the same command and
reopen.

To do the same by hand:

```bash
npm install
npm run build          # required: dist/ is not committed
npm link
```

On Windows `npm link` creates `teamai`/`tai`/`taic`/`tax`/`tag` commands for
`cmd.exe` and PowerShell, and the launchers start an npm-installed
`claude.cmd`/`codex.cmd` with every argument escaped for `cmd.exe`. The shell
setup section below is for macOS and Linux. On Windows and macOS,
`teamai autostart on` starts the relay at sign-in (see
[Starting at sign-in on Windows](#starting-at-sign-in-on-windows-teamai-autostart) and
[Starting at sign-in on macOS](#starting-at-sign-in-on-macos-teamai-autostart)).

Automating this from an AI agent? See [AGENTS.md](AGENTS.md), which states the
same steps as deterministic commands with verification and failure branches.

### Updating

```bash
teamai update            # fetch choa712/team-ai main, move this checkout forward, rebuild
teamai update --check    # only say whether a newer commit exists; changes nothing
teamai --version         # this build: package version + commit, e.g. 0.1.0+7b2d0f6
```

A `git pull` alone leaves the old build running, since `dist/` is not in the
repository. `teamai update` does both steps on the checkout the running
`teamai` was built in. It fetches `main` only from a remote whose URL is
`choa712/team-ai` (https or ssh, any host or ssh alias; `origin` first), never
from another one such as `upstream`; a checkout without one is refused with
the `git remote add` line to run. It refuses while tracked files have
uncommitted changes and moves forward only: `git merge --ff-only` on a branch,
and a detached HEAD only to a commit that contains it. It never resets,
rebases or forces. Then it runs the install script without touching the shell
(`./scripts/install.sh --no-shell`; on Windows what `scripts\install.cmd`
runs, with `-UserBin` when the install used that folder). A checkout already
at `main` is still rebuilt when the build is not of that commit, which covers
an earlier `git pull` without the install script. Installs older than this
command update once by hand: `git pull`, then the install script.

A running relay, and `teamai supervise`, keep the code they started with, so
`update` then looks at what still runs the old build. Every relay names its
build in its control port's `/health` and every supervisor in
`supervisor.json`; one that names none is older than this check and counts as
an old build. `update` restarts them only while the relay relays no request,
and the relay itself decides that: `POST /stop-if-idle?pid=<relay pid>` on the control
port (client token) counts every response it has not closed yet (body upload, retry
waits and a slow client's read included) and every token refresh under way, and when that is 0 it stops in the same
step, as it does on SIGTERM: it drains and saves. From that answer on it starts
no token refresh. A request that arrives after that answer gets a retryable 503
(`x-teamai-503-reason: relay_restarting`). `update` signals no process:

- a supervise on the old build ends through its relay. Asked with
  `&supervisor=exit`, the idle relay exits with code 75, and the supervise
  that started it ends instead of starting the next relay, so no request can
  land in between. launchd then starts macOS' login item again (`update` runs
  `launchctl kickstart` without `-k` in case it did not); on Windows `update`
  starts the sign-in task again;
- a supervise started by hand in a terminal is left as it is: the line says
  to stop it there and run `teamai supervise` again;
- a supervise older than this handshake (it recorded no build) cannot end
  that way, so it and its relay are left running and the line says how to
  restart them once by hand;
- a relay alone is restarted only under a supervise, which starts the next
  one. A relay a launcher started is only named (`teamai restart`);
- a relay that is recorded but does not answer may be in the middle of a long
  turn: nothing around it is restarted;
- a relay older than `/stop-if-idle` cannot be asked, so it is not restarted
  either. The line says how to restart it once by hand when no session is
  open (a login item: `launchctl kickstart -k gui/$(id -u)/com.teamai.proxy`).

With requests in flight nothing is restarted and it prints `처리 중인 요청이
N개라 다시 시작하지 않았습니다. 끝난 뒤 teamai update 를 다시 실행하세요`: a
run that finds the install current looks again, so `teamai update` is also the
command for later. `teamai doctor` reports a relay or a supervise on another
build than the installed one as a problem (`[문제] 중계: teamai supervise(pid
N)가 설치된 빌드(…)가 아닌 …로 돕니다`) with `teamai update` as the fix: until
it is restarted, what the update brought (asking for approval, a new report
field) does not run. When one of them is older than this check (it names no
build), `update` cannot restart it, so the fix is the one-time restart by hand
(`열린 세션이 없을 때 이번 한 번만 직접 다시 시작합니다 (로그인 항목이면 launchctl
kickstart -k gui/<uid>/com.teamai.proxy, 아니면 teamai supervise 를 띄운 터미널에서 멈춘(Ctrl-C) 뒤
다시 실행)`); `teamai restart` would restart only the relay under it. The Windows sign-in task needs no
change: `update` moves the checkout in place, so the `dist\src\cli.js` the task
runs stays where it was. When the install script fails, the
checkout has already moved and the build may be half done (`npm ci` removes
`node_modules` first and the build rewrites `dist/` in place): fix the cause
shown and run the install script again from the install folder. One update
runs per install at a time, and a second one is refused while the first one's
install script still runs, even when the first `teamai update` was killed.
Stopping an update (Ctrl-C) stops its install script and everything under it.

`npm run build` records the commit it built in `dist/build-info.json`
(`scripts/stamp-build.mjs`), marked `.dirty` when tracked files differed from
it. That version is what `teamai --version` and `teamai doctor` print and what
TeamAI Cloud receives. `teamai doctor` asks `git ls-remote` (5 seconds at most)
whether `main` has moved and says so in one line; when it cannot ask, it says
that in one neutral line.

## Quick start

```bash
teamai login
tai
```

`login` asks whether to add `[1] Claude`, `[2] Codex` or `[3] Grok`. Repeat it for additional accounts. `tai` is the short session command and is equivalent to `teamai start`: it launches the local relay and opens the dashboard. With no account logged in yet the relay would stop at once, so the dashboard opens without it and says so: press `a` there to add the first account, and the relay starts. From the TUI press `1` to launch Claude Code, `2` to launch Codex or `3` to launch Grok. When the client exits, the dashboard returns.

For a direct provider session, use the dedicated launchers. They automatically start the TeamAI relay when necessary and pass every trailing argument to the official client:

```bash
taic                  # Claude Code through the TeamAI account pool
taic --resume         # same as: teamai claude --resume
tax                   # Codex through the TeamAI account pool
tax resume            # same as: teamai codex resume
tag                   # Grok CLI through the TeamAI account pool
teamai claude         # long form of taic
teamai codex          # long form of tax
teamai grok           # long form of tag
teamai session        # choose [1] Claude, [2] Codex or [3] Grok interactively
```

The names intentionally avoid replacing an existing TeamClaude `tc` shell function and the standard `tac` text utility. `tc` can continue to target TeamClaude while `taic` and `tax` target TeamAI.

## Shell setup

```bash
./scripts/install-shell.sh            # adds a marked block to ~/.zshrc
./scripts/install-shell.sh --dry-run  # show the diff, write nothing
./scripts/install-shell.sh --uninstall
```

It defines `cl` (Claude Code) and `co` (Codex) through the pool, plus `tai`,
`tais` and `taistart`/`tairestart`/`taistop` for the LaunchAgent, and unsets a
globally pinned `ANTHROPIC_BASE_URL` — TeamAI points each session at its own
port, so a stale global value only routes traffic to a proxy that may no longer
be running. The block is delimited by markers and rewritten in place, so
re-running it upgrades rather than appends; every write leaves a timestamped
backup, and install/uninstall cycles restore the file byte for byte.

A supervisor is optional: `cl`, `co`, `tai` and `teamai run` all start the relay
themselves when the authenticated control health check is not answering, so
they keep working if the LaunchAgent is unloaded, fails, or was never installed.
`teamai supervise` also watches that health endpoint and replaces a server after
three consecutive failures, covering the case where a PID survives but its
listeners do not. When startup does fail, the reason from the server (a port
already in use, an unreadable credential file) is reported instead of a bare
"did not start", and the full output is kept at
`~/.config/teamai/server-start.log`.

### Running the relay as a login item

On macOS, `teamai autostart on` writes and loads this LaunchAgent for you, and
`teamai setup` runs it once the PC is linked (see
[Starting at sign-in on macOS](#starting-at-sign-in-on-macos-teamai-autostart)). Write it by
hand only to change it. The `taistart`/`tairestart`/`taistop` aliases installed
above drive a LaunchAgent labeled `com.teamai.proxy`, so use exactly that label.
This is what `on` writes:

```xml
<!-- ~/Library/LaunchAgents/com.teamai.proxy.plist -->
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>          <string>com.teamai.proxy</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/local/bin/node</string>
    <string>/ABSOLUTE/PATH/TO/team-ai/dist/src/cli.js</string>
    <string>supervise</string>
    <string>--keep-relay</string>
  </array>
  <key>RunAtLoad</key>      <true/>
  <key>KeepAlive</key>      <true/>
  <key>StandardOutPath</key> <string>/Users/YOU/.config/teamai/supervisor.log</string>
  <key>StandardErrorPath</key> <string>/Users/YOU/.config/teamai/supervisor.err.log</string>
</dict>
</plist>
```

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.teamai.proxy.plist
```

Use `command -v node` for the real Node path; a LaunchAgent does not inherit
your shell's PATH. Use `launchctl` to stop a supervised login item; stopping
only the child relay causes the supervisor to replace it.

### Starting at sign-in on Windows (`teamai autostart`)

```powershell
teamai autostart on           # register the task and start teamai supervise now (--no-start: register only)
teamai autostart status       # whether the task exists and supervise runs
teamai autostart off          # delete the task
```

`on` registers a Task Scheduler task named `TeamAI Supervise-<your SID>` (one
per Windows user, so two people sharing a PC each get their own) that runs
`teamai supervise` when you sign in, so the relay is up and TeamAI Cloud
reports go on after the terminal is closed. `teamai setup` runs it on Windows
once the PC is linked (`--no-autostart` skips that); when it fails there,
`setup` still succeeds and prints `teamai autostart on` to run later.

The task is yours alone. It starts at your own sign-in and runs only while you
are signed in, with limited rights (never elevated, never as SYSTEM), and no
password is stored. It has no time limit (the scheduler's 72-hour default is
off), runs on battery, has the scheduler's restart on failure set (three tries,
a minute apart), and never starts a second copy while one runs. It runs this
install by absolute paths: `conhost.exe --headless "<node.exe>"
"<checkout>\dist\src\cli.js" supervise --keep-relay`, where `node.exe` is the
one that ran `on`. That is what the `teamai` command runs in the end, without `cmd.exe` and
without a PATH lookup at sign-in; `conhost --headless` keeps the console window
out of sight. Nothing is downloaded at sign-in. Run `on` again after installing
in another folder or moving Node: it replaces the task, so there is still one,
with the new paths. A `TEAMAI_HOME` or `XDG_CONFIG_HOME` set in the window
that runs `on` would not reach the task, so the data folder it names goes with
it (`--teamai-home`). A path with `%` or `"` in it is refused.

`on` also starts the task at once, even when a supervisor already runs (one
started by hand ends with its terminal; the task's copy stands by, named in
`$TEAMAI_HOME/supervisor-standby.json`, and takes over then; `on` fails when it
cannot see it there). That cuts nothing: plain `teamai supervise` takes over a relay
that already runs (and ends its open sessions), but `--keep-relay` never stops
a relay it did not start, at start or later (not even one that stopped answering: `teamai
restart` replaces that one). While a relay started by `tai` or a launcher runs, it
leaves it alone and only reports (the TeamAI Cloud loop reads that relay); once
that relay stops, it starts and supervises its own. `teamai cloud unlink`
leaves the task, since supervise also runs the relay. To uninstall, run
`teamai autostart off` before `scripts\install.cmd -Uninstall`.

Run `on` (and `setup`) from a normal window, not one opened as administrator.
A task an elevated window registered for you cannot be replaced from a normal
one (`schtasks` answers with exit code 1). When that task is switched on and
runs exactly what `on` would write (one action, this `conhost.exe`, this
`node.exe` and checkout, `supervise --keep-relay`, the same data folder,
limited rights, at your own sign-in, with the same settings: no time limit,
runs on battery, restart on failure), `on` uses it as it is instead of failing: it prints `작업
스케줄러에 "TeamAI Supervise" 가 이미 있습니다 (다른 권한으로 만든 작업이라 다시
쓰지 못해 그대로 씁니다)` and starts it as above. Any other task (switched off,
plain `supervise`, other paths) is neither used nor started, and `on` fails as
before; delete it from an elevated window (`teamai autostart off` there) and run
`on` again from a normal one.

### Starting at sign-in on macOS (`teamai autostart`)

```bash
teamai autostart on           # write the login item and start teamai supervise now (--no-start: write only)
teamai autostart status       # whether the plist exists and is loaded, and whether supervise runs
teamai autostart off          # delete the plist (what runs now keeps running until you sign out)
```

`on` writes `~/Library/LaunchAgents/com.teamai.proxy.plist` (the login item
above) and loads it with `launchctl bootstrap gui/<uid>`, which starts it. It
runs the same `supervise --keep-relay` as the Windows task, by absolute paths:
the `node` that ran `on` and `<checkout>/dist/src/cli.js`, plus `--teamai-home`
when `TEAMAI_HOME` or `XDG_CONFIG_HOME` is set in that window. When a `node` on
your PATH is the same binary (Homebrew's `/opt/homebrew/bin/node`), that path is
written in place of the versioned one under `Cellar`, which `brew upgrade`
removes. launchd keeps it alive (it starts it again when it ends, which is how
`teamai update` moves it to a new build), and its output goes to
`supervisor.log` and `supervisor.err.log` in the data folder. `teamai setup`
runs `on` once the PC is linked (`--no-autostart` skips that); a failure there
is one line, and `setup` still succeeds.

Starting cuts nothing, as on Windows: behind a `teamai supervise` started by
hand it stands by and takes over when that one ends, and a relay that `tai` or a
launcher started is left running. A login item that is already loaded is never
replaced, whatever it runs, since that would stop its supervise and the relay
under it: to change it, unload it yourself (`launchctl bootout
gui/$(id -u)/com.teamai.proxy`, which ends the sessions on that relay) and run
`on` again. A loaded item whose plist is gone (after `off`) gets the plist back
for the next sign-in and keeps running as it is. When `launchctl` cannot be
asked, a plist that is there is left as it is. An item you switched off with
`launchctl disable` stays off, as a task switched off in Task Scheduler does:
`on` writes nothing for it and names `launchctl enable
gui/$(id -u)/com.teamai.proxy`, doctor reports it, and `--fix` leaves it. A plist that is there but not
loaded and differs is first moved to `com.teamai.proxy.plist.replaced-<time>`
in the data folder; the new one is written to a hidden file beside it and
renamed over it, so it is never half written. A plist that is a link (a
dotfiles manager's) or cannot be read is not replaced. Run `on` as yourself,
not with `sudo`: root is refused. Run `on` again after moving the checkout or
Node. A path with a control character, or a relative `TEAMAI_HOME` or
`XDG_CONFIG_HOME`, is refused. A `setup` stopped with
Ctrl-C writes no plist after the stop and loads nothing. `off` deletes the
plist only (a link goes as a link, also one to a file that is gone); what runs
now keeps running until you sign out.

On Linux `autostart` creates nothing: `status` says so, `on` fails, and `off`
deletes nothing.

## Accounts

On a PC linked to [TeamAI Cloud](#teamai-cloud-teamai-cloud), company accounts come in on their own while `teamai supervise` runs; add only personal accounts (`a` in the dashboard, or `teamai login`).

Codex uses its normal browser login flow. TeamAI does not require ChatGPT's optional device-code authentication setting to be enabled.

Claude login opens the authorization page in the default browser (`open` on macOS, `xdg-open` on Linux, `rundll32` on Windows). The URL is always printed too, so on a headless box with no browser opener the login still goes ahead: open it on any machine and finish there.

Credential import is optional and only works when an exportable credential file exists:

```bash
# Import every account from an existing TeamClaude config.
teamai import claude --from ~/.config/teamclaude.json

# Import Codex CLI's current file-based login, when present.
teamai import codex

# Import every account from codex-multi-auth, each keyed by the ChatGPT account its token names
# (the selected workspace only when the token names none).
teamai import codex --from ~/.codex/multi-auth/openai-codex-accounts.json --dry-run
teamai import codex --from ~/.codex/multi-auth/openai-codex-accounts.json
```

`--private` on `login` or `import` marks the account as your own for [TeamAI Cloud](#teamai-cloud-teamai-cloud); `teamai ownership <provider> <account> personal|company` changes it later. In the dashboard, `m` toggles it for the selected account, and `m` on the add screen (`a`) marks the account you are about to sign in; an account marked your own shows `private` after its address, in an `owner` column that appears only in a section holding one. It does not change routing, so neither key restarts the relay.

Recent Claude Code versions may store credentials in the macOS Keychain rather than `~/.claude/.credentials.json`; use `teamai login` in that case. `import` never modifies the original TeamClaude, Claude Code, or Codex files. TeamAI uses a persistent isolated Codex home for relayed sessions, so the user's original `~/.codex` remains untouched.

**Grok.** `teamai login grok` runs `grok login` in a throwaway `GROK_HOME`, so each account gets a sign-in of its own and your `~/.grok` session is neither replaced nor shared. Only xAI's own sign-in (`auth.x.ai`) can be pooled; an API key or a company SSO login cannot. `teamai import grok` reads `~/.grok/auth.json` without modifying it, but the imported account then shares one refresh token with your own `grok`: whichever refreshes first can sign the other out, so prefer `login` for an account you also use directly. A relayed session (`tag`) runs in `$TEAMAI_HOME/grok-home` with the relay's client token as its API key — your `config.toml` is copied in and `skills`, `installed-plugins` and `hooks` are linked, but no sign-in is — so every model request reaches the relay, which sends it on with a pooled account. Grok's weekly limit is read from the same endpoint its `/usage` screen uses, which spends no quota.

## Operations

```bash
teamai status                                  # server state + account table + recent notices
teamai accounts [claude|codex]                 # account table only
teamai start                                   # start relay, open dashboard
teamai stop                                    # stop the relay
teamai restart                                 # stop, start, open dashboard
teamai server                                  # run the relay in the foreground
teamai supervise                               # run and health-supervise the relay
teamai supervise --keep-relay                  # same, but wait out another supervisor and leave a relay it did not start running
teamai tui                                     # dashboard only, no auto-start
teamai codex-app bind                          # route Codex App through TeamAI
teamai codex-app status
teamai codex-app unbind                        # restore the previous provider
teamai disable codex user@example.com
teamai enable codex user@example.com
teamai priority claude user@example.com 1      # or: auto
teamai fable-only claude user@example.com on  # or: off
teamai capture [--redact partial|full|none] [--out DIR]   # dashboard → .txt + .png, no TTY needed
teamai usage [--json] [--redact partial|full|none]       # quota per account and window, as a table or JSON
teamai ownership codex user@example.com personal          # or: company; what TeamAI Cloud is told
teamai setup --url https://teamai.example.com --server-key <fingerprint> --announce <value>   # the install line; see "TeamAI Cloud"
teamai autostart on|off|status                             # Windows and macOS: start teamai supervise at sign-in; see "Starting at sign-in on Windows" / "on macOS"
teamai doctor [--fix]                                      # install, updates, relay, logins, TeamAI Cloud: one line per problem (--fix: fix what is safe, look again)
teamai update [--check]                                    # move to choa712/team-ai main and rebuild; see "Updating"
teamai --version                                           # this build: package version + commit
teamai cloud link <enrollment string> --url https://teamai.example.com
teamai cloud push|status|unlink|run                        # see "TeamAI Cloud"
```

`codex-app bind` changes only the top-level `model_provider` and appends a
marked `model_providers.teamai` block to the active Codex config. The prior
provider is recorded under `~/.config/teamai` and restored by `unbind`; unrelated
TOML text is left byte-for-byte intact. The managed block contains the local
relay bearer token, so the Codex config remains mode `0600`. Restart Codex App
after binding or unbinding. Keep the supervisor running while the app is bound.

Accounts are ordered by how much quota they have left, least-spent first, in
both the dashboard and the pool's own selection — so the top row is the account
the next request would go to. Claude is judged on its model-weekly (Fable)
window rather than the overall one, because that is what actually refuses the
top model first. Once every account is spent they all tie, and the order falls
through to whichever frees up soonest — on a fleet where nothing can serve a
request today, time-to-reset is the only thing that separates them (Claude on
its Fable window, Codex on its weekly one). An unmeasured
account sorts last (unknown is not the same as empty), a pinned priority still
wins, and `c` toggles back to configured order.

**Model-aware routing.** Only the top model (Claude's Fable tier) draws on the
model-weekly window, so a request that does not need it — Opus, Sonnet, Haiku —
is routed away from accounts that still have Fable budget and onto accounts
whose Fable window is already spent (at or above `fableReserveThreshold`),
ranked within that group by their overall weekly window. This keeps each
account's scarce Fable budget for the requests that actually need it, and puts
otherwise-idle weekly headroom to use. When no spent account is free the request
falls back to a reserved one rather than failing. A Fable request keeps the
plain least-spent order; set `fableReserveThreshold` to `1` to turn the split
off.

A Fable-tier 429 (`7d_oi` rejected while the shared `7d` window is still
allowed) benches only that account's Fable window, not the account: every other
model keeps being served from it, instead of the whole account sitting idle for
up to a week over a budget only the top model spends. A 429 that rejects a
shared window benches the account as usual.

**Fable-only accounts.** Off by default for every account: `teamai fable-only claude <account> on` turns one Claude account into the home for Fable. While its model-weekly (Fable) window still has budget, every Fable request goes there first — ahead of any other account, even a pinned priority — and no request for another model (Opus, Sonnet, Haiku) is routed to it (only the relay's own background quota probes may touch it). Fable's allowance is at most half of the weekly limit, so once that window is spent the rest of the account's week would sit idle: from then on Fable spills to the other accounts and the fable-only account serves every other model like any other. The dashboard shows its state as `fable` while it is reserved. A running relay picks the change up on `R` in the dashboard or `teamai restart`.

**Limit-reset tickets.** Claude may grant an account limit-reset tickets. The `resets` column and `teamai accounts` show how many each account holds: `R<n>` resets the whole weekly limit, `F<n>` only the Fable window. They are read from the same usage request the relay already makes (`?cedar_ember=1`); TeamAI only displays them and never redeems one — use them from Claude itself. The column appears only when some account holds tickets and the row still fits the terminal width. A count nobody has re-read in a day may already be spent, so it is dimmed (`, stale` in `teamai accounts`). If upstream refuses the ticket request for an account while the plain read works, the relay reads that account's quota the plain way and stops asking it for tickets for six hours.

The full-screen TUI groups Claude and Codex accounts and keeps the currently selected account anchored even when usage changes. Claude rows show the `7d overall` and model-scoped `7d Fable` windows independently — Claude folded its 5-hour session limit into the weekly one in November 2026, so a `5h session` column appears only while some account still reports a live 5-hour window; Codex rows show its primary and secondary windows, each titled with the span that account actually reports (`1w limit`); Grok rows show the plan's weekly limit, the figure its `/usage` screen shows. Quotas are learned from official-client responses and retained across restarts.

The footer exposes the same account workflow as TeamClaude: launch Claude/Codex/Grok, select, switch, enable/disable, order, delete, add/login, re-measure (`R`), and quit. `switch` pins the selected account to the front of its provider pool; order mode can assign a rank or return an account to automatic scheduling. Claude profile refreshes show the plan tier (`Ultra` (formerly Max 20x), `Max 5x`, `Pro`; a tier TeamAI does not recognise is shown by its reported name rather than as `OAuth`) and unhealthy subscription states such as `past_due` in red. Codex shows the plan named in its access token. Grok's token carries the plan only as a number: `7` is shown as `Super`, any other as `tier N`; because the number is fixed when the token is issued, a plan change shows after the next token refresh. An account whose subscription is in arrears (`past_due`, `unpaid`) is spent last: it still serves, but only once no healthy account can take the request, because upstream may cut it off mid-session.

`v` opens a show/hide menu: each account section (Claude, Codex, Grok), each gauge (Claude 5h session, 7d overall, 7d Fable, reset tickets; Codex first and second limit; Grok weekly limit), the private label, the plan, state, order, renewal and measured-at columns, and the activity log can be switched off and back on with Space or Enter. The choice is saved to `config.json` as `display.hidden`, so it holds across restarts and in `teamai capture`; it changes only what is drawn, never routing, and the cursor skips hidden sections. In the footer, `s` (pin to the front) is labelled `pin` and `d` `del`; when the hints are wider than the terminal, the least-needed ones (`↑↓ move` first) are dropped, while quit and the launch keys always stay.

`p` saves a capture of the dashboard, and `teamai capture` does the same from a script or an agent, no terminal required. Each capture is a pair of files under `~/.config/teamai/captures/` (or `--out DIR`): the frame as text with its colors intact, and the same frame as a PNG drawn with a built-in bitmap font, so nothing beyond Node is needed. Account addresses are masked before the frame is drawn — in the account column, the footer and the activity log alike — as `de•••••••••w@gm•••.com` by default; `--redact full` replaces them with `account #N`, and `--redact none` keeps them for a capture that stays private. From the dashboard, `P` (shift) takes the `account #N` capture and `p` the default one; both also reveal the PNG in your file manager and put the image on the clipboard — on macOS out of the box, on Linux where `xdg-open` and `wl-copy` or `xclip` are installed; on Windows the files are saved but neither step runs — and the footer says which of those happened. The image at the top of this README is one such capture.

`R` re-measures quota across the whole fleet. Quota is never polled from a separate endpoint — it is learned from the rate-limit headers upstream returns, so an account that has served no traffic shows `-` until something measures it. `R` replays a known-accepted request shape against every idle account in parallel (including already-measured and throttled ones, whose 429s still carry authoritative headers) and reports an honest `measured/targets` count. That shape is committed only from a real 2xx that flowed through the proxy, so until one request has succeeded `R` reports that no probe template exists yet rather than guessing a payload. Accounts missing the model-scoped weekly (Fable) window get one extra top-up probe, because that window only appears on responses to Fable-tier requests. `R` also re-reads every account's subscription status, so a bill just paid stops showing `past_due` without waiting for the six-hourly refresh. While it runs, the footer shows a yellow spinner with how many accounts have been read and the elapsed time, and each row's measured-at column shows a spinner until that account is read, then a green `✓ updated`; when it finishes, an account that could not be read shows a red `✗` and why (`blocked`, `re-login`, `retrying`, or the failed read's status such as `403`) for a few seconds, and the footer sums up in green, yellow or red with up to three of those accounts named.

The server also warms up on its own every five minutes (`warmupIntervalMs`, 0 to disable): it clears quota windows upstream has already reset and measures only the accounts that are unmeasured, so a settled fleet costs nothing per tick and a window that rolls over refills without anyone pressing `R`. An account whose upstream never reports quota is dropped after three fruitless attempts, and that budget is renewed whenever its window resets or you press `R`.

Idle accounts are kept alive on the same five-minute cycle: any account whose token is expiring or whose last attempt errored is refreshed, one at a time. Ordinary traffic sticks to a few accounts and warm-up deliberately never refreshes, so without this an account no one uses could let its refresh-token chain lapse and be invalidated upstream. The sweep is sequential on purpose — refreshing the whole fleet at once after a long downtime would burst the token endpoint into a rate limit.

A failed refresh is told apart by cause, and the dashboard's `state` column shows which. A token endpoint that did not answer (a timeout, a dropped connection) or said it was overloaded or down (429, 5xx) shows as yellow `retrying`: the token is not dead, the account is only benched, and the relay retries it 30 seconds later, doubling up to 4 minutes, until it answers — no re-login needed. Only a refusal from the token endpoint (a revoked or expired refresh token) shows as red `error`, and that is the case that needs `teamai login`. Red `blocked` is not a token problem: Claude answered `403 oauth_not_allowed_for_organization`, which Anthropic does while the subscription is past due. The account is benched at once rather than retried every 30 minutes, the usage endpoint (which spends no quota) is re-read on the warm-up cycle, and the account comes back by itself as soon as it answers — after the bill is paid. When a usage read fails, the measured-at column turns red and names the reason (`3h ago (403)`): the figures are the last ones known, but nothing is refreshing them. Each failure and recovery is kept with the account's label in a notice log apart from the request lines, and `teamai status` prints the last ten under the account table.

Learned quota (usage, windows, reset times, subscription profile) is written to disk and restored on the next start, so the dashboard and ranking survive a restart without re-measuring; the probe shape `R` replays is persisted the same way. Per-response signals are not: a cooldown or an error is deliberately dropped on restart, so an account is never re-benched by a stale 429's retry-after — if it really is spent, the next request re-derives the right state.

If more requests arrive at once than the fleet's combined per-account concurrency can serve, the relay rejects the overflow with `429` (`x-teamai-429-reason: concurrency_saturated`) before reading the request body, rather than buffering unbounded bodies. The same header distinguishes a busy fleet from a spent one (`quota_exhausted`) on the "no account available" 429.

The `~D-N` subscription value is an estimate, not an authoritative expiry date: Anthropic's profile endpoint exposes subscription status and creation time, but no current billing-period end. TeamAI therefore estimates the next monthly billing anniversary and marks it with `~`. Profile state is refreshed at server startup, every six hours, and whenever you press `R`.

## Checking usage from other sessions and scripts

The dashboard is for you; `teamai usage` is the same data for everything else —
another Claude Code or Codex session, a shell script, a status line, an agent
deciding whether to start a long job.

```bash
teamai usage                    # table: every account, every window, time to reset
teamai usage --json             # the same as JSON
teamai usage --json --redact full   # accounts as "account #N"
```

```text
TeamAI usage (live from the server, 2026-11-17T02:17:41.007Z)

claude: 3/9 available, next reset 9h43m
  ○ account #1  7d 98% (2d15h)  7d_oi 100% (2d15h)
  ● account #5  7d 5% (6d17h)  7d_oi 8% (6d17h)
  ● account #6  7d 35% (3d11h)  7d_oi 69% (3d11h)  [2 in flight]

codex: 1/1 available, next reset 1d5h
  ● account #8  primary 37% (1d5h)  secondary 0%
```

When the relay is running, the report comes live from its pools, including
requests in flight and why an account is cooling down. When it is not (or is an
older version without the endpoint), the same report is built from
`state.json`, and `source` says which one you got. Nothing is measured to answer
it: it reads what the relay already knows and spends no quota, so it is safe to
call as often as you like.

The JSON, abridged:

```json
{
  "source": "live",
  "generatedAt": "2026-11-17T02:17:41.007Z",
  "providers": {
    "claude": {
      "summary": { "accounts": 9, "enabled": 9, "available": 3, "nextResetAt": "2026-11-17T12:00:00.475Z" },
      "accounts": [{
        "id": "…", "label": "de•••••••••w@gm•••.com", "enabled": true, "priority": null,
        "plan": "default_claude_max_20x", "usage": 0.05,
        "windows": { "7d": { "usage": 0.05, "resetsAt": "…", "resetsInMs": 579600000 },
                     "7d_oi": { "usage": 0.08, "resetsAt": "…", "resetsInMs": 579600000 } },
        "measuredAt": "…", "resetTickets": null, "cooldownUntil": null, "cooldownReason": null,
        "error": null, "errorKind": null, "measureError": null, "inflight": 0, "available": true
      }]
    },
    "codex": { "summary": { "…": "…" }, "accounts": [] }
  }
}
```

`usage` is a share from 0 to 1. Window names are the ones upstream reports:
Claude's `7d` (overall weekly), `7d_oi` (the top model's weekly) and `5h` while
it still exists; Codex's `primary` and `secondary`; Grok's `weekly`. `available` means enabled,
not erroring, not cooling down, and under `switchThreshold`. `inflight` is
`null` when the report came from `state.json`. `resetTickets` is `null` for Codex and for a Claude account never read with tickets; otherwise `{ general, fable, nextExpiry, readAt, stale }`, where `stale` means the counts are over a day old. `renewalGuess` is the date the dashboard's `~D-N` counts to, as `YYYY-MM-DD` in this PC's local calendar, and `null` for Codex and Grok, for an account whose subscription is not in good standing, and when the profile has no creation date. Account addresses are masked as
in captures (`--redact`); tokens and credentials are never part of the report.

### The HTTP endpoint

The same report is served on the control port, bound to `127.0.0.1` and gated by
the relay's client token like everything else there:

```bash
curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:3556/usage?redact=partial"
```

`3556` is the default `proxy.controlPort`; if you changed it, use your value (`jq .proxy.controlPort ~/.config/teamai/config.json`). Inside a session started with `taic`, `$ANTHROPIC_AUTH_TOKEN` already holds that
token. Elsewhere, `teamai usage --json` is simpler: it reads the token from your
config itself.

### Ways to use it

**Ask before a long job.** An agent, or a script, can check headroom before
starting something that will burn through a lot of quota:

```bash
available=$(teamai usage --json | jq '.providers.claude.summary.available')
[ "$available" -gt 0 ] || { echo "No Claude account free right now"; exit 1; }
```

**Wait for a reset instead of failing.** A batch job can sleep until the
soonest window rolls over:

```bash
until [ "$(teamai usage --json | jq '.providers.claude.summary.available')" -gt 0 ]; do
  sleep 600
done
```

**Show it in Claude Code's status line.** Point `statusLine` in
`~/.claude/settings.json` at a small script; it reads the endpoint directly so
it stays fast:

```bash
#!/bin/sh
# ~/.claude/teamai-statusline.sh
config="${TEAMAI_HOME:-${XDG_CONFIG_HOME:-$HOME/.config}/teamai}/config.json"
port=$(jq -r '.proxy.controlPort // 3556' "$config")
curl -s -m 1 -H "Authorization: Bearer $ANTHROPIC_AUTH_TOKEN" "http://127.0.0.1:$port/usage" |
  jq -r '.providers.claude.summary |
    "TeamAI \(.available)/\(.enabled) free" +
    (if .nextResetAt then " · reset in \(((.nextResetAt | sub("\\.[0-9]+Z$";"Z") | fromdate) - now) / 3600 | floor)h" else "" end)'
```

```json
{ "statusLine": { "type": "command", "command": "~/.claude/teamai-statusline.sh" } }
```

**Tell an agent about it.** Add a line to your project's `CLAUDE.md` or
`AGENTS.md` — "Before a long or parallel job, run `teamai usage --json` and
check `providers.claude.summary.available`" — and every session in that project
can see how much room the fleet has, without opening the dashboard.

**Alert when the fleet runs dry.** A cron job or a LaunchAgent can poll the
summary and send a notification when `available` drops to 0, or list the
accounts whose `errorKind` is `refused` so you know which ones need `teamai login`
again (`unreachable` means the relay is retrying on its own; `blocked` means the
organization refuses OAuth — check that account's billing). `measureError` names
why the last usage read failed (`403`, `timeout`) and is `null` once a reading lands.
`ownership` is `personal` or `company` (see `--private`), `loggedInAt` is the
last sign-in or import (`null` when not recorded), and `tokenExpiresAt` is the
access token's expiry. It is present only when the server answered, since only
the relay reads credentials.

## TeamAI Cloud (`teamai cloud`)

A TeamAI Cloud server collects the state of every enrolled TeamAI install for a
team's dashboard: which accounts each machine has, their usage windows, errors
and token expiry times, and typed events (a refused refresh and its recovery, a
403, a quota 429 by window, a subscription status change). It sends state up,
takes block and unblock commands down, and hands each PC the access tokens of
the company accounts the server renews for it (see "Company accounts" below).
**The report never carries a token, refresh token or API key**: the collector
reads the relay only through its control port (`GET /usage`, `GET /events`,
`GET /model-usage`, `POST /sync`, and `POST /managed` to hand a company access
token over), and the report format has no field a token could go in.

The report also carries requests and tokens per account and model, summed an
hour at a time (`modelUsage`): the relay counts each Claude `/v1/messages` and
Codex `responses` request that came back 2xx and went out whole, in the hour it
ended, with the input, output and cache token counts the provider's answer
gave (a Codex input count without its cached part). No prompt, answer, tool
name, path or address is kept. The rows wait in `model-usage.json` beside the
config until a signed answer confirms a finished hour (`POST /model-usage/ack`);
an hour already sent as finished is never counted into again, even after the
clock moves back, and a row older than 72 hours is dropped. The server keeps
company accounts' rows only, by its own idea of who owns the account. A refresh token leaves a
PC only when it is handed over to the server: a company account the server
offers (see "Handing an account over" below), or one an administrator hands
over with `teamai cloud upload`. Nothing else is read from `credentials.json`.

```bash
teamai setup --url https://teamai.example.com --server-key 0123456789abcdef0123 --announce ABCD-EFGH-JKMN-PQRS
teamai doctor           # install, relay, logins and TeamAI Cloud; one Korean line per problem with what to run
teamai doctor --fix     # then fix what needs no person (an old-build relay with no request in flight, a missing sign-in task or login item) and look again
teamai cloud link <enrollment string> --url https://teamai.example.com
teamai cloud push       # send one report now
teamai cloud status     # link or approval state, last report, device and server key fingerprints, commands received
teamai cloud run        # report every minute in the foreground (teamai supervise does this too)
teamai cloud unlink     # delete the enrollment and the device key on this machine
teamai cloud upload <account>   # administrator: hand an account signed in here over to the server (asks for the code)
```

- **Company accounts (server-managed).** Company accounts come in on their
  own: a team member adds only personal accounts (`a` in the dashboard, or
  `teamai login`). The server holds a company account's refresh token and is
  the only one that renews it, because two refreshers of one rotating refresh
  token sign each other out. While `teamai supervise` or `teamai cloud run`
  runs, the PC asks for its list (`POST logins/access`) every 5 minutes, sooner
  when a held token is within 10 minutes of expiry, and within the minute when
  a token was refused upstream (it names that login's version as `stale`), never
  twice in one minute. Only an answer the pinned server key signed for that very
  request counts. The list is the whole truth: an account it names is added, or
  a separate sign-in to the same account here is taken over (its refresh token
  is deleted; its label, priority and switches stay); a server-managed account
  it no longer names, or names in `drop`, is deleted with its token, and so is
  one a signed `login.drop` command names. The relay never renews such an
  account: it uses the access token until it expires or is refused, then rests
  the account until the server's next one arrives. With no answer, an unsigned
  one or a refusal, nothing held changes, and so with a list that has a single
  entry not well formed. A PC linked to TeamAI Cloud starts its relay with no
  account at all and listens for Claude and Codex from the start, so a member
  who signed in to nothing still gets them; a relay start also deletes the
  access token of an account forgotten while no relay ran. An account taken
  off while a request is under way finishes that request and takes no new one. `teamai accounts`, `teamai usage` and the dashboard mark
  these accounts `server-managed`, `teamai doctor` counts them and names one
  that has no usable token, and `teamai cloud status` shows the last ask.
- **Handing an account over by itself (the offer).** The signed access answer
  may carry `offer`: company accounts the server holds no working login for
  (`[{accountId, provider, providerAccountId}]`; a server without the field
  offers nothing). For each one this PC is signed in to itself (the same
  provider and provider account id, not marked personal here with `teamai
  ownership`, and not server-managed already), the PC hands it over in the
  same signed request as an upload, with `"auto": true` and the server's
  `accountId` instead of a code, plus the account's current `accessToken` so
  the server can check whose login it is before it renews anything (one with
  less than 2 minutes left waits for the relay's renewal and goes at a later
  ask), and the same rules for the outcome below. A
  refusal leaves the account renewing here; it is tried again at a later ask
  only while it is still offered. An offer with an entry that is not well
  formed is ignored whole (the list in the same answer still applies), and
  nothing that is not offered is ever sent. After a hand-over the list is
  asked for again at once, and it decides whether this PC keeps the account.
  While an account is being handed over (or held after an unknown outcome),
  `teamai ownership ... personal` and the dashboard's `m` refuse to mark it
  personal; while a hand-over is under way (seconds, at most 5 minutes)
  deleting the account is refused, and a sign-in or import for that provider
  waits for it to end before it writes anything, so a personal or new login
  is never read for an offer and never lost.
  `teamai cloud status` shows how many of the last offer went over and the
  last refusal (`handed over 1 of 2 offered at ..., last not handed: 409
  already_used`).
- **Taking an account off this PC (remove).** The signed access answer may
  carry `remove`: company accounts an administrator took off this PC
  (`[{accountId, provider, providerAccountId}]`; a server without the field
  removes nothing). Each local account with the same provider and provider
  account id goes, whether the server put it here or someone signed in to it on
  this PC: the relay deletes it the way `teamai accounts` does, under the same
  lock, and its tokens leave the disk. A login the answer also lists is not
  taken. An account marked personal here (`teamai ownership ... personal`) is
  never removed; one being handed over, or whose token the relay is renewing,
  waits for a later ask. The next report no longer lists a removed account, and
  the server marks the removal done from that. A `remove` with an entry that is
  not well formed is ignored whole (the list and `drop` in the same answer still
  apply). `teamai cloud status` shows `removed by TeamAI Cloud: 1 (last ...)`,
  and `, kept as personal: 1` while the last answer named one marked personal.
- **One server account held twice.** When the server merges two of its
  account rows into one, two provider account ids name one server account, and
  a PC that took a login under each holds it under two records with the same
  server id; the pool then lists the account twice. Before the access answer's
  list lands, the PC keeps one record for each server account the answer lands:
  the one whose cloud id is the `providerAccountId` the answer delivers for it,
  else the one keyed in the current form (no `org-…` account part), else the
  higher login version, else the newest. Only the running relay removes the
  others, the way `remove` takes one off: it first stops renewing the record and
  waits out a renewal under way, then, under the config lock, removes it only
  while the kept record is still there with the same server id and neither is
  being uploaded. With no relay answering, or an older one, nothing is removed
  and the copies wait. A server account the answer drops or removes goes that
  way instead. A record being uploaded or handed over is never removed, a
  sign-in made on this PC carries no server id and is not looked at, and one
  marked personal here stays. The answer's token lands on the record kept
  only, so a copy that stays keeps its own token and personal mark.
  `teamai cloud status` shows `duplicate company
  logins removed: 1 (last ...)`, and `, kept as personal: 1` while the last
  answer left one marked personal.
- **Accounts keyed in the old form.** A login stored before the key carried
  the organization (Claude) or the user (Codex) is keyed by the account id
  alone, and TeamAI Cloud derives ids from the current form only. Before each
  report the collector moves such a record to the current key once its
  identity is known: a Codex token names its user (read locally), and a
  Claude access token is asked for its profile (at most once per half hour per
  account, never renewed for it; a lapsed token is asked again after the relay
  renewed it). Only the key changes: the entry, its tokens, settings, order
  and personal mark stay, and the running relay takes the change at once. A
  login stored under both forms is merged (the copy with the later token
  stays, and a personal mark on either stays) only while no relay runs, since
  a renewal finishing on the copy that goes would lose its new token; with a
  relay running both copies stay and the status counts them. An old-form
  record is never handed over until its key has moved. `teamai
  accounts` marks one `(old key form: not handed to TeamAI Cloud until moved)`
  and a moved one `(key moved <date>)`; `teamai cloud status` shows
  `old-form keys  N moved to the current key, M waiting for identity`.
  A Codex record an older import keyed by an OpenAI organization id (`org-…`,
  a codex-multi-auth workspace id) in place of the ChatGPT account is old too,
  also as `org-…:user-…` and also when an earlier pass marked it moved: TeamAI
  Cloud derives the key from the token's ChatGPT account and user, so it could
  not match the record (its hand-over was refused as `account_mismatch`, and it
  showed as a second account). The collector reads that account and user from
  the stored access token (locally, never renewed) and moves the key and the
  login's account id together; a token that names no ChatGPT account, or
  another user than the key, waits. The running relay makes that move itself,
  in the same turn as its own saves, rewriting only the ids from the files as
  they are then, since it writes the login file from memory; with no relay
  answering, or an older one, the record waits. When
  the corrected key is already a server-managed account's, the old record is
  the same login kept twice: the running relay removes it the way `remove`
  removes one (under the config lock; it first stops renewing the record and
  waits out a renewal under way, and waits while it is handed over), after
  checking under that lock that the server's copy is still there; with no
  relay answering it waits. The status counts
  `, N removed as a copy of a server-managed account`.
  One marked personal here stays, and the status says
  `old-form keys  N kept because marked personal here: ...`. A Codex import
  takes the account from the token's claim; only a token that names none falls
  back to the file's workspace or account id.
- **Handing an account over (`teamai cloud upload <account>`).** An
  administrator gets a one-time code (`tlu_...`, 10 minutes, one use) from the
  dashboard for an account and this PC, then runs the command on the PC that
  is signed in to it. The code is asked at a prompt, never taken from the
  command line (shell history, process list). The relay first stops renewing
  the account and saves any renewal under way; then the code and that account's
  refresh token go in one signed request (no access token). The server renews
  the token once and checks the account, so the token left here is spent: on a
  signed `200` the refresh token is deleted here and the account turns
  server-managed, and the PC asks for its token at once. A refusal that comes
  before the server uses the token (a signed `403` or `409`, or `400`, `401`,
  `404`, `410`, `429`, `503`) leaves the account renewing here as before and
  prints the reason in Korean (wrong or used code, another PC's code, not this
  PC's owner, not a company account, the provider refused the login, another
  account, the server busy). Any other outcome (no answer, an unsigned `200`,
  a `502`) may mean the server already renewed the token, and renewing the spent
  one here too could sign the server's out, so the account is held: this PC
  stops renewing it until the server's list names it (it then turns
  server-managed), a new upload succeeds, or it is signed in to again.
  `teamai doctor` names a held account. An agent cannot make a code; run it
  only when the user asks.

- **Team PCs announce themselves (`teamai setup`).** A team member does not
  enroll with a code. An administrator shares one install line from the
  dashboard, the same for everyone: the server's origin, the fingerprint of its
  command key, and the team's announce value (it opens new waiting rows for 7
  days at a time). `setup` checks the shape of the three values and the
  install, makes a device key for that server, and announces the PC: its public
  key, the collector version, the install line's fingerprint and value, and the
  identification values below. Run again, it keeps the same key, so the waiting
  list does not grow; a new key is made only after `teamai cloud unlink`, and a
  PC announcing to one server must unlink before it uses another. It prints the
  device key fingerprint to give the administrator, who compares it with the
  waiting row before approving, then asks every minute for 10 minutes. An
  approval counts only when the server key in it has the install line's
  fingerprint, that key signed the answer, and the signature names this very
  request; then the device id and server key are stored, the announce value is
  deleted, and reporting starts with the same key (the first report goes at
  once). Nothing is reported before that: no accounts, no usage, no events.
  Not approved within the 10 minutes, the PC goes on asking while `teamai
  supervise` or `teamai cloud run` runs: every 10 minutes, every hour after 7
  days, once a day after a refusal (403) or an unlink (410). When `teamai
  supervise` or `teamai doctor` takes the approval first, `setup` reads the
  saved link and finishes as approved. On a PC that is already linked, `setup`
  says so, announces the identification values again and sends a report at
  once. When the server released this PC (an administrator unlinked it on the
  dashboard), the same install line is enough: when that announce answers
  unlinked (410), a report sent at once answers 410 too, and the line's `--url`
  and `--server-key` are the ones stored, `setup` moves the old enrollment aside
  and announces with a new key in the same run, waiting for approval as on a new
  PC. It prints `서버에서 이 PC 의 장비 등록이 해제돼 있어, 예전 등록을 지우지
  않고 teamai-cloud.released-<time>.json 로 옮겨 둔 뒤 같은 설치 한 줄로 다시
  알립니다.`. The 410s are unsigned, so nothing is deleted: that file is the old
  `teamai-cloud.json` whole (device key, queued events and results). The new key
  replaces it only on an approval the pinned server key signed in that run;
  waiting past the 10 minutes, a refusal or Ctrl-C puts the old enrollment back
  (`이번 실행에서 승인을 받지 못해 예전 등록을 제자리로 되돌렸습니다…`), so 410s
  from something in between cannot leave the PC unlinked once they stop. The
  move is written down first (`teamai-cloud.healing.json`): a `setup` killed
  while it waits, or a PC restarted then, is put back the same way when `setup`
  or the report loop (`teamai supervise`, `teamai cloud run`) runs next, from
  whichever step it stopped at. `teamai cloud unlink` ends that record and deletes
  the waiting key: the old enrollment then stays aside and does not come back. The
  new key then waits in `teamai-cloud.waiting.json`, and the next run of the
  line, once the administrator approved it, links with that key instead of
  making a third. It does that once per run, and only while the file still
  holds the enrollment it asked about. A server it cannot reach, a report the
  server still takes, another server or another server key moves nothing. A report that fails there does not fail `setup`; it prints `teamai
  cloud push` to send it again. Last, `setup` says whether anything goes on
  reporting: reports go every minute only while `teamai supervise` or `teamai
  cloud run` runs (`cloud run` names itself in `$TEAMAI_HOME/cloud-run/<pid>.json`
  while it does); the relay `teamai start` runs sends none. On Linux, when
  neither runs, it prints the command to run and starts nothing itself. On
  Windows and macOS, once the PC is linked (also when it already was), `setup`
  first runs `teamai autostart on`: it registers the sign-in task, or writes and
  loads the login item, and starts supervise (which leaves a running relay
  alone), and says so in one line ([Starting at sign-in on Windows](#starting-at-sign-in-on-windows-teamai-autostart),
  [Starting at sign-in on macOS](#starting-at-sign-in-on-macos-teamai-autostart));
  `--no-autostart` skips that.
- **Identification values.** The host name (sent only if it fits the server's
  name rules, else empty), the OS family and version, and up to four burned-in
  MAC addresses, wired and wireless in turn: from `networksetup
  -listallhardwareports` on macOS (each port's own address, even while Wi-Fi
  uses a private one), from device-backed interfaces in `/sys/class/net` on
  Linux (`ip -j link`'s permanent address, or the running address only when the
  kernel marks it the card's own, `addr_assign_type` 0), and from `Get-NetAdapter
  -Physical`'s PermanentAddress on Windows. The address an adapter runs on never
  stands in for its permanent one: an adapter whose own address cannot be read is
  left out. Private and random Wi-Fi addresses, virtual adapters, bridges and VPN
  interfaces are left out too. A value that cannot
  be read is sent empty and shows as not measured. They are display values for
  the administrator, not proof of anything. After approval they go again when
  they change (looked at once a day) and whenever `setup` or `doctor` runs. The
  PC keeps only a hash of what it last sent, never the values.
- **Unsigned answers.** Only the approval is signed. Waiting (202), rejected
  (403), unlinked (410) and the limits (429, 503) store and delete nothing; they
  only move the next ask. A 403 or 410 never deletes the key: only a signed
  cleanup command or `teamai cloud unlink` does (`setup` above only moves it
  aside). `Retry-After` is followed up to
  an hour; missing, unreadable or longer means the usual interval, and every
  wait gets 0-30% more at random so held-back PCs do not return together. A 400
  that names any of the three identification values (PC name, OS, MAC
  addresses; the server names the OS in two fields, and either one empties the
  whole OS) makes the PC send once more with those values empty, and it sends its
  own values again next time; a 400 naming any other field is not followed.
- **`teamai doctor`.** One line per check, `[정상]` (fine), `[안내]` (a note),
  `[대기]` (waiting) or `[문제]` (a problem, with the command that fixes it):
  the install (Node 20+, `config.json`, `teamai` on PATH), updates (whether
  `choa712/team-ai` `main` has a newer commit, or the build is not of the
  checked-out one), the relay (running and answering), the logins (accounts
  that need a re-login, masked as captures mask them), and TeamAI Cloud. A
  linked PC with nothing reporting (no `teamai supervise` or `teamai cloud
  run`) is a problem, with the command that reports; on Windows, so is a
  linked PC without the sign-in task or with it switched off in Task Scheduler
  (`teamai autostart on`), which doctor only asks about (`schtasks /Query`); on
  macOS, so is a linked Mac without a loadable `~/Library/LaunchAgents/com.teamai.proxy.plist`
  (none, unreadable, or cut short), or with it switched off by `launchctl disable`. A waiting PC asks the server at once and gets one of
  the plan's results: waiting, rejected, full, source limit, busy, refused,
  unlinked. For a refusal (401) it first compares the server's `Date` header with
  this computer's clock. A linked PC announces its identification values, and
  its last report attempt and the last report the server took are checked apart:
  a report refused every minute (`state-refused`, `stale-seq`, `refused` and so
  on) is a problem with its cause, and none taken for 10 minutes is a problem
  even while the attempts are fresh. It prints no token, key, full account address or MAC
  address: the identification values are counted, and the device key
  fingerprint is shown. It exits with 1 when any line is a problem.
  `teamai doctor` changes nothing. `teamai doctor --fix` then does what needs no
  person and looks again: a relay or supervise on another build goes through the
  same restart as `teamai update` (only once the relay says it relays no request
  and renews no token, and only what the login item or sign-in task brings back;
  a relay nothing supervises is left running and named, since sessions open on
  it would find no relay), and on a linked Windows PC a missing sign-in task, or
  on a linked Mac a missing login item, is registered and started (`teamai
  autostart on`; a loaded login item is never replaced); a task you switched off
  in Task Scheduler stays off. Each line says `[고침]` (done), `[그대로]` (left, and why) or `[할 일]`
  (for you): a PC the server released gets `[할 일]` with the install line to run
  again, since the announce value is deleted once approved and doctor cannot
  announce without it. It exits with 1 when a problem is left.
- **Enrolling with a code.** An administrator issues a one-time enrollment string on the
  dashboard (valid 15 minutes). `link` makes an Ed25519 device key, proves it
  holds both the code and the key, and pins the server's command key only if
  its fingerprint matches the one in the string. `status` prints the device key
  fingerprint the dashboard shows next to the new device. `--url` must be
  `https://`; plain `http://` is accepted only for `127.0.0.1`, `::1` or
  `localhost`, so a server on the same computer can be tried first. Use the
  server's public address (its dashboard origin): every signature names it.
  This path is for servers and machines that do not run `teamai setup`. A code
  used on a PC that is waiting for approval enrolls the waiting key.
- **What a report holds.** Per Claude and Codex account: an id derived from the
  provider and TeamAI's account key (the same account on two machines gets the
  same id; two members of one Codex workspace get different ones), the account
  address (unmasked for a company account, since the dashboard is for
  administrators only; an account declared personal stays masked as captures
  mask it, and so do the addresses in its error and reasons; a label that is
  key-shaped, has control characters, or is over 254 characters, 128 when
  masked, is left out), on/off, priority (`0` when pinned), fable-only,
  ownership, plan, usage windows (Codex's named by
  span, `5h`, `7d`), when usage was last measured and why a read failed, reset
  tickets, error kind, cooldown and its reason, and availability, as `teamai
  usage --json` shows them; for a Claude account whose subscription is in good
  standing, `renewalGuess`, the next renewal as a `YYYY-MM-DD` date (left out
  when there is no guess or the value is not a real date in 2000-2099); token expiry and last sign-in times; the typed
  events not yet acknowledged; and command results. Grok accounts are not
  reported.
- **Older relays.** With no relay running, or a relay older than `GET /usage`,
  the report is built from `config.json` and `state.json` like `teamai usage`,
  and token expiry and events are left out. A block on a relay older than
  `POST /sync` is applied through its re-measure (`/probe`, the dashboard's `R`).
- **Commands.** Only `account.disable` and `account.enable` (they flip `enabled`
  exactly as `teamai disable/enable` do, then make the running relay take it),
  `login.drop` (it deletes a server-managed account and its token at once and
  leaves any other account as it is), `logins.sync` (the dashboard's "기기 반영":
  the list and offer are asked for right after the commands, whatever the five
  minutes say; it is answered `done` when a signed list came back and every
  entry of it was applied, `failed` otherwise)
  and the server's cleanup after an administrator unlinks the device. Each must
  carry a valid server signature for this device, be unexpired and newer than
  the last one run for that account; anything else is refused and reported with
  a fixed reason. Nothing else is ever run. The change is written only while
  the command is unexpired. If the relay does not take it, it is asked again at
  every report, and the result is `failed` only once the command has expired. A
  newer command for the same account ends one still under way (`stale`).
  `status` lists the commands under way.
- **Files.** `$TEAMAI_HOME/teamai-cloud.json` (mode `0600`) holds the device key, the
  pinned server key, report and event numbers and the outbox; while a PC waits
  for approval, also the install line's announce value and fingerprint and when
  it asks next. Events and results
  are deleted only when a signed answer acknowledges them, so nothing is lost
  while the server is down. `unlink` deletes the file; the dashboard keeps the
  device until it is unlinked there. It leaves the Windows sign-in task and the
  macOS login item: the supervise they start also runs the relay (`teamai
  autostart off` removes them).

Not yet: policy sync beyond carrying out a block, unblock or `login.drop`, skipping disabled accounts
in the refresh sweep, and keeping the device key in the macOS Keychain or
Windows DPAPI (it is a `0600` file, like `credentials.json`).

## Configuration

Configuration and credentials live in `$TEAMAI_HOME`, falling back to
`$XDG_CONFIG_HOME/teamai` and then `~/.config/teamai`. The proxies bind to
`127.0.0.1` and require a generated local client token.

`config.json` is created on first run with these defaults:

| Key | Default | Meaning |
| --- | --- | --- |
| `proxy.host` | `127.0.0.1` | Bind address. Loopback only by design. |
| `proxy.claudePort` | `3456` | Claude relay port. |
| `proxy.codexPort` | `3457` | Codex relay port. |
| `proxy.grokPort` | `3458` | Grok relay port. Optional; an older config without it uses the default. |
| `proxy.controlPort` | `3556` | Control channel the TUI, `teamai usage` and the TeamAI Cloud collector talk to (`/probe`, `GET /usage`, `GET /events`, `GET /model-usage`, `POST /sync`). |
| `proxy.clientToken` | generated | Local token every relayed client must send. |
| `switchThreshold` | `0.98` | Usage ratio above which an account stops being selected. |
| `warmupIntervalMs` | `300000` | Background re-measure interval. `0` disables it. |
| `maxConcurrentPerAccount` | `16` | In-flight requests allowed per account. `0` means unlimited. |
| `fableReserveThreshold` | `0.8` | Fable-window usage at or above which an account is preferred for non-Fable requests. `1` turns model-aware routing off. |
| `display.hidden` | — | Optional. Dashboard parts switched off from the `v` menu, e.g. `["section:codex", "activity"]`. Display only. |
| `proxy.legacyPorts` | — | Optional. Extra ports to keep answering on, per provider — e.g. `{ "claude": [3400] }`. |

Change a port if something else already owns it — that is the usual cause of a
failed start, and the reason appears in `server-start.log`.

A client is handed its base URL at startup and cannot be redirected afterwards,
so moving a port in `config.json` would otherwise strand every session already
open with connection refused. The relay therefore also answers on the built-in
default port and any `proxy.legacyPorts` you list, keeping open sessions alive
across a port change. A legacy port that something else already owns is skipped
without affecting the main port, and a socket error after startup is logged
rather than allowed to take the relay down.

## Scope and compliance

Version 0.1 targets subscription OAuth accounts, wrapper-launched CLI sessions, and an explicitly bound Codex App. It does not expose a public OpenAI-compatible API, convert Claude requests to Codex requests, launch or install Codex App itself, or pool credentials between different people. You are responsible for complying with provider terms and policies. Production/commercial API workloads should use the providers' official API billing mechanisms.

**Gemini / Antigravity is not supported, on purpose.** Every provider's terms treat rotating several subscription accounts to get around usage limits as outside ordinary use, but Google is the one that enforces it: its Antigravity FAQ names "automating account rotation" as unsupported on consumer plans, its terms make reaching Antigravity through third-party software grounds for suspension, and open-source tools that pool Antigravity or Gemini CLI logins have reported accounts disabled in waves through 2026, with a repeat violation meaning a permanent ban. The Antigravity CLI also has no documented endpoint override and keeps its consumer sign-in in the OS keychain, so it could only be pooled by TeamAI holding Google tokens itself. Google's advice for third-party tools is an AI Studio or Vertex API key, which is pay-as-you-go rather than a subscription pool, so it is outside what TeamAI does.

## Development

```bash
npm run typecheck
npm test
npm run lint
```

See [NOTICE](NOTICE) for derived work and [SECURITY.md](SECURITY.md) for the local security model.

TeamAI persists relay routing in the isolated `codex-home/config.toml` and passes `TEAMAI_PROXY_TOKEN` to the client so nested `codex exec` processes that retain this environment can use the relay. The original `~/.codex` is unchanged. A launcher that replaces the home or higher-priority provider settings can still select another route; the outer CLI's `-c` arguments are not automatically inherited by child processes. Automation that requires the relay should pass the provider overrides explicitly and verify `provider: teamai` in its execution log. Missing relay credentials must be treated as an error rather than silently falling back to direct authentication.

<!-- transient-recovery-2026-09-22 -->
Transient upstream errors retain their original HTTP status, body and Retry-After. After account failover, the relay allows up to two retry rounds (at most 10 seconds of backoff per round and 20 seconds total); longer waits are returned to the client. Successful streams are never replayed. Codex HTTP retries remain disabled to avoid multiplying relay retries. Restart the relay after rebuilding to activate changes.

A connection that never reaches upstream (`fetch failed` with `ECONNREFUSED`, `ENOTFOUND`, a connect timeout) is transient in the same sense. The account is benched for two seconds and the request fails over; once every account has failed, the same retry rounds run, timed so the first round starts after the bench. A connection that was made and died later (a reset, no response headers within 300 s) is failed over to the next account as before but never retried by the relay, because the request may have reached upstream and a retry could run it twice; once every account has been tried the 502 is final and the client decides. A request that arrives while every account is benched waits for the bench (`upstream unreachable; waiting` in the activity log) rather than being told the quota is spent, and when the bench is longer than the relay will wait the client hears `503` with `x-teamai-503-reason: upstream_unreachable` and a `Retry-After`. If the upstream stays unreachable the answer is `502 Upstream connection failed: <cause>`. This replaced a 2026-09-27 failure where every account's fetch died within milliseconds, the relay answered `502 fetch failed`, and the client's own retry 200 ms later met the benched accounts as `429 quota_exhausted` — final for Codex, which does not retry under the relay.
