# Stream Deck 플러그인 Dev Toolkit

터미널에서 AI 에이전트와 작업할 때 자주 쓰는 기능을 모은 개인용 플러그인입니다. 네트워크 요청은 다섯 가지뿐입니다. Codex 사용량은 로컬 인증 정보로 조회하고, **Service Status**에 직접 입력한 주소는 인증 정보 없이 확인하며, **Next Event**는 입력한 비공개 주소들에서 Google 캘린더 일정을 내려받습니다. **Pull Requests**는 `gh` 명령으로 GitHub을 조회하고, 주소를 입력했다면 Git에 저장된 로그인 정보로 Forgejo 서버도 조회합니다. 나머지 데이터는 컴퓨터에 저장된 파일이나 로컬 명령으로 읽습니다.

| 액션 | 키에 표시하는 정보 |
| --- | --- |
| **Weekly Limit** | Claude Code 또는 Codex CLI의 주간 한도 중 사용한 비율 |
| **System Monitor** | Windows의 CPU, RAM, 디스크, 네트워크와 NVIDIA GPU의 사용률, 메모리, 소비 전력 |
| **HC Agent Status** | 작업 중이거나 입력을 기다리는 HC 에이전트 수 |
| **Break Timer** | 남은 작업 시간과 휴식 안내 |
| **Service Status** | 웹 서비스 최대 3개의 응답 여부와 응답 시간 |
| **Next Event** | 오늘 Google 캘린더(여러 개 가능)에 남은 일정 중 다음 일정과 남은 시간 |
| **Pull Requests** | GitHub과 Forgejo에서 내 처리를 기다리는 PR 수와 CI 실패·실행 건수 |

## Windows에서 System Monitor 사용하기

**System Monitor**는 Windows 전용이며 macOS에서는 보이지 않습니다. Property Inspector의 **Metric**에서 CPU 사용률, GPU 사용률, RAM 사용량, 디스크 사용량, 네트워크 전송 속도, GPU 메모리, GPU 소비 전력 중 하나를 선택하세요. **GPU index**로 NVIDIA GPU를 지정하고 **Drive**로 특정 드라이브나 전체 고정 드라이브(`All fixed drives`)를 선택할 수 있습니다.

키에는 항목 이름과 측정값, 게이지가 표시됩니다. 카운터가 없거나 측정값이 유효하지 않으면 `--`로 표시하고 게이지를 비워 둡니다. **Refresh**에서 갱신 주기를 10초에서 120초 사이로 선택할 수 있습니다. 기본값은 15초이며 절전 모드에서 깨어나면 다시 측정합니다. 키를 눌러도 갱신되지는 않습니다.

Stream Deck+에서는 다이얼을 돌려 항목을 바꿀 수 있습니다. 다이얼을 누르거나 터치 스트립을 탭하면 즉시 다시 측정합니다.

CPU 사용률, RAM, 디스크, 네트워크 정보는 PowerShell로 Windows의 로컬 CIM 클래스에서 읽습니다. NVIDIA GPU 정보는 드라이버에 포함된 다음 명령으로 조회합니다. Stream Deck의 `PATH`에서 `nvidia-smi.exe`를 찾을 수 없으면 GPU 측정값은 `--`로 표시됩니다.

```text
nvidia-smi.exe --query-gpu=index,utilization.gpu,temperature.gpu,memory.used,memory.total,power.draw --format=csv,noheader,nounits
```

두 명령의 제한 시간은 각각 30초입니다. 한쪽이 응답하지 않아도 다른 쪽에서 읽은 값은 표시합니다.

CPU와 GPU 사용률 키에는 온도도 표시됩니다. 배경은 60°C 미만이면 녹색, 60°C 이상 80°C 미만이면 주황색, 80°C 이상이면 빨간색입니다. CPU 온도는 실행 중인 LibreHardwareMonitor나 OpenHardwareMonitor에서 패키지 온도 또는 코어 평균 온도를 읽습니다. 둘 다 얻지 못하면 ACPI 열 영역의 온도를 사용합니다. 이 값은 컴퓨터 내부의 전반적인 열 상태를 나타내므로 CPU 패키지 온도와 다를 수 있습니다.

## Weekly Limit의 사용량 출처

