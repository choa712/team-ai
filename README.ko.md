# TeamAI

[English](README.md) · **한국어** · [日本語](README.ja.md) · [中文](README.zh-CN.md) · [Español](README.es.md)

TeamAI는 **Claude Code**, 공식 **Codex CLI**, 공식 **Grok CLI**를 위한 로컬 다중 계정 릴레이입니다. 제공자별로 별도의 계정 풀을 유지하며, 선택된 구독 계정을 쓸 수 없거나 할당량이 소진되면 다른 계정으로 요청을 재시도합니다.

![TeamAI 대시보드](docs/dashboard.png)

<sub>위 대시보드는 <code>teamai capture --redact full</code>로 만든 실제 캡처입니다 — 실제 할당량과 활동 로그이며 계정 주소는 없습니다.</sub>

> TeamAI는 독립적인 오픈소스 프로젝트입니다. Anthropic, OpenAI, xAI, 그리고 이와 무관한 teamai.com 서비스와 아무런 관련이 없습니다.

## 요구 사항

- Node.js 20 이상
- macOS, Linux 또는 Windows
- `claude` 및/또는 `codex` 별도 설치
- 본인 소유의 Claude Pro/Max/Ultra, ChatGPT Codex 또는 SuperGrok 구독 계정

## 설치

macOS·Linux:

```bash
git clone https://github.com/choa712/team-ai.git
cd team-ai
./scripts/install.sh --with-shell
```

Windows(`cmd.exe`나 PowerShell, 실행 정책과 무관):

```powershell
git clone https://github.com/choa712/team-ai.git
cd team-ai
scripts\install.cmd
```

