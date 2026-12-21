# AGENTS.md — instructions for AI coding agents

This file is the machine-facing companion to [README.md](README.md). It states
installation and operation as deterministic commands with verification steps and
failure branches. Follow it literally; prefer it over prose in the README when
the two seem to differ, and report the discrepancy.

## What TeamAI is

A local relay that fronts **Claude Code**, the official **Codex CLI** and the
official **Grok CLI** with a pool of the user's own subscription accounts,
retrying on another account when one is out of quota. It is not an API gateway and holds no keys of its own.

## Install

Run from the repository root. The scripts are idempotent — safe to re-run.

```bash
./scripts/install.sh --with-shell     # non-interactive; adds cl/co/tai to ~/.zshrc
./scripts/install.sh --no-shell       # leaves the user's rc file untouched
./scripts/install.sh --dry-run        # prints the plan, changes nothing
./scripts/install.sh --no-shell --remove-teamclaude   # also stop and uninstall TeamClaude
```

On Windows (works under any PowerShell execution policy):

```powershell
scripts\install.cmd                   # build, npm link, verify in a new session
scripts\install.cmd -UserBin          # link into %LOCALAPPDATA%\TeamAI\bin instead
scripts\install.cmd -DryRun
scripts\install.cmd -Uninstall
scripts\install.cmd -RemoveTeamClaude
```

On Windows, run `teamai autostart off` before `scripts\install.cmd -Uninstall`:
the uninstall removes the commands, not the Task Scheduler task `TeamAI
Supervise-<SID>` that `teamai setup` (or `teamai autostart on`) registered.

`--with-shell` writes to `~/.zshrc`. It backs the file up first and rewrites a
marked block in place, but it is still a change to the user's shell config: do
not pass it unless the user asked for the shell helpers. Default to `--no-shell`
when unsure.

Equivalent manual sequence, if the script cannot be used:

```bash
npm ci || npm install
npm run build        # mandatory — dist/ is gitignored, nothing runs without it
npm link
```

### Verify the install

```bash
command -v teamai && teamai help >/dev/null && echo INSTALL_OK
```

### Failure branches

| Symptom | Cause | Action |
| --- | --- | --- |
| `Node 20+ required` | Node too old | Install Node 20+. Do not patch `engines`. |
| `npm link` fails with `EACCES` | Global prefix not user-owned | The installers fall back on their own (`~/.local/bin`, `%LOCALAPPDATA%\TeamAI\bin`). After `--no-shell`, tell the user to add `~/.local/bin` to PATH. Do not use `sudo` unless the user approves it. |
| PowerShell: `tax` cannot be loaded, running scripts is disabled | npm's `.ps1` shim under the Restricted policy | Re-run `scripts\install.cmd` (it removes the TeamAI `.ps1` shims when the policy blocks them), or `scripts\install.cmd -Ps1Shims remove`. Do not change the execution policy for the user. |
| `warning: port 3456 is already used` | Another relay (often TeamClaude) holds the Claude port | Ask the user to close Claude Code and run `scripts/install.sh --remove-teamclaude` (Windows: `scripts\install.cmd -RemoveTeamClaude`), or change `proxy.claudePort`. |
| `Not changed: sessions that may go through TeamClaude are running` | `--remove-teamclaude` will not stop a running TeamClaude while Claude Code or Codex runs; an agent inside Claude Code always hits this | Hand it to the user. Pass `--force` to `scripts/remove-teamclaude.mjs` only when the user confirms no running session goes through TeamClaude. |
| `Not finished:` after `--remove-teamclaude` (exit 3) | Something it would not touch is left, such as a TeamClaude block in `~/.codex/config.toml` | Show the list to the user. For the Codex block the user runs `teamclaude codex off`; then re-run. Do not edit `~/.codex` yourself. |
| `Session can't start — No LLM gateway: session stopped` when a session is opened from the list | Claude Code's background service was started by a plain `claude`, so it has no relay address | Run `claude daemon stop --any --keep-workers` (background sessions keep running; the installers do this too), then open the list through TeamAI: `taic agents`, or the left arrow inside a `taic` session. |
| `teamai: command not found` after linking | npm bin dir not on PATH | Print `npm bin -g`, tell the user to add it to PATH. |
| Build fails | Toolchain mismatch | Run `npm run typecheck` and report the output. Do not edit `tsconfig.json` to force it through. |