| 도구 | 사용량을 읽는 곳 | 측정 시점 |
| --- | --- | --- |
| Codex CLI | `~/.codex/auth.json`으로 인증해 `GET https://chatgpt.com/backend-api/wham/usage` 호출 | 마지막으로 조회에 성공한 시점. 조회할 수 없으면 로컬 세션에 남은 마지막 유효 기록 |
| Claude Code | `scripts/statusline-usage-snapshot.sh`가 저장한 `~/.claude/ai-usage/claude.json` 또는 **Claude directory** 아래의 같은 파일. 기본 설정에서는 Herdr 기록도 확인 | 상태 줄에 유효한 주간 사용률이 마지막으로 전달된 시점 |

Codex를 실행하지 않을 때도 키는 사용량을 조회합니다. 여러 키가 응답을 공유하며 요청 간격은 최소 1분입니다. 같은 응답을 다시 표시해도 측정 시각은 바뀌지 않습니다. 요청이 실패하면 재시도 간격이 최대 15분까지 늘어납니다.

액세스 토큰은 보통 열흘 정도 유효합니다. 만료되면 요청을 건너뛰고 로컬 기록을 사용합니다. `codex`를 실행해 CLI가 인증 정보를 갱신하면 다시 조회할 수 있습니다. 회사나 학교에서 프록시를 쓴다면 Stream Deck 프로세스에 `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY`를 설정하세요. 플러그인은 undici의 `EnvHttpProxyAgent`로 이 설정을 읽으므로 `NODE_USE_ENV_PROXY=1`을 따로 지정할 필요가 없습니다.

로컬 기록은 `~/.codex/sessions/**/rollout-*.jsonl`의 `token_count` 이벤트에서 `rate_limits`를 읽습니다. API와 로컬 기록 모두 하루 이상인 한도 중 7일(10,080분)에 가장 가까운 기간을 선택합니다. API가 응답해도 소진 시점을 예측하려고 로컬 기록을 읽습니다. API에 초기화 시각이 없으면 측정 당시의 로컬 기록에서 보충합니다.

Claude Code는 상태 줄 명령의 표준 입력으로 사용률을 보냅니다. 래퍼 스크립트는 주간 사용률이 0~100 사이의 숫자일 때만 파일을 갱신하고 원래 입력은 그대로 claude-hud에 전달합니다. 유효한 기록이 하나도 없으면 키에 `no data`가 표시됩니다.

### Claude Code 계정별로 `CLAUDE_CONFIG_DIR` 설정하기

래퍼는 `$CLAUDE_CONFIG_DIR/ai-usage`에 파일을 저장합니다. 변수를 설정하지 않으면 `~/.claude/ai-usage`를 씁니다. Stream Deck 앱에는 셸 환경 변수가 전달되지 않을 수 있으므로 키의 **Claude directory**에 `CLAUDE_CONFIG_DIR`과 같은 경로를 입력하세요. 끝에 `ai-usage`를 붙이지 마세요.

절대 경로나 `~`로 시작하는 경로를 쓸 수 있습니다. Windows에서는 Git Bash 형식인 `/c/Users/me/.claude-work` 대신 `C:\Users\me\.claude-work`를 입력하세요.

경로를 비워 두면 기본 폴더의 기록과 Herdr가 저장한 기록 중 더 최근 값을 표시합니다. Herdr 파일은 기본적으로 `~/.config/herdr-app/data/account-usage-claude.json`에 있으며 `HERDR_APP_HOME`을 설정하면 그 아래의 `data/account-usage-claude.json`을 읽습니다.

Herdr 기록에는 계정 정보가 없어 경로를 직접 지정한 키는 해당 폴더만 읽습니다. 계정 두 개를 쓴다면 두 키 모두 경로를 지정하세요. 기본 계정에는 `~/.claude`를 입력하면 됩니다.

## 주간 한도 소진 시점 예측

키 아래의 `in 3d 12h`는 한도가 초기화되기까지 남은 시간입니다. 현재 속도로 초기화 전에 한도를 다 쓸 것으로 예상될 때만 빨간색으로 `out in 4h 20m`처럼 소진까지 남은 시간을 표시합니다.

측정한 지 6시간이 넘었거나 기록에 적힌 초기화 시각이 지나면 숫자가 흐려지고 주황색 점이 나타납니다. 아래에는 `4d 14h ago`처럼 측정 후 지난 시간을 주황색으로 표시합니다.