두 스크립트 모두 의존성 설치, 빌드, `teamai`/`tai`/`taic`/`tax`/`tag` 명령 연결을 하고 명령이 실제로 잡히는지 확인합니다. 여러 번 실행해도 됩니다. 설치를 새 커밋으로 올릴 때는 `teamai update` 를 씁니다([업데이트](#업데이트) 참고). `install.sh`는 `--with-shell`이면 셸 블록을 넣고, `--no-shell`이면 건너뛰고, 둘 다 없으면 묻습니다. `--dry-run`은 계획만 보여 줍니다. npm 전역 폴더에 연결할 권한이 없으면 명령을 `~/.local/bin`(macOS·Linux)이나 `%LOCALAPPDATA%\TeamAI\bin`(Windows)에 두고 그 폴더를 PATH에 넣습니다. Windows에서는 실행 정책이 막는 경우 TeamAI의 `.ps1` 실행 파일을 지워 PowerShell이 `.cmd`를 쓰게 하고, `scripts\install.cmd -Uninstall`로 명령을 다시 지울 수 있습니다. Claude나 Codex 포트를 다른 프로그램(아직 켜져 있는 TeamClaude 등)이 쓰고 있으면 두 스크립트 모두 경고합니다.

두 스크립트는 TeamClaude 가 남아 있는지도 봅니다. `install.sh --remove-teamclaude`(Windows 는 `scripts\install.cmd -RemoveTeamClaude`)를 붙이면 TeamClaude 를 끄고, 그것이 `~/.claude/settings.json` 에 써 둔 `ANTHROPIC_BASE_URL` 줄과 `/teamclaude` 스킬을 지우고, `teamclaude-cloud` 패키지를 제거합니다. 이 설정 줄은 `taic` 가 넘기는 주소보다 우선합니다. 그래서 남겨 두면 TeamAI 세션이 TeamClaude 로 가거나, TeamClaude 가 꺼진 뒤에는 닫힌 포트로 갑니다. TeamClaude 계정 파일(`~/.config/teamclaude.json`)은 남깁니다. TeamClaude 가 켜져 있는데 Claude Code 나 Codex 가 하나라도 실행 중이면 아무것도 바꾸지 않습니다. TeamClaude 를 끄면 그것을 거치는 세션이 끊기기 때문입니다. 그 세션들이 TeamClaude 를 거치지 않는다면 `node scripts/remove-teamclaude.mjs --force` 로 진행합니다. TeamClaude 가 `~/.codex/config.toml` 에 남긴 Codex 블록은 고치지 않고 알려만 줍니다. `teamclaude codex off` 를 실행한 뒤 제거를 다시 실행합니다.

두 스크립트는 Claude Code 의 백그라운드 서비스도 멈춥니다(`claude daemon stop --any --keep-workers`, 돌고 있던 백그라운드 세션은 그대로 둡니다). 이 서비스는 세션 목록(`claude agents`, 또는 세션 안에서 왼쪽 화살표) 뒤에서 돌고, 자신을 처음 띄운 셸의 환경 변수를 그대로 갖습니다. 그냥 `claude` 로 띄운 서비스에는 릴레이 주소가 없습니다. 그래서 `taic` 로 만든 세션을 목록에서 열면 `No LLM gateway` 로 멈춥니다. 목록은 TeamAI 로 여세요(`taic agents`, 또는 `taic` 세션 안에서 왼쪽 화살표). 나중에 같은 문구가 나오면 위 명령을 실행하고 다시 엽니다.

수동으로 하려면:

```bash
npm install
npm run build          # 필수: dist/는 저장소에 포함되지 않습니다
npm link
```

Windows에서는 `npm link`가 `cmd.exe`·PowerShell용 `teamai`/`tai`/`taic`/`tax`/`tag` 명령을 만들고, 실행기는 npm으로 설치된 `claude.cmd`/`codex.cmd`를 모든 인자를 `cmd.exe`용으로 escape해 실행합니다. 아래 셸 설정 절은 macOS·Linux용입니다. Windows 와 macOS 에서는 `teamai autostart on` 으로 로그인할 때 릴레이를 띄웁니다([Windows 에서 로그인할 때 띄우기](#windows-에서-로그인할-때-띄우기-teamai-autostart), [macOS 에서 로그인할 때 띄우기](#macos-에서-로그인할-때-띄우기-teamai-autostart) 참고).

AI 에이전트로 설치를 자동화하시나요? [AGENTS.md](AGENTS.md)에 같은 절차가 검증 단계와 실패 분기를 갖춘 결정적 명령으로 정리돼 있습니다.

### 업데이트

```bash
teamai update            # choa712/team-ai main 을 받아 이 체크아웃을 앞으로 옮기고 다시 빌드합니다
teamai update --check    # 새 커밋이 있는지만 알립니다. 아무것도 바꾸지 않습니다
teamai --version         # 이 빌드의 버전: 패키지 버전과 커밋 (예: 0.1.0+7b2d0f6)
```

`dist/` 는 저장소에 없습니다. 그래서 `git pull` 만 하면 옛 빌드가 그대로 돕니다. `teamai update` 는 지금 실행한 `teamai` 를 빌드한 체크아웃에서 두 단계를 한 번에 합니다. `main` 은 주소가 `choa712/team-ai` 인 원격에서만 받습니다. https 와 ssh, 어떤 호스트나 ssh 별칭이든 되고, 여럿이면 `origin` 을 먼저 씁니다. `upstream` 같은 다른 원격에서는 받지 않습니다. 그런 원격이 없으면 거절하고, 실행할 `git remote add` 한 줄을 알려 줍니다. 추적 중인 파일에 커밋하지 않은 변경이 있으면 거절합니다. 옮길 때는 앞으로만 옮깁니다. 브랜치에서는 `git merge --ff-only` 를 쓰고, 분리된 HEAD 는 지금 커밋을 포함한 커밋으로만 옮깁니다. reset, rebase, 강제 옮기기는 쓰지 않습니다. 그다음 셸 설정을 건드리지 않는 방식으로 설치 스크립트를 실행합니다(`./scripts/install.sh --no-shell`, Windows 는 `scripts\install.cmd` 가 실행하는 것과 같고, 설치가 `-UserBin` 폴더를 썼으면 그 옵션도 붙입니다). 이미 `main` 에 있어도 빌드가 그 커밋이 아니면 다시 빌드합니다. 설치 스크립트 없이 `git pull` 만 해 둔 PC 도 이렇게 맞춰집니다. 이 명령이 생기기 전에 설치한 PC 는 한 번만 손으로 올립니다(`git pull` 뒤 설치 스크립트).

실행 중인 릴레이와 `teamai supervise` 는 시작할 때의 코드로 계속 돕니다. 그래서 `update` 는 빌드를 마친 뒤 옛 빌드로 도는 것이 있는지 봅니다. 릴레이는 제어 포트의 `/health` 에, supervise 는 `supervisor.json` 에 자기 빌드를 적습니다. 적지 않은 것은 이 확인보다 오래된 옛 빌드로 봅니다. 릴레이가 처리 중인 요청이 없을 때만 다시 시작하고, 그 판단은 릴레이가 직접 합니다. 제어 포트의 `POST /stop-if-idle` 은 아직 닫지 않은 응답(본문 수신, 재시도 대기, 느린 클라이언트의 읽기 포함)과 진행 중인 토큰 갱신을 모두 세고, 둘 다 0이면 같은 단계에서 멈추기 시작합니다. 멈출 때는 SIGTERM 때처럼 남은 응답을 내보내고 토큰을 저장합니다. 그 답 뒤에 들어온 요청은 다시 시도할 수 있는 503 을 받습니다. `update` 는 어떤 프로세스에도 신호를 보내지 않습니다. 옛 빌드의 supervise 는 릴레이를 거쳐 끝납니다. `?supervisor=exit` 로 물으면 릴레이가 종료 코드 75 로 끝나고, 그 릴레이를 띄운 supervise 는 다음 릴레이를 띄우지 않고 스스로 끝납니다. 그 뒤 macOS 는 launchd 가 로그인 항목을 다시 띄우고, Windows 는 `update` 가 로그인 작업을 다시 띄웁니다. 터미널에서 직접 띄운 supervise 는 건드리지 않고 안내만 합니다. 이 방식보다 오래된 supervise(빌드를 기록하지 않은 것)도 건드리지 않고 직접 다시 시작하는 방법을 한 번 안내합니다. supervise 없이 도는 릴레이도 이름만 알립니다(`teamai restart`). 기록은 있는데 답하지 않는 릴레이, `/stop-if-idle` 보다 오래된 릴레이는 다시 시작하지 않고 직접 다시 시작하는 방법을 한 번 안내합니다(로그인 항목이면 `launchctl kickstart -k gui/$(id -u)/com.teamai.proxy`). 처리 중인 요청이 있으면 다시 시작하지 않고 `처리 중인 요청이 N개라 다시 시작하지 않았습니다. 끝난 뒤 teamai update 를 다시 실행하세요` 를 보입니다. 이미 최신인 설치에서도 `teamai update` 는 이 확인을 다시 합니다. `teamai doctor` 는 설치된 빌드와 다른 빌드로 도는 릴레이와 supervise 를 `[문제] 중계: …` 로 보이고 고칠 명령으로 `teamai update` 를 적습니다. 빌드를 적지 않은 옛 빌드는 `update` 가 다시 시작하지 못하므로, 고칠 명령으로 한 번만 직접 다시 시작하는 방법을 적습니다. Windows 로그인 작업은 고칠 것이 없습니다. `update` 는 체크아웃을 제자리에서 옮기므로 작업이 실행하는 `dist\src\cli.js` 의 위치가 그대로입니다. 설치 스크립트가 실패하면 체크아웃은 이미 옮겨졌고 빌드는 덜 끝났을 수 있습니다. `npm ci` 가 `node_modules` 를 먼저 지우고, 빌드는 `dist/` 를 그 자리에서 다시 쓰기 때문입니다. 보인 원인을 고친 뒤 설치 폴더에서 설치 스크립트를 다시 실행합니다. 한 설치에서는 업데이트가 한 번에 하나만 돕니다. 앞선 업데이트의 설치 스크립트가 아직 돌면, 그 `teamai update` 가 강제로 끝났더라도 다음 업데이트는 거절합니다. 업데이트를 멈추면(Ctrl-C) 설치 스크립트와 그 아래 프로세스도 함께 멈춥니다.

`npm run build` 는 빌드한 커밋을 `dist/build-info.json` 에 적습니다(`scripts/stamp-build.mjs`). 추적 중인 파일이 그 커밋과 달랐으면 `.dirty` 를 붙입니다. 이 버전이 `teamai --version` 과 `teamai doctor` 에 보이고, TeamAI Cloud 에도 이 버전으로 알립니다. `teamai doctor` 는 `git ls-remote` 로(길어야 5초) `main` 이 움직였는지 묻고 한 줄로 알립니다. 묻지 못했으면 그렇다고 [안내] 한 줄만 씁니다.

## 빠른 시작

```bash
teamai login
tai
```

`login`은 `[1] Claude`, `[2] Codex`, `[3] Grok` 중 무엇을 추가할지 묻습니다. 계정을 더 넣으려면 반복 실행하세요. `tai`는 짧은 세션 명령이며 `teamai start`와 동일합니다 — 로컬 릴레이를 띄우고 대시보드를 엽니다. 로그인한 계정이 하나도 없으면 릴레이가 바로 멈추므로, 릴레이 없이 대시보드만 열고 그 사실을 보여 줍니다. 거기서 `a` 로 첫 계정을 넣으면 릴레이가 켜집니다. TUI에서 `1`을 누르면 Claude Code가, `2`를 누르면 Codex가, `3`을 누르면 Grok이 실행됩니다. 클라이언트를 종료하면 대시보드로 돌아옵니다.

특정 제공자로 바로 세션을 시작하려면 전용 런처를 씁니다. 필요하면 릴레이를 자동으로 띄우고, 뒤에 붙인 인자를 모두 공식 클라이언트에 그대로 전달합니다.

```bash
taic                  # TeamAI 계정 풀을 통한 Claude Code
taic --resume         # teamai claude --resume 와 동일
tax                   # TeamAI 계정 풀을 통한 Codex
tax resume            # teamai codex resume 와 동일
tag                   # TeamAI 계정 풀을 통한 Grok CLI
teamai claude         # taic의 긴 형태
teamai codex          # tax의 긴 형태
teamai grok           # tag의 긴 형태
teamai session        # [1] Claude / [2] Codex / [3] Grok 대화식 선택
```

이름은 기존 TeamClaude의 `tc` 셸 함수와 표준 텍스트 도구 `tac`을 덮어쓰지 않도록 의도적으로 피했습니다. `tc`는 계속 TeamClaude를, `taic`과 `tax`는 TeamAI를 가리킵니다.

## 셸 설정

```bash
./scripts/install-shell.sh            # ~/.zshrc에 마커로 감싼 블록 추가
./scripts/install-shell.sh --dry-run  # diff만 출력, 파일은 쓰지 않음
./scripts/install-shell.sh --uninstall
```

풀을 경유하는 `cl`(Claude Code)과 `co`(Codex), 그리고 `tai`, `tais`, LaunchAgent용 `taistart`/`tairestart`/`taistop`을 정의하고, 전역으로 고정된 `ANTHROPIC_BASE_URL`을 해제합니다 — TeamAI는 세션마다 자체 포트를 가리키므로, 남아 있는 전역 값은 이미 죽었을 수도 있는 프록시로 트래픽을 보낼 뿐입니다. 블록은 마커로 구분되어 제자리에서 다시 쓰이므로, 재실행하면 덧붙지 않고 갱신됩니다. 쓸 때마다 타임스탬프가 붙은 백업이 남고, 설치/제거를 반복해도 파일이 바이트 단위로 복원됩니다.

수퍼바이저는 선택 사항입니다. `cl`, `co`, `tai`, `teamai run`은 인증된 control health가 응답하지 않으면 릴레이를 직접 기동합니다. `teamai supervise`는 같은 health endpoint를 감시하고 3회 연속 실패하면 서버를 교체하므로, PID는 살아 있지만 포트가 죽은 상태도 복구합니다. 기동이 실패하면 "did not start"라는 문장 대신 서버가 알려준 이유(포트 사용 중, 읽을 수 없는 자격증명 파일 등)를 보고하며, 전체 출력은 `~/.config/teamai/server-start.log`에 남습니다.

### 릴레이를 로그인 항목으로 실행하기

macOS 에서는 `teamai autostart on` 이 이 LaunchAgent 를 써서 불러옵니다. `teamai setup` 도 PC 가 연결되면 그것을 실행합니다([macOS 에서 로그인할 때 띄우기](#macos-에서-로그인할-때-띄우기-teamai-autostart) 참고). 손으로 쓰는 것은 바꿀 때뿐입니다. 위에서 설치된 `taistart`/`tairestart`/`taistop` 별칭은 `com.teamai.proxy` 라벨의 LaunchAgent를 제어하므로, 라벨을 정확히 그대로 써야 합니다. 아래는 `on` 이 쓰는 내용입니다.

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

Node 경로는 `command -v node`로 확인한 실제 경로를 넣으세요. LaunchAgent는 셸의 PATH를 물려받지 않습니다. 수퍼바이저가 관리하는 로그인 항목을 멈출 때는 `launchctl`을 사용해야 합니다. 자식 릴레이만 종료하면 수퍼바이저가 다시 기동합니다.

### Windows 에서 로그인할 때 띄우기 (`teamai autostart`)

```powershell
teamai autostart on           # 작업을 등록하고 teamai supervise 를 지금 띄웁니다 (--no-start: 등록만)
teamai autostart status       # 작업이 있는지, supervise 가 도는지 봅니다
teamai autostart off          # 작업을 지웁니다
```

`on` 은 작업 스케줄러에 `TeamAI Supervise-<사용자 SID>` 라는 작업을 등록합니다. Windows 사용자마다 하나라서, 한 PC 를 두 사람이 써도 각자 따로 갖습니다. 이 작업은 로그인할 때 `teamai supervise` 를 띄웁니다. 그래서 터미널을 닫아도 릴레이가 돌고 TeamAI Cloud 보고가 이어집니다. Windows 에서는 `teamai setup` 이 PC 가 연결된 뒤 이 명령을 실행합니다(`--no-autostart` 를 붙이면 건너뜁니다). 거기서 실패해도 `setup` 은 성공으로 끝나고, 나중에 실행할 `teamai autostart on` 을 알려 줍니다.

작업은 이 사용자만의 것입니다. 이 사용자가 로그인할 때만 시작하고, 로그인해 있는 동안에만 돕니다. 권한은 제한된 권한입니다(관리자 권한이나 SYSTEM 으로 돌지 않습니다). 비밀번호는 저장하지 않습니다. 실행 시간 제한이 없고(작업 스케줄러 기본값인 72시간 제한을 끕니다), 배터리로도 돌고, 실패하면 작업 스케줄러가 다시 시작하며(1분 간격으로 세 번), 하나가 도는 동안 두 번째를 띄우지 않습니다. 이 설치를 절대 경로로 실행합니다: `conhost.exe --headless "<node.exe>" "<체크아웃>\dist\src\cli.js" supervise --keep-relay`. `node.exe` 는 `on` 을 실행한 Node 입니다. `teamai` 명령이 결국 실행하는 것과 같은데, `cmd.exe` 를 거치지 않고 로그인할 때 PATH 를 찾지도 않습니다. `conhost --headless` 가 콘솔 창을 보이지 않게 합니다. 로그인할 때 아무것도 내려받지 않습니다. 다른 폴더에 다시 설치했거나 Node 를 옮겼으면 `on` 을 다시 실행합니다. 같은 이름의 작업을 바꾸므로 작업은 여전히 하나이고 새 경로를 씁니다. `on` 을 실행한 창에만 정한 `TEAMAI_HOME` 이나 `XDG_CONFIG_HOME` 은 작업에 닿지 않으므로, 그 값이 가리키는 데이터 폴더를 작업에 함께 넣습니다(`--teamai-home`). 경로에 `%` 나 `"` 가 있으면 등록하지 않습니다.

`on` 은 작업을 바로 한 번 실행하기도 합니다. supervise 가 이미 돌고 있어도 실행합니다. 손으로 띄운 supervise 는 터미널과 함께 끝나므로, 작업의 supervise 가 기다리다가 그때 이어서 맡습니다. 기다리는 동안 `$TEAMAI_HOME/supervisor-standby.json` 에 자신을 적고, `on` 은 그것이 보이지 않으면 실패로 끝납니다. 바로 실행해도 끊기는 것은 없습니다. 그냥 `teamai supervise` 는 이미 도는 릴레이를 넘겨받아 그 열린 세션을 끊지만, `--keep-relay` 는 자기가 띄우지 않은 릴레이를 시작할 때도 그 뒤에도 멈추지 않습니다. 응답하지 않는 릴레이도 그대로 두므로, 그때는 `teamai restart` 로 바꿉니다. `tai` 나 실행기가 띄운 릴레이가 도는 동안에는 그것을 그대로 두고 보고만 합니다(TeamAI Cloud 보고는 그 릴레이를 읽습니다). 그 릴레이가 멈추면 자기 릴레이를 띄워 감시합니다. `teamai cloud unlink` 는 작업을 남깁니다. supervise 가 릴레이도 돌리기 때문입니다. 제거할 때는 `scripts\install.cmd -Uninstall` 전에 `teamai autostart off` 를 실행합니다.

`on` 과 `setup` 은 관리자 권한으로 연 창이 아닌 보통 창에서 실행합니다. 관리자 권한 창이 등록한 작업은 보통 창에서 바꿔 쓸 수 없습니다(`schtasks` 가 종료 코드 1 로 답합니다). 그 작업이 켜져 있고 `on` 이 쓸 내용과 똑같이 실행하면(동작 하나, 이 `conhost.exe`, 이 `node.exe` 와 체크아웃, `supervise --keep-relay`, 같은 데이터 폴더, 제한된 권한, 내 로그인 때 실행, 시간 제한 없음·배터리에서도 실행·실패하면 다시 시작 같은 설정까지 같음) `on` 은 실패하지 않고 그 작업을 그대로 씁니다. 이때 `작업 스케줄러에 "TeamAI Supervise" 가 이미 있습니다 (다른 권한으로 만든 작업이라 다시 쓰지 못해 그대로 씁니다)` 를 보이고 위와 같이 바로 실행합니다. 그 밖의 작업(꺼짐, 그냥 `supervise`, 다른 경로)은 쓰지도 실행하지도 않고 예전처럼 실패로 끝납니다. 그때는 관리자 권한 창에서 `teamai autostart off` 로 지운 뒤 보통 창에서 `on` 을 다시 실행합니다.

### macOS 에서 로그인할 때 띄우기 (`teamai autostart`)

```bash
teamai autostart on           # 로그인 항목을 쓰고 teamai supervise 를 지금 띄웁니다 (--no-start: 쓰기만)
teamai autostart status       # plist 가 있는지, 불러왔는지, supervise 가 도는지 봅니다
teamai autostart off          # plist 를 지웁니다 (지금 도는 것은 로그아웃할 때까지 그대로 둡니다)
```

`on` 은 `~/Library/LaunchAgents/com.teamai.proxy.plist`(위의 로그인 항목)를 쓰고 `launchctl bootstrap gui/<uid>` 로 불러옵니다. 불러오면 바로 뜹니다. Windows 작업과 같은 `supervise --keep-relay` 를 절대 경로로 실행합니다. 경로는 `on` 을 실행한 `node` 와 `<체크아웃>/dist/src/cli.js` 입니다. 그 창에서 `TEAMAI_HOME` 이나 `XDG_CONFIG_HOME` 을 정했으면 `--teamai-home` 도 붙습니다. PATH 의 `node` 가 같은 실행 파일이면(Homebrew 의 `/opt/homebrew/bin/node`) 그 경로를 씁니다. `Cellar` 아래 판 번호가 붙은 경로는 `brew upgrade` 가 지우기 때문입니다. launchd 는 이것이 끝나면 다시 띄웁니다. `teamai update` 도 이 방식으로 새 빌드로 옮깁니다. 출력은 데이터 폴더의 `supervisor.log` 와 `supervisor.err.log` 에 남습니다. `teamai setup` 은 PC 가 연결되면 `on` 을 실행합니다(`--no-autostart` 를 붙이면 건너뜁니다). 거기서 실패해도 한 줄로 알리고 `setup` 은 성공으로 끝납니다.

바로 띄워도 끊기는 것은 없습니다. 손으로 띄운 `teamai supervise` 가 돌면 그 뒤에서 기다리다가 그것이 끝나면 이어서 맡습니다. `tai` 나 실행기가 띄운 릴레이는 그대로 둡니다. 이미 불러온 로그인 항목은 무엇을 실행하든 바꾸지 않습니다. 바꾸면 그 supervise 와 그 아래 릴레이가 멈추기 때문입니다. 바꾸려면 직접 내린 뒤(`launchctl bootout gui/$(id -u)/com.teamai.proxy`, 그 릴레이의 세션이 끊깁니다) `on` 을 다시 실행합니다. 불러온 로그인 항목의 plist 만 지워진 경우(`off` 뒤)에는 다음 로그인 때도 뜨도록 plist 만 다시 쓰고, 지금 도는 것은 그대로 둡니다. `launchctl` 에 물을 수 없으면 있던 plist 는 그대로 둡니다. `launchctl disable` 로 꺼 둔 항목은 작업 스케줄러에서 꺼 둔 작업처럼 그대로 꺼 둡니다. `on` 은 아무것도 쓰지 않고 `launchctl enable gui/$(id -u)/com.teamai.proxy` 를 알려 주며, doctor 는 문제로 알리고 `--fix` 는 켜지 않습니다. 불러오지 않은 plist 가 있고 내용이 다르면 먼저 데이터 폴더의 `com.teamai.proxy.plist.replaced-<시각>` 으로 옮겨 둡니다. 새 plist 는 옆의 숨은 파일에 쓴 뒤 이름을 바꿔 넣으므로 반쯤 쓰인 채로 남지 않습니다. plist 가 링크(dotfiles 관리 도구의 것)이거나 읽을 수 없으면 바꾸지 않습니다. `sudo` 없이 내 계정으로 실행합니다. root 로 실행하면 받지 않습니다. Ctrl-C 로 멈춘 `setup` 은 멈춘 뒤 plist 를 쓰지 않고 불러오지도 않습니다. 체크아웃이나 Node 를 옮긴 뒤에는 `on` 을 다시 실행합니다. 제어 문자가 든 경로와 상대 경로로 정한 `TEAMAI_HOME`·`XDG_CONFIG_HOME` 은 받지 않습니다. `off` 는 plist 만 지우고(링크면 링크만 지웁니다. 가리키는 파일이 없는 링크도 지웁니다), 지금 도는 것은 로그아웃할 때까지 그대로 둡니다.

Linux 에서 `autostart` 는 아무것도 만들지 않습니다. `status` 는 그렇게 알리고, `on` 은 실패로 끝나고, `off` 는 지우는 것이 없습니다.

## 계정

[TeamAI Cloud](#teamai-cloud-teamai-cloud) 에 연결된 PC 에서는 회사 계정이 자동으로 들어옵니다(`teamai supervise` 가 도는 동안). 개인 계정만 `a`(대시보드) 나 `teamai login` 으로 넣습니다.

Codex는 평소의 브라우저 로그인 절차를 그대로 씁니다. TeamAI는 ChatGPT의 선택적 기기 코드(device-code) 인증 설정을 켜둘 것을 요구하지 않습니다.

Claude 로그인은 기본 브라우저로 인증 페이지를 엽니다(macOS `open`, Linux `xdg-open`, Windows `rundll32`). URL은 항상 함께 출력되므로, 브라우저를 열 수 없는 헤드리스 서버에서도 로그인이 멈추지 않습니다 — 아무 기기에서 그 URL을 열어 마치면 됩니다.

자격증명 가져오기는 선택 사항이며, 내보내기 가능한 자격증명 파일이 있을 때만 동작합니다.

```bash
# 기존 TeamClaude 설정에서 모든 계정 가져오기
teamai import claude --from ~/.config/teamclaude.json

# Codex CLI의 현재 파일 기반 로그인 가져오기 (존재할 경우)
teamai import codex

# codex-multi-auth의 모든 계정 가져오기. 키는 토큰이 가리키는 ChatGPT 계정으로 정합니다
# (토큰에 계정이 없을 때만 선택된 워크스페이스를 씁니다)
teamai import codex --from ~/.codex/multi-auth/openai-codex-accounts.json --dry-run
teamai import codex --from ~/.codex/multi-auth/openai-codex-accounts.json
```

`login`이나 `import`에 `--private`를 붙이면 그 계정을 [TeamAI Cloud](#teamai-cloud-teamai-cloud)에 개인 소유로 알립니다. 나중에는 `teamai ownership <제공자> <계정> personal|company`로 바꿉니다. 대시보드에서는 선택한 계정에서 `m`을 누르면 바뀌고, 추가 화면(`a`)에서 `m`을 누르면 이제 로그인할 계정이 개인 소유로 표시됩니다. 개인 소유 계정은 주소 뒤에 `private`가 붙고, 이 `owner` 열은 개인 소유 계정이 있는 섹션에만 나타납니다. 라우팅에는 영향이 없어서 두 키 모두 릴레이를 재시작하지 않습니다.

최근 버전의 Claude Code는 자격증명을 `~/.claude/.credentials.json` 대신 macOS 키체인에 저장할 수 있습니다. 그 경우에는 `teamai login`을 쓰세요. `import`는 원본 TeamClaude·Claude Code·Codex 파일을 절대 수정하지 않습니다. TeamAI는 릴레이 세션용으로 격리된 Codex 홈을 따로 유지하므로 사용자의 원래 `~/.codex`는 그대로 남습니다.

**Grok.** `teamai login grok`은 일회용 `GROK_HOME`에서 `grok login`을 실행하므로, 계정마다 별도의 로그인을 갖게 되고 사용자의 `~/.grok` 세션은 교체되지도 공유되지도 않습니다. 풀에 넣을 수 있는 것은 xAI 자체 로그인(`auth.x.ai`)뿐이며, API 키나 회사 SSO 로그인은 넣을 수 없습니다. `teamai import grok`은 `~/.grok/auth.json`을 수정하지 않고 읽지만, 가져온 계정은 사용자의 `grok`과 리프레시 토큰 하나를 공유하게 됩니다. 먼저 갱신하는 쪽이 다른 쪽을 로그아웃시킬 수 있으므로, 직접도 쓰는 계정은 `login`으로 추가하는 편이 좋습니다. 릴레이 세션(`tag`)은 `$TEAMAI_HOME/grok-home`에서 릴레이의 클라이언트 토큰을 API 키로 삼아 실행됩니다 — `config.toml`은 복사되고 `skills`·`installed-plugins`·`hooks`는 링크되지만 로그인 정보는 넘어가지 않습니다 — 따라서 모든 모델 요청은 릴레이에 도달하고, 릴레이가 풀의 계정으로 전달합니다. Grok의 주간 한도는 `/usage` 화면이 쓰는 것과 같은 엔드포인트에서 읽으며, 할당량을 소모하지 않습니다.

## 운영

```bash
teamai status                                  # 서버 상태 + 계정 표 + 최근 알림
teamai accounts [claude|codex]                 # 계정 표만
teamai start                                   # 릴레이 기동 후 대시보드
teamai stop                                    # 릴레이 중지
teamai restart                                 # 중지 후 재기동, 대시보드
teamai server                                  # 릴레이를 포그라운드로 실행
teamai supervise                               # 릴레이 실행 + health 감시·복구
teamai supervise --keep-relay                  # 같지만, 다른 supervise 는 끝날 때까지 기다리고 자기가 띄우지 않은 릴레이는 그대로 둡니다
teamai tui                                     # 대시보드만 (자동 기동 없음)
teamai codex-app bind                          # Codex App을 TeamAI로 라우팅
teamai codex-app status
teamai codex-app unbind                        # 기존 provider 복원
teamai disable codex user@example.com
teamai enable codex user@example.com
teamai priority claude user@example.com 1      # 또는: auto
teamai fable-only claude user@example.com on  # 또는: off
teamai capture [--redact partial|full|none] [--out DIR]   # 대시보드를 .txt + .png로 저장 (TTY 불필요)
teamai usage [--json] [--redact partial|full|none]       # 계정·창별 사용량을 표 또는 JSON으로
teamai ownership codex user@example.com personal          # 또는 company. TeamAI Cloud에 알리는 소유 형태
teamai setup --url https://teamai.example.com --server-key <지문> --announce <알림용 값>   # 설치 한 줄. "TeamAI Cloud" 절 참고
teamai autostart on|off|status                             # Windows·macOS: 로그인할 때 teamai supervise 를 띄웁니다. "Windows 에서"·"macOS 에서 로그인할 때 띄우기" 절 참고
teamai doctor [--fix]                                      # 설치, 업데이트, 릴레이, 로그인, TeamAI Cloud 를 점검합니다 (--fix: 사람 없이 고칠 수 있는 것을 고치고 다시 봅니다)
teamai update [--check]                                    # choa712/team-ai main 으로 옮기고 다시 빌드합니다. "업데이트" 절 참고
teamai --version                                           # 이 빌드의 버전: 패키지 버전과 커밋
teamai cloud link <등록 문자열> --url https://teamai.example.com
teamai cloud push|status|unlink|run                        # "TeamAI Cloud" 절 참고
```

`codex-app bind`는 활성 Codex 설정에서 최상위 `model_provider`만 바꾸고 마커가 붙은 `model_providers.teamai` 블록을 추가합니다. 기존 provider는 `~/.config/teamai` 아래에 기록했다가 `unbind`에서 복원하며, 그 밖의 TOML 텍스트는 그대로 유지합니다. 관리 블록에는 로컬 릴레이 bearer token이 들어가므로 Codex 설정 파일은 `0600`으로 저장됩니다. bind/unbind 뒤에는 Codex App을 재시작하고, 바인딩 중에는 수퍼바이저를 계속 실행해야 합니다.

계정은 남은 할당량이 많은 순(적게 쓴 순)으로 정렬되며, 대시보드와 풀의 실제 선택 로직이 같은 순서를 씁니다 — 맨 윗줄이 다음 요청이 나갈 계정입니다. Claude는 전체 주간 창이 아니라 모델별 주간(Fable) 창으로 판정하는데, 최상위 모델을 먼저 거절하는 것이 실제로 그 창이기 때문입니다. 모든 계정이 소진되면 전부 동점이 되고, 그때는 가장 먼저 풀리는 순으로 넘어갑니다 — 오늘 아무도 요청을 처리할 수 없는 상황에서는 리셋까지 남은 시간만이 계정을 구분하는 유일한 기준입니다(Claude는 Fable 창, Codex는 주간 창 기준). 측정되지 않은 계정은 맨 뒤로 갑니다(알 수 없음은 비어 있음과 다릅니다). 고정된 우선순위는 여전히 우선하며, `c`로 설정된 순서로 되돌릴 수 있습니다.

**모델 인식 라우팅.** 모델별 주간 창을 소비하는 것은 최상위 모델(Claude의 Fable 등급)뿐이므로, 그것이 필요 없는 요청 — Opus, Sonnet, Haiku — 은 Fable 예산이 아직 남은 계정을 피해 Fable 창을 이미 다 쓴 계정(`fableReserveThreshold` 이상)으로 보내고, 그 그룹 안에서는 전체 주간 창 기준으로 정렬합니다. 이렇게 하면 계정마다 귀한 Fable 예산을 정말 필요한 요청에 남겨 두면서, 그렇지 않으면 놀고 있을 주간 여유분을 활용하게 됩니다. 소진된 계정이 하나도 비어 있지 않으면 실패하는 대신 예약된 계정으로 되돌아갑니다. Fable 요청은 그대로 적게 쓴 순을 따르며, `fableReserveThreshold`를 `1`로 두면 이 분리를 끕니다.

Fable 등급 429(`7d_oi`는 거절됐지만 공유 `7d` 창은 아직 허용된 경우)는 계정 전체가 아니라 그 계정의 Fable 창만 벤치합니다 — 최상위 모델만 소비하는 예산 때문에 계정 전체를 최대 일주일 놀리는 대신, 다른 모델은 그 계정에서 계속 처리됩니다. 공유 창을 거절하는 429는 평소대로 계정 전체를 벤치합니다.

**Fable 전용 계정.** 기본값은 모든 계정에서 꺼져 있습니다. `teamai fable-only claude <계정> on`으로 Claude 계정 하나를 Fable 전용으로 만듭니다. 그 계정의 모델별 주간(Fable) 창에 예산이 남아 있는 동안에는 모든 Fable 요청이 다른 어느 계정보다(고정 우선순위보다도) 먼저 그 계정으로 가고, 다른 모델(Opus, Sonnet, Haiku) 요청은 보내지 않습니다(릴레이 자체의 백그라운드 할당량 측정만 예외). Fable 한도는 주간 한도의 최대 절반이라, 그 창을 다 쓰면 계정의 남은 주간 여유가 놀게 됩니다. 그래서 그때부터는 Fable이 다른 계정으로 넘어가고, Fable 전용 계정은 다른 모델을 일반 계정처럼 처리합니다. 예약 중인 동안 대시보드 상태는 `fable`로 표시됩니다. 실행 중인 릴레이는 대시보드의 `R`이나 `teamai restart`로 변경을 반영합니다.

**한도 리셋 티켓.** Claude가 계정에 한도 리셋 티켓을 줄 때가 있습니다. `resets` 열과 `teamai accounts`가 계정마다 가진 수를 보여줍니다: `R<n>`은 주간 한도 전체, `F<n>`은 Fable 창만 리셋합니다. 릴레이가 이미 보내는 사용량 요청(`?cedar_ember=1`)에서 읽으며, TeamAI는 표시만 하고 티켓을 쓰지 않습니다 — 사용은 Claude에서 직접 하세요. 이 열은 티켓을 가진 계정이 있고 행이 터미널 폭 안에 들어갈 때만 나타납니다. 하루 넘게 다시 읽지 못한 수는 이미 썼을 수 있어 흐리게 표시합니다(`teamai accounts`에서는 `, stale`). 어떤 계정에서 티켓 요청만 거부되고 일반 요청은 되면, 그 계정은 일반 방식으로 할당량만 읽고 6시간 동안 티켓을 다시 묻지 않습니다.

전체 화면 TUI는 Claude와 Codex 계정을 그룹으로 묶고, 사용량이 바뀌어도 현재 선택된 계정을 고정해 둡니다. Claude 행은 `7d overall`과 모델 범위의 `7d Fable` 창을 각각 보여주고(Claude가 2026년 11월 5시간 세션 한도를 주간 한도로 통합했기 때문에, `5h session` 열은 살아 있는 5시간 창을 보고하는 계정이 있을 때만 나타납니다), Codex 행은 주/부 창을 해당 계정이 실제로 보고한 기간을 제목으로 달아(`1w limit`) 보여주며, Grok 행은 요금제의 주간 한도(`/usage` 화면에 표시되는 수치)를 보여줍니다. 할당량은 공식 클라이언트 응답에서 학습하며 재시작해도 유지됩니다.

푸터는 TeamClaude와 동일한 계정 워크플로를 제공합니다 — Claude/Codex/Grok 실행, 선택, 전환, 활성/비활성, 순서, 삭제, 추가/로그인, 재측정(`R`), 종료. `switch`는 선택한 계정을 해당 제공자 풀의 맨 앞에 고정합니다. 순서 모드에서는 순위를 지정하거나 계정을 자동 스케줄링으로 되돌릴 수 있습니다. Claude 프로필을 갱신하면 요금제 등급(`Ultra`(구 Max 20x), `Max 5x`, `Pro` — TeamAI가 모르는 등급은 `OAuth`가 아니라 보고된 이름 그대로)과 `past_due` 같은 비정상 구독 상태가 빨간색으로 표시됩니다. 구독이 연체된 계정(`past_due`, `unpaid`)은 가장 나중에 씁니다. 업스트림이 세션 도중 끊을 수 있으므로, 계속 사용은 하되 정상 계정이 요청을 받을 수 없을 때만 씁니다. Grok 토큰은 요금제를 숫자로만 담고 있어 `7`은 `Super`, 그 밖의 값은 `tier N`으로 표시하며, 이 숫자는 토큰 발급 시점에 고정되므로 요금제 변경은 다음 토큰 갱신 후에 반영됩니다.

`v`는 표시 설정 메뉴를 엽니다. 계정 섹션(Claude, Codex, Grok), 게이지(Claude 5h session·7d overall·7d Fable·리셋 티켓, Codex 첫째·둘째 한도, Grok 주간 한도), private 라벨, plan·state·order·갱신일·측정 시각 열, Activity 로그를 Space나 Enter로 끄고 켤 수 있습니다. 선택은 `config.json`의 `display.hidden`에 저장되어 재시작 후와 `teamai capture`에도 유지되며, 화면 표시만 바꾸고 라우팅에는 영향이 없습니다. 숨긴 섹션에는 커서가 가지 않습니다. 푸터에서는 `s`(맨 앞 고정)를 `pin`, `d`를 `del`로 줄여 표시하며, 힌트가 터미널 너비보다 넓으면 덜 필요한 것부터(`↑↓ move`가 먼저) 빼고 종료와 실행 키는 항상 남깁니다.

`p`는 대시보드를 캡처해 저장하고, `teamai capture`는 터미널 없이 스크립트나 에이전트에서 같은 일을 합니다. 캡처는 `~/.config/teamai/captures/`(또는 `--out DIR`) 아래 파일 한 쌍으로 남습니다 — 색상을 그대로 담은 텍스트 프레임과, 내장 비트맵 폰트로 그린 같은 프레임의 PNG. Node 외에 필요한 것이 없습니다. 계정 주소는 프레임을 그리기 전에 마스킹되므로 계정 열·푸터·활동 로그 어디에도 남지 않습니다. 기본은 `de•••••••••w@gm•••.com` 형태의 부분 마스킹이고, `--redact full`은 `account #N`으로 바꾸며, `--redact none`은 혼자 볼 캡처를 위해 주소를 그대로 둡니다. 대시보드에서 `p`는 기본 마스킹으로, `P`(shift)는 `account #N`으로 캡처하며, 둘 다 저장에 더해 파일 관리자에서 그 PNG를 선택한 채로 열고 이미지를 클립보드에 복사합니다 — macOS는 바로 되고, Linux는 `xdg-open`과 `wl-copy` 또는 `xclip`이 있을 때 되며, Windows에서는 파일만 저장되고 두 동작은 하지 않습니다. 어느 것이 실제로 됐는지는 푸터에 표시됩니다. 이 README 상단의 이미지도 그렇게 만든 캡처입니다.

`R`은 전체 계정의 할당량을 다시 측정합니다. 할당량은 별도 엔드포인트를 폴링해서 얻는 것이 아니라 업스트림이 돌려주는 rate-limit 헤더에서 학습하므로, 트래픽을 한 번도 처리하지 않은 계정은 무언가 측정하기 전까지 `-`로 표시됩니다. `R`은 이미 수용된 것으로 확인된 요청 형태를 유휴 상태의 모든 계정에 병렬로 재생하고(이미 측정된 계정과 스로틀된 계정도 포함 — 그쪽 429 응답도 신뢰할 수 있는 헤더를 담고 있습니다) `measured/targets` 개수를 정직하게 보고합니다. 그 요청 형태는 프록시를 실제로 통과한 2xx 응답에서만 확정되므로, 요청이 한 번도 성공하지 않았다면 `R`은 페이로드를 추측하는 대신 아직 프로브 템플릿이 없다고 알립니다. 모델 범위 주간(Fable) 창이 없는 계정에는 보충 프로브를 한 번 더 보냅니다 — 그 창은 Fable 등급 요청에 대한 응답에만 나타나기 때문입니다. `R`은 모든 계정의 구독 상태도 다시 읽으므로, 방금 결제한 계정은 6시간 주기 갱신을 기다리지 않고 `past_due` 표시가 사라집니다. 측정하는 동안 푸터에는 노란 스피너와 함께 읽은 계정 수와 경과 시간이 표시되고, 각 행의 측정 시각 열에는 그 계정을 읽을 때까지 스피너가, 읽고 나면 초록색 `✓ updated`가 표시됩니다. 끝나면 읽지 못한 계정은 몇 초 동안 빨간 `✗`와 이유(`blocked`, `re-login`, `retrying`, 또는 `403` 같은 조회 실패 상태 코드)를 보여 주고, 푸터는 결과를 초록·노랑·빨강으로 요약하며 그런 계정을 최대 세 개까지 이름으로 알려 줍니다.

서버는 5분마다 스스로 워밍업도 합니다(`warmupIntervalMs`, `0`이면 비활성화). 업스트림에서 이미 리셋된 할당량 창을 정리하고 아직 측정되지 않은 계정만 측정하므로, 안정된 상태에서는 틱당 비용이 들지 않고 창이 넘어가면 `R`을 누르지 않아도 다시 채워집니다. 업스트림이 끝내 할당량을 보고하지 않는 계정은 세 번 헛수고한 뒤 제외되며, 해당 창이 리셋되거나 `R`을 누르면 그 예산이 다시 주어집니다.

유휴 계정도 같은 5분 주기로 살아 있게 유지됩니다. 토큰이 만료되어 가거나 마지막 시도가 실패한 계정은 한 번에 하나씩 갱신됩니다. 평소 트래픽은 일부 계정에만 몰리고 워밍업은 일부러 토큰을 갱신하지 않으므로, 이 처리가 없으면 아무도 쓰지 않는 계정의 리프레시 토큰 체인이 만료되어 업스트림에서 무효화될 수 있습니다. 이 스윕은 의도적으로 순차 실행합니다 — 오랜 다운타임 뒤에 전체 계정을 한꺼번에 갱신하면 토큰 엔드포인트가 순간적으로 몰려 rate limit에 걸리기 때문입니다.

갱신 실패는 원인별로 구분되고, 대시보드 `state` 열에 어느 쪽인지 표시됩니다. 토큰 엔드포인트가 응답하지 않았거나(시간 초과, 연결 끊김) 과부하·장애를 알린 경우(429, 5xx)는 노란색 `retrying`으로 표시됩니다. 토큰이 죽은 것이 아니라 계정만 잠시 빠져 있는 상태이며, 릴레이가 30초 뒤부터 최대 4분까지 간격을 두 배씩 늘려 가며 응답할 때까지 다시 시도하므로 재로그인할 필요가 없습니다. 토큰 엔드포인트가 거부한 경우(리프레시 토큰이 폐기·만료됨)만 빨간색 `error`로 표시되며, 이때만 `teamai login`이 필요합니다. 빨간색 `blocked`는 토큰 문제가 아닙니다. Claude가 `403 oauth_not_allowed_for_organization`으로 답한 경우로, Anthropic은 구독이 연체된 동안 이렇게 막습니다. 이 계정은 30분마다 재시도하는 대신 즉시 빠지고, 할당량을 쓰지 않는 사용량 엔드포인트를 워밍업 주기마다 다시 읽어서 응답이 돌아오면(결제가 끝나면) 저절로 복귀합니다. 사용량 조회가 실패하면 측정 시각 열이 빨간색으로 바뀌고 이유를 표시합니다(`3h ago (403)`). 숫자는 마지막으로 알던 값이지만, 지금은 아무것도 갱신하지 못하고 있다는 뜻입니다. 실패와 복구는 계정 라벨과 함께 요청 로그와 분리된 알림 기록에 남고, `teamai status`가 계정 표 아래에 최근 10건을 보여 줍니다.

학습된 할당량(사용량, 창, 리셋 시각, 구독 프로필)은 디스크에 기록되어 다음 기동 시 복원되므로, 대시보드와 정렬은 재측정 없이 재시작을 넘어 유지됩니다. `R`이 재생하는 프로브 형태도 같은 방식으로 유지됩니다. 다만 응답 단위 신호는 유지하지 않습니다 — 쿨다운이나 오류는 재시작 시 의도적으로 버리므로, 오래된 429의 retry-after 때문에 계정이 다시 벤치되는 일이 없습니다. 정말로 소진된 계정이라면 다음 요청이 올바른 상태를 다시 도출합니다.

계정당 동시 처리 한도를 합친 것보다 많은 요청이 한꺼번에 도착하면, 릴레이는 요청 본문을 읽기도 전에 초과분을 `429`(`x-teamai-429-reason: concurrency_saturated`)로 거절합니다 — 무제한으로 본문을 버퍼링하지 않기 위함입니다. "사용 가능한 계정 없음" 429에서도 같은 헤더로 바쁜 상태(`concurrency_saturated`)와 소진된 상태(`quota_exhausted`)를 구분합니다.

`~D-N` 구독 값은 확정된 만료일이 아니라 추정치입니다. Anthropic의 프로필 엔드포인트는 구독 상태와 생성 시각은 주지만 현재 청구 주기의 종료일은 주지 않습니다. 그래서 TeamAI는 다음 월간 청구 기념일을 추정하고 `~`로 표시합니다. 프로필 상태는 서버 기동 시, 이후 6시간마다, 그리고 `R`을 누를 때 갱신됩니다.

## 다른 세션·스크립트에서 사용량 확인

대시보드는 사람용이고, `teamai usage`는 같은 데이터를 나머지 모두에게 줍니다. 다른 Claude Code·Codex 세션, 셸 스크립트, 상태줄, 긴 작업을 시작할지 판단하는 에이전트가 쓸 수 있습니다.

```bash
teamai usage                    # 표: 계정별 모든 창과 리셋까지 남은 시간
teamai usage --json             # 같은 내용을 JSON으로
teamai usage --json --redact full   # 계정을 "account #N"으로 표시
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

릴레이가 돌고 있으면 서버 메모리에서 실시간으로 답합니다. 진행 중 요청 수와 쿨다운 사유도 함께 나옵니다. 서버가 꺼져 있거나 이 엔드포인트가 없는 예전 버전이면 `state.json`으로 같은 보고서를 만들고, 어느 쪽인지는 `source`에 적힙니다. 답하려고 새로 측정하지 않으므로 할당량을 쓰지 않습니다. 몇 번을 불러도 괜찮습니다.

JSON(일부 생략):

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

`usage`는 0~1 사이의 비율입니다. 창 이름은 업스트림이 보고하는 그대로입니다. Claude는 `7d`(전체 주간), `7d_oi`(최상위 모델 주간), 남아 있는 동안의 `5h`이고, Codex는 `primary`·`secondary`, Grok은 `weekly`입니다. `available`은 켜져 있고, 오류가 없고, 쿨다운 중이 아니고, `switchThreshold` 미만이라는 뜻입니다. `state.json`에서 만든 보고서면 `inflight`는 `null`입니다. `resetTickets`는 Codex 계정과 티켓을 한 번도 읽지 못한 Claude 계정에서는 `null`이고, 그 외에는 `{ general, fable, nextExpiry, readAt, stale }`입니다. `stale`은 그 수가 하루 넘게 지난 값이라는 뜻입니다. `renewalGuess`는 대시보드의 `~D-N`이 세는 날짜로, 이 PC의 현지 달력 기준 `YYYY-MM-DD` 형식입니다. Codex와 Grok 계정, 구독이 정상이 아닌 계정, 프로필에 생성일이 없는 경우에는 `null`입니다. 계정 주소는 캡처와 같은 방식으로 가려지고(`--redact`), 토큰·자격증명은 보고서에 절대 들어가지 않습니다.

### HTTP 엔드포인트

같은 보고서를 제어 포트에서 줍니다. 이 포트는 `127.0.0.1`에만 열려 있고, 다른 경로와 똑같이 릴레이 클라이언트 토큰이 있어야 합니다.

```bash
curl -s -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:3556/usage?redact=partial"
```

`3556`은 `proxy.controlPort`의 기본값입니다. 바꿨다면 설정한 값을 쓰세요(`jq .proxy.controlPort ~/.config/teamai/config.json`). `taic`로 시작한 세션 안에서는 `$ANTHROPIC_AUTH_TOKEN`이 곧 그 토큰입니다. 그 밖의 곳에서는 토큰을 설정에서 직접 읽는 `teamai usage --json`이 더 간단합니다.

### 이렇게 활용할 수 있습니다

**긴 작업 전에 확인하기.** 에이전트나 스크립트가 할당량을 많이 쓸 작업을 시작하기 전에 남은 여유를 확인합니다.

```bash
available=$(teamai usage --json | jq '.providers.claude.summary.available')
[ "$available" -gt 0 ] || { echo "No Claude account free right now"; exit 1; }
```

**실패하는 대신 리셋까지 기다리기.** 배치 작업이 가장 빠른 창이 넘어갈 때까지 잠시 쉽니다.

```bash
until [ "$(teamai usage --json | jq '.providers.claude.summary.available')" -gt 0 ]; do
  sleep 600
done
```

**Claude Code 상태줄에 표시하기.** `~/.claude/settings.json`의 `statusLine`이 작은 스크립트를 가리키게 합니다. 엔드포인트를 직접 읽어서 빠릅니다.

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

**에이전트에게 알려 주기.** 프로젝트의 `CLAUDE.md`나 `AGENTS.md`에 "길거나 병렬인 작업 전에 `teamai usage --json`을 실행해 `providers.claude.summary.available`을 확인할 것" 한 줄을 넣으세요. 그 프로젝트의 모든 세션이 대시보드를 열지 않고도 남은 여유를 볼 수 있습니다.

**바닥나면 알림 받기.** cron이나 LaunchAgent가 요약을 주기적으로 읽다가 `available`이 0이 되면 알림을 보내게 할 수 있습니다. `errorKind`가 `refused`인 계정 목록을 뽑으면 다시 `teamai login`이 필요한 계정도 알 수 있습니다(`unreachable`은 릴레이가 알아서 재시도 중이라는 뜻이고, `blocked`는 조직이 OAuth를 거부한다는 뜻이니 그 계정의 결제를 확인하세요). `measureError`는 마지막 사용량 조회가 실패한 이유(`403`, `timeout`)이며, 측정에 성공하면 `null`이 됩니다. `ownership`은 `personal` 또는 `company`입니다(`--private` 참고). `loggedInAt`은 마지막으로 로그인하거나 가져온 시각이고, 기록이 없으면 `null`입니다. `tokenExpiresAt`은 액세스 토큰의 만료 시각입니다. 자격증명은 릴레이만 읽으므로 서버가 응답했을 때만 이 칸이 있습니다.

## TeamAI Cloud (`teamai cloud`)

TeamAI Cloud 서버는 등록된 TeamAI 설치마다 상태를 모아 팀 대시보드에 보여 줍니다. 장비마다 어떤 계정이 있는지, 사용량 창, 오류, 토큰 만료 시각, 그리고 종류가 붙은 사건을 모읍니다. 사건은 갱신 거절과 복구, 403, 창별 한도 429, 구독 상태 변경입니다. 상태를 올려 보내고, 차단과 해제 명령을 받고, 서버가 갱신하는 회사 계정의 접속 토큰을 PC 마다 받습니다(아래 "회사 계정"). **보고에는 토큰, 리프레시 토큰, API 키가 들어가지 않습니다.** 수집기는 릴레이의 제어 포트(`GET /usage`, `GET /events`, `GET /model-usage`, `POST /sync`, 회사 계정의 접속 토큰을 넘기는 `POST /managed`)만 씁니다. 보고 형식에도 토큰이 들어갈 칸이 없습니다. 리프레시 토큰이 PC 밖으로 나가는 경우는 서버에 넘길 때뿐입니다. 서버가 요청한 회사 계정(아래 "스스로 넘기기")이거나, 관리자가 `teamai cloud upload` 로 넘기는 계정입니다. `credentials.json` 에서는 그 밖의 것을 읽지 않습니다.

보고에는 계정과 모델마다 한 시간씩 합친 요청 수와 토큰 수(`modelUsage`)도 실립니다. 릴레이는 Claude `/v1/messages` 와 Codex `responses` 요청 가운데 2xx 로 끝나 끝까지 전달된 것을 끝난 시각의 시간에 셉니다. 토큰은 제공사 답에 실린 입력, 출력, 캐시 값이고, Codex 입력은 캐시 입력을 뺀 값입니다. 프롬프트, 답, 도구 이름, 경로, 주소는 남기지 않습니다. 줄은 설정 옆 `model-usage.json` 에 있다가, 서명된 답이 끝난 시간을 확인하면(`POST /model-usage/ack`) 지웁니다. 끝난 시간으로 보낸 시간에는 시계가 뒤로 가도 다시 세지 않고, 72시간이 지난 줄은 버립니다. 서버는 자기가 아는 소유 형태로 회사 계정의 줄만 저장합니다.

```bash
teamai setup --url https://teamai.example.com --server-key 0123456789abcdef0123 --announce ABCD-EFGH-JKMN-PQRS
teamai doctor           # 설치, 릴레이, 로그인, TeamAI Cloud 를 점검하고 문제마다 할 일을 한 줄로 알립니다
teamai doctor --fix     # 이어서 사람 없이 고칠 수 있는 것(처리 중인 요청이 없는 옛 빌드 중계, 없는 로그인 작업)을 고치고 다시 봅니다
teamai cloud link <등록 문자열> --url https://teamai.example.com
teamai cloud push       # 지금 보고를 한 번 보냅니다
teamai cloud status     # 등록이나 승인 상태, 마지막 보고, 장비 키와 서버 키의 지문, 받은 명령
teamai cloud run        # 1분마다 보고합니다. teamai supervise 도 같은 일을 합니다
teamai cloud unlink     # 이 컴퓨터의 등록 정보와 장비 키를 지웁니다
teamai cloud upload <계정>   # 관리자: 이 PC 에 로그인한 계정을 서버에 넘깁니다(코드는 프롬프트로 묻습니다)
```

- **회사 계정(서버 관리).** 회사 계정은 자동으로 들어옵니다. 팀원은 개인 계정만 `a`(대시보드) 나 `teamai login` 으로 넣습니다. 회사 계정의 리프레시 토큰은 서버가 갖고, 갱신도 서버만 합니다. 회전하는 리프레시 토큰을 둘이 갱신하면 서로를 끊기 때문입니다. `teamai supervise` 나 `teamai cloud run` 이 도는 동안 PC 는 5분마다 목록을 묻습니다(`POST logins/access`). 가진 토큰의 만료가 10분 안이면 더 일찍 묻고, 공급사가 토큰을 거절했으면 1분 안에 그 로그인의 판을 `stale` 로 적어 묻습니다. 1분 안에 두 번 묻지는 않습니다. 고정한 서버 키가 바로 그 요청에 서명한 응답만 받아들입니다. 목록이 정본입니다. 목록에 있는 계정은 들어오고, 같은 계정을 이 PC 에서 따로 로그인해 두었으면 그 줄을 서버 관리로 바꿉니다(리프레시 토큰은 지우고 이름, 우선순위, 켜짐은 둡니다). 목록에서 빠지거나 `drop` 에 적힌 서버 관리 계정은 토큰과 함께 지웁니다. 서명이 맞는 `login.drop` 명령이 가리킨 계정도 지웁니다. 릴레이는 이 계정을 갱신하지 않습니다. 접속 토큰이 만료되거나 거절될 때까지 쓰고, 그 뒤에는 서버의 다음 토큰이 올 때까지 쉬게 합니다. 응답이 없거나 서명이 없거나 거절이면 가진 것을 바꾸지 않습니다. 목록에 모양이 틀린 항목이 하나라도 있어도 같습니다. TeamAI Cloud 에 연결된 PC 는 계정이 하나도 없어도 릴레이를 띄우고 처음부터 Claude 와 Codex 포트를 엽니다. 그래서 아무 데도 로그인하지 않은 팀원도 회사 계정을 받습니다. 요청이 진행 중인 계정을 뺄 때는 그 요청만 마치고 새 요청은 받지 않습니다. 릴레이를 띄울 때는 릴레이 없이 지운 계정이 남긴 접속 토큰도 지웁니다. `teamai accounts`, `teamai usage`, 대시보드는 이 계정에 `server-managed` 를 붙이고, `teamai doctor` 는 개수를 세고 쓸 토큰이 없는 계정을 알립니다. `teamai cloud status` 는 마지막으로 물은 결과를 보입니다.
- **스스로 넘기기(offer).** 서명이 맞는 목록 응답에 `offer` 가 올 수 있습니다. 서버가 쓸 수 있는 로그인을 갖고 있지 않은 회사 계정 목록입니다(`[{accountId, provider, providerAccountId}]`). 이 칸이 없는 서버는 아무것도 요청하지 않은 것으로 봅니다. 이 PC 가 직접 로그인해 둔 계정이 그 안에 있으면 PC 가 스스로 넘깁니다. 제공사와 제공사 계정 id 가 같아야 하고, `teamai ownership` 으로 개인 계정이라고 표시하지 않았어야 하며, 이미 서버 관리 계정이 아니어야 합니다. 올리기와 같은 서명 요청을 쓰고, 코드 대신 `"auto": true` 와 서버의 `accountId` 를 보내고, 서버가 갱신하기 전에 누구의 로그인인지 확인하도록 지금 접근 토큰(`accessToken`)도 함께 보냅니다. 접근 토큰이 2분도 남지 않았으면 이번에는 보내지 않고, 중계가 갱신한 뒤 다음 요청 때 넘깁니다. 결과를 다루는 규칙도 아래 올리기와 같습니다. 거절되면 그 계정은 예전처럼 이 PC 가 갱신하고, 서버가 계속 요청하는 동안만 다음 번에 다시 넘깁니다. `offer` 에 모양이 틀린 항목이 하나라도 있으면 그 `offer` 는 통째로 무시합니다. 같은 응답의 목록은 그대로 반영합니다. 요청받지 않은 계정은 절대 보내지 않습니다. 넘긴 뒤에는 바로 목록을 다시 묻고, 이 PC 가 그 계정을 계속 쓸지는 그 목록이 정합니다. 계정을 넘기는 동안(결과를 몰라 멈춰 둔 동안도) `teamai ownership ... personal` 과 대시보드의 `m` 은 그 계정을 개인으로 바꾸지 않습니다. 넘기는 중에는(보통 몇 초, 길어야 5분) 그 계정 삭제를 거절하고, 그 공급사의 로그인과 가져오기는 넘기기가 끝날 때까지 기다렸다가 씁니다. 그래서 개인 계정이나 새 로그인을 offer 때문에 읽는 일이 없고, 새 로그인을 잃는 일도 없습니다. `teamai cloud status` 가 마지막 요청에서 몇 개를 넘겼는지와 마지막 거절 이유를 보입니다(`handed over 1 of 2 offered at ..., last not handed: 409 already_used`).
- **PC 에서 빼기(remove).** 서명이 맞는 목록 응답에 `remove` 가 올 수 있습니다. 관리자가 이 PC 에서 뺀 회사 계정 목록입니다(`[{accountId, provider, providerAccountId}]`). 이 칸이 없는 서버는 아무것도 빼지 않은 것으로 봅니다. 제공사와 제공사 계정 id 가 같은 이 PC 의 계정은 지웁니다. 서버가 넣은 계정이든 이 PC 에서 직접 로그인한 계정이든 같습니다. 중계가 `teamai accounts` 에서 지울 때와 같은 잠금 아래에서 지우고, 토큰도 디스크에서 지웁니다. 같은 응답의 목록에 그 계정이 있어도 받지 않습니다. `teamai ownership ... personal` 로 개인 계정이라고 표시한 계정은 지우지 않습니다. 넘기는 중이거나 중계가 토큰을 갱신하는 중인 계정은 다음 요청 때 다시 봅니다. 지운 계정은 다음 보고에서 빠지고, 서버는 그것을 보고 빼기를 끝냅니다. `remove` 에 모양이 틀린 항목이 하나라도 있으면 그 `remove` 는 통째로 무시합니다. 같은 응답의 목록과 `drop` 은 그대로 반영합니다. `teamai cloud status` 가 `removed by TeamAI Cloud: 1 (last ...)` 를 보이고, 마지막 응답이 개인 계정을 가리켰으면 `, kept as personal: 1` 을 붙입니다.
- **서버 계정 하나를 두 기록으로 가진 경우.** 서버가 자기 계정 행 둘을 하나로 합치면 제공사 계정 id 두 개가 서버 계정 하나를 가리킵니다. 두 id 로 각각 로그인을 받은 PC 는 그 계정을 서버 id 가 같은 두 기록으로 가집니다. 그러면 풀이 그 계정을 두 번 셉니다. PC 는 목록 응답을 반영하기 전에, 응답이 받는 서버 계정마다 기록 하나만 남깁니다. 응답이 그 서버 계정에 준 `providerAccountId` 와 cloud id 가 같은 기록을 남깁니다. 그런 기록이 없으면 지금 형식 키(계정 부분이 `org-…` 가 아닌 키)인 기록을 남깁니다. 그다음은 로그인 버전이 높은 기록, 그다음은 가장 새 기록입니다. 나머지는 도는 중계만 지우고, `remove` 와 같은 길로 지웁니다. 중계는 먼저 그 기록의 갱신을 멈추고 진행 중인 갱신이 끝나기를 기다립니다. 그다음 설정 잠금 아래에서 남길 기록이 아직 있는지, 서버 id 가 같은지, 둘 다 올리는 중이 아닌지 다시 확인한 뒤 지웁니다. 응답하는 중계가 없거나 이 동작을 모르는 오래된 중계면 지우지 않고 기다립니다. 응답이 `drop` 하거나 `remove` 로 뺀 서버 계정은 그 길로 처리합니다. 올리는 중이거나 넘기는 중인 기록은 지우지 않습니다. 이 PC 에서 직접 로그인한 기록은 서버 id 가 없어 보지 않습니다. 개인으로 표시한 기록도 지우지 않습니다. 응답의 토큰은 남길 기록에만 넣습니다. 그래서 지우지 않고 남은 기록은 자기 토큰과 개인 표시를 그대로 가집니다. `teamai cloud status` 가 `duplicate company logins removed: 1 (last ...)` 를 보이고, 마지막 응답에서 개인 표시 때문에 남긴 기록이 있으면 `, kept as personal: 1` 을 붙입니다.
- **옛 형식 키로 저장된 계정.** 키에 조직(Claude)이나 사용자(Codex)를 넣기 전에 저장한 로그인은 계정 id 하나로 저장돼 있습니다. TeamAI Cloud 는 지금 형식으로만 id 를 계산합니다. 그래서 수집기는 보고하기 전에, 신원을 알게 된 그런 기록을 지금 형식 키로 옮깁니다. Codex 는 토큰에 사용자가 적혀 있어 PC 안에서 읽고, Claude 는 저장된 접근 토큰으로 프로필을 묻습니다(계정마다 30분에 한 번까지, 그 때문에 갱신하지 않습니다. 만료된 토큰이면 중계가 갱신한 뒤 다시 묻습니다). 바뀌는 것은 키뿐이고 항목, 토큰, 설정, 순서, 개인 표시는 그대로입니다. 실행 중인 중계도 바로 따라옵니다. 같은 로그인이 두 형식으로 모두 저장돼 있으면 중계가 꺼져 있을 때만 하나로 합칩니다(토큰이 더 새 쪽을 남기고, 어느 쪽이든 개인 표시는 남깁니다). 사라질 기록에서 갱신이 끝나면 새 토큰을 잃기 때문입니다. 중계가 도는 동안에는 둘 다 그대로 두고 상태 줄에 셉니다. 키를 옮기기 전의 옛 형식 기록은 서버로 넘기지 않습니다. `teamai accounts` 는 그런 기록에 `(old key form: not handed to TeamAI Cloud until moved)`, 옮긴 기록에 `(key moved <날짜>)` 를 붙이고, `teamai cloud status` 는 `old-form keys  N moved to the current key, M waiting for identity` 줄을 보입니다. 예전 판의 가져오기가 ChatGPT 계정 대신 OpenAI 조직 id(`org-…`, codex-multi-auth 의 워크스페이스 id)로 키를 만든 Codex 기록도 옛 형식으로 봅니다. `org-…:user-…` 모양이어도, 앞선 실행이 옮김 표시를 남겼어도 같습니다. TeamAI Cloud 는 토큰의 ChatGPT 계정과 사용자로 키를 계산하므로 그런 기록을 맞추지 못했습니다(넘기기는 `account_mismatch` 로 거절됐고, 서버에는 계정이 하나 더 생겼습니다). 수집기는 저장된 접근 토큰에서 그 계정과 사용자를 PC 안에서 읽고(갱신하지 않습니다), 키와 로그인의 계정 id 를 함께 옮깁니다. 토큰에 ChatGPT 계정이 없거나 키와 다른 사용자가 적혀 있으면 기다립니다. 이 옮기기는 도는 중계가 직접 합니다. 중계는 로그인 파일을 메모리에서 다시 쓰므로, 자기 저장과 같은 차례에서 그때의 파일을 읽어 id 만 고칩니다. 응답하는 중계가 없거나 옛 판 중계면 기다립니다. 고친 키를 이미 서버 관리 계정이 쓰고 있으면, 옛 기록은 같은 로그인이 두 번 저장된 것입니다. 이때는 도는 중계가 `remove` 와 같은 길로 지웁니다. 중계는 먼저 그 기록의 갱신을 멈추고 진행 중인 갱신이 끝나기를 기다립니다. 그다음 설정 잠금 아래에서 서버 사본이 아직 있는지 다시 확인한 뒤 지웁니다. 넘기기가 진행 중이면 다음으로 미룹니다. 응답하는 중계가 없으면 지우지 않고 기다립니다. 상태 줄에는 `, N removed as a copy of a server-managed account` 가 붙습니다. 이 PC 에서 개인으로 표시한 기록은 지우지 않고, 상태에 `old-form keys  N kept because marked personal here: ...` 줄을 보입니다. Codex 가져오기는 토큰에 적힌 계정을 씁니다. 토큰에 계정이 없을 때만 파일의 워크스페이스 id 나 계정 id 를 씁니다.
- **계정 넘기기(`teamai cloud upload <계정>`).** 관리자가 대시보드에서 그 계정과 이 PC 에 쓸 한 번짜리 코드(`tlu_...`, 10분, 한 번)를 받고, 그 계정에 로그인한 PC 에서 이 명령을 실행합니다. 코드는 프롬프트로 묻습니다. 명령줄로 받지 않습니다(셸 기록과 프로세스 목록에 남기 때문입니다). 릴레이가 먼저 그 계정의 갱신을 멈추고 진행 중인 갱신을 저장합니다. 그다음 코드와 그 계정의 리프레시 토큰을 서명한 요청 하나로 보냅니다(접속 토큰은 보내지 않습니다). 서버가 그 토큰으로 한 번 갱신하고 계정을 확인하므로, 이 PC 에 남은 토큰은 곧 무효가 됩니다. 서명이 맞는 `200` 이면 여기의 리프레시 토큰을 지우고 서버 관리 계정으로 바꾼 뒤 바로 토큰을 묻습니다. 서버가 토큰을 쓰기 전에 거절하면(서명이 맞는 `403`, `409`, 또는 `400`, `401`, `404`, `410`, `429`, `503`) 그 계정은 예전처럼 이 PC 가 갱신하고, 까닭을 한국어로 알립니다(코드가 틀림, 이미 씀, 시간 지남, 다른 PC 의 코드, 이 PC 소유자가 아님, 회사 계정이 아님, 공급사가 로그인을 거절함, 다른 계정, 서버가 바쁨). 그 밖의 결과(응답 없음, 서명 없는 `200`, `502`)는 서버가 이미 토큰을 갱신했을 수 있습니다. 여기서도 쓴 토큰으로 갱신하면 서버의 로그인을 끊을 수 있어서, 그 계정의 갱신을 멈춰 둡니다. 서버 목록에 나오면 서버 관리 계정으로 바뀌고, 다시 올리기가 성공하거나 다시 로그인하면 풀립니다. `teamai doctor` 가 멈춰 둔 계정을 알립니다. 에이전트는 코드를 만들 수 없습니다. 사용자가 요청할 때만 실행합니다.

- **팀원 PC 는 스스로 알립니다 (`teamai setup`).** 팀원은 등록 코드를 받지 않습니다. 관리자가 대시보드에서 설치 한 줄을 보고 팀에 한 번 알립니다. 이 줄은 사람마다 같습니다. 줄에는 서버 주소, 서버 명령 키의 지문, 팀 공용 알림용 값이 들어 있습니다. 알림용 값은 관리자가 연 뒤 7일 동안만 새 대기 줄을 만듭니다. `setup` 은 세 값의 모양과 설치 상태를 먼저 봅니다. 그다음 그 서버에 쓸 장비 키를 만들고 PC 를 알립니다. 알리는 값은 공개 키, 수집기 판, 설치 한 줄의 지문과 알림용 값, 그리고 아래의 식별값입니다. 다시 실행해도 같은 키를 씁니다. 그래서 대기 줄이 늘지 않습니다. 새 키는 `teamai cloud unlink` 뒤에만 만들고, 다른 서버로 옮길 때도 먼저 `unlink` 를 실행합니다. `setup` 은 장비 키 지문을 보여 줍니다. 이 지문을 관리자에게 알리면 관리자가 대기 줄의 지문과 맞춰 본 뒤 승인합니다. `setup` 은 10분 동안 1분마다 승인을 묻습니다. 승인은 세 가지가 맞을 때만 받아들입니다. 승인에 실린 서버 키의 지문이 설치 한 줄의 지문과 같아야 합니다. 그 키로 응답 서명이 맞아야 합니다. 서명이 이 요청을 가리켜야 합니다. 그때 장비 식별자와 서버 키를 저장하고 알림용 값을 지운 뒤 같은 키로 보고를 시작합니다. 첫 보고는 바로 보냅니다. 승인 전에는 계정, 사용량, 사건을 보내지 않습니다. 10분 안에 승인되지 않으면 `teamai supervise` 나 `teamai cloud run` 이 도는 동안 계속 묻습니다. 보통은 10분마다 묻고, 7일이 지나면 1시간마다, 거절(403)이나 해제(410)를 받으면 하루에 한 번 묻습니다. 함께 도는 `teamai supervise` 나 `teamai doctor` 가 승인을 먼저 받아 저장하면, `setup` 은 저장된 연결을 읽고 승인으로 끝냅니다. 이미 연결된 PC 에서 실행하면 그 사실을 알리고, 식별값을 다시 알리고, 보고를 바로 한 번 보냅니다. 관리자가 대시보드에서 이 PC 를 해제했으면 같은 설치 한 줄만 다시 실행하면 됩니다. 다시 알린 결과가 해제(410)이고 바로 보낸 보고도 410 이며, 줄의 `--url` 과 `--server-key` 가 저장된 값과 같으면 `setup` 은 예전 등록을 옆에 옮겨 두고, 같은 실행 안에서 새 키로 다시 알려 새 PC 처럼 승인을 기다립니다. 이때 `서버에서 이 PC 의 장비 등록이 해제돼 있어, 예전 등록을 지우지 않고 teamai-cloud.released-<시각>.json 로 옮겨 둔 뒤 같은 설치 한 줄로 다시 알립니다.` 를 보입니다. 410 에는 서명이 없으므로 아무것도 지우지 않습니다. 그 파일은 예전 `teamai-cloud.json` 그대로입니다(장비 키, 보낼 사건과 결과). 새 키는 그 실행 안에서 고정한 서버 키가 서명한 승인을 받을 때만 예전 등록을 대신합니다. 10분이 지나도 승인되지 않거나, 거절되거나, Ctrl-C 로 멈추면 예전 등록을 제자리로 되돌립니다(`이번 실행에서 승인을 받지 못해 예전 등록을 제자리로 되돌렸습니다…`). 그래서 중간의 무언가가 410 을 답하다 멈춰도 PC 가 연결을 잃은 채로 남지 않습니다. 옮기기 전에 무엇을 어디로 옮기는지 먼저 적어 둡니다(`teamai-cloud.healing.json`). 그래서 기다리는 동안 `setup` 이 강제로 끝나거나 PC 가 다시 켜져도, 다음에 `setup` 이나 보고 루프(`teamai supervise`, `teamai cloud run`)가 돌 때 멈춘 단계부터 같은 방법으로 되돌립니다. `teamai cloud unlink` 를 실행하면 그 기록이 끝나고 기다리던 새 키도 지우므로, 옆에 옮긴 예전 등록은 되돌아오지 않습니다. 이때 새 키는 `teamai-cloud.waiting.json` 에 두고, 관리자가 승인한 뒤 같은 줄을 다시 실행하면 세 번째 키를 만들지 않고 그 키로 연결합니다. 한 번 실행에 한 번만 하고, 파일에 물어본 그 등록이 그대로 있을 때만 합니다. 서버에 닿지 못했거나, 서버가 보고를 아직 받거나, 서버나 서버 키가 다르면 아무것도 옮기지 않습니다. 거기서 보고가 실패해도 `setup` 은 실패로 끝나지 않고, 다시 보낼 명령(`teamai cloud push`)을 알려 줍니다. 마지막으로 보고가 이어지는지 알려 줍니다. 1분마다 가는 보고는 `teamai supervise` 나 `teamai cloud run` 이 도는 동안에만 갑니다(`cloud run` 은 도는 동안 `$TEAMAI_HOME/cloud-run/<pid>.json` 에 자신을 적습니다). `teamai start` 가 띄우는 릴레이는 보고하지 않습니다. Linux 에서는 둘 다 돌고 있지 않으면 실행할 명령을 알려 주고, 스스로 띄우지는 않습니다. Windows 와 macOS 에서는 PC 가 연결되면(이미 연결돼 있었어도) `setup` 이 먼저 `teamai autostart on` 을 실행합니다. 로그인 작업을 등록하거나 로그인 항목을 써서 불러오고, supervise 를 띄운 뒤(이미 도는 릴레이는 그대로 둡니다) 한 줄로 알립니다([Windows 에서 로그인할 때 띄우기](#windows-에서-로그인할-때-띄우기-teamai-autostart), [macOS 에서 로그인할 때 띄우기](#macos-에서-로그인할-때-띄우기-teamai-autostart)). `--no-autostart` 를 붙이면 건너뜁니다.
- **식별값.** PC 이름(호스트 이름), OS 의 종류와 판, 기기에 박힌 MAC 주소를 알립니다. PC 이름은 서버의 이름 규칙에 맞을 때만 보내고 아니면 비웁니다. MAC 주소는 유선과 무선을 번갈아 4개까지 보냅니다. macOS 는 `networksetup -listallhardwareports` 에서 읽습니다. Wi-Fi 가 개인 주소를 쓰는 동안에도 포트의 원래 주소가 나옵니다. Linux 는 `/sys/class/net` 에서 장치가 붙은 인터페이스만 읽습니다. `ip -j link` 의 원래 주소를 쓰고, 그것이 없으면 커널이 카드의 원래 주소라고 표시한 경우(`addr_assign_type` 0)에만 지금 주소를 씁니다. Windows 는 `Get-NetAdapter -Physical` 의 PermanentAddress 를 읽습니다. 어댑터가 지금 쓰는 주소를 원래 주소 대신 보내지 않습니다. 원래 주소를 읽지 못한 어댑터는 뺍니다. Wi-Fi 의 개인 주소와 무작위 주소, 가상 어댑터, 브리지, VPN 의 주소는 빼고 보냅니다. 읽지 못한 값은 비워 보내고, 대시보드는 미측정으로 보입니다. 이 값들은 관리자가 보는 표시일 뿐이고 무엇도 증명하지 않습니다. 승인 뒤에는 값이 바뀌었을 때(하루에 한 번 확인) 다시 알리고, `setup` 이나 `doctor` 를 실행할 때도 알립니다. PC 에는 마지막으로 보낸 값의 해시만 남기고 값 자체는 남기지 않습니다.
- **서명 없는 응답.** 서버가 서명하는 응답은 승인 하나뿐입니다. 대기(202), 거절(403), 해제(410), 상한(429, 503)으로는 아무것도 저장하거나 지우지 않고 다음에 묻는 때만 바꿉니다. 403 이나 410 을 받아도 키를 지우지 않습니다. 키를 지우는 것은 서명이 맞는 정리 명령과 사람이 실행한 `teamai cloud unlink` 뿐입니다(위의 `setup` 은 옆에 옮겨 두기만 합니다). `Retry-After` 는 1시간까지만 따릅니다. 값이 없거나 읽을 수 없거나 1시간보다 길면 보통 간격으로 묻습니다. 묻는 간격마다 무작위로 0~30% 를 더 기다려서, 함께 막혔던 PC 들이 한꺼번에 돌아오지 않게 합니다. 400 이 식별값 셋(PC 이름, OS, MAC 주소) 가운데 어느 칸을 적으면 그 값만 비워 한 번 더 보내고, 다음에는 원래 값을 다시 보냅니다. 서버는 OS 를 두 칸(종류와 판)으로 적는데, 어느 칸이든 OS 전체를 비웁니다. 식별값 밖의 칸을 적은 400 은 따르지 않습니다.
- **`teamai doctor`.** 점검마다 한 줄을 씁니다. 줄 앞에는 `[정상]`, `[안내]`, `[대기]`, `[문제]` 가운데 하나가 붙고, 문제에는 고칠 명령이 붙습니다. 설치(Node 20 이상, `config.json`, PATH 의 `teamai`), 업데이트(`choa712/team-ai` `main` 에 새 커밋이 있는지, 빌드가 받아 둔 커밋과 같은지), 릴레이(실행과 응답), 로그인(다시 로그인할 계정, 캡처처럼 가린 주소로 보입니다), TeamAI Cloud 를 봅니다. 연결된 PC 에서 보고를 보내는 프로세스(`teamai supervise` 나 `teamai cloud run`)가 돌고 있지 않으면 문제로 알리고, 보고를 보내는 명령을 붙입니다. Windows 에서는 로그인 작업이 없거나 작업 스케줄러에서 꺼 둔 연결된 PC 도 문제로 알리고 `teamai autostart on` 을 붙입니다. 작업이 있는지는 묻기만 합니다(`schtasks /Query`). macOS 에서는 `~/Library/LaunchAgents/com.teamai.proxy.plist` 가 없거나, 읽을 수 없거나, 중간에 잘렸거나, `launchctl disable` 로 꺼 둔 연결된 Mac 을 문제로 알립니다. 승인을 기다리는 PC 는 서버에 바로 묻고, 결과를 기획의 일곱 가지(대기, 거절됨, 가득 참, 출처 상한, 바쁨, 거부, 해제됨) 가운데 하나로 알립니다. 거부(401)이면 서버 응답의 `Date` 로 이 컴퓨터의 시계를 먼저 봅니다. 연결된 PC 는 식별값을 다시 알립니다. 마지막 보고 시도와 서버가 받아들인 마지막 보고를 따로 봅니다. 그래서 1분마다 거절되는 보고(`state-refused`, `stale-seq`, `refused` 등)는 원인과 함께 문제로 알리고, 시도가 방금이어도 10분 동안 받아들여진 보고가 없으면 문제로 알립니다. 토큰, 키, 계정 주소 원문, MAC 주소는 출력하지 않습니다. 식별값은 개수만 보이고 장비 키는 지문만 보입니다. 문제가 하나라도 있으면 종료 코드 1 로 끝납니다. `teamai doctor` 는 아무것도 바꾸지 않습니다. `teamai doctor --fix` 는 이어서 사람 없이 할 수 있는 것을 고치고 다시 봅니다. 다른 빌드로 도는 중계와 supervise 는 `teamai update` 와 같은 방식으로 다시 시작합니다. 중계가 처리 중인 요청도 진행 중인 토큰 갱신도 없다고 스스로 답할 때만, 그리고 로그인 항목이나 로그인 작업이 다시 띄우는 것만 다시 시작합니다. 감시하는 것이 없는 중계는 그대로 두고 이름만 알립니다. 그 위에 열린 세션이 다음 요청에서 중계를 찾지 못하기 때문입니다. 연결된 Windows PC 에 로그인 작업이 없거나 연결된 Mac 에 로그인 항목이 없으면 등록하고 실행합니다(`teamai autostart on`). 이미 불러온 로그인 항목은 바꾸지 않습니다. 작업 스케줄러에서 직접 꺼 둔 작업은 켜지 않습니다. 줄마다 `[고침]`(고쳤습니다), `[그대로]`(두었고 까닭을 적습니다), `[할 일]`(사람이 할 일) 가운데 하나가 붙습니다. 서버가 해제한 PC 에는 다시 실행할 설치 한 줄을 `[할 일]` 로 알립니다. 알림용 값은 승인되면 지우므로 doctor 는 스스로 다시 알리지 못합니다. 고친 뒤에도 문제가 남으면 종료 코드 1 로 끝납니다.
- **등록 코드로 등록.** 관리자가 대시보드에서 한 번 쓰는 등록 문자열을 냅니다. 15분 동안 유효합니다. `link`는 Ed25519 장비 키를 만들고, 코드와 키를 함께 가졌다는 것을 증명합니다. 받은 서버 명령 키는 지문이 등록 문자열의 지문과 같을 때만 고정합니다. `status`는 대시보드가 새 장비 옆에 보이는 것과 같은 장비 키 지문을 보입니다. `--url`은 `https://`여야 합니다. 같은 컴퓨터의 서버를 먼저 시험할 수 있도록 `127.0.0.1`, `::1`, `localhost`에만 `http://`를 허용합니다. 모든 서명이 서버의 공개 주소(대시보드 주소)를 담으므로 그 주소를 씁니다. 이 길은 서버 장비와 `teamai setup` 을 쓰지 않는 장비에 씁니다. 승인을 기다리는 PC 에서 코드를 쓰면 기다리던 키로 등록합니다.
- **보고에 담기는 것.** Claude와 Codex 계정마다 제공자와 TeamAI 계정 키로 만든 식별자를 보냅니다. 같은 계정은 두 장비에서 같은 식별자가 되고, 한 Codex 워크스페이스의 두 사람은 다른 식별자가 됩니다. 그 밖에 `teamai usage --json` 이 보이는 것을 보냅니다. 계정 주소, 켜짐, 우선순위(고정이면 `0`), Fable 전용, 소유 형태, 요금제, 사용량 창, 마지막으로 잰 시각과 읽기에 실패한 이유, 한도 초기화 티켓, 오류 종류, 쉬는 시간과 그 이유, 사용 가능 여부입니다. 회사 계정의 주소는 가리지 않습니다. 대시보드는 관리자만 봅니다. 개인 계정으로 표시한 계정은 캡처처럼 가린 주소로 보내고, 그 계정의 오류와 이유 문구에 든 주소도 가립니다. 키처럼 보이거나 254자(가린 주소는 128자)를 넘거나 제어 문자가 든 이름은 빼고 보냅니다. Codex 창은 길이로 이름을 붙입니다(`5h`, `7d`). 토큰 만료와 마지막 로그인 시각, 아직 확인받지 못한 사건, 명령 결과도 담습니다. Grok 계정은 보내지 않습니다.
- **예전 릴레이.** 릴레이가 없거나 `GET /usage`가 없는 예전 릴레이면 `teamai usage`처럼 `config.json`과 `state.json`으로 보고를 만듭니다. 이때 토큰 만료 시각과 사건은 뺍니다. `POST /sync`가 없는 예전 릴레이에는 다시 재기(`/probe`, 대시보드의 `R`)로 차단을 적용합니다.
- **명령.** `account.disable`, `account.enable`, `login.drop`(서버 관리 계정과 그 토큰을 바로 지웁니다. 다른 계정은 그대로 둡니다), `logins.sync`(대시보드의 "기기 반영"입니다. 5분을 기다리지 않고 명령을 처리한 바로 뒤에 목록과 offer 를 묻습니다. 서명이 맞는 목록을 받아 모든 항목을 반영했으면 `done`, 아니면 `failed` 로 알립니다), 그리고 관리자가 장비를 해제한 뒤 서버가 보내는 정리 명령만 수행합니다. 켜고 끄기는 `teamai disable/enable`과 똑같이 `enabled`를 바꾸고, 돌고 있는 릴레이가 바로 반영하게 합니다. 명령마다 이 장비 앞으로 된 서버 서명이 맞아야 하고, 만료되지 않았어야 하며, 그 계정에서 마지막으로 수행한 번호보다 커야 합니다. 어긋나면 거부하고 정해진 이유 코드로 알립니다. 그 밖의 명령은 실행하지 않습니다. 변경은 명령이 만료되기 전에만 씁니다. 릴레이가 반영하지 않으면 보고할 때마다 다시 묻고, 명령이 만료된 뒤에야 `failed`로 알립니다. 같은 계정에 더 새 명령이 오면 아직 진행 중인 앞 명령은 `stale`로 끝냅니다. 진행 중인 명령은 `status`에 나옵니다.
- **파일.** `$TEAMAI_HOME/teamai-cloud.json`(권한 `0600`)에 장비 키, 고정한 서버 키, 보고와 사건 번호, 보낼 줄이 있습니다. 승인을 기다리는 동안에는 설치 한 줄의 알림용 값과 지문, 다음에 물을 때도 들어 있습니다. 사건과 결과는 서명이 맞는 응답이 확인한 뒤에만 지웁니다. 그래서 서버가 내려가 있어도 잃지 않습니다. `unlink`는 이 파일을 지웁니다. 대시보드의 장비는 대시보드에서 해제할 때까지 남습니다. Windows 로그인 작업은 남깁니다. 그 작업이 띄우는 supervise 가 릴레이도 돌리기 때문입니다(지우려면 `teamai autostart off`).

아직 없는 것: 차단, 해제, `login.drop` 수행을 넘어서는 정책 동기화, 갱신 순회에서 꺼진 계정 빼기, 장비 키를 macOS 키체인이나 Windows DPAPI에 두기입니다. 지금은 `credentials.json`처럼 `0600` 파일에 둡니다.

## 설정

설정과 자격증명은 `$TEAMAI_HOME`에 저장되며, 없으면 `$XDG_CONFIG_HOME/teamai`, 그다음 `~/.config/teamai` 순으로 결정됩니다. 프록시는 `127.0.0.1`에 바인딩하며 생성된 로컬 클라이언트 토큰을 요구합니다.

`config.json`은 첫 실행 시 다음 기본값으로 생성됩니다.

| 키 | 기본값 | 의미 |
| --- | --- | --- |
| `proxy.host` | `127.0.0.1` | 바인드 주소. 설계상 루프백 전용. |
| `proxy.claudePort` | `3456` | Claude 릴레이 포트. |
| `proxy.codexPort` | `3457` | Codex 릴레이 포트. |
| `proxy.grokPort` | `3458` | Grok 릴레이 포트. 선택 사항이며, 이 키가 없는 이전 설정은 기본값을 씁니다. |
| `proxy.controlPort` | `3556` | TUI, `teamai usage`, TeamAI Cloud 수집기가 통신하는 제어 채널(`/probe`, `GET /usage`, `GET /events`, `GET /model-usage`, `POST /sync`). |
| `proxy.clientToken` | 자동 생성 | 릴레이되는 모든 클라이언트가 보내야 하는 로컬 토큰. |
| `switchThreshold` | `0.98` | 이 사용률을 넘으면 해당 계정을 더 이상 선택하지 않음. |
| `warmupIntervalMs` | `300000` | 백그라운드 재측정 주기. `0`이면 비활성화. |
| `maxConcurrentPerAccount` | `16` | 계정당 동시 처리 요청 수. `0`이면 무제한. |
| `fableReserveThreshold` | `0.8` | 이 값 이상으로 Fable 창을 쓴 계정을 비-Fable 요청에 우선 배정. `1`이면 모델 인식 라우팅 비활성화. |
| `display.hidden` | — | 선택. `v` 메뉴에서 끈 대시보드 항목, 예: `["section:codex", "activity"]`. 표시 전용. |
| `proxy.legacyPorts` | — | 선택. 프로바이더별로 계속 응답할 추가 포트 — 예: `{ "claude": [3400] }`. |

다른 프로세스가 포트를 이미 점유하고 있다면 포트를 바꾸세요. 기동 실패의 가장 흔한 원인이며, 이유는 `server-start.log`에 남습니다.

클라이언트는 기동 시점에 베이스 URL을 전달받고 이후에는 재지정할 수 없으므로, `config.json`에서 포트를 옮기면 이미 열려 있던 모든 세션이 connection refused로 끊길 수 있습니다. 그래서 릴레이는 내장 기본 포트와 사용자가 나열한 `proxy.legacyPorts`에도 함께 응답해, 포트를 바꿔도 열린 세션이 살아 있게 합니다. 다른 프로세스가 이미 점유한 레거시 포트는 메인 포트에 영향을 주지 않고 건너뛰며, 기동 이후 발생한 소켓 오류는 릴레이를 죽이지 않고 로그로만 남깁니다.

## 범위와 준수 사항

0.1 버전은 구독 OAuth 계정, 래퍼로 실행한 CLI 세션, 명시적으로 바인딩한 Codex App을 대상으로 합니다. 공개 OpenAI 호환 API를 제공하지 않고, Claude 요청을 Codex 요청으로 변환하지 않으며, Codex App 자체를 설치·실행하지 않고, 서로 다른 사람의 자격증명을 함께 묶지 않습니다. 제공자의 약관과 정책 준수 책임은 사용자에게 있습니다. 프로덕션·상업용 API 워크로드에는 제공자의 공식 API 과금 체계를 쓰세요.

**Gemini / Antigravity는 의도적으로 지원하지 않습니다.** 모든 공급자의 약관이 여러 구독 계정을 돌려 쓰며 사용 한도를 우회하는 것을 통상적인 사용 밖으로 보지만, 실제로 집행하는 곳은 Google입니다. Antigravity FAQ는 "계정 로테이션 자동화"를 개인 요금제에서 지원하지 않는다고 명시하고, 약관은 서드파티 소프트웨어를 통한 Antigravity 접근을 정지 사유로 정하고 있으며, Antigravity·Gemini CLI 로그인을 묶어 쓰는 오픈소스 도구들에서는 2026년 내내 계정이 무더기로 정지됐다는 보고가 이어졌습니다(재위반 시 영구 정지). 또한 Antigravity CLI에는 문서화된 엔드포인트 변경 방법이 없고 개인 계정 로그인을 OS 키체인에만 두기 때문에, 묶어 쓰려면 TeamAI가 Google 토큰을 직접 보관해야 합니다. Google이 서드파티 도구용으로 안내하는 방법은 AI Studio 또는 Vertex API 키인데, 이는 구독 계정 풀이 아니라 사용량 기반 과금이라 TeamAI의 범위 밖입니다.

## 개발

```bash
npm run typecheck
npm test
npm run lint
```

파생 저작물 관련은 [NOTICE](NOTICE), 로컬 보안 모델은 [SECURITY.md](SECURITY.md)를 참고하세요.

> Translation update pending: see the canonical English README for nested Codex relay configuration inheritance.

<!-- transient-recovery-2026-09-22 -->
일시적인 상위 서버 오류는 원래 HTTP 상태·본문·Retry-After를 유지합니다. 계정 전환 후 최대 2회 재시도하며, 대기는 회당 10초·합계 20초 이내입니다. 더 긴 대기는 클라이언트에 전달하고 성공한 스트림은 재실행하지 않습니다. 중복 재시도를 막기 위해 Codex HTTP 재시도는 계속 비활성화합니다. 빌드 후 릴레이를 재시작해야 적용됩니다.