## Update

```bash
teamai update --check     # read-only: does choa712/team-ai main have a newer commit, or is the build stale?
teamai update             # fetch that main, fast-forward this checkout, run the install script (--no-shell)
teamai --version          # the running build: <package version>+<commit>[.dirty]
```

`teamai update` acts on the checkout the running `teamai` was built in
(`<checkout>/dist/src`). It fetches only from a remote whose URL is
`choa712/team-ai`, moves fast-forward only (never reset, rebase or force),
then runs `./scripts/install.sh --no-shell` (Windows: what
`scripts\install.cmd` runs). Then it restarts a relay and a `teamai
supervise` that still run the old build, only when the relay itself says it
relays no request (`POST /stop-if-idle` on the control port, which stops it in
the same step) and, for a supervise, only one that macOS' login item or
Windows' sign-in task starts again; one started by hand is left and named.
It signals no process: an old supervise ends because its idle relay exits
with code 75 (`?supervisor=exit`). With requests in flight, a relay that does
not answer, or a relay or supervise older than this handshake, it restarts
nothing and prints what to run: do that with the user, do not signal the
processes yourself. `teamai doctor` reports a relay or supervise on another build than
the installed one as `[문제] 중계: …`. On a branch it fast-forwards that branch, so do not run it in a checkout
the user develops in. An install older than this command is updated once by
hand: `git pull --ff-only`, then the install script.

| Symptom | Cause | Action |
| --- | --- | --- |
| `이 체크아웃에 choa712/team-ai 원격이 없습니다` | Only `upstream` (soulduse) or no remote | Run the printed `git remote add` line only with the user's agreement, then re-run. |
| `커밋하지 않은 변경이 있어 갱신하지 않았습니다` | Local edits to tracked files | Show the list to the user. Do not stash, reset or check them out yourself. |
| `갈라져 있어 앞으로만 옮길 수 없습니다` | Local commits that are not in `main` | Hand it to the user. Do not reset or rebase. |
| `설치 스크립트가 "<step>" 단계에서 실패했습니다` | The install script failed after the checkout moved; the build may be half done | Read the output, fix it per the Install failure branches, re-run `./scripts/install.sh --no-shell` (Windows: `scripts\install.cmd`). |
| `... 명령을 찾지 못했습니다 (PATH 에 없습니다)` | git, node or npm not on PATH, often a terminal opened before they were installed | Tell the user to open a new terminal. Do not edit PATH. |

## Add accounts

Login is interactive and opens a browser. **An agent cannot complete it.** Hand
this to the user rather than attempting it:

```bash
teamai login      # prompts: [1] Claude  [2] Codex  [3] Grok
```

Import is non-interactive, but only works when an exportable credential file
exists (recent Claude Code versions use the macOS Keychain instead):

```bash
teamai import claude --from ~/.config/teamclaude.json
teamai import codex
teamai import codex --from ~/.codex/multi-auth/openai-codex-accounts.json --dry-run

teamai import grok     # shares ~/.grok's refresh token; prefer login for a pooled account
```

`import` never modifies the source files.

## Operate