예측에는 현재 한도 기간의 기록만 씁니다. 기록에 남은 초기화 시각과 사용률이 떨어진 지점을 기준으로 이전 기간을 제외합니다. 측정 간격이 총 10분 이상이고 사용률이 0.5%포인트 이상 올라야 예측합니다.

- **Codex CLI**는 별도 설정 없이 최근 세션 파일 최대 12개의 끝부분에서 기록을 읽습니다. 최대 12시간 전까지의 기록으로 소비 속도를 구하고 API에서 현재 사용률을 얻으면 그 값부터 계산합니다.
- **Claude Code** 래퍼는 사용률이 바뀔 때마다 `claude-history.jsonl`에 한 줄을 추가합니다. 500줄을 넘으면 최근 300줄만 남깁니다. 초기화 시각을 알 수 없어도 최신 측정값보다 7일 이상 오래된 기록은 제외합니다.

## 설치

Stream Deck 7.1 이상과 Windows 10 이상 또는 macOS 12 이상이 필요합니다. 빌드에는 CI와 같은 Node.js 24와 npm을 권장합니다. 저장소 루트에서 다음 명령을 실행하세요.

```bash
npm ci
npm run build
npx streamdeck link com.kadragon.aiusage.sdPlugin
```

Claude Code의 사용량을 직접 기록하려면 Bash와 `jq`를 준비하고 `~/.claude/settings.json`에 다음 항목을 추가하세요. 설정 폴더를 바꿨다면 해당 폴더의 `settings.json`을 수정하세요. 예시는 Windows Git Bash 기준이므로 스크립트 경로를 실제 위치에 맞게 바꾸세요.

```json
{
  "statusLine": {
    "type": "command",
    "command": "bash /c/dev/streamdeck-plugin/scripts/statusline-usage-snapshot.sh"
  }
}
```

래퍼는 기본적으로 설치된 claude-hud를 찾아 Node.js로 실행합니다. 다른 상태 줄을 쓴다면 스크립트 하단의 `plugin_dir=`부터 끝까지를 해당 명령에 `$input`을 표준 입력으로 전달하도록 바꾸세요. claude-hud가 없어도 사용량 파일은 저장됩니다.

## 개발

```bash
npm run watch          # 변경할 때마다 다시 빌드하고 Stream Deck에서 플러그인 재시작
npm test               # 테스트 실행
npm run check          # 타입 검사, 프로젝트 원칙 검사, 빌드
npm run check:package  # 빌드한 패키지 검증
```

패키지 검사에 포함된 `streamdeck validate`는 Elgato 서버에 접속합니다. 프록시가 접속을 차단하면 검증에 실패할 수 있습니다. 로컬에서 플러그인을 실행할 때는 이 검사를 생략해도 됩니다.

## Weekly Limit 키 설정

각 키의 Property Inspector에서 다음 항목을 설정합니다.

- **Source** — Claude Code 또는 Codex CLI
- **Claude directory** — Claude Code 계정의 설정 폴더. 비우면 기본 폴더와 Herdr 기록을 함께 확인
- **Refresh** — 갱신 주기(15~600초, 기본 60초)
- **Alert at** — 숫자가 빨간색으로 바뀌는 사용률(50~100%, 기본 90%). 도구 이름은 브랜드 색상 유지
- **Usage page** — 키를 누르면 기본 브라우저에서 열리는 주소. 비우면 아래 기본 주소 사용

| 도구 | 기본 사용량 페이지 |
| --- | --- |
| Claude Code | `https://claude.ai/settings/usage` |
| Codex CLI | `https://chatgpt.com/?openaicom_referred=true#settings/Usage` |

키를 누르면 페이지만 열립니다. 사용량은 각 키의 갱신 주기에 맞춰 다시 읽고, 컴퓨터가 절전 모드에서 깨어날 때도 갱신합니다(`onSystemDidWakeUp`).

## HC Agent Status로 에이전트 상태 확인하기

두 상태를 함께 보려면 **HC Agent Status**를 두 키에 추가하고 Property Inspector의 **Show**를 각각 **Running**과 **Waiting**으로 설정하세요. 기본값은 **Running**입니다. 활성 HC 세션 중 `working`은 **Running**에, `blocked`, `idle`, `done`은 **Waiting**에 집계됩니다.

