# web-agent-manager

내 컴퓨터에서 도는 **Claude Code, Codex, Grok, Antigravity**를 브라우저와 휴대폰에서 함께 쓰는 셀프 호스팅 도구입니다. 밖에서 권한 요청에 답하고, 여러 작업을 한 화면에서 지켜보고, 이어서 일을 시킬 수 있습니다.

![채팅 화면. 왼쪽에 네 공급자의 채팅 목록, 오른쪽에 상태와 사용 한도가 보인다](artifacts/readme-chat.png)

- **공식 CLI를 그대로 씁니다.** 채팅마다 CLI를 터미널에서 실행하고, 웹에서는 채팅과 터미널 중 편한 화면으로 봅니다. 쓰던 계정과 설정을 그대로 사용합니다.
- **대화는 내 컴퓨터에 남습니다.** 각 CLI가 남긴 기록을 읽어 보여줍니다. 큰 대화를 빨리 열고 지난 대화를 검색하려고 만드는 사본도 이 컴퓨터에만 두며, 채팅을 지우면 함께 지웁니다.
- **화면을 닫아도 작업은 계속됩니다.** Linux와 macOS에서는 WAM을 재시작해도 실행 중인 채팅이 유지됩니다.

[설치](#설치) · [문서](#문서) · [변경 내역](CHANGELOG.md) · [릴리스](https://github.com/ljy1348/web-agent-manager/releases) · [기여 방법](CONTRIBUTING.md)

> `main`은 마지막 릴리스 기준입니다. 다음 버전은 [`preview/v…` 브랜치](https://github.com/ljy1348/web-agent-manager/branches)에서 만들고 있습니다.

## 할 수 있는 일

### 휴대폰에서 이어서 일하기

| 채팅을 한눈에 보기 | 권한 요청에 답하기 | 작업 중에 다음 일 맡기기 |
| :---: | :---: | :---: |
| <img src="artifacts/readme-mobile-list.png" alt="휴대폰의 채팅 목록" width="250"> | <img src="artifacts/readme-mobile-approval.png" alt="휴대폰에서 권한 요청에 답하는 화면" width="250"> | <img src="artifacts/readme-mobile-queue.png" alt="작업 중에 보낸 요청이 대기하는 화면" width="250"> |

- 작업 완료, 권한 요청, 사용량 초기화를 브라우저, Slack, ntfy, Android 푸시로 알려 줍니다.
- Slack과 Discord에서 채팅을 시작하고, 답과 권한 요청을 스레드에서 받습니다. [설정 방법](docs/operations/messengers.md)
- 지난 대화의 질문과 답변을 검색하고, 결과를 누르면 그 글이 있는 자리로 이동합니다.
- 채팅이 만든 PR에 새 리뷰나 검사 실패가 생기면 그 채팅에 넘겨 고치게 합니다. 채팅마다 켜고 반복 횟수를 정하며, 머지는 하지 않습니다.
- 제한시간이 있는 과제를 맡기면 계획하고 만든 뒤, 다른 에이전트가 코드를 새로 받아 README대로 실행해 봅니다. 연결된 다른 컴퓨터에서도 확인할 수 있고, 제출은 직접 합니다. 도커가 있는 컴퓨터를 골라 DB까지 띄워 봅니다.
- 내 프로젝트의 취약점을 찾고, 다른 에이전트가 진짜인지 확인합니다. 고른 것만, 또는 남은 것이 없을 때까지 고치고 다시 확인합니다. 아직 합치지 않은 브랜치나 작업 폴더의 코드도 확인할 수 있고, 함께 보낼 커밋하지 않은 파일을 보고 뺄 수 있습니다.
- 목표와 완료 기준을 정하면 다른 에이전트가 평가하고, 부족한 일을 채팅에 다시 넘겨 달성할 때까지 반복합니다. 최대 횟수나 사용량 한도에서 멈추고, 언제든 직접 멈출 수 있습니다.
- 작업 규칙과 결정을 공용 기억에 한 번 저장하면 네 공급자의 채팅이 모두 따릅니다. 화면에서 고치고 지울 수 있고, 에이전트가 저장한 것도 표시됩니다.
- 작업 중에 보낸 글은 대기했다가 차례로 나갑니다. 급하면 `멈추고 보내기`로 바로 시킵니다.
- 이미지와 파일을 첨부하고, 에이전트가 만든 파일을 열거나 내려받습니다.

### 진행 상황과 사용 한도 보기

![기다리는 요청, 진행 중인 작업, 공급자별 사용 한도를 보여주는 대시보드](artifacts/readme-dashboard.png)

- 답을 기다리는 요청이 맨 위에 모이고, 그 자리에서 허용하거나 거부합니다.
- 계정별 5시간·주간 사용량과 초기화 시각을 봅니다. 한도에 걸린 작업은 초기화된 뒤 이어서 실행할 수 있습니다.
- Claude 전체 초기화권은 직접 사용하거나 만료 30분 전에 자동으로 사용할 수 있습니다.
- 계정을 여러 개 등록하고, 하던 대화를 다른 계정이나 공급자로 이어갑니다.

### 에이전트끼리 일을 나누고 토론시키기

![Claude와 Codex가 라운드별로 의견을 주고받는 토론 화면](artifacts/readme-discussion.png)

- 채팅 중인 에이전트가 다른 공급자의 에이전트에게 일을 맡기고 결과를 받아 옵니다. 맡은 쪽이 되물을 수도 있습니다.
- 큰 작업을 여러 개로 나눠 여러 컴퓨터와 계정에서 동시에 진행합니다. 순서와 재시도, 코드 모으기는 WAM이 맡고, 채팅마다 켜고 끌 수 있습니다.
- 에이전트들을 쟁점이 없어질 때까지 토론시키고, 중간에 의견을 보탤 수 있습니다.

### 채팅 옆에서 브라우저와 터미널 함께 쓰기

- 채팅 옆에 브라우저를 열어 직접 로그인하면 에이전트가 이어서 작업합니다. 휴대폰에서도 됩니다.
- 에이전트가 만든 개발 화면(`localhost`)을 바로 봅니다. 연결된 컴퓨터에서 만든 화면도 볼 수 있습니다.
- 외부 사이트 조작은 사용자가 허용해야 하고, 결제나 삭제 같은 단추는 매번 묻습니다. 비밀번호는 에이전트에게 보이지 않습니다. [자세히](docs/agent-integration.md#wam-브라우저)
- 채팅 옆 터미널에서 명령을 실행하고 에이전트에게 결과를 봐 달라고 합니다. 접어 두어도 명령은 계속 돌고, 에이전트가 직접 입력하려면 허용을 받아야 합니다. [자세히](docs/agent-integration.md#wam-터미널)

### 코드 확인하고 합치기

![PR에서 바뀐 코드를 좌우로 비교하는 화면](artifacts/readme-pr-diff.png)

- 바뀐 코드를 파일별로 보고 커밋, 푸시하거나 되돌립니다.
- 채팅마다 별도 작업 폴더(worktree)를 만들어 여러 작업이 섞이지 않게 할 수 있습니다. 하던 채팅도 대화를 이어 가며 다른 작업 폴더로 옮길 수 있습니다.
- GitHub 이슈, PR, Actions를 확인하고 PR을 합칩니다.

### 그 밖에

- **여러 컴퓨터:** 회사 PC, 집 PC, 서버의 WAM을 연결해 한 화면에서 씁니다. 메인의 에이전트가 연결된 컴퓨터의 상태·로그·터미널 화면을 직접 조회하고 승인을 받아 명령을 실행할 수 있습니다.
- **예약 실행:** 정한 시각에 한 번 또는 매일 작업을 시킵니다.
- **세션 보관:** 채팅을 백업하고 복원합니다. Claude Code가 오래된 기록을 지우기 전에 자동으로 백업합니다.
- **앱 업데이트:** 화면에서 새 버전을 확인하고 설치합니다.
- **문제 신고:** 앱 메뉴나 설정에서 최근 오류를 모아 개인정보를 가린 신고 내용을 만들고, 확인한 뒤 GitHub에 올립니다.
- **전체 현황:** 연결된 모든 컴퓨터의 CPU, 메모리, 디스크와 마지막 응답을 `컴퓨터` 탭에서 한눈에 보고, 꺼지거나 디스크·메모리가 모자라면 알림을 받습니다. 원인 찾기는 버튼 하나로 그 컴퓨터의 AI에게 맡깁니다.
- **보안 점검:** 설정에서 이 컴퓨터와 연결된 컴퓨터의 열린 포트, 내부망에서 들어온 접속과 로그인 실패, 방화벽, 보안 업데이트, 비밀 파일 권한을 한 번에 확인합니다. 읽기만 하고 바꾸지 않습니다.

네 공급자가 같은 기능을 갖도록 맞추고 있습니다. CLI에 기능이 없어 빠진 것은 [공급자별 지원 표](docs/features.md#공급자별-지원-표)에 이유를 적어 두었습니다.

## 설치

에이전트를 실행할 컴퓨터에 설치합니다. 휴대폰과 다른 PC에서는 브라우저로 접속합니다.

| 내 환경 | 추천 방법 | 실제 사용 확인 |
| --- | --- | --- |
| Windows 10/11 | [데스크톱 앱](#windows와-macos-데스크톱-앱) | 확인함 |
| macOS (Apple Silicon) | [데스크톱 앱](#windows와-macos-데스크톱-앱) | 확인함 |
| macOS (Intel) | [압축 배포](#압축-배포) | 확인하지 못함 |
| Linux 서버 | [압축 배포](#압축-배포) 또는 [Docker](#docker) | 확인함 |
| Android | [앱 직접 빌드](android/README.md) 또는 브라우저 | 확인함 |
| iPhone, iPad | 브라우저 | 확인하지 못함 |

**미리 준비할 것**

- 사용할 CLI 하나 이상: Claude Code, Codex, Grok CLI, Antigravity CLI(1.5.22 이상)
- Linux와 macOS: tmux 3.4 이상
- GitHub 기능을 쓸 때: Git과 GitHub CLI(`gh`)

### Windows와 macOS 데스크톱 앱

1. [릴리스](https://github.com/ljy1348/web-agent-manager/releases)에서 설치 파일을 받습니다. Windows는 이름에 `Setup`이 있는 exe, Apple Silicon Mac은 이름이 `mac-apple-silicon.dmg`로 끝나는 파일입니다. 파일마다 설명이 함께 나옵니다. Windows에서 설치 없이 쓰려면 `windows-portable.zip`을 받아 풀고 `web-agent-manager.exe`를 실행합니다.
2. 앱을 열고 시작 방식을 고릅니다.
   - **이 PC에서 WAM 실행:** 이 컴퓨터에서 에이전트를 돌립니다. Node.js는 앱에 들어 있습니다.
   - **다른 WAM에 접속:** 이미 설치한 서버를 여는 창으로 씁니다.

   이 PC에서 WAM을 실행하면서 창에는 메인 WAM을 열 수도 있습니다. 앱의 `WAM` 메뉴나 트레이에서 `메인 WAM 보기`를 고르세요. 이 PC의 서버와 작업은 계속 실행됩니다.

두 방식 모두 창을 닫아도 트레이(macOS는 메뉴 막대)에 남아 계속 실행됩니다. macOS에서는 ⌘Q도 창만 닫습니다. 끄려면 트레이 아이콘에서 `종료`를 누르세요. 컴퓨터가 절전에 들어가면 작업도 멈추므로, 계속 돌리려면 같은 메뉴에서 `절전 방지`를 켜세요. 노트북 덮개를 닫거나 직접 절전을 누르는 것은 막지 못합니다.

> **macOS에서 "손상되었기 때문에 열 수 없습니다"가 나오면** 앱을 `응용 프로그램`으로 옮긴 뒤 터미널에서 아래 명령을 실행합니다. 아직 Apple 서명을 하지 않아 나오는 안내입니다. 이 저장소의 릴리스에서 받은 파일에만 사용하세요.
>
> ```bash
> xattr -dr com.apple.quarantine /Applications/web-agent-manager.app
> ```

### 압축 배포

Node.js 22 이상을 설치하고 [릴리스](https://github.com/ljy1348/web-agent-manager/releases)에서 운영체제에 맞는 `web-agent-manager-server-v<버전>-…zip`을 받아 풉니다. 그 안에서 파일 하나만 실행하면 관리자 계정 만들기와 서버 실행까지 이어집니다.

| 운영체제 | 실행할 파일 |
| --- | --- |
| Linux | `./setup.sh` |
| macOS | `setup.command` |
| Windows | `setup-windows-native.cmd` |
| Windows (WSL2) | `setup-windows.cmd` |

끝나면 `http://localhost:4317`을 엽니다.

### Docker

```bash
git clone https://github.com/ljy1348/web-agent-manager.git
cd web-agent-manager
docker compose up -d --build
```

`http://localhost:4317`에서 관리자 계정을 만듭니다. 이때 필요한 설정 코드는 `docker compose logs`에 나옵니다. 처음에는 이 컴퓨터에서만 접속되며, 다른 기기에서 직접 접속하려면 `WEB_AGENT_MANAGER_BIND=0.0.0.0 docker compose up -d`로 실행합니다. Claude Code, Codex, Grok CLI가 들어 있고 Antigravity CLI는 없습니다.

소스에서 실행하는 방법과 환경별 안내는 [설치 문서](docs/installation.md)에 있습니다.

## 시작하기

1. 관리자 계정으로 로그인합니다.
2. CLI 인증 창에서 사용할 공급자에 로그인합니다. 각 CLI의 공식 로그인을 사용하며 WAM은 토큰을 보여주거나 저장하지 않습니다.
3. 프로젝트를 추가하고 새 채팅을 시작합니다. 프로젝트 없이 시작할 수도 있습니다.
4. 에이전트끼리 일을 맡기게 하려면 위쪽 연동 알림을 눌러 스킬과 MCP를 연결합니다.

## 외부에서 접속할 때

WAM은 컴퓨터에서 명령을 실행할 수 있는 도구입니다. 인터넷에 포트를 그대로 열지 마세요.

- Tailscale 같은 VPN으로 접속하거나, HTTPS를 처리하는 프록시 뒤에 두고 `WEB_AGENT_MANAGER_PUBLIC_URL`에 실제 주소를 적습니다. 프록시는 `X-Forwarded-For`처럼 방문자 주소를 알리는 헤더를 보내야 합니다.
- 2단계 인증(MFA)을 켭니다. 외부망에서 삭제나 PR 머지를 하려면 MFA로 본인 확인해야 합니다.
- `.env` 같은 민감한 파일과 전체 백업은 MFA로 확인해도 외부망에서 막습니다.
- 채팅이 작업 폴더 밖의 파일에 접근하려 하면 자동 승인과 상관없이 먼저 묻습니다. 채팅마다 또는 설정에서 모든 폴더를 항상 허용할 수 있습니다. 명령에 적힌 경로로 판단하므로 완전한 격리는 아닙니다.
- **권한 요청 자동 승인**은 기본으로 꺼져 있습니다. 켜면 모든 채팅의 명령을 확인 없이 허용하므로 신뢰하는 환경에서만 사용하세요.

설정 방법은 [운영 배포](docs/operations/deployment.md), 보호 범위는 [보안 경계](docs/security-model.md)에 있습니다. 취약점은 공개 이슈 대신 [보안 제보](SECURITY.md) 절차로 알려 주세요.

## 문서

| 하고 싶은 일 | 문서 |
| --- | --- |
| 기능을 자세히 알아보기 | [기능 상세](docs/features.md) |
| 환경에 맞게 설치하기 | [설치](docs/installation.md) |
| 서버로 계속 운영하기 | [운영 배포](docs/operations/deployment.md) · [앱 업데이트](docs/operations/app-update.md) · [백업과 복구](docs/operations/full-backup-restore.md) |
| 컴퓨터 여러 대 연결하기 | [여러 컴퓨터 연결](docs/operations/connected-computers.md) |
| 에이전트에게 위임하고 토론시키기 | [에이전트 연동](docs/agent-integration.md) |
| 앞으로 만들 것 보기 | [1.0.0 계획](docs/roadmap-1.0.md) |
| 코드 고치기 | [개발 구조와 검증](docs/development.md) · [코드 목록](CODETREE.md) |

## 개발

Node.js 22 이상과 tmux가 필요합니다.

```bash
npm ci
npm run dev        # 개발 서버
npm run verify     # 타입 검사, 단위 테스트, 빌드
npm run test:ui    # 화면 테스트
```

CLI의 화면이나 기록 형식이 바뀌면 일부 기능이 잠시 동작하지 않을 수 있습니다. 문제를 발견하면 CLI 버전과 함께 [이슈](https://github.com/ljy1348/web-agent-manager/issues)로 알려 주세요.

[MIT License](LICENSE)

브라우저 확장 프로그램에 든 [공개 접미사 목록](https://publicsuffix.org/)은 [MPL 2.0](https://mozilla.org/MPL/2.0/)을 따릅니다.