```bash
teamai status                             # server state + accounts; use this to check health
teamai usage --json                       # quota per account/window as JSON; live, spends no quota
teamai accounts [claude|codex]            # accounts only
teamai start                              # start relay + open dashboard (needs a TTY); with no logged-in account, dashboard only
teamai stop
teamai restart
teamai server                             # run relay in the foreground (for a supervisor)
teamai supervise                          # run relay with authenticated health recovery
teamai supervise --keep-relay             # same, but wait out another supervisor and never stop a relay it did not start
teamai tui                                # dashboard only (needs a TTY)
teamai codex-app bind|unbind|status       # manage Codex App routing
teamai enable  <claude|codex> <account>
teamai disable <claude|codex> <account>
teamai priority <claude|codex> <account> <rank|auto>
teamai fable-only claude <account> on|off   # Fable first; no other model while its Fable window has budget
teamai capture [--redact partial|full|none] [--out DIR]   # dashboard → .txt + .png; no TTY needed
teamai ownership <claude|codex> <account> personal|company   # what TeamAI Cloud is told; not a routing input
teamai setup --url <https origin> --server-key <20 hex> --announce <XXXX-XXXX-XXXX-XXXX> [--no-autostart]   # announce this PC, wait up to 10 min for approval
teamai autostart on [--no-start]|off|status   # Windows: Task Scheduler task "TeamAI Supervise-<SID>"; macOS: LaunchAgent com.teamai.proxy; both run supervise --keep-relay at sign-in; Linux: status only
teamai doctor                             # install, updates, relay, logins, TeamAI Cloud; Korean, one line per problem; exit 1 on a problem
teamai doctor --fix                       # then fix what needs no person (old-build relay with no request in flight, missing sign-in task or login item) and look again
teamai update [--check]                   # see "Update"
teamai --version                          # <package version>+<commit>[.dirty]
teamai cloud link <enrollment string> --url <https origin>   # enroll with TeamAI Cloud (http only for loopback)
teamai cloud push|status|unlink|run       # one report / state / delete key here / report every minute
teamai cloud upload <account>             # administrator: hand an account signed in here to TeamAI Cloud (one-time code read at a prompt)
```

`teamai setup` needs the install line an administrator shares from the TeamAI
Cloud dashboard, and only an administrator can approve the PC; an agent can run
it with the user's line but cannot complete the approval. It blocks for up to
10 minutes in the foreground. To check state without waiting, use `teamai
doctor` (it asks the server once) or `teamai cloud status`. Once the PC is
linked (also when it already was), `setup` sends one report and says whether
anything goes on reporting. Only `teamai supervise` and `teamai cloud run`
report; the relay `teamai start` runs does not. Do not start either for the
user: `supervise` takes over a relay that already runs, which cuts its sessions
(`supervise --keep-relay` does not). A PC an administrator released on the
dashboard needs only the same install line again: when the announce and a
report sent at once both answer 410 and `--url` and `--server-key` match what is
stored, `setup` moves the old enrollment aside whole (to
`teamai-cloud.released-<time>.json` beside it; nothing is deleted on unsigned
410s), prints `서버에서 이 PC 의 장비 등록이 해제돼 있어 …`, and announces with a
new key in the same run. The new key replaces it only on a signed approval in
that run; otherwise the old enrollment is put back and the new key waits in
`teamai-cloud.waiting.json` for the next run of the line. A `setup` killed while
it waits leaves `teamai-cloud.healing.json`; the next `setup` or report loop puts
the old enrollment back from it, from whichever step it stopped at. `teamai cloud
unlink` ends that record and deletes the waiting key; the old enrollment stays aside. Do not move these
files by hand. An unreachable server, a
report that goes through, or another server key moves nothing; do not run
`teamai cloud unlink` first.

`teamai doctor` only reads. `teamai doctor --fix` then fixes what needs no
person and runs the checks again: a relay or supervise on another build goes
through the same restart as `teamai update` (in-flight 0 only; a relay nothing
supervises is left running and named); on a linked Windows PC a missing sign-in
task is registered and started, while one the user switched off stays off. A released PC gets `[할 일]` with the install line, since doctor has
no announce value once approved. Lines read `[고침]`, `[그대로]` (left, with why)
or `[할 일]`. It is safe to run for the user when they ask why reports stopped.

On Windows, once the PC is linked (also when it already was), `setup` runs
`teamai autostart on` itself: it registers the per-user Task Scheduler task
`TeamAI Supervise-<SID>`, one per Windows user (at the user's sign-in, limited
rights, no stored password, no time limit, `conhost.exe --headless <node.exe>
<checkout>\dist\src\cli.js supervise --keep-relay`, plus `--teamai-home
<dir>` when `TEAMAI_HOME` or `XDG_CONFIG_HOME` is set in that window) and starts it now, also when a supervisor already
runs. That cuts no session: `--keep-relay` stands by while another supervisor
runs and takes over when it ends, and never stops a relay it did not start;
while such a relay runs it only reports, and it supervises its own once that
relay stops. It
prints one line and a failure does not fail `setup`. Pass `--no-autostart` when the user does not want it. Do not
run `teamai autostart on` or `off` unprompted otherwise: it adds or removes
something that starts at every sign-in. `teamai autostart status` is read-only.
`teamai doctor` reports a linked Windows PC without the task, or with it
switched off in Task Scheduler, as a problem (`teamai autostart on`); it only
asks (`schtasks /Query`). A `setup` stopped with Ctrl-C calls no schtasks
`/Create` or `/Run` after the stop; one stopped while `/Create` itself runs
keeps that task (`teamai autostart off` removes it) and starts nothing. `teamai cloud
unlink` leaves the task, since supervise also runs the relay; `teamai update`
needs no new task, since it moves the checkout in place.