키를 누르면 실행 중인 Herdr 앱에서 해당 상태의 세션으로 이동합니다. 반복해서 누르면 세션을 순서대로 돌아봅니다. 빠르게 여러 번 눌러도 한 번에 한 세션씩 차례로 이동합니다. 키가 보이는 동안 5초마다 갱신하며 키를 누르거나 절전 모드에서 깨어날 때도 갱신합니다. 읽기에 실패하면 `--`가 표시됩니다.

Herdr Core를 설치하고 Stream Deck의 `PATH`에서 `hc`를 찾을 수 있게 하세요. 세션으로 이동하려면 `herdr-app`도 필요합니다. Windows에서는 두 명령 모두 사용자별 기본 설치 경로도 지원합니다. `hc ls --json`을 실행하면 CLI가 작동하는지 확인하고 키가 읽는 터미널 목록을 볼 수 있습니다.

## Break Timer로 휴식 시간 알리기

Property Inspector의 **Interval (min)**에서 작업 시간을 1~180분 사이의 정수로 지정하세요. 기본값은 25분입니다. 키를 누르면 시작하고 다시 누르면 일시 정지하며 한 번 더 누르면 이어서 진행합니다.

시간이 다 되면 키가 녹색으로 바뀌고 `Take a break`가 표시됩니다. 키가 깜박이거나 별도 알림이 뜨지 않으며 화면을 잠그거나 입력을 막지도 않습니다. 다음 작업은 키를 눌러야 시작합니다.

종료 시각을 기준으로 계산하므로 절전 모드에서 깨어나면 실제 남은 시간이 표시됩니다. 그사이 종료 시각이 지났다면 바로 휴식 안내가 나타납니다. 타이머 상태는 메모리에만 보관하며 플러그인을 재시작하거나 작업 시간을 바꾸면 `READY`로 돌아갑니다. 키 입력이나 앱 사용 기록은 저장하지 않습니다.

## Service Status로 웹 서비스 상태 확인하기

Property Inspector에 서비스를 3개까지 등록하세요. **Label**에는 짧은 이름을, **URL**에는 `http://`나 `https://`로 시작하는 전체 주소를 입력합니다. 주소는 Enter를 누르거나 입력란을 벗어날 때 저장됩니다. 세 개를 모두 쓸 때는 이름이 영문 다섯 글자, 한글 세 글자 정도를 넘으면 뒤가 잘릴 수 있습니다. **Slow above (ms)**는 느리다고 볼 기준이며 200~5000ms 사이에서 고릅니다. 기본값은 1000ms입니다.

| 표시 | 뜻 |
| --- | --- |
| 녹색과 숫자 | 정상. 숫자는 응답 시간(ms) |
| 주황색과 숫자 | 응답했지만 기준보다 느림 |
| 빨간색 `DOWN` | 두 번 연속 응답하지 않았거나 오류로 응답함 |
| 흐린 숫자 | 방금 한 번 실패해 다음 확인을 기다리는 중. 숫자는 마지막 정상 응답 |
| `...` | 아직 확인된 결과가 없음 |
| `URL?` | 주소 형식이 잘못됐거나 주소에 사용자 이름이나 비밀번호가 들어 있음 |
| `SET UP` | 등록한 주소가 없음 |

키를 누르면 응답하지 않는 서비스가 기본 브라우저에서 열립니다. 모두 응답하면 가장 느린 서비스를, 느린 서비스도 없으면 첫 번째 서비스를 엽니다.

키가 보이는 동안 60초마다 확인하며 여러 키에 같은 주소를 넣어도 요청은 한 번만 보냅니다. 요청에는 인증 정보나 쿠키를 넣지 않고 응답 본문도 저장하지 않습니다. 10초 안에 응답이 없으면 실패로 봅니다. 로그인 페이지로 이동시키는 응답(3xx)과 401, 403, 405, 429는 정상이고 404를 비롯한 나머지 4xx와 5xx는 실패입니다.

프록시를 쓰는 환경에서 내부 서비스를 확인하려면 해당 호스트를 `NO_PROXY`에 추가하세요.

## Next Event로 다음 일정 보기

웹용 Google 캘린더의 **설정**에서 캘린더를 고른 뒤 **iCal 형식의 비공개 주소**를 복사해 키의 **Calendar 1**에 붙여 넣으세요. **Add calendar**를 누르면 캘린더를 10개까지 추가할 수 있고, 키에는 모든 캘린더를 통틀어 다음 일정 하나가 표시됩니다. 주소가 가려져 있어 구분하기 어려우면 이름을 적어 두세요. 이름은 설정 화면에만 표시됩니다.