On macOS, `setup` does the same through the LaunchAgent `com.teamai.proxy`
(the label the README, the shell's `taistart`/`taistop` and `restart.ts` use):
`teamai autostart on` writes `~/Library/LaunchAgents/com.teamai.proxy.plist`
(`<node> <checkout>/dist/src/cli.js supervise --keep-relay`, plus `--teamai-home
<dir>` as on Windows; RunAtLoad, KeepAlive; output to `supervisor.log` and
`supervisor.err.log` in the data folder) and loads it with `launchctl bootstrap
gui/<uid>`, which starts it. `<node>` is a `node` on the window's PATH that
resolves to the running binary (Homebrew's `/opt/homebrew/bin/node`), else the
binary itself, so `brew upgrade` does not leave the item pointing nowhere. A
login item that is already loaded is never replaced or unloaded, whatever it
runs: that would stop its supervise and the relay sessions go through. Do not
run `launchctl bootout` for the user; hand it to them. A loaded item whose plist
is gone gets the plist back for the next sign-in, and nothing is loaded again.
When `launchctl print` (exit other than 0 or 113) or `print-disabled` cannot be
asked, an existing plist is left as it is. An
item switched off with `launchctl disable` (`launchctl print-disabled`) stays
off: `on` writes nothing and names `launchctl enable`, doctor reports it, and
`--fix` leaves it; do not run `launchctl enable` for the user. An
unloaded plist that differs is moved to `com.teamai.proxy.plist.replaced-<time>`
in the data folder before it is replaced; the new one goes to
`.com.teamai.proxy.plist.<pid>.tmp` beside it and is renamed over it. A plist
that is a symlink or cannot be read is not replaced, and root (`sudo`) and a
relative `TEAMAI_HOME` or `XDG_CONFIG_HOME` are refused. `off` deletes the plist only (a symlink goes as a link, also a dangling
one) and leaves what runs until sign-out.
`teamai doctor` reports a linked Mac without a loadable plist (none, unreadable,
cut short, or not naming the label) as a problem (`teamai
autostart on`), and `--fix` writes and loads it. A `setup` stopped with Ctrl-C
is looked at right before the rename, with nothing awaited in between: no plist
lands after the stop, the temporary file is removed, and nothing is loaded; a
stop during the rename itself is not undone, and that plist is not loaded.

| Symptom | Cause | Action |
| --- | --- | --- |
| `지금 띄우라고 했지만 15초 안에 teamai supervise 가 뜬 것을 확인하지 못했습니다` | The task started but supervise did not name itself in time, or exited (another supervisor, a broken path) | Run `teamai autostart status` and `teamai doctor`; if the paths moved, `teamai autostart on` again. |
| `작업 스케줄러에 "TeamAI Supervise" 를 등록하지 못했습니다` | Policy forbids the user's own tasks, Task Scheduler is off, or a task an elevated window made (switched off, or running anything else) cannot be replaced | Hand the line to the user; an administrator may need to allow it, or delete the old task from an elevated window (`teamai autostart off`). Do not register it as another user or elevated. |
| `작업 스케줄러에 "TeamAI Supervise" 가 이미 있습니다 (다른 권한으로 만든 작업이라 다시 쓰지 못해 그대로 씁니다)` | An elevated window registered the task before; a normal window cannot replace it | Nothing: the task is switched on and runs exactly what `on` would write, so it is used and started as it is. Run `setup` and `autostart` from a normal window. |
| `작업 스케줄러에 "TeamAI Supervise" 가 있는지 묻지 못했습니다` | schtasks could not list tasks (service stopped, policy) | Hand the line to the user; `off` deleted nothing. |
| `경로에 % 나 " 가 있어 로그인 작업에 넣지 않았습니다` | The checkout or node.exe path holds `%` (the scheduler expands it) or `"` | Install into a folder without those characters, then `teamai autostart on`. |

`teamai cloud link` needs a one-time enrollment string an administrator issues
on the TeamAI Cloud dashboard; an agent cannot make one. `teamai cloud unlink`
deletes the device key and cannot be undone (re-enrolling needs a new code):
run it only when the user asks. `teamai supervise` also reports when the device
is linked. The report carries `modelUsage` (plan 0.9.42): requests and tokens
per account and model, an hour at a time, that the relay counts and keeps in
`model-usage.json` until a signed answer's `modelUsageAck` confirms a finished
hour. A row holds counts only: never a prompt, answer, tool name, path or
address; keep it that way. Only finished hours are deleted on an ack, an hour
sent as finished is never counted into again, and a row past 72 hours goes.
The collector reads `credentials.json` for one thing only: the
refresh token and current access token of a company account the server's
signed access answer offers (`offer`) and this PC is signed in to itself,
which it hands over with `"auto": true` (choa 2026-12-03). The access token
goes along so the server can check whose login it is before it renews
anything; one with less than 2 minutes left is not sent, and the account goes
on a later ask once the relay has renewed it. It never reads or sends a personal account
(`teamai ownership ... personal`) or one not offered; keep it that way.
It also reads the stored access token of an account still keyed in the old
form (the account id alone), only to ask the Claude profile which organization
it belongs to, so the record moves to the current key (`src/rekey.ts`); it never
renews that token or sends it anywhere else, and an old-form record is never
handed over.
A Codex record whose key names an OpenAI organization id (`org-…`, bare or
`org-…:user-…`, whatever `keyChecked` says) in place of the ChatGPT account is
old too: an older import took a codex-multi-auth workspace id. Its stored
access token is decoded locally, with no request and no renewal, for the
`chatgpt_account_id` (else `account_id`) and user of its auth claim, as TeamAI
Cloud derives them; the key and the credential's `accountId` move together and
nothing else on the entry changes. A token that names no ChatGPT account, or
another user than the key, waits. The collector never writes that move: the
relay writes `credentials.json` from memory without the config lock, so the
running relay makes it (`POST /managed` `{action: 'rekey'}`) in the turn its own
saves take, rewriting only the ids from the files as they are then; with no
relay answering, or one older than that action, the record waits. When the
corrected key is a
server-managed account's, the old record is the same login the server already
manages: only the running relay removes it (`POST /managed`
`{action: 'remove-copy'}`), the way `remove` does: it first stops renewing the
record and waits out a renewal under way, then checks again under the config
lock that the server's copy is still there and the record is still that login;
with no relay answering, or one older than that action, it waits. Never
remove it by editing `config.json`. One marked personal here stays and `teamai
cloud status` says so. New
imports always take the account from the token's claim; only a token that names
none falls back to the file's id.
Company accounts the server renews reach this PC as access tokens only: the
collector hands each to the relay's `POST /managed`, and the relay alone writes
it. The relay never renews such an account (`managed` in `config.json`).
`teamai cloud upload` is an administrator's command, not the collector: it
reads the one account's refresh token it hands over. Its one-time code comes
from the dashboard; an agent cannot make one, so run it only when the user
asks, and never pass the code on a command line. The command `logins.sync`
(the dashboard's "기기 반영") makes the report it arrives in ask for the list
and offer at once.
The access answer's `remove` (`[{accountId, provider, providerAccountId}]`,
choa 2026-12-03 "PC 에서 빼기") names company accounts an administrator took off
this PC. The collector asks the relay (`POST /managed` `{action: 'remove'}`) to
delete each local account with the same provider and provider account id, a
sign-in made on this PC included, the way `teamai accounts` removes one under the
config lock; its tokens leave the disk. An account marked personal here is never
removed (the relay refuses it too), and one being handed over or renewed waits
for a later ask. A `remove` with one malformed entry is ignored whole; the list
and `drop` in the same answer still apply. Keep these three guards.
Two or more server-managed records with the same `managed.serverId` are one
server account held twice (the server merged two of its account rows, so two
provider account ids name one server account; seen 2026-12-03), and the pool
lists it twice. Before the access answer's list lands, the collector keeps one
per server account the answer lands (not dropped, not removed): the record
whose `managed.cloudId` is the `providerAccountId` the answer delivers for it,
else the one keyed in the current form (no `org-…` account part), else the
higher managed version, else the newest (`createdAt`). Only the running relay
removes the others (`POST /managed` `{action: 'remove-duplicate', credentialId,
keep, serverId}`), the way `remove-copy` does: it stops renewing the record and
waits out a renewal under way, then removes it only while, under the config
lock, both it and the kept record are still server-managed records of that
provider and server id, neither being uploaded. With no relay answering, or one
older than that action, nothing changes and the copies wait. A record being
uploaded or handed over is never kept or removed, a record signed in here (no
server id) is not looked at, and one marked personal stays. The answer's token
lands on the kept record only, whatever the relay answered, so a copy that
stays keeps its own token and personal mark. A second pass
changes nothing. `teamai cloud status` counts the copies removed
(`duplicate company logins removed: N (last ...)`). Never remove a copy by
editing `config.json`.

`<account>` is the account's label (usually the email) or its id, exactly as
`teamai accounts` prints it.

### TTY requirement

`tai`, `teamai start`, `teamai restart`, and `teamai tui` render a full-screen
dashboard and **throw `TUI requires a terminal` without a TTY**. In a
non-interactive context use `teamai status` to read state and `teamai server` to
run the relay. Never wrap the TUI in a pty to scrape it.

To see what the dashboard shows, run `teamai capture`: it draws the same frame
headlessly and writes it to `$TEAMAI_HOME/captures/` as `.txt` (colors kept)
and `.png`, printing both paths. Account addresses are masked by default
(`--redact partial`); `--redact full` numbers them, `--redact none` keeps them.
Read the `.txt` for the data; never try to read the live TUI instead.

For quota figures, prefer `teamai usage --json` over a capture: it is the
same data as structured JSON (`source` is `live` when the server answered,
`state` when it fell back to `state.json`). Over HTTP it is `GET /usage` on
the control port with the client token; see the README section "Checking
usage from other sessions and scripts".

### Launching sessions

`taic` / `tax` / `teamai claude` / `teamai codex` spawn the official client with
stdio inherited — they are interactive sessions for the user, not something to
run and parse. Start the relay with `teamai server` and let the user drive the
client.

## Configuration

Config and credentials live in `$TEAMAI_HOME`, falling back to
`$XDG_CONFIG_HOME/teamai`, then `~/.config/teamai`. Set `TEAMAI_HOME` to sandbox
a test install:

```bash
TEAMAI_HOME=/tmp/teamai-test teamai status
```

`config.json` keys and defaults are tabulated in the README's Configuration
section. The proxy binds to `127.0.0.1` only. Do not change `proxy.host` to
`0.0.0.0` — it would expose the user's subscription accounts to the network.

Startup failures write their reason to `$TEAMAI_HOME/server-start.log`. Read it
before speculating; a port conflict is the common cause.

## Repository map

| Path | Contents |
| --- | --- |
| `src/cli.ts` | Command dispatch, client launching, on-demand server start |
| `src/runtime.ts` | Server lifecycle, warmup timer, profile refresh |
| `src/account-pool.ts` | Selection order, quota windows, warmup probes |
| `src/proxy.ts` | Request relaying and retry-on-another-account |
| `src/providers.ts` | Claude/Codex/Grok specifics: headers, quota parsing, refresh |
| `src/frame.ts` | The dashboard as text: display order, gauges, the frame builder both the TUI and capture draw through |
| `src/tui.ts` | Interactive loop and key handling |
| `src/usage.ts` | `teamai usage` / `GET /usage`: the quota report as JSON or a table, masked like captures |
| `src/capture.ts` | `teamai capture` / the `p` key: redact, build the frame, write `.txt` + `.png` |
| `src/redact.ts` | Account-address masking (partial / full / none), applied to data before drawing |
| `src/png.ts` | Dependency-free PNG encoder (own CRC-32: `zlib.crc32` is Node 22.2+) and SGR-to-pixel renderer |
| `src/font.ts` | Generated 9×18 bitmap glyphs; regenerate with `scripts/gen-font.py` (needs Pillow, build-time only) |
| `src/storage.ts` | Config/state persistence, paths |
| `src/auth.ts` | Login and credential import |
| `src/codex-app.ts` | Reversible Codex App config binding |
| `src/supervisor.ts` | Health-based relay process supervision; runs the TeamAI Cloud loop when linked |
| `src/cloud.ts` | `teamai cloud`: enrollment store (`teamai-cloud.json`), the report, signed answers, commands, the loop |
| `src/managed-logins.ts` | Server-managed company accounts: the signed `logins/access` ask, its list, its `offer` and its `remove`, one server account held under two records cut to one, `logins/upload` (`teamai cloud upload`, and the offered accounts with `auto`) |
| `src/rekey.ts` | Accounts keyed in the old form (account id alone, or a Codex organization id `org-…` in place of the ChatGPT account) moved to the current key once their identity is known; checked before each report |
| `src/cloud-protocol.ts` | TeamAI Cloud signed texts, keys, derived account ids, the server's refusal rules, the announce answer rules and ask intervals |
| `src/host-identity.ts` | The identification values a PC announces: host name, OS, burned-in MAC addresses per OS (execFile, no shell) |
| `src/doctor.ts` | `teamai doctor`: install, update, relay, login and TeamAI Cloud checks, one Korean line each |
| `src/autostart.ts` | `teamai autostart`: Windows' sign-in task for `teamai supervise` (schtasks with a UTF-16 XML file, argument arrays), macOS' LaunchAgent `com.teamai.proxy` (plist written, `launchctl bootstrap`; a loaded one never touched), setup's hook and doctor's question |
| `src/restart.ts` | What still runs the old build after an update: the builds a relay (`/health`) and a supervisor (`supervisor.json`) name, doctor's lines, and the restart `teamai update` does when the relay says it is idle (`POST /stop-if-idle`) |
| `src/update.ts` | `teamai update`: the install's checkout, the `choa712/team-ai` remote, fast-forward, the install script; doctor's update line (`git ls-remote`) |
| `src/version.ts` | The build's version: package version + commit from `dist/build-info.json`, read once per process |
| `scripts/stamp-build.mjs` | Run by `npm run build`: writes `dist/build-info.json` (commit, dirty), cleared first so a failed build has none |
| `src/signals.ts` | Typed account events the relay records for TeamAI Cloud (`GET /events`) |
| `src/model-usage.ts` | Requests and tokens per account and model, an hour at a time, for TeamAI Cloud (`GET /model-usage`, `POST /model-usage/ack`, `model-usage.json`) |
| `test/` | `node --test` suites |

## Before you commit

All four must pass. There is no CI; this local gate is the whole gate, and the
code must keep working on Node 20 (`engines`), not just on whatever is installed.

```bash
npm run typecheck && npm test && npm run lint && npm run build
```

## Constraints

- **Do not commit `dist/`.** It is gitignored and built on install.
- **Do not weaken the loopback bind** or the generated client token.
- **Do not log, echo, or copy credentials** from `$TEAMAI_HOME`, `~/.claude`,
  `~/.codex` or `~/.grok` into any output, test fixture, or commit.
- **Do not touch the user's `~/.codex` or `~/.grok`.** Relayed sessions use an
  isolated Codex home and Grok home; keep it that way.
- **Do not add a Gemini / Antigravity provider.** Antigravity's terms forbid
  proxying its subscription quota and it has no supported endpoint override;
  see the README's "Scope and compliance".
- **Do not edit `~/.zshrc` directly.** Use `scripts/install-shell.sh`, which
  backs up and rewrites its marked block.
- **Keep the README and the code in agreement.** If you change quota ordering,
  warmup behavior, TUI column titles, CLI commands, or config defaults, update
  the README (and note the change for the translations) in the same commit.
- **Translations** (`README.ko.md`, `.ja.md`, `.zh-CN.md`, `.es.md`) mirror the
  English README, which is canonical. When English changes materially, either
  update all four or flag them as stale — do not leave a translation asserting
  something the code no longer does.