이 주소를 아는 사람은 누구나 일정을 볼 수 있으니 비밀번호처럼 다뤄야 합니다. 주소가 새어 나갔다면 같은 화면에서 재설정하세요. 주소는 Enter를 누르거나 입력란을 벗어날 때 Stream Deck의 키 설정에 저장됩니다.

| 표시 | 뜻 |
| --- | --- |
| 시작 시각, 제목, `in 25m` | 다음 일정과 시작까지 남은 시간. 10분 전부터 주황색 |
| `NOW`, 제목, `ends 15:30` | 진행 중인 일정과 끝나는 시각 |
| `겹침` | 표시된 일정이 오늘 남은 시간에 다른 일정과 겹침. 모든 캘린더를 최근에 빠짐없이 읽었을 때만 표시하므로, 배지가 없다고 그 시간이 비어 있다는 뜻은 아님 |
| 흐린 시각과 주황색 점 | 최근에 내려받지 못한 캘린더가 있어, 이전 내용이거나 빠진 일정이 있을 수 있음 |
| `NO EVENTS` | 모든 캘린더를 확인했고 오늘 남은 일정이 없음 |
| `ERROR` | 일정을 내려받지 못했거나 일부를 읽지 못해 남은 일정이 있는지 알 수 없음 |
| `...` | 일정을 내려받는 중 |
| `URL?` | `https://calendar.google.com` 주소가 아닌 캘린더가 있고, 나머지 캘린더에는 남은 일정이 없음. 설정 화면에서 해당 캘린더에 표시됨 |
| `SET UP` | 입력한 주소가 없음 |

진행 중인 일정이 있어도 다음 일정이 10분 안에 시작하면 다음 일정을 보여 줍니다. 여러 일정이 함께 진행 중이면 가장 늦게 시작한 일정을, 동시에 시작하는 일정이 여럿이면 먼저 끝나는 일정을 보여 줍니다. 여러 캘린더에 있는 같은 일정은 하나로 칩니다. 종일 일정과 취소된 일정은 표시하지 않습니다.

일정은 키가 보이는 동안 5분마다, 그리고 절전 모드에서 깨어날 때 내려받습니다. 키를 누르면 기본 브라우저에서 Google 캘린더가 열립니다.

## Pull Requests로 기다리는 PR 보기

내가 연 PR과 내 리뷰를 기다리는 PR을 셉니다. GitHub에서는 내 저장소에 다른 사람이나 dependabot이 연 PR도 포함합니다. 초안(draft)과 보관된 저장소의 PR은 세지 않습니다.

- **GitHub**은 기본으로 켜져 있습니다. GitHub CLI를 설치하고 `gh auth login`으로 로그인하세요. 플러그인은 GitHub 토큰을 읽지 않습니다.
- **Forgejo URL**에는 `https://`로 시작하는 서버 주소를 입력합니다. 쓰지 않으면 비워 두세요. Windows에서만 지원하며, Git이 Windows 자격 증명 관리자에 저장한 로그인 정보를 그 서버에만 보냅니다. 주소는 Enter를 누르거나 입력란을 벗어날 때 저장됩니다.

| 표시 | 뜻 |
| --- | --- |
| 빨간색, `2 failed` | 열린 PR 중 CI가 실패한 PR이 있음 |
| 주황색, `1 running` | 실패는 없고 CI가 실행 중인 PR이 있음 |
| 남색과 숫자 | 열린 PR이 있고 CI가 모두 통과했거나 없음 |
| `0` | 모두 확인했고 기다리는 PR이 없음 |
| 흐린 숫자와 주황색 점 | 최신이 아니거나 일부를 읽지 못함 |
| `ERROR` | 읽지 못해 기다리는 PR이 있는지 알 수 없음 |
| `...` | 읽는 중 |
| `URL?` | Forgejo 주소가 `https://` 주소가 아님 |
| `SET UP` | GitHub을 껐고 Forgejo 주소도 없음 |

키를 누르면 CI가 실패한 첫 번째 PR이 열립니다. 실패가 없으면 첫 번째 PR을, 기다리는 PR이 없으면 PR 목록을 엽니다. 키가 보이는 동안 2분마다, 그리고 절전 모드에서 깨어날 때 다시 읽습니다.
